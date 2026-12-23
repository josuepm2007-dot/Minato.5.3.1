import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type EngineeringAuthorityRole =
  | 'principal_architect'
  | 'coordinator'
  | 'researcher'
  | 'developer'
  | 'specialist'
  | 'integrator'
  | 'qa_tester'
  | 'security_auditor'
  | 'independent_validator'
  | 'supervisor';

export interface ModuleContractSpec {
  modulePath: string;
  exports: string[];
  description?: string;
}

export interface ApprovedArchitecturalDecision {
  id: string;
  topic: string;
  chosenTechnology: string;
  forbiddenAlternatives: string[];
  rationale: string;
  approvedBy: string;
  approvedAt: string;
  version: number;
}

export interface ArchitectureBlueprint {
  id: string;
  version: number;
  rootPath: string;
  language: string;
  technologies: string[];
  frameworks: Array<{ name: string; version?: string }>;
  directoryStructure: string[];
  entryPoint?: string;
  frontendStructure?: string;
  backendStructure?: string;
  persistence?: string;
  apiContracts?: string[];
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun';
  lockfile: string;
  authorizedDependencies: Record<string, string>;
  authorizedDevDependencies: Record<string, string>;
  moduleContracts: ModuleContractSpec[];
  conventions: string[];
  securityConstraints: string[];
  functionalGoals: string[];
  acceptanceCriteria: string[];
  approvedDecisions: ApprovedArchitecturalDecision[];
  updatedAt: string;
}

export interface ArchitecturalChangeProposal {
  id: string;
  proposedByAgentId: string;
  proposedByRole: string;
  problem: string;
  solution: string;
  topic: string;
  proposedTechnology: string;
  replacesTechnology?: string;
  affectedFiles: string[];
  requiredDependencies: string[];
  compatibilityNote: string;
  risks: string[];
  evidence: string[];
  verificationTests: string[];
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reviewedBy?: string;
  reviewRationale?: string;
  notifiedAgentIds?: string[];
  createdAt: string;
  reviewedAt?: string;
}

export interface DependencyApprovalRequest {
  id: string;
  requestedByAgentId: string;
  packageName: string;
  version: string;
  kind: 'runtime' | 'dev';
  justification: string;
  checkedExistingAlternatives: string[];
  isStubWorkaround?: boolean;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reviewedBy?: string;
  reviewReason?: string;
  createdAt: string;
}

export interface AgentContextValidationResult {
  valid: boolean;
  reasons: string[];
  blueprintVersion: number;
}

const KNOWN_TECH_CONFLICT_GROUPS: Array<{ topic: string; members: RegExp[] }> = [
  {
    topic: 'database',
    members: [/\bsqlite\b/i, /\bpostgres(?:ql)?\b/i, /\bmysql\b/i, /\bmariadb\b/i, /\bmongodb\b/i, /\bfirestore\b/i],
  },
  {
    topic: 'api_style',
    members: [/\brest(?:\s+api)?\b/i, /\bgraphql\b/i, /\bgrpc\b/i],
  },
  {
    topic: 'http_framework',
    members: [/\bexpress\b/i, /\bfastify\b/i, /\bkoa\b/i, /\bnestjs\b/i, /\bhono\b/i],
  },
  {
    topic: 'package_manager',
    members: [/\bnpm\b/i, /\byarn\b/i, /\bpnpm\b/i, /\bbun\b/i],
  },
  {
    topic: 'language',
    members: [/\btypescript\b/i, /\bplain\s+javascript\b/i],
  },
];

export function detectTechnologyConflicts(
  textA: string,
  textB: string
): Array<{ topic: string; techA: string; techB: string }> {
  const conflicts: Array<{ topic: string; techA: string; techB: string }> = [];
  for (const group of KNOWN_TECH_CONFLICT_GROUPS) {
    const matchesA = group.members.map((rx) => textA.match(rx)?.[0]).filter((v): v is string => Boolean(v));
    const matchesB = group.members.map((rx) => textB.match(rx)?.[0]).filter((v): v is string => Boolean(v));
    for (const mA of matchesA) {
      for (const mB of matchesB) {
        const normA = mA.toLowerCase().replace(/^postgres$/, 'postgresql');
        const normB = mB.toLowerCase().replace(/^postgres$/, 'postgresql');
        if (normA !== normB) {
          const exists = conflicts.some(
            (c) =>
              c.topic === group.topic &&
              ((c.techA.toLowerCase() === normA && c.techB.toLowerCase() === normB) ||
                (c.techA.toLowerCase() === normB && c.techB.toLowerCase() === normA))
          );
          if (!exists) {
            conflicts.push({ topic: group.topic, techA: normA, techB: normB });
          }
        }
      }
    }
  }
  return conflicts;
}

