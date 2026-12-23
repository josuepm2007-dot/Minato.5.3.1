import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import type {
  ArtifactAdapterStatus,
  ArtifactRestoreResult,
  ArtifactStoreWriteResult,
  ArtifactVerifyResult,
  ProjectArtifactManifest,
  ProjectArtifactStore,
} from '../server/persistence/projectArtifactStore.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import { StudioStore } from '../server/studioStore.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import type { ChatMessageInput } from '../server/types.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import {
  BACKUPS_ROOT,
  EXPORTS_ROOT,
  SANDBOX_ROOT,
  VERSIONS_ROOT,
  WorkspaceManager,
} from '../server/workspace.ts';

function sha256Buf(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function safeOwnerSlugLocal(ownerUid: string): string {
  if (ownerUid === 'local') return 'local';
  const digest = crypto.createHash('sha256').update(ownerUid).digest('hex').slice(0, 12);
  const prefix = ownerUid.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 18) || 'user';
  return `u-${prefix}-${digest}`;
}

/**
 * Simulates the private GitHub artifact repository in memory while preserving
 * strict per-owner / per-projectId paths and SHA-256 verification.
 */
class MockPrivateGitHubArtifactStore implements ProjectArtifactStore {
  readonly id = 'github_private' as const;
  readonly name = 'Mock GitHub Privado';
  private manifests = new Map<string, ProjectArtifactManifest>();
  private blobs = new Map<string, Buffer>();

  private versionKey(ownerUid: string, projectId: string, versionId: string) {
    return `${ownerUid}::${projectId}::${versionId}`;
  }

  getStatus(): ArtifactAdapterStatus {
    return {
      id: 'github_private',
      name: this.name,
      kind: 'github_private',
      configured: true,
      available: true,
      verified: true,
      requiresBilling: false,
      detail: 'Mock privado configurado para pruebas de aislamiento y SHA-256.',
    };
  }

  async putManifestAndFiles(
    ownerUid: string,
    manifest: ProjectArtifactManifest,
    sourceDir: string,
    options?: { readFileBuffer?: (fileMeta: ProjectArtifactManifest['files'][number]) => Buffer | null | Promise<Buffer | null> }
  ): Promise<ArtifactStoreWriteResult> {
    let storedBlobs = 0;
    for (const f of manifest.files) {
      let buf: Buffer | null = null;
      if (options?.readFileBuffer) {
        buf = await options.readFileBuffer(f);
      }
      if (!buf) {
        const diskPath = path.join(sourceDir, ...f.path.split('/'));
        if (fs.existsSync(diskPath)) {
          buf = fs.readFileSync(diskPath);
        }
      }
      if (!buf) {
        throw new Error(`No se pudo leer blob ${f.path} durante respaldo remoto.`);
      }
      const actualSha = sha256Buf(buf);
      if (actualSha !== f.sha256) {
        throw new Error(`SHA-256 inconsistente para ${f.path}: esperado ${f.sha256}, obtenido ${actualSha}`);
      }
      this.blobs.set(`${ownerUid}::${manifest.projectId}::${actualSha}`, Buffer.from(buf));
      storedBlobs += 1;
    }
    this.manifests.set(
      this.versionKey(ownerUid, manifest.projectId, manifest.versionId),
      structuredClone(manifest)
    );
    return {
      ok: true,
      adapterId: 'github_private',
      verified: true,
      versionId: manifest.versionId,
      treeHash: manifest.treeHash,
      storedBlobs,
      reusedBlobs: 0,
      totalBytes: manifest.totalBytes,
      excludedCount: manifest.excludedFiles.length,
      remotePath: `owners/${safeOwnerSlugLocal(ownerUid)}/projects/${manifest.projectId}/versions/${manifest.versionId}`,
      warnings: [],
    };
  }

  async getVersionManifest(
    ownerUid: string,
    projectId: string,
    versionId: string
  ): Promise<ProjectArtifactManifest | null> {
    return this.manifests.get(this.versionKey(ownerUid, projectId, versionId)) || null;
  }

  async listProjectVersions(
    ownerUid: string,
    projectId: string
  ): Promise<ProjectArtifactManifest[]> {
    const out: ProjectArtifactManifest[] = [];
    const prefix = `${ownerUid}::${projectId}::`;
    for (const [k, m] of this.manifests.entries()) {
      if (k.startsWith(prefix)) out.push(structuredClone(m));
    }
    return out.sort((a, b) => b.versionNumber - a.versionNumber);
  }

  async listBackedUpProjects(ownerUid: string): Promise<string[]> {
    const set = new Set<string>();
    const prefix = `${ownerUid}::`;
    for (const [k, m] of this.manifests.entries()) {
      if (k.startsWith(prefix)) set.add(m.projectId);
    }
    return Array.from(set);
  }

