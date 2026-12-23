import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './cryptoVault.ts';
import type { IncrementalRepairLedger } from './engineering/incrementalRepair.ts';
import type { ContinuousLearningEngine } from './engineering/learning/engine.ts';
import type { ErrorIntelligenceVault } from './errorIntelligenceVault.ts';
import type { TaskContinuityManager } from './taskContinuity.ts';

export type OperationalMemoryCategory =
  | 'conversation'
  | 'project'
  | 'execution'
  | 'technical'
  | 'error_history';

export const OPERATIONAL_MEMORY_CATEGORIES: OperationalMemoryCategory[] = [
  'conversation',
  'project',
  'execution',
  'technical',
  'error_history',
];

export interface OperationalMemoryEntry {
  id: string;
  ownerUid: string;
  category: OperationalMemoryCategory;
  projectPath: string;
  runId?: string;
  title: string;
  summary: string;
  tags: string[];
  filesAnalyzed?: string[];
  filesModified?: string[];
  agentsUsed?: string[];
  decisions?: string[];
  pendingTasks?: string[];
  errorSignature?: string;
  solutionApplied?: string;
  testOutcome?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectOperationalSnapshot {
  ownerUid: string;
  projectPath: string;
  updatedAt: string;
  lastRunId?: string;
  lastGoal?: string;
  lastPlanSummary?: string;
  agentsUsed: string[];
  filesAnalyzed: string[];
  filesModified: string[];
  pendingTasks: string[];
  decisions: string[];
  keyDependencies: string[];
  recentErrors: Array<{ error: string; solution?: string; resolved: boolean }>;
  lastTestResult?: string;
}

export interface OperationalResumeSnapshot {
  ownerUid: string;
  projectPath: string;
  generatedAt: string;
  projectState: ProjectOperationalSnapshot | null;
  categoryCounts: Record<OperationalMemoryCategory, number>;
  recentEntries: OperationalMemoryEntry[];
  activeCheckpoints: Array<{
    runId: string;
    status: string;
    objective: string;
    pendingStepCount: number;
    updatedAt: string;
  }>;
  recentRepairs: Array<{
    id: string;
    result: string;
    modifiedFiles: string[];
    originalError: string;
    timestamp: string;
  }>;
  recentVaultErrors: Array<{
    id: string;
    errorType: string;
    affectedFile: string;
    status: string;
  }>;
  learningPatterns: Array<{
    id: string;
    title: string;
    recommendedAction: string;
    scope: 'private' | 'shared';
    projectPath?: string;
  }>;
  sharedLearningPatterns: Array<{
    id: string;
    title: string;
    recommendedAction: string;
    scope: 'shared';
  }>;
  resumeContextText: string;
}

interface OperationalMemoryDiskState {
  version: 1;
  entries: OperationalMemoryEntry[];
  snapshots: Record<string, ProjectOperationalSnapshot>;
}

function sanitizeText(raw: string | undefined, maxLen = 1200): string {
  return redactSecrets(String(raw || '').trim()).slice(0, maxLen);
}

function normalizeProjectKey(projectPath?: string): string {
  const raw = String(projectPath || '').trim();
  if (!raw || raw === 'global' || raw === 'workspace') return 'global';
  return path.resolve(raw);
}

function uniqueCap(items: string[] | undefined, cap = 40): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items || []) {
    const clean = sanitizeText(raw, 240);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= cap) break;
  }
  return out;
}

export class UnifiedOperationalMemory {
  private readonly filePath: string;
  private entries: OperationalMemoryEntry[] = [];
  private snapshots = new Map<string, ProjectOperationalSnapshot>();
  private readonly maxEntries = 600;

  private continuity?: TaskContinuityManager;
  private errorVault?: ErrorIntelligenceVault;
  private learning?: ContinuousLearningEngine;
  private repairLedger?: IncrementalRepairLedger;

  constructor(
    dataRoot: string,
    deps?: {
      continuity?: TaskContinuityManager;
      errorVault?: ErrorIntelligenceVault;
      learning?: ContinuousLearningEngine;
      repairLedger?: IncrementalRepairLedger;
    }
  ) {
    const dir = path.join(dataRoot, 'memory');
    fs.mkdirSync(dir, { recursive: true });
    this.filePath = path.join(dir, 'operational-memory.json');
    this.continuity = deps?.continuity;
    this.errorVault = deps?.errorVault;
    this.learning = deps?.learning;
    this.repairLedger = deps?.repairLedger;
    this.load();
  }

