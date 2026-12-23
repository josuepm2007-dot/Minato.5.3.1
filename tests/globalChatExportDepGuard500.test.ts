import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectProjectDependencies } from '../server/capabilities/dependencyInspector.ts';
import {
  extractEsbuildPreviewErrorFiles,
  validatePreviewBundleInWorkspace,
} from '../server/capabilities/livePreviewValidator.ts';
import { runProjectIntegrityInventory } from '../server/engineering/coordination/integrityInventory.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { StudioStore } from '../server/studioStore.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import type { ChatMessageInput } from '../server/types.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
}

function createHarness(
  askImpl: (
    messages: ChatMessageInput[],
    provider: string,
    signal?: AbortSignal,
    opts?: Record<string, unknown>
  ) => string | Promise<string>
) {
  const dataDir = makeTempDir('minato-edg-data-');
  const projectDir = makeTempDir('minato-edg-proj-');
  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker);
  providers.upsert(
    'MockSim',
    {
      name: 'MockSim',
      type: 'openai_compatible',
      url: 'https://api.openai.com/v1/chat/completions',
      model: 'mock-model-v1',
      key: 'mock_test_key_only',
      enabled: true,
    },
    'u-edg'
  );
  const studioStore = new StudioStore(dataDir);
  const workspace = new WorkspaceManager();
  workspace.authorizeProject(projectDir, 'u-edg');
  const uploadStore = new UploadAnalyzerStore();
  const core = new MinatoEngineeringCore(dataDir);
  const continuity = new TaskContinuityManager(dataDir);

  const origFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async () => new Response('offline', { status: 503 })) as typeof fetch;

  const capturedCalls: Array<{
    messages: ChatMessageInput[];
    opts?: Record<string, unknown>;
  }> = [];

  vi.spyOn(providers, 'askStream').mockImplementation(
    async function* (messages, provider, signal, opts) {
      capturedCalls.push({ messages, opts: opts as Record<string, unknown> });
      const text = await askImpl(messages, provider, signal, opts as Record<string, unknown>);
      yield { event: 'chunk', delta: text };
      yield {
        event: 'done',
        response: text,
        providerUsed: provider,
        modelUsed: 'mock-model-v1',
      };
    } as typeof providers.askStream
  );

  const orchestrator = new GlobalOrchestrator(
    providers,
    studioStore,
    workspace,
    uploadStore,
    tracker,
    undefined,
    { engineering: core, continuity }
  );

  return {
    projectDir,
    workspace,
    orchestrator,
    capturedCalls,
    restoreFetch: () => {
      globalThis.fetch = origFetch;
    },
  };
}

async function collectEvents(gen: AsyncGenerator<GlobalChatEvent>): Promise<GlobalChatEvent[]> {
  const events: GlobalChatEvent[] = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

const BROKEN_SITE_FILES: Record<string, string> = {
  'package.json': JSON.stringify(
    {
      name: 'nexus-inventory-regression',
      private: true,
      version: '1.0.0',
      type: 'module',
      dependencies: {
        react: '^18.3.1',
        'react-dom': '^18.3.1',
      },
    },
    null,
    2
  ),
  'index.html': `<!doctype html>
<html lang="es">
  <head><meta charset="UTF-8" /><title>Nexus</title></head>
  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>
</html>
`,
  'src/main.tsx': `import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
createRoot(document.getElementById('root')!).render(<App />);
`,
  'src/App.tsx': `import React from 'react';
import { Projects } from './components/sections/Projects';
import { Services } from './components/sections/Services';
import { Testimonials } from './components/sections/Testimonials';

export function App() {
  return (
    <main>
      <Projects />
      <Services />
      <Testimonials />
    </main>
  );
}
`,
  'src/data/content.ts': `export const siteContent = {
  projects: [{ id: 'p1', title: 'Bodega Norte' }],
  services: [{ id: 's1', title: 'Control de Stock' }],
  testimonials: [{ id: 't1', author: 'Ana', quote: 'Excelente' }],
};
`,
  'src/components/sections/Projects.tsx': `import { projects } from '../../data/content';
import { motion } from 'framer-motion';

export function Projects() {
  return (
    <section>
      {projects.map((p) => (
        <motion.article key={p.id}>{p.title}</motion.article>
      ))}
    </section>
  );
}
`,
  'src/components/sections/Services.tsx': `import { services } from '../../data/content';

export function Services() {
  return (
    <section>
      {services.map((s) => (
        <div key={s.id}>{s.title}</div>
      ))}
    </section>
  );
}
`,
  'src/components/sections/Testimonials.tsx': `import { testimonials } from '../../data/content';

export function Testimonials() {
  return (
    <section>
      {testimonials.map((t) => (
        <blockquote key={t.id}>{t.quote}</blockquote>
      ))}
    </section>
  );
}
`,
};

const REPAIRED_CONTENT_TS = `export const projects = [{ id: 'p1', title: 'Bodega Norte' }];
export const services = [{ id: 's1', title: 'Control de Stock' }];
export const testimonials = [{ id: 't1', author: 'Ana', quote: 'Excelente' }];

export const siteContent = {
  projects,
  services,
  testimonials,
};
`;

const REPAIRED_PACKAGE_JSON = JSON.stringify(
  {
    name: 'nexus-inventory-regression',
    private: true,
    version: '1.0.0',
    type: 'module',
    dependencies: {
      react: '^18.3.1',
      'react-dom': '^18.3.1',
      'framer-motion': '^11.15.0',
    },
  },
  null,
  2
);

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});

