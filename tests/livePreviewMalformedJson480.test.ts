import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { bundlePreviewModuleWithEsbuild } from '../server/capabilities/livePreviewValidator.ts';
import { inspectFileCompleteness } from '../server/engineering/incrementalBuilder.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `minato-preview-json-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe('Live Studio esbuild preview — resilience against malformed/commented package.json & tsconfig.json', () => {
  it('compiles a nested module even when parent ../package.json and ../tsconfig.json contain comment placeholders', async () => {
    const parent = makeTempDir('parent-bad');
    const sub = path.join(parent, 'app');
    fs.mkdirSync(path.join(sub, 'src'), { recursive: true });
    fs.writeFileSync(path.join(parent, 'package.json'), '/* contenido JSON completo */', 'utf-8');
    fs.writeFileSync(path.join(parent, 'tsconfig.json'), '/* contenido JSON completo */', 'utf-8');
    fs.writeFileSync(
      path.join(sub, 'src', 'helper.ts'),
      'export const greet = (name: string) => `Hola ${name}`;\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(sub, 'src', 'styles.css'),
      '.app { color: #10b981; }\n',
      'utf-8'
    );
    const entry = path.join(sub, 'src', 'main.tsx');
    fs.writeFileSync(
      entry,
      'import "./styles.css";\nimport { greet } from "./helper";\nexport const msg = greet("Minato");\nconsole.log(msg);\n',
      'utf-8'
    );

    const result = await bundlePreviewModuleWithEsbuild(entry, sub, true);
    expect(result.code).toContain('Hola ');
    expect(result.code).toContain('data-minato-css');
  });

  it('compiles cleanly when project tsconfig.json uses JSONC comments and trailing commas', async () => {
    const proj = makeTempDir('jsonc-tsconfig');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(proj, 'tsconfig.json'),
      '{\n  // comment in tsconfig\n  "compilerOptions": {\n    "jsx": "react-jsx",\n    "target": "ES2022",\n  },\n}\n',
      'utf-8'
    );
    const entry = path.join(proj, 'src', 'index.ts');
    fs.writeFileSync(entry, 'export const ok = true;\nconsole.log(ok);\n', 'utf-8');

    const result = await bundlePreviewModuleWithEsbuild(entry, proj, true);
    expect(result.code).toContain('console.log');
  });

  it('incrementalBuilder rejects comment-only JSON placeholders like /* contenido JSON completo */', () => {
    const report = inspectFileCompleteness('package.json', '/* contenido JSON completo */');
    expect(report.complete).toBe(false);
    expect(report.truncated).toBe(true);
    expect(report.issues.length).toBeGreaterThan(0);
  });

  it('bundlePreviewModuleWithEsbuild emits a clear HTML-in-JS diagnostic instead of JSX syntax error', async () => {
    const proj = makeTempDir('html-in-js');
    fs.mkdirSync(path.join(proj, 'src', 'js'), { recursive: true });
    const badJs = path.join(proj, 'src', 'js', 'config.js');
    fs.writeFileSync(badJs, '<!DOCTYPE html><html><body>oops</body></html>', 'utf-8');

    await expect(bundlePreviewModuleWithEsbuild(badJs, proj, true)).rejects.toThrow(
      /contiene un documento HTML/i
    );
  });

  it('incrementalBuilder rejects HTML documents mistakenly saved inside .js files', () => {
    const report = inspectFileCompleteness(
      'src/js/config.js',
      '<!DOCTYPE html><html lang="es"><head></head><body></body></html>'
    );
    expect(report.complete).toBe(false);
    expect(report.truncated).toBe(true);
    expect(report.issues.some((i) => /HTML/i.test(i))).toBe(true);
  });
});