  async verifyVersion(
    ownerUid: string,
    projectId: string,
    versionId: string
  ): Promise<ArtifactVerifyResult> {
    const manifest = await this.getVersionManifest(ownerUid, projectId, versionId);
    if (!manifest) {
      return {
        ok: false,
        status: 'missing',
        expectedTreeHash: '',
        actualTreeHash: '',
        checkedFiles: 0,
        missingFiles: [],
        corruptedFiles: [],
        extraFiles: [],
        detail: 'Manifiesto remoto no encontrado.',
      };
    }
    const missingFiles: string[] = [];
    const corruptedFiles: Array<{ path: string; expectedSha256: string; actualSha256: string }> = [];
    for (const f of manifest.files) {
      const buf = this.blobs.get(`${ownerUid}::${projectId}::${f.sha256}`);
      if (!buf) {
        missingFiles.push(f.path);
      } else {
        const actual = sha256Buf(buf);
        if (actual !== f.sha256) {
          corruptedFiles.push({ path: f.path, expectedSha256: f.sha256, actualSha256: actual });
        }
      }
    }
    const ok = missingFiles.length === 0 && corruptedFiles.length === 0;
    return {
      ok,
      status: ok ? 'verified' : missingFiles.length > 0 ? 'partial' : 'corrupted',
      expectedTreeHash: manifest.treeHash,
      actualTreeHash: ok ? manifest.treeHash : '',
      checkedFiles: manifest.files.length,
      missingFiles,
      corruptedFiles,
      extraFiles: [],
      detail: ok ? 'SHA-256 verificado en respaldo remoto.' : 'Faltan blobs remotos.',
    };
  }

  async restoreVersionToDir(
    ownerUid: string,
    projectId: string,
    versionId: string,
    targetDir: string
  ): Promise<ArtifactRestoreResult> {
    const manifest = await this.getVersionManifest(ownerUid, projectId, versionId);
    if (!manifest) {
      return {
        ok: false,
        status: 'SOURCE_MISSING',
        versionId,
        treeHash: '',
        restoredFiles: 0,
        skippedIdentical: 0,
        missingFiles: [],
        corruptedFiles: [],
        conflicts: [],
        detail: 'No existe versión remota para restaurar.',
      };
    }
    fs.mkdirSync(targetDir, { recursive: true });
    let restoredFiles = 0;
    const missingFiles: string[] = [];
    for (const f of manifest.files) {
      const buf = this.blobs.get(`${ownerUid}::${projectId}::${f.sha256}`);
      if (!buf) {
        missingFiles.push(f.path);
        continue;
      }
      const dst = path.join(targetDir, ...f.path.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, buf);
      restoredFiles += 1;
    }
    return {
      ok: missingFiles.length === 0,
      status: missingFiles.length === 0 ? 'RECOVERED_VERIFIED' : 'INTEGRITY_FAILED',
      versionId,
      treeHash: manifest.treeHash,
      restoredFiles,
      skippedIdentical: 0,
      missingFiles,
      corruptedFiles: [],
      conflicts: [],
      detail: `Restaurados ${restoredFiles} archivo(s) verificados por SHA-256.`,
    };
  }

  async readVersionFileBuffer(
    ownerUid: string,
    projectId: string,
    versionId: string,
    relPath: string
  ): Promise<Buffer | null> {
    const manifest = await this.getVersionManifest(ownerUid, projectId, versionId);
    const f = manifest?.files.find((x) => x.path === relPath);
    if (!f) return null;
    return this.blobs.get(`${ownerUid}::${projectId}::${f.sha256}`) || null;
  }

  async deleteProjectArtifacts(ownerUid: string, projectId: string): Promise<{ deletedVersions: number }> {
    let deletedVersions = 0;
    const prefix = `${ownerUid}::${projectId}::`;
    for (const k of Array.from(this.manifests.keys())) {
      if (k.startsWith(prefix)) {
        this.manifests.delete(k);
        deletedVersions += 1;
      }
    }
    return { deletedVersions };
  }
}

