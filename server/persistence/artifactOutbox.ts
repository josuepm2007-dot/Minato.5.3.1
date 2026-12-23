import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ArtifactAdapterStatus,
  ArtifactFileEntry,
  ArtifactPersistenceStatus,
  ProjectArtifactManifest,
  ProjectArtifactStore,
} from './projectArtifactStore.ts';
import { computeTreeHash, writeFileAtomicSync } from './projectArtifactStore.ts';

export interface ArtifactOutboxEntry {
  key: string;
  ownerUid: string;
  projectId: string;
  versionId: string;
  versionNumber?: number;
  sourceDir: string;
  treeHash: string;
  fileCount?: number;
  totalBytes?: number;
  attempts: number;
  maxAttempts: number;
  status: 'pending' | 'uploading' | 'completed' | 'failed';
  nextRetryAt: string;
  lastError?: string;
  lastHttpStatus?: number;
  lastErrorCode?: string;
  failedPath?: string;
  lastAttemptAt?: string;
  retryable?: boolean;
  enqueuedAt: string;
  updatedAt: string;
}

export interface ProjectPersistenceRecord {
  ownerUid: string;
  projectId: string;
  persistenceStatus: ArtifactPersistenceStatus;
  latestVersionId?: string;
  treeHash?: string;
  fileCount?: number;
  totalBytes?: number;
  excludedFileCount?: number;
  lastLocalSnapshotAt?: string;
  lastRemoteBackupAt?: string;
  lastRemoteVersionId?: string;
  lastRemoteTreeHash?: string;
  lastVerifiedAt?: string;
  lastError?: string;
  pendingCount: number;
  failedCount?: number;
}

interface OutboxStateFile {
  version: 1;
  entries: ArtifactOutboxEntry[];
  projects: Record<string, ProjectPersistenceRecord>;
  lastError?: string;
}

