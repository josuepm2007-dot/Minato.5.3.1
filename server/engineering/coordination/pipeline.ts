import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ExecutionHistoryStore } from '../../executionHistory.ts';
import type { ConsensusEngine, StructuredDebateDecision, StructuredDebateProposal } from '../consensus/engine.ts';
import {
  checkProtectedRepairPath,
  executeVerifiedRollback,
  type RollbackOperations,
  type RollbackSnapshotInput,
  type RollbackVerificationReport,
} from '../incrementalRepair.ts';
import type { TechnicalAuthority } from './authority.ts';
import {
  MandatoryIntegrator,
  StagedPatchManager,
  validateNoFakeDeployment,
  verifyAgentTaskDelivery,
  type DeploymentClaim,
  type IntegrationResult,
  type StagedPatch,
} from './integration.ts';
import type { LayeredValidationReport } from './integrityInventory.ts';
import { MINATO_VERSION } from '../../../shared/version.ts';

export const MANDATORY_PIPELINE_STAGES = [
  'PLAN',
  'ARCHITECTURE',
  'RESEARCH',
  'DEBATE',
  'DECISION',
  'TASK_DISTRIBUTION',
  'IMPLEMENTATION',
  'INTEGRATION',
  'BUILD',
  'TEST',
  'SECURITY_REVIEW',
  'INDEPENDENT_VALIDATION',
  'DOCUMENTATION',
  'FINAL_DELIVERY',
] as const;

export type MandatoryPipelineStage = (typeof MANDATORY_PIPELINE_STAGES)[number];

export const CRITICAL_PIPELINE_STAGES = new Set<MandatoryPipelineStage>([
  'ARCHITECTURE',
  'DEBATE',
  'DECISION',
  'IMPLEMENTATION',
  'INTEGRATION',
  'BUILD',
  'TEST',
  'SECURITY_REVIEW',
  'INDEPENDENT_VALIDATION',
]);

export type EngineeringLifecycleFlag =
  | 'AGENT_COMPLETED'
  | 'TASK_COMPLETED'
  | 'ARTIFACT_CREATED'
  | 'INTEGRATION_COMPLETED'
  | 'BUILD_PASSED'
  | 'TESTS_PASSED'
  | 'VALIDATION_PASSED'
  | 'DELIVERY_APPROVED'
  | 'DEPLOYMENT_CONFIRMED';

export type StageOutcomeStatus =
  | 'PASSED'
  | 'FAILED'
  | 'BLOCKED'
  | 'SKIPPED'
  | 'SKIPPED_UPSTREAM_FAILED';

export interface PipelineStageResult {
  stage: MandatoryPipelineStage;
  status: StageOutcomeStatus;
  summary: string;
  durationMs: number;
  evidence: string[];
  errors: string[];
}

export interface PipelineTaskAssignment {
  taskId: string;
  agentId: string;
  agentRole: string;
  authorizedPaths: string[];
  expectsCodeArtifacts: boolean;
  agentReportedComplete: boolean;
  deliveredFiles?: string[];
  rootPath?: string;
}

export interface BoundedRepairAttemptRecord {
  attempt: number;
  errorMessage: string;
  filePath?: string;
  line?: number;
  rootCause: string;
  specialistAgentId?: string;
  patchApplied: boolean;
  verificationPassed: boolean;
  remainingErrors: string[];
  blockedReason?: string;
}

export interface BoundedRepairLoopResult {
  resolved: boolean;
  attemptsUsed: number;
  maxAttempts: number;
  stopReason: 'fixed' | 'max_attempts_reached' | 'repeated_failure' | 'protected_path_blocked' | 'patch_failed';
  attempts: BoundedRepairAttemptRecord[];
  rollbackPerformed: boolean;
  rollbackReport?: RollbackVerificationReport;
}