  attachStores(deps: {
    continuity?: TaskContinuityManager;
    errorVault?: ErrorIntelligenceVault;
    learning?: ContinuousLearningEngine;
    repairLedger?: IncrementalRepairLedger;
  }): void {
    if (deps.continuity) this.continuity = deps.continuity;
    if (deps.errorVault) this.errorVault = deps.errorVault;
    if (deps.learning) this.learning = deps.learning;
    if (deps.repairLedger) this.repairLedger = deps.repairLedger;
  }

  private snapshotKey(ownerUid: string, projectPath: string): string {
    return `${ownerUid}::${projectPath}`;
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as Partial<OperationalMemoryDiskState>;
      if (Array.isArray(raw.entries)) {
        this.entries = raw.entries.filter(
          (e): e is OperationalMemoryEntry =>
            Boolean(
              e &&
                typeof e.id === 'string' &&
                typeof e.ownerUid === 'string' &&
                OPERATIONAL_MEMORY_CATEGORIES.includes(e.category)
            )
        );
      }
      if (raw.snapshots && typeof raw.snapshots === 'object') {
        for (const [k, v] of Object.entries(raw.snapshots)) {
          if (v && typeof v.ownerUid === 'string' && typeof v.projectPath === 'string') {
            this.snapshots.set(k, v);
          }
        }
      }
    } catch {
      this.entries = [];
      this.snapshots.clear();
    }
  }

  private persist(): void {
    const state: OperationalMemoryDiskState = {
      version: 1,
      entries: this.entries,
      snapshots: Object.fromEntries(this.snapshots.entries()),
    };
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8');
    fs.renameSync(tmp, this.filePath);
  }

  record(input: {
    ownerUid: string;
    category: OperationalMemoryCategory;
    projectPath?: string;
    runId?: string;
    title: string;
    summary: string;
    tags?: string[];
    filesAnalyzed?: string[];
    filesModified?: string[];
    agentsUsed?: string[];
    decisions?: string[];
    pendingTasks?: string[];
    keyDependencies?: string[];
    errorSignature?: string;
    solutionApplied?: string;
    testOutcome?: string;
  }): OperationalMemoryEntry {
    const ownerUid = String(input.ownerUid || 'local').trim() || 'local';
    const projectPath = normalizeProjectKey(input.projectPath);
    const now = new Date().toISOString();

    const entry: OperationalMemoryEntry = {
      id: `opmem-${crypto.randomUUID().slice(0, 10)}`,
      ownerUid,
      category: input.category,
      projectPath,
      runId: input.runId ? sanitizeText(input.runId, 120) : undefined,
      title: sanitizeText(input.title, 200),
      summary: sanitizeText(input.summary, 1600),
      tags: uniqueCap(input.tags, 16),
      filesAnalyzed: input.filesAnalyzed ? uniqueCap(input.filesAnalyzed, 30) : undefined,
      filesModified: input.filesModified ? uniqueCap(input.filesModified, 30) : undefined,
      agentsUsed: input.agentsUsed ? uniqueCap(input.agentsUsed, 40) : undefined,
      decisions: input.decisions ? uniqueCap(input.decisions, 20) : undefined,
      pendingTasks: input.pendingTasks ? uniqueCap(input.pendingTasks, 20) : undefined,
      errorSignature: input.errorSignature ? sanitizeText(input.errorSignature, 400) : undefined,
      solutionApplied: input.solutionApplied ? sanitizeText(input.solutionApplied, 600) : undefined,
      testOutcome: input.testOutcome ? sanitizeText(input.testOutcome, 300) : undefined,
      createdAt: now,
      updatedAt: now,
    };

    this.entries.unshift(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(0, this.maxEntries);
    }

    // Update project operational snapshot atomically
    const sKey = this.snapshotKey(ownerUid, projectPath);
    const prev = this.snapshots.get(sKey) || {
      ownerUid,
      projectPath,
      updatedAt: now,
      agentsUsed: [],
      filesAnalyzed: [],
      filesModified: [],
      pendingTasks: [],
      decisions: [],
      keyDependencies: [],
      recentErrors: [],
    };
    prev.updatedAt = now;
    if (entry.runId) prev.lastRunId = entry.runId;
    if (entry.category === 'execution' || entry.category === 'conversation') {
      prev.lastGoal = entry.title || prev.lastGoal;
      prev.lastPlanSummary = entry.summary.slice(0, 600);
    }
    if (entry.agentsUsed?.length) {
      prev.agentsUsed = uniqueCap([...entry.agentsUsed, ...prev.agentsUsed], 40);
    }
    if (entry.filesAnalyzed?.length) {
      prev.filesAnalyzed = uniqueCap([...entry.filesAnalyzed, ...prev.filesAnalyzed], 50);
    }
    if (entry.filesModified?.length) {
      prev.filesModified = uniqueCap([...entry.filesModified, ...prev.filesModified], 50);
    }
    if (entry.decisions?.length) {
      prev.decisions = uniqueCap([...entry.decisions, ...prev.decisions], 25);
    }
    if (entry.pendingTasks !== undefined) {
      prev.pendingTasks = uniqueCap(entry.pendingTasks, 25);
    }
    if (input.keyDependencies?.length) {
      prev.keyDependencies = uniqueCap([...input.keyDependencies, ...prev.keyDependencies], 40);
    }
    if (entry.testOutcome) {
      prev.lastTestResult = entry.testOutcome;
    }
    if (entry.category === 'error_history' && entry.errorSignature) {
      prev.recentErrors = [
        {
          error: entry.errorSignature,
          solution: entry.solutionApplied,
          resolved: Boolean(entry.solutionApplied),
        },
        ...prev.recentErrors.filter((r) => r.error !== entry.errorSignature),
      ].slice(0, 15);
    }
    this.snapshots.set(sKey, prev);

    this.persist();
    return entry;
  }

  query(options: {
    ownerUid: string;
    category?: OperationalMemoryCategory;
    projectPath?: string;
    search?: string;
    limit?: number;
  }): OperationalMemoryEntry[] {
    const ownerUid = String(options.ownerUid || 'local').trim() || 'local';
    const normProject = options.projectPath ? normalizeProjectKey(options.projectPath) : '';
    const q = String(options.search || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(200, options.limit || 40));

    return this.entries
      .filter((e) => {
        if (e.ownerUid !== ownerUid) return false;
        if (options.category && e.category !== options.category) return false;
        if (normProject && e.projectPath !== normProject) return false;
        if (q) {
          const hay = `${e.title} ${e.summary} ${e.tags.join(' ')} ${(e.filesModified || []).join(' ')} ${e.errorSignature || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .slice(0, limit);
  }

  buildResumeSnapshot(ownerUidRaw: string, projectPath?: string): OperationalResumeSnapshot {
    const ownerUid = String(ownerUidRaw || 'local').trim() || 'local';
    const normProject = normalizeProjectKey(projectPath);

    const ownerEntries = this.entries.filter(
      (e) => e.ownerUid === ownerUid && (!projectPath || e.projectPath === normProject)
    );
    const categoryCounts: Record<OperationalMemoryCategory, number> = {
      conversation: 0,
      project: 0,
      execution: 0,
      technical: 0,
      error_history: 0,
    };
    for (const e of ownerEntries) {
      categoryCounts[e.category] += 1;
    }

    const projectState =
      this.snapshots.get(this.snapshotKey(ownerUid, normProject)) || null;

    // Pull active checkpoints strictly scoped to ownerUid
    let activeCheckpoints: OperationalResumeSnapshot['activeCheckpoints'] = [];
    if (this.continuity) {
      try {
        const list = this.continuity.listCheckpoints(12, ownerUid) || [];
        activeCheckpoints = list
          .filter((cp) => cp.status !== 'completed' && cp.status !== 'user_cancelled')
          .slice(0, 6)
          .map((cp) => ({
            runId: cp.runId,
            status: cp.status,
            objective: sanitizeText(cp.instruction, 180),
            pendingStepCount: Math.max(0, cp.failedAgentIds.length + (cp.maxRounds - cp.currentRound)),
            updatedAt: cp.updatedAt,
          }));
      } catch {
        activeCheckpoints = [];
      }
    }

    // Pull incremental repair records scoped to ownerUid
    const recentRepairs = this.repairLedger
      ? this.repairLedger
          .listByOwner(ownerUid, 6, normProject !== 'global' ? normProject : undefined)
          .map((r) => ({
            id: r.id,
            result: r.result,
            modifiedFiles: r.modifiedFiles,
            originalError: r.originalError.slice(0, 200),
            timestamp: r.timestamp,
          }))
      : [];

    // Pull recent Error Intelligence Vault entries scoped to ownerUid
    let recentVaultErrors: OperationalResumeSnapshot['recentVaultErrors'] = [];
    if (this.errorVault) {
      try {
        const paged = this.errorVault.listPaged({
          ownerUid,
          view: 'pending',
          page: 1,
          pageSize: 6,
        });
        recentVaultErrors = (paged.entries || []).map((it) => ({
          id: it.id,
          errorType: it.errorType,
          affectedFile: it.affectedFileOrComponent,
          status: it.status,
        }));
      } catch {
        recentVaultErrors = [];
      }
    }

    // Pull learning patterns strictly isolated by ownerUid & projectPath.
    // Shared knowledge is separated and explicitly labeled scope: 'shared' so it is never confused with private user memory.
    let learningPatterns: OperationalResumeSnapshot['learningPatterns'] = [];
    let sharedLearningPatterns: OperationalResumeSnapshot['sharedLearningPatterns'] = [];
    if (this.learning) {
      try {
        const items = this.learning.list({
          ownerUid,
          includeShared: true,
        });
        const eligible = items.filter((l) => {
          if (l.state === 'Rejected' || l.state === 'Deprecated') return false;
          const entryScope: 'private' | 'shared' =
            l.scope || (l.ownerUid ? 'private' : 'shared');
          if (entryScope === 'private') {
            if (l.ownerUid !== ownerUid) return false;
            // Never leak private patterns across different projects
            if (l.projectPath) {
              const entryProj = normalizeProjectKey(l.projectPath);
              if (entryProj !== normProject) return false;
            }
          }
          return true;
        });

        learningPatterns = eligible
          .filter((l) => (l.scope || (l.ownerUid ? 'private' : 'shared')) === 'private')
          .slice(0, 5)
          .map((l) => ({
            id: l.id,
            title: sanitizeText(l.title, 120),
            recommendedAction: sanitizeText(l.recommendedAction, 200),
            scope: 'private' as const,
            projectPath: l.projectPath ? normalizeProjectKey(l.projectPath) : undefined,
          }));

        sharedLearningPatterns = eligible
          .filter((l) => (l.scope || (l.ownerUid ? 'private' : 'shared')) === 'shared')
          .slice(0, 5)
          .map((l) => ({
            id: l.id,
            title: sanitizeText(l.title, 120),
            recommendedAction: sanitizeText(l.recommendedAction, 200),
            scope: 'shared' as const,
          }));
      } catch {
        learningPatterns = [];
        sharedLearningPatterns = [];
      }
    }

    const lines: string[] = [];
    if (projectState?.lastGoal) {
      lines.push(`Objetivo reciente: ${projectState.lastGoal}`);
    }
    if (projectState?.agentsUsed?.length) {
      lines.push(`Agentes recientes: ${projectState.agentsUsed.slice(0, 8).join(', ')}`);
    }
    if (projectState?.filesModified?.length) {
      lines.push(`Archivos modificados: ${projectState.filesModified.slice(0, 10).join(', ')}`);
    }
    if (projectState?.pendingTasks?.length) {
      lines.push(`Tareas pendientes: ${projectState.pendingTasks.slice(0, 6).join(' | ')}`);
    }
    if (projectState?.decisions?.length) {
      lines.push(`Decisiones técnicas: ${projectState.decisions.slice(0, 5).join(' | ')}`);
    }
    if (projectState?.recentErrors?.length) {
      lines.push(
        `Errores recientes: ${projectState.recentErrors
          .slice(0, 4)
          .map((r) => `${r.error.slice(0, 80)}${r.resolved ? ' (resuelto)' : ' (pendiente)'}`)
          .join(' | ')}`
      );
    }
    if (sharedLearningPatterns.length > 0) {
      lines.push(
        `Conocimiento compartido: ${sharedLearningPatterns
          .slice(0, 3)
          .map((p) => p.title)
          .join(' | ')}`
      );
    }

    return {
      ownerUid,
      projectPath: normProject,
      generatedAt: new Date().toISOString(),
      projectState,
      categoryCounts,
      recentEntries: ownerEntries.slice(0, 15),
      activeCheckpoints,
      recentRepairs,
      recentVaultErrors,
      learningPatterns,
      sharedLearningPatterns,
      resumeContextText: lines.join('\n'),
    };
  }
}
