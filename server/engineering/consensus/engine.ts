import crypto from 'node:crypto';
import {
  detectTechnologyConflicts,
  type ArchitectureBlueprint,
} from '../coordination/authority.ts';
import type {
  ConsensusEvaluation,
  ConsensusProposalInput,
  ConsensusStatus,
} from '../types.ts';

export interface StructuredDebateProposal extends ConsensusProposalInput {
  id?: string;
  problem: string;
  solution: string;
  requiredDependencies?: string[];
  architecturalCompatibility?: 'compatible' | 'partial' | 'incompatible';
  risks?: string[];
  verificationTests?: string[];
  pros?: string[];
  cons?: string[];
}

export interface StructuredDebateDecision {
  id: string;
  timestamp: string;
  status: ConsensusStatus | 'Blocked';
  blocked: boolean;
  winnerProposalId: string | null;
  winnerAgentId: string | null;
  winnerSummary: string;
  decisionRationale: string;
  incompatibilities: string[];
  acceptedReasons: string[];
  rejectedProposals: Array<{
    proposalId: string;
    agentId: string;
    reason: string;
  }>;
  evaluation: ConsensusEvaluation;
  requiresArchitectReview: boolean;
}

function tokenize(text: string): Set<string> {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9_./-]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3)
  );
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const item of a) {
    if (b.has(item)) overlap += 1;
  }
  const union = a.size + b.size - overlap;
  return union > 0 ? overlap / union : 0;
}

const OPPOSING_ACTION_PAIRS: Array<[RegExp, RegExp, string]> = [
  [/\b(?:delete|remove|drop|eliminar)\b/i, /\b(?:create|add|keep|preserve|crear|mantener)\b/i, 'eliminar vs crear/mantener'],
  [/\b(?:rollback|revert|revertir)\b/i, /\b(?:apply|deploy|merge|aplicar|desplegar)\b/i, 'revertir vs aplicar/desplegar'],
  [/\b(?:enable|allow|habilitar)\b/i, /\b(?:disable|block|deny|deshabilitar|bloquear)\b/i, 'habilitar vs bloquear'],
];

function checkProposalAgainstBlueprint(
  p: ConsensusProposalInput,
  blueprint?: ArchitectureBlueprint
): string[] {
  if (!blueprint) return [];
  const violations: string[] = [];
  const fullText = `${p.diagnosis} ${p.rootCause} ${p.proposedActions.join(' ')}`;
  for (const decision of blueprint.approvedDecisions) {
    for (const alt of decision.forbiddenAlternatives) {
      const escaped = alt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(fullText)) {
        violations.push(
          `${p.agentName} propone "${alt}", incompatible con decisión aprobada "${decision.topic}: ${decision.chosenTechnology}".`
        );
      }
    }
  }
  return violations;
}