describe('MINATO 5.2.1 — Aislamiento Obligatorio de Proyectos y Reinicio de Chat Global', () => {
  const runTag = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const usedOwnerUids: string[] = [];
  const tempDataDirs: string[] = [];
  const servers: Array<ReturnType<express.Express['listen']>> = [];

  afterAll(async () => {
    vi.restoreAllMocks();
    for (const srv of servers) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const d of tempDataDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    for (const uid of usedOwnerUids) {
      const slug = safeOwnerSlugLocal(uid);
      for (const root of [SANDBOX_ROOT, VERSIONS_ROOT, EXPORTS_ROOT, BACKUPS_ROOT]) {
        const target = path.join(root, slug);
        if (fs.existsSync(target)) {
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    }
  });

  async function createFullHarness(suiteSuffix: string) {
    const ownerUid = `gc-iso-${runTag}-${suiteSuffix}`;
    usedOwnerUids.push(ownerUid);
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-gc-iso-'));
    tempDataDirs.push(dataDir);
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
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
      ownerUid
    );

    const remoteStore = new MockPrivateGitHubArtifactStore();
    const workspace = new WorkspaceManager({
      remoteArtifactStore: remoteStore,
      persistOutbox: false,
    });
    const studioStore = new StudioStore(dataDir);
    const uploadStore = new UploadAnalyzerStore();
    const core = new MinatoEngineeringCore(dataDir);
    const continuity = new TaskContinuityManager(dataDir);
    const capturedPrompts: Array<{ instruction: string; fullText: string }> = [];

    vi.spyOn(providers, 'askStream').mockImplementation(
      async function* (messages: ChatMessageInput[], provider: string) {
        const text = messages
          .map((m) => `${m.role}: ${typeof m.content === 'string' ? m.content : ''}`)
          .join('\n');
        capturedPrompts.push({
          instruction: text.slice(0, 300),
          fullText: text,
        });

        let reply = 'Implementación completada de forma aislada.';
        if (/FINOVA_DASHBOARD_UPDATE_KPI/i.test(text)) {
          reply = [
            'Actualización incremental aplicada sin duplicaciones:',
            '```minato-actions',
            JSON.stringify({
              files: [
                {
                  path: 'src/kpiSummary.ts',
                  action: 'create',
                  content:
                    "export interface FinovaKpi { id: string; totalUsd: number; }\nexport const FINOVA_KPI_VERSION = 2;\n",
                },
              ],
            }),
            '```',
          ].join('\n');
        } else if (/NOVA TASK/i.test(text)) {
          reply = [
            'Módulo NOVA TASK generado:',
            '```minato-actions',
            JSON.stringify({
              folders: ['src'],
              files: [
                {
                  path: 'src/novaTasks.ts',
                  action: 'create',
                  content:
                    "export interface NovaTask { id: string; title: string; done: boolean; }\nexport const NOVA_MARKER = 'NOVA_ONLY_SECRET_111';\n",
                },
              ],
            }),
            '```',
          ].join('\n');
        } else if (/FINOVA DASHBOARD/i.test(text)) {
          reply = [
            'Módulo FINOVA DASHBOARD generado:',
            '```minato-actions',
            JSON.stringify({
              folders: ['src'],
              files: [
                {
                  path: 'src/finovaMetrics.ts',
                  action: 'create',
                  content:
                    "export interface FinovaMetric { label: string; amount: number; }\nexport const FINOVA_MARKER = 'FINOVA_ONLY_SECRET_222';\n",
                },
              ],
            }),
            '```',
          ].join('\n');
        }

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
      { engineering: core, continuity }
    );

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.headers['x-minato-uid'] = ownerUid;
      next();
    });
    app.use('/api', createGlobalChatRouter(studioStore, providers, orchestrator));

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
      const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
      srv.once('error', reject);
    });
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    async function runOrchestratorDirect(
      opts: Parameters<GlobalOrchestrator['runStream']>[0]
    ): Promise<GlobalChatEvent[]> {
      const events: GlobalChatEvent[] = [];
      for await (const ev of orchestrator.runStream({
        ...opts,
        ownerUid,
      })) {
        events.push(ev);
      }
      return events;
    }

    return {
      ownerUid,
      dataDir,
      baseUrl,
      workspace,
      studioStore,
      continuity,
      orchestrator,
      remoteStore,
      capturedPrompts,
      runOrchestratorDirect,
    };
  }

  it('protege LlamadoNexus, audita sesiones mezcladas y falla cerrado cuando no hay proyecto seleccionado', async () => {
    const h = await createFullHarness('t1');
    const ownerUid = h.ownerUid;

    // 1. Pre-create LlamadoNexus and verify its backup & files
    const llamadoNexus = h.workspace.createStructuredProject(
      {
        name: 'LlamadoNexus',
        projectType: 'fullstack',
        initialFiles: [
          {
            path: 'src/nexusCore.ts',
            content: "export const LLAMADO_NEXUS_SECRET = 'NEXUS_PROD_GUARD_999';\n",
          },
        ],
      },
      ownerUid
    );
    h.workspace.authorizeProject(llamadoNexus.path, ownerUid);
    const nexusSnapshotBefore = h.workspace.createProjectVersionSnapshot(
      llamadoNexus.projectId,
      { label: 'LlamadoNexus v1 protegida' },
      ownerUid
    );
    await h.workspace.flushArtifactOutbox({ ownerUid, projectId: llamadoNexus.projectId });

    // 2. Simulate an old corrupted mixed session to confirm audit detects it without mutating LlamadoNexus
    h.studioStore.upsertGlobalSession({
      id: 'gsess-legacy-mixed',
      ownerUid,
      title: 'Sesión previa mezclada',
      projectPath: llamadoNexus.path,
      runs: [
        {
          id: 'run-old-1',
          sessionId: 'gsess-legacy-mixed',
          instruction: 'Trabajar en LlamadoNexus',
          mode: 'parallel',
          coordinationMode: 'auto',
          allowWorkspaceWrite: true,
          maxRounds: 1,
          orchestratorProvider: 'MockSim',
          orchestratorModel: 'mock-free-v1',
          status: 'completed',
          createdAt: new Date().toISOString(),
          rounds: [],
          finalSynthesis: 'ok',
          liveNotes: [],
          projectId: llamadoNexus.projectId,
          projectPath: llamadoNexus.path,
        },
        {
          id: 'run-old-2',
          sessionId: 'gsess-legacy-mixed',
          instruction: 'Crear otro proyecto',
          mode: 'parallel',
          coordinationMode: 'auto',
          allowWorkspaceWrite: true,
          maxRounds: 1,
          orchestratorProvider: 'MockSim',
          orchestratorModel: 'mock-free-v1',
          status: 'completed',
          createdAt: new Date().toISOString(),
          rounds: [],
          finalSynthesis: 'ok',
          liveNotes: [],
          projectId: 'proj-other-stale',
          projectPath: '/tmp/other-stale-project',
        },
      ],
    });

    const auditRes = await fetch(`${h.baseUrl}/api/global-chat/audit-isolation`);
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      clean: boolean;
      issues: Array<{ sessionId: string; severity: string }>;
    };
    expect(auditBody.clean).toBe(false);
    expect(auditBody.issues.some((i) => i.sessionId === 'gsess-legacy-mixed')).toBe(true);

    // 3. Even with LlamadoNexus active in WorkspaceManager, unselected Chat Global MUST NOT use LlamadoNexus
    await expect(
      h.runOrchestratorDirect({
        sessionId: 'gsess-clean-unselected',
        instruction: 'Crea una aplicación de control de inventario',
        agentIds: ['agent-developer'],
        mode: 'parallel',
        coordinationMode: 'manual',
        selectionScope: 'selected',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'MockSim',
        allowPaid: true,
        operationIntent: 'unselected',
      })
    ).rejects.toThrow(/No hay ningún proyecto seleccionado en Chat Global/i);

    // Confirm LlamadoNexus files, versions, and remote backup are 100% untouched
    expect(h.workspace.readFile('src/nexusCore.ts', llamadoNexus.path, ownerUid)).toContain(
      'NEXUS_PROD_GUARD_999'
    );
    const nexusVersionsAfter = h.workspace.listProjectVersions(llamadoNexus.projectId, ownerUid);
    expect(nexusVersionsAfter[0]?.treeHash).toBe(nexusSnapshotBefore.treeHash);
  }, 20_000);

  it('ejecuta el flujo completo de 3 proyectos (NOVA TASK, FINOVA DASHBOARD, NEXUS PROJECT MANAGER), Reiniciar Chat Global, Actualizar proyecto, concurrencia y restauración SHA-256', async () => {
    const h = await createFullHarness('t2');
    const ownerUid = h.ownerUid;

    // Base protected project LlamadoNexus
    const llamadoNexus = h.workspace.createStructuredProject(
      {
        name: 'LlamadoNexus',
        projectType: 'fullstack',
        initialFiles: [
          {
            path: 'src/nexus.ts',
            content: "export const LLAMADO_NEXUS_PROTECTED = 'GUARD_OK';\n",
          },
        ],
      },
      ownerUid
    );
    h.workspace.authorizeProject(llamadoNexus.path, ownerUid);
    const nexusFilesBefore = fs.readdirSync(llamadoNexus.path).sort();

    // --- PASO 1 & 2: Crear Proyecto 1 (NOVA TASK) via «Nuevo proyecto» ---
    const createNovaRes = await fetch(`${h.baseUrl}/api/global-chat/new-project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'NOVA TASK',
        description: 'Gestor ágil de tareas',
        projectType: 'web',
        techStack: ['React', 'TypeScript'],
      }),
    });
    expect(createNovaRes.status).toBe(201);
    const novaCreated = (await createNovaRes.json()) as {
      project: { projectId: string; name: string; path: string };
      session: { id: string; projectId: string; projectBindingMode: string };
    };
    expect(novaCreated.project.name).toBe('NOVA TASK');
    expect(novaCreated.project.projectId).toMatch(/^proj-/);
    expect(novaCreated.session.projectId).toBe(novaCreated.project.projectId);
    expect(novaCreated.session.projectBindingMode).toBe('new_project');
    expect(novaCreated.project.path).not.toBe(llamadoNexus.path);

    // Run code generation exclusively inside NOVA TASK
    const novaEvents = await h.runOrchestratorDirect({
      sessionId: novaCreated.session.id,
      instruction: 'Implementa NOVA TASK con src/novaTasks.ts',
      agentIds: ['agent-developer'],
      mode: 'parallel',
      coordinationMode: 'manual',
      selectionScope: 'selected',
      allowWorkspaceWrite: true,
      maxRounds: 1,
      orchestratorProvider: 'MockSim',
      orchestratorModel: 'mock-free-v1',
      freeModeOnly: false,
      allowPaid: true,
      manualOverrides: [
        {
          agentId: 'agent-developer',
          providerName: 'MockSim',
          modelId: 'mock-free-v1',
          canWriteFiles: true,
        },
      ],
      projectId: novaCreated.project.projectId,
      projectPath: novaCreated.project.path,
      operationIntent: 'new_project',
    });
    const novaDone = novaEvents.find((e) => e.event === 'run_done') as
      | { run?: { status?: string; touchedFiles?: string[]; rounds?: Array<{ executions: Array<{ status: string; error?: string; toolLogs?: Array<{ tool: string; status: string; summary: string }> }> }> } }
      | undefined;
    expect(novaDone?.run?.status).toBe('completed');
    expect(
      fs.existsSync(path.join(novaCreated.project.path, 'src/novaTasks.ts'))
    ).toBe(true);
    await h.workspace.flushArtifactOutbox({ ownerUid, projectId: novaCreated.project.projectId });

    // --- PASO 3: Crear Proyecto 2 (FINOVA DASHBOARD) via «Nuevo proyecto» ---
    const createFinovaRes = await fetch(`${h.baseUrl}/api/global-chat/new-project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'FINOVA DASHBOARD',
        description: 'Dashboard financiero analítico',
        projectType: 'web',
        techStack: ['React', 'TypeScript', 'Vite'],
      }),
    });
    expect(createFinovaRes.status).toBe(201);
    const finovaCreated = (await createFinovaRes.json()) as {
      project: { projectId: string; name: string; path: string };
      session: { id: string; projectId: string };
    };
    expect(finovaCreated.project.projectId).not.toBe(novaCreated.project.projectId);
    expect(finovaCreated.project.path).not.toBe(novaCreated.project.path);
    expect(finovaCreated.session.id).not.toBe(novaCreated.session.id);

    const promptCountBeforeFinova = h.capturedPrompts.length;
    await h.runOrchestratorDirect({
      sessionId: finovaCreated.session.id,
      instruction: 'Implementa FINOVA DASHBOARD con src/finovaMetrics.ts',
      agentIds: ['agent-developer'],
      mode: 'parallel',
      coordinationMode: 'manual',
      selectionScope: 'selected',
      allowWorkspaceWrite: true,
      maxRounds: 1,
      orchestratorProvider: 'MockSim',
      orchestratorModel: 'mock-free-v1',
      freeModeOnly: false,
      allowPaid: true,
      manualOverrides: [
        {
          agentId: 'agent-developer',
          providerName: 'MockSim',
          modelId: 'mock-free-v1',
          canWriteFiles: true,
        },
      ],
      projectId: finovaCreated.project.projectId,
      projectPath: finovaCreated.project.path,
      operationIntent: 'new_project',
    });

    // Verify zero contamination from NOVA TASK or LlamadoNexus in FINOVA prompts or files
    const finovaPromptText = h.capturedPrompts
      .slice(promptCountBeforeFinova)
      .map((p) => p.fullText)
      .join('\n');
    expect(finovaPromptText).not.toContain('NOVA_ONLY_SECRET_111');
    expect(finovaPromptText).not.toContain('novaTasks.ts');
    expect(finovaPromptText).not.toContain('LLAMADO_NEXUS_PROTECTED');
    expect(
      fs.existsSync(path.join(finovaCreated.project.path, 'src/finovaMetrics.ts'))
    ).toBe(true);
    expect(
      fs.existsSync(path.join(finovaCreated.project.path, 'src/novaTasks.ts'))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(novaCreated.project.path, 'src/finovaMetrics.ts'))
    ).toBe(false);
    await h.workspace.flushArtifactOutbox({ ownerUid, projectId: finovaCreated.project.projectId });

    // --- PASO 4: Crear Proyecto 3 (NEXUS PROJECT MANAGER) ---
    const createNexusMgrRes = await fetch(`${h.baseUrl}/api/global-chat/new-project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'NEXUS PROJECT MANAGER',
        description: 'Plataforma de coordinación de portafolios',
        projectType: 'fullstack',
      }),
    });
    expect(createNexusMgrRes.status).toBe(201);
    const nexusMgrCreated = (await createNexusMgrRes.json()) as {
      project: { projectId: string; name: string; path: string };
      session: { id: string; projectId: string };
    };
    await h.workspace.flushArtifactOutbox({
      ownerUid,
      projectId: nexusMgrCreated.project.projectId,
    });

    const allRecords = h.workspace.listProjectRecords(ownerUid);
    expect(allRecords).toHaveLength(4);
    expect(new Set(allRecords.map((r) => r.projectId)).size).toBe(4);
    expect(new Set(allRecords.map((r) => r.path)).size).toBe(4);

    // --- PASO 5: Ejecutar «Reiniciar Chat Global» sobre sesión con tarea pendiente ---
    h.studioStore.upsertTask({
      id: 'task-pending-nexus-mgr',
      ownerUid,
      type: 'global_chat',
      title: 'Tarea pendiente de prueba',
      status: 'running',
      progress: 40,
      agentIds: ['agent-developer'],
      dependsOn: [],
      startedAt: new Date().toISOString(),
      meta: { sessionId: nexusMgrCreated.session.id },
    });

    const resetWarnRes = await fetch(`${h.baseUrl}/api/global-chat/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: nexusMgrCreated.session.id,
        confirmPending: false,
      }),
    });
    expect(resetWarnRes.status).toBe(200);
    const resetWarnData = (await resetWarnRes.json()) as {
      requiresConfirmation: boolean;
      pendingCount: number;
    };
    expect(resetWarnData.requiresConfirmation).toBe(true);
    expect(resetWarnData.pendingCount).toBeGreaterThanOrEqual(1);

    const resetConfirmRes = await fetch(`${h.baseUrl}/api/global-chat/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: nexusMgrCreated.session.id,
        confirmPending: true,
        cancelPendingRuns: true,
      }),
    });
    expect(resetConfirmRes.status).toBe(200);
    const resetConfirmData = (await resetConfirmRes.json()) as {
      requiresConfirmation: boolean;
      session: { projectId?: string; projectPath: string; projectBindingMode?: string; runs: unknown[] };
      clearedPendingTasks: number;
    };
    expect(resetConfirmData.requiresConfirmation).toBe(false);
    expect(resetConfirmData.session.projectId).toBeUndefined();
    expect(resetConfirmData.session.projectPath).toBe('');
    expect(resetConfirmData.session.projectBindingMode).toBe('unselected');
    expect(resetConfirmData.session.runs).toHaveLength(0);
    expect(resetConfirmData.clearedPendingTasks).toBe(1);

    // Projects and files MUST remain intact after reset
    expect(h.workspace.listProjectRecords(ownerUid)).toHaveLength(4);
    expect(fs.existsSync(path.join(novaCreated.project.path, 'src/novaTasks.ts'))).toBe(true);
    expect(fs.existsSync(path.join(finovaCreated.project.path, 'src/finovaMetrics.ts'))).toBe(true);

    // --- PASO 6: Nuevo prompt sin proyecto seleccionado falla cerrado (pide aclaración) ---
    await expect(
      h.runOrchestratorDirect({
        sessionId: nexusMgrCreated.session.id,
        instruction: 'Crea un portal web desde cero',
        agentIds: ['agent-developer'],
        mode: 'parallel',
        coordinationMode: 'manual',
        selectionScope: 'selected',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'MockSim',
        allowPaid: true,
        operationIntent: 'unselected',
      })
    ).rejects.toThrow(/No hay ningún proyecto seleccionado en Chat Global/i);

    // --- PASO 7: Seleccionar FINOVA DASHBOARD via «Actualizar proyecto» y actualizar sin duplicar ---
    const finovaVersionsBefore = h.workspace.listProjectVersions(
      finovaCreated.project.projectId,
      ownerUid
    );
    const selectFinovaRes = await fetch(`${h.baseUrl}/api/global-chat/select-project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: nexusMgrCreated.session.id,
        projectId: finovaCreated.project.projectId,
        projectPath: finovaCreated.project.path,
      }),
    });
    expect(selectFinovaRes.status).toBe(200);
    const selectedFinova = (await selectFinovaRes.json()) as {
      project: { projectId: string; name: string };
      files: Array<{ path: string }>;
      versions: Array<{ id: string }>;
      session: { id: string; projectId: string; projectBindingMode: string };
    };
    expect(selectedFinova.project.projectId).toBe(finovaCreated.project.projectId);
    expect(selectedFinova.files.some((f) => f.path === 'src/finovaMetrics.ts')).toBe(true);
    expect(selectedFinova.session.projectBindingMode).toBe('update_project');

    const promptCountBeforeUpdate = h.capturedPrompts.length;
    await h.runOrchestratorDirect({
      sessionId: selectedFinova.session.id,
      instruction: 'FINOVA_DASHBOARD_UPDATE_KPI: agrega src/kpiSummary.ts preservando los archivos actuales',
      agentIds: ['agent-developer'],
      mode: 'parallel',
      coordinationMode: 'manual',
      selectionScope: 'selected',
      allowWorkspaceWrite: true,
      maxRounds: 1,
      orchestratorProvider: 'MockSim',
      orchestratorModel: 'mock-free-v1',
      freeModeOnly: false,
      allowPaid: true,
      manualOverrides: [
        {
          agentId: 'agent-developer',
          providerName: 'MockSim',
          modelId: 'mock-free-v1',
          canWriteFiles: true,
        },
      ],
      projectId: finovaCreated.project.projectId,
      projectPath: finovaCreated.project.path,
      operationIntent: 'update_project',
    });

    const updatePromptText = h.capturedPrompts
      .slice(promptCountBeforeUpdate)
      .map((p) => p.fullText)
      .join('\n');
    expect(updatePromptText).toContain('MODO ACTUALIZACIÓN DE PROYECTO EXISTENTE');
    expect(updatePromptText).toContain('FINOVA_ONLY_SECRET_222');
    expect(
      fs.existsSync(path.join(finovaCreated.project.path, 'src/kpiSummary.ts'))
    ).toBe(true);
    expect(h.workspace.listProjectRecords(ownerUid)).toHaveLength(4);
    const finovaVersionsAfter = h.workspace.listProjectVersions(
      finovaCreated.project.projectId,
      ownerUid
    );
    expect(finovaVersionsAfter.length).toBeGreaterThan(finovaVersionsBefore.length);
    await h.workspace.flushArtifactOutbox({ ownerUid, projectId: finovaCreated.project.projectId });

    // --- PASO 8: Conflicto de projectId y concurrencia entre los 3 proyectos ---
    await expect(
      h.runOrchestratorDirect({
        sessionId: novaCreated.session.id,
        instruction: 'Intentar cruzar FINOVA en sesión de NOVA',
        agentIds: ['agent-developer'],
        mode: 'parallel',
        coordinationMode: 'manual',
        selectionScope: 'selected',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'MockSim',
        allowPaid: true,
        projectId: finovaCreated.project.projectId,
        projectPath: finovaCreated.project.path,
        operationIntent: 'update_project',
      })
    ).rejects.toThrow(/Conflicto de aislamiento/i);

    await Promise.all([
      Promise.resolve().then(() =>
        h.workspace.createFile(
          'src/concurrentA.ts',
          "export const CONC_A = 'NOVA_CONC';\n",
          true,
          novaCreated.project.path,
          undefined,
          ownerUid
        )
      ),
      Promise.resolve().then(() =>
        h.workspace.createFile(
          'src/concurrentB.ts',
          "export const CONC_B = 'FINOVA_CONC';\n",
          true,
          finovaCreated.project.path,
          undefined,
          ownerUid
        )
      ),
      Promise.resolve().then(() =>
        h.workspace.createFile(
          'src/concurrentC.ts',
          "export const CONC_C = 'NEXUS_MGR_CONC';\n",
          true,
          nexusMgrCreated.project.path,
          undefined,
          ownerUid
        )
      ),
    ]);
    expect(fs.existsSync(path.join(novaCreated.project.path, 'src/concurrentB.ts'))).toBe(false);
    expect(fs.existsSync(path.join(finovaCreated.project.path, 'src/concurrentA.ts'))).toBe(false);
    expect(fs.existsSync(path.join(nexusMgrCreated.project.path, 'src/concurrentA.ts'))).toBe(false);

    // --- PASO 9 & 10: Respaldo remoto independiente, SHA-256 y restauración independiente ---
    const remoteProjects = await h.workspace.listRemoteBackedUpProjects(ownerUid);
    expect(remoteProjects).toContain(novaCreated.project.projectId);
    expect(remoteProjects).toContain(finovaCreated.project.projectId);
    expect(remoteProjects).toContain(nexusMgrCreated.project.projectId);

    const novaRemoteVersions = await h.remoteStore.listProjectVersions(
      ownerUid,
      novaCreated.project.projectId
    );
    expect(novaRemoteVersions.length).toBeGreaterThanOrEqual(1);
    const novaLatestRemote = novaRemoteVersions[0];
    const verifyNovaRemote = await h.remoteStore.verifyVersion(
      ownerUid,
      novaCreated.project.projectId,
      novaLatestRemote.versionId
    );
    expect(verifyNovaRemote.ok).toBe(true);
    expect(verifyNovaRemote.status).toBe('verified');

    const expectedNovaContent = h.workspace.readFile(
      'src/novaTasks.ts',
      novaCreated.project.path,
      ownerUid
    );

    // Simulate local loss of NOVA TASK ONLY, then restore independently from remote store
    fs.rmSync(novaCreated.project.path, { recursive: true, force: true });
    expect(fs.existsSync(novaCreated.project.path)).toBe(false);

    const restoreRes = await h.remoteStore.restoreVersionToDir(
      ownerUid,
      novaCreated.project.projectId,
      novaLatestRemote.versionId,
      novaCreated.project.path
    );
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.status).toBe('RECOVERED_VERIFIED');
    expect(
      fs.readFileSync(path.join(novaCreated.project.path, 'src/novaTasks.ts'), 'utf-8')
    ).toBe(expectedNovaContent);

    // Confirm LlamadoNexus remained completely untouched throughout all operations
    expect(fs.readdirSync(llamadoNexus.path).sort()).toEqual(nexusFilesBefore);
    expect(
      h.workspace.readFile('src/nexus.ts', llamadoNexus.path, ownerUid)
    ).toContain('GUARD_OK');
  }, 30_000);

  it('extracts uppercase NOVA TASK project name cleanly from Spanish Chat Global prompt and builds clean fallback names', async () => {
    const { inferProjectBlueprint } = await import('../server/orchestrator/projectBlueprint.ts');
    const explicit = inferProjectBlueprint(
      'Crea una aplicación web completa llamada NOVA TASK para gestionar tareas con tablero Kanban, prioridades y filtros.'
    );
    expect(explicit.name).toBe('NOVA TASK');
    expect(explicit.name.toLowerCase()).not.toContain('a-aplicaci');

    const implicit = inferProjectBlueprint(
      'Quiero construir una plataforma integral de gestión de inventario y facturación en tiempo real'
    );
    expect(implicit.name.length).toBeGreaterThanOrEqual(4);
    expect(implicit.name).not.toMatch(/^(a|una)\s+/i);
  });

  it('excludes loopback Ollama on Cloud Run and auto-migrates retired NVIDIA NIM 410 models', async () => {
    const prevKService = process.env.K_SERVICE;
    process.env.K_SERVICE = 'minato-cloud-run-test';
    try {
      const registry = new ProviderRegistry();
      registry.upsert(
        'Ollama',
        {
          type: 'ollama',
          url: 'http://127.0.0.1:11434/api/chat',
          model: 'qwen3:8b',
          enabled: true,
          priority: 5,
        },
        'cloud-audit-u1'
      );
      expect(registry.availableProviders('cloud-audit-u1')).not.toContain('Ollama');

      registry.upsert(
        'NVIDIA NIM',
        {
          type: 'openai_compatible',
          url: 'https://integrate.api.nvidia.com/v1/chat/completions',
          model: 'nvidia/llama-3.1-nemotron-70b-instruct',
          key: 'nvapi-synthetic-test-key-0001',
          enabled: true,
          priority: 40,
        },
        'cloud-audit-u1'
      );
      const nvidiaCfg = registry.get('NVIDIA NIM', 'cloud-audit-u1');
      expect(nvidiaCfg?.model).toBe('nvidia/llama-3.3-nemotron-super-49b-v1.5');
    } finally {
      if (prevKService === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = prevKService;
    }
  });

  it('prevents case-only file collisions (Task.ts vs task.ts) and protects valid JSON from truncated overwrites', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-orch-collision-'));
    tempDataDirs.push(dir);
    usedOwnerUids.push('col-u1');
    const ws = new WorkspaceManager({ persistOutbox: false });
    const createdProj = ws.createStructuredProject(
      {
        name: 'nova-task-collision-test',
        projectType: 'react',
        initialFiles: [
          {
            path: 'package.json',
            content: JSON.stringify(
              { name: 'nova-task', version: '1.0.0', scripts: { build: 'vite build' } },
              null,
              2
            ),
          },
        ],
      },
      'col-u1'
    );
    const proj = createdProj.path;
    ws.authorizeProject(proj, 'col-u1');

    const providers = new ProviderRegistry();
    const studioStore = new StudioStore(dir);
    const tracker = new UsageTracker(dir);
    const uploads = new UploadAnalyzerStore();
    const orchestrator = new GlobalOrchestrator(providers, studioStore, ws, uploads, tracker);

    const agent = {
      id: 'dev-1',
      name: 'Programador Fullstack',
      role: 'developer' as const,
      specialty: 'TypeScript',
      providerName: 'Gemini',
      modelId: 'gemini-3.5-flash-lite',
      enabled: true,
      canWriteFiles: true,
      canDeleteFiles: true,
      canRunValidation: true,
    };

    const output = [
      '```minato-actions',
      JSON.stringify({
        files: [
          {
            path: 'src/types/Task.ts',
            action: 'create',
            content: 'export interface Task { id: string; title: string; status: "todo" | "done"; }\n',
          },
          {
            path: 'src/types/task.ts',
            action: 'create',
            content: 'export interface Task { id: string; }\n',
          },
          {
            path: 'package.json',
            action: 'modify',
            content: '{\n  "name": "nova-task",\n  "dependencies": {\n    "react": "^19.0.0"',
          },
        ],
      }),
      '```',
    ].join('\n');

    const applyFn = (
      orchestrator as unknown as {
        applyWorkspaceActionsForAgent: (
          agent: typeof agent,
          output: string,
          projectPath: string,
          allowWrite: boolean,
          override?: undefined,
          ownerUid?: string
        ) => { touched: string[]; logs: Array<{ tool: string; target: string }>; incompleteFiles: Array<{ path: string }> };
      }
    ).applyWorkspaceActionsForAgent.bind(orchestrator);

    const res = applyFn(agent, output, proj, true, undefined, 'col-u1');
    const typeDirEntries = fs.readdirSync(path.join(proj, 'src', 'types'));
    expect(typeDirEntries).toHaveLength(1);
    expect(res.logs.some((l) => l.tool === 'case_collision_guard')).toBe(true);
    expect(res.logs.some((l) => l.tool === 'json_integrity_guard')).toBe(true);
    const pkgOnDisk = JSON.parse(fs.readFileSync(path.join(proj, 'package.json'), 'utf-8'));
    expect(pkgOnDisk.name).toBe('nova-task');
    expect(pkgOnDisk.scripts.build).toBe('vite build');
  });
});