export interface EngineeringExecutionTrace {
  runId: string;
  projectPath: string;
  startedAt: string;
  finishedAt: string;
  totalDurationMs: number;
  blueprintVersion: number | null;
  participatingAgents: string[];
  assignedTasks: PipelineTaskAssignment[];
  proposals: Array<{ agentId: string; agentName: string; summary: string }>;
  decision: {
    status: string;
    winnerAgentId: string | null;
    rationale: string;
    acceptedReasons: string[];
    rejectedReasons: Array<{ agentId: string; reason: string }>;
  } | null;
  modifiedFiles: string[];
  conflicts: string[];
  integration: IntegrationResult | null;
  errors: string[];
  repairs: BoundedRepairLoopResult[];
  testSummary: string | null;
  stageResults: PipelineStageResult[];
  layeredValidation?: LayeredValidationReport;
  lifecycleStates: Record<EngineeringLifecycleFlag, boolean>;
  finalStatus: 'DELIVERY_APPROVED' | 'BLOCKED' | 'FAILED';
  finalReason: string;
}

export interface CoordinatedPipelineInput {
  runId?: string;
  projectPath: string;
  ownerUid?: string;
  goal: string;
  authority?: TechnicalAuthority;
  researchEvidence?: string[];
  proposals?: StructuredDebateProposal[];
  minConsensusConfidence?: number;
  tasks?: PipelineTaskAssignment[];
  stagedPatches?: StagedPatch[];
  patchManager?: StagedPatchManager;
  skipIntegration?: boolean;
  layeredValidation?: LayeredValidationReport;
  buildCheck?: () => Promise<{ ok: boolean; summary: string; errors?: string[] }> | { ok: boolean; summary: string; errors?: string[] };
  testCheck?: () => Promise<{ ok: boolean; summary: string; errors?: string[] }> | { ok: boolean; summary: string; errors?: string[] };
  securityCheck?: () => Promise<{ ok: boolean; summary: string; errors?: string[] }> | { ok: boolean; summary: string; errors?: string[] };
  independentValidationCheck?: () => Promise<{ ok: boolean; summary: string; errors?: string[] }> | { ok: boolean; summary: string; errors?: string[] };
  documentationSummary?: string;
  deploymentClaim?: DeploymentClaim;
  repairs?: BoundedRepairLoopResult[];
}