export class ConsensusEngine {
  evaluate(
    proposals: ConsensusProposalInput[],
    options?: { runId?: string; blueprint?: ArchitectureBlueprint }
  ): ConsensusEvaluation {
    const id = `cons-${crypto.randomUUID().slice(0, 8)}`;
    const timestamp = new Date().toISOString();

    if (!Array.isArray(proposals) || proposals.length === 0) {
      return {
        id,
        runId: options?.runId,
        timestamp,
        status: 'Insufficient Evidence',
        agreementScore: 0,
        evidenceScore: 0,
        independenceScore: 0,
        weightedConfidence: 0,
        riskScore: 0,
        winningSummary: 'No se recibieron propuestas para evaluar consenso.',
        agreedFiles: [],
        agreedActions: [],
        contradictions: [],
        missingEvidence: ['Se requiere al menos una propuesta con diagnóstico y evidencia verificable.'],
        requiresHumanReview: true,
        reason: 'Cero propuestas disponibles; imposible emitir consenso.',
        participantCount: 0,
        independentModelCount: 0,
        independentProviders: 0,
      };
    }

    const independentModels = new Set(
      proposals.map(
        (p) => `${p.providerName || 'unknown'}::${p.modelId || 'unknown'}`
      )
    );
    const independentModelCount = independentModels.size;
    const independenceScore =
      proposals.length === 1
        ? 0.35
        : Math.min(1, independentModelCount / Math.max(2, proposals.length));

    // Evidence quality score per proposal
    const missingEvidence: string[] = [];
    const proposalEvidenceScores = proposals.map((p) => {
      let score = 0;
      if (p.evidence.length > 0) score += 0.35;
      if (p.evidence.length >= 2) score += 0.15;
      if (p.affectedFiles.length > 0) score += 0.15;
      if (p.requiredTests.length > 0) score += 0.15;
      if (p.testVerified === true) score += 0.2;
      if (p.testVerified === false) score -= 0.25;
      if (p.evidence.length === 0) {
        missingEvidence.push(`${p.agentName} (${p.modelId || 'modelo'}): sin citas ni evidencia concreta.`);
      }
      return Math.max(0, Math.min(1, score));
    });
    const evidenceScore = Number(
      (
        proposalEvidenceScores.reduce((acc, s) => acc + s, 0) /
        proposalEvidenceScores.length
      ).toFixed(3)
    );

    // Pairwise similarity, semantic technology conflicts, and contradiction checks
    const contradictions: string[] = [];
    let pairCount = 0;
    let totalPairSimilarity = 0;

    for (let i = 0; i < proposals.length; i++) {
      for (let j = i + 1; j < proposals.length; j++) {
        const a = proposals[i];
        const b = proposals[j];
        pairCount += 1;

        const causeSim = jaccardSimilarity(
          tokenize(`${a.rootCause} ${a.diagnosis}`),
          tokenize(`${b.rootCause} ${b.diagnosis}`)
        );
        const filesSim = jaccardSimilarity(
          new Set(a.affectedFiles.map((f) => f.trim())),
          new Set(b.affectedFiles.map((f) => f.trim()))
        );
        const actionsSim = jaccardSimilarity(
          tokenize(a.proposedActions.join(' ')),
          tokenize(b.proposedActions.join(' '))
        );
        const pairSim = causeSim * 0.45 + filesSim * 0.3 + actionsSim * 0.25;
        totalPairSimilarity += pairSim;

        const textA = `${a.diagnosis} ${a.rootCause} ${a.proposedActions.join(' ')}`;
        const textB = `${b.diagnosis} ${b.rootCause} ${b.proposedActions.join(' ')}`;
        for (const [reA, reB, label] of OPPOSING_ACTION_PAIRS) {
          if ((reA.test(textA) && reB.test(textB)) || (reB.test(textA) && reA.test(textB))) {
            contradictions.push(
              `Contradicción entre ${a.agentName} y ${b.agentName}: postura opuesta (${label}).`
            );
          }
        }
        const techConflicts = detectTechnologyConflicts(textA, textB);
        for (const tc of techConflicts) {
          contradictions.push(
            `Conflicto arquitectónico (${tc.topic}) entre ${a.agentName} (${tc.techA}) y ${b.agentName} (${tc.techB}).`
          );
        }
        if (Math.abs(a.riskScore - b.riskScore) >= 5) {
          contradictions.push(
            `Divergencia severa de riesgo entre ${a.agentName} (${a.riskScore}/10) y ${b.agentName} (${b.riskScore}/10).`
          );
        }
      }
    }

    // Blueprint compatibility check (approved architecture always beats popularity)
    const blueprintViolationsByIdx = proposals.map((p) =>
      checkProposalAgainstBlueprint(p, options?.blueprint)
    );
    for (const vList of blueprintViolationsByIdx) {
      for (const v of vList) contradictions.push(v);
    }

    const avgPairSimilarity = pairCount > 0 ? totalPairSimilarity / pairCount : 1;
    const agreementScore = Number(
      Math.max(
        0,
        Math.min(1, avgPairSimilarity - contradictions.length * 0.18)
      ).toFixed(3)
    );

    // Count agreed files & actions only among architecturally compatible proposals
    const compatibleProposals = proposals.filter((_, idx) => blueprintViolationsByIdx[idx].length === 0);
    const votingPool = compatibleProposals.length > 0 ? compatibleProposals : proposals;
    const quorum = Math.max(1, Math.ceil(votingPool.length / 2));
    const fileVotes = new Map<string, number>();
    const actionVotes = new Map<string, number>();
    for (const p of votingPool) {
      for (const f of new Set(p.affectedFiles.map((x) => x.trim()).filter(Boolean))) {
        fileVotes.set(f, (fileVotes.get(f) || 0) + 1);
      }
      for (const act of new Set(p.proposedActions.map((x) => x.trim()).filter(Boolean))) {
        actionVotes.set(act, (actionVotes.get(act) || 0) + 1);
      }
    }
    const agreedFiles = Array.from(fileVotes.entries())
      .filter(([, count]) => count >= quorum)
      .map(([file]) => file);
    const agreedActions = Array.from(actionVotes.entries())
      .filter(([, count]) => count >= quorum)
      .map(([act]) => act);

    // Technical merit ranking (NOT simple voting): architectural compatibility + evidence + tests - risk
    const ranked = [...proposals].sort((a, b) => {
      const idxA = proposals.indexOf(a);
      const idxB = proposals.indexOf(b);
      const scoreProposal = (p: ConsensusProposalInput, idx: number) => {
        const hist = p.historicalPrecision ?? 0.65;
        const ev = proposalEvidenceScores[idx] ?? 0.3;
        const testBonus = p.testVerified === true ? 0.25 : p.testVerified === false ? -0.35 : 0;
        const riskPenalty = p.riskScore * 0.04;
        const compatPenalty = blueprintViolationsByIdx[idx].length > 0 ? -1.5 : 0;
        return p.confidence * 0.3 + hist * 0.2 + ev * 0.5 + testBonus - riskPenalty + compatPenalty;
      };
      return scoreProposal(b, idxB) - scoreProposal(a, idxA);
    });

    const winner = ranked[0];
    const avgRisk =
      proposals.reduce((acc, p) => acc + p.riskScore, 0) / proposals.length;
    const anyFailedTest = proposals.some((p) => p.testVerified === false);
    const allIncompatible = Boolean(options?.blueprint) && compatibleProposals.length === 0;

    let status: ConsensusStatus;
    let reason: string;
    let requiresHumanReview = false;

    if (allIncompatible) {
      status = 'Disagreement';
      reason = 'Ninguna propuesta cumple con las decisiones arquitectónicas aprobadas; se requiere revisión del Arquitecto Principal.';
      requiresHumanReview = true;
    } else if (evidenceScore < 0.35 && !winner.testVerified) {
      status = 'Insufficient Evidence';
      reason = `Evidencia insuficiente (${Math.round(evidenceScore * 100)}%) para validar la solución propuesta sin pruebas ni referencias verificables.`;
      requiresHumanReview = true;
    } else if (avgRisk >= 7 || anyFailedTest) {
      status = 'Escalated';
      reason = anyFailedTest
        ? 'Al menos una verificación o prueba falló; se escala para revisión humana antes de aplicar.'
        : `Nivel de riesgo promedio elevado (${avgRisk.toFixed(1)}/10); requiere aprobación explícita.`;
      requiresHumanReview = true;
    } else if (contradictions.length > 0 && agreementScore < 0.45) {
      status = 'Disagreement';
      reason = `Desacuerdo sustancial entre participantes (${contradictions.length} contradicción(es), acuerdo ${Math.round(agreementScore * 100)}%).`;
      requiresHumanReview = true;
    } else if (
      proposals.length >= 2 &&
      independentModelCount >= 2 &&
      agreementScore >= 0.65 &&
      evidenceScore >= 0.5 &&
      contradictions.length === 0
    ) {
      status = 'Consensus Reached';
      reason = `Consenso alcanzado entre ${independentModelCount} modelos independientes con acuerdo ${Math.round(agreementScore * 100)}% y evidencia ${Math.round(evidenceScore * 100)}%.`;
    } else if (
      proposals.length === 1 &&
      (winner.testVerified === true || evidenceScore >= 0.65)
    ) {
      status = 'Partial Consensus';
      reason =
        'Únicamente participó 1 modelo/agente: propuesta respaldada por evidencia local, pero sin contraste independiente multi-modelo.';
      requiresHumanReview = avgRisk >= 4;
    } else {
      status = 'Partial Consensus';
      reason = `Consenso parcial (acuerdo ${Math.round(agreementScore * 100)}%, modelos independientes ${independentModelCount}, contradicciones ${contradictions.length}).`;
      requiresHumanReview = contradictions.length > 0 || avgRisk >= 5;
    }

    const independentProviders = new Set(
      proposals.map((p) => p.providerName || 'unknown')
    ).size;
    const weightedConfidence = Number(
      (
        proposals.reduce((acc, p) => acc + p.confidence, 0) / proposals.length
      ).toFixed(3)
    );

    return {
      id,
      runId: options?.runId,
      timestamp,
      status,
      agreementScore,
      evidenceScore,
      independenceScore: Number(independenceScore.toFixed(3)),
      weightedConfidence,
      riskScore: Number(Math.min(1, Math.max(0, avgRisk / 10)).toFixed(3)),
      winningSummary: winner.diagnosis || winner.rootCause || 'Sin resumen',
      agreedFiles: agreedFiles.length > 0 ? agreedFiles : winner.affectedFiles,
      agreedActions: agreedActions.length > 0 ? agreedActions : winner.proposedActions,
      contradictions,
      missingEvidence,
      requiresHumanReview,
      reason,
      participantCount: proposals.length,
      independentModelCount,
      independentProviders,
    };
  }

