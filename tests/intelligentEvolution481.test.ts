import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createInitialEngineeringAgents } from '../server/engineering/agents/catalog.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import {
  checkAffectedModuleDependencies,
  checkProtectedRepairPath,
  detectPublicInterfaceChanges,
  diffDiagnosticErrors,
  evaluateMinimalScope,
  executeVerifiedRollback,
  IncrementalRepairLedger,
} from '../server/engineering/incrementalRepair.ts';
import {
  ContinuousLearningEngine,
  LearningAccessError,
  resolveEffectiveLearningScope,
} from '../server/engineering/learning/engine.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import {
  OPERATIONAL_MEMORY_CATEGORIES,
  UnifiedOperationalMemory,
} from '../server/operationalMemory.ts';
import {
  buildAgentCapabilityIndex,
  buildStructuredExecutionPlan,
  selectAutonomousTeam,
  validateDagAcyclic,
} from '../server/orchestrator/autonomousDirector.ts';
import { GlobalOrchestrator, selectDynamicImageProvider } from '../server/orchestrator.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createEngineeringRouter } from '../server/routes/engineering.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import { StudioStore } from '../server/studioStore.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe('MINATO 4.8.1 — Intelligent Orchestration (all 40 built-in agents)', () => {
  it('classifies all 40 built-in catalog agents as built-in and only user-created agents as custom', () => {
    const builtIns = createInitialEngineeringAgents();
    expect(builtIns.length).toBe(40);
    expect(new Set(builtIns.map((a) => a.id)).size).toBe(40);

    const customAgent = {
      ...builtIns[0],
      id: 'custom-quantum-optimizer',
      name: 'Quantum Optimizer',
      specialty: 'Optimización cuántica QAOA',
    };
    const index = buildAgentCapabilityIndex([...builtIns, customAgent]);
    for (const entry of index.slice(0, 40)) {
      expect(entry.isCatalogBuiltIn).toBe(true);
    }
    expect(index[40].isCatalogBuiltIn).toBe(false);
  });

  it('routes all audited scenarios accurately without 26-agent or 40-agent bloat', () => {
    const allAgents = createInitialEngineeringAgents();

    // 1. Simple JS question -> strictly 1 relevant agent (never observability-eng)
    const jsQ = selectAutonomousTeam({
      allAgents,
      instruction: '¿Qué es una promesa en JavaScript?',
    });
    expect(jsQ.analysis.requestKind).toBe('simple_question');
    expect(jsQ.selectedAgents).toHaveLength(1);
    expect(['agent-frontend-dev', 'agent-developer']).toContain(jsQ.selectedAgents[0].id);

    // 2. REST vs GraphQL -> strictly 1 relevant agent (never performance-optimizer)
    const apiQ = selectAutonomousTeam({
      allAgents,
      instruction: 'Explica la diferencia entre REST y GraphQL',
    });
    expect(apiQ.analysis.requestKind).toBe('simple_question');
    expect(apiQ.selectedAgents).toHaveLength(1);
    expect(['agent-api-dev', 'agent-backend-dev', 'agent-architect']).toContain(apiQ.selectedAgents[0].id);

    // 3. Specific SQL optimization -> 1–2 focused agents
    const sqlQ = selectAutonomousTeam({
      allAgents,
      instruction: '¿Cómo optimizo esta consulta SQL?',
    });
    expect(sqlQ.selectedAgents.length).toBeLessThanOrEqual(2);
    expect(sqlQ.selectedAgents.map((a) => a.id)).toContain('agent-database-eng');

    // 4. Auth bugfix -> backend, appsec, permission, testing (no bloat)
    const authFix = selectAutonomousTeam({
      allAgents,
      instruction: 'Corrige el sistema de autenticación',
    });
    expect(authFix.analysis.requestKind).toBe('bugfix_build');
    expect(authFix.selectedAgents.length).toBeLessThanOrEqual(6);
    const authIds = authFix.selectedAgents.map((a) => a.id);
    expect(authIds).toContain('agent-backend-dev');
    expect(authIds).toContain('agent-appsec-auditor');
    expect(authIds).toContain('agent-permission-auditor');
    expect(authIds).toContain('agent-testing-specialist');

    // 5. Complete 3D app -> app_3d, no mobile-dev or build-fixer upfront
    const app3d = selectAutonomousTeam({
      allAgents,
      instruction: 'Desarrolla una aplicación 3D completa',
    });
    expect(app3d.analysis.requestKind).toBe('app_3d');
    const ids3d = app3d.selectedAgents.map((a) => a.id);
    expect(ids3d).toContain('agent-frontend-dev');
    expect(ids3d).toContain('agent-architect');
    expect(ids3d).not.toContain('agent-mobile-dev');
    expect(ids3d).not.toContain('agent-build-fixer');

    // 6. Security audit -> capped 5–8 pure security/review specialists (never 26)
    const secAudit = selectAutonomousTeam({
      allAgents,
      instruction: 'Realiza una auditoría de seguridad',
    });
    expect(secAudit.analysis.requestKind).toBe('security_audit');
    expect(secAudit.selectedAgents.length).toBeGreaterThanOrEqual(5);
    expect(secAudit.selectedAgents.length).toBeLessThanOrEqual(8);
    expect(secAudit.selectedAgents.map((a) => a.id)).toContain('agent-appsec-auditor');
    expect(secAudit.selectedAgents.map((a) => a.id)).toContain('agent-secrets-auditor');

    // 7. Fullstack app -> fullstack_app with coordinator, scopeBoundaries, and acyclic DAG
    const fullstack = selectAutonomousTeam({
      allAgents,
      instruction:
        'Desarrolla una aplicación web fullstack con frontend React, backend Express API y base de datos SQLite.',
    });
    expect(fullstack.analysis.requestKind).toBe('fullstack_app');
    expect(validateDagAcyclic(fullstack.dag.dependencies).valid).toBe(true);
    const plan = buildStructuredExecutionPlan({
      instruction:
        'Desarrolla una aplicación web fullstack con frontend React, backend Express API y base de datos SQLite.',
      selection: fullstack,
    });
    expect(plan.coordinatorAgentId).toBeTruthy();
    expect(plan.coordinatorAgentName).toBeTruthy();
    expect((plan.scopeBoundaries || []).length).toBeGreaterThanOrEqual(2);
  });
});

