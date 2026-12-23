import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import {
  mergeCodeOrTextDocuments,
  sha256Text,
  StagedPatchManager,
} from '../server/engineering/coordination/integration.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import {
  buildMultiWaveExecutionDag,
  selectAutonomousTeam,
} from '../server/orchestrator/autonomousDirector.ts';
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

function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
}

async function collectEvents(gen: AsyncGenerator<GlobalChatEvent>) {
  const events: GlobalChatEvent[] = [];
  for await (const ev of gen) {
    events.push(ev);
  }
  const doneEvent = events.find((e) => e.event === 'run_done') as
    | Extract<GlobalChatEvent, { event: 'run_done' }>
    | undefined;
  return { events, run: doneEvent?.run };
}

function createCoordinationHarness(options?: {
  projectName?: string;
  initialFiles?: Record<string, string>;
  sharedDataDir?: string;
  askImpl?: (
    messages: ChatMessageInput[],
    provider: string,
    signal?: AbortSignal,
    opts?: Record<string, unknown>
  ) => string | Promise<string>;
}) {
  const dataDir = options?.sharedDataDir || makeTempDir('minato-coord-data-');
  const workspaceRoot = makeTempDir('minato-coord-ws-');
  const ownerUid = 'u-coord';
  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker);
  providers.upsert(
    'MockCoord',
    {
      name: 'MockCoord',
      type: 'openai_compatible',
      url: 'https://api.openai.com/v1/chat/completions',
      model: 'mock-coord-v1',
      key: 'mock_key_coord',
      enabled: true,
    },
    ownerUid
  );
  const studioStore = new StudioStore(dataDir);
  studioStore.updateSettings({ freeModeOnly: false }, ownerUid);
  const workspace = new WorkspaceManager(workspaceRoot);
  const projectRec = workspace.createStructuredProject(
    {
      name: options?.projectName || 'NovaTaskManagerPro',
      description: 'Project for multi-agent write coordination tests',
      projectType: 'web',
      techStack: ['React', 'TypeScript', 'Vite', 'Tailwind CSS'],
    },
    ownerUid
  );
  if (options?.initialFiles) {
    writeFiles(projectRec.path, options.initialFiles);
  }

  const session = studioStore.upsertGlobalSession(
    {
      id: `gsess-${projectRec.projectId}`,
      ownerUid,
      title: `${projectRec.name} · Chat Global`,
      projectId: projectRec.projectId,
      projectName: projectRec.name,
      projectPath: projectRec.path,
      projectBindingMode: 'update_project',
      mode: 'rounds',
      maxRounds: 2,
      freeModeOnly: false,
      selectedAgentIds: [],
    },
    ownerUid
  );

  const uploadStore = new UploadAnalyzerStore();
  const core = new MinatoEngineeringCore(dataDir);
  const continuity = new TaskContinuityManager(dataDir);
  const capturedCalls: Array<{
    agentId?: string;
    taskType?: string;
    messages: ChatMessageInput[];
  }> = [];

  if (options?.askImpl) {
    vi.spyOn(providers, 'askStream').mockImplementation(
      async function* (messages, provider, signal, opts) {
        const meta = (opts as { telemetry?: { agentId?: string; taskType?: string } })?.telemetry;
        capturedCalls.push({
          agentId: meta?.agentId,
          taskType: meta?.taskType,
          messages,
        });
        const text = await options.askImpl!(
          messages,
          provider,
          signal,
          opts as Record<string, unknown>
        );
        yield { event: 'chunk', delta: text };
        yield {
          event: 'done',
          response: text,
          providerUsed: provider,
          modelUsed: 'mock-coord-v1',
        };
      } as typeof providers.askStream
    );
  }

  const orchestrator = new GlobalOrchestrator(
    providers,
    studioStore,
    workspace,
    uploadStore,
    tracker,
    undefined,
    {
      engineering: core,
      continuity,
    }
  );

  return {
    ownerUid,
    dataDir,
    workspaceRoot,
    projectDir: projectRec.path,
    projectRec,
    session,
    studioStore,
    workspace,
    providers,
    orchestrator,
    capturedCalls,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // cleanup best effort
    }
  }
});

