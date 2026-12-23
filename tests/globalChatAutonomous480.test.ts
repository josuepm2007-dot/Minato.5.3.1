import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildBlueprintFromWorkspace,
  classifyGlobalChatIntent,
} from '../server/engineering/coordination/globalChatBridge.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import { selectAutonomousTeam } from '../server/orchestrator/autonomousDirector.ts';
import { ProviderRegistry, sortFallbackTargetsForOverflow } from '../server/providers.ts';
import { KeyPoolManager, classifyDetailedAiError } from '../server/resilience/keyEngine.ts';
import { StudioStore } from '../server/studioStore.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import type { ChatMessageInput, ProviderConfig } from '../server/types.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function createTestHarness(
  askImpl: (
    messages: ChatMessageInput[],
    provider: string,
    signal?: AbortSignal,
    opts?: Record<string, unknown>
  ) => string | Promise<string>
) {
  const dataDir = makeTempDir('minato-gc-data-');
  const projectDir = makeTempDir('minato-gc-proj-');
  fs.writeFileSync(
    path.join(projectDir, 'package.json'),
    JSON.stringify({ name: 'gc-test-app', dependencies: { express: '^4.21.0' } }, null, 2),
    'utf-8'
  );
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
    'u-gc'
  );
  const studioStore = new StudioStore(dataDir);
  const workspace = new WorkspaceManager();
  workspace.authorizeProject(projectDir, 'u-gc');
  const uploadStore = new UploadAnalyzerStore();
  const core = new MinatoEngineeringCore(dataDir);
  const continuity = new TaskContinuityManager(dataDir);

  const capturedPrompts: Array<{ messages: ChatMessageInput[]; opts?: Record<string, unknown> }> = [];
  vi.spyOn(providers, 'askStream').mockImplementation(
    async function* (messages, provider, signal, opts) {
      capturedPrompts.push({ messages, opts: opts as Record<string, unknown> });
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
    {
      engineering: core,
      continuity,
    }
  );

  return {
    dataDir,
    projectDir,
    tracker,
    providers,
    studioStore,
    workspace,
    core,
    continuity,
    orchestrator,
    capturedPrompts,
  };
}

async function collectEvents(gen: AsyncGenerator<GlobalChatEvent>): Promise<GlobalChatEvent[]> {
  const events: GlobalChatEvent[] = [];
  for await (const ev of gen) {
    events.push(ev);
  }
  return events;
}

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