describe('MINATO 4.8.1 — Incremental Repair Ledger & Security Guards', () => {
  it('blocks protected files, traversal paths, and detects public interface changes', () => {
    const blockedSamples = [
      '.env',
      '.env.local',
      'firestore.rules',
      'firebase-applet-config.json',
      'firebase.json',
      '.firebaserc',
      '../outside/secret.ts',
      '.git/config',
      'node_modules/pkg/index.js',
      'server/secrets.json',
    ];
    for (const p of blockedSamples) {
      expect(checkProtectedRepairPath(p).blocked).toBe(true);
    }
    expect(checkProtectedRepairPath('src/components/Button.tsx').blocked).toBe(false);

    const scope = evaluateMinimalScope(
      [
        {
          path: '.env',
          existed: true,
          originalContent: 'A=1',
          newContent: 'A=2',
        },
        {
          path: 'src/utils.ts',
          existed: true,
          originalContent: 'export function keep() {} export function removedFn() {}',
          newContent: 'export function keep() {}',
        },
      ],
      undefined,
      ['src/other.ts']
    );
    expect(scope.blocked).toHaveLength(1);
    expect(scope.allowed).toHaveLength(1);
    expect(scope.risks.some((r) => r.includes('removedFn'))).toBe(true);

    const iface = detectPublicInterfaceChanges(scope.allowed);
    expect(iface[0].removedExports).toEqual(['removedFn']);
  });

  it('distinguishes pre-existing vs newly introduced vs resolved errors accurately', () => {
    const diff = diffDiagnosticErrors(
      [
        {
          file: 'src/a.ts',
          issues: [
            { severity: 'error', line: 1, message: 'Pre-existing error' },
            { severity: 'error', line: 2, message: 'Fixed error' },
          ],
        },
      ],
      [
        {
          file: 'src/a.ts',
          issues: [
            { severity: 'error', line: 1, message: 'Pre-existing error' },
            { severity: 'error', line: 5, message: 'New regression error' },
          ],
        },
      ]
    );
    expect(diff.preExistingErrors).toHaveLength(1);
    expect(diff.resolvedErrors).toHaveLength(1);
    expect(diff.newlyIntroducedErrors).toHaveLength(1);
    expect(diff.newlyIntroducedErrors[0].message).toContain('New regression error');
  });

  it('persists verifiable records isolated by ownerUid with secret redaction', () => {
    const dataDir = makeTmpDir('minato-inc-rep-');
    const ledger = new IncrementalRepairLedger(dataDir);
    const fakeSecret = 'sk-proj-FAKE_SECRET_ABC1234567890';
    const rec = ledger.record({
      ownerUid: 'uid-alpha',
      projectPath: '/tmp/demo',
      originalError: `Type error with token=${fakeSecret}`,
      rootCause: 'Tipo incompatible',
      modifiedFiles: ['src/app.ts'],
      blockedFiles: [],
      changesSummary: 'Corregida firma',
      dependenciesChecked: { ok: true, checkedLinks: 1, issues: [], missingDependencies: [] },
      publicInterfaceChanges: [],
      errorDiff: { preExistingErrors: [], newlyIntroducedErrors: [], resolvedErrors: [] },
      testsExecuted: { executed: true, ok: true, summary: 'Vitest OK' },
      rollbackVerified: false,
      result: 'applied_verified',
      risks: [],
    });

    const reloaded = new IncrementalRepairLedger(dataDir);
    const alphaList = reloaded.listByOwner('uid-alpha');
    expect(alphaList).toHaveLength(1);
    expect(alphaList[0].id).toBe(rec.id);
    expect(alphaList[0].originalError).not.toContain(fakeSecret);
    expect(reloaded.listByOwner('uid-beta')).toHaveLength(0);
  });
});

