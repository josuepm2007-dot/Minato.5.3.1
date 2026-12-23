import crypto from 'node:crypto';
import path from 'node:path';
import type { StudioStore } from '../../studioStore.ts';
import type { VersionedPersistenceManager } from '../persistence.ts';
import type { LearningEntry, LearningState } from '../types.ts';

const STORE_NAME = 'learnings';

export type EffectiveLearningScope = 'private' | 'shared' | 'legacy_unowned';

export class LearningAccessError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 403) {
    super(message);
    this.name = 'LearningAccessError';
    this.statusCode = statusCode;
  }
}

export interface LearningAccessOptions {
  /** Explicit administrative authorization (e.g. verified server admin role/secret). */
  isAdmin?: boolean;
  /** Explicit internal system operation (never derived from untrusted client input). */
  isSystem?: boolean;
  /** Project scope enforced when accessing or mutating private entries. */
  projectPath?: string;
}

function normalizeProjectKey(projectPath?: string): string | undefined {
  const raw = String(projectPath || '').trim();
  if (!raw) return undefined;
  return path.resolve(raw);
}

/**
 * Classifies an entry's effective access scope without auto-promoting unowned
 * private legacy entries into shared knowledge.
 */
export function resolveEffectiveLearningScope(entry: LearningEntry): EffectiveLearningScope {
  const hasOwner = Boolean(entry.ownerUid && entry.ownerUid.trim());
  if (entry.scope === 'private') {
    return hasOwner ? 'private' : 'legacy_unowned';
  }
  if (entry.scope === 'shared') {
    return 'shared';
  }
  return hasOwner ? 'private' : 'shared';
}

function tokenize(text: string): Set<string> {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9_/-]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3)
  );
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let hits = 0;
  for (const item of a) {
    if (b.has(item)) hits += 1;
  }
  return hits / (a.size + b.size - hits);
}

export class ContinuousLearningEngine {
  private readonly persistence?: VersionedPersistenceManager;
  private entries: LearningEntry[] = [];

  constructor(persistence?: VersionedPersistenceManager) {
    this.persistence = persistence;
    if (this.persistence) {
      const loaded = this.persistence.loadStore<LearningEntry[]>(STORE_NAME, [], {
        validate: (d): d is LearningEntry[] => Array.isArray(d),
      });
      this.entries = loaded.data;
    }
  }

  private persist(): void {
    if (!this.persistence) return;
    this.persistence.saveStore(STORE_NAME, this.entries);
  }

