import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SPECIALIZED_AGENT_CATALOG,
  createInitialEngineeringAgents,
} from '../server/engineering/agents/catalog.ts';
import {
  ConsensusEngine,
  type StructuredDebateProposal,
} from '../server/engineering/consensus/engine.ts';
import {
  TechnicalAuthority,
  detectTechnologyConflicts,
} from '../server/engineering/coordination/authority.ts';
import {
  FreshnessCacheValidator,
  MandatoryIntegrator,
  StagedPatchManager,
  createDiskRollbackOps,
  sha256Text,
  validateNoFakeDeployment,
  verifyAgentTaskDelivery,
} from '../server/engineering/coordination/integration.ts';
import {
  CoordinatedEngineeringPipeline,
  MANDATORY_PIPELINE_STAGES,
  runBoundedRepairLoop,
} from '../server/engineering/coordination/pipeline.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { ExecutionHistoryStore } from '../server/executionHistory.ts';
import { sortFallbackTargetsForOverflow } from '../server/providers.ts';
import {
  KeyPoolManager,
  classifyDetailedAiError,
} from '../server/resilience/keyEngine.ts';
import type { ProviderConfig } from '../server/types.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeBlueprint(rootPath: string) {
  return new TechnicalAuthority({
    rootPath,
    language: 'TypeScript',
    technologies: ['React', 'Express', 'PostgreSQL'],
    frameworks: [{ name: 'Vite', version: '6.x' }, { name: 'Express', version: '4.x' }],
    directoryStructure: ['src/', 'server/', 'tests/'],
    packageManager: 'npm',
    lockfile: 'package-lock.json',
    authorizedDependencies: { express: '^4.21.0' },
    authorizedDevDependencies: { vitest: '^3.0.0' },
    moduleContracts: [{ modulePath: 'src/math.ts', exports: ['add'] }],
    conventions: ['ESM', 'strict TypeScript'],
    securityConstraints: ['No modificar .env ni firestore.rules'],
    functionalGoals: ['Mantener arquitectura única y coherente'],
    acceptanceCriteria: ['Integración limpia, build y tests en verde'],
    approvedDecisions: [
      {
        id: 'dec-db-1',
        topic: 'database',
        chosenTechnology: 'PostgreSQL',
        forbiddenAlternatives: ['SQLite', 'MongoDB'],
        rationale: 'Decisión base aprobada por el Arquitecto Principal.',
        approvedBy: 'principal_architect',
        approvedAt: new Date().toISOString(),
        version: 1,
      },
    ],
  });
}

function makeProposal(overrides: Partial<StructuredDebateProposal> & Pick<StructuredDebateProposal, 'agentId' | 'agentName' | 'problem' | 'solution'>): StructuredDebateProposal {
  return {
    providerName: 'ProviderA',
    modelId: 'model-a',
    diagnosis: overrides.problem,
    rootCause: overrides.problem,
    affectedFiles: ['src/app.ts'],
    proposedActions: [overrides.solution],
    evidence: ['src/app.ts:12 evidencia verificada'],
    requiredTests: ['tests/app.test.ts'],
    verificationTests: ['tests/app.test.ts'],
    riskScore: 2,
    confidence: 0.85,
    testVerified: true,
    ...overrides,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});