describe('MINATO 4.8.1 — Unified Operational Memory & REST Isolation', () => {
  it('stores all 5 categories, isolates ownerUid, redacts secrets, and builds resume snapshots', () => {
    const dataDir = makeTmpDir('minato-opmem-');
    const continuity = new TaskContinuityManager(dataDir);
    const ledger = new IncrementalRepairLedger(dataDir);
    const mem = new UnifiedOperationalMemory(dataDir, { continuity, repairLedger: ledger });
    const fakeKey = 'gsk_FAKE_OPERATIONAL_KEY_123456789';

    for (const category of OPERATIONAL_MEMORY_CATEGORIES) {
      mem.record({
        ownerUid: 'user-a',
        category,
        projectPath: '/tmp/proj-a',
        title: `Entry ${category}`,
        summary: `Detail ${category} api_key=${fakeKey}`,
        agentsUsed: ['agent-backend-dev'],
        filesModified: ['src/server.ts'],
        decisions: ['Mantener Firebase'],
        pendingTasks: ['Ejecutar suite completa'],
      });
    }

    const reloaded = new UnifiedOperationalMemory(dataDir, { continuity, repairLedger: ledger });
    const snapA = reloaded.buildResumeSnapshot('user-a', '/tmp/proj-a');
    for (const category of OPERATIONAL_MEMORY_CATEGORIES) {
      expect(snapA.categoryCounts[category]).toBe(1);
    }
    expect(snapA.resumeContextText).toContain('agent-backend-dev');
    expect(snapA.recentEntries.every((e) => !e.summary.includes(fakeKey))).toBe(true);

    // Strict ownerUid isolation
    const snapB = reloaded.buildResumeSnapshot('user-b', '/tmp/proj-a');
    expect(snapB.recentEntries).toHaveLength(0);
    expect(snapB.projectState).toBeNull();
  });

  it('exposes operational-memory and incremental-repair endpoints over Express', async () => {
    const dataDir = makeTmpDir('minato-opmem-api-');
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
    const studioStore = new StudioStore(dataDir);
    const ws = new WorkspaceManager();
    const uploadStore = new UploadAnalyzerStore();
    const ledger = new IncrementalRepairLedger(dataDir);
    const memory = new UnifiedOperationalMemory(dataDir, { repairLedger: ledger });
    const orchestrator = new GlobalOrchestrator(
      providers,
      studioStore,
      ws,
      uploadStore,
      tracker,
      undefined,
      { operationalMemory: memory }
    );

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createGlobalChatRouter(studioStore, providers, orchestrator, undefined, undefined, ledger)
    );
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = server.address() as import('node:net').AddressInfo;
      const base = `http://127.0.0.1:${addr.port}/api/global-chat`;

      const badRes = await fetch(`${base}/operational-memory`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ category: 'invalid_cat', title: 'x', summary: 'y' }),
      });
      expect(badRes.status).toBe(400);

      const postRes = await fetch(`${base}/operational-memory`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          category: 'technical',
          title: 'Regla de arquitectura',
          summary: 'Conservar los 40 agentes y rollback SHA-256.',
        }),
      });
      expect(postRes.status).toBe(201);

      const getRes = await fetch(`${base}/operational-memory?category=technical`);
      expect(getRes.status).toBe(200);
      const data = (await getRes.json()) as {
        categories: string[];
        entries: Array<{ title: string }>;
      };
      expect(data.categories).toEqual(OPERATIONAL_MEMORY_CATEGORIES);
      expect(data.entries[0]?.title).toBe('Regla de arquitectura');

      const repRes = await fetch(`${base}/repairs/incremental`);
      expect(repRes.status).toBe(200);
      const repData = (await repRes.json()) as { records: unknown[] };
      expect(Array.isArray(repData.records)).toBe(true);
    } finally {
      server.close();
    }
  });
});

