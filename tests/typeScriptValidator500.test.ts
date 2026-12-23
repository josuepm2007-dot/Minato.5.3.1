import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runLayeredValidation } from '../server/engineering/coordination/integrityInventory.ts';
import { runTypeScriptCheckStage } from '../server/engineering/coordination/stageValidators.ts';

const tempDirs: string[] = [];

function createWorkspace(prefix: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
  return dir;
}

function sha256(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function listTempTscDirs(): string[] {
  try {
    return fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith('minato-tsc-'));
  } catch {
    return [];
  }
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('MINATO 5.0.0 — Motor real de validación TypeScript (E_TYPESCRIPT)', () => {
  it('1. valida un proyecto TS con tsconfig.json real (modo project_tsconfig)', async () => {
    const root = createWorkspace('minato-ts-case1-', {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
        },
        include: ['src'],
      }),
      'src/math.ts': `export function sum(a: number, b: number): number { return a + b; }\n`,
      'src/index.ts': `import { sum } from './math';\nexport const total: number = sum(2, 3);\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('project_tsconfig');
    expect(res.usedTempConfig).toBe(false);
    expect(res.diagnostics).toHaveLength(0);
    expect(res.compilerVersion).toBeTruthy();
  });

  it('2. valida un proyecto TS sin tsconfig.json usando configuración temporal diagnóstica', async () => {
    const root = createWorkspace('minato-ts-case2-', {
      'src/util.ts': `export const greet = (name: string): string => \`Hola \${name}\`;\n`,
      'src/main.ts': `import { greet } from './util.ts';\nexport const msg: string = greet('MINATO');\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('temp_config');
    expect(res.usedTempConfig).toBe(true);
    expect(res.tempConfigCleaned).toBe(true);
    expect(fs.existsSync(path.join(root, 'tsconfig.json'))).toBe(false);
  });

  it('3. valida un proyecto TSX con React sin tsconfig.json', async () => {
    const root = createWorkspace('minato-ts-case3-', {
      'package.json': JSON.stringify({
        name: 'react-tsx-app',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      }),
      'index.html': `<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
      'src/App.tsx': `import React from 'react';\nexport function App({ title }: { title: string }) { return <main><h1>{title}</h1></main>; }\n`,
      'src/main.tsx': `import React from 'react';\nimport { createRoot } from 'react-dom/client';\nimport { App } from './App.tsx';\nconst el = document.getElementById('root');\nif (el) createRoot(el).render(<App title="MINATO" />);\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.detectedStack).toContain('react');
    expect(res.detectedStack).toContain('tsx');
    expect(res.sharedTypesReused.some((t) => t.startsWith('@types/react@'))).toBe(true);
  });

  it('4. valida un proyecto Node.js TypeScript usando globals y node:*', async () => {
    const root = createWorkspace('minato-ts-case4-', {
      'package.json': JSON.stringify({ name: 'node-ts-app', type: 'module' }),
      'server/config.ts': `import path from 'node:path';\nexport const port: number = Number(process.env.PORT || 3000);\nexport const baseDir: string = path.resolve(process.cwd());\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.detectedStack).toContain('node');
    expect(res.sharedTypesReused.some((t) => t.startsWith('@types/node@'))).toBe(true);
  });

  it('5. valida un proyecto Express TypeScript con tipos compatibles', async () => {
    const root = createWorkspace('minato-ts-case5-', {
      'package.json': JSON.stringify({
        name: 'express-ts-app',
        type: 'module',
        dependencies: { express: '^4.21.2' },
      }),
      'server/app.ts': `import express from 'express';\nconst app = express();\napp.get('/health', (_req, res) => { res.json({ ok: true }); });\nexport default app;\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.detectedStack).toContain('express');
    expect(res.sharedTypesReused.some((t) => t.startsWith('@types/express@'))).toBe(true);
  });

  it('6. valida un proyecto Full Stack (React + Express)', async () => {
    const root = createWorkspace('minato-ts-case6-', {
      'package.json': JSON.stringify({
        name: 'fullstack-ts',
        type: 'module',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', express: '^4.21.2' },
      }),
      'index.html': `<!doctype html><html><body><div id="root"></div></body></html>`,
      'src/App.tsx': `import React from 'react';\nexport const App = () => <section>Full Stack</section>;\n`,
      'server/api.ts': `import express from 'express';\nexport const router = express.Router();\nrouter.get('/api/ping', (_req, res) => { res.json({ pong: true, env: process.env.NODE_ENV || 'dev' }); });\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.detectedStack).toContain('fullstack');
    expect(res.detectedStack).toContain('react');
    expect(res.detectedStack).toContain('express');
  });

  it('7. detecta y clasifica errores reales de tipos como type_error', async () => {
    const root = createWorkspace('minato-ts-case7-', {
      'src/badType.ts': `const count: number = 'no-soy-un-numero';\nexport default count;\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.categories.type_error).toBeGreaterThanOrEqual(1);
    expect(res.diagnostics.some((d) => d.code === 'TS2322' && d.category === 'type_error')).toBe(true);
    expect(res.failingFiles).toContain('src/badType.ts');
  });

  it('8. detecta y clasifica errores sintácticos como syntax_error', async () => {
    const root = createWorkspace('minato-ts-case8-', {
      'src/syntax.ts': `export function broken( { return 42;\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.categories.syntax_error).toBeGreaterThanOrEqual(1);
    expect(res.failingFiles).toContain('src/syntax.ts');
  });

  it('9. detecta y clasifica dependencias externas ausentes como missing_external_dependency', async () => {
    const root = createWorkspace('minato-ts-case9-', {
      'package.json': JSON.stringify({ name: 'missing-ext' }),
      'src/useUnknown.ts': `import magic from 'nonexistent-external-lib-xyz';\nexport const v = magic;\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.categories.missing_external_dependency).toBeGreaterThanOrEqual(1);
    expect(
      res.diagnostics.some((d) => d.code === 'TS2307' && d.category === 'missing_external_dependency')
    ).toBe(true);
  });

  it('10. detecta y clasifica imports internos rotos como missing_internal_module', async () => {
    const root = createWorkspace('minato-ts-case10-', {
      'src/main.ts': `import { missingFn } from './does-not-exist';\nexport const out = missingFn();\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.categories.missing_internal_module).toBeGreaterThanOrEqual(1);
    expect(
      res.diagnostics.some((d) => d.code === 'TS2307' && d.category === 'missing_internal_module')
    ).toBe(true);
  });

  it('11. resuelve alias de rutas desde tsconfig.json y vite.config.ts', async () => {
    const withTsConfig = createWorkspace('minato-ts-case11a-', {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          baseUrl: '.',
          paths: { '@/*': ['src/*'] },
        },
        include: ['src'],
      }),
      'src/lib/helper.ts': `export const double = (n: number): number => n * 2;\n`,
      'src/index.ts': `import { double } from '@/lib/helper';\nexport const x: number = double(21);\n`,
    });
    const resA = await runTypeScriptCheckStage({ projectPath: withTsConfig });
    expect(resA.executed).toBe(true);
    expect(resA.ok).toBe(true);

    const withViteAlias = createWorkspace('minato-ts-case11b-', {
      'vite.config.ts': `import path from 'node:path';\nexport default { resolve: { alias: { '@': path.resolve(__dirname, 'src') } } };\n`,
      'src/lib/helper.ts': `export const double = (n: number): number => n * 2;\n`,
      'src/index.ts': `import { double } from '@/lib/helper';\nexport const x: number = double(21);\n`,
    });
    const resB = await runTypeScriptCheckStage({ projectPath: withViteAlias });
    expect(resB.executed).toBe(true);
    expect(resB.ok).toBe(true);
    expect(resB.usedTempConfig).toBe(true);
  });

  it('12. marca proyecto JavaScript puro sin TypeScript como NOT_APPLICABLE', async () => {
    const root = createWorkspace('minato-ts-case12-', {
      'package.json': JSON.stringify({ name: 'pure-js', type: 'module' }),
      'src/app.js': `export function hello(name) { return 'Hola ' + name; }\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(false);
    expect(res.notApplicable).toBe(true);
    expect(res.mode).toBe('not_applicable');
    expect(res.detectedStack).toContain('javascript');
  });

  it('13. valida correctamente un proyecto mixto TypeScript + JavaScript', async () => {
    const root = createWorkspace('minato-ts-case13-', {
      'package.json': JSON.stringify({ name: 'mixed-js-ts', type: 'module' }),
      'src/legacy.js': `export function addLegacy(a, b) { return a + b; }\n`,
      'src/modern.ts': `import { addLegacy } from './legacy.js';\nexport const result = addLegacy(1, 2);\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.detectedStack).toContain('mixed-js-ts');
    expect(res.detectedJsFiles).toContain('src/legacy.js');
    expect(res.detectedTsFiles).toContain('src/modern.ts');
  });

  it('14. valida un proyecto Three.js sin node_modules reutilizando tipos compartidos compatibles', async () => {
    const root = createWorkspace('minato-ts-case14-', {
      'package.json': JSON.stringify({
        name: 'three-no-nm',
        type: 'module',
        dependencies: { three: '^0.187.0' },
      }),
      'src/scene.ts': `import * as THREE from 'three';\nimport { OrbitControls } from 'three/addons/controls/OrbitControls.js';\nexport function makeScene(canvas: HTMLCanvasElement) {\n  const scene = new THREE.Scene();\n  const camera = new THREE.PerspectiveCamera(60, 1.5, 0.1, 100);\n  const controls = new OrbitControls(camera, canvas);\n  return { scene, camera, controls };\n}\n`,
    });

    expect(fs.existsSync(path.join(root, 'node_modules'))).toBe(false);
    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.sharedTypesReused.some((t) => t.startsWith('@types/three@'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'node_modules'))).toBe(false);
  });

  it('15. retorna NOT_RUN con categoría compiler_unavailable cuando tsc no está disponible', async () => {
    const root = createWorkspace('minato-ts-case15-', {
      'src/index.ts': `export const a: number = 1;\n`,
    });

    const res = await runTypeScriptCheckStage({
      projectPath: root,
      tscBinaryPath: path.join(root, 'nonexistent', 'tsc'),
    });
    expect(res.executed).toBe(false);
    expect(res.ok).toBeNull();
    expect(res.mode).toBe('unavailable');
    expect(res.categories.compiler_unavailable).toBe(1);
    expect(res.reason).toBeTruthy();
  });

  it('16. activa usedTempConfig=true cuando falta tsconfig.json', async () => {
    const root = createWorkspace('minato-ts-case16-', {
      'index.mts': `export const flag: boolean = true;\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.usedTempConfig).toBe(true);
    expect(res.mode).toBe('temp_config');
    expect(res.ok).toBe(true);
  });

  it('17. limpia todos los archivos temporales tras ejecutar (sin residuos en tmpdir ni en el workspace)', async () => {
    const root = createWorkspace('minato-ts-case17-', {
      'src/clean.ts': `export const value: string = 'ok';\n`,
    });
    const workspaceBefore = fs.readdirSync(root).sort();

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.tempConfigCleaned).toBe(true);

    const workspaceAfter = fs.readdirSync(root).sort();
    expect(workspaceAfter).toEqual(workspaceBefore);

    // Check specifically for any temp dir belonging to this workspace (safe under parallel test runs)
    const leakedForThisWorkspace = listTempTscDirs().filter((dirName) => {
      const cfgPath = path.join(os.tmpdir(), dirName, 'tsconfig.minato.json');
      try {
        return fs.existsSync(cfgPath) && fs.readFileSync(cfgPath, 'utf-8').includes(root);
      } catch {
        return false;
      }
    });
    expect(leakedForThisWorkspace).toHaveLength(0);
  });

  it('18. nunca modifica el tsconfig.json original del usuario', async () => {
    const originalConfig = `{
  // Comentario intencional que debe preservarse
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
  },
  "include": ["src"],
}\n`;
    const root = createWorkspace('minato-ts-case18-', {
      'tsconfig.json': originalConfig,
      'src/app.ts': `export const ok: number = 10;\n`,
    });
    const cfgPath = path.join(root, 'tsconfig.json');
    const hashBefore = sha256(cfgPath);

    const res = await runTypeScriptCheckStage({ projectPath: root });
    const hashAfter = sha256(cfgPath);

    expect(res.ok).toBe(true);
    expect(res.tsconfigPreserved).toBe(true);
    expect(hashAfter).toBe(hashBefore);
    expect(fs.readFileSync(cfgPath, 'utf-8')).toBe(originalConfig);
  });

  it('19. no instala dependencias desde Internet ni modifica package.json ni crea node_modules', async () => {
    const pkgJson = JSON.stringify({
      name: 'offline-check',
      version: '1.0.0',
      dependencies: { 'definitely-not-installed-pkg': '^1.0.0' },
    }, null, 2);
    const root = createWorkspace('minato-ts-case19-', {
      'package.json': pkgJson,
      'src/index.ts': `import x from 'definitely-not-installed-pkg';\nexport const val = x;\n`,
    });

    const res = await runTypeScriptCheckStage({ projectPath: root });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.categories.missing_external_dependency).toBeGreaterThanOrEqual(1);
    expect(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')).toBe(pkgJson);
    expect(fs.existsSync(path.join(root, 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'package-lock.json'))).toBe(false);
  });

  it('20. garantiza que E_TYPESCRIPT=NOT_RUN bloquea PASSED cuando la etapa es obligatoria', () => {
    const root = createWorkspace('minato-ts-case20-', {
      'src/index.ts': `export const answer: number = 42;\n`,
    });

    const report = runLayeredValidation({
      projectPath: root,
      typecheck: {
        executed: false,
        ok: null,
        summary: 'TypeScript NOT_RUN: compilador no disponible.',
      },
      requireTypecheckWhenApplicable: true,
      requireBuildWhenApplicable: false,
      requireTestsWhenApplicable: false,
      requireIntegrationWhenApplicable: false,
      requireHttpTestsWhenApplicable: false,
      requireLivePreviewWhenApplicable: false,
      functionalModules: {
        executed: true,
        ok: true,
        summary: 'Módulo verificado.',
      },
    });

    const stageE = report.stages.find((s) => s.id === 'E_TYPESCRIPT');
    expect(stageE?.status).toBe('NOT_RUN');
    expect(report.requiredStages).toContain('E_TYPESCRIPT');
    expect(report.missingRequiredStages).toContain('E_TYPESCRIPT');
    expect(report.canDeclareCompleted).toBe(false);
    expect(report.overallStatus).toBe('INCOMPLETE');
  });
});