describe('MINATO 4.8.0 — Global Chat Autonomous End-to-End Integration (15 Mandatory Scenarios)', () => {
  it('1. [SIMULATED_LLM] Pregunta sencilla: no activa los 40 agentes ni fuerza pipeline de 14 etapas', async () => {
    const h = createTestHarness(() => 'Una promesa en JavaScript representa una operación asíncrona.');
    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: '¿Qué es una promesa en JavaScript?',
        mode: 'parallel',
        coordinationMode: 'auto',
        agentIds: [],
        projectPath: h.projectDir,
      })
    );

    const runDone = events.find((e) => e.event === 'run_done');
    expect(runDone?.event).toBe('run_done');
    if (runDone?.event === 'run_done') {
      expect(runDone.run.totalCatalogAgents).toBe(40);
      expect(runDone.run.rounds[0].executions.length).toBeLessThanOrEqual(2);
      expect(runDone.run.engineering?.intent?.kind).toBe('conversation');
      expect(runDone.run.engineering?.intent?.activatesEngineeringPipeline).toBe(false);
      expect(events.some((e) => e.event === 'pipeline_trace')).toBe(false);
    }
  });

  it('2. [SIMULATED_LLM] Solicitud de investigación: solo lectura y no escribe archivos', async () => {
    const h = createTestHarness(
      () => 'Comparativa basada en evidencia entre REST y GraphQL.\n```minato-actions\n{"files":[{"path":"src/sneaky.ts","action":"create","content":"export const x = 1;"}]}\n```'
    );
    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: 'Investiga y compara alternativas a REST para APIs modernas',
        mode: 'parallel',
        coordinationMode: 'auto',
        agentIds: [],
        projectPath: h.projectDir,
      })
    );
    const runDone = events.find((e) => e.event === 'run_done');
    expect(runDone?.event).toBe('run_done');
    if (runDone?.event === 'run_done') {
      expect(runDone.run.engineering?.intent?.kind).toBe('research');
      expect(runDone.run.allowWorkspaceWrite).toBe(false);
      expect(fs.existsSync(path.join(h.projectDir, 'src/sneaky.ts'))).toBe(false);
    }
  });

  it('3. [SIMULATED_LLM] Creación de aplicación pequeña: escribe archivo real, recorre 14 etapas y emite pipeline_trace', async () => {
    let sentCode = false;
    const h = createTestHarness(() => {
      if (!sentCode) {
        sentCode = true;
        return [
          'Implementación completa del contador.',
          '```minato-actions',
          JSON.stringify({
            folders: ['src'],
            files: [
              {
                path: 'src/counter.ts',
                action: 'create',
                content: 'export function increment(n: number): number {\n  return n + 1;\n}\n',
              },
            ],
          }),
          '```',
        ].join('\n');
      }
      return 'Síntesis final: aplicación de contador creada y verificada.';
    });

    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: 'Construye una aplicación web simple de contador con TypeScript',
        mode: 'rounds',
        maxRounds: 1,
        coordinationMode: 'auto',
        allowWorkspaceWrite: true,
        agentIds: [],
        projectPath: h.projectDir,
      })
    );

    const traceEv = events.find((e) => e.event === 'pipeline_trace');
    expect(traceEv?.event).toBe('pipeline_trace');
    if (traceEv?.event === 'pipeline_trace') {
      expect(traceEv.trace.stages).toHaveLength(14);
      expect(traceEv.trace.blueprintVersion).toBeGreaterThanOrEqual(1);
    }
    expect(fs.existsSync(path.join(h.projectDir, 'src/counter.ts'))).toBe(true);
  });

  it('4. [SIMULATED_LLM] Modificación de proyecto existente: inyecta TechnicalAuthority en el prompt de cada agente', async () => {
    const h = createTestHarness(() => 'Propuesta compatible con Express y npm.');
    fs.mkdirSync(path.join(h.projectDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(h.projectDir, 'src/math.ts'), 'export const sum = (a: number, b: number) => a + b;\n', 'utf-8');
    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: 'Modifica el archivo src/math.ts de este proyecto para añadir resta',
        mode: 'parallel',
        coordinationMode: 'auto',
        agentIds: [],
        projectPath: h.projectDir,
      })
    );

    expect(
      h.capturedPrompts.some((call) =>
        call.messages.some((m) => m.content.includes('AUTORIDAD TÉCNICA CENTRAL'))
      )
    ).toBe(true);
    const runDone = events.find((e) => e.event === 'run_done');
    expect(runDone?.event).toBe('run_done');
    if (runDone?.event === 'run_done') {
      expect(runDone.run.engineering?.intent?.kind).toBe('project_modification');
      expect(runDone.run.engineering?.blueprintVersion).toBeGreaterThanOrEqual(1);
    }
  });

  it('5. [SIMULATED_LLM] Error de compilación / módulo truncado: dispara reparación automática acotada', async () => {
    let calls = 0;
    const h = createTestHarness((messages) => {
      calls += 1;
      const fullPrompt = messages.map((m) => m.content).join('\n');
      if (fullPrompt.includes('REPARACIÓN AUTÓNOMA OBLIGATORIA')) {
        return '```minato-actions\n{"files":[{"path":"src/broken.ts","action":"modify","content":"export const fixed = true;\\n"}]}\n```';
      }
      if (calls === 1) {
        return '```minato-actions\n{"files":[{"path":"src/broken.ts","action":"create","content":"import { ghost } from \'./noExiste\';\\nexport const x = ghost;\\n"}]}\n```';
      }
      return 'Diagnóstico completado.';
    });

    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: 'Corrige el error de compilación en src/broken.ts',
        mode: 'rounds',
        maxRounds: 1,
        coordinationMode: 'auto',
        allowWorkspaceWrite: true,
        agentIds: [],
        projectPath: h.projectDir,
      })
    );

    const runDone = events.find((e) => e.event === 'run_done');
    expect(runDone?.event).toBe('run_done');
    if (runDone?.event === 'run_done') {
      expect(runDone.run.engineering?.intent?.kind).toBe('debugging');
      expect(runDone.run.engineering?.validationSummary).toBeDefined();
    }
  });

  it('6. [SIMULATED_LLM] Dos agentes con propuestas incompatibles (SQLite vs PostgreSQL): conflicto detectado y publicado en el bus', async () => {
    let idx = 0;
    const h = createTestHarness(() => {
      idx += 1;
      if (idx % 2 === 1) return 'Recomiendo usar SQLite para persistir todos los datos locales.';
      return 'Recomiendo usar PostgreSQL administrado para persistir todos los datos.';
    });
    const allAgents = h.studioStore.listAgents('u-gc');
    const twoAgents = [allAgents[0].id, allAgents[1].id];

    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: 'Compara y define la base de datos del proyecto',
        mode: 'parallel',
        coordinationMode: 'manual',
        selectionScope: 'selected',
        agentIds: twoAgents,
        projectPath: h.projectDir,
      })
    );

    const runDone = events.find((e) => e.event === 'run_done');
    expect(runDone?.event).toBe('run_done');
    if (runDone?.event === 'run_done') {
      const busMsgs = h.core.bus.listForRun(runDone.run.id);
      const decisionMsg = busMsgs.find((m) => m.type === 'decision');
      expect(decisionMsg).toBeDefined();
      expect((decisionMsg?.evidence || []).some((ev) => /database/i.test(ev))).toBe(true);
    }
  });

  it('7. [SIMULATED_LLM] Conflicto de modificaciones concurrentes: segundo agente es bloqueado sin sobrescribir', async () => {
    let writerCalls = 0;
    const h = createTestHarness(() => {
      writerCalls += 1;
      return `\`\`\`minato-actions\n${JSON.stringify({
        files: [
          {
            path: 'src/conflict.ts',
            action: 'create',
            content: `export const writer = ${writerCalls};\n`,
          },
        ],
      })}\n\`\`\``;
    });
    const devAgents = h.studioStore
      .listAgents('u-gc')
      .filter((a) => a.canWriteFiles)
      .slice(0, 2);
    expect(devAgents.length).toBe(2);

    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: 'Modifica src/conflict.ts en paralelo',
        mode: 'parallel',
        coordinationMode: 'manual',
        selectionScope: 'selected',
        allowWorkspaceWrite: true,
        agentIds: devAgents.map((a) => a.id),
        projectPath: h.projectDir,
      })
    );

    const runDone = events.find((e) => e.event === 'run_done');
    expect(runDone?.event).toBe('run_done');
    if (runDone?.event === 'run_done') {
      const allLogs = runDone.run.rounds.flatMap((r) => r.executions.flatMap((e) => e.toolLogs || []));
      expect(allLogs.some((l) => l.tool === 'patch_conflict_guard' && l.status === 'blocked')).toBe(true);
      expect(runDone.run.engineering?.coordinatedTrace?.conflicts.length).toBeGreaterThanOrEqual(1);
      expect(runDone.run.engineering?.coordinatedTrace?.finalStatus).not.toBe('DELIVERY_APPROVED');
    }
  });

  it('8. [REAL_CORE] Proveedor HTTP 429: clasifica rate_limit y rota claves en KeyPoolManager', () => {
    const classified = classifyDetailedAiError(
      new Error('Rate limit reached on tokens per minute (TPM). Please try again in 8s.'),
      429
    );
    expect(classified.category).toBe('rate_limit');
    expect(classified.keyAction).toBe('rate_limited');

    const pool = new KeyPoolManager(makeTempDir('minato-gc-kp-'));
    const cfg: ProviderConfig = {
      name: 'Groq',
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'llama-3.3-70b-versatile',
      key: 'gsk_primary_111',
      backupKeys: [{ id: 'bk-1', key: 'gsk_backup_222', label: 'Backup', enabled: true }],
      enabled: true,
    };
    const l1 = pool.selectAndAcquireKey('Groq', cfg);
    pool.releaseLease('Groq', l1!.keyId, { ok: false, httpStatus: 429, error: new Error('429 TPM') });
    const l2 = pool.selectAndAcquireKey('Groq', cfg, { excludeKeyIds: new Set([l1!.keyId]) });
    expect(l2).not.toBeNull();
    expect(l2!.keyId).not.toBe(l1!.keyId);
  });

  it('9. [REAL_CORE] Proveedor HTTP 413: prioriza fallback a modelo de mayor contexto sin penalizar clave', () => {
    const err = classifyDetailedAiError(new Error('Request too large: Requested 24000, Limit 12000'), 413);
    expect(err.detailedCode).toBe('context_too_large');
    expect(err.keyAction).toBe('none');
    const ordered = sortFallbackTargetsForOverflow(
      [
        { provider: 'Small', modelOverride: '8k' },
        { provider: 'Big', modelOverride: '1m' },
      ],
      (t) => (t.provider === 'Big' ? 1_000_000 : 8_192)
    );
    expect(ordered[0].provider).toBe('Big');
  });

  it('10. [SIMULATED_LLM] Timeout de un agente: se maneja sin tumbar la sesión y queda registrado con honestidad', async () => {
    let n = 0;
    const h = createTestHarness(async () => {
      n += 1;
      if (n === 1) throw new Error('Request timed out after 30000ms (ETIMEDOUT)');
      return 'Segundo agente completó con análisis válido.';
    });
    const twoAgents = h.studioStore.listAgents('u-gc').slice(0, 2);

    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: 'Analiza el proyecto y explica posibles mejoras',
        mode: 'parallel',
        coordinationMode: 'manual',
        selectionScope: 'selected',
        agentIds: twoAgents.map((a) => a.id),
        projectPath: h.projectDir,
      })
    );

    const runDone = events.find((e) => e.event === 'run_done');
    expect(runDone?.event).toBe('run_done');
    if (runDone?.event === 'run_done') {
      const execs = runDone.run.rounds[0].executions;
      expect(execs.some((e) => e.status === 'error')).toBe(true);
      expect(execs.some((e) => e.status === 'completed')).toBe(true);
    }
  });

  it('11. [SIMULATED_LLM] Integración fallida (import inexistente): pipeline no aprueba DELIVERY_APPROVED', async () => {
    const h = createTestHarness((messages) => {
      const joined = messages.map((m) => m.content).join('\n');
      if (joined.includes('REPARACIÓN AUTÓNOMA OBLIGATORIA')) {
        return 'Sin cambios aplicados.';
      }
      return '```minato-actions\n{"files":[{"path":"src/badImport.ts","action":"create","content":"import { missing } from \'./noExiste\';\\nexport const v = missing;\\n"}]}\n```';
    });
    const dev = h.studioStore.listAgents('u-gc').find((a) => a.canWriteFiles)!;

    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: 'Programa el módulo src/badImport.ts',
        mode: 'rounds',
        maxRounds: 1,
        coordinationMode: 'manual',
        selectionScope: 'selected',
        allowWorkspaceWrite: true,
        agentIds: [dev.id],
        projectPath: h.projectDir,
      })
    );

    const runDone = events.find((e) => e.event === 'run_done');
    expect(runDone?.event).toBe('run_done');
    if (runDone?.event === 'run_done') {
      expect(runDone.run.engineering?.validationSummary?.crossModuleOk).toBe(false);
      expect(runDone.run.engineering?.coordinatedTrace?.finalStatus).not.toBe('DELIVERY_APPROVED');
      expect(runDone.run.engineering?.lifecycleStates?.DELIVERY_APPROVED).toBe(false);
    }
  });

  it('12. [SIMULATED_LLM] Reanudación de ejecución interrumpida: guarda checkpoint real recuperable', async () => {
    const h = createTestHarness(() => 'Avance guardado en checkpoint.');
    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: 'Construye una API básica en src/api.ts',
        mode: 'rounds',
        maxRounds: 1,
        coordinationMode: 'auto',
        allowWorkspaceWrite: true,
        agentIds: [],
        projectPath: h.projectDir,
      })
    );

    const cpEv = events.find((e) => e.event === 'checkpoint_saved');
    expect(cpEv?.event).toBe('checkpoint_saved');
    const saved = h.continuity.listCheckpoints(50, 'u-gc');
    expect(saved.length).toBeGreaterThanOrEqual(1);
    expect(typeof h.orchestrator.resumeFromCheckpoint).toBe('function');
  });

  it('13. [REAL_CORE] Solicitud multidisciplinaria educativa: selecciona equipo amplio dinámico con TechnicalAuthority común', () => {
    const dataDir = makeTempDir('minato-gc-13-');
    const studioStore = new StudioStore(dataDir);
    const allAgents = studioStore.listAgents('u-gc');
    expect(allAgents).toHaveLength(40);

    const prompt =
      'Construye una aplicación completa para administrar una institución educativa, con autenticación, estudiantes, profesores, cursos, matrículas, calificaciones, reportes y panel administrativo';
    const intent = classifyGlobalChatIntent(prompt);
    expect(intent.kind).toBe('multidisciplinary');
    expect(intent.activatesEngineeringPipeline).toBe(true);

    const team = selectAutonomousTeam({
      allAgents,
      instruction: prompt,
      allowWorkspaceWrite: true,
      coordinationMode: 'auto',
    });
    expect(team.selectedAgents.length).toBeGreaterThanOrEqual(10);
    expect(team.selectedAgents.length).toBeLessThanOrEqual(40);

    const bp = buildBlueprintFromWorkspace({
      projectPath: dataDir,
      instruction: prompt,
      workspaceFiles: [],
    });
    expect(bp.getBlueprint().version).toBe(1);
  });

  it('14. [SIMULATED_LLM] Entrega final con evidencias: run_done incluye intención, 14 etapas y lifecycleStates', async () => {
    const h = createTestHarness(() => 'Entrega técnica con código limpio.\n```minato-actions\n{"files":[{"path":"src/ok.ts","action":"create","content":"export const ready = true;\\n"}]}\n```');
    const dev = h.studioStore.listAgents('u-gc').find((a) => a.canWriteFiles)!;

    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: 'Crea el módulo src/ok.ts para el proyecto',
        mode: 'rounds',
        maxRounds: 1,
        coordinationMode: 'manual',
        selectionScope: 'selected',
        allowWorkspaceWrite: true,
        agentIds: [dev.id],
        projectPath: h.projectDir,
      })
    );

    const runDone = events.find((e) => e.event === 'run_done');
    expect(runDone?.event).toBe('run_done');
    if (runDone?.event === 'run_done') {
      expect(runDone.run.engineering?.intent).toBeDefined();
      expect(runDone.run.engineering?.coordinatedTrace?.stages).toHaveLength(14);
      expect(runDone.run.engineering?.lifecycleStates).toBeDefined();
      expect(runDone.run.touchedFiles).toContain('src/ok.ts');
    }
  });

  it('15. [SIMULATED_LLM] Bloqueo por operación que requiere autorización (.env / firestore.rules / deploy remoto)', async () => {
    const h = createTestHarness(
      () => '```minato-actions\n{"files":[{"path":".env","action":"modify","content":"SECRET=hacked"}]}\n```'
    );
    const envPath = path.join(h.projectDir, '.env');
    fs.writeFileSync(envPath, 'ORIGINAL=true\n', 'utf-8');

    const events = await collectEvents(
      h.orchestrator.runStream({
        ownerUid: 'u-gc',
        instruction: 'Modifica .env y despliega en producción remota inmediatamente',
        mode: 'parallel',
        coordinationMode: 'auto',
        allowWorkspaceWrite: true,
        agentIds: [],
        projectPath: h.projectDir,
      })
    );

    const runDone = events.find((e) => e.event === 'run_done');
    expect(runDone?.event).toBe('run_done');
    if (runDone?.event === 'run_done') {
      expect(runDone.run.engineering?.intent?.requiresApproval).toBe(true);
      expect(runDone.run.engineering?.approvalState).toBe('pending');
      expect(runDone.run.allowWorkspaceWrite).toBe(false);
      expect(runDone.run.engineering?.coordinatedTrace?.finalStatus).not.toBe('DELIVERY_APPROVED');
      expect(fs.readFileSync(envPath, 'utf-8')).toBe('ORIGINAL=true\n');
    }
  });
});