describe('MINATO 4.8.1 — Dynamic Image Provider Selection', () => {
  it('respects freeModeOnly, allowPaid, capabilities, and healthy keys', () => {
    const dataDir = makeTmpDir('minato-img-prov-');
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);

    const freePick = selectDynamicImageProvider(providers, {
      freeModeOnly: true,
      allowPaid: false,
      ownerUid: 'u1',
    });
    expect(freePick).not.toBeNull();
    expect(freePick!.providerName.toLowerCase()).toContain('pollinations');

    // Configure healthy paid OpenAI image provider
    providers.upsert('OpenAI', {
      oldName: 'OpenAI',
      type: 'openai_compatible',
      url: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-image-1',
      key: 'sk-FAKE_OPENAI_TEST_KEY_123456',
      enabled: true,
      priority: 5,
    });
    // Still restricted in free mode
    const stillFree = selectDynamicImageProvider(providers, {
      freeModeOnly: true,
      allowPaid: false,
      ownerUid: 'u1',
    });
    expect(stillFree!.providerName.toLowerCase()).not.toContain('openai');

    // Allowed when paid mode is explicitly enabled
    const paidPick = selectDynamicImageProvider(providers, {
      freeModeOnly: false,
      allowPaid: true,
      ownerUid: 'u1',
    });
    expect(paidPick).not.toBeNull();
    expect(paidPick!.modelId).toBeTruthy();
  });
});