export class TechnicalAuthority {
  private blueprint: ArchitectureBlueprint;
  private proposals: ArchitecturalChangeProposal[] = [];
  private dependencyRequests: DependencyApprovalRequest[] = [];
  private auditTrail: Array<{ timestamp: string; event: string; actor: string; detail: string }> = [];
  private agentSyncedVersions = new Map<string, number>();

  constructor(initial: Omit<ArchitectureBlueprint, 'id' | 'version' | 'updatedAt'> & { id?: string; version?: number }) {
    this.blueprint = {
      ...initial,
      id: initial.id || `arch-${crypto.randomUUID().slice(0, 8)}`,
      version: initial.version ?? 1,
      rootPath: path.resolve(initial.rootPath),
      authorizedDependencies: { ...initial.authorizedDependencies },
      authorizedDevDependencies: { ...initial.authorizedDevDependencies },
      moduleContracts: initial.moduleContracts.map((c) => ({ ...c, exports: [...c.exports] })),
      approvedDecisions: initial.approvedDecisions.map((d) => ({
        ...d,
        forbiddenAlternatives: [...d.forbiddenAlternatives],
      })),
      updatedAt: new Date().toISOString(),
    };
    this.logEvent('BLUEPRINT_INITIALIZED', 'principal_architect', `Blueprint v${this.blueprint.version} fijado en ${this.blueprint.rootPath}`);
  }

  private logEvent(event: string, actor: string, detail: string): void {
    this.auditTrail.push({ timestamp: new Date().toISOString(), event, actor, detail });
  }

  getBlueprint(): ArchitectureBlueprint {
    return {
      ...this.blueprint,
      technologies: [...this.blueprint.technologies],
      frameworks: this.blueprint.frameworks.map((f) => ({ ...f })),
      directoryStructure: [...this.blueprint.directoryStructure],
      authorizedDependencies: { ...this.blueprint.authorizedDependencies },
      authorizedDevDependencies: { ...this.blueprint.authorizedDevDependencies },
      moduleContracts: this.blueprint.moduleContracts.map((c) => ({ ...c, exports: [...c.exports] })),
      conventions: [...this.blueprint.conventions],
      securityConstraints: [...this.blueprint.securityConstraints],
      functionalGoals: [...this.blueprint.functionalGoals],
      acceptanceCriteria: [...this.blueprint.acceptanceCriteria],
      approvedDecisions: this.blueprint.approvedDecisions.map((d) => ({
        ...d,
        forbiddenAlternatives: [...d.forbiddenAlternatives],
      })),
    };
  }

  buildAgentBriefing(agentId: string): {
    blueprintVersion: number;
    blueprint: ArchitectureBlueprint;
    summaryText: string;
  } {
    this.agentSyncedVersions.set(agentId, this.blueprint.version);
    const bp = this.getBlueprint();
    const decisions = bp.approvedDecisions
      .map((d) => `- [${d.topic}] ${d.chosenTechnology} (prohibido: ${d.forbiddenAlternatives.join(', ') || 'ninguno'})`)
      .join('\n');
    const summaryText = [
      `AUTORIDAD TÉCNICA CENTRAL (v${bp.version})`,
      `Raíz autorizada: ${bp.rootPath}`,
      `Lenguaje/Stack: ${bp.language} | ${bp.technologies.join(', ')}`,
      `Gestor de paquetes: ${bp.packageManager} (lockfile: ${bp.lockfile})`,
      `Dependencias runtime autorizadas: ${Object.keys(bp.authorizedDependencies).join(', ') || 'ninguna'}`,
      decisions ? `Decisiones aprobadas:\n${decisions}` : 'Decisiones aprobadas: (inicial)',
      `Restricciones de seguridad: ${bp.securityConstraints.join('; ') || 'estándar'}`,
    ].join('\n');
    return { blueprintVersion: bp.version, blueprint: bp, summaryText };
  }