  /**
   * Conducts a full structured technical debate against an optional ArchitectureBlueprint.
   * Never lets an architecturally incompatible proposal win by simple vote count,
   * and returns blocked=true when consensus/evidence is insufficient.
   */
  evaluateStructuredDebate(
    proposals: StructuredDebateProposal[],
    options?: {
      runId?: string;
      blueprint?: ArchitectureBlueprint;
      minConfidenceToProceed?: number;
    }
  ): StructuredDebateDecision {
    const id = `debate-${crypto.randomUUID().slice(0, 8)}`;
    const timestamp = new Date().toISOString();
    const evaluation = this.evaluate(proposals, {
      runId: options?.runId,
      blueprint: options?.blueprint,
    });

    const minConfidence = options?.minConfidenceToProceed ?? 0.55;
    const scored = proposals.map((p, idx) => {
      const pid = p.id || `prop-${idx + 1}`;
      const bpViolations = checkProposalAgainstBlueprint(p, options?.blueprint);
      const isIncompatible =
        p.architecturalCompatibility === 'incompatible' || bpViolations.length > 0;
      const evidenceScore = Math.min(1, (p.evidence.length * 0.25) + ((p.verificationTests?.length || 0) * 0.15) + (p.testVerified === true ? 0.3 : 0));
      const merit =
        (isIncompatible ? -10 : 0) +
        evidenceScore * 0.45 +
        p.confidence * 0.3 +
        (p.historicalPrecision ?? 0.65) * 0.2 -
        p.riskScore * 0.04;
      return { p, pid, bpViolations, isIncompatible, merit, evidenceScore };
    });

    scored.sort((a, b) => b.merit - a.merit);
    const compatible = scored.filter((s) => !s.isIncompatible);
    const top = compatible[0];
    const incompatibilities = [
      ...evaluation.contradictions,
      ...scored
        .filter((s) => s.isIncompatible && s.bpViolations.length === 0)
        .map((s) => `${s.p.agentName} marcó su propuesta "${s.p.solution}" como incompatible con la arquitectura.`),
    ];

    const blocked =
      proposals.length === 0 ||
      compatible.length === 0 ||
      evaluation.status === 'Insufficient Evidence' ||
      (evaluation.status === 'Disagreement' && !options?.blueprint) ||
      Boolean(top && top.p.confidence < minConfidence && !top.p.testVerified && evaluation.evidenceScore < 0.5);

    if (blocked || !top) {
      return {
        id,
        timestamp,
        status: 'Blocked',
        blocked: true,
        winnerProposalId: null,
        winnerAgentId: null,
        winnerSummary: 'Debate bloqueado: sin consenso suficiente o sin solución compatible y segura.',
        decisionRationale:
          compatible.length === 0
            ? 'Todas las propuestas son incompatibles con la arquitectura aprobada.'
            : evaluation.reason,
        incompatibilities: Array.from(new Set(incompatibilities)),
        acceptedReasons: [],
        rejectedProposals: scored.map((s) => ({
          proposalId: s.pid,
          agentId: s.p.agentId,
          reason: s.isIncompatible
            ? s.bpViolations.join(' ') || 'Incompatible con la arquitectura aprobada.'
            : 'Bloqueada por evidencia o consenso insuficiente.',
        })),
        evaluation,
        requiresArchitectReview: true,
      };
    }

    const acceptedReasons = [
      `Compatible con la arquitectura vigente${options?.blueprint ? ` (v${options.blueprint.version})` : ''}.`,
      `Respaldada por ${top.p.evidence.length} evidencia(s) y ${(top.p.verificationTests || top.p.requiredTests || []).length} prueba(s).`,
      `Confianza técnica ${Math.round(top.p.confidence * 100)}% con riesgo ${top.p.riskScore}/10.`,
    ];

    return {
      id,
      timestamp,
      status: evaluation.status,
      blocked: false,
      winnerProposalId: top.pid,
      winnerAgentId: top.p.agentId,
      winnerSummary: top.p.solution || top.p.diagnosis,
      decisionRationale: `Seleccionada propuesta de ${top.p.agentName} por mérito técnico y compatibilidad arquitectónica (no por mayoría simple).`,
      incompatibilities: Array.from(new Set(incompatibilities)),
      acceptedReasons,
      rejectedProposals: scored
        .filter((s) => s.pid !== top.pid)
        .map((s) => ({
          proposalId: s.pid,
          agentId: s.p.agentId,
          reason: s.isIncompatible
            ? s.bpViolations.join(' ') || 'Incompatible con la arquitectura aprobada.'
            : `Menor mérito técnico/evidencia frente a la propuesta seleccionada de ${top.p.agentName}.`,
        })),
      evaluation,
      requiresArchitectReview: evaluation.requiresHumanReview || incompatibilities.length > 0,
    };
  }
}