describe('MINATO 5.0.0 — Global Chat Export & Dependency Guard', () => {
  it('1. runProjectIntegrityInventory sets targetFile on named and default MISSING_EXPORT issues', () => {
    const projectDir = makeTempDir('minato-inv-target-');
    writeFiles(projectDir, {
      ...BROKEN_SITE_FILES,
      'src/components/sections/Hero.tsx': `import defaultContent from '../../data/content';\nexport const Hero = () => <h1>{defaultContent.projects.length}</h1>;\n`,
    });

    const inv = runProjectIntegrityInventory(projectDir);
    expect(inv.ok).toBe(false);

    const missingExports = inv.issues.filter((i) => i.code === 'MISSING_EXPORT');
    expect(missingExports.length).toBeGreaterThanOrEqual(4);
    for (const iss of missingExports) {
      expect(iss.targetFile).toBe('src/data/content.ts');
    }

    const undeclaredDeps = inv.issues.filter((i) => i.code === 'UNDECLARED_DEPENDENCY');
    expect(undeclaredDeps.some((i) => i.packageName === 'framer-motion')).toBe(true);
  });

  it('2. extractEsbuildPreviewErrorFiles extracts importers, prioritizes target modules, maps bare packages to package.json, and rejects unsafe paths', () => {
    const projectDir = makeTempDir('minato-esbuild-parse-');
    const sampleError = [
      'Build failed with 5 errors:',
      'src/components/sections/Projects.tsx:1:9: ERROR: No matching export in "src/data/content.ts" for import "projects"',
      'src/components/sections/Services.tsx:1:9: ERROR: No matching export in "src/data/content.ts" for import "services"',
      'src/components/sections/Testimonials.tsx:1:9: ERROR: No matching export in "src/data/content.ts" for import "testimonials"',
      'src/components/sections/Projects.tsx:2:23: ERROR: Could not resolve "framer-motion"',
      '../outside-secret.ts:1:1: ERROR: No matching export in "../../etc/passwd" for import "secret"',
      'node_modules/react/index.js:1:1: ERROR: Could not resolve "./cjs/react.production.min.js"',
      '.git/config:1:1: ERROR: Unexpected token',
    ].join('\n');

    const parsed = extractEsbuildPreviewErrorFiles(sampleError, projectDir);

    expect(parsed.priorityTargetFiles).toContain('src/data/content.ts');
    expect(parsed.priorityTargetFiles).toContain('package.json');
    expect(parsed.files).toContain('src/components/sections/Projects.tsx');
    expect(parsed.files).toContain('src/components/sections/Services.tsx');
    expect(parsed.files).toContain('src/components/sections/Testimonials.tsx');
    expect(parsed.files).toContain('src/data/content.ts');

    const allReturned = [...parsed.priorityTargetFiles, ...parsed.files];
    expect(allReturned.every((p) => !p.includes('..'))).toBe(true);
    expect(allReturned.every((p) => !p.startsWith('node_modules'))).toBe(true);
    expect(allReturned.every((p) => !p.startsWith('.git'))).toBe(true);
    expect(allReturned.every((p) => !p.includes('passwd'))).toBe(true);
  });

  it('3. [SIMULATED_LLM] Global Chat writeProtocol instructs export/dep contracts and post-validation repair targets src/data/content.ts and package.json', async () => {
    const repairPrompts: string[] = [];
    let writeWaveSawExportRule = false;
    let writeWaveSawDepRule = false;
    let emittedInitialProject = false;

    const h = createHarness((messages, _provider, _signal, opts) => {
      const telemetry = (opts?.telemetry || {}) as { taskType?: string };
      const combinedAll = messages.map((m) => m.content).join('\n');
      const combinedUser = messages
        .filter((m) => m.role === 'user')
        .map((m) => m.content)
        .join('\n');

      if (combinedAll.includes('CONTRATO DE EXPORTS/IMPORTS')) {
        writeWaveSawExportRule = true;
      }
      if (combinedAll.includes('DEPENDENCIAS EN package.json')) {
        writeWaveSawDepRule = true;
      }

      if (telemetry.taskType === 'post_validation_repair') {
        repairPrompts.push(combinedUser);

        return [
          'Corrijo exports nombrados en src/data/content.ts y declaro framer-motion en package.json.',
          '```minato-actions',
          JSON.stringify({
            files: [
              { path: 'src/data/content.ts', action: 'update', content: REPAIRED_CONTENT_TS },
              { path: 'package.json', action: 'update', content: REPAIRED_PACKAGE_JSON },
            ],
          }),
          '```',
        ].join('\n');
      }

      if (combinedUser.includes('Devuelve SOLO JSON válido')) {
        return JSON.stringify({
          plan: 'Crear aplicación web React/Vite.',
          tasks: {},
          dependencies: {},
        });
      }

      if (!emittedInitialProject && combinedAll.includes('minato-actions')) {
        emittedInitialProject = true;
        return [
          'Genero la estructura inicial del proyecto React/Vite.',
          '```minato-actions',
          JSON.stringify({
            files: Object.entries(BROKEN_SITE_FILES).map(([filePath, content]) => ({
              path: filePath,
              action: 'create',
              content,
            })),
          }),
          '```',
        ].join('\n');
      }

      return 'Trabajo coordinado completado.';
    });

    try {
      const events = await collectEvents(
        h.orchestrator.runStream({
          ownerUid: 'u-edg',
          instruction: 'Crea una aplicación web React con secciones de proyectos, servicios y testimonios en src/data/content.ts',
          mode: 'parallel',
          coordinationMode: 'auto',
          agentIds: ['agent-frontend-dev'],
          allowWorkspaceWrite: true,
          maxRounds: 1,
          projectPath: h.projectDir,
        })
      );

      const runDone = events.find((e) => e.event === 'run_done');
      expect(runDone?.event).toBe('run_done');

      expect(writeWaveSawExportRule).toBe(true);
      expect(writeWaveSawDepRule).toBe(true);
      expect(repairPrompts.length).toBeGreaterThanOrEqual(1);
      expect(repairPrompts[0]).toContain('--- src/data/content.ts');
      expect(repairPrompts[0]).toContain('--- package.json');
      expect(repairPrompts[0]).toContain('MISSING_EXPORT');
      expect(repairPrompts[0]).toContain('No matching export');
      if (repairPrompts[1]) {
        expect(repairPrompts[1]).not.toContain('[Integridad:MISSING_EXPORT]');
        expect(repairPrompts[1]).not.toContain('[Integridad:UNDECLARED_DEPENDENCY]');
      }

      const invAfter = runProjectIntegrityInventory(h.projectDir);
      expect(invAfter.issues.filter((i) => i.code === 'MISSING_EXPORT')).toHaveLength(0);
      expect(invAfter.issues.filter((i) => i.code === 'UNDECLARED_DEPENDENCY')).toHaveLength(0);

      const depsAfter = inspectProjectDependencies(h.projectDir);
      expect(depsAfter.undeclaredPackages).toHaveLength(0);

      const previewAfter = await validatePreviewBundleInWorkspace(h.workspace, h.projectDir);
      expect(previewAfter.esbuildBundleOk).toBe(true);

      // Confirm siteContent wrapper was preserved alongside named exports
      const contentAfter = fs.readFileSync(path.join(h.projectDir, 'src/data/content.ts'), 'utf-8');
      expect(contentAfter).toContain('export const siteContent');
      expect(contentAfter).toContain('export const projects');
      expect(contentAfter).toContain('export const services');
      expect(contentAfter).toContain('export const testimonials');
    } finally {
      h.restoreFetch();
    }
  }, 30_000);

  it('4. prioritizes src/data/content.ts and package.json ahead of 6+ consumer files in repair budget', async () => {
    const manyFiles: Record<string, string> = {
      ...BROKEN_SITE_FILES,
      'src/components/sections/Extra1.tsx': `import { projects } from '../../data/content';\nexport const Extra1 = () => <div>{projects.length}</div>;\n`,
      'src/components/sections/Extra2.tsx': `import { services } from '../../data/content';\nexport const Extra2 = () => <div>{services.length}</div>;\n`,
      'src/components/sections/Extra3.tsx': `import { testimonials } from '../../data/content';\nexport const Extra3 = () => <div>{testimonials.length}</div>;\n`,
      'src/components/sections/Extra4.tsx': `import { projects } from '../../data/content';\nexport const Extra4 = () => <div>{projects.length}</div>;\n`,
    };
    manyFiles['src/App.tsx'] = `import React from 'react';
import { Projects } from './components/sections/Projects';
import { Services } from './components/sections/Services';
import { Testimonials } from './components/sections/Testimonials';
import { Extra1 } from './components/sections/Extra1';
import { Extra2 } from './components/sections/Extra2';
import { Extra3 } from './components/sections/Extra3';
import { Extra4 } from './components/sections/Extra4';
export function App() {
  return <main><Projects /><Services /><Testimonials /><Extra1 /><Extra2 /><Extra3 /><Extra4 /></main>;
}
`;

    const repairPrompts: string[] = [];
    let emitted = false;

    const h = createHarness((messages, _provider, _signal, opts) => {
      const telemetry = (opts?.telemetry || {}) as { taskType?: string };
      const combinedAll = messages.map((m) => m.content).join('\n');
      const combinedUser = messages
        .filter((m) => m.role === 'user')
        .map((m) => m.content)
        .join('\n');

      if (telemetry.taskType === 'post_validation_repair') {
        repairPrompts.push(combinedUser);
        return [
          '```minato-actions',
          JSON.stringify({
            files: [
              { path: 'src/data/content.ts', action: 'update', content: REPAIRED_CONTENT_TS },
              { path: 'package.json', action: 'update', content: REPAIRED_PACKAGE_JSON },
            ],
          }),
          '```',
        ].join('\n');
      }

      if (combinedUser.includes('Devuelve SOLO JSON válido')) {
        return JSON.stringify({ plan: 'Plan directo.', tasks: {}, dependencies: {} });
      }

      if (!emitted && combinedAll.includes('minato-actions')) {
        emitted = true;
        return [
          '```minato-actions',
          JSON.stringify({
            files: Object.entries(manyFiles).map(([filePath, content]) => ({
              path: filePath,
              action: 'create',
              content,
            })),
          }),
          '```',
        ].join('\n');
      }

      return 'Completado.';
    });

    try {
      await collectEvents(
        h.orchestrator.runStream({
          ownerUid: 'u-edg',
          instruction: 'Crea un sitio React con múltiples secciones compartiendo src/data/content.ts',
          mode: 'parallel',
          coordinationMode: 'auto',
          agentIds: ['agent-frontend-dev'],
          allowWorkspaceWrite: true,
          maxRounds: 1,
          projectPath: h.projectDir,
        })
      );

      expect(repairPrompts.length).toBeGreaterThanOrEqual(1);
      expect(repairPrompts[0]).toContain('--- src/data/content.ts');
      expect(repairPrompts[0]).toContain('--- package.json');

      const invAfter = runProjectIntegrityInventory(h.projectDir);
      expect(invAfter.issues.filter((i) => i.code === 'MISSING_EXPORT')).toHaveLength(0);
      expect(invAfter.issues.filter((i) => i.code === 'UNDECLARED_DEPENDENCY')).toHaveLength(0);
    } finally {
      h.restoreFetch();
    }
  }, 30_000);

  it('5. validatePreviewBundleInWorkspace flags missing local HTML script.js and styles.css and extracts the HTML file for repair', async () => {
    const projectDir = makeTempDir('minato-missing-html-assets-');
    writeFiles(projectDir, {
      'nexus-digital/public/index.html': `<!DOCTYPE html>
<html lang="es">
  <head>
    <meta charset="UTF-8" />
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <h1>Nexus Digital</h1>
    <script src="script.js"></script>
  </body>
</html>
`,
    });

    const ws = new WorkspaceManager();
    ws.authorizeProject(projectDir, 'u-edg');

    const before = await validatePreviewBundleInWorkspace(ws, projectDir);
    expect(before.esbuildBundleOk).toBe(false);
    expect(before.missingLocalScripts).toEqual(['script.js']);
    expect(before.missingLocalStylesheets).toEqual(['styles.css']);
    expect(before.esbuildBundleError).toContain('Script local no encontrado: "script.js"');

    const parsed = extractEsbuildPreviewErrorFiles(before.esbuildBundleError || '', projectDir);
    expect(parsed.priorityTargetFiles).toContain('nexus-digital/public/index.html');

    writeFiles(projectDir, {
      'nexus-digital/public/styles.css': 'body { margin: 0; }',
      'nexus-digital/public/script.js': 'console.log("ok");',
    });

    const after = await validatePreviewBundleInWorkspace(ws, projectDir);
    expect(after.esbuildBundleOk).toBe(true);
    expect(after.missingLocalScripts).toBeUndefined();
    expect(after.missingLocalStylesheets).toBeUndefined();
  });

  it('6. integrityInventory and validatePreviewBundleInWorkspace catch broken secondary HTML assets and duplicate nested index.html even when root index.html is valid', async () => {
    const projectDir = makeTempDir('minato-secondary-html-guard-');
    writeFiles(projectDir, {
      'package.json': JSON.stringify({
        name: 'root-app',
        type: 'module',
        dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1' },
      }),
      'index.html': `<!doctype html><html><body><div id="root"></div><script type="module" src="./src/main.tsx"></script></body></html>`,
      'src/main.tsx': `import React from 'react';\nimport { createRoot } from 'react-dom/client';\ncreateRoot(document.getElementById('root')!).render(<div>OK</div>);\n`,
      'nexus-digital/public/index.html': `<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><script src="script.js"></script></body></html>`,
      'cafe-aurora/index.html': `<!doctype html><html><body><h1>Cafe Aurora</h1></body></html>`,
    });

    const inv = runProjectIntegrityInventory(projectDir);
    expect(inv.ok).toBe(false);
    expect(
      inv.issues.some(
        (i) =>
          i.code === 'MISSING_INTERNAL_MODULE' &&
          i.severity === 'critical' &&
          i.file === 'nexus-digital/public/index.html' &&
          i.specifier === 'script.js'
      )
    ).toBe(true);
    expect(
      inv.issues.some(
        (i) =>
          i.code === 'MISSING_INTERNAL_MODULE' &&
          i.severity === 'warning' &&
          i.file === 'nexus-digital/public/index.html' &&
          i.specifier === 'styles.css'
      )
    ).toBe(true);
    expect(
      inv.issues.some(
        (i) =>
          i.code === 'ARCHITECTURE_CONFLICT' &&
          i.severity === 'warning' &&
          i.file === 'cafe-aurora/index.html'
      )
    ).toBe(true);

    const ws = new WorkspaceManager();
    ws.authorizeProject(projectDir, 'u-edg');
    const preview = await validatePreviewBundleInWorkspace(ws, projectDir);
    expect(preview.esbuildBundleOk).toBe(true);
    expect(preview.secondaryHtmlIssues).toEqual([
      {
        htmlFile: 'nexus-digital/public/index.html',
        missingScripts: ['script.js'],
        missingStylesheets: ['styles.css'],
      },
    ]);
  });
});