  validateAgentContext(params: {
    agentId: string;
    rootPath: string;
    blueprintVersion?: number;
    proposedText?: string;
    touchedDependencies?: string[];
  }): AgentContextValidationResult {
    const reasons: string[] = [];
    const resolvedRoot = path.resolve(params.rootPath);
    if (resolvedRoot !== this.blueprint.rootPath) {
      reasons.push(
        `Directorio raíz divergente: agente trabaja en "${resolvedRoot}", autoridad exige "${this.blueprint.rootPath}".`
      );
    }
    if (
      typeof params.blueprintVersion === 'number' &&
      params.blueprintVersion !== this.blueprint.version
    ) {
      reasons.push(
        `Versión arquitectónica obsoleta (agente v${params.blueprintVersion} vs autoridad v${this.blueprint.version}). Re-sincroniza antes de continuar.`
      );
    }

    if (params.proposedText) {
      const lower = params.proposedText.toLowerCase();
      for (const decision of this.blueprint.approvedDecisions) {
        const violated = decision.forbiddenAlternatives.find((alt) => {
          const escaped = alt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return new RegExp(`\\b${escaped}\\b`, 'i').test(lower);
        });
        if (violated) {
          reasons.push(
            `Incompatible con decisión aprobada "${decision.topic}: ${decision.chosenTechnology}" (propone alternativa prohibida: "${violated}").`
          );
        }
      }
    }

    if (params.touchedDependencies && params.touchedDependencies.length > 0) {
      const allowed = new Set([
        ...Object.keys(this.blueprint.authorizedDependencies),
        ...Object.keys(this.blueprint.authorizedDevDependencies),
      ]);
      for (const dep of params.touchedDependencies) {
        if (!allowed.has(dep)) {
          reasons.push(
            `Dependencia no autorizada "${dep}". Debe solicitar aprobación al Coordinador antes de usarse.`
          );
        }
      }
    }

    return {
      valid: reasons.length === 0,
      reasons,
      blueprintVersion: this.blueprint.version,
    };
  }

  proposeArchitecturalChange(
    input: Omit<ArchitecturalChangeProposal, 'id' | 'status' | 'createdAt'>
  ): ArchitecturalChangeProposal {
    const proposal: ArchitecturalChangeProposal = {
      ...input,
      id: `rfc-${crypto.randomUUID().slice(0, 8)}`,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    };
    this.proposals.unshift(proposal);
    this.logEvent(
      'RFC_SUBMITTED',
      input.proposedByAgentId,
      `Propuesta "${proposal.id}" (${proposal.topic}: ${proposal.proposedTechnology})`
    );
    return { ...proposal };
  }

  evaluateArchitecturalChange(params: {
    proposalId: string;
    reviewerRole: EngineeringAuthorityRole;
    reviewerAgentId: string;
    approve: boolean;
    rationale: string;
    affectedAgentIds: string[];
    forbiddenAlternatives?: string[];
  }): ArchitecturalChangeProposal {
    if (params.reviewerRole !== 'principal_architect') {
      throw new Error(
        `Autorización denegada: solo el Arquitecto Principal puede aprobar/rechazar cambios arquitectónicos (recibido: ${params.reviewerRole}).`
      );
    }
    const proposal = this.proposals.find((p) => p.id === params.proposalId);
    if (!proposal) {
      throw new Error(`Propuesta arquitectónica no encontrada: ${params.proposalId}`);
    }
    if (params.approve && proposal.evidence.length === 0) {
      throw new Error('No se puede aprobar un cambio arquitectónico sin evidencias verificables.');
    }

    proposal.status = params.approve ? 'APPROVED' : 'REJECTED';
    proposal.reviewedBy = params.reviewerAgentId;
    proposal.reviewRationale = params.rationale;
    proposal.reviewedAt = new Date().toISOString();
    proposal.notifiedAgentIds = [...params.affectedAgentIds];

    if (params.approve) {
      this.blueprint.version += 1;
      this.blueprint.updatedAt = proposal.reviewedAt;
      const existing = this.blueprint.approvedDecisions.find(
        (d) => d.topic.toLowerCase() === proposal.topic.toLowerCase()
      );
      const forbidden = Array.from(
        new Set([
          ...(params.forbiddenAlternatives || []),
          ...(proposal.replacesTechnology ? [proposal.replacesTechnology] : []),
          ...(existing ? [existing.chosenTechnology] : []),
        ].filter((x) => x && x.toLowerCase() !== proposal.proposedTechnology.toLowerCase()))
      );
      if (existing) {
        existing.chosenTechnology = proposal.proposedTechnology;
        existing.forbiddenAlternatives = forbidden;
        existing.rationale = params.rationale;
        existing.approvedBy = params.reviewerAgentId;
        existing.approvedAt = proposal.reviewedAt;
        existing.version = this.blueprint.version;
      } else {
        this.blueprint.approvedDecisions.push({
          id: `dec-${crypto.randomUUID().slice(0, 8)}`,
          topic: proposal.topic,
          chosenTechnology: proposal.proposedTechnology,
          forbiddenAlternatives: forbidden,
          rationale: params.rationale,
          approvedBy: params.reviewerAgentId,
          approvedAt: proposal.reviewedAt,
          version: this.blueprint.version,
        });
      }
      // Notify & resync affected agents to the new blueprint version
      for (const agentId of params.affectedAgentIds) {
        this.agentSyncedVersions.set(agentId, this.blueprint.version);
      }
    }

    this.logEvent(
      params.approve ? 'RFC_APPROVED' : 'RFC_REJECTED',
      params.reviewerAgentId,
      `${proposal.id} (${proposal.topic} -> ${proposal.proposedTechnology}): ${params.rationale}`
    );
    return { ...proposal };
  }

