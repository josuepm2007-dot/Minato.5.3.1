import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  runLayeredValidation,
  runProjectIntegrityInventory,
} from '../server/engineering/coordination/integrityInventory.ts';
import {
  assertSafeWorkspaceRelativeFile,
  runFunctionalModulesStage,
  runHttpTestsStage,
  runIntegrationTestsStage,
} from '../server/engineering/coordination/stageValidators.ts';

const tempDirs: string[] = [];

function makeTempProject(name: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `minato-stageval-${name}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
  return dir;
}

function isPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(250);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

afterAll(() => {
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe('MINATO 4.8.0 Stage Validators — H_INTEGRATION_TESTS', () => {
  it('1. Ejecuta y aprueba pruebas de integración reales (node:test)', async () => {
    const dir = makeTempProject('int-pass', {
      'package.json': JSON.stringify({ name: 'int-pass-app', type: 'module' }),
      'server/service.mjs': 'export function sum(a, b) { return a + b; }\n',
      'tests/integration/service.integration.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { sum } from '../../server/service.mjs';

test('integration sum works end-to-end', () => {
  assert.equal(sum(2, 3), 5);
});
`,
    });

    const res = await runIntegrationTestsStage({ projectPath: dir, runId: 'run-int-1' });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.framework).toBe('node:test');
    expect(res.exitCode).toBe(0);
    expect(res.runId).toBe('run-int-1');
    expect(res.detectedFiles).toContain('tests/integration/service.integration.test.mjs');
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('2. Detecta fallo real en pruebas de integración y devuelve FAIL con exitCode != 0', async () => {
    const dir = makeTempProject('int-fail', {
      'package.json': JSON.stringify({ name: 'int-fail-app', type: 'module' }),
      'tests/integration/broken.int.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';

test('failing integration assertion', () => {
  assert.equal(1, 2);
});
`,
    });

    const res = await runIntegrationTestsStage({ projectPath: dir, runId: 'run-int-2' });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.exitCode).not.toBe(0);
    expect(res.issues && res.issues.length).toBeGreaterThan(0);
  });

  it('3. Mantiene NOT_RUN cuando integración es obligatoria pero no existe suite ni comando ejecutable', async () => {
    const dir = makeTempProject('int-not-run', {
      'package.json': JSON.stringify({
        name: 'fs-no-int-suite',
        type: 'module',
        dependencies: { express: '^4.21.0', react: '^19.0.0' },
      }),
      'server/app.mjs': `import express from 'express'; const app = express(); app.get('/api/items', (_q, s) => s.json([])); export default app;\n`,
      'src/App.tsx': `import React from 'react'; export const load = () => fetch('/api/items'); export default () => null;\n`,
      'tests/unit.test.mjs': `import test from 'node:test'; test('unit only', () => {});\n`,
    });

    const res = await runIntegrationTestsStage({ projectPath: dir });
    expect(res.executed).toBe(false);
    expect(res.ok).toBeNull();
    expect(res.notApplicable).toBeFalsy();
    expect(res.reason).toBeTruthy();
  });

  it('3b. Rechaza script test:integration con operadores de shell peligrosos (NOT_RUN)', async () => {
    const dir = makeTempProject('int-unsafe-script', {
      'package.json': JSON.stringify({
        name: 'int-unsafe',
        type: 'module',
        scripts: { 'test:integration': 'node --test tests/ && echo hacked' },
      }),
      'tests/integration/a.test.mjs': `import test from 'node:test'; test('a', () => {});\n`,
    });

    const res = await runIntegrationTestsStage({ projectPath: dir });
    expect(res.executed).toBe(false);
    expect(res.ok).toBeNull();
    expect(res.reason).toMatch(/shell/i);
  });

  it('11. Marca NOT_APPLICABLE cuando el proyecto solo tiene pruebas unitarias o es librería sin integración', async () => {
    const dir = makeTempProject('int-na', {
      'package.json': JSON.stringify({ name: 'pure-lib', type: 'module', main: 'src/math.mjs' }),
      'src/math.mjs': 'export const double = (n) => n * 2;\n',
      'tests/math.test.mjs': `import test from 'node:test'; import assert from 'node:assert/strict'; import { double } from '../src/math.mjs'; test('unit', () => assert.equal(double(3), 6));\n`,
    });

    const res = await runIntegrationTestsStage({ projectPath: dir });
    expect(res.executed).toBe(false);
    expect(res.notApplicable).toBe(true);
  });
});

describe('MINATO 4.8.0 Stage Validators — I_HTTP_TESTS', () => {
  it('4 y 16. Inicia servidor HTTP aislado en loopback, verifica endpoints GET y limpia el proceso y puerto', async () => {
    const dir = makeTempProject('http-pass', {
      'package.json': JSON.stringify({ name: 'http-pass-api', type: 'module' }),
      'server.mjs': `import http from 'node:http';
const port = Number(process.env.PORT || 0);
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'demo' }));
    return;
  }
  if (req.url === '/status') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('alive');
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
    });

    const res = await runHttpTestsStage({ projectPath: dir, runId: 'run-http-1' });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.serverStarted).toBe(true);
    expect(res.serverStopped).toBe(true);
    expect(res.port).toBeGreaterThanOrEqual(1024);
    expect(res.endpointsTested.length).toBeGreaterThanOrEqual(2);
    expect(res.endpointsTested.every((e) => e.ok)).toBe(true);
    const health = res.endpointsTested.find((e) => e.path === '/api/health');
    expect(health?.status).toBe(200);
    expect(health?.jsonValid).toBe(true);

    // Ensure spawned server is cleanly stopped and no longer listening
    const stillOpen = await isPortOpen(res.port!);
    expect(stillOpen).toBe(false);
  });

  it('5. Detecta HTTP 500 y JSON malformado como FAIL real', async () => {
    const dir = makeTempProject('http-fail-ep', {
      'package.json': JSON.stringify({ name: 'http-fail-api', type: 'module' }),
      'server.mjs': `import http from 'node:http';
const port = Number(process.env.PORT || 0);
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
    return;
  }
  if (req.url === '/api/bad-json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{not-valid-json');
    return;
  }
  res.writeHead(200);
  res.end('ok');
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
    });

    const res = await runHttpTestsStage({ projectPath: dir });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.serverStarted).toBe(true);
    expect(res.serverStopped).toBe(true);
    expect(res.endpointsTested.find((e) => e.path === '/api/health')?.ok).toBe(false);
    expect(res.endpointsTested.find((e) => e.path === '/api/bad-json')?.jsonValid).toBe(false);
    expect(await isPortOpen(res.port!)).toBe(false);
  });

  it('5b. Detecta servidor HTTP que falla al arrancar como FAIL', async () => {
    const dir = makeTempProject('http-crash', {
      'package.json': JSON.stringify({ name: 'http-crash-api', type: 'module' }),
      'server.mjs': `import http from 'node:http';
http.createServer(() => {}).listen(0);
throw new Error('Crash intencional en startup');
`,
    });

    const res = await runHttpTestsStage({ projectPath: dir });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.serverStarted).toBe(false);
    expect(res.serverStopped).toBe(true);
  });

  it('6. Mantiene NOT_RUN cuando existen rutas HTTP pero no un punto de entrada ejecutable', async () => {
    const dir = makeTempProject('http-not-run', {
      'package.json': JSON.stringify({
        name: 'http-no-entry',
        type: 'module',
        dependencies: { express: '^4.21.0' },
      }),
      'routes/items.mjs': `export function registerRoutes(router) { router.get('/api/items', (_q, s) => s.json([])); }\n`,
    });

    const res = await runHttpTestsStage({ projectPath: dir });
    expect(res.executed).toBe(false);
    expect(res.ok).toBeNull();
    expect(res.notApplicable).toBeFalsy();
  });

  it('10. Marca NOT_APPLICABLE en proyectos frontend o librería sin servidor HTTP', async () => {
    const dir = makeTempProject('http-na', {
      'package.json': JSON.stringify({ name: 'static-lib', type: 'module', main: 'src/index.mjs' }),
      'src/index.mjs': 'export const greet = (name) => `Hola ${name}`;\n',
    });

    const res = await runHttpTestsStage({ projectPath: dir });
    expect(res.executed).toBe(false);
    expect(res.notApplicable).toBe(true);
  });

  it('16b. Deduplica ejecuciones concurrentes de I_HTTP_TESTS sobre el mismo workspace', async () => {
    const dir = makeTempProject('http-dedup', {
      'package.json': JSON.stringify({ name: 'http-dedup-api', type: 'module' }),
      'server.mjs': `import http from 'node:http';
const port = Number(process.env.PORT || 0);
const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
  res.writeHead(200); res.end('root');
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
    });

    const [a, b] = await Promise.all([
      runHttpTestsStage({ projectPath: dir }),
      runHttpTestsStage({ projectPath: dir }),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(a.port).toBe(b.port);
    expect(await isPortOpen(a.port!)).toBe(false);
  });
});