describe('MINATO 4.8.0 — Second Audit Defect Regressions', () => {
  it('isolates ContinuousLearningEngine patterns between users and blocks cross-user merge/mutation', () => {
    const learning = new ContinuousLearningEngine();
    const sharedPattern = {
      title: 'Token retry strategy',
      pattern: 'Retry idempotent requests once after token refresh',
      trigger: 'auth_401',
      context: 'private auth service',
      recommendedAction: 'Refresh access token and replay request safely',
      evidence: ['incident:auth-1'],
      confidence: 0.85,
      origin: 'repair_engine' as const,
    };

    const entryA = learning.recordCandidate({
      ...sharedPattern,
      ownerUid: 'user-a',
      scope: 'private',
      projectPath: '/tmp/proj-a',
    });
    const entryB = learning.recordCandidate({
      ...sharedPattern,
      ownerUid: 'user-b',
      scope: 'private',
      projectPath: '/tmp/proj-a',
    });

    // Must NOT deduplicate/cluster across different users
    expect(entryA.id).not.toBe(entryB.id);
    expect(entryA.clusterId).not.toBe(entryB.clusterId);
    expect(entryA.frequency).toBe(1);
    expect(entryB.frequency).toBe(1);

    // Listing & direct get enforce strict ownerUid isolation
    const listA = learning.list({ ownerUid: 'user-a', includeShared: false });
    const listB = learning.list({ ownerUid: 'user-b', includeShared: false });
    expect(listA.map((e) => e.id)).toEqual([entryA.id]);
    expect(listB.map((e) => e.id)).toEqual([entryB.id]);
    expect(learning.get(entryA.id, 'user-b')).toBeUndefined();
    expect(learning.get(entryB.id, 'user-a')).toBeUndefined();

    // Cross-user mutation attempts must throw
    expect(() => learning.evaluateCandidate(entryA.id, 'user-b')).toThrow(/Acceso denegado/);
    expect(() => learning.reject(entryA.id, 'unauthorized', 'user-b')).toThrow(/Acceso denegado/);
    expect(() => learning.revert(entryA.id, undefined, 'user-b')).toThrow(/Acceso denegado/);
  });

  it('prevents private learning leakage across projects and separates shared knowledge explicitly', () => {
    const dataDir = makeTmpDir('minato-learn-proj-iso-');
    const learning = new ContinuousLearningEngine();
    const mem = new UnifiedOperationalMemory(dataDir, { learning });

    const projAPattern = learning.recordCandidate({
      title: 'Private Pattern Project A',
      pattern: 'Private cache rule for project alpha',
      trigger: 'cache_miss',
      context: 'alpha only',
      recommendedAction: 'Warm project alpha cache at startup',
      evidence: ['ev:alpha'],
      confidence: 0.8,
      origin: 'repair_engine',
      ownerUid: 'user-a',
      scope: 'private',
      projectPath: '/tmp/proj-a',
    });

    const otherUserPattern = learning.recordCandidate({
      title: 'Private Pattern User B',
      pattern: 'Secret rule belonging to user B',
      trigger: 'user_b_rule',
      context: 'user B only',
      recommendedAction: 'Never expose to user A',
      evidence: ['ev:userb'],
      confidence: 0.9,
      origin: 'repair_engine',
      ownerUid: 'user-b',
      scope: 'private',
      projectPath: '/tmp/proj-a',
    });

    const sharedKnowledge = learning.recordCandidate({
      title: 'Shared Best Practice',
      pattern: 'Always redact bearer tokens in logs',
      trigger: 'security_logging',
      context: 'global convention',
      recommendedAction: 'Pass log messages through redactSecrets before persistence',
      evidence: ['ev:shared'],
      confidence: 0.95,
      origin: 'manual',
      scope: 'shared',
    });

    const snapProjA = mem.buildResumeSnapshot('user-a', '/tmp/proj-a');
    expect(snapProjA.learningPatterns.map((p) => p.id)).toEqual([projAPattern.id]);
    expect(snapProjA.learningPatterns.every((p) => p.scope === 'private')).toBe(true);
    expect(snapProjA.learningPatterns.map((p) => p.id)).not.toContain(otherUserPattern.id);
    expect(snapProjA.sharedLearningPatterns.map((p) => p.id)).toEqual([sharedKnowledge.id]);
    expect(snapProjA.sharedLearningPatterns.every((p) => p.scope === 'shared')).toBe(true);
    expect(snapProjA.resumeContextText).toContain('Conocimiento compartido: Shared Best Practice');

    // Same user, DIFFERENT private project -> must NOT leak proj-a private pattern
    const snapProjB = mem.buildResumeSnapshot('user-a', '/tmp/proj-b');
    expect(snapProjB.learningPatterns).toHaveLength(0);
    expect(snapProjB.sharedLearningPatterns.map((p) => p.id)).toEqual([sharedKnowledge.id]);
  });

  it('verifies rollback individually via SHA-256 for modified files and deletion check for created files', () => {
    const projectDir = makeTmpDir('minato-rb-ok-');
    const modifiedRel = 'src/mod.ts';
    const createdRel = 'src/new.ts';
    const originalContent = 'export const value = 1;\n';

    const modAbs = path.join(projectDir, modifiedRel);
    const createdAbs = path.join(projectDir, createdRel);
    fs.mkdirSync(path.dirname(modAbs), { recursive: true });
    // Simulate broken patch already written to disk
    fs.writeFileSync(modAbs, 'export const value = "BROKEN";\n', 'utf-8');
    fs.writeFileSync(createdAbs, 'export const stray = true;\n', 'utf-8');

    const report = executeVerifiedRollback(
      [
        { relPath: modifiedRel, existed: true, originalContent },
        { relPath: createdRel, existed: false, originalContent: '' },
      ],
      {
        exists: (rel) => fs.existsSync(path.join(projectDir, rel)),
        readFile: (rel) => fs.readFileSync(path.join(projectDir, rel)),
        restoreFile: (rel, content) => fs.writeFileSync(path.join(projectDir, rel), content, 'utf-8'),
        deleteFile: (rel) => fs.rmSync(path.join(projectDir, rel), { force: true }),
      }
    );

    expect(report.allVerified).toBe(true);
    expect(report.totalFiles).toBe(2);
    expect(report.verifiedCount).toBe(2);
    expect(report.failedFiles).toEqual([]);
    expect(report.results.find((r) => r.relPath === modifiedRel)?.expectedSha256).toBe(
      report.results.find((r) => r.relPath === modifiedRel)?.actualSha256
    );
    expect(report.results.find((r) => r.relPath === createdRel)?.deleted).toBe(true);
    expect(fs.readFileSync(modAbs, 'utf-8')).toBe(originalContent);
    expect(fs.existsSync(createdAbs)).toBe(false);
  });

  it('detects incomplete rollback when SHA-256 verification fails or created file remains on disk', () => {
    const projectDir = makeTmpDir('minato-rb-fail-');
    const modifiedRel = 'src/corrupt.ts';
    const createdRel = 'src/stuck.ts';

    const modAbs = path.join(projectDir, modifiedRel);
    const createdAbs = path.join(projectDir, createdRel);
    fs.mkdirSync(path.dirname(modAbs), { recursive: true });
    fs.writeFileSync(modAbs, 'corrupted-bytes', 'utf-8');
    fs.writeFileSync(createdAbs, 'still-here', 'utf-8');

    const report = executeVerifiedRollback(
      [
        { relPath: modifiedRel, existed: true, originalContent: 'export const ok = true;\n' },
        { relPath: createdRel, existed: false, originalContent: '' },
      ],
      {
        exists: (rel) => fs.existsSync(path.join(projectDir, rel)),
        readFile: (rel) => fs.readFileSync(path.join(projectDir, rel)),
        // Simulate partial/wrong write on restore
        restoreFile: (rel) => fs.writeFileSync(path.join(projectDir, rel), 'wrong-restored-content', 'utf-8'),
        // Simulate delete failing to remove the newly created file
        deleteFile: () => {
          // intentional no-op to leave file behind
        },
      }
    );

    expect(report.allVerified).toBe(false);
    expect(report.verifiedCount).toBe(0);
    expect(report.failedFiles).toEqual([modifiedRel, createdRel]);
    expect(report.results[0].verified).toBe(false);
    expect(report.results[0].reason).toContain('Discrepancia SHA-256');
    expect(report.results[1].verified).toBe(false);
    expect(report.results[1].deleted).toBe(false);
  });

  it('fails closed when dependency verifier throws an exception (never returns ok: true)', () => {
    const projectDir = makeTmpDir('minato-dep-fail-');
    const fakeToken = 'sk-proj-SECRET_SHOULD_NOT_LEAK_123456789';
    const result = checkAffectedModuleDependencies(
      projectDir,
      ['src/index.ts'],
      () => {
        throw new Error(`AST parser crash with token=${fakeToken}`);
      }
    );

    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.issues.length).toBeGreaterThanOrEqual(1);
    expect(result.error).toBeDefined();
    expect(result.error).not.toContain(fakeToken);
    expect(result.issues[0].reason).not.toContain(fakeToken);
  });
});

