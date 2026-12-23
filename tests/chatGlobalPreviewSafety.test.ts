import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLiveStudioWorkspaceValidation } from '../server/capabilities/livePreviewValidator.ts';
import { runProjectIntegrityInventory } from '../server/engineering/coordination/integrityInventory.ts';
import { runTypeScriptCheckStage } from '../server/engineering/coordination/stageValidators.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import {
  inspectFileCompleteness,
  verifyCrossModuleCompatibility,
} from '../server/engineering/incrementalBuilder.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import {
  extractMinatoActions,
  GlobalOrchestrator,
  type GlobalChatEvent,
} from '../server/orchestrator.ts';
import { ProviderRegistry } from '../server/providers.ts';
import {
  createLivePreviewMiddleware,
  createLiveStudioRouter,
} from '../server/routes/liveStudio.ts';
import { StudioStore } from '../server/studioStore.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

function writeProjectFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
}

function jsonChatResponse(content: string) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 40, completion_tokens: 90, total_tokens: 130 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

describe('Chat Global & Live Preview Permanent Error Guards', () => {
  const tempDirs: string[] = [];
  let dnsSpy: ReturnType<typeof vi.spyOn>;
  let origFetch: typeof globalThis.fetch;

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    origFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    dnsSpy.mockRestore();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('1. detects missing exported object member (storageService.getTasks) across integrity, cross-module, and Live Studio validators', async () => {
    const dir = makeTempDir('minato-member-guard-');
    writeProjectFiles(dir, {
      'package.json': JSON.stringify({
        name: 'llamadonexus-repro',
        private: true,
        type: 'module',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      }),
      'index.html': `<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
      'src/services/storageService.ts': `export const storageService = {\n  get<T>(key: string, fallback: T): T {\n    void key;\n    return fallback;\n  },\n  set<T>(key: string, value: T): void {\n    void key;\n    void value;\n  },\n  remove(key: string): void {\n    void key;\n  },\n};\n`,
      'src/services/taskService.tsx': `import { storageService } from './storageService';\nexport const taskService = {\n  list() {\n    return storageService.getTasks();\n  },\n};\n`,
      'src/App.tsx': `import React from 'react';\nimport { taskService } from './services/taskService';\nexport function App() {\n  const items = taskService.list();\n  return <div>{String(items.length)}</div>;\n}\n`,
      'src/main.tsx': `import React from 'react';\nimport { createRoot } from 'react-dom/client';\nimport { App } from './App';\nconst el = document.getElementById('root');\nif (el) createRoot(el).render(<App />);\n`,
    });

    const inv = runProjectIntegrityInventory(dir);
    expect(inv.ok).toBe(false);
    expect(
      inv.issues.some(
        (i) =>
          i.code === 'MISSING_EXPORT' &&
          i.file === 'src/services/taskService.tsx' &&
          i.targetFile === 'src/services/storageService.ts' &&
          i.message.includes('getTasks')
      )
    ).toBe(true);

    const cross = verifyCrossModuleCompatibility(dir, [
      'src/services/storageService.ts',
      'src/services/taskService.tsx',
      'src/App.tsx',
      'src/main.tsx',
    ]);
    expect(cross.ok).toBe(false);
    expect(cross.issues.some((i) => i.reason.includes('getTasks'))).toBe(true);

    const ws = new WorkspaceManager();
    ws.authorizeProject(dir);
    const liveReport = await runLiveStudioWorkspaceValidation(ws, dir);
    expect(liveReport.ok).toBe(false);
  });

  it('2. catches TS2339 missing object method in TypeScript Mode A (existing tsconfig.json without node_modules)', async () => {
    const dir = makeTempDir('minato-ts-mode-a-');
    writeProjectFiles(dir, {
      'package.json': JSON.stringify({
        name: 'ts-mode-a-repro',
        private: true,
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          jsx: 'react-jsx',
          strict: true,
          noEmit: true,
        },
        include: ['src'],
      }),
      'src/services/storageService.ts': `export const storageService = {\n  get<T>(key: string, fallback: T): T { void key; return fallback; },\n  set<T>(key: string, val: T): void { void key; void val; },\n};\n`,
      'src/services/taskService.ts': `import { storageService } from './storageService';\nexport function loadTasks() {\n  return storageService.getTasks();\n}\n`,
      'src/App.tsx': `import React from 'react';\nimport { loadTasks } from './services/taskService';\nexport function App() {\n  const list = loadTasks();\n  return <div>{String(list)}</div>;\n}\n`,
    });

    expect(fs.existsSync(path.join(dir, 'node_modules'))).toBe(false);
    const res = await runTypeScriptCheckStage({ projectPath: dir });
    expect(res.executed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.mode).toBe('project_tsconfig');
    expect(res.tsconfigPreserved).toBe(true);
    expect(res.sharedTypesReused.some((t) => t.startsWith('@types/react@'))).toBe(true);
    expect(res.diagnostics.some((d) => d.code === 'TS2339' && d.message.includes('getTasks'))).toBe(true);
    expect(res.diagnostics.some((d) => d.message.includes("Cannot find module 'react'"))).toBe(false);
  });

  it('3. prevents bogus JS identifier filenames (React.lazy) and flags duplicate SPA roots, bootstraps, configs, and same-stem files', () => {
    const markdownWithProseIdentifier = [
      'Aquí tienes el lazy loader:',
      '### `React.lazy`',
      '```tsx',
      'export const Demo = () => <div>Demo</div>;',
      '```',
      '',
      'Y el archivo real `src/App.tsx`:',
      '```tsx',
      'export default function App() { return <main>OK</main>; }',
      '```',
    ].join('\n');

    const extracted = extractMinatoActions(markdownWithProseIdentifier, true);
    expect(extracted).toBeTruthy();
    expect(extracted!.files.some((f) => f.path === 'React.lazy')).toBe(false);
    expect(extracted!.files.some((f) => f.path === 'src/App.tsx')).toBe(true);

    const explicitBogus = extractMinatoActions(
      `\`\`\`minato-actions\n${JSON.stringify({
        files: [
          { path: 'React.lazy', action: 'create', content: 'bogus' },
          { path: 'src/index.ts', action: 'create', content: 'export const x = 1;' },
        ],
      })}\n\`\`\``,
      false
    );
    expect(explicitBogus!.files.some((f) => f.path === 'React.lazy')).toBe(false);
    expect(explicitBogus!.files.some((f) => f.path === 'src/index.ts')).toBe(true);

    const dupDir = makeTempDir('minato-dups-');
    writeProjectFiles(dupDir, {
      'package.json': JSON.stringify({ name: 'dup-repro', type: 'module', dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } }),
      'index.html': `<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
      'src/index.html': `<!doctype html><html><body><div id="root"></div><script src="index.tsx"></script></body></html>`,
      'src/main.tsx': `import React from 'react';\nexport const Main = () => <div />;`,
      'src/index.tsx': `import React from 'react';\nexport const Alt = () => <div />;`,
      'src/services/taskService.ts': `export const a = 1;`,
      'src/services/taskService.tsx': `export const b = 2;`,
      'tailwind.config.js': `export default {};`,
      'tailwind.config.cjs': `module.exports = {};`,
      'React.lazy': `{"files": []}`,
    });

    const inv = runProjectIntegrityInventory(dupDir);
    expect(inv.ok).toBe(false);
    expect(inv.issues.some((i) => i.code === 'ARCHITECTURE_CONFLICT' && i.severity === 'critical' && i.file === 'src/index.html')).toBe(true);
    expect(inv.issues.some((i) => i.code === 'MODULE_SYSTEM_MISMATCH' && i.severity === 'critical' && i.file === 'src/index.html')).toBe(true);
    expect(inv.issues.some((i) => i.code === 'DUPLICATE_FILE_CONFLICT' && i.severity === 'critical' && i.file === 'React.lazy')).toBe(true);
    expect(inv.issues.some((i) => i.code === 'DUPLICATE_FILE_CONFLICT' && i.severity === 'critical' && i.file.includes('taskService'))).toBe(true);
    expect(inv.issues.some((i) => i.code === 'DUPLICATE_FILE_CONFLICT' && i.severity === 'critical' && i.file.includes('tailwind.config'))).toBe(true);

    const cross = verifyCrossModuleCompatibility(dupDir, [
      'index.html',
      'src/index.html',
      'src/main.tsx',
      'src/index.tsx',
      'src/services/taskService.ts',
      'src/services/taskService.tsx',
      'tailwind.config.js',
      'tailwind.config.cjs',
      'React.lazy',
    ]);
    expect(cross.ok).toBe(false);
    expect(cross.issues.some((i) => i.fromFile === 'React.lazy')).toBe(true);
    expect(cross.issues.some((i) => i.fromFile.includes('taskService'))).toBe(true);
  });

  it('4. executes Live Preview with type="module" for local TS/JSX scripts even if HTML omitted type="module", and flags non-module secondary HTML in validator', async () => {
    const dir = makeTempDir('minato-preview-module-');
    writeProjectFiles(dir, {
      'package.json': JSON.stringify({
        name: 'preview-module-fix',
        type: 'module',
      }),
      'index.html': `<!doctype html><html><body><div id="root"></div><script src="/src/main.tsx"></script></body></html>`,
      'src/index.html': `<!doctype html><html><body><div id="root"></div><script src="main.tsx"></script></body></html>`,
      'src/helper.ts': `export const greeting = 'Hola desde módulo TS';`,
      'src/main.tsx': `import { greeting } from './helper';\nconst el = document.getElementById('root');\nif (el) el.textContent = greeting;\n`,
    });

    const ws = new WorkspaceManager();
    ws.authorizeProject(dir);
    const liveReport = await runLiveStudioWorkspaceValidation(ws, dir);
    expect(liveReport.ok).toBe(false);
    expect(liveReport.stages.find((s) => s.stage === 'preview')?.status).toBe('FAIL');

    const app = express();
    app.use(express.json());
    app.use('/api/live-studio', createLiveStudioRouter(ws));
    app.use('/live-preview', createLivePreviewMiddleware(ws));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const tokRes = (await (
        await fetch(`http://127.0.0.1:${port}/api/live-studio/preview-token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json()) as { previewUrl: string };

      const html = await (await fetch(`http://127.0.0.1:${port}${tokRes.previewUrl}`)).text();
      expect(html).not.toContain('Error compilando módulo de vista previa');
      expect(html).toContain("s.type = 'module'");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('5. Chat Global post-validation repair automatically fixes storageService.getTasks and deletes duplicate files', async () => {
    const dataDir = makeTempDir('minato-cg-data-');
    const wsDir = makeTempDir('minato-cg-ws-');
    const prevData = process.env.MINATO_DATA_DIR;
    process.env.MINATO_DATA_DIR = dataDir;

    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
    const studioStore = new StudioStore(dataDir);
    const ws = new WorkspaceManager();
    ws.authorizeProject(wsDir, 'test-user');
    const uploadStore = new UploadAnalyzerStore();
    const engineering = new MinatoEngineeringCore(dataDir);
    const orchestrator = new GlobalOrchestrator(
      providers,
      studioStore,
      ws,
      uploadStore,
      tracker,
      undefined,
      { engineering }
    );

    let repairTriggered = false;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('127.0.0.1') || url.includes('localhost')) {
        return origFetch(input, init);
      }

      const bodyStr = String(init?.body || '');
      let reply = 'Revisión completada.';

      if (bodyStr.includes('Devuelve SOLO JSON válido')) {
        reply = JSON.stringify({
          plan: 'Crear gestor de tareas React + TypeScript con almacenamiento en localStorage.',
          tasks: {},
          dependencies: {},
        });
      } else if (bodyStr.includes('REPARACIÓN AUTÓNOMA OBLIGATORIA')) {
        repairTriggered = true;
        // Simulate repair fixing storageService contract, fixing HTML script, and deleting duplicates
        reply = `Reparación aplicada.\n\`\`\`minato-actions\n${JSON.stringify({
          files: [
            {
              path: 'src/index.html',
              action: 'delete',
              content: '',
            },
            {
              path: 'src/services/taskService.ts',
              action: 'delete',
              content: '',
            },
            {
              path: 'React.lazy',
              action: 'delete',
              content: '',
            },
            {
              path: 'src/services/storageService.ts',
              action: 'modify',
              content: `export interface TaskItem { id: string; title: string; }\nconst TASKS_KEY = 'tasks';\nexport const storageService = {\n  get<T>(key: string, fallback: T): T {\n    try {\n      const raw = localStorage.getItem(key);\n      return raw ? (JSON.parse(raw) as T) : fallback;\n    } catch {\n      return fallback;\n    }\n  },\n  set<T>(key: string, value: T): void {\n    localStorage.setItem(key, JSON.stringify(value));\n  },\n  remove(key: string): void {\n    localStorage.removeItem(key);\n  },\n  getTasks(): TaskItem[] {\n    return this.get<TaskItem[]>(TASKS_KEY, []);\n  },\n};\n`,
            },
            {
              path: 'src/services/taskService.tsx',
              action: 'modify',
              content: `import { storageService, type TaskItem } from './storageService';\nexport const taskService = {\n  list(): TaskItem[] {\n    return storageService.getTasks();\n  },\n};\n`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('PROTOCOLO DE ESCRITURA EN PROYECTO Y LIVE STUDIO')) {
        // Initial broken agent output mimicking the exact llamadonexus failure mode
        reply = `Proyecto inicial creado.\n\`\`\`minato-actions\n${JSON.stringify({
          folders: ['src', 'src/services'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify({
                name: 'tasks-app',
                private: true,
                type: 'module',
                dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
              }),
            },
            {
              path: 'index.html',
              action: 'create',
              content: `<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
            },
            {
              path: 'src/index.html',
              action: 'create',
              content: `<!doctype html><html><body><div id="root"></div><script src="main.tsx"></script></body></html>`,
            },
            {
              path: 'src/services/storageService.ts',
              action: 'create',
              content: `export const storageService = {\n  get<T>(key: string, fallback: T): T { void key; return fallback; },\n  set<T>(key: string, val: T): void { void key; void val; },\n  remove(key: string): void { void key; },\n};\n`,
            },
            {
              path: 'src/services/taskService.ts',
              action: 'create',
              content: `export const stale = true;\n`,
            },
            {
              path: 'src/services/taskService.tsx',
              action: 'create',
              content: `import { storageService } from './storageService';\nexport const taskService = {\n  list() {\n    return storageService.getTasks();\n  },\n};\n`,
            },
            {
              path: 'src/App.tsx',
              action: 'create',
              content: `import React from 'react';\nimport { taskService } from './services/taskService';\nexport function App() {\n  const tasks = taskService.list();\n  return <main><h1>Tareas ({tasks.length})</h1></main>;\n}\nexport default App;\n`,
            },
            {
              path: 'src/main.tsx',
              action: 'create',
              content: `import React from 'react';\nimport { createRoot } from 'react-dom/client';\nimport { App } from './App';\nconst el = document.getElementById('root');\nif (el) createRoot(el).render(<App />);\n`,
            },
          ],
        })}\n\`\`\``;
      } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
        reply = 'Proyecto verificado y reparado.';
      }

      return jsonChatResponse(reply);
    }) as typeof fetch;

    try {
      // Seed a stray React.lazy file on disk to prove repair deletion also removes pre-existing bogus files
      fs.writeFileSync(path.join(wsDir, 'React.lazy'), 'stray', 'utf-8');

      const events: GlobalChatEvent[] = [];
      for await (const ev of orchestrator.runStream({
        instruction: 'Crea una app web sencilla de gestión de tareas en React con TypeScript',
        agentIds: ['agent-frontend-dev'],
        selectionScope: 'catalog',
        mode: 'parallel',
        coordinationMode: 'auto',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
        projectPath: wsDir,
        ownerUid: 'test-user',
      })) {
        events.push(ev);
      }

      expect(repairTriggered).toBe(true);
      expect(fs.existsSync(path.join(wsDir, 'src/index.html'))).toBe(false);
      expect(fs.existsSync(path.join(wsDir, 'src/services/taskService.ts'))).toBe(false);
      expect(fs.existsSync(path.join(wsDir, 'React.lazy'))).toBe(false);

      const finalRun = events.find((e) => e.event === 'run_done');
      expect(finalRun?.event).toBe('run_done');

      const liveReport = await runLiveStudioWorkspaceValidation(ws, wsDir);
      expect(liveReport.ok).toBe(true);
    } finally {
      if (prevData === undefined) delete process.env.MINATO_DATA_DIR;
      else process.env.MINATO_DATA_DIR = prevData;
    }
  }, 30_000);

  it('6. detects React.lazy missing default export, avoids false JSX completeness balance errors, and reuses @types/react for React 18 workspaces', async () => {
    const dir = makeTempDir('minato-react18-lazy-');
    writeProjectFiles(dir, {
      'package.json': JSON.stringify({
        name: 'react18-lazy-check',
        private: true,
        dependencies: { react: '^18.3.0', 'react-dom': '^18.3.0' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          jsx: 'react-jsx',
          strict: true,
          noEmit: true,
        },
        include: ['src'],
      }),
      'src/components/CalendarView.tsx': `import React from 'react';\nexport const CalendarView = () => <div>Calendario</div>;\n`,
      'src/App.tsx': `import React, { lazy, Suspense } from 'react';\nconst CalendarView = lazy(() => import('./components/CalendarView'));\nexport default function App() {\n  const loading = false;\n  return (\n    <main>\n      {loading && <p>Cargando...</p>}\n      <Suspense fallback={<span>...</span>}><CalendarView /></Suspense>\n    </main>\n  );\n}\n`,
    });

    const appRep = inspectFileCompleteness('src/App.tsx', fs.readFileSync(path.join(dir, 'src/App.tsx'), 'utf-8'));
    expect(appRep.complete).toBe(true);

    const inv = runProjectIntegrityInventory(dir);
    expect(inv.ok).toBe(false);
    expect(
      inv.issues.some(
        (i) =>
          i.code === 'MISSING_EXPORT' &&
          i.targetFile === 'src/components/CalendarView.tsx' &&
          i.message.includes('export default')
      )
    ).toBe(true);

    const tsRes = await runTypeScriptCheckStage({ projectPath: dir });
    expect(tsRes.sharedTypesReused.some((t) => t.startsWith('@types/react@'))).toBe(true);
    expect(tsRes.ok).toBe(false);
    expect(tsRes.diagnostics.some((d) => d.file === 'src/App.tsx')).toBe(true);
  }, 15_000);
});
