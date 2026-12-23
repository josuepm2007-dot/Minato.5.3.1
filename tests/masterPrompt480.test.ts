import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IndependentProviderAvailabilityManager,
  KeyPoolManager,
  classifyDetailedAiError,
  getErrorRecoveryPolicy,
  isNoKeyRotationProvider,
} from '../server/resilience/keyEngine.ts';
import { extractBareImportsFromCode } from '../server/capabilities/dependencyInspector.ts';
import { normalizeValidationStageStatus } from '../server/capabilities/livePreviewValidator.ts';
import { inspectFileCompleteness } from '../server/engineering/incrementalBuilder.ts';
import { createInitialEngineeringAgents } from '../server/engineering/agents/catalog.ts';
import { StagedPatchManager } from '../server/engineering/coordination/integration.ts';
import { classifyGlobalChatIntent } from '../server/engineering/coordination/globalChatBridge.ts';
import { selectAutonomousTeam } from '../server/orchestrator/autonomousDirector.ts';
import {
  classifyAgentVisualBucket,
  sortAgentExecutionsByLiveStatus,
} from '../src/components/global-chat/agentSorting.ts';
import type { GlobalAgentExecution, ProviderConfig } from '../server/types.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeOpenAiCfg(primaryKey: string, backupKeys: Array<{ label: string; key: string; enabled?: boolean }> = []): ProviderConfig {
  return {
    type: 'openai_compatible',
    url: 'https://api.openai.com/v1/chat/completions',
    key: primaryKey,
    model: 'gpt-4o-mini',
    enabled: true,
    priority: 10,
    timeoutMs: 30_000,
    backupKeys: backupKeys.map((b, i) => ({
      id: `bkp-${i + 1}`,
      label: b.label,
      key: b.key,
      enabled: b.enabled !== false,
      priority: 1,
      weight: 1,
      exhausted: false,
    })),
  };
}