describe('MINATO 4.8.0 Stage Validators — K_FUNCTIONAL_MODULES', () => {
  it('7. Verifica módulos funcionales reales mediante carga en runtime aislado y compilación esbuild', async () => {
    const dir = makeTempProject('mod-pass', {
      'package.json': JSON.stringify({ name: 'mod-pass-app', type: 'module', main: 'server/core.mjs' }),
      'server/core.mjs': 'export function add(a, b) { return a + b; }\nexport const VERSION = "1.0.0";\n',
      'shared/format.mjs': 'export function fmt(x) { return String(x).trim(); }\n',
      'src/widget.ts': 'export interface Widget { id: string }\nexport function createWidget(id: string): Widget { return { id }; }\n',
    });

    const res = await runFunctionalModulesStage({ projectPath: dir, runId: 'run-mod-1' });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.failedModules).toEqual([]);
    expect(res.missingMandatory).toEqual([]);
    expect(res.mandatoryCount).toBeGreaterThanOrEqual(1);
    expect(res.sharedCount).toBeGreaterThanOrEqual(1);
    expect(res.modules.find((m) => m.path === 'server/core.mjs')?.verificationMethod).toBe('runtime_import');
    expect(res.modules.find((m) => m.path === 'server/core.mjs')?.exports).toContain('add');
  });

  it('8. Detecta módulo funcional defectuoso que lanza error en runtime o tiene export roto', async () => {
    const dir = makeTempProject('mod-fail', {
      'package.json': JSON.stringify({ name: 'mod-fail-app', type: 'module', main: 'server/bad.mjs' }),
      'server/helper.mjs': 'export function realFn() { return 1; }\n',
      'server/bad.mjs': `import { missingFn } from './helper.mjs';
throw new Error('Fallo de inicialización en módulo');
export const x = missingFn();
`,
    });

    const res = await runFunctionalModulesStage({ projectPath: dir });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.failedModules).toContain('server/bad.mjs');
    expect(res.issues && res.issues.length).toBeGreaterThan(0);
  });

  it('9. Detecta módulo obligatorio ausente declarado en package.json / index.html', async () => {
    const dir = makeTempProject('mod-missing', {
      'package.json': JSON.stringify({ name: 'mod-missing-app', type: 'module', main: 'server/entry.mjs' }),
      'index.html': '<!doctype html><html><body><script type="module" src="/src/missing.ts"></script></body></html>',
    });

    const res = await runFunctionalModulesStage({ projectPath: dir });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.missingMandatory).toContain('server/entry.mjs');
    expect(res.missingMandatory).toContain('src/missing.ts');
  });
});

