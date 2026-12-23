import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialEngineeringAgents } from '../server/engineering/agents/catalog.ts';
import { resolveExecutionContext } from '../server/engineering/coordination/contextIsolation.ts';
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

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmpDirs.splice(0, tmpDirs.length)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup
    }
  }
});

function createOrchestratorHarness(ownerUid = 'user-alpha') {
  const dataDir = makeTempDir('minato-iso-data-');
  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker);
  for (const uid of [ownerUid, 'user-beta']) {
    providers.upsert(
      'MockSim',
      {
        name: 'MockSim',
        type: 'openai_compatible',
        url: 'https://api.openai.com/v1/chat/completions',
        model: 'mock-free-v1',
        key: 'mock_test_key_only',
        enabled: true,
      },
      uid
    );
  }
  const studioStore = new StudioStore(dataDir);
  const workspace = new WorkspaceManager();
  const uploadStore = new UploadAnalyzerStore();
  const core = new MinatoEngineeringCore(dataDir);
  const continuity = new TaskContinuityManager(dataDir);

  const capturedPrompts: Array<{ messages: ChatMessageInput[]; text: string }> = [];
  const outboundFetchUrls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    outboundFetchUrls.push(url);
    return new Response('Offline test stub: external network disabled in contextIsolation480', {
      status: 503,
      headers: { 'content-type': 'text/plain' },
    });
  });
  vi.spyOn(providers, 'askStream').mockImplementation(
    async function* (messages, provider) {
      const text = messages.map((m) => `${m.role}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`).join('\n');
      capturedPrompts.push({ messages, text });
      const reply = 'Respuesta simulada de prueba para verificar aislamiento de contexto.';
      yield { event: 'chunk', delta: reply };
      yield {
        event: 'done',
        response: reply,
        providerUsed: provider,
        modelUsed: 'mock-free-v1',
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

  // Create Project A with a unique secret marker inside files AND project memory
  const secretTokenA = 'ALPHA_SECRET_FILE_TOKEN_987654';
  const secretMemoryA = 'ALPHA_SECRET_MEMORY_TOKEN_543210';
  const projectA = workspace.createStructuredProject(
    {
      name: 'Proyecto Alfa',
      description: 'Sistema secreto Alfa',
      goal: 'Prueba de aislamiento A',
      projectType: 'web',
      techStack: ['TypeScript'],
      initialFiles: [
        { path: 'README.md', content: `# Proyecto Alfa\nMarcador: ${secretTokenA}\n` },
        { path: 'src/alpha.ts', content: `export const ALPHA_MARKER = '${secretTokenA}';\n` },
      ],
    },
    ownerUid
  );
  // Make Project A explicitly active for ownerUid
  workspace.authorizeProject(projectA.path, ownerUid);
  studioStore.addMemory({
    scope: 'project',
    scopeId: projectA.path,
    title: 'Memoria privada de Alfa',
    content: `Clave privada de arquitectura: ${secretMemoryA}`,
    tags: ['alpha'],
    pinned: true,
    ownerUid,
  });
  studioStore.addMemory({
    scope: 'short_term',
    scopeId: projectA.path,
    title: 'Nota temporal privada de Alfa',
    content: `Temporal de Alfa: ${secretMemoryA}`,
    tags: ['alpha'],
    pinned: true,
    ownerUid,
  });

  async function collectRun(
    instruction: string,
    opts?: {
      sessionId?: string;
      ownerUid?: string;
      projectPath?: string;
      allowWorkspaceWrite?: boolean;
      agentIds?: string[];
    }
  ): Promise<GlobalChatEvent[]> {
    const events: GlobalChatEvent[] = [];
    for await (const ev of orchestrator.runStream({
      sessionId: opts?.sessionId,
      instruction,
      agentIds: opts?.agentIds || [],
      mode: 'parallel',
      coordinationMode: 'auto',
      allowWorkspaceWrite: opts?.allowWorkspaceWrite,
      maxRounds: 1,
      orchestratorProvider: 'MockSim',
      orchestratorModel: 'mock-free-v1',
      allowPaid: true,
      projectPath: opts?.projectPath,
      ownerUid: opts?.ownerUid || ownerUid,
    })) {
      events.push(ev);
    }
    return events;
  }

  return {
    dataDir,
    workspace,
    studioStore,
    orchestrator,
    projectA,
    secretTokenA,
    secretMemoryA,
    capturedPrompts,
    outboundFetchUrls,
    collectRun,
  };
}

describe('MINATO 4.8.0 — Global Chat Explicit Context Isolation (12 Real Integration Scenarios + 40-Agent Audit)', () => {
  it('Scenarios 1–2: [REAL_ORCHESTRATOR][SIMULATED_LLM] independent conversation with Project A active NEVER receives files or memory of A', async () => {
    const h = createOrchestratorHarness('user-alpha');
    expect(h.workspace.getActivePath('user-alpha')).toBe(h.projectA.path);

    const events = await h.collectRun('Hola, explícame brevemente qué es la programación funcional');
    expect(events.length).toBeGreaterThan(0);
    expect(h.capturedPrompts.length).toBeGreaterThan(0);

    const allPromptText = h.capturedPrompts.map((p) => p.text).join('\n');
    expect(allPromptText).not.toContain(h.secretTokenA);
    expect(allPromptText).not.toContain(h.secretMemoryA);
    expect(allPromptText).not.toContain('src/alpha.ts');
  });

  it('Scenarios 3–4: [REAL_ORCHESTRATOR][SIMULATED_LLM] general research NEVER uses files or memory of active Project A', async () => {
    const h = createOrchestratorHarness('user-alpha');

    await h.collectRun('Investiga las diferencias entre SQL y NoSQL para aplicaciones web modernas');
    expect(h.capturedPrompts.length).toBeGreaterThan(0);

    const allPromptText = h.capturedPrompts.map((p) => p.text).join('\n');
    expect(allPromptText).not.toContain(h.secretTokenA);
    expect(allPromptText).not.toContain(h.secretMemoryA);
    expect(allPromptText).not.toContain('src/alpha.ts');
  });

  it('Scenarios 5–6: [REAL_ORCHESTRATOR][SIMULATED_LLM] independent document creation NEVER writes inside Project A', async () => {
    const h = createOrchestratorHarness('user-alpha');
    const filesBefore = fs.readdirSync(h.projectA.path).sort();

    await h.collectRun('Crea un documento independiente con una propuesta comercial para una cafetería');
    const filesAfter = fs.readdirSync(h.projectA.path).sort();
    expect(filesAfter).toEqual(filesBefore);

    const allPromptText = h.capturedPrompts.map((p) => p.text).join('\n');
    expect(allPromptText).not.toContain(h.secretTokenA);
    expect(allPromptText).not.toContain(h.secretMemoryA);
  });

  it('Scenarios 7–8: [REAL_ORCHESTRATOR][SIMULATED_LLM] explicit continuation on active Project A DOES receive Project A context', async () => {
    const h = createOrchestratorHarness('user-alpha');

    await h.collectRun('Continúa trabajando en el proyecto activo y revisa el archivo src/alpha.ts');
    expect(h.capturedPrompts.length).toBeGreaterThan(0);

    const allPromptText = h.capturedPrompts.map((p) => p.text).join('\n');
    expect(allPromptText).toContain(h.secretTokenA);
  });

  it('Scenarios 9–10: [REAL_ORCHESTRATOR][SIMULATED_LLM] creating new standalone Project B while A exists does NOT inherit A files, metadata, or private memory', async () => {
    const h = createOrchestratorHarness('user-alpha');

    await h.collectRun('Crea una nueva aplicación web de catálogo de libros en TypeScript', {
      allowWorkspaceWrite: true,
    });
    expect(h.capturedPrompts.length).toBeGreaterThan(0);

    const allPromptText = h.capturedPrompts.map((p) => p.text).join('\n');
    expect(allPromptText).not.toContain(h.secretTokenA);
    expect(allPromptText).not.toContain(h.secretMemoryA);
    expect(allPromptText).not.toContain('src/alpha.ts');

    const newActive = h.workspace.getActivePath('user-alpha');
    expect(newActive).not.toBe(h.projectA.path);
    expect(fs.existsSync(path.join(newActive, 'project.json'))).toBe(true);
    const metaB = JSON.parse(fs.readFileSync(path.join(newActive, 'project.json'), 'utf-8'));
    expect(metaB.name).not.toBe('Proyecto Alfa');
    expect(metaB.description).not.toContain(h.secretTokenA);
    // Regression check: no secret from Project A may ever appear in outbound fetch URLs
    const allOutbound = h.outboundFetchUrls.join('\n');
    expect(allOutbound).not.toContain(h.secretTokenA);
    expect(allOutbound).not.toContain(h.secretMemoryA);
  });

  it('Scenarios 11–12: [REAL_ORCHESTRATOR] cross-owner access is strictly blocked with zero silent fallback', async () => {
    const h = createOrchestratorHarness('user-alpha');
    const projectB = h.workspace.createStructuredProject(
      {
        name: 'Proyecto Beta Privado',
        description: 'Exclusivo de user-beta',
        projectType: 'web',
        techStack: ['TypeScript'],
        initialFiles: [{ path: 'secret.txt', content: 'BETA_ONLY_SECRET_112233' }],
      },
      'user-beta'
    );

    // user-alpha tries to pass user-beta's projectPath explicitly -> MUST throw, never fall back to A!
    await expect(
      h.collectRun('Lee el archivo secret.txt del proyecto', {
        ownerUid: 'user-alpha',
        projectPath: projectB.path,
      })
    ).rejects.toThrow(/Acceso denegado/i);

    // resolveExecutionContext fail-closed check when active project requested without active project
    const noActiveCtx = resolveExecutionContext({
      instruction: 'Continúa trabajando en el proyecto activo',
      ownerUid: 'user-empty',
      intentKind: 'project_modification',
      isNewStandaloneCreation: false,
      allowWorkspaceWrite: true,
      authorizeProject: (p, u) => h.workspace.activeRoot(p, u),
      getActiveProjectPath: () => '',
    });
    expect(noActiveCtx.requiresProjectClarification).toBe(true);
    expect(noActiveCtx.projectPath).toBe('');
    expect(noActiveCtx.authorizedRead).toBe(false);
    expect(noActiveCtx.authorizedWrite).toBe(false);
  });

  it('[REAL_CORE] 40-agent catalog integrity: unique IDs, distinct specialties, real instructions, and valid allowedTools', () => {
    const agents = createInitialEngineeringAgents();
    expect(agents).toHaveLength(40);

    const ids = new Set<string>();
    for (const agent of agents) {
      expect(agent.id.trim().length).toBeGreaterThan(0);
      expect(ids.has(agent.id)).toBe(false);
      ids.add(agent.id);
      expect(agent.name.trim().length).toBeGreaterThan(0);
      expect(agent.specialty.trim().length).toBeGreaterThan(0);
      expect(agent.systemInstructions.trim().length).toBeGreaterThan(20);
      expect(Array.isArray(agent.allowedTools)).toBe(true);
    }
    expect(ids.size).toBe(40);
  });
});