export async function runBoundedRepairLoop(params: {
  initialError: string;
  rootCause: string;
  filePath?: string;
  line?: number;
  specialistAgentId?: string;
  maxAttempts?: number;
  rollbackSnapshots: RollbackSnapshotInput[];
  rollbackOps: RollbackOperations;
  applyPatch: (attempt: number, lastError: string) => Promise<{ ok: boolean; targetFile?: string; note?: string }> | { ok: boolean; targetFile?: string; note?: string };
  runVerification: (attempt: number) => Promise<{ ok: boolean; errors: string[] }> | { ok: boolean; errors: string[] };
}): Promise<BoundedRepairLoopResult> {
  const maxAttempts = Math.max(1, Math.min(5, params.maxAttempts ?? 2));
  const attempts: BoundedRepairAttemptRecord[] = [];
  let lastError = params.initialError;
  const seenErrorFingerprints = new Set<string>();

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const targetFile = params.filePath;
    if (targetFile) {
      const check = checkProtectedRepairPath(targetFile);
      if (check.blocked) {
        const rollbackReport = executeVerifiedRollback(params.rollbackSnapshots, params.rollbackOps);
        attempts.push({
          attempt,
          errorMessage: lastError,
          filePath: targetFile,
          line: params.line,
          rootCause: params.rootCause,
          specialistAgentId: params.specialistAgentId,
          patchApplied: false,
          verificationPassed: false,
          remainingErrors: [check.reason || 'Archivo protegido'],
          blockedReason: check.reason,
        });
        return {
          resolved: false,
          attemptsUsed: attempt,
          maxAttempts,
          stopReason: 'protected_path_blocked',
          attempts,
          rollbackPerformed: true,
          rollbackReport,
        };
      }
    }

    const patchRes = await params.applyPatch(attempt, lastError);
    if (!patchRes.ok) {
      const rollbackReport = executeVerifiedRollback(params.rollbackSnapshots, params.rollbackOps);
      attempts.push({
        attempt,
        errorMessage: lastError,
        filePath: patchRes.targetFile || targetFile,
        line: params.line,
        rootCause: params.rootCause,
        specialistAgentId: params.specialistAgentId,
        patchApplied: false,
        verificationPassed: false,
        remainingErrors: [patchRes.note || 'No se pudo aplicar el parche mínimo.'],
      });
      return {
        resolved: false,
        attemptsUsed: attempt,
        maxAttempts,
        stopReason: 'patch_failed',
        attempts,
        rollbackPerformed: true,
        rollbackReport,
      };
    }

    const verify = await params.runVerification(attempt);
    if (verify.ok && verify.errors.length === 0) {
      attempts.push({
        attempt,
        errorMessage: lastError,
        filePath: patchRes.targetFile || targetFile,
        line: params.line,
        rootCause: params.rootCause,
        specialistAgentId: params.specialistAgentId,
        patchApplied: true,
        verificationPassed: true,
        remainingErrors: [],
      });
      return {
        resolved: true,
        attemptsUsed: attempt,
        maxAttempts,
        stopReason: 'fixed',
        attempts,
        rollbackPerformed: false,
      };
    }

    const fingerprint = verify.errors.slice().sort().join('||');
    const repeated = seenErrorFingerprints.has(fingerprint);
    seenErrorFingerprints.add(fingerprint);
    lastError = verify.errors[0] || lastError;

    attempts.push({
      attempt,
      errorMessage: lastError,
      filePath: patchRes.targetFile || targetFile,
      line: params.line,
      rootCause: params.rootCause,
      specialistAgentId: params.specialistAgentId,
      patchApplied: true,
      verificationPassed: false,
      remainingErrors: [...verify.errors],
    });

    if (repeated) {
      const rollbackReport = executeVerifiedRollback(params.rollbackSnapshots, params.rollbackOps);
      return {
        resolved: false,
        attemptsUsed: attempt,
        maxAttempts,
        stopReason: 'repeated_failure',
        attempts,
        rollbackPerformed: true,
        rollbackReport,
      };
    }
  }

  const rollbackReport = executeVerifiedRollback(params.rollbackSnapshots, params.rollbackOps);
  return {
    resolved: false,
    attemptsUsed: attempts.length,
    maxAttempts,
    stopReason: 'max_attempts_reached',
    attempts,
    rollbackPerformed: true,
    rollbackReport,
  };
}

export class CoordinatedEngineeringPipeline {
  private readonly consensus: ConsensusEngine;
  private readonly integrator: MandatoryIntegrator;
  private readonly historyStore?: ExecutionHistoryStore;

  constructor(deps: {
    consensus: ConsensusEngine;
    integrator?: MandatoryIntegrator;
    historyStore?: ExecutionHistoryStore;
  }) {
    this.consensus = deps.consensus;
    this.integrator = deps.integrator || new MandatoryIntegrator();
    this.historyStore = deps.historyStore;
  }