  requestDependencyApproval(params: {
    requestedByAgentId: string;
    reviewerRole: EngineeringAuthorityRole;
    packageName: string;
    version: string;
    kind: 'runtime' | 'dev';
    justification: string;
    checkedExistingAlternatives: string[];
    isStubWorkaround?: boolean;
    persistToPackageJson?: boolean;
  }): DependencyApprovalRequest {
    const req: DependencyApprovalRequest = {
      id: `dep-${crypto.randomUUID().slice(0, 8)}`,
      requestedByAgentId: params.requestedByAgentId,
      packageName: params.packageName.trim(),
      version: params.version.trim(),
      kind: params.kind,
      justification: params.justification.trim(),
      checkedExistingAlternatives: [...params.checkedExistingAlternatives],
      isStubWorkaround: Boolean(params.isStubWorkaround),
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    };

    if (params.isStubWorkaround) {
      req.status = 'REJECTED';
      req.reviewReason = 'Prohibido crear stubs para ocultar módulos o dependencias inexistentes.';
    } else if (!req.justification || req.checkedExistingAlternatives.length === 0) {
      req.status = 'REJECTED';
      req.reviewReason = 'Se requiere justificación técnica y verificación explícita de alternativas ya instaladas.';
    } else if (params.reviewerRole !== 'coordinator' && params.reviewerRole !== 'principal_architect') {
      req.status = 'REJECTED';
      req.reviewReason = `Solo el Coordinador o Arquitecto Principal puede aprobar dependencias (recibido: ${params.reviewerRole}).`;
    } else {
      req.status = 'APPROVED';
      req.reviewedBy = params.reviewerRole;
      req.reviewReason = 'Dependencia justificada y autorizada en el manifiesto único.';
      if (params.kind === 'runtime') {
        this.blueprint.authorizedDependencies[req.packageName] = req.version;
      } else {
        this.blueprint.authorizedDevDependencies[req.packageName] = req.version;
      }
      this.blueprint.version += 1;
      this.blueprint.updatedAt = new Date().toISOString();

      if (params.persistToPackageJson) {
        const pkgPath = path.join(this.blueprint.rootPath, 'package.json');
        if (fs.existsSync(pkgPath)) {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as Record<string, unknown>;
          const field = params.kind === 'runtime' ? 'dependencies' : 'devDependencies';
          const curr = (pkg[field] && typeof pkg[field] === 'object' ? pkg[field] : {}) as Record<string, string>;
          curr[req.packageName] = req.version;
          pkg[field] = curr;
          fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf-8');
        }
      }
    }

    this.dependencyRequests.unshift(req);
    this.logEvent(
      req.status === 'APPROVED' ? 'DEP_APPROVED' : 'DEP_REJECTED',
      params.requestedByAgentId,
      `${req.packageName}@${req.version} (${req.kind}): ${req.reviewReason}`
    );
    return { ...req };
  }

  getSyncedVersionForAgent(agentId: string): number | undefined {
    return this.agentSyncedVersions.get(agentId);
  }

  listProposals(): ArchitecturalChangeProposal[] {
    return this.proposals.map((p) => ({ ...p }));
  }

  listDependencyRequests(): DependencyApprovalRequest[] {
    return this.dependencyRequests.map((d) => ({ ...d }));
  }

  getAuditTrail() {
    return this.auditTrail.map((e) => ({ ...e }));
  }
}