describe('MINATO 4.8.0 — Third Audit Learning Governance & Project Isolation', () => {
  it('blocks non-admin mutations on shared learnings and global promotion while allowing read & admin mutations', () => {
    const learning = new ContinuousLearningEngine();
    const shared = learning.recordCandidate({
      title: 'Shared retry rule',
      pattern: 'Retry idempotent GET requests with jittered backoff',
      trigger: 'network_transient_503',
      context: 'global guideline',
      recommendedAction: 'Apply bounded exponential backoff on HTTP 503',
      evidence: ['incident:net-1'],
      confidence: 0.9,
      origin: 'manual',
      scope: 'shared',
    });

    // Regular user can read shared knowledge
    expect(learning.list({ ownerUid: 'user-a', includeShared: true }).map((e) => e.id)).toContain(shared.id);
    expect(learning.get(shared.id, 'user-a')?.id).toBe(shared.id);

    // Regular user & omitted privilege MUST be denied on all mutations
    expect(() => learning.evaluateCandidate(shared.id, 'user-a')).toThrow(LearningAccessError);
    expect(() => learning.evaluateCandidate(shared.id)).toThrow(LearningAccessError);
    expect(() => learning.approveAndPromote(shared.id, { ownerUid: 'user-a', scope: 'project' })).toThrow(LearningAccessError);
    expect(() => learning.reject(shared.id, 'nope', 'user-a')).toThrow(LearningAccessError);
    expect(() => learning.revert(shared.id, undefined, 'user-a')).toThrow(LearningAccessError);

    // Regular user cannot promote their own private entry to global/shared knowledge
    const ownPrivate = learning.recordCandidate({
      title: 'User A private pattern',
      pattern: 'Cache user A dashboard widgets locally',
      trigger: 'dash_load',
      context: '/tmp/proj-a',
      recommendedAction: 'Keep TTL under 60 seconds for widget cache',
      evidence: ['ev:1'],
      confidence: 0.82,
      origin: 'manual',
      ownerUid: 'user-a',
      scope: 'private',
      projectPath: '/tmp/proj-a',
    });
    expect(() =>
      learning.approveAndPromote(ownPrivate.id, {
        ownerUid: 'user-a',
        scope: 'global',
        projectPath: '/tmp/proj-a',
      })
    ).toThrow(LearningAccessError);

    // Explicit admin/system authorization succeeds
    const ev = learning.evaluateCandidate(shared.id, 'admin-uid', { isAdmin: true });
    expect(ev.passedEvaluation).toBe(true);
    const promoted = learning.approveAndPromote(shared.id, {
      ownerUid: 'admin-uid',
      isAdmin: true,
      scope: 'global',
    });
    expect(promoted.state).toBe('Approved');
    expect(promoted.scope).toBe('shared');
    const reverted = learning.revert(shared.id, undefined, 'admin-uid', { isAdmin: true });
    expect(reverted.state).toBe('Deprecated');
  });

  it('treats legacy private entries without ownerUid as unowned, hides them from users, and blocks all mutations safely', () => {
    const dataDir = makeTmpDir('minato-legacy-learn-');
    const core = new MinatoEngineeringCore(dataDir);
    const legacyId = 'learn-legacy-unowned';
    core.persistence.saveStore('learnings', [
      {
        id: legacyId,
        title: 'Legacy unowned private entry',
        pattern: 'Old private heuristic without ownerUid recorded',
        trigger: 'legacy_trigger',
        context: '/tmp/legacy-proj',
        recommendedAction: 'Do not promote or expose without verified ownership',
        evidence: ['legacy:1'],
        confidence: 0.88,
        frequency: 1,
        origin: 'manual',
        scope: 'private',
        projectPath: '/tmp/legacy-proj',
        clusterId: 'cluster-legacy',
        state: 'Candidate',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]);

    const reloaded = new ContinuousLearningEngine(core.persistence);
    const adminVisible = reloaded.list({ isAdmin: true, includeLegacyUnowned: true });
    const legacyEntry = adminVisible.find((e) => e.id === legacyId)!;
    expect(legacyEntry).toBeDefined();
    expect(resolveEffectiveLearningScope(legacyEntry)).toBe('legacy_unowned');

    // Never auto-converted to shared & hidden from regular users
    expect(reloaded.list({ ownerUid: 'user-a', includeShared: true })).toHaveLength(0);
    expect(reloaded.list({ ownerUid: 'user-a', includeShared: true, includeLegacyUnowned: true })).toHaveLength(0);
    expect(reloaded.get(legacyId, 'user-a')).toBeUndefined();

    // Never merges new candidates into a legacy unowned entry
    const fresh = reloaded.recordCandidate({
      title: 'Legacy unowned private entry',
      pattern: 'Old private heuristic without ownerUid recorded',
      trigger: 'legacy_trigger',
      context: '/tmp/legacy-proj',
      recommendedAction: 'Do not promote or expose without verified ownership',
      evidence: ['new:1'],
      confidence: 0.9,
      origin: 'manual',
      ownerUid: 'user-a',
      scope: 'private',
      projectPath: '/tmp/legacy-proj',
    });
    expect(fresh.id).not.toBe(legacyId);

    // Fails safely on ALL mutations (normal user AND admin/system) until ownership is resolved
    expect(() => reloaded.evaluateCandidate(legacyId, 'user-a')).toThrow(LearningAccessError);
    expect(() => reloaded.evaluateCandidate(legacyId, 'admin', { isAdmin: true })).toThrow(LearningAccessError);
    expect(() => reloaded.approveAndPromote(legacyId, { ownerUid: 'admin', isAdmin: true, scope: 'global' })).toThrow(LearningAccessError);
    expect(() => reloaded.reject(legacyId, 'remove', 'admin', { isAdmin: true })).toThrow(LearningAccessError);
    expect(() => reloaded.revert(legacyId, undefined, 'admin', { isAdmin: true })).toThrow(LearningAccessError);
  });

  it('enforces projectPath, ownerUid, shared protection, and legacy safety over /api/engineering/learnings HTTP routes', async () => {
    const dataDir = makeTmpDir('minato-eng-learn-http-');
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
    const studioStore = new StudioStore(dataDir);
    const ws = new WorkspaceManager();
    const uploadStore = new UploadAnalyzerStore();
    const core = new MinatoEngineeringCore(dataDir);
    const orchestrator = new GlobalOrchestrator(providers, studioStore, ws, uploadStore, tracker);

    const shared = core.learning.recordCandidate({
      title: 'Shared HTTP Guideline',
      pattern: 'Always validate request payloads using Zod schemas',
      trigger: 'http_validation',
      context: 'global',
      recommendedAction: 'Parse request bodies before invoking handlers',
      evidence: ['sec:zod'],
      confidence: 0.92,
      origin: 'manual',
      scope: 'shared',
    });
    const userAProjA = core.learning.recordCandidate({
      title: 'User A Project A rule',
      pattern: 'Normalize dates to UTC in project A reports',
      trigger: 'date_utc_a',
      context: '/tmp/proj-a',
      recommendedAction: 'Use toISOString for persisted timestamps',
      evidence: ['proj-a:1'],
      confidence: 0.85,
      origin: 'manual',
      ownerUid: 'user-a',
      scope: 'private',
      projectPath: '/tmp/proj-a',
    });
    const userAProjB = core.learning.recordCandidate({
      title: 'User A Project B rule',
      pattern: 'Use strict CSP headers in project B web app',
      trigger: 'csp_b',
      context: '/tmp/proj-b',
      recommendedAction: 'Attach Helmet middleware with CSP enabled',
      evidence: ['proj-b:1'],
      confidence: 0.85,
      origin: 'manual',
      ownerUid: 'user-a',
      scope: 'private',
      projectPath: '/tmp/proj-b',
    });
    const userBProjA = core.learning.recordCandidate({
      title: 'User B Project A rule',
      pattern: 'Secret internal optimization for user B only',
      trigger: 'user_b_secret',
      context: '/tmp/proj-a',
      recommendedAction: 'Keep isolated strictly for user B',
      evidence: ['proj-b-user:1'],
      confidence: 0.88,
      origin: 'manual',
      ownerUid: 'user-b',
      scope: 'private',
      projectPath: '/tmp/proj-a',
    });

    const app = express();
    app.use(express.json());
    // Attach simulated verified server session from test header (test-only harness)
    app.use((req, _res, next) => {
      const role = req.headers['x-test-role'] === 'admin' ? 'admin' : 'workspace';
      const uid = String(req.headers['x-test-uid'] || 'user-a');
      (req as { minatoSession?: { uid: string; role: string } }).minatoSession = { uid, role };
      next();
    });
    app.use(
      '/api/engineering',
      createEngineeringRouter({ core, studioStore, workspace: ws, usageTracker: tracker, orchestrator, providers })
    );
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = server.address() as import('node:net').AddressInfo;
      const base = `http://127.0.0.1:${addr.port}/api/engineering/learnings`;

      // 1. GET filtered by projectPath=/tmp/proj-a returns ONLY user-a/proj-a + shared
      const listRes = await fetch(`${base}?projectPath=${encodeURIComponent('/tmp/proj-a')}`, {
        headers: { 'x-test-uid': 'user-a', 'x-test-role': 'workspace' },
      });
      expect(listRes.status).toBe(200);
      const listData = (await listRes.json()) as { learnings: Array<{ id: string }> };
      const ids = listData.learnings.map((l) => l.id);
      expect(ids).toContain(shared.id);
      expect(ids).toContain(userAProjA.id);
      expect(ids).not.toContain(userAProjB.id);
      expect(ids).not.toContain(userBProjA.id);

      // 2. Non-admin cannot evaluate/approve/reject/revert shared knowledge
      for (const action of ['evaluate', 'approve', 'reject', 'revert']) {
        const res = await fetch(`${base}/${shared.id}/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-test-uid': 'user-a', 'x-test-role': 'workspace' },
          body: JSON.stringify({ scope: 'global', reason: 'unauthorized' }),
        });
        expect(res.status).toBe(403);
      }

      // 3. Cannot mutate private entry belonging to ANOTHER PROJECT (proj-b while scoped to proj-a)
      for (const action of ['evaluate', 'approve', 'reject', 'revert']) {
        const res = await fetch(`${base}/${userAProjB.id}/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-test-uid': 'user-a', 'x-test-role': 'workspace' },
          body: JSON.stringify({ projectPath: '/tmp/proj-a', scope: 'project' }),
        });
        expect(res.status).toBe(403);
      }

      // 4. Cannot mutate private entry belonging to ANOTHER USER
      for (const action of ['evaluate', 'approve', 'reject', 'revert']) {
        const res = await fetch(`${base}/${userBProjA.id}/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-test-uid': 'user-a', 'x-test-role': 'workspace' },
          body: JSON.stringify({ projectPath: '/tmp/proj-a', scope: 'project' }),
        });
        expect(res.status).toBe(403);
      }

      // 5. Owner in the right project CAN run evaluate -> approve(project) -> revert
      const evOk = await fetch(`${base}/${userAProjA.id}/evaluate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-uid': 'user-a', 'x-test-role': 'workspace' },
        body: JSON.stringify({ projectPath: '/tmp/proj-a' }),
      });
      expect(evOk.status).toBe(200);
      const appGlobalDenied = await fetch(`${base}/${userAProjA.id}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-uid': 'user-a', 'x-test-role': 'workspace' },
        body: JSON.stringify({ projectPath: '/tmp/proj-a', scope: 'global' }),
      });
      expect(appGlobalDenied.status).toBe(403);
      const appOk = await fetch(`${base}/${userAProjA.id}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-uid': 'user-a', 'x-test-role': 'workspace' },
        body: JSON.stringify({ projectPath: '/tmp/proj-a', scope: 'project' }),
      });
      expect(appOk.status).toBe(200);
      const revOk = await fetch(`${base}/${userAProjA.id}/revert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-uid': 'user-a', 'x-test-role': 'workspace' },
        body: JSON.stringify({ projectPath: '/tmp/proj-a' }),
      });
      expect(revOk.status).toBe(200);

      // 6. Verified admin CAN reject shared knowledge
      const adminReject = await fetch(`${base}/${shared.id}/reject`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-uid': 'admin-1', 'x-test-role': 'admin' },
        body: JSON.stringify({ reason: 'Superseded by policy v2' }),
      });
      expect(adminReject.status).toBe(200);
    } finally {
      server.close();
    }
  });
});