  async run(input: CoordinatedPipelineInput): Promise<EngineeringExecutionTrace> {
    const runId = input.runId || `eng-${crypto.randomUUID().slice(0, 8)}`;
    const startedAt = new Date().toISOString();
    const startWall = Date.now();
    const stageResults: PipelineStageResult[] = [];
    const errors: string[] = [];
    const conflicts: string[] = [];
    const tasks = input.tasks || [];
    const proposals = input.proposals || [];
    const patches = input.stagedPatches || (input.patchManager ? input.patchManager.getPatches() : []);
    const existingConflicts = input.patchManager ? input.patchManager.getConflicts() : [];
    for (const c of existingConflicts) conflicts.push(c.reason);

    const participatingAgents = Array.from(
      new Set([
        ...tasks.map((t) => t.agentId),
        ...proposals.map((p) => p.agentId),
        ...patches.map((p) => p.agentId),
      ])
    );

    const lifecycleStates: Record<EngineeringLifecycleFlag, boolean> = {
      AGENT_COMPLETED: false,
      TASK_COMPLETED: false,
      ARTIFACT_CREATED: false,
      INTEGRATION_COMPLETED: false,
      BUILD_PASSED: false,
      TESTS_PASSED: false,
      VALIDATION_PASSED: false,
      DELIVERY_APPROVED: false,
      DEPLOYMENT_CONFIRMED: false,
    };

    let upstreamFailed = false;
    let blockedState = false;
    let debateDecision: StructuredDebateDecision | null = null;
    let integrationResult: IntegrationResult | null = null;
    let testSummary: string | null = null;
    let modifiedFiles: string[] = [];

    const recordStage = (
      stage: MandatoryPipelineStage,
      status: StageOutcomeStatus,
      summary: string,
      durationMs: number,
      evidence: string[] = [],
      stageErrors: string[] = []
    ) => {
      stageResults.push({ stage, status, summary, durationMs, evidence, errors: stageErrors });
      if (stageErrors.length > 0) errors.push(...stageErrors);
      if (CRITICAL_PIPELINE_STAGES.has(stage) && (status === 'FAILED' || status === 'BLOCKED')) {
        upstreamFailed = true;
        if (status === 'BLOCKED') blockedState = true;
      }
    };

    const skipBecauseUpstream = (stage: MandatoryPipelineStage) => {
      recordStage(
        stage,
        'SKIPPED_UPSTREAM_FAILED',
        `Etapa omitida porque una etapa crítica anterior falló o quedó bloqueada.`,
        0
      );
    };

    // 1. PLAN
    {
      const t0 = Date.now();
      if (!input.goal || !input.goal.trim()) {
        recordStage('PLAN', 'FAILED', 'Objetivo técnico vacío.', Date.now() - t0, [], ['Se requiere un objetivo técnico claro.']);
        upstreamFailed = true;
      } else {
        recordStage('PLAN', 'PASSED', `Plan inicial fijado: ${input.goal.slice(0, 120)}`, Date.now() - t0, [
          `Agentes involucrados: ${participatingAgents.length}`,
          `Tareas planificadas: ${tasks.length}`,
        ]);
      }
    }

    // 2. ARCHITECTURE
    {
      const t0 = Date.now();
      if (upstreamFailed) {
        skipBecauseUpstream('ARCHITECTURE');
      } else if (input.authority) {
        const bp = input.authority.getBlueprint();
        const ctxErrors: string[] = [];
        for (const task of tasks) {
          if (task.rootPath) {
            const check = input.authority.validateAgentContext({
              agentId: task.agentId,
              rootPath: task.rootPath,
            });
            if (!check.valid) ctxErrors.push(...check.reasons);
          }
        }
        if (ctxErrors.length > 0) {
          conflicts.push(...ctxErrors);
          recordStage(
            'ARCHITECTURE',
            'BLOCKED',
            `Desalineación arquitectónica detectada (${ctxErrors.length} violación/es).`,
            Date.now() - t0,
            [`Blueprint v${bp.version}`],
            ctxErrors
          );
        } else {
          recordStage(
            'ARCHITECTURE',
            'PASSED',
            `Autoridad Técnica Central v${bp.version} verificada (${bp.language}, ${bp.packageManager}).`,
            Date.now() - t0,
            [`Raíz: ${bp.rootPath}`, `Decisiones aprobadas: ${bp.approvedDecisions.length}`]
          );
        }
      } else {
        recordStage('ARCHITECTURE', 'PASSED', 'Arquitectura base sin blueprint externo explícito.', Date.now() - t0);
      }
    }

    // 3. RESEARCH
    {
      const t0 = Date.now();
      if (upstreamFailed) {
        skipBecauseUpstream('RESEARCH');
      } else {
        const ev = input.researchEvidence || [];
        recordStage(
          'RESEARCH',
          'PASSED',
          `Evidencia técnica recopilada (${ev.length} elemento/s).`,
          Date.now() - t0,
          ev.slice(0, 8)
        );
      }
    }

    // 4. DEBATE
    {
      const t0 = Date.now();
      if (upstreamFailed) {
        skipBecauseUpstream('DEBATE');
      } else if (proposals.length > 0) {
        debateDecision = this.consensus.evaluateStructuredDebate(proposals, {
          runId,
          blueprint: input.authority?.getBlueprint(),
          minConfidenceToProceed: input.minConsensusConfidence,
        });
        if (debateDecision.blocked) {
          recordStage(
            'DEBATE',
            'BLOCKED',
            debateDecision.decisionRationale,
            Date.now() - t0,
            debateDecision.acceptedReasons,
            debateDecision.incompatibilities.length > 0
              ? debateDecision.incompatibilities
              : [debateDecision.decisionRationale]
          );
        } else {
          recordStage(
            'DEBATE',
            'PASSED',
            debateDecision.decisionRationale,
            Date.now() - t0,
            debateDecision.acceptedReasons
          );
        }
      } else {
        recordStage('DEBATE', 'PASSED', 'Sin debate multiagente requerido para esta ejecución.', Date.now() - t0);
      }
    }

    // 5. DECISION
    {
      const t0 = Date.now();
      if (upstreamFailed) {
        skipBecauseUpstream('DECISION');
      } else if (debateDecision && debateDecision.blocked) {
        recordStage('DECISION', 'BLOCKED', 'No existe consenso válido para aprobar una decisión técnica.', Date.now() - t0, [], [debateDecision.decisionRationale]);
      } else {
        const winner = debateDecision?.winnerAgentId || 'central_coordinator';
        recordStage(
          'DECISION',
          'PASSED',
          `Dirección técnica única fijada (referente: ${winner}).`,
          Date.now() - t0,
          debateDecision ? debateDecision.acceptedReasons : ['Plan compatible con la autoridad técnica.']
        );
      }
    }

    // 6. TASK_DISTRIBUTION
    {
      const t0 = Date.now();
      if (upstreamFailed) {
        skipBecauseUpstream('TASK_DISTRIBUTION');
      } else {
        recordStage(
          'TASK_DISTRIBUTION',
          'PASSED',
          `${tasks.length} tarea(s) acotada(s) distribuida(s) con rutas autorizadas.`,
          Date.now() - t0,
          tasks.map((t) => `${t.agentId} → ${t.taskId} [${t.authorizedPaths.join(', ') || 'lectura/análisis'}]`)
        );
      }
    }

    // 7. IMPLEMENTATION
    {
      const t0 = Date.now();
      if (upstreamFailed) {
        skipBecauseUpstream('IMPLEMENTATION');
      } else {
        const deliveryErrors: string[] = [];
        let allAgentsReportedComplete = tasks.length > 0;
        let allTasksCompleted = true;
        let anyArtifactCreated = patches.length > 0;

        for (const task of tasks) {
          const taskPatches = patches.filter((p) => p.taskId === task.taskId);
          const check = verifyAgentTaskDelivery({
            agentId: task.agentId,
            taskId: task.taskId,
            expectsCodeArtifacts: task.expectsCodeArtifacts,
            agentReportedComplete: task.agentReportedComplete,
            stagedPatches: taskPatches,
            deliveredFiles: task.deliveredFiles,
            projectPath: task.rootPath || input.projectPath,
          });
          if (!check.agentCompleted) allAgentsReportedComplete = false;
          if (!check.taskCompleted) allTasksCompleted = false;
          if (check.artifactCreated) anyArtifactCreated = true;
          if (check.status === 'FAILED') deliveryErrors.push(check.reason);
        }

        lifecycleStates.AGENT_COMPLETED = allAgentsReportedComplete || (tasks.length === 0 && patches.length > 0);
        lifecycleStates.TASK_COMPLETED = allTasksCompleted && deliveryErrors.length === 0;
        lifecycleStates.ARTIFACT_CREATED = anyArtifactCreated;

        if (deliveryErrors.length > 0) {
          recordStage(
            'IMPLEMENTATION',
            'FAILED',
            `Implementación incompleta o no verificada: ${deliveryErrors.length} tarea(s) fallida(s).`,
            Date.now() - t0,
            [],
            deliveryErrors
          );
        } else {
          recordStage(
            'IMPLEMENTATION',
            'PASSED',
            `Implementación entregada (${patches.length} parche(s) aislado(s)).`,
            Date.now() - t0,
            patches.map((p) => `${p.agentId}: ${p.action} ${p.filePath}`)
          );
        }
      }
    }

    // 8. INTEGRATION (mandatory when patches exist, conflicts occurred, OR delivered files/project manifest exist on disk)
    {
      const t0 = Date.now();
      const hasDeliveredFilesOnDisk = tasks.some((t) => (t.deliveredFiles?.length || 0) > 0);
      const hasProjectPackageManifest =
        Boolean(input.projectPath) &&
        fs.existsSync(input.projectPath) &&
        fs.existsSync(path.join(input.projectPath, 'package.json')) &&
        path.resolve(input.projectPath) !== path.resolve(process.cwd());
      if (upstreamFailed) {
        skipBecauseUpstream('INTEGRATION');
      } else if (
        existingConflicts.length > 0 ||
        patches.length > 0 ||
        input.skipIntegration ||
        hasDeliveredFilesOnDisk ||
        hasProjectPackageManifest
      ) {
        integrationResult = this.integrator.integrate({
          projectPath: input.projectPath,
          patches,
          skipped: input.skipIntegration,
          authority: input.authority,
          existingConflicts,
          applyToDisk: patches.length > 0,
        });
        if (integrationResult.conflicts.length > 0) {
          conflicts.push(...integrationResult.conflicts);
        }
        if (integrationResult.integrated) {
          lifecycleStates.INTEGRATION_COMPLETED = true;
          modifiedFiles = [...integrationResult.appliedFiles];
          recordStage('INTEGRATION', 'PASSED', integrationResult.reason, Date.now() - t0, integrationResult.appliedFiles);
        } else {
          const st: StageOutcomeStatus = integrationResult.status === 'BLOCKED' ? 'BLOCKED' : 'FAILED';
          recordStage(
            'INTEGRATION',
            st,
            integrationResult.reason,
            Date.now() - t0,
            [],
            [
              integrationResult.reason,
              ...integrationResult.conflicts,
              ...integrationResult.architectureConflicts,
              ...integrationResult.issues.map((i) => `${i.fromFile}: ${i.importSpecifier} (${i.reason})`),
              ...integrationResult.undeclaredDependencies.map((d) => `${d.fromFile}: dependencia no declarada ${d.packageName}`),
            ]
          );
        }
      } else {
        lifecycleStates.INTEGRATION_COMPLETED = true;
        recordStage('INTEGRATION', 'PASSED', 'Sin parches ni archivos de proyecto pendientes por integrar.', Date.now() - t0);
      }
    }

    // 9. BUILD
    {
      const t0 = Date.now();
      if (upstreamFailed) {
        skipBecauseUpstream('BUILD');
      } else if (input.buildCheck) {
        const res = await input.buildCheck();
        if (res.ok) {
          lifecycleStates.BUILD_PASSED = true;
          recordStage('BUILD', 'PASSED', res.summary, Date.now() - t0, [res.summary]);
        } else {
          recordStage('BUILD', 'FAILED', res.summary, Date.now() - t0, [], res.errors && res.errors.length > 0 ? res.errors : [res.summary]);
        }
      } else {
        recordStage('BUILD', 'BLOCKED', 'Falta verificación real de build; no se puede simular BUILD_PASSED.', Date.now() - t0, [], ['Verificador de build no proporcionado.']);
      }
    }

    // 10. TEST
    {
      const t0 = Date.now();
      if (upstreamFailed) {
        skipBecauseUpstream('TEST');
      } else if (input.testCheck) {
        const res = await input.testCheck();
        testSummary = res.summary;
        if (res.ok) {
          lifecycleStates.TESTS_PASSED = true;
          recordStage('TEST', 'PASSED', res.summary, Date.now() - t0, [res.summary]);
        } else {
          recordStage('TEST', 'FAILED', res.summary, Date.now() - t0, [], res.errors && res.errors.length > 0 ? res.errors : [res.summary]);
        }
      } else {
        recordStage('TEST', 'BLOCKED', 'Falta ejecución real de pruebas; no se puede simular TESTS_PASSED.', Date.now() - t0, [], ['Verificador de pruebas no proporcionado.']);
      }
    }

    // 11. SECURITY_REVIEW
    {
      const t0 = Date.now();
      if (upstreamFailed) {
        skipBecauseUpstream('SECURITY_REVIEW');
      } else if (input.securityCheck) {
        const res = await input.securityCheck();
        if (res.ok) {
          recordStage('SECURITY_REVIEW', 'PASSED', res.summary, Date.now() - t0, [res.summary]);
        } else {
          recordStage('SECURITY_REVIEW', 'FAILED', res.summary, Date.now() - t0, [], res.errors && res.errors.length > 0 ? res.errors : [res.summary]);
        }
      } else {
        recordStage('SECURITY_REVIEW', 'PASSED', 'Política de rutas protegidas aplicada en staging e integración.', Date.now() - t0);
      }
    }

    // 12. INDEPENDENT_VALIDATION
    {
      const t0 = Date.now();
      if (upstreamFailed) {
        skipBecauseUpstream('INDEPENDENT_VALIDATION');
      } else if (input.independentValidationCheck) {
        const res = await input.independentValidationCheck();
        if (res.ok) {
          lifecycleStates.VALIDATION_PASSED = true;
          recordStage('INDEPENDENT_VALIDATION', 'PASSED', res.summary, Date.now() - t0, [res.summary]);
        } else {
          recordStage('INDEPENDENT_VALIDATION', 'FAILED', res.summary, Date.now() - t0, [], res.errors && res.errors.length > 0 ? res.errors : [res.summary]);
        }
      } else if (lifecycleStates.INTEGRATION_COMPLETED && lifecycleStates.BUILD_PASSED && lifecycleStates.TESTS_PASSED) {
        lifecycleStates.VALIDATION_PASSED = true;
        recordStage('INDEPENDENT_VALIDATION', 'PASSED', 'Validación cruzada completada con evidencia de integración, build y pruebas.', Date.now() - t0);
      } else {
        recordStage('INDEPENDENT_VALIDATION', 'BLOCKED', 'Validación independiente bloqueada por falta de evidencia previa.', Date.now() - t0, [], ['Faltan resultados reales previos.']);
      }
    }

    // 13. DOCUMENTATION
    {
      const t0 = Date.now();
      if (upstreamFailed) {
        skipBecauseUpstream('DOCUMENTATION');
      } else {
        recordStage(
          'DOCUMENTATION',
          'PASSED',
          input.documentationSummary || 'Traza técnica, decisiones y evidencia registradas.',
          Date.now() - t0
        );
      }
    }

    // 14. FINAL_DELIVERY (also guards against fake deployment claims)
    let deploymentBlockReason: string | null = null;
    if (input.deploymentClaim && input.deploymentClaim.declared) {
      const depCheck = validateNoFakeDeployment(input.deploymentClaim);
      lifecycleStates.DEPLOYMENT_CONFIRMED = depCheck.confirmed;
      if (!depCheck.confirmed) {
        deploymentBlockReason = depCheck.reason;
      }
    }

    // Enforce layered validation report gate (A..K) when supplied
    const layeredBlockReason =
      input.layeredValidation && !input.layeredValidation.canDeclareCompleted
        ? input.layeredValidation.summary
        : null;

    const canApproveDelivery =
      !upstreamFailed &&
      !deploymentBlockReason &&
      !layeredBlockReason &&
      lifecycleStates.INTEGRATION_COMPLETED &&
      lifecycleStates.BUILD_PASSED &&
      lifecycleStates.TESTS_PASSED &&
      lifecycleStates.VALIDATION_PASSED;

    if (canApproveDelivery) {
      lifecycleStates.DELIVERY_APPROVED = true;
      recordStage('FINAL_DELIVERY', 'PASSED', 'Entrega técnica aprobada con evidencia real en todas las puertas de calidad.', 0);
    } else {
      const reason =
        deploymentBlockReason ||
        layeredBlockReason ||
        errors[0] ||
        'Una o más puertas críticas de calidad no se cumplieron.';
      if (deploymentBlockReason) errors.push(deploymentBlockReason);
      if (layeredBlockReason) errors.push(layeredBlockReason);
      recordStage('FINAL_DELIVERY', blockedState || deploymentBlockReason ? 'BLOCKED' : 'FAILED', reason, 0, [], [reason]);
    }

    const finishedAt = new Date().toISOString();
    const totalDurationMs = Date.now() - startWall;
    const finalStatus: EngineeringExecutionTrace['finalStatus'] = canApproveDelivery
      ? 'DELIVERY_APPROVED'
      : blockedState || deploymentBlockReason
        ? 'BLOCKED'
        : 'FAILED';

    const trace: EngineeringExecutionTrace = {
      runId,
      projectPath: input.projectPath,
      startedAt,
      finishedAt,
      totalDurationMs,
      blueprintVersion: input.authority?.getBlueprint().version ?? null,
      participatingAgents,
      assignedTasks: tasks,
      proposals: proposals.map((p) => ({
        agentId: p.agentId,
        agentName: p.agentName,
        summary: p.solution || p.diagnosis,
      })),
      decision: debateDecision
        ? {
            status: debateDecision.status,
            winnerAgentId: debateDecision.winnerAgentId,
            rationale: debateDecision.decisionRationale,
            acceptedReasons: debateDecision.acceptedReasons,
            rejectedReasons: debateDecision.rejectedProposals.map((r) => ({
              agentId: r.agentId,
              reason: r.reason,
            })),
          }
        : null,
      modifiedFiles,
      conflicts,
      integration: integrationResult,
      errors,
      repairs: input.repairs || [],
      testSummary,
      stageResults,
      layeredValidation: input.layeredValidation,
      lifecycleStates,
      finalStatus,
      finalReason:
        finalStatus === 'DELIVERY_APPROVED'
          ? 'Pipeline de 14 etapas completado y verificado.'
          : errors[0] || 'Entrega no aprobada por fallos o bloqueos en etapas críticas.',
    };

    if (this.historyStore) {
      this.historyStore.record({
        ownerUid: input.ownerUid || 'local',
        source: 'engineering',
        runId,
        agentId: 'coordinated_pipeline',
        agentName: 'CoordinatedEngineeringPipeline',
        operation: '14-stage-pipeline',
        stage: finalStatus,
        projectPath: input.projectPath,
        providerName: 'minato-core',
        modelId: `coordinator-v${MINATO_VERSION}`,
        status:
          finalStatus === 'DELIVERY_APPROVED'
            ? 'completed'
            : finalStatus === 'BLOCKED'
              ? 'blocked'
              : 'failed',
        durationMs: totalDurationMs,
        recovered: false,
        finalError: finalStatus === 'DELIVERY_APPROVED' ? undefined : trace.finalReason,
        recoverySummary: trace.finalReason,
      });
    }

    return trace;
  }
}