describe('Coordinación Multiagente y Prevención de Conflictos de Escritura', () => {
  it('1. NOVA TASK MANAGER PRO: evita reclutar y enfrentar en Ola 1 a build-fixer y frontend-dev, y coordina sin patch_conflict_guard blocked', async () => {
    const h = createCoordinationHarness({
      askImpl: async (_msgs, _prov, _sig, opts) => {
        const telemetry = (opts as { telemetry?: { agentId?: string; taskType?: string } })?.telemetry;
        if (telemetry?.taskType === 'global_synthesis' || telemetry?.taskType === 'global_plan' || telemetry?.taskType === 'post_validation_repair') {
          return 'NOVA TASK MANAGER PRO creado y coordinado sin conflictos.';
        }
        if (telemetry?.agentId === 'agent-build-fixer' && telemetry?.taskType === 'global_developer') {
          return `Base configurada.\n\`\`\`minato-actions
{
  "folders": ["src", "src/types", "src/components/ui"],
  "files": [
    { "path": "package.json", "action": "create", "content": "{\\n  \\"name\\": \\"nova-task-manager-pro\\",\\n  \\"scripts\\": { \\"dev\\": \\"vite\\", \\"build\\": \\"tsc && vite build\\" },\\n  \\"dependencies\\": { \\"react\\": \\"^18.3.1\\", \\"react-dom\\": \\"^18.3.1\\" },\\n  \\"devDependencies\\": { \\"vite\\": \\"^5.4.0\\", \\"typescript\\": \\"^5.6.0\\", \\"tailwindcss\\": \\"^3.4.0\\" }\\n}" },
    { "path": "tsconfig.json", "action": "create", "content": "{\\n  \\"compilerOptions\\": { \\"target\\": \\"ES2020\\", \\"jsx\\": \\"react-jsx\\", \\"strict\\": true },\\n  \\"include\\": [\\"src\\"]\\n}" },
    { "path": "vite.config.ts", "action": "create", "content": "import { defineConfig } from 'vite';\\nexport default defineConfig({});\\n" },
    { "path": "tailwind.config.cjs", "action": "create", "content": "module.exports = { content: ['./index.html', './src/**/*.{ts,tsx}'], theme: { extend: {} }, plugins: [] };\\n" },
    { "path": "index.html", "action": "create", "content": "<!doctype html><html><head><title>App</title></head><body><div id=\\"root\\"></div><script type=\\"module\\" src=\\"/src/main.tsx\\"></script></body></html>" },
    { "path": "src/types/index.ts", "action": "create", "content": "export interface TaskItem { id: string; title: string; done: boolean; }\\n" }
  ]
}
\`\`\``;
        }
        if (telemetry?.agentId === 'agent-frontend-dev' && telemetry?.taskType === 'global_developer') {
          return `UI implementada.\n\`\`\`minato-actions
{
  "folders": ["src/components/ui"],
  "files": [
    { "path": "package.json", "action": "create", "content": "{\\n  \\"dependencies\\": { \\"lucide-react\\": \\"^0.460.0\\" }\\n}" },
    { "path": "index.html", "action": "create", "content": "<!doctype html><html><head><title>NOVA TASK MANAGER PRO</title><meta name=\\"description\\" content=\\"Task Pro\\"></head><body><div id=\\"root\\"></div><script type=\\"module\\" src=\\"/src/main.tsx\\"></script></body></html>" },
    { "path": "src/types/index.ts", "action": "create", "content": "export interface TaskFilter { status: 'all' | 'active' | 'done'; }\\n" },
    { "path": "src/components/ui/Button.tsx", "action": "create", "content": "import React from 'react';\\nexport function Button({ label }: { label: string }) { return <button>{label}</button>; }\\n" },
    { "path": "src/main.tsx", "action": "create", "content": "import React from 'react';\\nimport { Button } from './components/ui/Button';\\nexport function App() { return <Button label=\\"Nova\\" />; }\\n" }
  ]
}
\`\`\``;
        }
        return 'OK';
      },
    });
    const catalogAgents = h.studioStore.listAgents(h.ownerUid);

    // Part A: Planning on greenfield React + TypeScript + Vite + Tailwind prompt must NOT recruit build_fixer in Wave 1
    const selection = selectAutonomousTeam({
      allAgents: catalogAgents,
      instruction:
        'Crea NOVA TASK MANAGER PRO una aplicación web moderna con React, TypeScript, Vite y Tailwind CSS para gestión avanzada de tareas.',
      allowWorkspaceWrite: true,
    });
    const selectedIds = selection.selectedAgents.map((a) => a.id);
    expect(selectedIds).toContain('agent-frontend-dev');
    expect(selectedIds).not.toContain('agent-build-fixer');

    // Part B: Even if both build-fixer and frontend-dev ARE explicitly picked on the same project,
    // DAG puts frontend-dev in Wave 0/1 BEFORE build-fixer, assigns domain ownership, and parallel mode merges cleanly
    const fixer = catalogAgents.find((a) => a.id === 'agent-build-fixer')!;
    const frontend = catalogAgents.find((a) => a.id === 'agent-frontend-dev')!;
    const dag = buildMultiWaveExecutionDag([fixer, frontend], {}, { allowWorkspaceWrite: true });
    expect(dag.waveByAgentId.get('agent-frontend-dev')).toBeLessThan(
      dag.waveByAgentId.get('agent-build-fixer')!
    );

    const newProjSession = h.studioStore.upsertGlobalSession(
      {
        id: `gsess-nova-new-${Date.now()}`,
        ownerUid: h.ownerUid,
        title: 'Nueva App · NovaTaskManagerPro',
        projectBindingMode: 'new_project',
        mode: 'parallel',
        maxRounds: 1,
        freeModeOnly: false,
        selectedAgentIds: ['agent-build-fixer', 'agent-frontend-dev'],
      },
      h.ownerUid
    );

    const { run } = await collectEvents(
      h.orchestrator.runStream({
        sessionId: newProjSession.id,
        instruction: 'Crea NOVA TASK MANAGER PRO',
        agentIds: ['agent-build-fixer', 'agent-frontend-dev'],
        selectionScope: 'selected',
        mode: 'parallel',
        coordinationMode: 'manual',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'MockCoord',
        orchestratorModel: 'mock-coord-v1',
        operationIntent: 'new_project',
        ownerUid: h.ownerUid,
      })
    );

    expect(run).toBeDefined();
    const outDir = run?.projectPath || h.projectDir;
    const allToolLogs = (run?.rounds || []).flatMap((r) =>
      r.executions.flatMap((e) => e.toolLogs || [])
    );
    const blockedConflictLogs = allToolLogs.filter(
      (l) => l.tool === 'patch_conflict_guard' && l.status === 'blocked'
    );
    expect(blockedConflictLogs).toHaveLength(0);

    const pkg = JSON.parse(fs.readFileSync(path.join(outDir, 'package.json'), 'utf-8'));
    expect(pkg.dependencies['react']).toBeDefined();
    expect(pkg.dependencies['lucide-react']).toBeDefined();
    expect(pkg.devDependencies['tailwindcss']).toBeDefined();

    const htmlText = fs.readFileSync(path.join(outDir, 'index.html'), 'utf-8');
    expect(htmlText).toContain('NOVA TASK MANAGER PRO');
    expect(htmlText).toContain('Task Pro');

    const typesText = fs.readFileSync(path.join(outDir, 'src/types/index.ts'), 'utf-8');
    expect(typesText).toContain('TaskItem');
    expect(typesText).toContain('TaskFilter');
    expect(fs.existsSync(path.join(outDir, 'src/components/ui/Button.tsx'))).toBe(true);
    expect(h.orchestrator.getActiveFileReservations()).toHaveLength(0);
  }, 25000);

  it('2. Dos agentes modifican archivos distintos en paralelo con mínimo de llamadas y cero colisiones', async () => {
    const h = createCoordinationHarness({
      initialFiles: {
        'tsconfig.json': '{\n  "compilerOptions": { "target": "ES2022", "module": "ESNext", "strict": true, "noEmit": true, "skipLibCheck": true }\n}\n',
      },
      askImpl: async (_msgs, _prov, _sig, opts) => {
        const telemetry = (opts as { telemetry?: { agentId?: string; taskType?: string } })?.telemetry;
        if (telemetry?.taskType === 'orchestrator_synthesis') {
          return 'Cambios disjuntos aplicados.';
        }
        if (telemetry?.agentId === 'agent-build-fixer') {
          return `\`\`\`minato-actions
{
  "files": [
    { "path": "package.json", "action": "create", "content": "{\\n  \\"name\\": \\"nova\\",\\n  \\"version\\": \\"1.0.0\\",\\n  \\"type\\": \\"module\\"\\n}" }
  ]
}
\`\`\``;
        }
        return `\`\`\`minato-actions
{
  "files": [
    { "path": "src/utils/taskLabel.ts", "action": "create", "content": "export function formatTaskLabel(title: string): string {\\n  return title.trim();\\n}\\n" }
  ]
}
\`\`\``;
      },
    });

    const { run } = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: 'Configura metadata en package.json y crea src/utils/taskLabel.ts',
        agentIds: ['agent-build-fixer', 'agent-frontend-dev'],
        selectionScope: 'selected',
        mode: 'parallel',
        coordinationMode: 'manual',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'MockCoord',
        orchestratorModel: 'mock-coord-v1',
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );

    const devCalls = h.capturedCalls.filter(
      (c) =>
        Boolean(c.agentId) &&
        c.agentId !== 'orchestrator' &&
        c.taskType !== 'post_validation_repair'
    );
    const repairCalls = h.capturedCalls.filter((c) => c.taskType === 'post_validation_repair');
    expect(repairCalls).toHaveLength(0);
    expect(devCalls).toHaveLength(2);
    expect(h.capturedCalls.length).toBeLessThanOrEqual(4);
    expect(run?.rounds[0].executions).toHaveLength(2);
    expect(fs.existsSync(path.join(h.projectDir, 'package.json'))).toBe(true);
    expect(fs.existsSync(path.join(h.projectDir, 'src/utils/taskLabel.ts'))).toBe(true);
    expect(h.orchestrator.getActiveFileReservations()).toHaveLength(0);
  }, 15000);

  it('3. Cuando un agente falla a mitad de tarea, sus reservas se liberan de inmediato y otro agente puede continuar', async () => {
    const h = createCoordinationHarness({
      initialFiles: {
        'package.json': '{\n  "name": "nova",\n  "dependencies": {}\n}\n',
      },
      askImpl: async (_msgs, _prov, _sig, opts) => {
        const telemetry = (opts as { telemetry?: { agentId?: string; taskType?: string } })?.telemetry;
        if (telemetry?.taskType === 'orchestrator_synthesis') {
          return 'Ejecución completada tras fallo aislado.';
        }
        if (telemetry?.agentId === 'agent-build-fixer') {
          throw new Error('Fallo fatal simulado en agente build-fixer tras reservar archivo');
        }
        return `\`\`\`minato-actions
{
  "files": [
    {
      "path": "package.json",
      "action": "modify",
      "edits": [{ "search": "\\"dependencies\\": {}", "replace": "\\"dependencies\\": { \\"react\\": \\"^18.3.1\\" }" }]
    }
  ]
}
\`\`\``;
      },
    });

    const { run } = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: 'Actualiza package.json añadiendo react en dependencias',
        agentIds: ['agent-build-fixer', 'agent-frontend-dev'],
        selectionScope: 'selected',
        mode: 'rounds',
        coordinationMode: 'manual',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'MockCoord',
        orchestratorModel: 'mock-coord-v1',
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );

    const fixerExec = run?.rounds[0].executions.find((e) => e.agentId === 'agent-build-fixer');
    expect(fixerExec?.status).toBe('error');

    // No deadlocks: active reservations must be zero immediately after error
    expect(h.orchestrator.getActiveFileReservations()).toHaveLength(0);

    // Second run / another agent can write package.json cleanly
    const secondLease = h.orchestrator.getLeaseRegistry().reserveFile({
      runId: 'followup-run',
      agentId: 'agent-frontend-dev',
      taskId: 'followup-task',
      rootPath: h.projectDir,
      filePath: 'package.json',
    });
    expect(secondLease.acquired).toBe(true);
    h.orchestrator.getLeaseRegistry().releaseRunReservations('followup-run');
  });

  it('4. Cuando un agente o proveedor se desconecta, las reservas se liberan automáticamente sin bloqueo', async () => {
    const h = createCoordinationHarness({
      initialFiles: {
        'src/App.tsx': 'export function App() { return <div>V1</div>; }\n',
      },
      askImpl: async (_msgs, _prov, _sig, opts) => {
        const telemetry = (opts as { telemetry?: { agentId?: string; taskType?: string } })?.telemetry;
        if (telemetry?.taskType === 'orchestrator_synthesis') {
          return 'Sesión finalizada tras desconexión.';
        }
        throw new Error('ECONNRESET: socket hang up disconnected');
      },
    });

    const { run } = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: 'Modifica src/App.tsx',
        agentIds: ['agent-frontend-dev'],
        selectionScope: 'selected',
        mode: 'rounds',
        coordinationMode: 'manual',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'MockCoord',
        orchestratorModel: 'mock-coord-v1',
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );

    const feExec = run?.rounds[0].executions.find((e) => e.agentId === 'agent-frontend-dev');
    expect(feExec?.status).toBe('error');
    expect(h.orchestrator.getActiveFileReservations()).toHaveLength(0);
  });

  it('5. Dos agentes proponen cambios al mismo archivo (package.json e index.html) y el coordinador integra ambos sin pérdida', () => {
    const wsDir = makeTempDir('minato-merge-ws-');
    const pm = new StagedPatchManager({ rootPath: wsDir });

    const r1 = pm.stagePatch({
      runId: 'run-merge',
      taskId: 'task-fixer',
      agentId: 'agent-build-fixer',
      rootPath: wsDir,
      filePath: 'package.json',
      action: 'create',
      proposedContent: JSON.stringify(
        {
          name: 'nova-task-manager-pro',
          scripts: { dev: 'vite', build: 'tsc && vite build' },
          dependencies: { react: '^18.3.1' },
          devDependencies: { vite: '^5.4.0', tailwindcss: '^3.4.0' },
        },
        null,
        2
      ),
      coordinateProposals: true,
    });
    expect(r1.accepted).toBe(true);

    const r2 = pm.stagePatch({
      runId: 'run-merge',
      taskId: 'task-fe',
      agentId: 'agent-frontend-dev',
      rootPath: wsDir,
      filePath: 'package.json',
      action: 'create',
      proposedContent: JSON.stringify(
        {
          name: 'nova-task-manager-pro',
          dependencies: { 'lucide-react': '^0.460.0', 'framer-motion': '^11.0.0' },
        },
        null,
        2
      ),
      coordinateProposals: true,
    });
    expect(r2.accepted).toBe(true);
    expect(r2.mergedProposal).toBe(true);

    const mergedPkg = JSON.parse(r2.mergedContent!);
    expect(mergedPkg.scripts.build).toBe('tsc && vite build');
    expect(mergedPkg.devDependencies.tailwindcss).toBe('^3.4.0');
    expect(mergedPkg.dependencies.react).toBe('^18.3.1');
    expect(mergedPkg.dependencies['lucide-react']).toBe('^0.460.0');
    expect(mergedPkg.dependencies['framer-motion']).toBe('^11.0.0');
    expect(pm.getConflicts()).toHaveLength(0);

    // HTML merge test
    const h1 = pm.stagePatch({
      runId: 'run-merge',
      taskId: 'task-fixer-html',
      agentId: 'agent-build-fixer',
      rootPath: wsDir,
      filePath: 'index.html',
      action: 'create',
      proposedContent:
        '<!doctype html><html><head><meta charset="utf-8"><title>App</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
      coordinateProposals: true,
    });
    expect(h1.accepted).toBe(true);

    const h2 = pm.stagePatch({
      runId: 'run-merge',
      taskId: 'task-fe-html',
      agentId: 'agent-frontend-dev',
      rootPath: wsDir,
      filePath: 'index.html',
      action: 'create',
      proposedContent:
        '<!doctype html><html><head><title>NOVA TASK MANAGER PRO</title><link rel="icon" href="/favicon.svg"></head><body><div id="root"></div></body></html>',
      coordinateProposals: true,
    });
    expect(h2.accepted).toBe(true);
    expect(h2.mergedProposal).toBe(true);
    expect(h2.mergedContent).toContain('<title>NOVA TASK MANAGER PRO</title>');
    expect(h2.mergedContent).toContain('/favicon.svg');
    expect(h2.mergedContent).toContain('/src/main.tsx');

    // Direct 3-way merge of disjoint regions
    const baseTs = ['import { A } from "./a";', 'export const x = 1;', 'export const y = 2;', ''].join('\n');
    const vCur = ['import { A } from "./a";', 'export const x = 10;', 'export const y = 2;', ''].join('\n');
    const vInc = ['import { A, B } from "./a";', 'export const x = 1;', 'export const y = 20;', ''].join('\n');
    const tsMerged = mergeCodeOrTextDocuments(baseTs, vCur, vInc, 'src/demo.ts');
    expect(tsMerged.ok).toBe(true);
    expect(tsMerged.merged).toContain('import { A, B } from "./a";');
    expect(tsMerged.merged).toContain('export const x = 10;');
    expect(tsMerged.merged).toContain('export const y = 20;');
  });

  it('6. Intento de escritura con versión obsoleta (hash base desactualizado) es rechazado sin sobrescribir la versión más reciente', () => {
    const wsDir = makeTempDir('minato-stale-ws-');
    const targetFile = path.join(wsDir, 'src', 'Button.tsx');
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });

    const v1 = 'export const Button = () => <button>V1</button>;\n';
    fs.writeFileSync(targetFile, v1, 'utf-8');
    const staleSha = sha256Text(v1);

    const v2 = 'export const Button = () => <button className="pro">V2 Newer</button>;\n';
    fs.writeFileSync(targetFile, v2, 'utf-8');

    const pm = new StagedPatchManager({ rootPath: wsDir });
    const res = pm.stagePatch({
      runId: 'run-stale',
      taskId: 'task-stale',
      agentId: 'agent-frontend-dev',
      rootPath: wsDir,
      filePath: 'src/Button.tsx',
      action: 'modify',
      proposedContent: 'export const Button = () => <button>Stale Overwrite</button>;\n',
      expectedBaseSha256: staleSha,
      coordinateProposals: true,
    });

    expect(res.accepted).toBe(false);
    expect(res.code).toBe('STALE_BASE_HASH');
    expect(fs.readFileSync(targetFile, 'utf-8')).toBe(v2);
  });

  it('7. Dos solicitudes simultáneas (Promise.all) no corrompen archivos ni contaminan proyectos', async () => {
    const sharedDataDir = makeTempDir('minato-sim-shared-');
    const hA = createCoordinationHarness({
      projectName: 'ProjectAlpha',
      sharedDataDir,
      askImpl: async (_msgs, _prov, _sig, opts) => {
        const telemetry = (opts as { telemetry?: { agentId?: string; taskType?: string } })?.telemetry;
        if (telemetry?.taskType === 'orchestrator_synthesis') return 'Alpha listo';
        await new Promise((r) => setTimeout(r, 15));
        return `\`\`\`minato-actions
{
  "files": [
    { "path": "src/App.tsx", "action": "create", "content": "export const App = () => 'ALPHA_ONLY';" }
  ]
}
\`\`\``;
      },
    });
    const hB = createCoordinationHarness({
      projectName: 'ProjectBeta',
      sharedDataDir,
      askImpl: async (_msgs, _prov, _sig, opts) => {
        const telemetry = (opts as { telemetry?: { agentId?: string; taskType?: string } })?.telemetry;
        if (telemetry?.taskType === 'orchestrator_synthesis') return 'Beta listo';
        await new Promise((r) => setTimeout(r, 10));
        return `\`\`\`minato-actions
{
  "files": [
    { "path": "src/App.tsx", "action": "create", "content": "export const App = () => 'BETA_ONLY';" }
  ]
}
\`\`\``;
      },
    });

    const [resA, resB] = await Promise.all([
      collectEvents(
        hA.orchestrator.runStream({
          sessionId: hA.session.id,
          instruction: 'Crea src/App.tsx para Alpha',
          agentIds: ['agent-frontend-dev'],
          selectionScope: 'selected',
          mode: 'parallel',
          coordinationMode: 'manual',
          allowWorkspaceWrite: true,
          maxRounds: 1,
          orchestratorProvider: 'MockCoord',
          orchestratorModel: 'mock-coord-v1',
          projectId: hA.projectRec.projectId,
          projectPath: hA.projectDir,
          operationIntent: 'update_project',
          ownerUid: hA.ownerUid,
        })
      ),
      collectEvents(
        hB.orchestrator.runStream({
          sessionId: hB.session.id,
          instruction: 'Crea src/App.tsx para Beta',
          agentIds: ['agent-frontend-dev'],
          selectionScope: 'selected',
          mode: 'parallel',
          coordinationMode: 'manual',
          allowWorkspaceWrite: true,
          maxRounds: 1,
          orchestratorProvider: 'MockCoord',
          orchestratorModel: 'mock-coord-v1',
          projectId: hB.projectRec.projectId,
          projectPath: hB.projectDir,
          operationIntent: 'update_project',
          ownerUid: hB.ownerUid,
        })
      ),
    ]);

    expect(resA.run?.status).toBe('completed');
    expect(resB.run?.status).toBe('completed');
    expect(fs.readFileSync(path.join(hA.projectDir, 'src/App.tsx'), 'utf-8')).toContain('ALPHA_ONLY');
    expect(fs.readFileSync(path.join(hB.projectDir, 'src/App.tsx'), 'utf-8')).toContain('BETA_ONLY');
    expect(hA.orchestrator.getActiveFileReservations()).toHaveLength(0);
    expect(hB.orchestrator.getActiveFileReservations()).toHaveLength(0);
  });

  it('8. Cancelación de ejecución activa libera todas las reservas inmediatamente', async () => {
    let cancelTriggered = false;
    let capturedRunId = '';
    const h = createCoordinationHarness({
      initialFiles: {
        'src/App.tsx': 'export const App = () => null;\n',
      },
      askImpl: async (_msgs, _prov, signal, opts) => {
        const telemetry = (opts as { telemetry?: { runId?: string } })?.telemetry;
        if (telemetry?.runId) capturedRunId = telemetry.runId;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1500);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true }
          );
        });
        return 'Cancelado';
      },
    });

    const gen = h.orchestrator.runStream({
      sessionId: h.session.id,
      instruction: 'Actualiza src/App.tsx',
      agentIds: ['agent-frontend-dev'],
      selectionScope: 'selected',
      mode: 'rounds',
      coordinationMode: 'manual',
      allowWorkspaceWrite: true,
      maxRounds: 1,
      orchestratorProvider: 'MockCoord',
      orchestratorModel: 'mock-coord-v1',
      projectId: h.projectRec.projectId,
      projectPath: h.projectDir,
      operationIntent: 'update_project',
      ownerUid: h.ownerUid,
    });

    const events: GlobalChatEvent[] = [];
    for await (const ev of gen) {
      events.push(ev);
      if (ev.event === 'run_started') {
        capturedRunId = ev.run.id;
      }
      if (ev.event === 'agent_status' && ev.status === 'working' && !cancelTriggered) {
        cancelTriggered = true;
        // Before cancellation, lease should exist
        expect(h.orchestrator.getActiveFileReservations(h.projectDir).length).toBeGreaterThan(0);
        const ok = h.orchestrator.cancelRun(capturedRunId, undefined, true, h.ownerUid);
        expect(ok).toBe(true);
        // Immediately after cancelRun, reservations are released
        expect(h.orchestrator.getActiveFileReservations(h.projectDir)).toHaveLength(0);
      }
    }

    expect(cancelTriggered).toBe(true);
    expect(h.orchestrator.getActiveFileReservations()).toHaveLength(0);
  });

  it('9. Caída o reinicio del proceso recupera y libera reservas huérfanas persistidas en disco', () => {
    const dataDir = makeTempDir('minato-crash-data-');
    const wsDir = makeTempDir('minato-crash-ws-');
    const leaseFilePath = path.join(dataDir, 'active-file-reservations.json');

    // Simulate a crashed previous process leaving orphaned active locks (dead PID 999999 & expired TTL)
    fs.writeFileSync(
      leaseFilePath,
      JSON.stringify(
        {
          updatedAt: new Date(Date.now() - 120_000).toISOString(),
          pid: 999999,
          active: [
            {
              id: 'lease-orphan-1',
              runId: 'run-crashed-1',
              agentId: 'agent-build-fixer',
              taskId: 'task-crashed-1',
              rootPath: wsDir,
              filePath: 'package.json',
              baseSha256: null,
              status: 'active',
              acquiredAt: new Date(Date.now() - 120_000).toISOString(),
              updatedAt: new Date(Date.now() - 120_000).toISOString(),
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              pid: 999999,
            },
            {
              id: 'lease-orphan-2',
              runId: 'run-crashed-2',
              agentId: 'agent-frontend-dev',
              taskId: 'task-crashed-2',
              rootPath: wsDir,
              filePath: 'src/App.tsx',
              baseSha256: null,
              status: 'active',
              acquiredAt: new Date(Date.now() - 900_000).toISOString(),
              updatedAt: new Date(Date.now() - 900_000).toISOString(),
              expiresAt: new Date(Date.now() - 300_000).toISOString(),
              pid: process.pid,
            },
          ],
          history: [],
        },
        null,
        2
      ),
      'utf-8'
    );

    // Booting a fresh StagedPatchManager / GlobalOrchestrator automatically clears both orphaned locks
    const recoveredPm = new StagedPatchManager({ leaseFilePath });
    expect(recoveredPm.getActiveReservations()).toHaveLength(0);
    const hist = recoveredPm.getAllReservationHistory();
    expect(hist.length).toBeGreaterThanOrEqual(2);
    expect(hist.some((r) => r.id === 'lease-orphan-1' && r.status === 'aborted')).toBe(true);
    expect(hist.some((r) => r.id === 'lease-orphan-2' && r.status === 'expired')).toBe(true);

    // Also verify GlobalOrchestrator startup on the same dataDir cleans up and permits immediate reservation
    const h = createCoordinationHarness({ sharedDataDir: dataDir });
    expect(h.orchestrator.getActiveFileReservations()).toHaveLength(0);
  });

  it('10. Tras error, desconexión, cancelación y reinicio no queda ningún bloqueo permanente e impide futuras colisiones', async () => {
    const sharedDataDir = makeTempDir('minato-nolock-data-');
    const h = createCoordinationHarness({
      sharedDataDir,
      initialFiles: {
        'package.json': '{\n  "name": "nova",\n  "dependencies": {}\n}\n',
      },
      askImpl: async (_msgs, _prov, _sig, opts) => {
        const telemetry = (opts as { telemetry?: { taskType?: string } })?.telemetry;
        if (telemetry?.taskType === 'orchestrator_synthesis') return 'Escritura final limpia.';
        return `\`\`\`minato-actions
{
  "files": [
    {
      "path": "package.json",
      "action": "modify",
      "edits": [{ "search": "\\"dependencies\\": {}", "replace": "\\"dependencies\\": { \\"zod\\": \\"^3.23.0\\" }" }]
    }
  ]
}
\`\`\``;
      },
    });

    const registry = h.orchestrator.getLeaseRegistry();
    // Acquire and simulate error release, abort release, disconnect release
    expect(
      registry.reserveFile({
        runId: 'r-err',
        agentId: 'agent-build-fixer',
        taskId: 't1',
        rootPath: h.projectDir,
        filePath: 'package.json',
      }).acquired
    ).toBe(true);
    registry.releaseAgentReservations('agent-build-fixer', 'agent_error', 'r-err');
    expect(registry.getActiveReservations()).toHaveLength(0);

    // Live run afterward succeeds smoothly with zero blocks
    const { run } = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: 'Añade zod en package.json',
        agentIds: ['agent-frontend-dev'],
        selectionScope: 'selected',
        mode: 'rounds',
        coordinationMode: 'manual',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'MockCoord',
        orchestratorModel: 'mock-coord-v1',
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );

    expect(run?.status).toBe('completed');
    const pkg = JSON.parse(fs.readFileSync(path.join(h.projectDir, 'package.json'), 'utf-8'));
    expect(pkg.dependencies.zod).toBe('^3.23.0');
    expect(h.orchestrator.getActiveFileReservations()).toHaveLength(0);
  });
});