  list(filter?: {
    state?: LearningState;
    projectPath?: string;
    ownerUid?: string;
    includeShared?: boolean;
    includeLegacyUnowned?: boolean;
    isAdmin?: boolean;
    isSystem?: boolean;
  }): LearningEntry[] {
    const reqOwner = filter?.ownerUid?.trim();
    const includeShared = filter?.includeShared !== false;
    const isPrivileged = Boolean(filter?.isAdmin || filter?.isSystem);
    const includeLegacyUnowned = Boolean(isPrivileged && filter?.includeLegacyUnowned);
    const normProject = normalizeProjectKey(filter?.projectPath);
    return this.entries
      .filter((e) => {
        if (filter?.state && e.state !== filter.state) return false;
        const effectiveScope = resolveEffectiveLearningScope(e);
        if (effectiveScope === 'legacy_unowned') {
          if (!includeLegacyUnowned) return false;
          if (normProject && normalizeProjectKey(e.projectPath) !== normProject) return false;
          return true;
        }
        if (effectiveScope === 'shared') {
          return includeShared;
        }
        // effectiveScope === 'private'
        if (reqOwner && e.ownerUid !== reqOwner) return false;
        if (normProject) {
          const entryProject = normalizeProjectKey(e.projectPath);
          if (!entryProject || entryProject !== normProject) return false;
        }
        return true;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((e) => ({ ...e }));
  }

  get(
    id: string,
    ownerUid?: string,
    access?: LearningAccessOptions
  ): LearningEntry | undefined {
    const found = this.entries.find((e) => e.id === id);
    if (!found) return undefined;
    const effectiveScope = resolveEffectiveLearningScope(found);
    const isPrivileged = Boolean(access?.isAdmin || access?.isSystem);
    if (effectiveScope === 'legacy_unowned') {
      return isPrivileged ? { ...found } : undefined;
    }
    if (effectiveScope === 'shared') {
      return { ...found };
    }
    // effectiveScope === 'private'
    if (ownerUid) {
      const cleanOwner = ownerUid.trim();
      if (!isPrivileged && found.ownerUid !== cleanOwner) {
        return undefined;
      }
    }
    const normProject = normalizeProjectKey(access?.projectPath);
    if (normProject && !isPrivileged) {
      const entryProject = normalizeProjectKey(found.projectPath);
      if (!entryProject || entryProject !== normProject) {
        return undefined;
      }
    }
    return { ...found };
  }

  /**
   * Registers a new observation strictly as a `Candidate` (never auto-promoted to Approved).
   * Automatically clusters/deduplicates ONLY within the same ownerUid/scope boundary.
   */
  recordCandidate(input: {
    title: string;
    pattern: string;
    trigger: string;
    context: string;
    recommendedAction: string;
    evidence: string[];
    confidence: number;
    origin: LearningEntry['origin'];
    ownerUid?: string;
    scope?: 'private' | 'shared';
    projectPath?: string;
    agentId?: string;
  }): LearningEntry {
    const now = new Date().toISOString();
    const cleanOwner = input.ownerUid?.trim() || undefined;
    const resolvedScope: 'private' | 'shared' =
      input.scope === 'shared'
        ? 'shared'
        : input.scope === 'private' || Boolean(cleanOwner)
          ? 'private'
          : 'shared';
    const resolvedOwner = resolvedScope === 'private' ? cleanOwner || 'local' : undefined;
    const candidateTokens = tokenize(`${input.pattern} ${input.trigger} ${input.recommendedAction}`);

    // Enforce isolation during duplicate & cluster detection (never merge across users/projects/scopes or legacy unowned entries)
    const candidateProject = normalizeProjectKey(input.projectPath);
    const sameIsolationBoundary = (existing: LearningEntry): boolean => {
      const existingScope = resolveEffectiveLearningScope(existing);
      if (existingScope === 'legacy_unowned') return false;
      if (existingScope !== resolvedScope) return false;
      if (resolvedScope === 'private') {
        if (existing.ownerUid !== resolvedOwner) return false;
        if (normalizeProjectKey(existing.projectPath) !== candidateProject) return false;
      }
      return true;
    };

    // Duplicate & cluster detection
    let bestMatch: { entry: LearningEntry; sim: number } | null = null;
    for (const existing of this.entries) {
      if (existing.state === 'Rejected' || existing.state === 'Deprecated') continue;
      if (!sameIsolationBoundary(existing)) continue;
      const existingTokens = tokenize(
        `${existing.pattern} ${existing.trigger} ${existing.recommendedAction}`
      );
      const sim = similarity(candidateTokens, existingTokens);
      if (sim >= 0.72 && (!bestMatch || sim > bestMatch.sim)) {
        bestMatch = { entry: existing, sim };
      }
    }

    if (bestMatch) {
      const target = bestMatch.entry;
      target.frequency += 1;
      target.confidence = Number(
        Math.min(0.99, Math.max(target.confidence, input.confidence) + 0.03).toFixed(3)
      );
      target.evidence = Array.from(
        new Set([...target.evidence, ...input.evidence.filter(Boolean)])
      ).slice(0, 12);
      target.updatedAt = now;
      this.persist();
      return { ...target };
    }

    // Cluster with moderately similar topics (>= 0.4) strictly inside same isolation boundary
    const relatedCluster = this.entries.find(
      (e) =>
        sameIsolationBoundary(e) &&
        similarity(
          candidateTokens,
          tokenize(`${e.pattern} ${e.trigger} ${e.recommendedAction}`)
        ) >= 0.4
    );

    const entry: LearningEntry = {
      id: `learn-${crypto.randomUUID().slice(0, 8)}`,
      title: input.title.trim(),
      pattern: input.pattern.trim(),
      trigger: input.trigger.trim(),
      context: input.context.trim(),
      recommendedAction: input.recommendedAction.trim(),
      evidence: Array.from(new Set(input.evidence.map((s) => s.trim()).filter(Boolean))),
      confidence: Math.max(0, Math.min(1, Number(input.confidence || 0.5))),
      frequency: 1,
      origin: input.origin,
      ownerUid: resolvedOwner,
      scope: resolvedScope,
      projectPath: input.projectPath,
      agentId: input.agentId,
      clusterId: relatedCluster?.clusterId || `cluster-${crypto.randomUUID().slice(0, 6)}`,
      state: 'Candidate',
      version: 1,
      createdAt: now,
      updatedAt: now,
    };

    this.entries.unshift(entry);
    if (this.entries.length > 400) {
      this.entries.length = 400;
    }
    this.persist();
    return { ...entry };
  }

  private assertMutationAccess(
    entry: LearningEntry,
    ownerUid?: string,
    access?: LearningAccessOptions
  ): void {
    const effectiveScope = resolveEffectiveLearningScope(entry);
    const isPrivileged = Boolean(access?.isAdmin || access?.isSystem);

    if (effectiveScope === 'legacy_unowned') {
      throw new LearningAccessError(
        `Aprendizaje legacy sin propietario verificable (${entry.id}): no se permiten modificaciones hasta resolver su propiedad.`,
        403
      );
    }

    if (effectiveScope === 'shared') {
      if (!isPrivileged) {
        throw new LearningAccessError(
          `Acceso denegado: se requiere autorización administrativa o del sistema para modificar conocimiento compartido (${entry.id}).`,
          403
        );
      }
      return;
    }

    // effectiveScope === 'private'
    if (isPrivileged) {
      return;
    }

    const cleanOwner = ownerUid?.trim();
    if (!cleanOwner || entry.ownerUid !== cleanOwner) {
      throw new LearningAccessError(
        `Acceso denegado al aprendizaje privado: ${entry.id}`,
        403
      );
    }

    const requestedProject = normalizeProjectKey(access?.projectPath);
    if (requestedProject) {
      const entryProject = normalizeProjectKey(entry.projectPath);
      if (!entryProject || entryProject !== requestedProject) {
        throw new LearningAccessError(
          `Acceso denegado: el aprendizaje privado (${entry.id}) no pertenece al proyecto solicitado.`,
          403
        );
      }
    }
  }

  evaluateCandidate(
    id: string,
    ownerUid?: string,
    access?: LearningAccessOptions
  ): {
    entry: LearningEntry;
    passedEvaluation: boolean;
    notes: string;
  } {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) {
      throw new LearningAccessError(`Aprendizaje no encontrado: ${id}`, 404);
    }
    this.assertMutationAccess(entry, ownerUid, access);
    const failures: string[] = [];
    if (entry.evidence.length === 0) failures.push('Falta evidencia concreta.');
    if (!entry.trigger.trim()) failures.push('Trigger vacío.');
    if (!entry.recommendedAction.trim() || entry.recommendedAction.length < 10) {
      failures.push('Acción recomendada insuficiente.');
    }
    if (entry.confidence < 0.45) {
      failures.push(`Confianza insuficiente (${entry.confidence} < 0.45).`);
    }

    const passed = failures.length === 0;
    entry.state = passed ? 'Evaluating' : 'Rejected';
    entry.evaluationNotes = passed
      ? `Evaluación técnica superada (evidencias: ${entry.evidence.length}, confianza: ${Math.round(entry.confidence * 100)}%, frecuencia: ${entry.frequency}). Listo para aprobación explícita.`
      : `Rechazado en evaluación: ${failures.join(' ')}`;
    entry.updatedAt = new Date().toISOString();
    this.persist();
    return {
      entry: { ...entry },
      passedEvaluation: passed,
      notes: entry.evaluationNotes,
    };
  }

  approveAndPromote(
    id: string,
    options?: {
      studioStore?: StudioStore;
      scope?: 'project' | 'global';
      ownerUid?: string;
      isAdmin?: boolean;
      isSystem?: boolean;
      projectPath?: string;
    }
  ): LearningEntry {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) {
      throw new LearningAccessError(`Aprendizaje no encontrado: ${id}`, 404);
    }
    const access: LearningAccessOptions = {
      isAdmin: options?.isAdmin,
      isSystem: options?.isSystem,
      projectPath: options?.projectPath,
    };
    this.assertMutationAccess(entry, options?.ownerUid, access);
    const isPrivileged = Boolean(access.isAdmin || access.isSystem);
    if (options?.scope === 'global' && !isPrivileged) {
      throw new LearningAccessError(
        `Acceso denegado: se requiere autorización administrativa o del sistema para promover un aprendizaje a conocimiento compartido (${entry.id}).`,
        403
      );
    }
    if (entry.state === 'Candidate') {
      const check = this.evaluateCandidate(id, options?.ownerUid, access);
      if (!check.passedEvaluation) {
        throw new Error(check.notes);
      }
    }
    if (entry.state === 'Rejected') {
      throw new Error('No se puede promover un aprendizaje rechazado sin re-evaluación.');
    }

    const now = new Date().toISOString();
    entry.state = 'Approved';
    if (options?.scope === 'global') {
      entry.scope = 'shared';
      entry.ownerUid = undefined;
    }
    entry.version += 1;
    entry.promotedAt = now;
    entry.updatedAt = now;

    if (options?.studioStore) {
      const targetScope = options.scope === 'global' ? 'global' : 'project';
      const scopeId =
        targetScope === 'global'
          ? 'global'
          : entry.projectPath || 'default-project';
      const mem = options.studioStore.addMemory({
        scope: targetScope,
        scopeId,
        tier: targetScope === 'global' ? 'long_term' : 'project',
        title: `[Aprendizaje v${entry.version}] ${entry.title}`,
        content: `Trigger: ${entry.trigger}\nPatrón: ${entry.pattern}\nAcción recomendada: ${entry.recommendedAction}\nEvidencia: ${entry.evidence.join(' | ')}`,
        tags: ['continuous-learning', entry.origin, entry.clusterId],
        sourceAgentId: entry.agentId,
        pinned: true,
        ownerUid: options.ownerUid || 'local',
      });
      entry.promotedMemoryId = mem.id;
    }

    this.persist();
    return { ...entry };
  }

  reject(
    id: string,
    reason = 'Rechazado por operador',
    ownerUid?: string,
    access?: LearningAccessOptions
  ): LearningEntry {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) {
      throw new LearningAccessError(`Aprendizaje no encontrado: ${id}`, 404);
    }
    this.assertMutationAccess(entry, ownerUid, access);
    entry.state = 'Rejected';
    entry.evaluationNotes = reason;
    entry.updatedAt = new Date().toISOString();
    this.persist();
    return { ...entry };
  }

  revert(
    id: string,
    studioStore?: StudioStore,
    ownerUid?: string,
    access?: LearningAccessOptions
  ): LearningEntry {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) {
      throw new LearningAccessError(`Aprendizaje no encontrado: ${id}`, 404);
    }
    this.assertMutationAccess(entry, ownerUid, access);
    if (entry.promotedMemoryId && studioStore) {
      studioStore.deleteMemory(entry.promotedMemoryId, ownerUid || 'local');
      entry.promotedMemoryId = undefined;
    }
    const now = new Date().toISOString();
    entry.state = 'Deprecated';
    entry.revertedAt = now;
    entry.updatedAt = now;
    this.persist();
    return { ...entry };
  }
}