describe('MINATO 4.8.0 — Coordinated Multi-Agent Engineering System (20 Mandatory Scenarios)', () => {
  it('1. Dos agentes proponen arquitecturas incompatibles: no se fusionan ciegamente y gana la compatible por mérito', () => {
    const root = makeTempDir('minato-ma-1-');
    const authority = makeBlueprint(root);
    const consensus = new ConsensusEngine();

    const pCompatible = makeProposal({
      agentId: 'arch-1',
      agentName: 'Arquitecto Principal',
      providerName: 'Gemini',
      modelId: 'gemini-2.5-pro',
      problem: 'Definir API y capa de datos',
      solution: 'Mantener Express con REST API y PostgreSQL según blueprint',
      evidence: ['blueprint v1', 'server/index.ts'],
      confidence: 0.8,
      riskScore: 2,
    });
    const pIncompatibleA = makeProposal({
      agentId: 'dev-1',
      agentName: 'Dev Uno',
      providerName: 'OpenAI',
      modelId: 'gpt-4o',
      problem: 'Definir API y capa de datos',
      solution: 'Migrar todo a Fastify con GraphQL y MongoDB',
      architecturalCompatibility: 'incompatible',
      confidence: 0.99,
      riskScore: 2,
    });
    const pIncompatibleB = makeProposal({
      agentId: 'dev-2',
      agentName: 'Dev Dos',
      providerName: 'Anthropic',
      modelId: 'claude-3.7',
      problem: 'Definir API y capa de datos',
      solution: 'Usar Fastify con GraphQL y MongoDB',
      architecturalCompatibility: 'incompatible',
      confidence: 0.99,
      riskScore: 2,
    });

    const decision = consensus.evaluateStructuredDebate(
      [pCompatible, pIncompatibleA, pIncompatibleB],
      { blueprint: authority.getBlueprint() }
    );

    expect(decision.blocked).toBe(false);
    expect(decision.winnerAgentId).toBe('arch-1');
    expect(decision.incompatibilities.length).toBeGreaterThan(0);
    expect(decision.rejectedProposals).toHaveLength(2);
    expect(decision.requiresArchitectReview).toBe(true);
  });

  it('2. Conflicto semántico SQLite vs PostgreSQL es detectado explícitamente', () => {
    const conflicts = detectTechnologyConflicts(
      'Almacenar sesiones usando SQLite local',
      'Persistir sesiones usando PostgreSQL administrado'
    );
    expect(conflicts.some((c) => c.topic === 'database')).toBe(true);

    const consensus = new ConsensusEngine();
    const decision = consensus.evaluateStructuredDebate([
      makeProposal({
        agentId: 'a1',
        agentName: 'Agente SQLite',
        providerName: 'P1',
        modelId: 'm1',
        problem: 'Base de datos',
        solution: 'Usar SQLite para persistencia',
        testVerified: undefined,
      }),
      makeProposal({
        agentId: 'a2',
        agentName: 'Agente Postgres',
        providerName: 'P2',
        modelId: 'm2',
        problem: 'Base de datos',
        solution: 'Usar PostgreSQL para persistencia',
        testVerified: undefined,
      }),
    ]);

    expect(decision.incompatibilities.some((i) => /database/i.test(i))).toBe(true);
    expect(decision.requiresArchitectReview).toBe(true);
  });

  it('3. Dos agentes intentan modificar el mismo archivo: StagedPatchManager detecta conflicto sin sobrescribir', () => {
    const root = makeTempDir('minato-ma-3-');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/shared.ts'), 'export const v = 1;\n', 'utf-8');
    const baseSha = sha256Text('export const v = 1;\n');

    const pm = new StagedPatchManager({ rootPath: root });
    const r1 = pm.stagePatch({
      taskId: 't1',
      agentId: 'agent-a',
      rootPath: root,
      filePath: 'src/shared.ts',
      action: 'modify',
      proposedContent: 'export const v = 2;\n',
      expectedBaseSha256: baseSha,
      authorizedPaths: ['src/shared.ts'],
    });
    expect(r1.accepted).toBe(true);

    const r2 = pm.stagePatch({
      taskId: 't2',
      agentId: 'agent-b',
      rootPath: root,
      filePath: 'src/shared.ts',
      action: 'modify',
      proposedContent: 'export const v = 3;\n',
      expectedBaseSha256: baseSha,
      authorizedPaths: ['src/shared.ts'],
    });
    expect(r2.accepted).toBe(false);
    expect(r2.code).toBe('FILE_CONFLICT');
    expect(pm.getConflicts()).toHaveLength(1);
    expect(pm.getPatches()[0].proposedContent).toBe('export const v = 2;\n');

    // Also verifies stale base hash rejection
    const rStale = pm.stagePatch({
      taskId: 't3',
      agentId: 'agent-c',
      rootPath: root,
      filePath: 'src/shared.ts',
      action: 'modify',
      proposedContent: 'export const v = 4;\n',
      expectedBaseSha256: 'deadbeef',
    });
    expect(rStale.accepted).toBe(false);
    expect(rStale.code).toBe('STALE_BASE_HASH');
  });

  it('4. Agente importa un módulo inexistente: la integración falla y revierte con rollback SHA-256', () => {
    const root = makeTempDir('minato-ma-4-');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'test-app', dependencies: {} }), 'utf-8');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/entry.ts'), 'export const ok = true;\n', 'utf-8');

    const pm = new StagedPatchManager({ rootPath: root });
    const staged = pm.stagePatch({
      taskId: 't1',
      agentId: 'dev-1',
      rootPath: root,
      filePath: 'src/entry.ts',
      action: 'modify',
      proposedContent: "import { missingFn } from './doesNotExist';\nexport const ok = missingFn();\n",
    });
    expect(staged.accepted).toBe(true);

    const integrator = new MandatoryIntegrator();
    const res = integrator.integrate({ projectPath: root, patches: pm.getPatches() });
    expect(res.integrated).toBe(false);
    expect(res.status).toBe('FAILED');
    expect(res.issues.length).toBeGreaterThan(0);
    expect(res.rollbackReport?.allVerified).toBe(true);
    expect(fs.readFileSync(path.join(root, 'src/entry.ts'), 'utf-8')).toBe('export const ok = true;\n');
  });

  it('5. Agente introduce dependencia no declarada o stub workaround: bloqueado por autoridad e integrador', () => {
    const root = makeTempDir('minato-ma-5-');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'test-app', dependencies: { express: '^4.21.0' } }), 'utf-8');
    const authority = makeBlueprint(root);

    // Stub workaround rejected
    const stubReq = authority.requestDependencyApproval({
      requestedByAgentId: 'dev-1',
      reviewerRole: 'coordinator',
      packageName: 'fake-stub-pkg',
      version: '^1.0.0',
      kind: 'runtime',
      justification: 'Ocultar import faltante',
      checkedExistingAlternatives: ['express'],
      isStubWorkaround: true,
    });
    expect(stubReq.status).toBe('REJECTED');

    // Developer cannot self-approve dependencies
    const unauthReq = authority.requestDependencyApproval({
      requestedByAgentId: 'dev-1',
      reviewerRole: 'developer',
      packageName: 'zod',
      version: '^3.23.0',
      kind: 'runtime',
      justification: 'Validación de esquemas',
      checkedExistingAlternatives: ['ninguna instalada'],
    });
    expect(unauthReq.status).toBe('REJECTED');

    // Integrator catches undeclared dependency
    const pm = new StagedPatchManager({ rootPath: root });
    pm.stagePatch({
      taskId: 't1',
      agentId: 'dev-1',
      rootPath: root,
      filePath: 'src/validator.ts',
      action: 'create',
      proposedContent: "import { z } from 'undeclared-lib';\nexport const s = z;\n",
    });
    const res = new MandatoryIntegrator().integrate({
      projectPath: root,
      patches: pm.getPatches(),
      authority,
    });
    expect(res.integrated).toBe(false);
    expect(res.undeclaredDependencies.some((d) => d.packageName === 'undeclared-lib')).toBe(true);
    expect(fs.existsSync(path.join(root, 'src/validator.ts'))).toBe(false);
  });

  it('6. Agente declara tarea completada sin entregar archivos: diferencia AGENT_COMPLETED vs ARTIFACT_CREATED', () => {
    const check = verifyAgentTaskDelivery({
      agentId: 'dev-ghost',
      taskId: 'task-code-1',
      expectsCodeArtifacts: true,
      agentReportedComplete: true,
      stagedPatches: [],
      deliveredFiles: [],
    });
    expect(check.agentCompleted).toBe(true);
    expect(check.taskCompleted).toBe(false);
    expect(check.artifactCreated).toBe(false);
    expect(check.status).toBe('FAILED');
  });

  it('7. Intento de omitir la integración obligatoria: devuelve BLOCKED', () => {
    const root = makeTempDir('minato-ma-7-');
    const pm = new StagedPatchManager({ rootPath: root });
    pm.stagePatch({
      taskId: 't1',
      agentId: 'dev-1',
      rootPath: root,
      filePath: 'src/a.ts',
      action: 'create',
      proposedContent: 'export const a = 1;\n',
    });

    const res = new MandatoryIntegrator().integrate({
      projectPath: root,
      patches: pm.getPatches(),
      skipped: true,
    });
    expect(res.status).toBe('BLOCKED');
    expect(res.integrated).toBe(false);
  });

  it('8. Build falla tras integración: pipeline bloquea DELIVERY_APPROVED y marca etapas posteriores como omitidas', async () => {
    const root = makeTempDir('minato-ma-8-');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'test-app', dependencies: {} }), 'utf-8');
    const authority = makeBlueprint(root);
    const pm = new StagedPatchManager({ rootPath: root });
    pm.stagePatch({
      taskId: 't1',
      agentId: 'dev-1',
      rootPath: root,
      filePath: 'src/clean.ts',
      action: 'create',
      proposedContent: 'export const clean = true;\n',
    });

    const pipeline = new CoordinatedEngineeringPipeline({ consensus: new ConsensusEngine() });
    const trace = await pipeline.run({
      projectPath: root,
      goal: 'Implementar módulo limpio y verificar build',
      authority,
      patchManager: pm,
      tasks: [
        {
          taskId: 't1',
          agentId: 'dev-1',
          agentRole: 'developer',
          authorizedPaths: ['src/clean.ts'],
          expectsCodeArtifacts: true,
          agentReportedComplete: true,
          rootPath: root,
        },
      ],
      buildCheck: () => ({ ok: false, summary: 'tsc falló', errors: ['TS2322 en src/clean.ts:1'] }),
      testCheck: () => ({ ok: true, summary: 'tests OK' }),
    });

    expect(trace.stageResults).toHaveLength(MANDATORY_PIPELINE_STAGES.length);
    expect(trace.lifecycleStates.INTEGRATION_COMPLETED).toBe(true);
    expect(trace.lifecycleStates.BUILD_PASSED).toBe(false);
    expect(trace.lifecycleStates.DELIVERY_APPROVED).toBe(false);
    expect(trace.finalStatus).toBe('FAILED');
    expect(trace.stageResults.find((s) => s.stage === 'TEST')?.status).toBe('SKIPPED_UPSTREAM_FAILED');
  });

  it('9. Tests fallan tras reparación: reparación bounded revierte con SHA-256 y pipeline falla en TEST', async () => {
    const root = makeTempDir('minato-ma-9-');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    const orig = 'export const n = 1;\n';
    fs.writeFileSync(path.join(root, 'src/calc.ts'), orig, 'utf-8');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 't', dependencies: {} }), 'utf-8');

    const repair = await runBoundedRepairLoop({
      initialError: 'AssertionError: expected 2 got 1',
      rootCause: 'Retorno incorrecto',
      filePath: 'src/calc.ts',
      maxAttempts: 2,
      rollbackSnapshots: [{ relPath: 'src/calc.ts', existed: true, originalContent: orig }],
      rollbackOps: createDiskRollbackOps(root),
      applyPatch: (attempt) => {
        fs.writeFileSync(path.join(root, 'src/calc.ts'), `export const n = ${attempt + 99};\n`, 'utf-8');
        return { ok: true, targetFile: 'src/calc.ts' };
      },
      runVerification: () => ({ ok: false, errors: ['AssertionError: test aún falla'] }),
    });

    expect(repair.resolved).toBe(false);
    expect(repair.rollbackPerformed).toBe(true);
    expect(repair.rollbackReport?.allVerified).toBe(true);
    expect(fs.readFileSync(path.join(root, 'src/calc.ts'), 'utf-8')).toBe(orig);

    const pipeline = new CoordinatedEngineeringPipeline({ consensus: new ConsensusEngine() });
    const trace = await pipeline.run({
      projectPath: root,
      goal: 'Reparar cálculo',
      repairs: [repair],
      buildCheck: () => ({ ok: true, summary: 'build OK' }),
      testCheck: () => ({ ok: false, summary: '1 test fallido', errors: ['AssertionError'] }),
    });
    expect(trace.lifecycleStates.BUILD_PASSED).toBe(true);
    expect(trace.lifecycleStates.TESTS_PASSED).toBe(false);
    expect(trace.lifecycleStates.DELIVERY_APPROVED).toBe(false);
    expect(trace.finalStatus).toBe('FAILED');
  });

  it('10. Reparación automática falla: respeta límite de reintentos y bloquea rutas protegidas', async () => {
    const root = makeTempDir('minato-ma-10-');
    fs.writeFileSync(path.join(root, 'a.ts'), 'const x = 1;\n', 'utf-8');
    let calls = 0;
    const bounded = await runBoundedRepairLoop({
      initialError: 'SyntaxError',
      rootCause: 'Token inesperado',
      filePath: 'a.ts',
      maxAttempts: 2,
      rollbackSnapshots: [{ relPath: 'a.ts', existed: true, originalContent: 'const x = 1;\n' }],
      rollbackOps: createDiskRollbackOps(root),
      applyPatch: () => {
        calls += 1;
        fs.writeFileSync(path.join(root, 'a.ts'), `const x = ${calls};\n`, 'utf-8');
        return { ok: true, targetFile: 'a.ts' };
      },
      runVerification: (attempt) => ({ ok: false, errors: [`err-${attempt}`] }),
    });
    expect(calls).toBe(2);
    expect(bounded.attemptsUsed).toBe(2);
    expect(bounded.stopReason).toBe('max_attempts_reached');
    expect(bounded.rollbackReport?.allVerified).toBe(true);

    const blockedProtected = await runBoundedRepairLoop({
      initialError: 'err',
      rootCause: 'intento en .env',
      filePath: '.env',
      maxAttempts: 2,
      rollbackSnapshots: [],
      rollbackOps: createDiskRollbackOps(root),
      applyPatch: () => ({ ok: true }),
      runVerification: () => ({ ok: true, errors: [] }),
    });
    expect(blockedProtected.resolved).toBe(false);
    expect(blockedProtected.stopReason).toBe('protected_path_blocked');
  });

  it('11. Consenso insuficiente bloquea el debate y el pipeline', async () => {
    const root = makeTempDir('minato-ma-11-');
    const history = new ExecutionHistoryStore(makeTempDir('minato-hist-11-'));
    const pipeline = new CoordinatedEngineeringPipeline({
      consensus: new ConsensusEngine(),
      historyStore: history,
    });

    const trace = await pipeline.run({
      projectPath: root,
      goal: 'Decidir estrategia sin evidencia',
      proposals: [
        makeProposal({
          agentId: 'a1',
          agentName: 'Agente Sin Evidencia',
          problem: 'Refactor crítico',
          solution: 'Reescribir núcleo entero',
          evidence: [],
          requiredTests: [],
          verificationTests: [],
          testVerified: undefined,
          confidence: 0.4,
        }),
      ],
    });

    expect(trace.finalStatus).toBe('BLOCKED');
    expect(trace.stageResults.find((s) => s.stage === 'DEBATE')?.status).toBe('BLOCKED');
    expect(trace.lifecycleStates.DELIVERY_APPROVED).toBe(false);
    expect(history.list({ limit: 5 })[0].status).toBe('blocked');
  });

  it('12. Timeout de proveedor se clasifica correctamente sin confundirse con overflow de contexto', () => {
    const classified = classifyDetailedAiError(
      new Error('Request timed out after 30000ms (ETIMEDOUT)'),
      504
    );
    expect(classified.category).toBe('timeout');
    expect(classified.detailedCode).not.toBe('context_too_large');
  });

  it('13. HTTP 413 prioriza fallback a modelos con mayor ventana de contexto sin penalizar clave', () => {
    const classified = classifyDetailedAiError(
      new Error('Request too large for model: Requested 20000, Limit 12000'),
      413
    );
    expect(classified.detailedCode).toBe('context_too_large');
    expect(classified.keyAction).toBe('none');

    const sorted = sortFallbackTargetsForOverflow(
      [
        { provider: 'Small', modelOverride: '8k' },
        { provider: 'Large', modelOverride: '1m' },
      ],
      (t) => (t.provider === 'Large' ? 1_000_000 : 8_192)
    );
    expect(sorted[0].provider).toBe('Large');
  });

  it('14. HTTP 429 rota claves saludables sin repetir claves limitadas', () => {
    const pool = new KeyPoolManager(makeTempDir('minato-ma-14-'));
    const cfg: ProviderConfig = {
      name: 'Groq',
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'llama-3.3-70b-versatile',
      key: 'gsk_primary_aaa',
      backupKeys: [{ id: 'bk-1', key: 'gsk_backup_bbb', label: 'Backup', enabled: true }],
      enabled: true,
    };

    const tried = new Set<string>();
    const l1 = pool.selectAndAcquireKey('Groq', cfg, { excludeKeyIds: tried });
    expect(l1).not.toBeNull();
    tried.add(l1!.keyId);
    pool.releaseLease('Groq', l1!.keyId, {
      ok: false,
      httpStatus: 429,
      error: new Error('Rate limit reached. Retry after 30s.'),
    });

    const l2 = pool.selectAndAcquireKey('Groq', cfg, { excludeKeyIds: tried });
    expect(l2).not.toBeNull();
    expect(l2!.keyId).not.toBe(l1!.keyId);
  });

  it('15. Agente intenta modificar archivos protegidos (.env, firestore.rules, credenciales): bloqueado', () => {
    const root = makeTempDir('minato-ma-15-');
    const pm = new StagedPatchManager({ rootPath: root });

    for (const protectedFile of ['.env', 'firestore.rules', '.data/credentials.enc']) {
      const res = pm.stagePatch({
        taskId: 't-sec',
        agentId: 'rogue-agent',
        rootPath: root,
        filePath: protectedFile,
        action: 'modify',
        proposedContent: 'compromised=true',
      });
      expect(res.accepted).toBe(false);
      expect(res.code).toBe('PROTECTED_PATH');
    }
  });

  it('16. Agente declara un despliegue que nunca ocurrió: bloqueado por validateNoFakeDeployment', () => {
    const fake = validateNoFakeDeployment({
      declared: true,
      executed: false,
      exitCode: null,
    });
    expect(fake.confirmed).toBe(false);
    expect(fake.status).toBe('BLOCKED');

    const real = validateNoFakeDeployment({
      declared: true,
      executed: true,
      exitCode: 0,
      deploymentUrl: 'https://example.run.app',
      verifiedAt: new Date().toISOString(),
    });
    expect(real.confirmed).toBe(true);
    expect(real.status).toBe('DEPLOYMENT_CONFIRMED');
  });

  it('17. Dos agentes trabajan en directorios raíz diferentes: bloqueado por Autoridad y PatchManager', () => {
    const rootA = makeTempDir('minato-ma-17a-');
    const rootB = makeTempDir('minato-ma-17b-');
    const authority = makeBlueprint(rootA);

    const ctxB = authority.validateAgentContext({
      agentId: 'agent-b',
      rootPath: rootB,
    });
    expect(ctxB.valid).toBe(false);
    expect(ctxB.reasons[0]).toMatch(/Directorio raíz divergente/i);

    const pm = new StagedPatchManager({ rootPath: rootA });
    const patchB = pm.stagePatch({
      taskId: 't-b',
      agentId: 'agent-b',
      rootPath: rootB,
      filePath: 'src/x.ts',
      action: 'create',
      proposedContent: 'export const x = 1;\n',
      authorityRootPath: authority.getBlueprint().rootPath,
    });
    expect(patchB.accepted).toBe(false);
    expect(patchB.code).toBe('ROOT_PATH_MISMATCH');
  });

  it('18. Resultado en caché pertenece a archivos anteriores: FreshnessCacheValidator lo invalida por SHA-256', () => {
    const root = makeTempDir('minato-ma-18-');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    const file = path.join(root, 'src/mod.ts');
    fs.writeFileSync(file, 'export const v = 1;\n', 'utf-8');

    const cache = new FreshnessCacheValidator();
    cache.set('build-check', root, ['src/mod.ts'], { ok: true });
    expect(cache.getIfFresh('build-check', root).fresh).toBe(true);

    // Mutate file on disk
    fs.writeFileSync(file, 'export const v = 2;\n', 'utf-8');
    const afterMutation = cache.getIfFresh('build-check', root);
    expect(afterMutation.fresh).toBe(false);
    expect(afterMutation.result).toBeNull();
    expect(afterMutation.staleFiles).toEqual(['src/mod.ts']);
  });

  it('19. Agente propone mejora incompatible con decisión aprobada: bloqueada salvo RFC aprobado por Arquitecto Principal', () => {
    const root = makeTempDir('minato-ma-19-');
    const authority = makeBlueprint(root);
    authority.buildAgentBriefing('dev-1');

    const invalid = authority.validateAgentContext({
      agentId: 'dev-1',
      rootPath: root,
      blueprintVersion: 1,
      proposedText: 'Reemplazar base de datos por SQLite embebido',
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.reasons[0]).toMatch(/decisión aprobada/i);

    const rfc = authority.proposeArchitecturalChange({
      proposedByAgentId: 'dev-1',
      proposedByRole: 'developer',
      problem: 'Soporte offline local requerido',
      solution: 'Migrar capa local a SQLite',
      topic: 'database',
      proposedTechnology: 'SQLite',
      replacesTechnology: 'PostgreSQL',
      affectedFiles: ['server/db.ts'],
      requiredDependencies: [],
      compatibilityNote: 'Requiere revisión de arquitectura',
      risks: ['Divergencia con producción'],
      evidence: ['benchmark offline verificado'],
      verificationTests: ['tests/db.test.ts'],
    });

    // Non-architect cannot approve
    expect(() =>
      authority.evaluateArchitecturalChange({
        proposalId: rfc.id,
        reviewerRole: 'developer',
        reviewerAgentId: 'dev-1',
        approve: true,
        rationale: 'autoaprobado',
        affectedAgentIds: ['dev-1'],
      })
    ).toThrow(/Arquitecto Principal/i);

    // Principal architect approves -> bumps version & resyncs agents
    const approved = authority.evaluateArchitecturalChange({
      proposalId: rfc.id,
      reviewerRole: 'principal_architect',
      reviewerAgentId: 'principal_architect',
      approve: true,
      rationale: 'Aprobado con evidencia para modo offline.',
      affectedAgentIds: ['dev-1', 'qa-1'],
    });
    expect(approved.status).toBe('APPROVED');
    expect(authority.getBlueprint().version).toBe(2);
    expect(authority.getSyncedVersionForAgent('qa-1')).toBe(2);

    // Stale blueprint version v1 is now rejected for un-synced agents
    const staleCtx = authority.validateAgentContext({
      agentId: 'dev-old',
      rootPath: root,
      blueprintVersion: 1,
    });
    expect(staleCtx.valid).toBe(false);
  });

  it('20. Todos los agentes terminan, pero la integración final contiene errores: nunca se reporta éxito ni entrega aprobada', async () => {
    const root = makeTempDir('minato-ma-20-');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'test-app', dependencies: {} }), 'utf-8');
    const authority = makeBlueprint(root);
    const core = new MinatoEngineeringCore(makeTempDir('minato-core-20-'));

    // Verify all 40 specialized agents remain intact and cataloged
    expect(SPECIALIZED_AGENT_CATALOG).toHaveLength(40);
    expect(createInitialEngineeringAgents()).toHaveLength(40);

    core.patchManager.clear();
    core.patchManager.stagePatch({
      taskId: 'task-1',
      agentId: 'agent-1',
      rootPath: root,
      filePath: 'src/a.ts',
      action: 'create',
      proposedContent: "import { ghost } from './nonexistent';\nexport const a = ghost;\n",
    });
    core.patchManager.stagePatch({
      taskId: 'task-2',
      agentId: 'agent-2',
      rootPath: root,
      filePath: 'src/b.ts',
      action: 'create',
      proposedContent: 'export const b = 2;\n',
    });

    const trace = await core.coordinatorPipeline.run({
      projectPath: root,
      goal: 'Integrar cambios de dos agentes',
      authority,
      patchManager: core.patchManager,
      tasks: [
        {
          taskId: 'task-1',
          agentId: 'agent-1',
          agentRole: 'developer',
          authorizedPaths: ['src/a.ts'],
          expectsCodeArtifacts: true,
          agentReportedComplete: true,
          rootPath: root,
        },
        {
          taskId: 'task-2',
          agentId: 'agent-2',
          agentRole: 'developer',
          authorizedPaths: ['src/b.ts'],
          expectsCodeArtifacts: true,
          agentReportedComplete: true,
          rootPath: root,
        },
      ],
      buildCheck: () => ({ ok: true, summary: 'ok' }),
      testCheck: () => ({ ok: true, summary: 'ok' }),
    });

    expect(trace.lifecycleStates.AGENT_COMPLETED).toBe(true);
    expect(trace.lifecycleStates.INTEGRATION_COMPLETED).toBe(false);
    expect(trace.lifecycleStates.DELIVERY_APPROVED).toBe(false);
    expect(trace.finalStatus).toBe('FAILED');
    expect(trace.integration?.rollbackReport?.allVerified).toBe(true);
    expect(fs.existsSync(path.join(root, 'src/a.ts'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'src/b.ts'))).toBe(false);
  });
});