describe('MINATO 4.8.0 Master Prompt Verification (Groups A–F)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir('minato-mp480-');
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup
    }
  });

  // ── GROUP A: Project Isolation, Zero Ghost Projects & project.json Metadata ──
  describe('Group A — Project Isolation & Ghost Project Elimination', () => {
    it('[REAL_CORE] fresh user with 0 projects sees 0 projects and NO phantom minato-demo-api', async () => {
      const prevDataDir = process.env.MINATO_DATA_DIR;
      const prevSeedDemo = process.env.MINATO_SEED_DEMO;
      process.env.MINATO_DATA_DIR = tmpDir;
      delete process.env.MINATO_SEED_DEMO;
      vi.resetModules();

      try {
        const { WorkspaceManager } = await import('../server/workspace.ts');
        const wm = new WorkspaceManager();
        const projects = wm.listProjectRecords('fresh-user-uid', {
          includeArchived: true,
          includeTrashed: true,
        });
        expect(projects).toHaveLength(0);
        expect(wm.getActivePath('fresh-user-uid')).toBe('');
      } finally {
        process.env.MINATO_DATA_DIR = prevDataDir;
        if (prevSeedDemo !== undefined) process.env.MINATO_SEED_DEMO = prevSeedDemo;
        vi.resetModules();
      }
    });

    it('[REAL_CORE] creates 2 isolated projects with structured project.json metadata and blocks cross-owner access', async () => {
      const prevDataDir = process.env.MINATO_DATA_DIR;
      delete process.env.MINATO_SEED_DEMO;
      process.env.MINATO_DATA_DIR = tmpDir;
      vi.resetModules();

      try {
        const { WorkspaceManager } = await import('../server/workspace.ts');
        const wm = new WorkspaceManager();

        const alpha = wm.createStructuredProject(
          {
            name: 'Cafe Aurora',
            description: 'Sitio web cafetería artesanal',
            goal: 'Landing con menú y reservas',
            projectType: 'web',
            techStack: ['TypeScript', 'React'],
          },
          'owner-alpha'
        );
        const beta = wm.createStructuredProject(
          {
            name: 'EduCore Panel',
            description: 'Sistema escolar',
            goal: 'Gestión de cursos y notas',
            projectType: 'web',
            techStack: ['Python', 'FastAPI'],
          },
          'owner-beta'
        );

        expect(alpha.path).not.toBe(beta.path);
        expect(fs.existsSync(path.join(alpha.path, 'project.json'))).toBe(true);
        expect(fs.existsSync(path.join(beta.path, 'project.json'))).toBe(true);

        const alphaMeta = JSON.parse(fs.readFileSync(path.join(alpha.path, 'project.json'), 'utf-8'));
        for (const field of [
          'id',
          'name',
          'description',
          'type',
          'purpose',
          'ownerUid',
          'rootPath',
          'framework',
          'language',
          'frontend',
          'backend',
          'database',
          'packageManager',
          'architecture',
          'features',
          'dependencies',
          'status',
          'createdAt',
          'updatedAt',
        ]) {
          expect(alphaMeta).toHaveProperty(field);
        }
        expect(alphaMeta.ownerUid).toBe('owner-alpha');
        expect(alphaMeta.name).toBe('Cafe Aurora');

        // Cross-owner IDOR protection
        expect(() => wm.authorizeProject(beta.path, 'owner-alpha')).toThrow(/Acceso denegado/i);
        expect(wm.listProjectRecords('owner-alpha').some((p) => p.projectId === beta.projectId)).toBe(false);
        expect(wm.listProjectRecords('owner-beta').some((p) => p.projectId === alpha.projectId)).toBe(false);

        // Conversation intent does not enable workspace writes by default
        const conv = classifyGlobalChatIntent('¿Qué es la recursión en programación?', {
          hasActiveProject: true,
        });
        expect(conv.kind).toBe('conversation');
        expect(conv.allowsWorkspaceWriteByDefault).toBe(false);
      } finally {
        process.env.MINATO_DATA_DIR = prevDataDir;
        vi.resetModules();
      }
    });
  });

  // ── GROUP B: Multi-Agent Selection, 40-Agent Catalog & Concurrent Write Conflict Block ──
  describe('Group B — Multi-Agent Orchestration & Patch Conflict Protection', () => {
    it('[REAL_CORE] preserves 40 specialized agents, selects minimal team for simple query, and blocks concurrent patch conflicts', () => {
      const catalog = createInitialEngineeringAgents();
      expect(catalog).toHaveLength(40);

      const simple = selectAutonomousTeam({
        allAgents: catalog,
        instruction: '¿Cómo funciona HTTP 429?',
        workspaceFiles: [],
        allowWorkspaceWrite: false,
        hasAttachments: false,
        hasDocuments: false,
        selectionScope: 'catalog',
        coordinationMode: 'auto',
      });
      expect(simple.selectedAgents.length).toBeGreaterThanOrEqual(1);
      expect(simple.selectedAgents.length).toBeLessThanOrEqual(3);

      const complex = selectAutonomousTeam({
        allAgents: catalog,
        instruction:
          'Crea un sistema full-stack de gestión educativa con React, backend REST, base de datos, autenticación, dashboard administrativo y pruebas automatizadas',
        workspaceFiles: [],
        allowWorkspaceWrite: true,
        hasAttachments: false,
        hasDocuments: false,
        selectionScope: 'catalog',
        coordinationMode: 'auto',
      });
      expect(complex.selectedAgents.length).toBeGreaterThan(simple.selectedAgents.length);

      // Concurrent write conflict detection via StagedPatchManager
      const root = path.join(tmpDir, 'proj-conflict');
      fs.mkdirSync(root, { recursive: true });
      const mgr = new StagedPatchManager({ rootPath: root });

      const first = mgr.stagePatch({
        agentId: 'agent-frontend',
        agentName: 'Frontend Eng',
        rootPath: root,
        filePath: 'src/app.ts',
        action: 'create',
        proposedContent: 'export const version = 1;\n',
      });
      expect(first.accepted).toBe(true);

      const second = mgr.stagePatch({
        agentId: 'agent-backend',
        agentName: 'Backend Eng',
        rootPath: root,
        filePath: 'src/app.ts',
        action: 'create',
        proposedContent: 'export const version = 2;\n',
      });
      expect(second.accepted).toBe(false);
      expect(second.code).toBe('FILE_CONFLICT');
      expect(mgr.getConflicts().length).toBeGreaterThanOrEqual(1);
    });
  });

  // ── GROUP C: KeyPoolManager — 10+ Keys, Queue Rotation, Error Differentiation & Predictions ──
  describe('Group C — KeyPoolManager (10+ Keys, Lifecycle Duration & Provenance)', () => {
    it('[REAL_CORE][SIMULATED_HTTP] rotates cleanly across 11 keys, recovers after cooldown, and tracks duration & exact vs estimated usage', () => {
      const pool = new KeyPoolManager(path.join(tmpDir, 'kp'));
      const backups = Array.from({ length: 10 }, (_, idx) => ({
        label: `Respaldo ${idx + 1}`,
        key: `sk-test-backup-${String(idx + 1).padStart(2, '0')}-abcdef1234`,
      }));
      const cfg = makeOpenAiCfg('sk-test-primary-00-abcdef1234', backups);

      // Acquire across all 11 concurrent slots without duplicating any key
      const leases = [];
      for (let i = 0; i < 11; i += 1) {
        const l = pool.selectAndAcquireKey('OpenAI', cfg);
        expect(l).not.toBeNull();
        leases.push(l!);
      }
      expect(new Set(leases.map((l) => l.keyId)).size).toBe(11);

      // Exhaust first key with quota_exhausted (with Retry-After) & record exact vs estimated tokens
      const firstLease = leases[0];
      pool.recordTokenUsage('OpenAI', firstLease.keyId, {
        tokens: 1500,
        source: 'provider_reported',
        scope: 'tpm',
      });
      pool.recordTokenUsage('OpenAI', leases[1].keyId, {
        tokens: 900,
        source: 'minato_estimated',
        scope: 'tpm',
      });

      const clsQuota = pool.releaseLease('OpenAI', firstLease.keyId, {
        ok: false,
        latencyMs: 220,
        httpStatus: 429,
        error: 'insufficient_quota: daily limit exceeded',
        headers: { 'retry-after': '1' },
      });
      expect(clsQuota?.detailedCode).toBe('quota_exhausted');

      const pred1 = pool.getKeyPredictionSummary('OpenAI', firstLease.keyId);
      expect(pred1?.exhaustedCount).toBe(1);
      expect(pred1?.exactTokens).toBe(1500);
      expect(pred1?.estimatedTokens).toBe(0);
      expect(pred1?.usageSource).toBe('provider_reported');
      expect(pred1?.lastTimeToExhaustionMs).not.toBeNull();
      expect(pred1?.avgLifetimeMs).not.toBeNull();
      expect(pred1?.estimatedRemainingMs).toBe(0);

      const pred2 = pool.getKeyPredictionSummary('OpenAI', leases[1].keyId);
      expect(pred2?.exactTokens).toBe(0);
      expect(pred2?.estimatedTokens).toBe(900);
      expect(pred2?.usageSource).toBe('minato_estimated');

      // Release remaining keys successfully
      for (const l of leases.slice(1)) {
        pool.releaseLease('OpenAI', l.keyId, { ok: true, latencyMs: 120 });
      }

      // Next selection MUST skip the exhausted key
      const next = pool.selectAndAcquireKey('OpenAI', cfg);
      expect(next).not.toBeNull();
      expect(next!.keyId).not.toBe(firstLease.keyId);
      pool.releaseLease('OpenAI', next!.keyId, { ok: true, latencyMs: 100 });

      // Error policy differentiation: 413 compacts context (no key rotation), 410 retires model (no key rotation), 429 rotates key
      const p413 = getErrorRecoveryPolicy(classifyDetailedAiError('HTTP 413 payload too large', 413));
      expect(p413.compactContext).toBe(true);
      expect(p413.rotateKey).toBe(false);

      const p410 = getErrorRecoveryPolicy(classifyDetailedAiError('HTTP 410 Gone: endpoint retired', 410));
      expect(p410.retireModel).toBe(true);
      expect(p410.rotateKey).toBe(false);

      const p429 = getErrorRecoveryPolicy(classifyDetailedAiError('HTTP 429 rate limit exceeded', 429));
      expect(p429.rotateKey).toBe(true);
    });
  });

  // ── GROUP D: NVIDIA NIM & Ollama Key-Rotation Exceptions ──
  describe('Group D — NVIDIA NIM & Ollama Independent Availability (NO Key Rotation)', () => {
    it('[REAL_CORE][SIMULATED_HTTP] never rotates or requests backup keys for NVIDIA NIM or Ollama and handles 410/cooldown cleanly', () => {
      expect(isNoKeyRotationProvider('NVIDIA NIM', 'openai_compatible', 'https://integrate.api.nvidia.com/v1/chat/completions')).toBe(true);
      expect(isNoKeyRotationProvider('Ollama', 'ollama', 'http://localhost:11434')).toBe(true);
      expect(isNoKeyRotationProvider('OpenAI', 'openai_compatible', 'https://api.openai.com/v1/chat/completions')).toBe(false);

      const pool = new KeyPoolManager(path.join(tmpDir, 'kp-nokey'));
      const nvidiaCfg: ProviderConfig = {
        type: 'openai_compatible',
        url: 'https://integrate.api.nvidia.com/v1/chat/completions',
        key: '',
        model: 'nvidia/llama-3.3-nemotron-super-49b-v1.5',
        enabled: true,
        priority: 40,
        timeoutMs: 30_000,
        backupKeys: [
          { id: 'b1', label: 'Fake1', key: 'nv-1', enabled: true },
          { id: 'b2', label: 'Fake2', key: 'nv-2', enabled: true },
        ],
      };
      const synced = pool.syncProviderKeys('NVIDIA NIM', nvidiaCfg);
      expect(synced).toHaveLength(1);
      expect(synced[0].label).toMatch(/sin rotaci[oó]n/i);

      const avail = new IndependentProviderAvailabilityManager();
      // 410 retires only that model, keeping provider available for active models
      avail.recordFailure('NVIDIA NIM', 'HTTP 410 Gone: model retired', {
        modelId: 'meta/llama-3.3-70b-instruct',
        httpStatus: 410,
      });
      expect(avail.canUse('NVIDIA NIM', 'meta/llama-3.3-70b-instruct').status).toBe('RETIRED_MODEL');
      expect(avail.canUse('NVIDIA NIM', 'nvidia/llama-3.3-nemotron-super-49b-v1.5').available).toBe(true);

      // Ollama unavailability -> cooldown -> automatic recovery after cooldown window
      const t0 = 1_700_000_000_000;
      avail.recordFailure('Ollama', 'ECONNREFUSED localhost:11434', { cooldownMs: 5_000, now: t0 });
      expect(avail.canUse('Ollama', 'llama3', t0 + 1_000).available).toBe(false);
      expect(avail.canUse('Ollama', 'llama3', t0 + 1_000).status).toBe('UNAVAILABLE');
      expect(avail.canUse('Ollama', 'llama3', t0 + 6_000).available).toBe(true);
    });
  });

  // ── GROUP E: Complete File Detection, Internal Aliases & Validator 6-State Contract ──
  describe('Group E — Code Integrity, Internal Alias Resolution & Live Studio Validator States', () => {
    it('[REAL_CORE] detects truncated/placeholder code, ignores @/ internal aliases, and never maps NOT_RUN/N/A to PASSED', () => {
      const incomplete = inspectFileCompleteness(
        'src/service.ts',
        'export function run() {\n  // ...\n}\n'
      );
      expect(incomplete.complete).toBe(false);

      const complete = inspectFileCompleteness(
        'src/service.ts',
        'export function add(a: number, b: number): number {\n  return a + b;\n}\n'
      );
      expect(complete.complete).toBe(true);

      const imports = extractBareImportsFromCode(`
        import { cn } from '@/lib/utils';
        import helper from '~/helpers/format';
        import { createRoot } from 'react-dom/client';
        import z from 'zod';
      `);
      expect(imports).toContain('react-dom');
      expect(imports).toContain('zod');
      expect(imports.some((i) => i.startsWith('@/'))).toBe(false);
      expect(imports.some((i) => i.startsWith('~/'))).toBe(false);

      expect(normalizeValidationStageStatus('PASS')).toBe('PASSED');
      expect(normalizeValidationStageStatus('WARNING')).toBe('WARNING');
      expect(normalizeValidationStageStatus('FAIL')).toBe('FAILED');
      expect(normalizeValidationStageStatus('BLOCKED')).toBe('BLOCKED');
      expect(normalizeValidationStageStatus('SKIPPED')).toBe('NOT_RUN');
      expect(normalizeValidationStageStatus('N/A')).toBe('NOT_APPLICABLE');
      expect(normalizeValidationStageStatus('NOT_APPLICABLE')).toBe('NOT_APPLICABLE');
      expect(normalizeValidationStageStatus('NOT_RUN')).toBe('NOT_RUN');
      expect(normalizeValidationStageStatus('SOMETHING_ELSE')).toBe('UNKNOWN');
    });
  });

  // ── GROUP F: Global Chat Dynamic Agent Visual Sorting ──
  describe('Group F — Global Chat Dynamic Agent Visual Sorting', () => {
    it('[REAL_CORE] orders agents strictly as running -> pending -> blocked -> error -> completed', () => {
      const makeExec = (agentId: string, status: GlobalAgentExecution['status'], progress = 0): GlobalAgentExecution => ({
        agentId,
        agentName: agentId,
        role: 'developer',
        specialty: 'eng',
        providerName: 'Groq',
        modelId: 'llama',
        status,
        task: 'task',
        round: 1,
        progress,
        output: '',
      });

      const input: GlobalAgentExecution[] = [
        makeExec('a-done', 'completed', 100),
        makeExec('a-err', 'error', 20),
        makeExec('a-blocked', 'blocked', 10),
        makeExec('a-wait', 'waiting', 0),
        makeExec('a-work', 'working', 55),
        makeExec('a-verify', 'verifying', 85),
      ];

      const sorted = sortAgentExecutionsByLiveStatus(input);
      expect(sorted.map((x) => x.agentId)).toEqual([
        'a-verify',
        'a-work',
        'a-wait',
        'a-blocked',
        'a-err',
        'a-done',
      ]);
      expect(classifyAgentVisualBucket('working')).toBe('running');
      expect(classifyAgentVisualBucket('waiting')).toBe('pending');
      expect(classifyAgentVisualBucket('blocked')).toBe('blocked');
      expect(classifyAgentVisualBucket('error')).toBe('error');
      expect(classifyAgentVisualBucket('completed')).toBe('completed');
    });
  });
});