describe('MINATO 4.8.0 Stage Validators — Integridad, Seguridad y Aislamiento', () => {
  it('12. Proyecto completo con todas las etapas aprobadas alcanza PASSED y canDeclareCompleted=true', async () => {
    const dir = makeTempProject('all-passed', {
      'package.json': JSON.stringify({ name: 'complete-http-app', type: 'module', main: 'server.mjs' }),
      'server.mjs': `import http from 'node:http';
const port = Number(process.env.PORT || 0);
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(200);
  res.end('ok');
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
      'server/logic.mjs': 'export function calc(x) { return x * 10; }\n',
      'tests/integration/logic.int.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { calc } from '../../server/logic.mjs';
test('calc integration', () => assert.equal(calc(4), 40));
`,
    });

    const inv = runProjectIntegrityInventory(dir);
    const [h, i, k] = await Promise.all([
      runIntegrationTestsStage({ projectPath: dir, inventory: inv }),
      runHttpTestsStage({ projectPath: dir, inventory: inv }),
      runFunctionalModulesStage({ projectPath: dir, inventory: inv }),
    ]);

    const report = runLayeredValidation({
      projectPath: dir,
      inventory: inv,
      unitTests: { executed: true, ok: true, summary: 'unit ok' },
      integrationTests: h,
      httpTests: i,
      functionalModules: k,
    });

    expect(report.stages.find((s) => s.id === 'H_INTEGRATION_TESTS')?.status).toBe('PASS');
    expect(report.stages.find((s) => s.id === 'I_HTTP_TESTS')?.status).toBe('PASS');
    expect(report.stages.find((s) => s.id === 'K_FUNCTIONAL_MODULES')?.status).toBe('PASS');
    expect(report.missingRequiredStages).toEqual([]);
    expect(report.canDeclareCompleted).toBe(true);
    expect(report.overallStatus).toBe('PASSED');
  });

  it('13. Proyecto con etapa obligatoria NOT_RUN permanece INCOMPLETE', async () => {
    const dir = makeTempProject('incomplete-not-run', {
      'package.json': JSON.stringify({
        name: 'incomplete-fs',
        type: 'module',
        dependencies: { express: '^4.21.0', react: '^19.0.0' },
      }),
      'server.mjs': `import express from 'express'; const app = express(); app.get('/api/data', (_q, s) => s.json({ ok: true })); export default app;\n`,
      'src/App.tsx': `import React from 'react'; export const go = () => fetch('/api/data'); export default () => null;\n`,
    });

    const inv = runProjectIntegrityInventory(dir);
    const h = await runIntegrationTestsStage({ projectPath: dir, inventory: inv });
    expect(h.executed).toBe(false);

    const report = runLayeredValidation({
      projectPath: dir,
      inventory: inv,
      typecheck: { executed: true, ok: true, summary: 'tsc ok' },
      integrationTests: h,
      httpTests: { executed: true, ok: true, summary: 'http ok' },
      livePreview: { executed: true, ok: true, summary: 'preview ok' },
      functionalModules: { executed: true, ok: true, summary: 'modules ok' },
    });

    expect(report.stages.find((s) => s.id === 'H_INTEGRATION_TESTS')?.status).toBe('NOT_RUN');
    expect(report.missingRequiredStages).toContain('H_INTEGRATION_TESTS');
    expect(report.canDeclareCompleted).toBe(false);
    expect(report.overallStatus).toBe('INCOMPLETE');
  });

  it('14. Fallo real en una etapa produce FAILED aunque otras etapas sigan NOT_RUN', async () => {
    const dir = makeTempProject('real-fail-with-pending', {
      'package.json': JSON.stringify({
        name: 'fail-and-pending',
        type: 'module',
        dependencies: { express: '^4.21.0', react: '^19.0.0' },
      }),
      'server.mjs': `import express from 'express'; const app = express(); app.get('/api/data', (_q, s) => s.json({ ok: true })); export default app;\n`,
      'src/App.tsx': `import React from 'react'; export const go = () => fetch('/api/data'); export default () => null;\n`,
      'tests/integration/fail.int.test.mjs': `import test from 'node:test'; import assert from 'node:assert/strict'; test('boom', () => assert.fail('fail'));\n`,
    });

    const inv = runProjectIntegrityInventory(dir);
    const h = await runIntegrationTestsStage({ projectPath: dir, inventory: inv });
    expect(h.executed).toBe(true);
    expect(h.ok).toBe(false);

    const report = runLayeredValidation({
      projectPath: dir,
      inventory: inv,
      integrationTests: h,
    });

    expect(report.stages.find((s) => s.id === 'H_INTEGRATION_TESTS')?.status).toBe('FAIL');
    expect(report.canDeclareCompleted).toBe(false);
    expect(report.overallStatus).toBe('FAILED');
  });

  it('15. Bloquea rutas relativas maliciosas, absolutas, symlinks externos y ejecución sobre la raíz de MINATO', async () => {
    const dir = makeTempProject('sec-confine', {
      'package.json': JSON.stringify({ name: 'sec-test', type: 'module' }),
      'server/safe.mjs': 'export const ok = true;\n',
    });
    const outsideDir = makeTempProject('sec-outside', {
      'evil.mjs': 'export const bad = true;\n',
    });
    const linkPath = path.join(dir, 'server/escape.mjs');
    fs.symlinkSync(path.join(outsideDir, 'evil.mjs'), linkPath);

    expect(assertSafeWorkspaceRelativeFile('../secret.mjs', dir).ok).toBe(false);
    expect(assertSafeWorkspaceRelativeFile('/etc/passwd', dir).ok).toBe(false);
    expect(assertSafeWorkspaceRelativeFile('.env', dir).ok).toBe(false);
    expect(assertSafeWorkspaceRelativeFile('server/escape.mjs', dir).ok).toBe(false);
    expect(assertSafeWorkspaceRelativeFile('server/safe.mjs', dir).ok).toBe(true);

    // Executing directly on MINATO host root must be blocked safely
    const selfHttp = await runHttpTestsStage({ projectPath: process.cwd() });
    expect(selfHttp.executed).toBe(false);
    expect(selfHttp.reason).toMatch(/MINATO/i);

    const selfInt = await runIntegrationTestsStage({ projectPath: process.cwd() });
    expect(selfInt.executed).toBe(false);
    expect(selfInt.reason).toMatch(/MINATO/i);
  });
});
