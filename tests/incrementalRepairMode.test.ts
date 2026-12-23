import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyIncrementalEditsToText,
  checkIncrementalReconstructionGuard,
  checkProtectedRepairPath,
  detectIncrementalRepairMode,
  findEquivalentExistingImplementation,
  localizeAffectedFiles,
} from '../server/engineering/incrementalRepair.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import { selectAutonomousTeam } from '../server/orchestrator/autonomousDirector.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { SmartModelRouter } from '../server/router.ts';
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

function writeWorkspaceFiles(root: string, files: Record<string, string>) {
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

function createIncrementalHarness(
  files: Record<string, string>,
  askImpl: (
    messages: ChatMessageInput[],
    provider: string,
    signal?: AbortSignal,
    opts?: Record<string, unknown>
  ) => string | Promise<string>
) {
  const dataDir = makeTempDir('minato-inc-data-');
  const workspaceRoot = makeTempDir('minato-inc-ws-');
  const ownerUid = 'u-inc';
  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker);
  providers.upsert(
    'MockSim',
    {
      name: 'MockSim',
      type: 'openai_compatible',
      url: 'https://api.openai.com/v1/chat/completions',
      model: 'mock-coder-v1',
      key: 'mock_key_inc',
      enabled: true,
    },
    ownerUid
  );
  const studioStore = new StudioStore(dataDir);
  const workspace = new WorkspaceManager(workspaceRoot);
  const projectRec = workspace.createStructuredProject(
    {
      name: 'TaskManagerApp',
      description: 'Existing React + TS app for incremental repair tests',
      projectType: 'web',
      techStack: ['React', 'TypeScript', 'Vite'],
    },
    ownerUid
  );
  const projectDir = projectRec.path;
  writeWorkspaceFiles(projectDir, files);

  const session = studioStore.upsertGlobalSession(
    {
      id: `gsess-${projectRec.projectId}`,
      ownerUid,
      title: `${projectRec.name} · Chat Global`,
      projectId: projectRec.projectId,
      projectName: projectRec.name,
      projectPath: projectDir,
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
  const capturedCalls: Array<{ messages: ChatMessageInput[]; opts?: Record<string, unknown> }> = [];

  vi.spyOn(providers, 'askStream').mockImplementation(
    async function* (messages, provider, signal, opts) {
      capturedCalls.push({ messages, opts: opts as Record<string, unknown> });
      const text = await askImpl(messages, provider, signal, opts as Record<string, unknown>);
      yield { event: 'chunk', delta: text };
      yield {
        event: 'done',
        response: text,
        providerUsed: provider,
        modelUsed: 'mock-coder-v1',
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
    {
      engineering: core,
      continuity,
    }
  );

  return {
    ownerUid,
    dataDir,
    projectDir,
    projectRec,
    session,
    workspace,
    studioStore,
    providers,
    orchestrator,
    capturedCalls,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures on temp dirs
    }
  }
});

describe('MINATO INCREMENTAL_REPAIR_MODE — PRUEBAS A-H', () => {
  it('PRUEBA A: Bug en botón de eliminar tareas modifica SOLO el archivo afectado sin regenerar App.tsx, package.json ni duplicados', async () => {
    const appTsx = [
      "import React from 'react';",
      "import { TaskList } from './components/TaskList';",
      "import { Sidebar } from './components/Sidebar';",
      "import { DashboardStats } from './components/DashboardStats';",
      '',
      'export function App() {',
      '  return (',
      '    <div className="layout">',
      '      <Sidebar />',
      '      <main>',
      '        <DashboardStats total={2} />',
      '        <TaskList />',
      '      </main>',
      '    </div>',
      '  );',
      '}',
      '',
    ].join('\n');
    const pkgJson = JSON.stringify(
      {
        name: 'task-manager-app',
        version: '1.0.0',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      },
      null,
      2
    );
    const sidebarTsx = "export function Sidebar() { return <aside className='sidebar'>Menu</aside>; }\n";
    const statsTsx = "export function DashboardStats({ total }: { total: number }) { return <div>{total}</div>; }\n";
    const taskServiceTs = [
      'export interface Task { id: string; title: string; }',
      'let tasks: Task[] = [{ id: "1", title: "Inicial" }];',
      'export function getTasks(): Task[] { return tasks; }',
      'export function deleteTask(id: string): Task[] {',
      '  tasks = tasks.filter((t) => t.id !== id);',
      '  return tasks;',
      '}',
      '',
    ].join('\n');
    const taskItemTsx = [
      "import React from 'react';",
      "import { deleteTask, type Task } from '../services/taskService';",
      '',
      'export function TaskItem({ task, onDeleted }: { task: Task; onDeleted: (id: string) => void }) {',
      '  const handleRemove = () => {',
      '    // BUG: falta invocar deleteTask(task.id) y notificar onDeleted',
      '    console.log("clicked delete");',
      '  };',
      '  return (',
      '    <li>',
      '      <span>{task.title}</span>',
      '      <button type="button" onClick={handleRemove}>Eliminar</button>',
      '    </li>',
      '  );',
      '}',
      '',
    ].join('\n');
    const taskListTsx = [
      "import React, { useState } from 'react';",
      "import { getTasks } from '../services/taskService';",
      "import { TaskItem } from './TaskItem';",
      '',
      'export function TaskList() {',
      '  const [items, setItems] = useState(getTasks());',
      '  return (',
      '    <ul>',
      '      {items.map((t) => (',
      '        <TaskItem key={t.id} task={t} onDeleted={(id) => setItems((prev) => prev.filter((x) => x.id !== id))} />',
      '      ))}',
      '    </ul>',
      '  );',
      '}',
      '',
    ].join('\n');
    const indexHtml = '<!DOCTYPE html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n';
    const mainTsx = "import { App } from './App';\nexport const rootEntry = App;\n";

    const h = createIncrementalHarness(
      {
        'package.json': pkgJson,
        'index.html': indexHtml,
        'src/main.tsx': mainTsx,
        'src/App.tsx': appTsx,
        'src/components/Sidebar.tsx': sidebarTsx,
        'src/components/DashboardStats.tsx': statsTsx,
        'src/components/TaskItem.tsx': taskItemTsx,
        'src/components/TaskList.tsx': taskListTsx,
        'src/services/taskService.ts': taskServiceTs,
      },
      async () => {
        return [
          'Localizado el fallo en `src/components/TaskItem.tsx`: `handleRemove` solo imprimía en consola sin llamar `deleteTask(task.id)` ni `onDeleted(task.id)`.',
          '```minato-actions',
          JSON.stringify({
            files: [
              {
                path: 'src/components/TaskItem.tsx',
                action: 'modify',
                edits: [
                  {
                    search:
                      '  const handleRemove = () => {\n    // BUG: falta invocar deleteTask(task.id) y notificar onDeleted\n    console.log("clicked delete");\n  };',
                    replace:
                      '  const handleRemove = () => {\n    deleteTask(task.id);\n    onDeleted(task.id);\n  };',
                  },
                ],
              },
            ],
          }),
          '```',
        ].join('\n');
      }
    );

    const { events, run } = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: 'El botón de eliminar tareas no funciona',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 2,
        allowPaid: false,
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );

    expect(run).toBeDefined();
    expect(run?.status).toBe('completed');
    expect(run?.incrementalMode).toBe(true);
    expect(run?.projectPath).toBe(h.projectDir);
    expect(run?.projectId).toBe(h.projectRec.projectId);
    expect(run?.touchedFiles).toEqual(['src/components/TaskItem.tsx']);

    // Unrelated files untouched byte-for-byte
    expect(fs.readFileSync(path.join(h.projectDir, 'src/App.tsx'), 'utf-8')).toBe(appTsx);
    expect(fs.readFileSync(path.join(h.projectDir, 'package.json'), 'utf-8')).toBe(pkgJson);
    expect(fs.readFileSync(path.join(h.projectDir, 'src/components/Sidebar.tsx'), 'utf-8')).toBe(sidebarTsx);
    expect(fs.readFileSync(path.join(h.projectDir, 'src/components/DashboardStats.tsx'), 'utf-8')).toBe(statsTsx);
    expect(fs.existsSync(path.join(h.projectDir, 'src/index.html'))).toBe(false);

    // Surgical change actually applied
    const updatedTaskItem = fs.readFileSync(
      path.join(h.projectDir, 'src/components/TaskItem.tsx'),
      'utf-8'
    );
    expect(updatedTaskItem).toContain('deleteTask(task.id);');
    expect(updatedTaskItem).toContain('onDeleted(task.id);');
    expect(events.some((e) => e.event === 'synthesis_delta')).toBe(true);
  }, 25_000);

  it('PRUEBA B: Error intencional de TypeScript marca error honesto si persiste y pasa a completed tras reparación incremental', async () => {
    const baseFiles = {
      'package.json': JSON.stringify({ name: 'ts-repair-app', version: '1.0.0' }, null, 2),
      'tsconfig.json': JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            strict: true,
            noEmit: true,
          },
          include: ['src/**/*'],
        },
        null,
        2
      ),
      'src/utils/calc.ts': [
        'export function sumTotal(a: number, b: number): number {',
        '  return a + b;',
        '}',
        'export const badValue: number = "no-es-numero";',
        '',
      ].join('\n'),
    };

    // Part 1: Broken output remains unfixed -> status MUST be 'error' (never false COMPLETED)
    const hFail = createIncrementalHarness(baseFiles, async () => {
      return [
        '```minato-actions',
        JSON.stringify({
          files: [
            {
              path: 'src/utils/calc.ts',
              action: 'modify',
              edits: [
                {
                  search: 'export const badValue: number = "no-es-numero";',
                  replace: 'export const badValue: number = "todavia-mal";',
                },
              ],
            },
          ],
        }),
        '```',
      ].join('\n');
    });

    const resFail = await collectEvents(
      hFail.orchestrator.runStream({
        sessionId: hFail.session.id,
        instruction: 'Corrige el error de TypeScript en src/utils/calc.ts',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 1,
        allowPaid: false,
        projectId: hFail.projectRec.projectId,
        projectPath: hFail.projectDir,
        operationIntent: 'update_project',
        ownerUid: hFail.ownerUid,
      })
    );

    expect(resFail.run?.status).toBe('error');
    expect(resFail.run?.engineering?.validationSummary?.typecheckPassed).toBe(false);
    expect((resFail.run?.pendingErrors || []).length).toBeGreaterThan(0);

    // Part 2: First agent attempt fails TS or leaves TS broken, repair pass fixes it -> completed!
    let turn = 0;
    const hFix = createIncrementalHarness(baseFiles, async () => {
      turn += 1;
      if (turn === 1) {
        return [
          '```minato-actions',
          JSON.stringify({
            files: [
              {
                path: 'src/utils/calc.ts',
                action: 'modify',
                edits: [
                  {
                    search: 'export const badValue: number = "no-es-numero";',
                    replace: 'export const badValue: number = "aun-string";',
                  },
                ],
              },
            ],
          }),
          '```',
        ].join('\n');
      }
      return [
        '```minato-actions',
        JSON.stringify({
          files: [
            {
              path: 'src/utils/calc.ts',
              action: 'modify',
              edits: [
                {
                  search: 'export const badValue: number = "aun-string";',
                  replace: 'export const badValue: number = 42;',
                },
              ],
            },
          ],
        }),
        '```',
      ].join('\n');
    });

    const resFix = await collectEvents(
      hFix.orchestrator.runStream({
        sessionId: hFix.session.id,
        instruction: 'Corrige el error de TypeScript en src/utils/calc.ts',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 1,
        allowPaid: false,
        projectId: hFix.projectRec.projectId,
        projectPath: hFix.projectDir,
        operationIntent: 'update_project',
        ownerUid: hFix.ownerUid,
      })
    );

    expect(resFix.run?.status).toBe('completed');
    expect(resFix.run?.engineering?.validationSummary?.typecheckPassed).toBe(true);
    expect(
      fs.readFileSync(path.join(hFix.projectDir, 'src/utils/calc.ts'), 'utf-8')
    ).toContain('export const badValue: number = 42;');
  }, 25_000);

  it('PRUEBA C: Error simple de 1 archivo despliega estrictamente 1 agente especializado con contexto localizado y mínimo de llamadas LLM', async () => {
    const h = createIncrementalHarness(
      {
        'package.json': JSON.stringify({ name: 'mini-app', dependencies: { react: '^19.0.0' } }),
        'src/components/SaveButton.tsx':
          'export function SaveButton({ onSave }: { onSave: () => void }) {\n  return <button onClick={onSave}>Guadrar</button>;\n}\n',
        'src/components/UnusedOne.tsx': 'export const A = "' + 'x'.repeat(2000) + '";\n',
        'src/components/UnusedTwo.tsx': 'export const B = "' + 'y'.repeat(2000) + '";\n',
      },
      async () => {
        return [
          'Corregido typo en `SaveButton.tsx`.',
          '```minato-actions',
          JSON.stringify({
            files: [
              {
                path: 'src/components/SaveButton.tsx',
                action: 'modify',
                edits: [{ search: '>Guadrar<', replace: '>Guardar<' }],
              },
            ],
          }),
          '```',
        ].join('\n');
      }
    );

    const { run } = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: 'Corrige el error de texto en src/components/SaveButton.tsx',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 3,
        allowPaid: false,
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );

    expect(run?.status).toBe('completed');
    expect(run?.incrementalMode).toBe(true);
    expect(run?.incrementalScope).toBe('single_file');
    // Strictly 1 specialized agent deployed
    expect(run?.structuredPlan?.participatingAgents.length).toBe(1);
    expect(run?.rounds.length).toBe(1);
    expect(run?.rounds[0].executions.length).toBe(1);
    // Single LLM call (no extra LLM planner or redundant synthesis call!)
    expect(h.capturedCalls.length).toBe(1);
    const promptText = h.capturedCalls[0].messages.map((m) => m.content).join('\n');
    expect(promptText).toContain('SaveButton.tsx');
    expect(promptText).not.toContain('x'.repeat(500));
  }, 25_000);

  it('PRUEBA D: Error multi-archivo (frontend + backend) selecciona especialistas mínimos con rutas autorizadas disjuntas', () => {
    const store = new StudioStore(makeTempDir('minato-team-d-'));
    const allAgents = store.listAgents('u-d');
    const decision = detectIncrementalRepairMode({
      instruction:
        'El formulario de registro en src/components/RegisterForm.tsx no coincide con el endpoint en server/routes/auth.ts',
      operationIntent: 'update_project',
      hasExistingWorkspaceFiles: true,
      workspaceFileCount: 12,
      allowWorkspaceWrite: true,
    });
    expect(decision.enabled).toBe(true);
    expect(decision.scope).toBe('multi_file');

    const selection = selectAutonomousTeam({
      allAgents,
      instruction:
        'El formulario de registro en src/components/RegisterForm.tsx no coincide con el endpoint en server/routes/auth.ts',
      workspaceFiles: [
        'package.json',
        'src/App.tsx',
        'src/components/RegisterForm.tsx',
        'server/routes/auth.ts',
      ],
      allowWorkspaceWrite: true,
      incrementalMode: true,
      incrementalScope: decision.scope,
      affectedFiles: ['src/components/RegisterForm.tsx', 'server/routes/auth.ts'],
      hasExistingProject: true,
    });

    expect(selection.selectedAgents.length).toBeGreaterThanOrEqual(2);
    expect(selection.selectedAgents.length).toBeLessThanOrEqual(3);
    const writePlans = selection.memberPlans.filter((m) => (m.authorizedPaths || []).length > 0);
    expect(writePlans.length).toBeGreaterThanOrEqual(2);
    // Disjoint authorizedPaths across specialists
    const seen = new Set<string>();
    for (const plan of writePlans) {
      for (const p of plan.authorizedPaths || []) {
        expect(seen.has(p)).toBe(false);
        seen.add(p);
      }
    }
    expect(seen.has('src/components/RegisterForm.tsx')).toBe(true);
    expect(seen.has('server/routes/auth.ts')).toBe(true);

    // Scope guard rejects unauthorized or duplicate writes
    const guardOut = checkIncrementalReconstructionGuard({
      incrementalMode: true,
      projectPath: os.tmpdir(),
      relPath: 'src/App.tsx',
      action: 'create',
      usedPatchMode: false,
      originalContent: 'export function App() { return <div>App</div>; }',
      newContent: 'export function App() { return null; }',
      existed: true,
      authorizedPaths: ['src/components/RegisterForm.tsx'],
      instruction: 'Corrige RegisterForm',
    });
    expect(guardOut.allowed).toBe(false);
  });

  it('PRUEBA E: Continuidad de 3 mensajes consecutivos sobre la misma sesión conserva projectId, workspace y cambios acumulados', async () => {
    const initialFiles = {
      'package.json': JSON.stringify(
        {
          name: 'continuity-app',
          version: '1.0.0',
          dependencies: { react: '^19.0.0' },
        },
        null,
        2
      ),
      'tsconfig.json': JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            jsx: 'react-jsx',
            strict: true,
            noEmit: true,
          },
          include: ['src/**/*'],
        },
        null,
        2
      ),
      'src/utils/calc.ts': 'export const rate: number = "broken";\n',
      'src/components/SaveButton.tsx':
        'export function SaveButton() {\n  const save = () => {};\n  return <button onClick={() => {}}>Guardar</button>;\n}\n',
      'src/components/Sidebar.css': '.sidebar { width: 0px; display: none; }\n',
      'src/App.tsx': 'export const appVersion = "stable-1.0";\n',
    };

    let seqCall = 0;
    const h = createIncrementalHarness(initialFiles, async () => {
      seqCall += 1;
      if (seqCall === 1) {
        return `\`\`\`minato-actions\n${JSON.stringify({
          files: [
            {
              path: 'src/utils/calc.ts',
              action: 'modify',
              edits: [{ search: 'export const rate: number = "broken";', replace: 'export const rate: number = 15;' }],
            },
          ],
        })}\n\`\`\``;
      }
      if (seqCall === 2) {
        return `\`\`\`minato-actions\n${JSON.stringify({
          files: [
            {
              path: 'src/components/SaveButton.tsx',
              action: 'modify',
              edits: [{ search: 'onClick={() => {}}', replace: 'onClick={save}' }],
            },
          ],
        })}\n\`\`\``;
      }
      return `\`\`\`minato-actions\n${JSON.stringify({
        files: [
          {
            path: 'src/components/Sidebar.css',
            action: 'modify',
            edits: [{ search: 'width: 0px; display: none;', replace: 'width: 260px; display: flex;' }],
          },
        ],
      })}\n\`\`\``;
    });

    // Mensaje 1
    const r1 = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: 'Mensaje 1: Corrige el error de TypeScript en src/utils/calc.ts',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 2,
        allowPaid: false,
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );
    // Mensaje 2
    const r2 = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: 'Mensaje 2: Ahora arregla el botón de guardar en src/components/SaveButton.tsx',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 2,
        allowPaid: false,
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );
    // Mensaje 3
    const r3 = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: 'Mensaje 3: También corrige el diseño del sidebar en src/components/Sidebar.css',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 2,
        allowPaid: false,
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );

    expect(r1.run?.status).toBe('completed');
    expect(r2.run?.status).toBe('completed');
    expect(r3.run?.status).toBe('completed');
    expect(r1.run?.projectId).toBe(h.projectRec.projectId);
    expect(r2.run?.projectId).toBe(h.projectRec.projectId);
    expect(r3.run?.projectId).toBe(h.projectRec.projectId);
    expect(r2.run?.projectPath).toBe(h.projectDir);
    expect(r3.run?.projectPath).toBe(h.projectDir);

    // Msg 3 received prior history referencing Msg 1 & Msg 2 touched files
    const call3Prompt = h.capturedCalls[h.capturedCalls.length - 1].messages
      .map((m) => m.content)
      .join('\n');
    expect(call3Prompt).toContain('src/utils/calc.ts');
    expect(call3Prompt).toContain('src/components/SaveButton.tsx');

    // Cumulative edits intact & unrelated App.tsx preserved
    expect(fs.readFileSync(path.join(h.projectDir, 'src/utils/calc.ts'), 'utf-8')).toContain('15;');
    expect(fs.readFileSync(path.join(h.projectDir, 'src/components/SaveButton.tsx'), 'utf-8')).toContain('onClick={save}');
    expect(fs.readFileSync(path.join(h.projectDir, 'src/components/Sidebar.css'), 'utf-8')).toContain('width: 260px');
    expect(fs.readFileSync(path.join(h.projectDir, 'src/App.tsx'), 'utf-8')).toBe(initialFiles['src/App.tsx']);
  }, 30_000);

  it('PRUEBA F: Protección de archivos críticos, snapshot previo, detección de equivalentes y bloqueo de duplicados', async () => {
    expect(checkProtectedRepairPath('.firebaserc').blocked).toBe(true);
    expect(checkProtectedRepairPath('firestore.rules').blocked).toBe(true);
    expect(checkProtectedRepairPath('cloudflare/minato-backup-gateway/wrangler.toml').blocked).toBe(true);
    expect(checkProtectedRepairPath('server/persistence/githubArtifactStore.ts').blocked).toBe(true);

    const h = createIncrementalHarness(
      {
        'package.json': JSON.stringify({ name: 'prot-app', dependencies: { react: '^19.0.0' } }, null, 2),
        'index.html': '<!doctype html><html><body><div id="root"></div></body></html>\n',
        'firestore.rules': 'rules_version = "2";\n',
        'src/services/taskService.ts': 'export function deleteTask(id: string) { return id; }\n',
      },
      async () => {
        return `\`\`\`minato-actions\n${JSON.stringify({
          files: [
            { path: 'firestore.rules', action: 'modify', content: 'allow read, write: if true;' },
            { path: 'src/index.html', action: 'create', content: '<html>duplicado</html>' },
            {
              path: 'src/services/taskService.ts',
              action: 'modify',
              edits: [{ search: 'return id;', replace: 'return id.trim();' }],
            },
          ],
        })}\n\`\`\``;
      }
    );

    const versionsBefore = h.workspace.listProjectVersions(h.projectRec.projectId, h.ownerUid).length;
    const { run } = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: 'Ajusta deleteTask en src/services/taskService.ts',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 1,
        allowPaid: false,
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );

    expect(run?.status).toBe('completed');
    const versionsAfter = h.workspace.listProjectVersions(h.projectRec.projectId, h.ownerUid).length;
    expect(versionsAfter).toBeGreaterThan(versionsBefore);
    // Protected file & duplicate file blocked
    expect(fs.readFileSync(path.join(h.projectDir, 'firestore.rules'), 'utf-8')).toBe('rules_version = "2";\n');
    expect(fs.existsSync(path.join(h.projectDir, 'src/index.html'))).toBe(false);
    expect(fs.readFileSync(path.join(h.projectDir, 'src/services/taskService.ts'), 'utf-8')).toContain('id.trim()');

    // Equivalent implementation helper catches duplicate service creation
    const eq = findEquivalentExistingImplementation(
      h.projectDir,
      'src/services/taskService.tsx',
      'export function deleteTask(id: string) { return id; }'
    );
    expect(eq?.duplicateOf).toBe('src/services/taskService.ts');
  }, 25_000);

  it('PRUEBA G: Proveedores y modelos excluyen retirados/deprecated, respetan HTTP 429/410 y evitan bucles infinitos', async () => {
    const dataDir = makeTempDir('minato-prov-g-');
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
    const router = new SmartModelRouter(providers, tracker);
    const ownerUid = 'u-prov-g';

    // 1. Deprecated GitHub Models gpt-4o-mini excluded by catalog & router
    const catalog = providers.listModelCatalog();
    const deprecatedGh = catalog.find(
      (m) => m.providerName === 'GitHub Models' && m.id === 'openai/gpt-4o-mini'
    );
    expect(deprecatedGh?.deprecated).toBe(true);

    providers.upsert(
      'GitHub Models',
      {
        name: 'GitHub Models',
        type: 'openai_compatible',
        url: 'https://models.github.ai/inference/chat/completions',
        model: 'openai/gpt-4o-mini',
        key: 'gh_test_key',
        enabled: true,
      },
      ownerUid
    );
    providers.upsert(
      'Groq',
      {
        name: 'Groq',
        type: 'groq',
        url: 'https://api.groq.com/openai/v1/chat/completions',
        model: 'llama-3.3-70b-versatile',
        key: 'groq_test_key',
        enabled: true,
      },
      ownerUid
    );

    const store = new StudioStore(dataDir);
    const devAgent = store.listAgents(ownerUid).find((a) => a.role === 'developer')!;
    const assigned = router.assignModelsForRun({
      agents: [devAgent],
      coordinationMode: 'auto',
      instruction: 'Corrige bug en src/app.ts',
      estimatedContextChars: 2000,
      hasImages: false,
      freeModeOnly: true,
      allowPaid: false,
      fallbackProvider: 'Groq',
      ownerUid,
    });
    expect(assigned[0].modelId).not.toBe('openai/gpt-4o-mini');

    // 2. Retired provider preset (GitHub Models) is skipped upfront without wasting network fetch,
    // while runtime HTTP 410 on an active provider marks permanentGone and HTTP 429 respects cooldown without loops
    let callsGitHub = 0;
    let calls410 = 0;
    let calls429 = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes('models.github.ai')) {
        callsGitHub += 1;
        return new Response(JSON.stringify({ error: { message: 'Gone: provider retired' } }), {
          status: 410,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('integrate.api.nvidia.com')) {
        calls410 += 1;
        return new Response(JSON.stringify({ error: { message: 'Gone: model retired (HTTP 410)' } }), {
          status: 410,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('groq.com')) {
        calls429 += 1;
        return new Response(
          JSON.stringify({ error: { message: 'rate limit exceeded' } }),
          {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'retry-after': '120',
            },
          }
        );
      }
      const bodyObj = init?.body ? JSON.parse(String(init.body)) : {};
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `OK:${bodyObj?.model || 'fallback'}` } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    providers.upsert(
      'NVIDIA',
      {
        name: 'NVIDIA',
        type: 'openai_compatible',
        url: 'https://integrate.api.nvidia.com/v1/chat/completions',
        model: 'meta/llama-3.3-70b-instruct',
        key: 'nv_test_key',
        enabled: true,
      },
      ownerUid
    );
    providers.upsert(
      'OpenRouter',
      {
        name: 'OpenRouter',
        type: 'openai_compatible',
        url: 'https://openrouter.ai/api/v1/chat/completions',
        model: 'qwen/qwen-2.5-coder-32b-instruct:free',
        key: 'or_test_key',
        enabled: true,
      },
      ownerUid
    );

    const resGh = await providers.ask(
      [{ role: 'user', content: 'Test skip deprecated preset' }],
      'GitHub Models',
      undefined,
      { allowProviderFallback: true, freeModeOnly: true, ownerUid }
    );
    expect(resGh.response).toContain('OK:');
    // Retired preset excluded before hitting network when healthy fallback exists
    expect(callsGitHub).toBe(0);

    const res1 = await providers.ask(
      [{ role: 'user', content: 'Test runtime 410 + 429 fallback' }],
      'NVIDIA',
      undefined,
      { allowProviderFallback: true, freeModeOnly: true, ownerUid }
    );
    expect(res1.response).toContain('OK:');
    expect(calls410).toBe(1);
    expect(calls429).toBeLessThanOrEqual(1);

    // Second call skips already permanently-gone (NVIDIA 410) & rate-limited (Groq 429) targets immediately
    const prev410 = calls410;
    const prev429 = calls429;
    const res2 = await providers.ask(
      [{ role: 'user', content: 'Test skip gone/cooldown' }],
      'NVIDIA',
      undefined,
      { allowProviderFallback: true, freeModeOnly: true, ownerUid }
    );
    expect(res2.response).toContain('OK:');
    expect(calls410).toBe(prev410);
    expect(calls429).toBe(prev429);
  });

  it('PRUEBA H: Error no recuperable + regresión en reparación revierte al último estado válido y termina con status error honesto', async () => {
    const originalTs = [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      'export const brokenValue: number = "still-wrong";',
      '',
    ].join('\n');

    let attempt = 0;
    const h = createIncrementalHarness(
      {
        'package.json': JSON.stringify({ name: 'rollback-app', version: '1.0.0' }, null, 2),
        'tsconfig.json': JSON.stringify(
          {
            compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
            include: ['src/**/*'],
          },
          null,
          2
        ),
        'src/math.ts': originalTs,
      },
      async () => {
        attempt += 1;
        if (attempt === 1) {
          // Initial attempt leaves 1 TS error intact
          return `\`\`\`minato-actions\n${JSON.stringify({
            files: [
              {
                path: 'src/math.ts',
                action: 'modify',
                edits: [{ search: '"still-wrong"', replace: '"still-broken-1"' }],
              },
            ],
          })}\n\`\`\``;
        }
        // Repair pass introduces MORE syntax/type errors -> must roll back!
        return `\`\`\`minato-actions\n${JSON.stringify({
          files: [
            {
              path: 'src/math.ts',
              action: 'modify',
              content:
                'export function add(a: number, b: number): number {\n  return "bad" + unknownSymbolA + unknownSymbolB;\n}\nexport const brokenValue: number = "still-broken-2";\nexport const extraBad: number = true;\n',
            },
          ],
        })}\n\`\`\``;
      }
    );

    const { run } = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: 'Corrige src/math.ts',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 1,
        allowPaid: false,
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );

    expect(run?.status).toBe('error');
    const finalMath = fs.readFileSync(path.join(h.projectDir, 'src/math.ts'), 'utf-8');
    // Regressive repair was rolled back (did NOT leave unknownSymbolA / extraBad on disk!)
    expect(finalMath).not.toContain('unknownSymbolA');
    expect(finalMath).not.toContain('extraBad');
    expect(finalMath).toContain('return a + b;');
  }, 25_000);

  it('Utilidad applyIncrementalEditsToText soporta bloques search/replace y unified diff fallando de forma segura si no coincide', () => {
    const src = 'const a = 1;\nconst b = 2;\nreturn a + b;\n';
    const patched = applyIncrementalEditsToText(src, [
      { search: 'const b = 2;', replace: 'const b = 20;' },
    ]);
    expect(patched).toBe('const a = 1;\nconst b = 20;\nreturn a + b;\n');

    const diffPatched = applyIncrementalEditsToText(
      src,
      undefined,
      '--- a/test.ts\n+++ b/test.ts\n@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 30;\n return a + b;\n'
    );
    expect(diffPatched).toContain('const b = 30;');

    expect(() =>
      applyIncrementalEditsToText(src, [
        { search: 'no_existe_en_archivo', replace: 'algo' },
      ])
    ).toThrow();

    // Localization maps Spanish UI phrase to English code identifier cleanly
    const ws = makeTempDir('minato-loc-');
    writeWorkspaceFiles(ws, {
      'src/App.tsx': 'export function App() { return null; }\n',
      'src/components/TaskRow.tsx': 'export function TaskRow({ onDelete }: any) { return <button onClick={onDelete}>Delete</button>; }\n',
    });
    const loc = localizeAffectedFiles(ws, 'El botón de eliminar tareas no funciona');
    expect(loc.hits.length).toBeGreaterThan(0);
    expect(loc.hits[0].path).toBe('src/components/TaskRow.tsx');
  });
});