export function parseVersionNumberFromId(versionId?: string): number {
  if (!versionId) return 0;
  const match = /^v(\d+)(?:[-_.]|$)/i.exec(versionId.trim());
  if (!match) return 0;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function classifyOutboxError(msg: string): {
  httpStatus?: number;
  errorCode: string;
  failedPath?: string;
  retryable: boolean;
} {
  if (/AUTH_REQUIRED|FIREBASE_TOKEN_UNAVAILABLE/i.test(msg)) {
    return { errorCode: 'AUTH_REQUIRED', retryable: true };
  }
  const pathMatch =
    /(?:PUT|GET)\s+([^\s]+)\s+falló/i.exec(msg) ||
    /ruta remota\s+([^\s]+)/i.exec(msg) ||
    /Integridad CAS comprometida para\s+([^:]+):/i.exec(msg);
  const failedPath = pathMatch ? pathMatch[1] : undefined;

  if (/Conflicto de versión remota|Conflicto de inmutabilidad/i.test(msg)) {
    return { errorCode: 'REMOTE_VERSION_CONFLICT', failedPath, retryable: false };
  }
  if (/REMOTE_PATH_CONFLICT/i.test(msg)) {
    return { httpStatus: 409, errorCode: 'REMOTE_PATH_CONFLICT', failedPath, retryable: false };
  }
  if (/Conflicto de integridad en cola|Manifiesto CAS corrupto|Integridad CAS comprometida/i.test(msg)) {
    return { errorCode: 'CAS_INTEGRITY_ERROR', failedPath, retryable: false };
  }
  const httpMatch = /HTTP\s+(\d{3})/i.exec(msg);
  const httpStatus = httpMatch ? Number.parseInt(httpMatch[1], 10) : undefined;
  const errorCode = httpStatus ? `HTTP_${httpStatus}` : 'SYNC_ERROR';
  const retryable = httpStatus === 401 || httpStatus === 403 ? true : true;
  return { httpStatus, errorCode, failedPath, retryable };
}

export class ArtifactSyncOutbox {
  private readonly filePath: string;
  private readonly shouldPersist: boolean;
  private entries: ArtifactOutboxEntry[] = [];
  private projects = new Map<string, ProjectPersistenceRecord>();
  private lastStoreError: string | null = null;
  private flushTail: Promise<void> = Promise.resolve();

  constructor(
    dataRoot: string,
    private readonly remoteStore: ProjectArtifactStore | null,
    options?: { shouldPersist?: boolean }
  ) {
    this.filePath = path.resolve(dataRoot, 'artifact-sync-outbox.json');
    this.shouldPersist = options?.shouldPersist ?? true;
    this.load();
  }

  private projectKey(ownerUid: string, projectId: string): string {
    return `${ownerUid}::${projectId}`;
  }

  private load(): void {
    if (!this.shouldPersist || !fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as Partial<OutboxStateFile>;
      if (Array.isArray(parsed.entries)) {
        this.entries = parsed.entries.map((e) =>
          e.status === 'uploading' ? { ...e, status: 'pending' as const } : e
        );
      }
      if (parsed.projects && typeof parsed.projects === 'object') {
        for (const [k, v] of Object.entries(parsed.projects)) {
          if (v && typeof v === 'object') {
            this.projects.set(k, v as ProjectPersistenceRecord);
          }
        }
      }
      this.lastStoreError = null;
    } catch (err) {
      this.lastStoreError = `Error leyendo outbox de respaldos: ${err instanceof Error ? err.message : String(err)}`;
      if (process.env.NODE_ENV !== 'test') {
        console.error(`[Minato Persistence] ${this.lastStoreError}`);
      }
    }
  }

  private save(): void {
    if (!this.shouldPersist) return;
    try {
      const obj: Record<string, ProjectPersistenceRecord> = {};
      for (const [k, v] of this.projects.entries()) {
        obj[k] = v;
      }
      const payload: OutboxStateFile = {
        version: 1,
        entries: this.entries,
        projects: obj,
      };
      writeFileAtomicSync(this.filePath, JSON.stringify(payload, null, 2));
      this.lastStoreError = null;
    } catch (err) {
      this.lastStoreError = `Error persistiendo outbox de respaldos: ${err instanceof Error ? err.message : String(err)}`;
      if (process.env.NODE_ENV !== 'test') {
        console.error(`[Minato Persistence] ${this.lastStoreError}`);
      }
    }
  }

  getLastStoreError(): string | null {
    return this.lastStoreError;
  }

  getHighestKnownVersionNumber(ownerUid: string, projectId: string): number {
    let maxNum = 0;
    for (const e of this.entries) {
      if (e.ownerUid === ownerUid && e.projectId === projectId) {
        const num = Math.max(e.versionNumber || 0, parseVersionNumberFromId(e.versionId));
        if (num > maxNum) maxNum = num;
      }
    }
    const proj = this.projects.get(this.projectKey(ownerUid, projectId));
    if (proj) {
      maxNum = Math.max(
        maxNum,
        parseVersionNumberFromId(proj.latestVersionId),
        parseVersionNumberFromId(proj.lastRemoteVersionId)
      );
    }
    return maxNum;
  }

  hasVersionEntry(ownerUid: string, projectId: string, versionId: string): boolean {
    return this.entries.some(
      (e) => e.ownerUid === ownerUid && e.projectId === projectId && e.versionId === versionId
    );
  }

  private countProjectQueue(ownerUid: string, projectId: string): {
    pendingCount: number;
    failedCount: number;
    hasUploading: boolean;
    latestFailedError?: string;
  } {
    let pendingCount = 0;
    let failedCount = 0;
    let hasUploading = false;
    let latestFailedError: string | undefined;
    for (const e of this.entries) {
      if (e.ownerUid !== ownerUid || e.projectId !== projectId) continue;
      if (e.status === 'uploading') {
        hasUploading = true;
        pendingCount += 1;
      } else if (e.status === 'pending') {
        pendingCount += 1;
      } else if (e.status === 'failed') {
        failedCount += 1;
        if (e.lastError) latestFailedError = e.lastError;
      }
    }
    return { pendingCount, failedCount, hasUploading, latestFailedError };
  }

  recordLocalSnapshotVerified(input: {
    ownerUid: string;
    projectId: string;
    versionId: string;
    versionNumber?: number;
    treeHash: string;
    fileCount: number;
    totalBytes: number;
    excludedFileCount: number;
    sourceDir: string;
    enqueueRemote?: boolean;
    forceEnqueue?: boolean;
  }): ProjectPersistenceRecord {
    const key = this.projectKey(input.ownerUid, input.projectId);
    const now = new Date().toISOString();
    const prev = this.projects.get(key);
    const remoteConfigured = Boolean(this.remoteStore?.getStatus().configured);
    const shouldEnqueue = Boolean(input.enqueueRemote !== false && remoteConfigured);
    const versionNumber = input.versionNumber ?? parseVersionNumberFromId(input.versionId);

    // Protect immutable snapshot identity: never mutate an existing entry's treeHash for the same versionId.
    const sameOpEntry = this.entries.find(
      (e) =>
        e.ownerUid === input.ownerUid &&
        e.projectId === input.projectId &&
        e.versionId === input.versionId
    );
    if (sameOpEntry && sameOpEntry.treeHash !== input.treeHash) {
      throw new Error(
        `Conflicto de inmutabilidad en cola: la versión ${input.versionId} ya existe con treeHash ${sameOpEntry.treeHash.slice(0, 12)} (nuevo ${input.treeHash.slice(0, 12)}).`
      );
    }

    const alreadyVerifiedRemote =
      !input.forceEnqueue &&
      prev?.treeHash === input.treeHash &&
      prev?.persistenceStatus === 'BACKED_UP_VERIFIED';

    if (shouldEnqueue && !alreadyVerifiedRemote) {
      const opKey = `${key}::${input.versionId}`;
      if (sameOpEntry) {
        if (
          input.forceEnqueue &&
          (sameOpEntry.status === 'pending' || sameOpEntry.status === 'failed')
        ) {
          sameOpEntry.status = 'pending';
          sameOpEntry.nextRetryAt = now;
          sameOpEntry.updatedAt = now;
          sameOpEntry.retryable = true;
        }
      } else {
        // Deduplicate against currently active pending/uploading entries for the exact same treeHash
        const existingPending = this.entries.find(
          (e) =>
            e.ownerUid === input.ownerUid &&
            e.projectId === input.projectId &&
            (input.forceEnqueue ? e.versionId === input.versionId : e.treeHash === input.treeHash) &&
            (e.status === 'pending' || e.status === 'uploading')
        );
        if (!existingPending) {
          this.entries.push({
            key: opKey,
            ownerUid: input.ownerUid,
            projectId: input.projectId,
            versionId: input.versionId,
            versionNumber: versionNumber || undefined,
            sourceDir: path.resolve(input.sourceDir),
            treeHash: input.treeHash,
            fileCount: input.fileCount,
            totalBytes: input.totalBytes,
            attempts: 0,
            maxAttempts: 5,
            status: 'pending',
            nextRetryAt: now,
            retryable: true,
            enqueuedAt: now,
            updatedAt: now,
          });
        }
      }
    }

    const { pendingCount, failedCount, hasUploading, latestFailedError } = this.countProjectQueue(
      input.ownerUid,
      input.projectId
    );

    const status: ArtifactPersistenceStatus = hasUploading
      ? 'UPLOADING'
      : failedCount > 0
        ? 'SYNC_FAILED'
        : alreadyVerifiedRemote && pendingCount === 0
          ? 'BACKED_UP_VERIFIED'
          : remoteConfigured && pendingCount > 0
            ? 'BACKUP_PENDING'
            : 'LOCAL_ONLY';

    const next: ProjectPersistenceRecord = {
      ownerUid: input.ownerUid,
      projectId: input.projectId,
      persistenceStatus: status,
      latestVersionId: input.versionId,
      treeHash: input.treeHash,
      fileCount: input.fileCount,
      totalBytes: input.totalBytes,
      excludedFileCount: input.excludedFileCount,
      lastLocalSnapshotAt: now,
      lastRemoteBackupAt: prev?.lastRemoteBackupAt,
      lastRemoteVersionId: alreadyVerifiedRemote
        ? prev?.lastRemoteVersionId || input.versionId
        : prev?.lastRemoteVersionId,
      lastRemoteTreeHash: alreadyVerifiedRemote
        ? prev?.lastRemoteTreeHash || input.treeHash
        : prev?.lastRemoteTreeHash,
      lastVerifiedAt: now,
      lastError: failedCount > 0 ? latestFailedError || prev?.lastError : alreadyVerifiedRemote ? undefined : prev?.lastError,
      pendingCount,
      failedCount,
    };
    this.projects.set(key, next);
    this.save();
    return { ...next };
  }

  markProjectStatus(
    ownerUid: string,
    projectId: string,
    status: ArtifactPersistenceStatus,
    extra?: {
      error?: string;
      verifiedAt?: string;
      remoteBackupAt?: string;
      remoteVersionId?: string;
      remoteTreeHash?: string;
    }
  ): void {
    const key = this.projectKey(ownerUid, projectId);
    const prev = this.projects.get(key);
    const { pendingCount, failedCount } = this.countProjectQueue(ownerUid, projectId);
    const next: ProjectPersistenceRecord = {
      ownerUid,
      projectId,
      ...(prev || {}),
      persistenceStatus: status,
      pendingCount,
      failedCount,
      ...(extra?.error !== undefined ? { lastError: extra.error } : {}),
      ...(extra?.verifiedAt ? { lastVerifiedAt: extra.verifiedAt } : {}),
      ...(extra?.remoteBackupAt ? { lastRemoteBackupAt: extra.remoteBackupAt } : {}),
      ...(extra?.remoteVersionId ? { lastRemoteVersionId: extra.remoteVersionId } : {}),
      ...(extra?.remoteTreeHash ? { lastRemoteTreeHash: extra.remoteTreeHash } : {}),
    };
    this.projects.set(key, next);
    this.save();
  }

  getProjectStatus(ownerUid: string, projectId: string): ProjectPersistenceRecord | undefined {
    const rec = this.projects.get(this.projectKey(ownerUid, projectId));
    if (!rec) return undefined;
    const { pendingCount, failedCount } = this.countProjectQueue(ownerUid, projectId);
    return { ...rec, pendingCount, failedCount };
  }

  listPendingEntries(ownerUid?: string): ArtifactOutboxEntry[] {
    return this.entries
      .filter(
        (e) =>
          (!ownerUid || e.ownerUid === ownerUid) &&
          (e.status === 'pending' || e.status === 'failed')
      )
      .map((e) => ({ ...e }));
  }

  listOwnerUidsWithPending(): string[] {
    const owners = new Set<string>();
    for (const e of this.entries) {
      if (e.status === 'pending') {
        owners.add(e.ownerUid);
      }
    }
    return Array.from(owners);
  }

  deleteProjectEntries(ownerUid: string, projectId: string): void {
    this.entries = this.entries.filter(
      (e) => !(e.ownerUid === ownerUid && e.projectId === projectId)
    );
    this.projects.delete(this.projectKey(ownerUid, projectId));
    this.save();
  }

  async flushPending(
    getManifest: (
      ownerUid: string,
      projectId: string,
      versionId: string
    ) => Promise<ProjectArtifactManifest | null>,
    options?: {
      ownerUid?: string;
      projectId?: string;
      forceRetry?: boolean;
      readBlobBuffer?: (
        ownerUid: string,
        sha256: string,
        fileMeta: ArtifactFileEntry
      ) => Buffer | null | Promise<Buffer | null>;
    }
  ): Promise<{ processed: number; succeeded: number; failed: number }> {
    const run = async (): Promise<{ processed: number; succeeded: number; failed: number }> => {
      if (!this.remoteStore || !this.remoteStore.getStatus().configured) {
        return { processed: 0, succeeded: 0, failed: 0 };
      }
      let processed = 0;
      let succeeded = 0;
      let failed = 0;
      const nowMs = Date.now();
      const currentEntries = [...this.entries].sort((a, b) => {
        if (a.ownerUid !== b.ownerUid) return a.ownerUid.localeCompare(b.ownerUid);
        if (a.projectId !== b.projectId) return a.projectId.localeCompare(b.projectId);
        const numA = a.versionNumber ?? parseVersionNumberFromId(a.versionId);
        const numB = b.versionNumber ?? parseVersionNumberFromId(b.versionId);
        if (numA !== numB) return numA - numB;
        return a.enqueuedAt.localeCompare(b.enqueuedAt);
      });

      for (const entry of currentEntries) {
        if (options?.ownerUid && entry.ownerUid !== options.ownerUid) continue;
        if (options?.projectId && entry.projectId !== options.projectId) continue;
        if (entry.status === 'completed') continue;
        if (entry.status === 'failed' && !options?.forceRetry) continue;
        if (entry.retryable === false && !options?.forceRetry) continue;
        if (!options?.forceRetry && Date.parse(entry.nextRetryAt) > nowMs) continue;

        processed += 1;
        entry.status = 'uploading';
        entry.attempts += 1;
        entry.lastAttemptAt = new Date().toISOString();
        entry.updatedAt = entry.lastAttemptAt;
        this.markProjectStatus(entry.ownerUid, entry.projectId, 'UPLOADING');

        try {
          const manifest = await getManifest(entry.ownerUid, entry.projectId, entry.versionId);
          if (!manifest) {
            throw new Error(`Manifiesto local no encontrado para ${entry.versionId}.`);
          }
          if (manifest.projectId !== entry.projectId || manifest.versionId !== entry.versionId) {
            throw new Error(
              `Conflicto de identidad en cola: entrada (${entry.projectId}/${entry.versionId}) no coincide con manifiesto CAS (${manifest.projectId}/${manifest.versionId}).`
            );
          }
          if (manifest.treeHash !== entry.treeHash) {
            throw new Error(
              `Conflicto de integridad en cola: ${entry.versionId} esperaba treeHash ${entry.treeHash.slice(0, 12)}, pero el manifiesto CAS tiene ${manifest.treeHash.slice(0, 12)}.`
            );
          }
          const computedTreeHash = computeTreeHash(manifest.files);
          if (computedTreeHash !== manifest.treeHash) {
            throw new Error(
              `Manifiesto CAS corrupto para ${entry.versionId}: treeHash calculado ${computedTreeHash.slice(0, 12)} no coincide con ${manifest.treeHash.slice(0, 12)}.`
            );
          }
          const readFileBuffer = options?.readBlobBuffer
            ? async (fileMeta: ArtifactFileEntry): Promise<Buffer> => {
                const buf = await options.readBlobBuffer!(
                  entry.ownerUid,
                  fileMeta.sha256,
                  fileMeta
                );
                if (buf === null) {
                  throw new Error(
                    `Blob CAS no encontrado para ${fileMeta.path} (sha256 ${fileMeta.sha256.slice(0, 12)}).`
                  );
                }
                const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
                if (actualSha !== fileMeta.sha256 || buf.length !== fileMeta.size) {
                  throw new Error(
                    `Integridad CAS comprometida para ${fileMeta.path}: SHA-256 esperado ${fileMeta.sha256.slice(0, 12)}, actual ${actualSha.slice(0, 12)}.`
                  );
                }
                return buf;
              }
            : undefined;
          const res = await this.remoteStore.putManifestAndFiles(
            entry.ownerUid,
            manifest,
            entry.sourceDir,
            readFileBuffer ? { readFileBuffer } : undefined
          );
          if (!res.ok || !res.verified) {
            throw new Error(res.error || 'El respaldo remoto no superó la verificación de lectura.');
          }
          const verifiedAt = new Date().toISOString();
          entry.status = 'completed';
          entry.lastError = undefined;
          entry.lastHttpStatus = undefined;
          entry.lastErrorCode = undefined;
          entry.failedPath = undefined;
          entry.retryable = true;
          entry.updatedAt = verifiedAt;
          succeeded += 1;

          const queueState = this.countProjectQueue(entry.ownerUid, entry.projectId);
          const nextProjStatus: ArtifactPersistenceStatus =
            queueState.failedCount > 0
              ? 'SYNC_FAILED'
              : queueState.pendingCount > 0
                ? 'BACKUP_PENDING'
                : 'BACKED_UP_VERIFIED';

          this.markProjectStatus(entry.ownerUid, entry.projectId, nextProjStatus, {
            error: queueState.failedCount > 0 ? queueState.latestFailedError : undefined,
            remoteBackupAt: verifiedAt,
            verifiedAt,
            remoteVersionId: entry.versionId,
            remoteTreeHash: entry.treeHash,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const diag = classifyOutboxError(msg);
          if (diag.errorCode === 'AUTH_REQUIRED') {
            // Do not burn retry attempts while waiting for the user to sign in with Firebase Auth.
            entry.attempts = Math.max(0, entry.attempts - 1);
            entry.status = 'pending';
            entry.lastError = msg;
            entry.lastErrorCode = diag.errorCode;
            entry.lastHttpStatus = diag.httpStatus;
            entry.failedPath = diag.failedPath;
            entry.retryable = true;
            entry.updatedAt = new Date().toISOString();
            entry.nextRetryAt = new Date(Date.now() + 5_000).toISOString();
            failed += 1;
            const queueState = this.countProjectQueue(entry.ownerUid, entry.projectId);
            this.markProjectStatus(
              entry.ownerUid,
              entry.projectId,
              queueState.failedCount > 0 ? 'SYNC_FAILED' : 'BACKUP_PENDING',
              { error: msg }
            );
          } else {
            const exhausted = !diag.retryable || entry.attempts >= entry.maxAttempts;
            entry.status = exhausted ? 'failed' : 'pending';
            entry.lastError = msg;
            entry.lastErrorCode = diag.errorCode;
            entry.lastHttpStatus = diag.httpStatus;
            entry.failedPath = diag.failedPath;
            entry.retryable = diag.retryable;
            entry.updatedAt = new Date().toISOString();
            const backoffMs = Math.min(15 * 60 * 1000, 2_000 * Math.pow(2, entry.attempts));
            entry.nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
            failed += 1;
            this.markProjectStatus(entry.ownerUid, entry.projectId, 'SYNC_FAILED', {
              error: msg,
            });
          }
        }
      }

      // Prune completed entries older than 24h while keeping pending/failed & project summaries intact
      const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
      this.entries = this.entries.filter(
        (e) => e.status !== 'completed' || Date.parse(e.updatedAt) > cutoffMs
      );
      this.save();
      return { processed, succeeded, failed };
    };

    const task = this.flushTail.then(() => run());
    this.flushTail = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  getSummary(adapters: ArtifactAdapterStatus[], isEphemeral: boolean) {
    const pending = this.entries.filter((e) => e.status === 'pending' || e.status === 'uploading').length;
    const failed = this.entries.filter((e) => e.status === 'failed').length;
    return {
      adapters,
      remoteConfigured: adapters.some((a) => a.kind !== 'local_cas' && a.configured),
      pendingBackups: pending,
      failedBackups: failed,
      ephemeralContainerWarning: isEphemeral,
      lastStoreError: this.lastStoreError,
      requiresBilling: false as const,
    };
  }
}
