import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import JSZip from 'jszip';
import type {
  BackupRecord,
  FileChangeAttribution,
  LiveStudioActivityEvent,
  OperationRecord,
  ProjectActivitySummary,
  ProjectErrorCode,
  ProjectRecord,
  ProjectRecoveryConflict,
  ProjectRecoveryOutcome,
  ProjectRecoveryReport,
  ProjectRecoverySourceCheck,
  ProjectRecoverySourceKind,
  ProjectRecoveryVersionSummary,
  ProjectStatus,
  ProjectTechInventory,
  ProjectType,
  ProjectVersionSnapshot,
  WorkspaceFileEntry,
  WorkspaceProject,
  WorkspaceSearchMatch,
} from './types.ts';
import {
  analyzeProjectTechInventory,
  invalidateProjectTechInventory,
} from './capabilities/projectTechInventory.ts';
import { getProjectListMaxFiles, getZipImportLimits } from './zipImportConfig.ts';
import {
  ArtifactSyncOutbox,
  parseVersionNumberFromId,
  type ProjectPersistenceRecord,
} from './persistence/artifactOutbox.ts';
import {
  GitHubArtifactStore,
  LocalCasArtifactStore,
  buildProjectManifestSync,
  computeFileSha256ChunkedSync,
  isSecretExcludedFilename,
  safeSegment,
  verifyDirectoryAgainstManifest,
  writeFileAtomicSync,
  type ArtifactAdapterStatus,
  type ArtifactPersistenceStatus,
  type ArtifactVerifyResult,
  type ProjectArtifactManifest,
  type ProjectArtifactStore,
  type RemoteBackupStateCode,
} from './persistence/projectArtifactStore.ts';

export interface ZipImportProgress {
  phase: 'scanning' | 'extracting' | 'finalizing' | 'completed' | 'failed' | 'cancelled';
  processed: number;
  total: number;
  extractedFiles: number;
  extractedBytes: number;
  batchIndex: number;
  totalBatches: number;
  currentFile?: string;
  warningsCount: number;
  errorsCount: number;
}

export interface ZipImportDuplicateInfo {
  originalPath: string;
  savedAs: string;
  action: 'deduplicated_identical' | 'preserved_renamed' | 'case_collision_preserved';
  sha256?: string;
}

export interface ZipImportReport {
  totalEntriesInZip: number;
  extractedFiles: number;
  totalExtractedBytes: number;
  maxDepth: number;
  batchesProcessed: number;
  batchSize: number;
  strippedRootPrefix: string;
  durationMs: number;
  duplicates: ZipImportDuplicateInfo[];
  corruptedEntries: Array<{ path: string; error: string }>;
  unsafePaths: Array<{ path: string; reason: string }>;
  skippedIgnoredCount: number;
  skippedIgnoredSamples: string[];
  skippedSensitiveCount: number;
  skippedSensitiveSamples: string[];
  skippedOversizedFiles: Array<{ path: string; size: number; limitBytes: number }>;
  snapshotCreated: boolean;
  snapshotNote?: string;
  warnings: string[];
  limitsApplied: {
    maxFiles: number;
    maxUncompressedBytes: number;
    maxSingleFileBytes: number;
    maxCompressionRatio: number;
  };
}

export interface ZipImportOptions {
  description?: string;
  projectType?: ProjectType;
  techStack?: string[];
  /** If true, skips dangerous paths and records them in report instead of rejecting the archive. Default false (strict security reject). */
  skipUnsafeEntries?: boolean;
  /** If true, includes node_modules/.git/etc. instead of filtering ignored build directories. Default false. */
  includeIgnoredDirs?: boolean;
  /** If true, preserves the single top-level wrapper folder instead of stripping it. Default false. */
  preserveRootFolder?: boolean;
  /** Optional batch size override (5–500). */
  batchSize?: number;
  /** Optional AbortSignal for graceful cancellation & cleanup. */
  signal?: AbortSignal;
  /** Optional progress callback invoked per batch. */
  onProgress?: (progress: ZipImportProgress) => void;
}

export class WorkspaceProjectError extends Error {
  readonly code: ProjectErrorCode;
  readonly statusCode: number;

  constructor(code: ProjectErrorCode, message: string, statusCode = 400) {
    super(message);
    this.name = 'WorkspaceProjectError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeBufferCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isStrictlyInsideRoot(candidate: string, allowedRoot: string): boolean {
  if (!candidate || !allowedRoot) return false;
  if (!fs.existsSync(candidate) || !fs.existsSync(allowedRoot)) return false;
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) return false;
    const realCandidate = fs.realpathSync(candidate);
    const realRoot = fs.realpathSync(allowedRoot);
    return realCandidate !== realRoot && realCandidate.startsWith(`${realRoot}${path.sep}`);
  } catch {
    return false;
  }
}

function resolveDataRoot(): string {
  const envDir = process.env.MINATO_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  const home = os.homedir();
  if (home && home !== '/' && fs.existsSync(home)) {
    const candidate = path.join(home, '.minato');
    try {
      fs.mkdirSync(candidate, { recursive: true });
      return candidate;
    } catch {
      // Fallback to /tmp if home directory is read-only
    }
  }
  return '/tmp';
}

const DATA_ROOT = resolveDataRoot();
export const IS_EPHEMERAL_TMP_STORAGE = DATA_ROOT === '/tmp';
export const IS_EPHEMERAL_CONTAINER =
  IS_EPHEMERAL_TMP_STORAGE || Boolean(process.env.K_SERVICE && !process.env.MINATO_DATA_DIR?.trim());
export const SANDBOX_ROOT = path.resolve(DATA_ROOT, 'minato-workspaces');
export const BACKUPS_ROOT = path.resolve(DATA_ROOT, 'minato-backups');
export const VERSIONS_ROOT = path.resolve(DATA_ROOT, 'minato-versions');
export const EXPORTS_ROOT = path.resolve(DATA_ROOT, 'minato-exports');
export const ARTIFACTS_ROOT = path.resolve(DATA_ROOT, 'minato-artifacts');
const WORKSPACE_STATE_FILE = path.resolve(DATA_ROOT, 'workspace-state.json');
const SHOULD_PERSIST_WORKSPACE_STATE =
  process.env.NODE_ENV !== 'test' && !process.env.VITEST;

interface BackupManifest {
  id: string;
  relative_path: string;
  timestamp: string;
  size: number;
  sha256: string;
  project_path: string;
}

const MAX_WORKSPACE_PROJECTS = 500;

interface OwnerWorkspaceState {
  ownerUid: string;
  userSandboxRoot: string;
  stateFile: string;
  activePath: string;
  projects: ProjectRecord[];
  operations: OperationRecord[];
  fileAttributions: Map<string, FileChangeAttribution>;
  activityLog: LiveStudioActivityEvent[];
  demoSeedDismissed?: boolean;
  lastPersistenceError?: string | null;
}

function normalizeOwnerUid(ownerUid?: string): string {
  const clean = ownerUid?.trim();
  return clean && clean !== 'local' ? clean : 'local';
}

function safeOwnerSlug(ownerUid: string): string {
  if (ownerUid === 'local') return 'local';
  const digest = crypto.createHash('sha256').update(ownerUid).digest('hex').slice(0, 12);
  const prefix = ownerUid.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 18) || 'user';
  return `u-${prefix}-${digest}`;
}

function computeFileSha256(filePath: string): string {
  const bytes = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function computeBufferSha256(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function writeBackupManifest(backupPath: string, manifest: BackupManifest): void {
  const manifestPath = `${backupPath}.manifest.json`;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
}

function stableProjectId(ownerUid: string, resolvedPath: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${ownerUid}::${resolvedPath}`)
    .digest('hex')
    .slice(0, 16);
  return `proj-${hash}`;
}

export const IGNORED_DIRS = new Set([
  '.git',
  '.venv',
  '__pycache__',
  'node_modules',
  'dist',
  'build',
  '.pytest_cache',
  '.mypy_cache',
]);

function buildForbiddenSystemPaths(): string[] {
  const base = [
    '/',
    '/bin',
    '/boot',
    '/dev',
    '/etc',
    '/lib',
    '/lib64',
    '/proc',
    '/root',
    '/run',
    '/sbin',
    '/sys',
    '/usr',
    '/var',
  ];
  const home = os.homedir();
  if (home && home !== '/') {
    base.push(
      path.join(home, '.ssh'),
      path.join(home, '.aws'),
      path.join(home, '.gnupg'),
      path.join(home, '.config'),
      path.join(home, '.kube'),
      path.join(home, '.docker')
    );
  }
  return Array.from(new Set(base.map((p) => path.resolve(p))));
}

export const FORBIDDEN_SYSTEM_PATHS: string[] = buildForbiddenSystemPaths();

export function isForbiddenSystemPath(resolvedPath: string): boolean {
  const normalized = path.resolve(resolvedPath);
  if (normalized.startsWith(`${SANDBOX_ROOT}${path.sep}`)) {
    return false;
  }
  return FORBIDDEN_SYSTEM_PATHS.some((forbidden) => {
    if (forbidden === '/') {
      return normalized === '/';
    }
    return normalized === forbidden || normalized.startsWith(`${forbidden}${path.sep}`);
  });
}

export const SENSITIVE_FILENAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  'providers.json',
  'secrets.json',
  'credentials.json',
  'id_rsa',
  'id_ed25519',
]);

export const SENSITIVE_SUFFIXES = ['.pem', '.key'];

export function isSensitiveFilename(filename: string): boolean {
  const lower = filename.toLowerCase();
  return (
    SENSITIVE_FILENAMES.has(filename) ||
    lower.startsWith('.env.') ||
    SENSITIVE_SUFFIXES.some((suffix) => lower.endsWith(suffix))
  );
}

function formatTimestamp(): string {
  const now = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const micro = String(now.getMilliseconds() * 1000).padStart(6, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}_${micro}`;
}

export interface WorkspaceActor {
  agentId?: string;
  agentName?: string;
  summary?: string;
}

export class WorkspaceManager {
  private ownerStates = new Map<string, OwnerWorkspaceState>();
  private backupIndex = new Map<string, BackupRecord>();
  private events = new EventEmitter();
  private artifactStore: LocalCasArtifactStore;
  private remoteArtifactStore: ProjectArtifactStore;
  private artifactOutbox: ArtifactSyncOutbox;
  private autoSnapshotTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private autoBackupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastAllocatedVersionNumbers = new Map<string, number>();
  private remoteHighWaterVersionNumbers = new Map<string, number>();
  private snapshotSeqCounter = 0;

  constructor(options?: { remoteArtifactStore?: ProjectArtifactStore; persistOutbox?: boolean }) {
    fs.mkdirSync(SANDBOX_ROOT, { recursive: true });
    fs.mkdirSync(BACKUPS_ROOT, { recursive: true });
    fs.mkdirSync(VERSIONS_ROOT, { recursive: true });
    fs.mkdirSync(ARTIFACTS_ROOT, { recursive: true });
    this.artifactStore = new LocalCasArtifactStore(DATA_ROOT, {
      isEphemeral: IS_EPHEMERAL_CONTAINER,
    });
    this.remoteArtifactStore = options?.remoteArtifactStore || new GitHubArtifactStore();
    this.artifactOutbox = new ArtifactSyncOutbox(DATA_ROOT, this.remoteArtifactStore, {
      shouldPersist: options?.persistOutbox ?? SHOULD_PERSIST_WORKSPACE_STATE,
    });
    if (IS_EPHEMERAL_CONTAINER && process.env.NODE_ENV !== 'test') {
      console.warn(
        '[Minato Workspace] ADVERTENCIA: El directorio de datos usa almacenamiento efímero sin volumen persistente configurado (MINATO_DATA_DIR). El almacén CAS local protege entre reinicios de proceso del mismo contenedor, pero no ante reemplazo de instancia.'
      );
    }
    this.getOrCreateOwnerState('local');
  }

  private scheduleAutoSnapshot(
    ownerUid: string,
    projectPath: string,
    reasonLabel: string,
    trigger: ProjectVersionSnapshot['trigger'] = 'file_edit'
  ): void {
    const rec = this.getProjectRecord(projectPath, ownerUid);
    if (!rec || rec.deletedAt) return;
    const key = `${rec.ownerUid}::${rec.projectId}`;
    const prevTimer = this.autoSnapshotTimers.get(key);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => {
      this.autoSnapshotTimers.delete(key);
      try {
        const latestRec = this.getProjectRecord(rec.projectId, rec.ownerUid);
        if (!latestRec || latestRec.deletedAt || !fs.existsSync(latestRec.path)) return;
        if (this.isMetadataStubOnlyDir(latestRec.path)) return;
        const latestCas = this.artifactStore.listProjectVersionsSync(
          latestRec.ownerUid,
          latestRec.projectId
        )[0];
        const preview = buildProjectManifestSync(latestRec.path, {
          projectId: latestRec.projectId,
          ownerUid: latestRec.ownerUid,
          versionId: 'probe',
          versionNumber: 0,
          label: 'probe',
          summary: '',
          actorName: 'Sistema',
          trigger,
          ignoredDirs: IGNORED_DIRS,
        });
        const dirsEqual =
          JSON.stringify(preview.directories || []) ===
          JSON.stringify(latestCas?.directories || []);
        if (latestCas && latestCas.treeHash === preview.treeHash && dirsEqual) {
          return;
        }
        this.createProjectVersionSnapshot(
          latestRec.projectId,
          {
            label: reasonLabel,
            summary: 'Snapshot automático de protección de cambios',
            actorName: trigger === 'agent' ? 'Agente' : 'Sistema',
            trigger,
          },
          latestRec.ownerUid
        );
      } catch {
        // Auto-snapshot failure must never crash background timer
      }
    }, 350);
    timer.unref?.();
    this.autoSnapshotTimers.set(key, timer);
  }

  scheduleAutoBackup(ownerUid: string, projectId: string): void {
    if (!this.remoteArtifactStore.getStatus().configured) return;
    const normUid = normalizeOwnerUid(ownerUid);
    const key = `${normUid}::${projectId}`;
    const prevTimer = this.autoBackupTimers.get(key);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => {
      this.autoBackupTimers.delete(key);
      void this.flushArtifactOutbox({ ownerUid: normUid, projectId }).catch(() => {
        // Retry automatically via outbox backoff / periodic timer
      });
    }, 150);
    timer.unref?.();
    this.autoBackupTimers.set(key, timer);
  }

  private syncOutboxStatusesToState(ownerUid?: string): void {
    for (const [uid, st] of this.ownerStates.entries()) {
      if (ownerUid && uid !== normalizeOwnerUid(ownerUid)) continue;
      let changed = false;
      st.projects = st.projects.map((p) => {
        const outboxRec = this.artifactOutbox.getProjectStatus(st.ownerUid, p.projectId);
        if (!outboxRec) return p;
        if (
          p.persistenceStatus !== outboxRec.persistenceStatus ||
          p.lastRemoteBackupAt !== outboxRec.lastRemoteBackupAt ||
          p.lastRemoteVersionId !== outboxRec.lastRemoteVersionId ||
          p.lastVerifiedAt !== outboxRec.lastVerifiedAt ||
          p.lastBackupError !== outboxRec.lastError
        ) {
          changed = true;
          return {
            ...p,
            persistenceStatus: outboxRec.persistenceStatus,
            ...(outboxRec.lastRemoteBackupAt ? { lastRemoteBackupAt: outboxRec.lastRemoteBackupAt } : {}),
            ...(outboxRec.lastRemoteVersionId ? { lastRemoteVersionId: outboxRec.lastRemoteVersionId } : {}),
            ...(outboxRec.lastVerifiedAt ? { lastVerifiedAt: outboxRec.lastVerifiedAt } : {}),
            lastBackupError: outboxRec.lastError,
          };
        }
        return p;
      });
      if (changed) {
        this.saveWorkspaceState(st);
      }
    }
  }

  getArtifactStoreRoot(): string {
    return this.artifactStore.getRootDir();
  }

  getPersistenceSystemStatus(): {
    adapters: ArtifactAdapterStatus[];
    remoteConfigured: boolean;
    remoteStateCode: RemoteBackupStateCode;
    pendingBackups: number;
    failedBackups: number;
    ephemeralContainerWarning: boolean;
    lastStoreError: string | null;
    requiresBilling: false;
  } {
    const adapters = [
      this.artifactStore.getStatus(),
      this.remoteArtifactStore.getStatus(),
    ];
    const summary = this.artifactOutbox.getSummary(adapters, IS_EPHEMERAL_CONTAINER);
    const remoteStateCode: RemoteBackupStateCode =
      this.remoteArtifactStore instanceof GitHubArtifactStore
        ? this.remoteArtifactStore.getRemoteStateCode()
        : summary.remoteConfigured
          ? summary.failedBackups > 0
            ? 'REMOTE_BACKUP_FAILED'
            : 'BACKUP_REMOTE_VERIFIED'
          : 'REMOTE_BACKUP_NOT_CONFIGURED';
    return {
      ...summary,
      remoteStateCode,
    };
  }

  async flushArtifactOutbox(options?: {
    ownerUid?: string;
    projectId?: string;
    forceRetry?: boolean;
  }): Promise<{ processed: number; succeeded: number; failed: number }> {
    for (const [k, t] of this.autoBackupTimers.entries()) {
      const [tUid, tPid] = k.split('::');
      if (
        (!options?.ownerUid || tUid === normalizeOwnerUid(options.ownerUid)) &&
        (!options?.projectId || tPid === options.projectId)
      ) {
        clearTimeout(t);
        this.autoBackupTimers.delete(k);
      }
    }
    const res = await this.artifactOutbox.flushPending(
      (ownerUid, projectId, versionId) =>
        this.artifactStore.getVersionManifest(ownerUid, projectId, versionId),
      {
        ...options,
        readBlobBuffer: (ownerUid, sha256) =>
          this.artifactStore.readBlobBufferSync(ownerUid, sha256),
      }
    );
    this.syncOutboxStatusesToState(options?.ownerUid);
    return res;
  }

  getPendingRemoteBackupOwners(): string[] {
    return this.artifactOutbox.listOwnerUidsWithPending();
  }

  async listRemoteBackedUpProjects(
    ownerUid: string,
    options?: { includeDiagnostics?: boolean }
  ): Promise<string[]> {
    if (typeof this.remoteArtifactStore.listBackedUpProjects === 'function') {
      return this.remoteArtifactStore.listBackedUpProjects(ownerUid, options);
    }
    return [];
  }

  async listRemoteProjectVersions(
    ownerUid: string,
    projectId: string
  ): Promise<ProjectArtifactManifest[]> {
    if (!this.remoteArtifactStore.getStatus().configured) return [];
    return this.remoteArtifactStore.listProjectVersions(ownerUid, projectId);
  }

  /**
   * Audits all local & CAS projects owned by `ownerUid`, skips internal diagnostics,
   * trashed projects, and metadata-only stubs, enqueues missing versions via
   * ArtifactSyncOutbox, uploads them from LocalCasArtifactStore (by SHA-256),
   * refuses to overwrite conflicting remote versions, and verifies every uploaded
   * version via remote GET + SHA-256/treeHash.
   */
  async syncExistingProjectsToRemote(
    ownerUid = 'local',
    options?: { dryRun?: boolean }
  ): Promise<{
    ok: boolean;
    executedAt: string;
    ownerUid: string;
    dataRoot: string;
    remoteConfigured: boolean;
    dryRun: boolean;
    localProjectsFound: number;
    realProjectsFound: number;
    projectsBackedUp: number;
    projectsAlreadySynced: number;
    filesSynced: number;
    versionsBackedUp: string[];
    versionsAlreadyVerified: string[];
    skippedProjects: Array<{ projectId: string; name?: string; reason: string; detail: string }>;
    errors: Array<{ projectId: string; versionId?: string; message: string }>;
    remoteVerification: Array<{
      projectId: string;
      versionId: string;
      ok: boolean;
      status: string;
      checkedFiles: number;
      treeHash: string;
      detail: string;
    }>;
    systemStatus: ReturnType<WorkspaceManager['getPersistenceSystemStatus']>;
  }> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const executedAt = new Date().toISOString();
    const dryRun = Boolean(options?.dryRun);
    const remoteConfigured = Boolean(this.remoteArtifactStore.getStatus().configured);

    const skippedProjects: Array<{ projectId: string; name?: string; reason: string; detail: string }> = [];
    const errors: Array<{ projectId: string; versionId?: string; message: string }> = [];
    const remoteVerification: Array<{
      projectId: string;
      versionId: string;
      ok: boolean;
      status: string;
      checkedFiles: number;
      treeHash: string;
      detail: string;
    }> = [];
    const versionsBackedUp: string[] = [];
    const versionsAlreadyVerified: string[] = [];
    let filesSynced = 0;

    const isInternalSyntheticId = (projectId: string): boolean => {
      const lower = projectId.toLowerCase();
      return (
        lower === '_diagnostics' ||
        lower.startsWith('_e2e_backup_test_') ||
        lower.startsWith('.restore-staging-') ||
        lower.startsWith('.gh-restore-staging-') ||
        lower.startsWith('.')
      );
    };

    // 1. Discover candidates from workspace state AND LocalCasArtifactStore
    const candidates = new Map<
      string,
      {
        projectId: string;
        name?: string;
        sourceDir?: string;
        deletedAt?: string;
        fromState: boolean;
      }
    >();

    for (const p of state.projects) {
      candidates.set(p.projectId, {
        projectId: p.projectId,
        name: p.name,
        sourceDir: p.path,
        deletedAt: p.deletedAt || undefined,
        fromState: true,
      });
    }

    for (const casProjectId of this.artifactStore.listProjectsSync(state.ownerUid)) {
      if (!candidates.has(casProjectId)) {
        candidates.set(casProjectId, {
          projectId: casProjectId,
          name: casProjectId,
          fromState: false,
        });
      }
    }

    const localProjectsFound = candidates.size;
    const realProjects: Array<{
      projectId: string;
      name: string;
      sourceDir?: string;
      casVersions: ProjectArtifactManifest[];
      needsLocalSnapshot: boolean;
      localFileCount: number;
    }> = [];

    for (const item of candidates.values()) {
      if (isInternalSyntheticId(item.projectId)) {
        skippedProjects.push({
          projectId: item.projectId,
          name: item.name,
          reason: 'test_or_diagnostic',
          detail: 'Directorio interno de diagnóstico o prueba E2E; excluido de proyectos reales.',
        });
        continue;
      }

      if (item.deletedAt) {
        skippedProjects.push({
          projectId: item.projectId,
          name: item.name,
          reason: 'trashed',
          detail: 'Proyecto en papelera; omitido para evitar respaldos no deseados.',
        });
        continue;
      }

      const casVersions = this.artifactStore
        .listProjectVersionsSync(state.ownerUid, item.projectId)
        .slice()
        .sort((a, b) => {
          if (a.versionNumber !== b.versionNumber) return a.versionNumber - b.versionNumber;
          return a.createdAt.localeCompare(b.createdAt);
        }); // strictly oldest -> newest

      const hasLocalDir = Boolean(
        item.sourceDir && fs.existsSync(item.sourceDir) && fs.statSync(item.sourceDir).isDirectory()
      );
      const localCount = hasLocalDir && item.sourceDir ? this.countProjectEntries(item.sourceDir).fileCount : 0;
      const isStubOnly =
        hasLocalDir && item.sourceDir ? this.isMetadataStubOnlyDir(item.sourceDir, localCount) : false;

      if (casVersions.length === 0 && !hasLocalDir) {
        skippedProjects.push({
          projectId: item.projectId,
          name: item.name,
          reason: 'source_missing',
          detail: 'Solo existe registro de metadatos; no se encontraron archivos locales ni blobs en CAS.',
        });
        continue;
      }

      if (casVersions.length === 0 && isStubOnly) {
        skippedProjects.push({
          projectId: item.projectId,
          name: item.name,
          reason: 'metadata_only',
          detail: 'La carpeta contiene únicamente metadatos (.minato-project.json / README.md) sin código fuente.',
        });
        continue;
      }

      let needsLocalSnapshot = false;
      if (hasLocalDir && !isStubOnly && item.sourceDir) {
        const probeManifest = buildProjectManifestSync(item.sourceDir, {
          projectId: item.projectId,
          ownerUid: state.ownerUid,
          versionId: 'probe',
          versionNumber: 0,
          label: 'probe',
          summary: '',
          actorName: 'Sistema',
          trigger: 'manual',
          ignoredDirs: IGNORED_DIRS,
        });
        if (probeManifest.fileCount === 0 && casVersions.length === 0) {
          skippedProjects.push({
            projectId: item.projectId,
            name: item.name,
            reason: 'empty_or_excluded_only',
            detail: 'No contiene archivos respaldables (solo archivos excluidos o vacíos).',
          });
          continue;
        }
        needsLocalSnapshot =
          probeManifest.fileCount > 0 &&
          !casVersions.some((v) => v.treeHash === probeManifest.treeHash);
      }

      realProjects.push({
        projectId: item.projectId,
        name: item.name || item.projectId,
        sourceDir: hasLocalDir && !isStubOnly ? item.sourceDir : undefined,
        casVersions,
        needsLocalSnapshot,
        localFileCount: localCount,
      });
    }

    const realProjectsFound = realProjects.length;
    const backedUpProjectIds = new Set<string>();
    const alreadySyncedProjectIds = new Set<string>();
    const queuedVersions: Array<{ projectId: string; manifest: ProjectArtifactManifest }> = [];

    if (!dryRun && remoteConfigured) {
      for (const proj of realProjects) {
        // Ensure latest local state is captured in LocalCasArtifactStore without mutating sourceDir
        if (proj.needsLocalSnapshot && proj.sourceDir) {
          try {
            this.createProjectVersionSnapshot(
              proj.projectId,
              {
                label: 'Respaldo inicial',
                summary: 'Sincronización inicial hacia GitHub privado',
                actorName: 'Sistema',
                trigger: 'manual',
                enqueueRemote: false,
              },
              state.ownerUid
            );
            proj.casVersions = this.artifactStore
              .listProjectVersionsSync(state.ownerUid, proj.projectId)
              .slice()
              .sort((a, b) => {
                if (a.versionNumber !== b.versionNumber) return a.versionNumber - b.versionNumber;
                return a.createdAt.localeCompare(b.createdAt);
              });
          } catch (err) {
            errors.push({
              projectId: proj.projectId,
              message: `Error creando snapshot local CAS: ${err instanceof Error ? err.message : String(err)}`,
            });
            continue;
          }
        }

        let projectAllAlreadySynced = proj.casVersions.length > 0;
        let projectHadQueue = false;
        let projectHadError = false;

        for (const manifest of proj.casVersions) {
          const casCheck = this.artifactStore.verifyVersionSync(
            state.ownerUid,
            proj.projectId,
            manifest.versionId
          );
          if (!casCheck.ok) {
            projectAllAlreadySynced = false;
            projectHadError = true;
            errors.push({
              projectId: proj.projectId,
              versionId: manifest.versionId,
              message: `Integridad CAS comprometida; omitida de subida: ${casCheck.detail}`,
            });
            continue;
          }

          let remoteManifest: ProjectArtifactManifest | null = null;
          try {
            remoteManifest = await this.remoteArtifactStore.getVersionManifest(
              state.ownerUid,
              proj.projectId,
              manifest.versionId
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            projectAllAlreadySynced = false;
            projectHadError = true;
            errors.push({
              projectId: proj.projectId,
              versionId: manifest.versionId,
              message: msg,
            });
            // Fail fast on missing Firebase Auth token without hammering remaining versions
            if (/AUTH_REQUIRED|FIREBASE_TOKEN_UNAVAILABLE/i.test(msg)) {
              return {
                ok: false,
                executedAt,
                ownerUid: state.ownerUid,
                dataRoot: DATA_ROOT,
                remoteConfigured,
                dryRun,
                localProjectsFound,
                realProjectsFound,
                projectsBackedUp: 0,
                projectsAlreadySynced: 0,
                filesSynced: 0,
                versionsBackedUp: [],
                versionsAlreadyVerified: [],
                skippedProjects,
                errors,
                remoteVerification,
                systemStatus: this.getPersistenceSystemStatus(),
              };
            }
            continue;
          }

          if (remoteManifest) {
            this.recordRemoteVersionHighWater(
              state.ownerUid,
              proj.projectId,
              Math.max(
                remoteManifest.versionNumber || 0,
                parseVersionNumberFromId(remoteManifest.versionId)
              )
            );
            if (remoteManifest.treeHash !== manifest.treeHash) {
              projectAllAlreadySynced = false;
              projectHadError = true;
              errors.push({
                projectId: proj.projectId,
                versionId: manifest.versionId,
                message: `Conflicto de versión remota: ${manifest.versionId} ya existe en GitHub con treeHash ${remoteManifest.treeHash.slice(0, 12)} (local ${manifest.treeHash.slice(0, 12)}). No se sobrescribió.`,
              });
              continue;
            }
            const verifyExisting = await this.remoteArtifactStore.verifyVersion(
              state.ownerUid,
              proj.projectId,
              manifest.versionId
            );
            if (verifyExisting.ok) {
              versionsAlreadyVerified.push(`${proj.projectId}@${manifest.versionId}`);
              remoteVerification.push({
                projectId: proj.projectId,
                versionId: manifest.versionId,
                ok: true,
                status: verifyExisting.status,
                checkedFiles: verifyExisting.checkedFiles,
                treeHash: manifest.treeHash,
                detail: verifyExisting.detail,
              });
              continue;
            }
          }

          // Enqueue into ArtifactSyncOutbox for CAS-backed upload (works even without sourceDir)
          projectAllAlreadySynced = false;
          projectHadQueue = true;
          this.artifactOutbox.recordLocalSnapshotVerified({
            ownerUid: state.ownerUid,
            projectId: proj.projectId,
            versionId: manifest.versionId,
            versionNumber: manifest.versionNumber,
            treeHash: manifest.treeHash,
            fileCount: manifest.fileCount,
            totalBytes: manifest.totalBytes,
            excludedFileCount: manifest.excludedFiles.length,
            sourceDir: proj.sourceDir || path.join(this.artifactStore.getRootDir(), 'projects', safeOwnerSlug(state.ownerUid), safeSegment(proj.projectId)),
            enqueueRemote: true,
            forceEnqueue: Boolean(remoteManifest && remoteManifest.treeHash === manifest.treeHash),
          });
          queuedVersions.push({ projectId: proj.projectId, manifest });
        }

        if (projectAllAlreadySynced && !projectHadQueue && !projectHadError) {
          alreadySyncedProjectIds.add(proj.projectId);
        }
      }

      // 2. Flush queued versions via ArtifactSyncOutbox (strictly from LocalCasArtifactStore by SHA-256)
      if (queuedVersions.length > 0) {
        await this.flushArtifactOutbox({
          ownerUid: state.ownerUid,
          forceRetry: true,
        });
      }

      // 3. Independently verify every queued version remotely via GET + SHA-256
      for (const q of queuedVersions) {
        try {
          const vRes = await this.remoteArtifactStore.verifyVersion(
            state.ownerUid,
            q.projectId,
            q.manifest.versionId
          );
          remoteVerification.push({
            projectId: q.projectId,
            versionId: q.manifest.versionId,
            ok: vRes.ok,
            status: vRes.status,
            checkedFiles: vRes.checkedFiles,
            treeHash: q.manifest.treeHash,
            detail: vRes.detail,
          });
          if (vRes.ok) {
            backedUpProjectIds.add(q.projectId);
            versionsBackedUp.push(`${q.projectId}@${q.manifest.versionId}`);
            filesSynced += q.manifest.fileCount;
          } else {
            const outboxRec = this.artifactOutbox.getProjectStatus(state.ownerUid, q.projectId);
            errors.push({
              projectId: q.projectId,
              versionId: q.manifest.versionId,
              message: outboxRec?.lastError || vRes.detail,
            });
          }
        } catch (err) {
          errors.push({
            projectId: q.projectId,
            versionId: q.manifest.versionId,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return {
      ok: errors.length === 0 && (remoteConfigured || dryRun),
      executedAt,
      ownerUid: state.ownerUid,
      dataRoot: DATA_ROOT,
      remoteConfigured,
      dryRun,
      localProjectsFound,
      realProjectsFound,
      projectsBackedUp: backedUpProjectIds.size,
      projectsAlreadySynced: alreadySyncedProjectIds.size,
      filesSynced,
      versionsBackedUp,
      versionsAlreadyVerified,
      skippedProjects,
      errors,
      remoteVerification,
      systemStatus: this.getPersistenceSystemStatus(),
    };
  }

  private manifestToVersionSnapshot(
    m: ProjectArtifactManifest,
    remoteBackedUp = false
  ): ProjectVersionSnapshot {
    return {
      versionId: m.versionId,
      projectId: m.projectId,
      versionNumber: m.versionNumber,
      label: m.label,
      summary: m.summary,
      actorName: m.actorName,
      trigger: m.trigger,
      createdAt: m.createdAt,
      fileCount: m.fileCount,
      files: m.files.map((f) => ({
        path: f.path,
        size: f.size,
        sha256: f.sha256,
      })),
      treeHash: m.treeHash,
      totalBytes: m.totalBytes,
      complete: m.complete,
      ...(m.directories && m.directories.length > 0 ? { directories: m.directories } : {}),
      excludedFiles: m.excludedFiles,
      artifactStatus: remoteBackedUp ? 'BACKED_UP_VERIFIED' : 'LOCAL_ONLY',
      integrityVerified: true,
      remoteBackedUp,
    };
  }

  private isMinimalStarterManifest(files: Array<{ path: string }>): boolean {
    if (files.length === 0) return true;
    const starterSet = new Set(['README.md', 'project.json', '.minato-project.json']);
    return files.every((f) => starterSet.has(f.path));
  }

  verifyProjectIntegrity(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): {
    projectId: string;
    versionId?: string;
    persistenceStatus: ArtifactPersistenceStatus;
    verifyResult: ArtifactVerifyResult;
  } {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.resolveProjectOrThrow(state, projectIdOrPath);
    const casVersions = this.artifactStore.listProjectVersionsSync(state.ownerUid, rec.projectId);
    const latest = casVersions[0];

    if (!fs.existsSync(rec.path) || !fs.statSync(rec.path).isDirectory()) {
      this.artifactOutbox.markProjectStatus(state.ownerUid, rec.projectId, 'SOURCE_MISSING', {
        error: 'El directorio local del proyecto no existe.',
      });
      return {
        projectId: rec.projectId,
        versionId: latest?.versionId,
        persistenceStatus: 'SOURCE_MISSING',
        verifyResult: {
          ok: false,
          status: 'missing',
          expectedTreeHash: latest?.treeHash || '',
          actualTreeHash: '',
          checkedFiles: latest?.fileCount || 0,
          missingFiles: latest?.files.map((f) => f.path) || [],
          corruptedFiles: [],
          extraFiles: [],
          detail: 'El directorio local del proyecto no existe.',
        },
      };
    }

    if (this.isMetadataStubOnlyDir(rec.path)) {
      this.artifactOutbox.markProjectStatus(state.ownerUid, rec.projectId, 'METADATA_ONLY', {
        error: 'Solo existen metadatos locales; falta el código fuente original.',
      });
      return {
        projectId: rec.projectId,
        versionId: latest?.versionId,
        persistenceStatus: 'METADATA_ONLY',
        verifyResult: {
          ok: false,
          status: 'missing',
          expectedTreeHash: latest?.treeHash || '',
          actualTreeHash: '',
          checkedFiles: 0,
          missingFiles: [],
          corruptedFiles: [],
          extraFiles: [],
          detail: 'La carpeta contiene únicamente metadatos de recuperación (sin código fuente original).',
        },
      };
    }

    if (!latest) {
      return {
        projectId: rec.projectId,
        persistenceStatus: 'LOCAL_ONLY',
        verifyResult: {
          ok: false,
          status: 'partial',
          expectedTreeHash: '',
          actualTreeHash: '',
          checkedFiles: 0,
          missingFiles: [],
          corruptedFiles: [],
          extraFiles: [],
          detail: 'No existe un manifiesto SHA-256 previo. Crea un respaldo para verificar integridad.',
        },
      };
    }

    const dirCheck = verifyDirectoryAgainstManifest(rec.path, latest);
    const verifiedAt = new Date().toISOString();
    const outboxRec = this.artifactOutbox.getProjectStatus(state.ownerUid, rec.projectId);
    let persistenceStatus: ArtifactPersistenceStatus;
    if (!dirCheck.ok) {
      persistenceStatus = dirCheck.status === 'missing' ? 'SOURCE_MISSING' : 'INTEGRITY_FAILED';
      this.artifactOutbox.markProjectStatus(state.ownerUid, rec.projectId, persistenceStatus, {
        error: dirCheck.detail,
        verifiedAt,
      });
    } else {
      persistenceStatus =
        outboxRec?.persistenceStatus === 'BACKED_UP_VERIFIED' && outboxRec.treeHash === latest.treeHash
          ? 'BACKED_UP_VERIFIED'
          : outboxRec?.pendingCount
            ? 'BACKUP_PENDING'
            : 'LOCAL_ONLY';
      this.artifactOutbox.markProjectStatus(state.ownerUid, rec.projectId, persistenceStatus, {
        error: undefined,
        verifiedAt,
      });
    }

    const idx = state.projects.findIndex((p) => p.projectId === rec.projectId);
    if (idx >= 0) {
      state.projects[idx] = {
        ...state.projects[idx],
        persistenceStatus,
        treeHash: dirCheck.ok ? latest.treeHash : state.projects[idx].treeHash,
        lastVerifiedAt: verifiedAt,
        lastBackupError: dirCheck.ok ? undefined : dirCheck.detail,
      };
      this.saveWorkspaceState(state);
    }

    return {
      projectId: rec.projectId,
      versionId: latest.versionId,
      persistenceStatus,
      verifyResult: dirCheck,
    };
  }

  async triggerProjectBackup(
    projectIdOrPath: string,
    ownerUid = 'local',
    options?: { label?: string; summary?: string; actorName?: string }
  ): Promise<{
    snapshot: ProjectVersionSnapshot;
    persistence: ProjectPersistenceRecord | undefined;
    remoteResult: { processed: number; succeeded: number; failed: number };
    systemStatus: ReturnType<WorkspaceManager['getPersistenceSystemStatus']>;
  }> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.resolveProjectOrThrow(state, projectIdOrPath);
    if (!fs.existsSync(rec.path) || this.isMetadataStubOnlyDir(rec.path)) {
      throw new WorkspaceProjectError(
        'PROJECT_INVALID',
        'No se puede respaldar un proyecto sin código fuente local (solo metadatos).',
        409
      );
    }
    const snapshot = this.createProjectVersionSnapshot(
      rec.projectId,
      {
        label: options?.label?.trim() || `Respaldo verificado`,
        summary: options?.summary?.trim() || 'Respaldo completo verificado con SHA-256',
        actorName: options?.actorName || 'Usuario',
        trigger: 'manual',
      },
      state.ownerUid
    );
    const remoteResult = await this.flushArtifactOutbox({
      ownerUid: state.ownerUid,
      projectId: rec.projectId,
      forceRetry: true,
    });
    const persistence = this.artifactOutbox.getProjectStatus(state.ownerUid, rec.projectId);
    const systemStatus = this.getPersistenceSystemStatus();
    if (persistence?.persistenceStatus === 'BACKED_UP_VERIFIED') {
      snapshot.artifactStatus = 'BACKED_UP_VERIFIED';
      snapshot.remoteBackedUp = true;
    }
    return { snapshot, persistence, remoteResult, systemStatus };
  }

  getProjectPersistenceDetails(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): {
    projectId: string;
    persistence?: ProjectPersistenceRecord;
    casVersions: ProjectVersionSnapshot[];
    pendingOutbox: ReturnType<ArtifactSyncOutbox['listPendingEntries']>;
    systemStatus: ReturnType<WorkspaceManager['getPersistenceSystemStatus']>;
  } {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.resolveProjectOrThrow(state, projectIdOrPath);
    const persistence = this.artifactOutbox.getProjectStatus(state.ownerUid, rec.projectId);
    const casManifests = this.artifactStore.listProjectVersionsSync(state.ownerUid, rec.projectId);
    const casVersions = casManifests.map((m) =>
      this.manifestToVersionSnapshot(
        m,
        persistence?.persistenceStatus === 'BACKED_UP_VERIFIED' &&
          persistence.treeHash === m.treeHash
      )
    );
    const pendingOutbox = this.artifactOutbox
      .listPendingEntries(state.ownerUid)
      .filter((e) => e.projectId === rec.projectId);
    return {
      projectId: rec.projectId,
      persistence,
      casVersions,
      pendingOutbox,
      systemStatus: this.getPersistenceSystemStatus(),
    };
  }

  readVersionFileBuffer(
    projectIdOrPath: string,
    versionId: string,
    relPath: string,
    ownerUid = 'local'
  ): { buffer: Buffer; mimeType: string; sha256: string } {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.resolveProjectOrThrow(state, projectIdOrPath);
    const manifest = this.artifactStore.getVersionManifestSync(
      state.ownerUid,
      rec.projectId,
      versionId
    );
    if (manifest) {
      const buf = this.artifactStore.readVersionFileBufferSync(
        state.ownerUid,
        rec.projectId,
        versionId,
        relPath
      );
      if (buf) {
        const entry = manifest.files.find(
          (f) => f.path === relPath.split(/[\\/]+/).join('/')
        );
        return {
          buffer: buf,
          mimeType: entry?.mimeType || 'application/octet-stream',
          sha256: entry?.sha256 || computeBufferSha256(buf),
        };
      }
    }
    // Legacy VERSIONS_ROOT fallback
    const safeVid = path.basename(versionId);
    const filesDir = path.join(this.getProjectVersionsDir(state.ownerUid, rec.projectId), safeVid, 'files');
    if (fs.existsSync(filesDir) && isStrictlyInsideRoot(filesDir, VERSIONS_ROOT)) {
      const abs = path.resolve(filesDir, ...relPath.split(/[\\/]+/));
      if (isStrictlyInsideRoot(abs, filesDir) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const buf = fs.readFileSync(abs);
        return {
          buffer: buf,
          mimeType: 'application/octet-stream',
          sha256: computeBufferSha256(buf),
        };
      }
    }
    throw new WorkspaceProjectError('PROJECT_NOT_FOUND', 'Archivo no encontrado en la versión indicada.', 404);
  }

  async exportVersionZip(
    projectIdOrPath: string,
    versionId: string,
    ownerUid = 'local'
  ): Promise<{ filename: string; buffer: Buffer; fileCount: number; treeHash: string }> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.resolveProjectOrThrow(state, projectIdOrPath);
    const casManifest = this.artifactStore.getVersionManifestSync(
      state.ownerUid,
      rec.projectId,
      versionId
    );
    if (casManifest) {
      return this.artifactStore.exportVersionZipBuffer(
        state.ownerUid,
        rec.projectId,
        versionId
      );
    }
    // Legacy fallback if only in VERSIONS_ROOT
    const safeVid = path.basename(versionId);
    const filesDir = path.join(this.getProjectVersionsDir(state.ownerUid, rec.projectId), safeVid, 'files');
    if (!fs.existsSync(filesDir) || !isStrictlyInsideRoot(filesDir, VERSIONS_ROOT)) {
      throw new WorkspaceProjectError('PROJECT_NOT_FOUND', `Versión "${versionId}" no encontrada.`, 404);
    }
    const zip = new JSZip();
    let fileCount = 0;
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
        } else if (entry.isFile() && !isSecretExcludedFilename(entry.name)) {
          const rel = path.relative(filesDir, abs).split(path.sep).join('/');
          zip.file(rel, fs.readFileSync(abs));
          fileCount += 1;
        }
      }
    };
    walk(filesDir);
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    return {
      filename: `${rec.projectId}-${safeVid}.zip`,
      buffer,
      fileCount,
      treeHash: '',
    };
  }

  private getOrCreateOwnerState(ownerUid?: string): OwnerWorkspaceState {
    const uid = normalizeOwnerUid(ownerUid);
    const existing = this.ownerStates.get(uid);
    if (existing) return existing;

    const isLocal = uid === 'local';
    const slug = safeOwnerSlug(uid);
    const userSandboxRoot = isLocal
      ? SANDBOX_ROOT
      : path.resolve(SANDBOX_ROOT, slug);
    fs.mkdirSync(userSandboxRoot, { recursive: true });

    const stateFile = isLocal
      ? WORKSPACE_STATE_FILE
      : path.resolve(DATA_ROOT, `workspace-state-${slug}.json`);

    const state: OwnerWorkspaceState = {
      ownerUid: uid,
      userSandboxRoot,
      stateFile,
      activePath: '',
      projects: [],
      operations: [],
      fileAttributions: new Map<string, FileChangeAttribution>(),
      activityLog: [],
      demoSeedDismissed: false,
    };
    this.ownerStates.set(uid, state);
    const hadStateFile = SHOULD_PERSIST_WORKSPACE_STATE && fs.existsSync(state.stateFile);
    this.restorePersistedStateForState(state);
    this.discoverSandboxProjectsForState(state);
    const autoSeedDemoEnabled = process.env.MINATO_SEED_DEMO === 'true';
    if (
      autoSeedDemoEnabled &&
      !hadStateFile &&
      !state.demoSeedDismissed &&
      state.projects.length === 0
    ) {
      this.seedDefaultWorkspaceForState(state);
    }
    return state;
  }

  ensureDemoWorkspace(ownerUid = 'local'): string {
    const state = this.getOrCreateOwnerState(ownerUid);
    this.seedDefaultWorkspaceForState(state);
    this.saveWorkspaceState(state);
    return state.activePath;
  }

  writeProjectMetadataFile(
    projectDir: string,
    meta: {
      id: string;
      name: string;
      description?: string;
      type?: string;
      purpose?: string;
      ownerUid: string;
      framework?: string;
      language?: string;
      frontend?: string;
      backend?: string;
      database?: string;
      packageManager?: string;
      architecture?: string;
      features?: string[];
      dependencies?: string[];
      status?: string;
      createdAt?: string;
      updatedAt?: string;
    }
  ): string {
    const resolvedDir = this.validateProjectDir(projectDir);
    const now = new Date().toISOString();
    const metadataPath = path.join(resolvedDir, 'project.json');
    let existing: Record<string, unknown> = {};
    if (fs.existsSync(metadataPath)) {
      try {
        existing = JSON.parse(fs.readFileSync(metadataPath, 'utf-8')) as Record<string, unknown>;
      } catch {
        existing = {};
      }
    }
    const payload = {
      id: meta.id || (typeof existing.id === 'string' ? existing.id : stableProjectId(meta.ownerUid, resolvedDir)),
      name: meta.name || (typeof existing.name === 'string' ? existing.name : path.basename(resolvedDir)),
      description: meta.description ?? (typeof existing.description === 'string' ? existing.description : ''),
      type: meta.type ?? (typeof existing.type === 'string' ? existing.type : 'web'),
      purpose: meta.purpose ?? (typeof existing.purpose === 'string' ? existing.purpose : ''),
      ownerUid: meta.ownerUid,
      rootPath: resolvedDir,
      framework: meta.framework ?? (typeof existing.framework === 'string' ? existing.framework : 'unknown'),
      language: meta.language ?? (typeof existing.language === 'string' ? existing.language : 'TypeScript'),
      frontend: meta.frontend ?? (typeof existing.frontend === 'string' ? existing.frontend : ''),
      backend: meta.backend ?? (typeof existing.backend === 'string' ? existing.backend : ''),
      database: meta.database ?? (typeof existing.database === 'string' ? existing.database : ''),
      packageManager: meta.packageManager ?? (typeof existing.packageManager === 'string' ? existing.packageManager : 'npm'),
      architecture: meta.architecture ?? (typeof existing.architecture === 'string' ? existing.architecture : 'modular'),
      features: Array.isArray(meta.features) ? meta.features : Array.isArray(existing.features) ? existing.features : [],
      dependencies: Array.isArray(meta.dependencies) ? meta.dependencies : Array.isArray(existing.dependencies) ? existing.dependencies : [],
      status: meta.status ?? (typeof existing.status === 'string' ? existing.status : 'Nuevo'),
      createdAt: meta.createdAt || (typeof existing.createdAt === 'string' ? existing.createdAt : now),
      updatedAt: meta.updatedAt || now,
    };
    fs.writeFileSync(metadataPath, JSON.stringify(payload, null, 2), 'utf-8');
    return metadataPath;
  }

  getSandboxRoot(ownerUid?: string): string {
    return this.getOrCreateOwnerState(ownerUid).userSandboxRoot;
  }

  private toProjectRecord(
    state: OwnerWorkspaceState,
    raw: Partial<ProjectRecord> & { path: string; name?: string }
  ): ProjectRecord {
    const resolved = path.resolve(raw.path);
    const now = new Date().toISOString();
    return {
      projectId: raw.projectId || stableProjectId(state.ownerUid, resolved),
      ownerUid: state.ownerUid,
      name: raw.name?.trim() || path.basename(resolved) || resolved,
      path: resolved,
      description: raw.description || '',
      goal: raw.goal || '',
      projectType: raw.projectType || 'web',
      techStack: Array.isArray(raw.techStack) ? raw.techStack : [],
      customInstructions: raw.customInstructions || '',
      status: raw.status || 'Nuevo',
      archived: Boolean(raw.archived),
      deletedAt: raw.deletedAt ?? null,
      createdAt: raw.createdAt || now,
      updatedAt: raw.updatedAt || now,
      lastSavedAt: raw.lastSavedAt || now,
      lastActivityAt: raw.lastActivityAt || now,
      lastAgentAction: raw.lastAgentAction,
      lastError: raw.lastError,
      versionCount: typeof raw.versionCount === 'number' ? raw.versionCount : 0,
      errorCount: typeof raw.errorCount === 'number' ? raw.errorCount : 0,
    };
  }

  private saveWorkspaceState(state: OwnerWorkspaceState): void {
    if (!SHOULD_PERSIST_WORKSPACE_STATE) return;
    try {
      writeFileAtomicSync(
        state.stateFile,
        JSON.stringify(
          {
            activePath: state.activePath,
            projects: state.projects.map((p) => p.path),
            projectRecords: state.projects,
            demoSeedDismissed: Boolean(state.demoSeedDismissed),
          },
          null,
          2
        )
      );
      state.lastPersistenceError = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.lastPersistenceError = `Error guardando estado del workspace: ${msg}`;
      if (process.env.NODE_ENV !== 'test') {
        console.error(`[Minato Workspace] ${state.lastPersistenceError}`);
      }
    }
  }

  private discoverSandboxProjectsForState(state: OwnerWorkspaceState): void {
    try {
      const entries = fs.readdirSync(state.userSandboxRoot, { withFileTypes: true });
      const dirs = entries
        .filter((e) => {
          if (!e.isDirectory() || e.name.startsWith('.')) return false;
          // For local root, skip per-user sandbox directories (u-...)
          if (state.ownerUid === 'local' && e.name.startsWith('u-')) return false;
          return true;
        })
        .map((e) => {
          const full = path.join(state.userSandboxRoot, e.name);
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(full).mtimeMs;
          } catch {
            // ignore
          }
          return { name: e.name, path: full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const dir of dirs) {
        if (!state.projects.some((p) => p.path === dir.path)) {
          state.projects.push(
            this.toProjectRecord(state, { name: dir.name, path: dir.path })
          );
        }
      }
      state.projects = state.projects.slice(0, MAX_WORKSPACE_PROJECTS);
    } catch {
      // ignore discovery failures
    }
  }

  private restorePersistedStateForState(state: OwnerWorkspaceState): void {
    if (!SHOULD_PERSIST_WORKSPACE_STATE) return;
    try {
      if (!fs.existsSync(state.stateFile)) return;
      const raw = JSON.parse(
        fs.readFileSync(state.stateFile, 'utf-8')
      ) as {
        activePath?: string;
        projects?: string[];
        projectRecords?: ProjectRecord[];
        demoSeedDismissed?: boolean;
      };

      if (raw.demoSeedDismissed === true) {
        state.demoSeedDismissed = true;
      }

      if (Array.isArray(raw.projectRecords)) {
        for (const rec of raw.projectRecords) {
          if (!rec || typeof rec.path !== 'string' || !rec.path.trim()) continue;
          try {
            const validated = this.validateProjectDir(rec.path);
            const normalized = this.toProjectRecord(state, { ...rec, path: validated });
            const existingIdx = state.projects.findIndex(
              (p) =>
                (normalized.projectId && p.projectId === normalized.projectId) ||
                p.path === validated
            );
            if (existingIdx >= 0) {
              state.projects[existingIdx] = normalized;
            } else {
              state.projects.push(normalized);
            }
          } catch (err: unknown) {
            if (process.env.NODE_ENV !== 'test') {
              console.warn(
                `[Minato Workspace] Proyecto persistido no accesible al iniciar (${rec.projectId || rec.path}): ${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
        }
      } else if (Array.isArray(raw.projects)) {
        for (const p of raw.projects) {
          if (typeof p !== 'string' || !p.trim()) continue;
          try {
            const validated = this.validateProjectDir(p);
            if (!state.projects.some((item) => item.path === validated)) {
              state.projects.push(
                this.toProjectRecord(state, {
                  name: path.basename(validated) || validated,
                  path: validated,
                })
              );
            }
          } catch (err: unknown) {
            if (process.env.NODE_ENV !== 'test') {
              console.warn(
                `[Minato Workspace] Ruta persistida no accesible al iniciar (${p}): ${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
        }
      }
      state.projects = state.projects.slice(0, MAX_WORKSPACE_PROJECTS);

      if (typeof raw.activePath === 'string' && raw.activePath.trim()) {
        try {
          const validatedActive = this.validateProjectDir(raw.activePath);
          const existing = state.projects.find((p) => p.path === validatedActive);
          if (existing && !existing.deletedAt) {
            state.projects = [
              existing,
              ...state.projects.filter((p) => p.path !== validatedActive),
            ].slice(0, MAX_WORKSPACE_PROJECTS);
            state.activePath = validatedActive;
          } else if (!existing) {
            const created = this.toProjectRecord(state, {
              name: path.basename(validatedActive) || validatedActive,
              path: validatedActive,
            });
            state.projects = [created, ...state.projects].slice(0, MAX_WORKSPACE_PROJECTS);
            state.activePath = validatedActive;
          }
        } catch {
          // keep default activePath
        }
      }
      if (!state.activePath) {
        const fallback = state.projects.find((p) => {
          if (p.deletedAt || p.archived) return false;
          try {
            return fs.existsSync(p.path) && fs.statSync(p.path).isDirectory();
          } catch {
            return false;
          }
        });
        if (fallback) {
          state.activePath = fallback.path;
        }
      }
    } catch {
      // ignore malformed state file
    }
  }

  subscribeActivity(
    listener: (ev: LiveStudioActivityEvent) => void,
    ownerUid?: string
  ): () => void {
    const channel = ownerUid ? `activity:${normalizeOwnerUid(ownerUid)}` : 'activity';
    this.events.on(channel, listener);
    return () => {
      this.events.off(channel, listener);
    };
  }

  emitActivity(
    ev: Omit<LiveStudioActivityEvent, 'id' | 'timestamp'>,
    ownerUid = 'local'
  ): LiveStudioActivityEvent {
    const state = this.getOrCreateOwnerState(ownerUid);
    const full: LiveStudioActivityEvent = {
      ...ev,
      id: `act-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
    };
    state.activityLog.unshift(full);
    if (state.activityLog.length > 150) {
      state.activityLog.length = 150;
    }
    if (state.activePath) {
      const rec = state.projects.find((p) => p.path === state.activePath);
      if (rec) {
        rec.lastActivityAt = full.timestamp;
        if (ev.agentName) {
          rec.lastAgentAction = `${ev.agentName}: ${ev.message}`.slice(0, 180);
        }
        if (ev.status === 'error') {
          rec.errorCount = (rec.errorCount || 0) + 1;
          rec.lastError = ev.message;
          rec.status = 'Con errores';
        }
        rec.updatedAt = full.timestamp;
        this.saveWorkspaceState(state);
      }
    }
    this.events.emit(`activity:${state.ownerUid}`, full);
    this.events.emit('activity', full);
    return full;
  }

  listActivity(limit = 80, ownerUid = 'local'): LiveStudioActivityEvent[] {
    return this.getOrCreateOwnerState(ownerUid).activityLog.slice(0, limit);
  }

  private setFileAttribution(
    state: OwnerWorkspaceState,
    root: string,
    relPath: string,
    status: FileChangeAttribution['status'],
    actor?: WorkspaceActor,
    defaultSummary = ''
  ): void {
    const cleanRel = relPath.split(/[\\/]+/).join('/');
    const key = `${root}::${cleanRel}`;
    state.fileAttributions.set(key, {
      path: cleanRel,
      status,
      agentId: actor?.agentId || 'user',
      agentName: actor?.agentName || 'Usuario',
      timestamp: new Date().toISOString(),
      summary: actor?.summary || defaultSummary,
    });
  }

  listAttributions(workspacePath?: string, ownerUid = 'local'): FileChangeAttribution[] {
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = workspacePath
      ? this.assertPathAllowedForOwner(state, workspacePath)
      : state.activePath;
    if (!root) return [];
    const prefix = `${root}::`;
    const items: FileChangeAttribution[] = [];
    for (const [key, val] of state.fileAttributions.entries()) {
      if (key.startsWith(prefix)) {
        items.push(val);
      }
    }
    return items.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  private seedDefaultWorkspaceForState(state: OwnerWorkspaceState) {
    const demoDir = path.join(state.userSandboxRoot, 'minato-demo-api');
    const srcDir = path.join(demoDir, 'src');
    const testsDir = path.join(demoDir, 'tests');

    if (!fs.existsSync(demoDir)) {
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(testsDir, { recursive: true });

      fs.writeFileSync(
        path.join(demoDir, 'README.md'),
        `# Minato Demo Project\n\nProyecto de demostración dentro del sandbox de MINATO Beta.\nPuedes editar archivos, generar diffs, ejecutar pruebas y probar el Coding Agent.\n`,
        'utf-8'
      );

      fs.writeFileSync(
        path.join(srcDir, 'calculator.py'),
        `def add(a: float, b: float) -> float:\n    return a + b\n\n\ndef subtract(a: float, b: float) -> float:\n    return a - b\n\n\ndef divide(a: float, b: float) -> float:\n    if b == 0:\n        raise ValueError("Cannot divide by zero")\n    return a / b\n`,
        'utf-8'
      );

      fs.writeFileSync(
        path.join(testsDir, 'test_calculator.py'),
        `import unittest\nfrom src.calculator import add, subtract, divide\n\n\nclass TestCalculator(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n\n    def test_subtract(self):\n        self.assertEqual(subtract(10, 4), 6)\n\n    def test_divide(self):\n        self.assertEqual(divide(8, 2), 4)\n        with self.assertRaises(ValueError):\n            divide(5, 0)\n\n\nif __name__ == "__main__":\n    unittest.main()\n`,
        'utf-8'
      );
    }

    const resolvedDemo = this.validateProjectDir(demoDir);
    if (!state.projects.some((p) => p.path === resolvedDemo)) {
      state.projects.push(
        this.toProjectRecord(state, {
          name: path.basename(resolvedDemo) || 'minato-demo-api',
          path: resolvedDemo,
          description: 'Proyecto Python inicial con pruebas unitarias listas para ejecutar.',
          goal: 'Demo interactiva y sandbox seguro de MINATO Beta.',
          projectType: 'backend',
          techStack: ['Python', 'unittest'],
          status: 'En desarrollo',
        })
      );
    }
    if (!state.activePath) {
      state.activePath = resolvedDemo;
    }
  }

  private getBackupBucket(workspacePath?: string, ownerUid = 'local'): string {
    const state = this.getOrCreateOwnerState(ownerUid);
    const base = workspacePath || state.activePath;
    return crypto
      .createHash('sha1')
      .update(`${state.ownerUid}::${base}`)
      .digest('hex')
      .slice(0, 12);
  }

  private assertPathAllowedForOwner(
    state: OwnerWorkspaceState,
    folderPath: string
  ): string {
    const canonical = this.validateProjectDir(folderPath);
    if (state.ownerUid === 'local') {
      return canonical;
    }
    const sandboxPrefix = `${state.userSandboxRoot}${path.sep}`;
    if (
      canonical === state.userSandboxRoot ||
      canonical.startsWith(sandboxPrefix)
    ) {
      return canonical;
    }
    if (state.projects.some((p) => p.path === canonical && !p.deletedAt)) {
      return canonical;
    }
    throw new Error(
      'Acceso denegado: la ruta del proyecto no pertenece a tu espacio de trabajo autenticado.'
    );
  }

  private assertProjectWritable(state: OwnerWorkspaceState, rootPath: string): void {
    const resolved = path.resolve(rootPath);
    const rec = state.projects.find((p) => path.resolve(p.path) === resolved);
    if (!rec) return;
    if (rec.deletedAt) {
      throw new WorkspaceProjectError(
        'PROJECT_INVALID',
        `El proyecto "${rec.name}" está en la papelera. Restáuralo antes de modificar sus archivos.`,
        409
      );
    }
    if (rec.archived) {
      throw new WorkspaceProjectError(
        'PROJECT_INVALID',
        `El proyecto "${rec.name}" está archivado. Desarchívalo antes de modificar sus archivos.`,
        409
      );
    }
  }

  private getLatestBackupTimestamp(rootPath: string, ownerUid: string): string | undefined {
    const bucket = this.getBackupBucket(rootPath, ownerUid);
    const bucketDir = path.join(BACKUPS_ROOT, bucket);
    if (!fs.existsSync(bucketDir) || !isStrictlyInsideRoot(bucketDir, BACKUPS_ROOT)) {
      return undefined;
    }
    let latestMs = 0;
    const walk = (dir: string, depth: number) => {
      if (depth > 8) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1);
        else if (entry.isFile() && !entry.name.endsWith('.manifest.json')) {
          try {
            const mt = fs.statSync(full).mtimeMs;
            if (mt > latestMs) latestMs = mt;
          } catch {
            // ignore
          }
        }
      }
    };
    walk(bucketDir, 0);
    return latestMs > 0 ? new Date(latestMs).toISOString() : undefined;
  }

  recordOperation(
    action: string,
    target = '',
    detail = '',
    status = 'ok',
    project = '',
    ownerUid = 'local',
    meta?: { projectId?: string; actorType?: 'user' | 'agent' | 'system' | 'auto' }
  ): OperationRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const projectPath = project || state.activePath;
    const resolvedPath = projectPath ? path.resolve(projectPath) : '';
    const matched = resolvedPath
      ? state.projects.find((p) => path.resolve(p.path) === resolvedPath)
      : undefined;
    const inferredActor: 'user' | 'agent' | 'system' | 'auto' =
      meta?.actorType ||
      (action === 'recover_project' || action.startsWith('auto_')
        ? 'auto'
        : action.includes('agent')
          ? 'agent'
          : 'user');
    const entry: OperationRecord = {
      timestamp: new Date().toISOString().slice(0, 19),
      action,
      project: projectPath,
      target,
      detail,
      status,
      projectId: meta?.projectId || matched?.projectId,
      actorType: inferredActor,
    };
    state.operations.unshift(entry);
    if (state.operations.length > 200) {
      state.operations.length = 200;
    }
    return entry;
  }

  listOperations(limit = 50, ownerUid = 'local'): OperationRecord[] {
    return this.getOrCreateOwnerState(ownerUid).operations.slice(0, limit);
  }

  getActivePath(ownerUid = 'local'): string {
    return this.getOrCreateOwnerState(ownerUid).activePath;
  }

  listProjects(ownerUid = 'local'): WorkspaceProject[] {
    const state = this.getOrCreateOwnerState(ownerUid);
    return state.projects
      .filter((p) => !p.deletedAt && !p.archived)
      .map((p) => ({
        name: p.name,
        path: p.path,
        projectId: p.projectId,
        description: p.description,
        projectType: p.projectType,
        status: p.status,
        archived: p.archived,
        deletedAt: p.deletedAt,
        updatedAt: p.updatedAt,
      }));
  }

  listProjectRecords(
    ownerUid = 'local',
    options?: {
      includeArchived?: boolean;
      includeTrashed?: boolean;
      q?: string;
      status?: ProjectStatus | 'all';
      projectType?: ProjectType | 'all';
    }
  ): ProjectRecord[] {
    const state = this.getOrCreateOwnerState(ownerUid);
    let items = state.projects.map((p) => {
      let localExists = false;
      try {
        localExists = Boolean(p.path) && fs.existsSync(p.path) && fs.statSync(p.path).isDirectory();
      } catch {
        localExists = false;
      }
      let fileCount = 0;
      let folderCount = 0;
      let stubOnly = false;
      if (localExists) {
        const counts = this.countProjectEntries(p.path);
        fileCount = counts.fileCount;
        folderCount = counts.folderCount;
        stubOnly = this.isMetadataStubOnlyDir(p.path, fileCount);
      }
      const deletedBackupCount = localExists
        ? this.countDeletedBackups(p.path, state.ownerUid)
        : 0;
      const lastBackupAt = localExists
        ? this.getLatestBackupTimestamp(p.path, state.ownerUid)
        : undefined;
      const outboxRec = this.artifactOutbox.getProjectStatus(state.ownerUid, p.projectId);
      const casLatest = this.artifactStore.listProjectVersionsSync(state.ownerUid, p.projectId)[0];
      const hasVerifiedManifest = Boolean(casLatest && casLatest.treeHash);
      const derivedOutcome: ProjectRecoveryOutcome | undefined = !localExists
        ? 'pending_source_import'
        : stubOnly
          ? 'pending_source_import'
          : p.recoveryOutcome;
      const derivedSourceKind: ProjectRecoverySourceKind | undefined = !localExists || stubOnly
        ? 'metadata_only'
        : p.recoverySourceKind;
      const persistedStatus: ArtifactPersistenceStatus = !localExists
        ? 'SOURCE_MISSING'
        : stubOnly
          ? 'METADATA_ONLY'
          : outboxRec?.persistenceStatus ||
            p.persistenceStatus ||
            (hasVerifiedManifest ? 'LOCAL_ONLY' : 'LOCAL_ONLY');
      const integrityStatus: ProjectRecord['integrityStatus'] = !localExists
        ? 'missing_files'
        : stubOnly
          ? 'metadata_only'
          : persistedStatus === 'INTEGRITY_FAILED'
            ? 'corrupted'
            : p.recoveryOutcome === 'partial'
              ? 'partial'
              : hasVerifiedManifest
                ? 'verified'
                : 'unverified';
      return {
        ...p,
        localExists,
        fileCount,
        folderCount,
        deletedBackupCount,
        ...(lastBackupAt ? { lastBackupAt } : {}),
        integrityStatus,
        persistenceStatus: persistedStatus,
        metadataSyncStatus: p.syncStatus || 'local_only',
        treeHash: casLatest?.treeHash || outboxRec?.treeHash || p.treeHash,
        totalBytes: casLatest?.totalBytes ?? outboxRec?.totalBytes ?? p.totalBytes,
        excludedFileCount: casLatest?.excludedFiles.length ?? outboxRec?.excludedFileCount ?? p.excludedFileCount,
        lastLocalSnapshotAt: outboxRec?.lastLocalSnapshotAt || casLatest?.createdAt || p.lastLocalSnapshotAt,
        lastRemoteBackupAt: outboxRec?.lastRemoteBackupAt || p.lastRemoteBackupAt,
        lastRemoteVersionId: outboxRec?.lastRemoteVersionId || p.lastRemoteVersionId,
        lastVerifiedAt: outboxRec?.lastVerifiedAt || p.lastVerifiedAt,
        lastBackupError: outboxRec?.lastError || p.lastBackupError,
        versionCount: Math.max(p.versionCount || 0, this.artifactStore.listProjectVersionsSync(state.ownerUid, p.projectId).length),
        storageLocation: 'local' as const,
        recoveryState: !localExists
          ? ('missing_files' as const)
          : stubOnly
            ? ('needs_local_recovery' as const)
            : persistedStatus === 'INTEGRITY_FAILED'
              ? ('error' as const)
              : p.recoveryOutcome === 'partial'
                ? ('conflict' as const)
                : ('healthy' as const),
        ...(derivedOutcome ? { recoveryOutcome: derivedOutcome } : {}),
        ...(derivedSourceKind ? { recoverySourceKind: derivedSourceKind } : {}),
      };
    });
    if (!options?.includeTrashed) {
      items = items.filter((p) => !p.deletedAt);
    }
    if (!options?.includeArchived) {
      items = items.filter((p) => !p.archived);
    }
    if (options?.status && options.status !== 'all') {
      items = items.filter((p) => p.status === options.status);
    }
    if (options?.projectType && options.projectType !== 'all') {
      items = items.filter((p) => p.projectType === options.projectType);
    }
    if (options?.q?.trim()) {
      const needle = options.q.trim().toLowerCase();
      items = items.filter(
        (p) =>
          p.name.toLowerCase().includes(needle) ||
          p.description.toLowerCase().includes(needle) ||
          p.goal.toLowerCase().includes(needle) ||
          p.techStack.some((t) => t.toLowerCase().includes(needle))
      );
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getAuthorizedProjectPath(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): string | null {
    const key = String(projectIdOrPath || '').trim();
    if (!key) return null;
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.getProjectRecord(key, state.ownerUid);
    const candidate = rec && !rec.deletedAt ? rec.path : '';
    if (candidate) {
      try {
        return this.validateProjectDir(candidate, state.ownerUid);
      } catch {
        return null;
      }
    }
    try {
      const validated = this.validateProjectDir(key, state.ownerUid);
      const ownsDir =
        state.activePath === validated ||
        state.projects.some((p) => p.path === validated && !p.deletedAt);
      return ownsDir ? validated : null;
    } catch {
      return null;
    }
  }

  findProjectOwnerConflict(projectIdOrPath: string, ownerUid = 'local'): string | undefined {
    const key = String(projectIdOrPath || '').trim();
    if (!key) return undefined;
    const normalizedCurrent = normalizeOwnerUid(ownerUid);
    for (const [uid, st] of this.ownerStates.entries()) {
      if (uid === normalizedCurrent) continue;
      if (st.projects.some((p) => p.projectId === key)) {
        return uid;
      }
      try {
        const resolved = path.resolve(key);
        if (st.projects.some((p) => p.path === resolved)) {
          return uid;
        }
      } catch {
        // ignore invalid path
      }
    }
    return undefined;
  }

  private resolveProjectOrThrow(
    state: OwnerWorkspaceState,
    projectIdOrPath: string,
    notFoundMessage = 'Proyecto no encontrado.'
  ): ProjectRecord {
    const target = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (target) return target;
    if (this.findProjectOwnerConflict(projectIdOrPath, state.ownerUid)) {
      throw new WorkspaceProjectError(
        'PROJECT_OWNER_MISMATCH',
        'Acceso denegado: este proyecto pertenece a otro usuario.',
        403
      );
    }
    throw new WorkspaceProjectError('PROJECT_NOT_FOUND', notFoundMessage, 404);
  }

  getProjectRecord(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): ProjectRecord | undefined {
    const state = this.getOrCreateOwnerState(ownerUid);
    const key = String(projectIdOrPath || '').trim();
    if (!key) {
      const active = state.projects.find((p) => p.path === state.activePath);
      return active ? { ...active } : undefined;
    }
    const byId = state.projects.find((p) => p.projectId === key);
    if (byId) return { ...byId };
    try {
      const resolved = path.resolve(key);
      const byPath = state.projects.find((p) => p.path === resolved);
      if (byPath) return { ...byPath };
    } catch {
      // ignore invalid path resolution
    }
    return undefined;
  }

  validateProjectDir(folderPath: string, ownerUid?: string): string {
    const raw = String(folderPath || '').trim();
    if (!raw) {
      throw new Error('La carpeta seleccionada está vacía.');
    }
    if (fs.existsSync(raw) && fs.lstatSync(raw).isSymbolicLink()) {
      throw new Error('No se permiten enlaces simbólicos como proyecto.');
    }
    const resolved = path.resolve(raw);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error('La carpeta seleccionada no existe.');
    }
    const canonical = fs.realpathSync(resolved);
    if (isForbiddenSystemPath(resolved) || isForbiddenSystemPath(canonical)) {
      throw new Error(`Ruta de sistema restringida: ${resolved}`);
    }
    if (ownerUid && ownerUid !== 'local') {
      const state = this.getOrCreateOwnerState(ownerUid);
      const allSandboxesPrefix = `${SANDBOX_ROOT}${path.sep}`;
      const ownPrefix = `${state.userSandboxRoot}${path.sep}`;
      if (
        canonical.startsWith(allSandboxesPrefix) &&
        canonical !== state.userSandboxRoot &&
        !canonical.startsWith(ownPrefix)
      ) {
        throw new Error(
          'Acceso denegado: la ruta del proyecto pertenece al sandbox privado de otro usuario.'
        );
      }
    }
    return canonical;
  }

  authorizeProject(folderPath: string, ownerUid = 'local'): string {
    const state = this.getOrCreateOwnerState(ownerUid);
    const resolved = this.validateProjectDir(folderPath);
    // Reject cross-user sandbox paths when running under a scoped user UID
    if (state.ownerUid !== 'local') {
      const allSandboxesPrefix = `${SANDBOX_ROOT}${path.sep}`;
      const ownPrefix = `${state.userSandboxRoot}${path.sep}`;
      if (
        resolved.startsWith(allSandboxesPrefix) &&
        resolved !== state.userSandboxRoot &&
        !resolved.startsWith(ownPrefix)
      ) {
        throw new Error(
          'Acceso denegado: no puedes abrir el sandbox privado de otro usuario.'
        );
      }
    }
    const existing = state.projects.find((p) => p.path === resolved);
    const now = new Date().toISOString();
    const record: ProjectRecord = existing
      ? {
          ...existing,
          deletedAt: null,
          updatedAt: now,
          lastActivityAt: now,
        }
      : this.toProjectRecord(state, {
          name: path.basename(resolved) || resolved,
          path: resolved,
        });

    state.projects = [
      record,
      ...state.projects.filter((p) => p.path !== resolved),
    ].slice(0, MAX_WORKSPACE_PROJECTS);
    state.activePath = resolved;
    this.saveWorkspaceState(state);
    this.recordOperation(
      'authorize_project',
      resolved,
      'Proyecto autorizado',
      'ok',
      resolved,
      state.ownerUid
    );
    return resolved;
  }

  createSandboxProject(
    name: string,
    ownerUid = 'local',
    metadata?: {
      description?: string;
      type?: string;
      purpose?: string;
      framework?: string;
      language?: string;
      frontend?: string;
      backend?: string;
      database?: string;
      packageManager?: string;
      architecture?: string;
      features?: string[];
      dependencies?: string[];
      status?: string;
    }
  ): string {
    const state = this.getOrCreateOwnerState(ownerUid);
    const clean = String(name || '')
      .trim()
      .replace(/[^A-Za-z0-9._-]/g, '-');
    if (!clean || clean === '.' || clean === '..') {
      throw new Error('Nombre de proyecto inválido.');
    }
    const targetDir = path.join(state.userSandboxRoot, clean);
    fs.mkdirSync(targetDir, { recursive: true });
    const readme = path.join(targetDir, 'README.md');
    if (!fs.existsSync(readme)) {
      fs.writeFileSync(
        readme,
        `# ${clean}\n\nProyecto creado en el sandbox de MINATO Beta.\n`,
        'utf-8'
      );
    }
    const authorized = this.authorizeProject(targetDir, state.ownerUid);
    if (metadata || !fs.existsSync(path.join(authorized, 'project.json'))) {
      this.writeProjectMetadataFile(authorized, {
        id: stableProjectId(state.ownerUid, authorized),
        name: clean,
        ownerUid: state.ownerUid,
        ...(metadata || {}),
      });
    }
    return authorized;
  }

  createStructuredProject(
    input: {
      name: string;
      description?: string;
      goal?: string;
      projectType?: ProjectType;
      techStack?: string[];
      customInstructions?: string;
      instructions?: string;
      initialFiles?: Array<{ path: string; content: string }>;
    },
    ownerUid = 'local'
  ): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const displayName = String(input.name || '').trim();
    const slug = displayName
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!displayName || !slug) {
      throw new Error('El nombre del proyecto es obligatorio.');
    }

    let candidateDir = path.join(state.userSandboxRoot, slug);
    if (fs.existsSync(candidateDir)) {
      candidateDir = path.join(
        state.userSandboxRoot,
        `${slug}-${crypto.randomUUID().slice(0, 6)}`
      );
    }
    fs.mkdirSync(candidateDir, { recursive: true });

    const starterFiles =
      input.initialFiles && input.initialFiles.length > 0
        ? input.initialFiles
        : [
            {
              path: 'README.md',
              content: `# ${displayName}\n\n${input.description?.trim() || 'Proyecto creado en MINATO Beta.'}\n\n## Objetivo\n${input.goal?.trim() || 'Definir arquitectura y entregar solución verificable.'}\n`,
            },
          ];

    const resolvedDir = this.validateProjectDir(candidateDir);
    const now = new Date().toISOString();
    const projectId = `proj-${crypto.randomUUID().slice(0, 12)}`;
    const resolvedCustomInstructions =
      input.customInstructions?.trim() ?? input.instructions?.trim() ?? '';
    const record: ProjectRecord = {
      projectId,
      ownerUid: state.ownerUid,
      name: displayName,
      path: resolvedDir,
      description: input.description?.trim() || '',
      goal: input.goal?.trim() || '',
      projectType: input.projectType || 'web',
      techStack: Array.isArray(input.techStack)
        ? input.techStack.map((t) => t.trim()).filter(Boolean)
        : [],
      customInstructions: resolvedCustomInstructions,
      status: 'Nuevo',
      archived: false,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      lastSavedAt: now,
      lastActivityAt: now,
      lastAgentAction: 'Proyecto creado',
      versionCount: 0,
      errorCount: 0,
    };

    state.projects = [record, ...state.projects].slice(0, MAX_WORKSPACE_PROJECTS);
    state.activePath = resolvedDir;

    for (const f of starterFiles) {
      const target = this.safePath(f.path, resolvedDir, false, state.ownerUid);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, f.content, 'utf-8');
    }

    if (!fs.existsSync(path.join(resolvedDir, 'project.json'))) {
      this.writeProjectMetadataFile(resolvedDir, {
        id: projectId,
        name: displayName,
        description: record.description,
        type: record.projectType,
        purpose: record.goal,
        ownerUid: state.ownerUid,
        language: record.techStack.find((t) => /typescript|javascript|python|rust|go|java/i.test(t)) || 'TypeScript',
        framework: record.techStack.find((t) => /react|next|vite|vue|express|fastapi|django|flask/i.test(t)) || '',
        dependencies: record.techStack,
        status: record.status,
        createdAt: now,
        updatedAt: now,
      });
    }

    this.saveWorkspaceState(state);
    this.createProjectVersionSnapshot(
      record.projectId,
      {
        label: 'v1 · Inicial',
        summary: 'Versión inicial del proyecto',
        actorName: 'Sistema',
        trigger: 'initial',
      },
      state.ownerUid
    );
    this.recordOperation(
      'create_project',
      resolvedDir,
      `Proyecto "${displayName}" creado (${projectId})`,
      'ok',
      resolvedDir,
      state.ownerUid
    );
    invalidateProjectTechInventory(resolvedDir);
    this.emitActivity(
      {
        type: 'project_created',
        agentName: 'Sistema',
        path: resolvedDir,
        status: 'ok',
        message: `Proyecto creado: ${displayName}`,
      },
      state.ownerUid
    );
    return { ...state.projects.find((p) => p.projectId === projectId)! };
  }

  updateProjectMetadata(
    projectIdOrPath: string,
    patch: {
      name?: string;
      description?: string;
      goal?: string;
      projectType?: ProjectType;
      techStack?: string[];
      customInstructions?: string;
      instructions?: string;
      status?: ProjectStatus;
      archived?: boolean;
      lastAgentAction?: string;
      lastError?: string;
    },
    ownerUid = 'local'
  ): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const target = this.resolveProjectOrThrow(state, projectIdOrPath);
    const idx = state.projects.findIndex((p) => p.projectId === target.projectId);
    const now = new Date().toISOString();
    const nextInstructions = patch.customInstructions ?? patch.instructions;
    const current = state.projects[idx];
    const wasArchived = Boolean(current.archived);
    const willArchive = patch.archived !== undefined ? Boolean(patch.archived) : wasArchived;
    const nextStatus: ProjectStatus =
      patch.archived === true
        ? 'Archivado'
        : patch.status !== undefined
          ? patch.status
          : patch.archived === false && current.status === 'Archivado'
            ? current.previousStatusBeforeArchive || 'En desarrollo'
            : current.status;
    const updated: ProjectRecord = {
      ...current,
      ...(patch.name !== undefined && patch.name.trim() ? { name: patch.name.trim() } : {}),
      ...(patch.description !== undefined ? { description: patch.description.trim() } : {}),
      ...(patch.goal !== undefined ? { goal: patch.goal.trim() } : {}),
      ...(patch.projectType !== undefined ? { projectType: patch.projectType } : {}),
      ...(patch.techStack !== undefined
        ? { techStack: patch.techStack.map((t) => t.trim()).filter(Boolean) }
        : {}),
      ...(nextInstructions !== undefined
        ? { customInstructions: nextInstructions.trim() }
        : {}),
      status: nextStatus,
      ...(patch.archived !== undefined ? { archived: willArchive } : {}),
      ...(patch.archived === true && !wasArchived
        ? {
            archivedAt: now,
            previousStatusBeforeArchive:
              current.status !== 'Archivado' ? current.status : current.previousStatusBeforeArchive || 'En desarrollo',
          }
        : {}),
      ...(patch.archived === false && wasArchived
        ? { archivedAt: undefined, previousStatusBeforeArchive: undefined }
        : {}),
      ...(patch.lastAgentAction !== undefined ? { lastAgentAction: patch.lastAgentAction } : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      updatedAt: now,
      lastSavedAt: now,
    };
    state.projects[idx] = updated;
    if (updated.archived && state.activePath === updated.path) {
      state.activePath =
        state.projects.find((p) => !p.archived && !p.deletedAt)?.path || '';
    }
    this.saveWorkspaceState(state);
    const opAction =
      patch.archived === true && !wasArchived
        ? 'archive_project'
        : patch.archived === false && wasArchived
          ? 'unarchive_project'
          : 'update_project';
    const opDetail =
      opAction === 'archive_project'
        ? `Proyecto archivado conservando todos los archivos (${updated.name})`
        : opAction === 'unarchive_project'
          ? `Proyecto desarchivado (${updated.name})`
          : `Metadatos actualizados (${updated.name})`;
    this.recordOperation(opAction, updated.path, opDetail, 'ok', updated.path, state.ownerUid, {
      projectId: updated.projectId,
      actorType: 'user',
    });
    return { ...updated };
  }

  /**
   * Archiva un proyecto de forma 100% reversible sin eliminar archivos, carpetas, versiones ni backups.
   */
  archiveProject(projectIdOrPath: string, ownerUid = 'local'): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const target = this.resolveProjectOrThrow(state, projectIdOrPath);
    if (target.deletedAt) {
      throw new WorkspaceProjectError(
        'PROJECT_INVALID',
        'No puedes archivar un proyecto que está en la papelera. Restáuralo primero.',
        409
      );
    }
    return this.updateProjectMetadata(target.projectId, { archived: true }, state.ownerUid);
  }

  /**
   * Desarchiva un proyecto devolviéndolo exactamente a su estado previo sin modificar archivos.
   */
  unarchiveProject(projectIdOrPath: string, ownerUid = 'local'): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const target = this.resolveProjectOrThrow(state, projectIdOrPath);
    return this.updateProjectMetadata(target.projectId, { archived: false }, state.ownerUid);
  }

  duplicateProject(
    projectIdOrPath: string,
    newName?: string,
    ownerUid = 'local'
  ): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const source = this.resolveProjectOrThrow(
      state,
      projectIdOrPath,
      'Proyecto origen no encontrado.'
    );
    const copyName = newName?.trim() || `${source.name} (Copia)`;
    const created = this.createStructuredProject(
      {
        name: copyName,
        description: source.description,
        goal: source.goal,
        projectType: source.projectType,
        techStack: source.techStack,
        customInstructions: source.customInstructions,
        initialFiles: [{ path: 'README.md', content: `# ${copyName}\n` }],
      },
      state.ownerUid
    );

    // Byte-exact recursive copy (no 1.5 MB limit, preserves binaries & nested structure)
    const copyErrors: string[] = [];
    const copyRecursive = (srcDir: string) => {
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const abs = path.join(srcDir, entry.name);
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          copyRecursive(abs);
          continue;
        }
        if (!entry.isFile()) continue;
        if (isSecretExcludedFilename(entry.name)) continue;
        const rel = path.relative(source.path, abs).split(path.sep).join('/');
        if (rel === 'project.json') continue; // keep new projectId metadata
        try {
          const dst = this.safePath(rel, created.path, false, state.ownerUid);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(abs, dst);
        } catch (err) {
          copyErrors.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };
    if (fs.existsSync(source.path) && fs.statSync(source.path).isDirectory()) {
      copyRecursive(source.path);
    }
    invalidateProjectTechInventory(created.path);

    if (copyErrors.length > 0) {
      throw new WorkspaceProjectError(
        'PROJECT_INVALID',
        `Duplicación incompleta (${copyErrors.length} error(es)): ${copyErrors.slice(0, 3).join('; ')}`,
        500
      );
    }

    this.createProjectVersionSnapshot(
      created.projectId,
      {
        label: `v1 · Copia de ${source.name}`,
        summary: `Copia binaria completa desde ${source.projectId}`,
        actorName: 'Sistema',
        trigger: 'initial',
      },
      state.ownerUid
    );
    return this.getProjectRecord(created.projectId, state.ownerUid) || created;
  }

  trashProject(projectIdOrPath: string, ownerUid = 'local'): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const target = this.resolveProjectOrThrow(state, projectIdOrPath);
    const idx = state.projects.findIndex((p) => p.projectId === target.projectId);
    const now = new Date().toISOString();
    state.projects[idx] = {
      ...state.projects[idx],
      deletedAt: now,
      deletedBy: state.ownerUid,
      updatedAt: now,
    };
    if (state.activePath === target.path) {
      state.activePath =
        state.projects.find((p) => !p.deletedAt && !p.archived)?.path || '';
    }
    this.saveWorkspaceState(state);
    this.recordOperation(
      'trash_project',
      target.path,
      `Movido a papelera conservando todos sus archivos: ${target.name}`,
      'warning',
      target.path,
      state.ownerUid,
      { projectId: target.projectId, actorType: 'user' }
    );
    return { ...state.projects[idx] };
  }

  restoreProject(projectIdOrPath: string, ownerUid = 'local'): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const target = this.resolveProjectOrThrow(
      state,
      projectIdOrPath,
      'Proyecto no encontrado en la papelera.'
    );
    const idx = state.projects.findIndex((p) => p.projectId === target.projectId);
    const current = state.projects[idx];
    const now = new Date().toISOString();
    state.projects[idx] = {
      ...current,
      deletedAt: null,
      deletedBy: undefined,
      archived: false,
      archivedAt: undefined,
      status:
        current.status === 'Archivado'
          ? current.previousStatusBeforeArchive || 'En desarrollo'
          : current.status,
      previousStatusBeforeArchive: undefined,
      updatedAt: now,
    };
    if (!state.activePath) {
      state.activePath = state.projects[idx].path;
    }
    this.saveWorkspaceState(state);
    this.recordOperation(
      'restore_project',
      target.path,
      `Restaurado con todos sus archivos: ${target.name}`,
      'ok',
      target.path,
      state.ownerUid,
      { projectId: target.projectId, actorType: 'user' }
    );
    return { ...state.projects[idx] };
  }

  private countProjectEntries(rootDir: string): { fileCount: number; folderCount: number } {
    let fileCount = 0;
    let folderCount = 0;
    const walk = (dir: string, depth: number) => {
      if (depth > 20) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          folderCount += 1;
          walk(path.join(dir, entry.name), depth + 1);
        } else if (entry.isFile()) {
          if (isSensitiveFilename(entry.name)) continue;
          fileCount += 1;
        }
      }
    };
    walk(rootDir, 0);
    return { fileCount, folderCount };
  }

  private countDeletedBackups(rootDir: string, ownerUid = 'local'): number {
    const bucket = this.getBackupBucket(rootDir, ownerUid);
    const bucketDir = path.join(BACKUPS_ROOT, bucket);
    if (!fs.existsSync(bucketDir)) return 0;
    let count = 0;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(bucketDir, { withFileTypes: true });
    } catch {
      return 0;
    }
    const walkSub = (dir: string) => {
      let subEntries: fs.Dirent[];
      try {
        subEntries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of subEntries) {
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walkSub(full);
        else if (e.isFile() && !e.name.endsWith('.manifest.json')) count += 1;
      }
    };
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      if (e.name.startsWith('before-delete-')) {
        walkSub(path.join(bucketDir, e.name));
      }
    }
    return count;
  }

  private touchProjectTimestamp(state: OwnerWorkspaceState, root: string, actionLabel?: string): void {
    const resolved = path.resolve(root);
    const idx = state.projects.findIndex((p) => p.path === resolved);
    if (idx < 0) return;
    const now = new Date().toISOString();
    state.projects[idx] = {
      ...state.projects[idx],
      updatedAt: now,
      lastSavedAt: now,
      lastActivityAt: now,
      ...(actionLabel ? { lastAgentAction: actionLabel.slice(0, 240) } : {}),
    };
    this.saveWorkspaceState(state);
    invalidateProjectTechInventory(resolved);
  }

  private readMetadataMarker(dir: string): {
    projectId?: string;
    source?: string;
    recoveryOutcome?: string;
  } | null {
    const markerPath = path.join(dir, '.minato-project.json');
    try {
      if (!fs.existsSync(markerPath) || !fs.statSync(markerPath).isFile()) return null;
      const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf-8')) as Record<string, unknown>;
      return {
        projectId: typeof parsed.projectId === 'string' ? parsed.projectId : undefined,
        source: typeof parsed.source === 'string' ? parsed.source : undefined,
        recoveryOutcome: typeof parsed.recoveryOutcome === 'string' ? parsed.recoveryOutcome : undefined,
      };
    } catch {
      return null;
    }
  }

  private isMetadataStubOnlyDir(dir: string, knownFileCount?: number): boolean {
    const count = knownFileCount !== undefined ? knownFileCount : this.countProjectEntries(dir).fileCount;
    if (count === 0) return true;
    if (count > 2) return false;
    const marker = this.readMetadataMarker(dir);
    if (!marker) return false;
    const isStubSource =
      marker.source === 'firebase_metadata_recovery' ||
      marker.source === 'firebase_metadata_only' ||
      marker.recoveryOutcome === 'metadata_only' ||
      marker.recoveryOutcome === 'pending_source_import';
    if (!isStubSource) return false;
    try {
      const entries = fs.readdirSync(dir).filter((name) => name !== '.DS_Store');
      return entries.every((name) => name === '.minato-project.json' || name === 'README.md');
    } catch {
      return false;
    }
  }

  private computeSafeProjectSlug(name: string, projectId: string): string {
    return (
      name
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64) ||
      projectId
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .slice(0, 64) ||
      'proyecto'
    );
  }

  private collectBackupCandidatesForPath(
    candidateRoot: string,
    ownerUid: string
  ): Array<{
    relativePath: string;
    backupFilePath: string;
    timestamp: string;
    sortTimestampMs: number;
    size: number;
    sha256?: string;
    isDeleted: boolean;
    bucket: string;
  }> {
    const bucket = this.getBackupBucket(candidateRoot, ownerUid);
    const bucketDir = path.join(BACKUPS_ROOT, bucket);
    if (!fs.existsSync(bucketDir) || !isStrictlyInsideRoot(bucketDir, BACKUPS_ROOT)) {
      return [];
    }
    const latestByRel = new Map<
      string,
      {
        relativePath: string;
        backupFilePath: string;
        timestamp: string;
        sortTimestampMs: number;
        size: number;
        sha256?: string;
        isDeleted: boolean;
        bucket: string;
      }
    >();

    const parseBackupTimestampMs = (ts: string, fallbackMtimeMs: number): number => {
      const m = ts.match(/(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/);
      if (m) {
        const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
        const parsed = Date.parse(iso);
        if (!Number.isNaN(parsed)) return parsed;
      }
      return fallbackMtimeMs;
    };

    const walk = (dir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.isFile() || entry.name.endsWith('.manifest.json')) continue;
        const relParts = path.relative(bucketDir, full).split(path.sep);
        if (relParts.length < 2) continue;
        const tsDir = relParts[0];
        if (tsDir.startsWith('before-restore-') || tsDir.includes('_before_restore')) {
          continue;
        }
        const relPath = relParts.slice(1).join('/');
        if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) continue;
        const baseName = relParts[relParts.length - 1];
        if (isSensitiveFilename(baseName)) continue;

        let manifest: BackupManifest | null = null;
        const manifestPath = `${full}.manifest.json`;
        if (fs.existsSync(manifestPath)) {
          try {
            manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as BackupManifest;
          } catch {
            manifest = null;
          }
        }
        if (
          manifest?.project_path &&
          path.resolve(manifest.project_path) !== path.resolve(candidateRoot)
        ) {
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (manifest?.sha256) {
          try {
            const actualSha = computeFileSha256(full);
            if (actualSha !== manifest.sha256) {
              continue;
            }
          } catch {
            continue;
          }
        }
        const sortTimestampMs = parseBackupTimestampMs(tsDir, stat.mtimeMs);
        const prev = latestByRel.get(relPath);
        if (!prev || sortTimestampMs > prev.sortTimestampMs || (sortTimestampMs === prev.sortTimestampMs && tsDir > prev.timestamp)) {
          latestByRel.set(relPath, {
            relativePath: relPath,
            backupFilePath: full,
            timestamp: tsDir,
            sortTimestampMs,
            size: stat.size,
            sha256: manifest?.sha256,
            isDeleted: tsDir.startsWith('before-delete-'),
            bucket,
          });
        }
      }
    };

    walk(bucketDir);
    return Array.from(latestByRel.values()).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  }

  private discoverLocalZipCandidates(
    state: OwnerWorkspaceState,
    projectId: string,
    safeSlug: string
  ): Array<{ filename: string; fullPath: string; size: number; modifiedAt: string }> {
    const out: Array<{ filename: string; fullPath: string; size: number; modifiedAt: string }> = [];
    const seen = new Set<string>();
    const lowerId = projectId.toLowerCase();
    const lowerSlug = safeSlug.toLowerCase();
    const ownerDir = path.join(EXPORTS_ROOT, safeOwnerSlug(state.ownerUid));
    const searchDirs = [state.userSandboxRoot, ownerDir, EXPORTS_ROOT];

    for (const dir of searchDirs) {
      if (!fs.existsSync(dir)) continue;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        if (!entry.name.toLowerCase().endsWith('.zip')) continue;
        const lowerName = entry.name.toLowerCase();
        const matchesProject =
          (lowerId.length >= 6 && lowerName.includes(lowerId)) ||
          (lowerSlug.length >= 4 && lowerName.includes(lowerSlug));
        if (!matchesProject) continue;
        const fullPath = path.resolve(dir, entry.name);
        if (seen.has(fullPath)) continue;
        if (
          !isStrictlyInsideRoot(fullPath, state.userSandboxRoot) &&
          !isStrictlyInsideRoot(fullPath, EXPORTS_ROOT)
        ) {
          continue;
        }
        try {
          const stat = fs.statSync(fullPath);
          seen.add(fullPath);
          out.push({
            filename: entry.name,
            fullPath,
            size: stat.size,
            modifiedAt: stat.mtime.toISOString(),
          });
        } catch {
          continue;
        }
      }
    }
    return out.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  /**
   * Audita TODAS las fuentes locales autorizadas del propietario para recuperar el código fuente original
   * de un proyecto ANTES de recurrir a archivos de metadatos por defecto.
   */
  discoverRecoverySources(
    input: { projectId: string; name: string; path?: string },
    ownerUid = 'local'
  ): {
    projectId: string;
    safeSlug: string;
    localDirPath: string | null;
    localFileCount: number;
    localHasRealSource: boolean;
    localIsStubOnly: boolean;
    availableVersions: ProjectRecoveryVersionSummary[];
    backupFiles: Array<{
      relativePath: string;
      backupFilePath: string;
      timestamp: string;
      sortTimestampMs: number;
      size: number;
      sha256?: string;
      isDeleted: boolean;
      bucket: string;
    }>;
    backupSourceRoot: string | null;
    zipCandidates: Array<{ filename: string; fullPath: string; size: number; modifiedAt: string }>;
    sourcesChecked: ProjectRecoverySourceCheck[];
    recommendedSource: ProjectRecoverySourceKind;
  } {
    const state = this.getOrCreateOwnerState(ownerUid);
    const cleanId = String(input.projectId || '').trim();
    if (!cleanId) {
      throw new WorkspaceProjectError('PROJECT_INVALID', 'projectId obligatorio.', 400);
    }
    const conflictOwner = this.findProjectOwnerConflict(cleanId, state.ownerUid);
    if (conflictOwner) {
      throw new WorkspaceProjectError(
        'PROJECT_OWNER_MISMATCH',
        'Acceso denegado: este proyecto pertenece a otro usuario.',
        403
      );
    }

    const displayName = String(input.name || cleanId).trim() || cleanId;
    const safeSlug = this.computeSafeProjectSlug(displayName, cleanId);
    const existing = state.projects.find((p) => p.projectId === cleanId);
    const sourcesChecked: ProjectRecoverySourceCheck[] = [];

    // 1. Local directories inside userSandboxRoot (or existing verified path)
    const candidateDirs = new Set<string>();
    if (existing?.path) candidateDirs.add(path.resolve(existing.path));
    if (input.path) {
      const resolvedInput = path.resolve(input.path);
      if (isStrictlyInsideRoot(resolvedInput, state.userSandboxRoot)) {
        candidateDirs.add(resolvedInput);
      }
    }
    const idSuffix = cleanId.replace(/[^a-z0-9]/gi, '').slice(-8).toLowerCase();
    candidateDirs.add(path.resolve(state.userSandboxRoot, safeSlug));
    if (idSuffix) {
      candidateDirs.add(path.resolve(state.userSandboxRoot, `${safeSlug}-${idSuffix}`));
    }
    if (fs.existsSync(state.userSandboxRoot)) {
      try {
        for (const entry of fs.readdirSync(state.userSandboxRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.import-')) continue;
          const dirPath = path.resolve(state.userSandboxRoot, entry.name);
          const marker = this.readMetadataMarker(dirPath);
          if (marker?.projectId === cleanId) {
            candidateDirs.add(dirPath);
          }
        }
      } catch {
        // ignore scan error
      }
    }

    let localDirPath: string | null = null;
    let localFileCount = 0;
    let localIsStubOnly = false;
    let localHasRealSource = false;

    for (const dir of candidateDirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      // Do not hijack a directory belonging to a different projectId
      const otherOwner = state.projects.find((p) => path.resolve(p.path) === dir && p.projectId !== cleanId);
      if (otherOwner) continue;
      const marker = this.readMetadataMarker(dir);
      if (marker?.projectId && marker.projectId !== cleanId) continue;

      const counts = this.countProjectEntries(dir);
      const isStub = this.isMetadataStubOnlyDir(dir, counts.fileCount);
      if (!localDirPath || (!isStub && localIsStubOnly) || (counts.fileCount > localFileCount && !isStub)) {
        localDirPath = dir;
        localFileCount = counts.fileCount;
        localIsStubOnly = isStub;
        localHasRealSource = counts.fileCount > 0 && !isStub;
      }
    }

    sourcesChecked.push({
      source: 'local_dir',
      found: localHasRealSource,
      itemCount: localFileCount,
      pathOrId: localDirPath || undefined,
      detail: localHasRealSource
        ? `Carpeta local con ${localFileCount} archivo(s) fuente reales encontrada.`
        : localDirPath && localIsStubOnly
          ? `Carpeta local encontrada (${localFileCount} archivo(s)), pero contiene únicamente metadatos de recuperación (README/.minato-project.json).`
          : 'No se encontró una carpeta local con código fuente para este projectId.',
    });

    // 2. CAS Artifact versions + legacy VERSIONS_ROOT snapshots (deduplicated)
    const versionsDir = this.getProjectVersionsDir(state.ownerUid, cleanId);
    const versionMap = new Map<string, ProjectRecoveryVersionSummary & { inCas?: boolean; inLegacy?: boolean; minimalStarter?: boolean }>();

    const casManifests = this.artifactStore.listProjectVersionsSync(state.ownerUid, cleanId);
    for (const m of casManifests) {
      if (m.fileCount > 0) {
        const isStub =
          m.files.length <= 2 &&
          m.files.every((f) => f.path === '.minato-project.json' || f.path === 'README.md') &&
          m.trigger === 'initial';
        if (!isStub || m.files.some((f) => f.path !== '.minato-project.json' && f.path !== 'README.md')) {
          versionMap.set(m.versionId, {
            versionId: m.versionId,
            versionNumber: m.versionNumber,
            label: m.label,
            fileCount: m.fileCount,
            createdAt: m.createdAt,
            inCas: true,
            minimalStarter: this.isMinimalStarterManifest(m.files),
          });
        }
      }
    }

    if (fs.existsSync(versionsDir) && isStrictlyInsideRoot(versionsDir, VERSIONS_ROOT)) {
      for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const manifestPath = path.join(versionsDir, entry.name, 'manifest.json');
        const filesDir = path.join(versionsDir, entry.name, 'files');
        if (!fs.existsSync(manifestPath) || !fs.existsSync(filesDir)) continue;
        try {
          const snap = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as ProjectVersionSnapshot;
          const realCount = this.countProjectEntries(filesDir).fileCount;
          if (realCount > 0 && !this.isMetadataStubOnlyDir(filesDir, realCount)) {
            const vid = snap.versionId || entry.name;
            const prev = versionMap.get(vid);
            versionMap.set(vid, {
              versionId: vid,
              versionNumber: Number(snap.versionNumber) || prev?.versionNumber || 0,
              label: snap.label || prev?.label || entry.name,
              fileCount: Math.max(realCount, prev?.fileCount || 0),
              createdAt: snap.createdAt || prev?.createdAt || '',
              inCas: prev?.inCas,
              inLegacy: true,
              minimalStarter:
                prev?.minimalStarter ??
                this.isMinimalStarterManifest(snap.files || []),
            });
          }
        } catch {
          continue;
        }
      }
    }

    const richVersions = Array.from(versionMap.values()).sort((a, b) => {
      if (b.versionNumber !== a.versionNumber) return b.versionNumber - a.versionNumber;
      return b.createdAt.localeCompare(a.createdAt);
    });
    const availableVersions: ProjectRecoveryVersionSummary[] = richVersions.map(
      ({ versionId, versionNumber, label, fileCount, createdAt }) => ({
        versionId,
        versionNumber,
        label,
        fileCount,
        createdAt,
      })
    );
    const casOnlyCount = richVersions.filter((v) => v.inCas && !v.inLegacy).length;
    const legacyCount = richVersions.filter((v) => v.inLegacy).length;

    sourcesChecked.push({
      source: 'cas_artifact',
      found: casManifests.length > 0,
      itemCount: casManifests.length,
      pathOrId: casManifests[0]?.versionId,
      latestTimestamp: casManifests[0]?.createdAt,
      detail:
        casManifests.length > 0
          ? `${casManifests.length} versión(es) verificadas en almacén local CAS (SHA-256).`
          : 'Sin artefactos en el almacén local CAS para este proyecto.',
    });

    sourcesChecked.push({
      source: 'version_snapshot',
      found: availableVersions.length > 0,
      itemCount: availableVersions.length,
      pathOrId: availableVersions[0]?.versionId,
      latestTimestamp: availableVersions[0]?.createdAt,
      detail:
        availableVersions.length > 0
          ? `${availableVersions.length} instantánea(s) de versión con código fuente (más reciente: ${availableVersions[0].label}, ${availableVersions[0].fileCount} archivo(s)).`
          : 'Sin instantáneas de versión con código fuente en el historial local.',
    });

    // 3. File backup history (edit + before-delete-*) strictly scoped by ownerUid + candidateRoot hash
    let backupFiles: ReturnType<WorkspaceManager['collectBackupCandidatesForPath']> = [];
    let backupSourceRoot: string | null = null;
    for (const dir of candidateDirs) {
      const otherOwner = state.projects.find((p) => path.resolve(p.path) === dir && p.projectId !== cleanId);
      if (otherOwner) continue;
      const found = this.collectBackupCandidatesForPath(dir, state.ownerUid);
      if (found.length > backupFiles.length) {
        backupFiles = found;
        backupSourceRoot = dir;
      }
    }
    const deletedCount = backupFiles.filter((f) => f.isDeleted).length;
    const latestBackupMs = backupFiles.reduce((max, f) => Math.max(max, f.sortTimestampMs), 0);
    sourcesChecked.push({
      source: 'file_backups',
      found: backupFiles.length > 0,
      itemCount: backupFiles.length,
      pathOrId: backupSourceRoot || undefined,
      latestTimestamp: latestBackupMs > 0 ? new Date(latestBackupMs).toISOString() : undefined,
      detail:
        backupFiles.length > 0
          ? `${backupFiles.length} archivo(s) únicos reconstruibles desde backups locales (${deletedCount} before-delete).`
          : 'Sin archivos en buckets de backup locales para este proyecto.',
    });

    // 4. Local ZIP backups/exports inside userSandboxRoot or EXPORTS_ROOT
    const zipCandidates = this.discoverLocalZipCandidates(state, cleanId, safeSlug);
    sourcesChecked.push({
      source: 'zip_archive',
      found: zipCandidates.length > 0,
      itemCount: zipCandidates.length,
      pathOrId: zipCandidates[0]?.filename,
      latestTimestamp: zipCandidates[0]?.modifiedAt,
      detail:
        zipCandidates.length > 0
          ? `${zipCandidates.length} respaldo(s) ZIP encontrados en almacenamiento local (${zipCandidates[0].filename}).`
          : 'No se encontraron archivos ZIP locales asociados a este proyecto.',
    });

    // 5. Optional free remote backup (GitHub private repository)
    const remoteStatus = this.remoteArtifactStore.getStatus();
    sourcesChecked.push({
      source: 'github_private',
      found: remoteStatus.configured,
      itemCount: remoteStatus.configured ? 1 : 0,
      pathOrId: remoteStatus.configured ? remoteStatus.name : undefined,
      latestTimestamp: remoteStatus.lastVerifiedAt,
      detail: remoteStatus.detail,
    });

    const latestRich = richVersions[0];
    const hasOnlyStarterSnapshot =
      Boolean(latestRich) &&
      richVersions.every((v) => v.minimalStarter) &&
      backupFiles.some(
        (b) =>
          b.relativePath !== 'README.md' &&
          b.relativePath !== 'project.json' &&
          b.relativePath !== '.minato-project.json'
      );

    let recommendedSource: ProjectRecoverySourceKind = 'metadata_only';
    if (localHasRealSource) recommendedSource = 'local_dir';
    else if (hasOnlyStarterSnapshot) recommendedSource = 'file_backups';
    else if (availableVersions.length > 0 && casOnlyCount > 0 && legacyCount === 0) recommendedSource = 'cas_artifact';
    else if (availableVersions.length > 0) recommendedSource = 'version_snapshot';
    else if (backupFiles.length > 0) recommendedSource = 'file_backups';
    else if (zipCandidates.length > 0) recommendedSource = 'zip_archive';
    else if (remoteStatus.configured) recommendedSource = 'github_private';

    return {
      projectId: cleanId,
      safeSlug,
      localDirPath,
      localFileCount,
      localHasRealSource,
      localIsStubOnly,
      availableVersions,
      backupFiles,
      backupSourceRoot,
      zipCandidates,
      sourcesChecked,
      recommendedSource,
    };
  }

  private copyFilePreservingNewer(
    sourcePath: string,
    destPath: string,
    relPath: string,
    sourceTimestampMs: number,
    allowOverwriteNewer: boolean,
    workspaceRoot: string,
    ownerUid: string,
    conflicts: ProjectRecoveryConflict[]
  ): 'written' | 'skipped_identical' | 'conflict' {
    const sourceBuf = fs.readFileSync(sourcePath);
    const sourceSha = computeBufferSha256(sourceBuf);
    if (fs.existsSync(destPath)) {
      const destStat = fs.statSync(destPath);
      const destBuf = fs.readFileSync(destPath);
      const destSha = computeBufferSha256(destBuf);
      if (destSha === sourceSha) {
        return 'skipped_identical';
      }
      const isStubFile =
        (relPath === '.minato-project.json' || relPath === 'README.md') &&
        this.isMetadataStubOnlyDir(workspaceRoot);
      if (!isStubFile && destStat.mtimeMs > sourceTimestampMs && !allowOverwriteNewer) {
        conflicts.push({
          path: relPath,
          reason: 'local_file_newer',
          localUpdatedAt: destStat.mtime.toISOString(),
          sourceTimestamp: sourceTimestampMs > 0 ? new Date(sourceTimestampMs).toISOString() : undefined,
        });
        return 'conflict';
      }
      if (!isStubFile && allowOverwriteNewer) {
        try {
          this.createBackupRecord(relPath, destPath, workspaceRoot, 'before-restore-', ownerUid);
        } catch {
          // non-fatal safety backup failure should not lose original data if write succeeds
        }
      }
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, sourceBuf);
    return 'written';
  }

  /**
   * Recupera o hidrata localmente un proyecto preservando su `projectId` exacto.
   * Busca SIEMPRE primero código fuente real (carpeta local, snapshots de versión,
   * backups before-delete/ediciones, ZIPs locales) antes de generar archivos de metadatos.
   * Nunca elimina backups históricos ni sobrescribe archivos locales más nuevos sin autorización.
   */
  recoverOrHydrateProject(
    input: {
      projectId: string;
      name: string;
      path?: string;
      description?: string;
      goal?: string;
      projectType?: ProjectType;
      techStack?: string[];
      customInstructions?: string;
      status?: ProjectStatus;
      archived?: boolean;
      deletedAt?: string | null;
      createdAt?: string;
      updatedAt?: string;
      versionCount?: number;
      errorCount?: number;
      lastAgentAction?: string;
      lastError?: string;
      preferredVersionId?: string;
      allowOverwriteNewer?: boolean;
      preferredSource?: 'auto' | ProjectRecoverySourceKind;
      initialFiles?: Array<{ path: string; content: string }>;
      skipAutoSnapshot?: boolean;
    },
    ownerUid = 'local'
  ): {
    project: ProjectRecord;
    createdNewFiles: boolean;
    existedLocally: boolean;
    recoveryReport: ProjectRecoveryReport;
  } {
    const state = this.getOrCreateOwnerState(ownerUid);
    const cleanId = String(input.projectId || '').trim();
    if (!cleanId) {
      throw new WorkspaceProjectError('PROJECT_INVALID', 'projectId obligatorio para recuperar proyecto.', 400);
    }

    const conflictOwner = this.findProjectOwnerConflict(cleanId, state.ownerUid);
    if (conflictOwner) {
      throw new WorkspaceProjectError(
        'PROJECT_OWNER_MISMATCH',
        'Acceso denegado: este proyecto pertenece a otro usuario.',
        403
      );
    }

    const displayName = String(input.name || cleanId).trim() || cleanId;
    const discovery = this.discoverRecoverySources(
      { projectId: cleanId, name: displayName, path: input.path },
      state.ownerUid
    );

    const existingIdx = state.projects.findIndex((p) => p.projectId === cleanId);
    const existing = existingIdx >= 0 ? state.projects[existingIdx] : undefined;

    let targetDir = discovery.localDirPath || '';
    const existedLocally = Boolean(discovery.localDirPath);
    if (!targetDir) {
      let candidateDir = path.join(state.userSandboxRoot, discovery.safeSlug);
      const ownedByAnother = state.projects.some(
        (p) => path.resolve(p.path) === path.resolve(candidateDir) && p.projectId !== cleanId
      );
      if (ownedByAnother) {
        const suffix = cleanId.replace(/[^a-z0-9]/gi, '').slice(-8).toLowerCase() || crypto.randomUUID().slice(0, 6);
        candidateDir = path.join(state.userSandboxRoot, `${discovery.safeSlug}-${suffix}`);
      }
      fs.mkdirSync(candidateDir, { recursive: true });
      targetDir = this.validateProjectDir(candidateDir, state.ownerUid);
    } else {
      targetDir = this.validateProjectDir(targetDir, state.ownerUid);
    }

    const preferred = input.preferredSource && input.preferredSource !== 'auto'
      ? input.preferredSource
      : discovery.recommendedSource;

    const allowOverwriteNewer = Boolean(input.allowOverwriteNewer);
    const conflictsDetected: ProjectRecoveryConflict[] = [];
    let recoveredFilesCount = 0;
    let skippedExistingCount = 0;
    let createdNewFiles = false;
    let selectedVersionId: string | undefined;
    let sourceKind: ProjectRecoverySourceKind = 'metadata_only';
    let outcome: ProjectRecoveryOutcome = 'pending_source_import';
    let message = '';

    let verifiedTreeHash: string | undefined;
    let integrityVerified: boolean | undefined;
    let missingFilesReport: string[] | undefined;
    let corruptedFilesReport: Array<{ path: string; expectedSha256: string; actualSha256: string }> | undefined;
    let recoveryErrorCode: ProjectRecoveryReport['errorCode'];

    const tryVersionSnapshot = (asSourceKind: 'version_snapshot' | 'cas_artifact' = 'version_snapshot'): boolean => {
      if (discovery.availableVersions.length === 0) return false;
      const chosen = input.preferredVersionId
        ? discovery.availableVersions.find((v) => v.versionId === input.preferredVersionId) ||
          discovery.availableVersions[0]
        : discovery.availableVersions[0];

      // Prefer SHA-256 verified LocalCasArtifactStore when available
      const casManifest = this.artifactStore.getVersionManifestSync(
        state.ownerUid,
        cleanId,
        chosen.versionId
      );
      if (casManifest) {
        // Preserve safety backups before authorized overwrite of newer local files
        const casVerify = this.artifactStore.verifyVersionSync(
          state.ownerUid,
          cleanId,
          chosen.versionId
        );
        if (!casVerify.ok) {
          sourceKind = asSourceKind;
          outcome = 'integrity_failed';
          selectedVersionId = chosen.versionId;
          integrityVerified = false;
          missingFilesReport = casVerify.missingFiles;
          corruptedFilesReport = casVerify.corruptedFiles;
          recoveryErrorCode = 'INTEGRITY_FAILED';
          message = `Recuperación abortada por fallo de integridad SHA-256 en "${chosen.label}": ${casVerify.detail}`;
          return true;
        }
        if (allowOverwriteNewer) {
          for (const fm of casManifest.files) {
            try {
              const dest = this.safePath(fm.path, targetDir, false, state.ownerUid);
              if (fs.existsSync(dest) && fs.statSync(dest).isFile()) {
                const destSha = computeFileSha256ChunkedSync(dest);
                if (destSha !== fm.sha256) {
                  this.createBackupRecord(fm.path, dest, targetDir, 'before-restore-', state.ownerUid);
                }
              }
            } catch {
              // ignore non-fatal safety backup error when target dir is empty
            }
          }
        }
        const restoreRes = this.artifactStore.restoreVersionToDirSync(
          state.ownerUid,
          cleanId,
          chosen.versionId,
          targetDir,
          {
            allowOverwriteNewer,
            isStubDir: discovery.localIsStubOnly,
          }
        );
        selectedVersionId = chosen.versionId;
        sourceKind = asSourceKind;
        recoveredFilesCount = restoreRes.restoredFiles;
        skippedExistingCount = restoreRes.skippedIdentical;
        if (restoreRes.restoredFiles > 0) createdNewFiles = true;
        for (const c of restoreRes.conflicts) {
          conflictsDetected.push({
            path: c.path,
            reason: c.reason,
          });
        }
        if (!restoreRes.ok) {
          outcome = 'integrity_failed';
          integrityVerified = false;
          missingFilesReport = restoreRes.missingFiles;
          corruptedFilesReport = restoreRes.corruptedFiles;
          recoveryErrorCode = 'INTEGRITY_FAILED';
          message = restoreRes.detail;
          return true;
        }
        verifiedTreeHash = restoreRes.treeHash;
        integrityVerified = conflictsDetected.length === 0;
        outcome = conflictsDetected.length > 0 ? 'partial' : 'full';
        message =
          outcome === 'full'
            ? `Recuperación completa y verificada por SHA-256 desde "${chosen.label}" (${recoveredFilesCount} archivo(s) restaurados, ${skippedExistingCount} idénticos preservados).`
            : `Recuperación parcial desde "${chosen.label}": ${recoveredFilesCount} restaurado(s), ${conflictsDetected.length} conflicto(s) protegidos sin sobrescribir cambios más recientes.`;
        return true;
      }

      // Legacy VERSIONS_ROOT fallback with strict SHA-256 verification
      const versionsDir = this.getProjectVersionsDir(state.ownerUid, cleanId);
      const safeVid = path.basename(chosen.versionId);
      const manifestPath = path.join(versionsDir, safeVid, 'manifest.json');
      const filesDir = path.join(versionsDir, safeVid, 'files');
      if (!fs.existsSync(filesDir) || !isStrictlyInsideRoot(filesDir, VERSIONS_ROOT)) {
        return false;
      }
      if (fs.existsSync(manifestPath)) {
        try {
          const snap = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as ProjectVersionSnapshot;
          const missing: string[] = [];
          const corrupt: Array<{ path: string; expectedSha256: string; actualSha256: string }> = [];
          for (const fm of snap.files || []) {
            const src = path.join(filesDir, ...fm.path.split('/'));
            if (!fs.existsSync(src)) {
              missing.push(fm.path);
            } else if (fm.sha256) {
              const actual = computeFileSha256ChunkedSync(src);
              if (actual !== fm.sha256) {
                corrupt.push({ path: fm.path, expectedSha256: fm.sha256, actualSha256: actual });
              }
            }
          }
          if (missing.length > 0 || corrupt.length > 0) {
            sourceKind = 'version_snapshot';
            outcome = 'integrity_failed';
            selectedVersionId = chosen.versionId;
            integrityVerified = false;
            missingFilesReport = missing;
            corruptedFilesReport = corrupt;
            recoveryErrorCode = 'INTEGRITY_FAILED';
            message = `Recuperación abortada: instantánea "${chosen.label}" incompleta (${missing.length} faltante(s), ${corrupt.length} corrupto(s)).`;
            return true;
          }
        } catch {
          return false;
        }
      }
      const snapMs = chosen.createdAt ? Date.parse(chosen.createdAt) || 0 : 0;
      const walkCopy = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) continue;
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walkCopy(abs);
            continue;
          }
          if (!entry.isFile()) continue;
          const rel = path.relative(filesDir, abs).split(path.sep).join('/');
          try {
            const dest = this.safePath(rel, targetDir, false, state.ownerUid);
            const res = this.copyFilePreservingNewer(
              abs,
              dest,
              rel,
              snapMs,
              allowOverwriteNewer,
              targetDir,
              state.ownerUid,
              conflictsDetected
            );
            if (res === 'written') {
              recoveredFilesCount += 1;
              createdNewFiles = true;
            } else if (res === 'skipped_identical') {
              skippedExistingCount += 1;
            }
          } catch {
            conflictsDetected.push({ path: rel, reason: 'unsafe_path' });
          }
        }
      };
      walkCopy(filesDir);
      selectedVersionId = chosen.versionId;
      sourceKind = 'version_snapshot';
      integrityVerified = conflictsDetected.length === 0;
      outcome = conflictsDetected.length > 0 ? 'partial' : 'full';
      message =
        outcome === 'full'
          ? `Recuperación completa desde la instantánea "${chosen.label}" (${recoveredFilesCount} archivo(s) restaurados, ${skippedExistingCount} idénticos preservados).`
          : `Recuperación parcial desde "${chosen.label}": ${recoveredFilesCount} restaurado(s), ${conflictsDetected.length} conflicto(s) protegidos sin sobrescribir cambios más recientes.`;
      return true;
    };

    const tryFileBackups = (): boolean => {
      if (discovery.backupFiles.length === 0) return false;
      for (const bf of discovery.backupFiles) {
        try {
          const dest = this.safePath(bf.relativePath, targetDir, false, state.ownerUid);
          const res = this.copyFilePreservingNewer(
            bf.backupFilePath,
            dest,
            bf.relativePath,
            bf.sortTimestampMs,
            allowOverwriteNewer,
            targetDir,
            state.ownerUid,
            conflictsDetected
          );
          if (res === 'written') {
            recoveredFilesCount += 1;
            createdNewFiles = true;
          } else if (res === 'skipped_identical') {
            skippedExistingCount += 1;
          }
        } catch {
          conflictsDetected.push({ path: bf.relativePath, reason: 'unsafe_path' });
        }
      }
      sourceKind = 'file_backups';
      outcome = 'partial';
      integrityVerified = false;
      const deletedCount = discovery.backupFiles.filter((f) => f.isDeleted).length;
      message = `Recuperación parcial desde backups locales: ${recoveredFilesCount} archivo(s) restaurados (${deletedCount} before-delete), ${skippedExistingCount} ya idénticos${
        conflictsDetected.length > 0 ? `, ${conflictsDetected.length} conflicto(s) preservados` : ''
      }. Los archivos nunca editados ni respaldados podrían faltar.`;
      return true;
    };

    let recovered = false;
    if (preferred === 'cas_artifact') {
      recovered = tryVersionSnapshot('cas_artifact');
    } else if (preferred === 'version_snapshot') {
      recovered = tryVersionSnapshot('version_snapshot');
    } else if (preferred === 'file_backups') {
      recovered = tryFileBackups();
    } else if (preferred === 'local_dir' && discovery.localHasRealSource) {
      sourceKind = 'local_dir';
      outcome = 'full';
      recoveredFilesCount = discovery.localFileCount;
      skippedExistingCount = discovery.localFileCount;
      const casLatest = this.artifactStore.listProjectVersionsSync(state.ownerUid, cleanId)[0];
      if (casLatest) {
        const check = verifyDirectoryAgainstManifest(targetDir, casLatest);
        verifiedTreeHash = check.ok ? casLatest.treeHash : check.actualTreeHash;
        integrityVerified = check.ok;
        if (!check.ok && check.corruptedFiles.length > 0) {
          outcome = 'partial';
          corruptedFilesReport = check.corruptedFiles;
          missingFilesReport = check.missingFiles;
          message = `Carpeta local revinculada (${discovery.localFileCount} archivo(s)), pero difiere de la última instantánea verificada (${check.corruptedFiles.length} archivo(s) modificados/corruptos, ${check.missingFiles.length} faltante(s)).`;
        } else {
          message = check.ok
            ? `Recuperación completa y verificada por SHA-256: carpeta local revinculada (${discovery.localFileCount} archivo(s)).`
            : `Carpeta local revinculada (${discovery.localFileCount} archivo(s)). Existen archivos adicionales o pendientes de nuevo respaldo.`;
        }
      } else {
        integrityVerified = false;
        message = `Carpeta local revinculada con ${discovery.localFileCount} archivo(s) existentes sin sobrescribir nada (pendiente de snapshot SHA-256).`;
      }
      recovered = true;
    }

    if (!recovered && input.preferredSource !== 'metadata_only') {
      if (discovery.localHasRealSource) {
        sourceKind = 'local_dir';
        outcome = 'full';
        recoveredFilesCount = discovery.localFileCount;
        skippedExistingCount = discovery.localFileCount;
        const casLatest = this.artifactStore.listProjectVersionsSync(state.ownerUid, cleanId)[0];
        if (casLatest) {
          const check = verifyDirectoryAgainstManifest(targetDir, casLatest);
          verifiedTreeHash = check.ok ? casLatest.treeHash : check.actualTreeHash;
          integrityVerified = check.ok;
        } else {
          integrityVerified = false;
        }
        message = `Recuperación completa: carpeta local revinculada con ${discovery.localFileCount} archivo(s) existentes sin sobrescribir nada.`;
        recovered = true;
      } else if (tryVersionSnapshot('version_snapshot')) {
        recovered = true;
      } else if (tryFileBackups()) {
        recovered = true;
      }
    }

    if (!recovered) {
      // Honest metadata-only fallback — NEVER mark as 'full' recovery!
      sourceKind = 'metadata_only';
      outcome =
        input.preferredSource === 'metadata_only'
          ? 'metadata_only'
          : 'pending_source_import';
      const existingEntries = this.countProjectEntries(targetDir);
      if (existingEntries.fileCount === 0) {
        const stubFiles =
          input.initialFiles && input.initialFiles.length > 0
            ? input.initialFiles
            : [
                {
                  path: 'README.md',
                  content: `# ${displayName}\n\n> **Estado de recuperación:** Solo metadatos (código fuente original no encontrado).\n\n${input.description?.trim() || 'Este workspace conserva únicamente los metadatos sincronizados desde Firebase.'}\n\n## Cómo restaurar el código fuente original\n1. Usa el botón **Importar ZIP original** desde **Proyectos** o **Live Studio** para cargar el respaldo directamente en este mismo \`projectId\` (\`${cleanId}\`).\n2. Los backups históricos locales no han sido eliminados ni modificados.\n\n## Objetivo registrado\n${input.goal?.trim() || 'Pendiente de importar código fuente original.'}\n`,
                },
                {
                  path: '.minato-project.json',
                  content: JSON.stringify(
                    {
                      projectId: cleanId,
                      name: displayName,
                      projectType: input.projectType || 'web',
                      techStack: Array.isArray(input.techStack) ? input.techStack : [],
                      recoveredAt: new Date().toISOString(),
                      source: 'firebase_metadata_only',
                      recoveryOutcome: outcome,
                    },
                    null,
                    2
                  ),
                },
              ];
        for (const f of stubFiles) {
          const targetFile = this.safePath(f.path, targetDir, false, state.ownerUid);
          if (!fs.existsSync(targetFile)) {
            fs.mkdirSync(path.dirname(targetFile), { recursive: true });
            fs.writeFileSync(targetFile, f.content, 'utf-8');
            createdNewFiles = true;
          }
        }
        if (input.initialFiles && input.initialFiles.length > 0) {
          recoveredFilesCount = input.initialFiles.length;
        }
      }
      message =
        discovery.zipCandidates.length > 0
          ? `Se encontró un archivo ZIP local (${discovery.zipCandidates[0].filename}) para este proyecto. Usa la recuperación asíncrona o "Importar ZIP original".`
          : 'Solo se recuperaron metadatos de Firebase. No se encontró código fuente original en carpetas locales, instantáneas de versión, backups ni exportaciones ZIP. Importa el ZIP original directamente en este proyecto.';
      recoveryErrorCode = recoveryErrorCode || 'METADATA_ONLY_SOURCE_MISSING';
    }

    const checkedAt = new Date().toISOString();
    const recoveryReport: ProjectRecoveryReport = {
      projectId: cleanId,
      outcome,
      sourceKind,
      recoveredFilesCount,
      skippedExistingCount,
      conflictsDetected,
      availableVersions: discovery.availableVersions,
      selectedVersionId,
      zipCandidates: discovery.zipCandidates.map(({ filename, size, modifiedAt }) => ({
        filename,
        size,
        modifiedAt,
      })),
      sourcesChecked: discovery.sourcesChecked,
      message,
      backupsPreserved: true,
      checkedAt,
      ...(verifiedTreeHash ? { verifiedTreeHash } : {}),
      ...(integrityVerified !== undefined ? { integrityVerified } : {}),
      ...(missingFilesReport?.length ? { missingFiles: missingFilesReport } : {}),
      ...(corruptedFilesReport?.length ? { corruptedFiles: corruptedFilesReport } : {}),
      ...(recoveryErrorCode ? { errorCode: recoveryErrorCode } : {}),
    };

    const now = checkedAt;
    const finalOutcome: ProjectRecoveryOutcome = recoveryReport.outcome;
    const persistenceAfter: ArtifactPersistenceStatus =
      finalOutcome === 'integrity_failed'
        ? 'INTEGRITY_FAILED'
        : finalOutcome === 'pending_source_import' || finalOutcome === 'metadata_only'
          ? 'METADATA_ONLY'
          : integrityVerified
            ? 'RECOVERED_VERIFIED'
            : 'LOCAL_ONLY';

    const record: ProjectRecord = {
      projectId: cleanId,
      ownerUid: state.ownerUid,
      name: displayName,
      path: targetDir,
      description: input.description ?? existing?.description ?? '',
      goal: input.goal ?? existing?.goal ?? '',
      projectType: input.projectType || existing?.projectType || 'web',
      techStack: Array.isArray(input.techStack)
        ? input.techStack.map((t) => String(t).trim()).filter(Boolean)
        : existing?.techStack || [],
      customInstructions: input.customInstructions ?? existing?.customInstructions ?? '',
      status: input.status || existing?.status || 'En desarrollo',
      archived: input.archived ?? existing?.archived ?? false,
      deletedAt: input.deletedAt !== undefined ? input.deletedAt : (existing?.deletedAt ?? null),
      createdAt: input.createdAt || existing?.createdAt || now,
      updatedAt:
        existing?.updatedAt && existing.updatedAt > (input.updatedAt || '')
          ? existing.updatedAt
          : (input.updatedAt || now),
      lastSavedAt: now,
      lastActivityAt: now,
      versionCount: Math.max(
        existing?.versionCount || 0,
        input.versionCount || 0,
        discovery.availableVersions.length
      ),
      errorCount: Math.max(existing?.errorCount || 0, input.errorCount || 0),
      recoveryOutcome: finalOutcome,
      recoverySourceKind: sourceKind,
      recoveryReport,
      persistenceStatus: persistenceAfter,
      ...(verifiedTreeHash ? { treeHash: verifiedTreeHash } : {}),
      ...(integrityVerified ? { lastVerifiedAt: checkedAt } : {}),
      lastAgentAction:
        finalOutcome === 'full'
          ? `Código fuente recuperado (${sourceKind})`
          : finalOutcome === 'partial'
            ? `Recuperación parcial (${recoveredFilesCount} archivo(s))`
            : finalOutcome === 'integrity_failed'
              ? 'Recuperación abortada por fallo de integridad SHA-256'
              : 'Solo metadatos recuperados — pendiente de importar código fuente',
      ...(input.lastError || existing?.lastError
        ? { lastError: input.lastError || existing?.lastError }
        : {}),
    };

    if (existingIdx >= 0) {
      state.projects[existingIdx] = record;
    } else {
      state.projects = [record, ...state.projects].slice(0, MAX_WORKSPACE_PROJECTS);
    }
    if (!record.deletedAt) {
      state.activePath = targetDir;
    }
    this.saveWorkspaceState(state);

    // Snapshot ONLY when real source was recovered and no snapshots exist yet
    if (
      !input.skipAutoSnapshot &&
      (finalOutcome === 'full' || finalOutcome === 'partial') &&
      discovery.availableVersions.length === 0
    ) {
      try {
        const snap = this.createProjectVersionSnapshot(
          cleanId,
          {
            label: `v1 · Recuperado (${sourceKind})`,
            summary: message.slice(0, 200),
            actorName: 'Sistema',
            trigger: 'recovery',
          },
          state.ownerUid
        );
        if (snap.treeHash) {
          recoveryReport.verifiedTreeHash = snap.treeHash;
          recoveryReport.integrityVerified = true;
        }
      } catch (snapErr) {
        const errMsg = snapErr instanceof Error ? snapErr.message : String(snapErr);
        record.lastBackupError = `Fallo al crear snapshot post-recuperación: ${errMsg}`;
        this.artifactOutbox.markProjectStatus(state.ownerUid, cleanId, 'SYNC_FAILED', {
          error: record.lastBackupError,
        });
        if (process.env.NODE_ENV !== 'test') {
          console.error(`[Minato Persistence] ${record.lastBackupError}`);
        }
      }
    }

    this.recordOperation(
      'recover_project',
      targetDir,
      `${finalOutcome}: ${message.slice(0, 180)}`,
      finalOutcome === 'full' ? 'ok' : finalOutcome === 'integrity_failed' ? 'error' : 'warning',
      targetDir,
      state.ownerUid
    );
    invalidateProjectTechInventory(targetDir);
    this.emitActivity(
      {
        type: 'backup_restored',
        agentName: 'Sistema',
        path: targetDir,
        status: finalOutcome === 'integrity_failed' ? 'error' : 'ok',
        message: `Proyecto recuperado: ${displayName}`,
      },
      state.ownerUid
    );

    const counts = this.countProjectEntries(targetDir);
    const savedRec = state.projects.find((p) => p.projectId === cleanId) || record;
    return {
      project: {
        ...savedRec,
        localExists: true,
        fileCount: counts.fileCount,
        folderCount: counts.folderCount,
        deletedBackupCount: this.countDeletedBackups(targetDir, state.ownerUid),
        persistenceStatus: persistenceAfter,
        recoveryState:
          finalOutcome === 'full'
            ? 'healthy'
            : finalOutcome === 'partial'
              ? 'conflict'
              : finalOutcome === 'integrity_failed'
                ? 'error'
                : 'needs_local_recovery',
        recoveryOutcome: finalOutcome,
        recoverySourceKind: sourceKind,
        recoveryReport,
        storageLocation: 'local_and_firebase',
      },
      createdNewFiles,
      existedLocally,
      recoveryReport,
    };
  }

  /**
   * Versión asíncrona de recuperación que además puede extraer automáticamente respaldos ZIP locales
   * encontrados en el sandbox del usuario o en `minato-exports`.
   */
  async recoverOrHydrateProjectAsync(
    input: Parameters<WorkspaceManager['recoverOrHydrateProject']>[0],
    ownerUid = 'local'
  ): Promise<ReturnType<WorkspaceManager['recoverOrHydrateProject']>> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const discovery = this.discoverRecoverySources(
      { projectId: input.projectId, name: input.name, path: input.path },
      state.ownerUid
    );
    const shouldUseZip =
      discovery.zipCandidates.length > 0 &&
      (input.preferredSource === 'zip_archive' ||
        (!input.preferredSource || input.preferredSource === 'auto') &&
          discovery.recommendedSource === 'zip_archive');

    if (shouldUseZip) {
      const zipPath = discovery.zipCandidates[0].fullPath;
      const zipBuf = fs.readFileSync(zipPath);
      const res = await this.recoverProjectFromZipBuffer(
        input.projectId,
        {
          name: input.name,
          description: input.description,
          goal: input.goal,
          projectType: input.projectType,
          techStack: input.techStack,
          customInstructions: input.customInstructions,
          status: input.status,
          archived: input.archived,
          deletedAt: input.deletedAt,
          createdAt: input.createdAt,
          updatedAt: input.updatedAt,
          allowOverwriteNewer: input.allowOverwriteNewer,
          zipFilename: discovery.zipCandidates[0].filename,
        },
        zipBuf,
        state.ownerUid
      );
      return {
        project: res.project,
        createdNewFiles: res.recoveryReport.recoveredFilesCount > 0,
        existedLocally: Boolean(discovery.localDirPath),
        recoveryReport: res.recoveryReport,
      };
    }

    // Try remote GitHub private backup if configured and no local dir or version snapshot exists
    const shouldTryRemote =
      this.remoteArtifactStore.getStatus().configured &&
      (input.preferredSource === 'github_private' ||
        ((!input.preferredSource || input.preferredSource === 'auto') &&
          !discovery.localHasRealSource &&
          discovery.availableVersions.length === 0));

    if (shouldTryRemote) {
      const remoteVersions = await this.remoteArtifactStore.listProjectVersions(
        state.ownerUid,
        input.projectId
      );
      if (remoteVersions.length > 0) {
        for (const rv of remoteVersions) {
          this.recordRemoteVersionHighWater(
            state.ownerUid,
            input.projectId,
            Math.max(rv.versionNumber || 0, parseVersionNumberFromId(rv.versionId))
          );
        }
        const chosen = input.preferredVersionId
          ? remoteVersions.find((v) => v.versionId === input.preferredVersionId) || remoteVersions[0]
          : remoteVersions[0];
        const safeSlug = discovery.safeSlug;
        let targetDir = discovery.localDirPath || path.join(state.userSandboxRoot, safeSlug);
        fs.mkdirSync(targetDir, { recursive: true });
        targetDir = this.validateProjectDir(targetDir, state.ownerUid);
        const remoteRestore = await this.remoteArtifactStore.restoreVersionToDir(
          state.ownerUid,
          input.projectId,
          chosen.versionId,
          targetDir,
          { allowOverwriteNewer: input.allowOverwriteNewer }
        );
        if (remoteRestore.ok) {
          // Persist restored project locally and create ONE verified local CAS snapshot without re-enqueueing
          const baseRec = this.recoverOrHydrateProject(
            { ...input, preferredSource: 'local_dir', skipAutoSnapshot: true },
            state.ownerUid
          );
          const snap = this.createProjectVersionSnapshot(
            input.projectId,
            {
              label: `Recuperado desde GitHub (${chosen.label})`,
              summary: remoteRestore.detail,
              actorName: 'Sistema',
              trigger: 'recovery',
              enqueueRemote: false,
            },
            state.ownerUid
          );
          this.artifactOutbox.markProjectStatus(
            state.ownerUid,
            input.projectId,
            'BACKED_UP_VERIFIED',
            {
              error: undefined,
              remoteBackupAt: chosen.createdAt,
              verifiedAt: new Date().toISOString(),
              remoteVersionId: chosen.versionId,
              remoteTreeHash: chosen.treeHash,
            }
          );
          this.syncOutboxStatusesToState(state.ownerUid);
          baseRec.recoveryReport.sourceKind = 'github_private';
          baseRec.recoveryReport.selectedVersionId = chosen.versionId;
          baseRec.recoveryReport.verifiedTreeHash = snap.treeHash;
          baseRec.recoveryReport.integrityVerified = true;
          baseRec.recoveryReport.message = remoteRestore.detail;
          baseRec.project.persistenceStatus = 'RECOVERED_VERIFIED';
          baseRec.project.lastRemoteBackupAt = chosen.createdAt;
          baseRec.project.lastRemoteVersionId = chosen.versionId;
          return baseRec;
        }
      }
    }

    return this.recoverOrHydrateProject(input, state.ownerUid);
  }

  /**
   * Restaura el código fuente original desde un archivo ZIP directamente en un `projectId` existente
   * (sin duplicar el proyecto). Valida propiedad, protege contra Zip-Slip, detecta conflictos con
   * archivos locales más nuevos y crea una instantánea de recuperación sin borrar backups históricos.
   */
  async recoverProjectFromZipBuffer(
    projectId: string,
    metadata: {
      name?: string;
      description?: string;
      goal?: string;
      projectType?: ProjectType;
      techStack?: string[];
      customInstructions?: string;
      status?: ProjectStatus;
      archived?: boolean;
      deletedAt?: string | null;
      createdAt?: string;
      updatedAt?: string;
      allowOverwriteNewer?: boolean;
      skipUnsafeEntries?: boolean;
      includeIgnoredDirs?: boolean;
      preserveRootFolder?: boolean;
      zipFilename?: string;
    },
    buffer: Buffer,
    ownerUid = 'local'
  ): Promise<{
    project: ProjectRecord;
    recoveryReport: ProjectRecoveryReport;
  }> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const cleanId = String(projectId || '').trim();
    if (!cleanId) {
      throw new WorkspaceProjectError('PROJECT_INVALID', 'projectId obligatorio.', 400);
    }
    const conflictOwner = this.findProjectOwnerConflict(cleanId, state.ownerUid);
    if (conflictOwner) {
      throw new WorkspaceProjectError(
        'PROJECT_OWNER_MISMATCH',
        'Acceso denegado: este proyecto pertenece a otro usuario.',
        403
      );
    }

    const limits = getZipImportLimits();
    if (limits.maxUploadBytes > 0 && buffer.length > limits.maxUploadBytes) {
      throw new Error(
        `El archivo ZIP supera el límite configurado (${limits.maxUploadMb} MB).`
      );
    }

    const existingIdx = state.projects.findIndex((p) => p.projectId === cleanId);
    const existing = existingIdx >= 0 ? state.projects[existingIdx] : undefined;
    const displayName = metadata.name?.trim() || existing?.name || cleanId;
    const discovery = this.discoverRecoverySources(
      { projectId: cleanId, name: displayName },
      state.ownerUid
    );

    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
    } catch {
      zip = await JSZip.loadAsync(buffer, { checkCRC32: false });
    }
    const entries = Object.values(zip.files).filter((e) => !e.dir);
    if (entries.length === 0) {
      throw new Error('El archivo ZIP no contiene archivos válidos.');
    }
    if (limits.maxFiles > 0 && entries.length > limits.maxFiles) {
      throw new Error(
        `El ZIP contiene ${entries.length} archivos y supera el límite de ${limits.maxFiles}.`
      );
    }

    const conflictsDetected: ProjectRecoveryConflict[] = [];
    const normalizedEntries: Array<{ rel: string; entry: JSZip.JSZipObject }> = [];
    for (const entry of entries) {
      const rawName =
        (entry as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName ||
        entry.name;
      const resolved = this.resolveSafeZipRelativePath(rawName, entry.name);
      if (!resolved.ok) {
        if (metadata.skipUnsafeEntries !== false) {
          conflictsDetected.push({ path: rawName.slice(0, 260), reason: 'unsafe_path' });
          continue;
        }
        throw new Error(resolved.reason);
      }
      if (
        !metadata.includeIgnoredDirs &&
        resolved.segments.some((s) => s === '.git' || IGNORED_DIRS.has(s))
      ) {
        continue;
      }
      const base = resolved.segments[resolved.segments.length - 1];
      if (isSensitiveFilename(base)) continue;
      normalizedEntries.push({ rel: resolved.normalized, entry });
    }

    if (normalizedEntries.length === 0) {
      throw new Error('No se encontraron archivos fuente seguros dentro del ZIP.');
    }

    const firstSegs = new Set(normalizedEntries.map((e) => e.rel.split('/')[0]));
    const stripPrefix =
      !metadata.preserveRootFolder &&
      firstSegs.size === 1 &&
      normalizedEntries.every((e) => e.rel.includes('/'))
        ? `${Array.from(firstSegs)[0]}/`
        : '';

    let targetDir = discovery.localDirPath || '';
    if (!targetDir) {
      let candidateDir = path.join(state.userSandboxRoot, discovery.safeSlug);
      const ownedByAnother = state.projects.some(
        (p) => path.resolve(p.path) === path.resolve(candidateDir) && p.projectId !== cleanId
      );
      if (ownedByAnother) {
        const suffix = cleanId.replace(/[^a-z0-9]/gi, '').slice(-8).toLowerCase() || crypto.randomUUID().slice(0, 6);
        candidateDir = path.join(state.userSandboxRoot, `${discovery.safeSlug}-${suffix}`);
      }
      fs.mkdirSync(candidateDir, { recursive: true });
      targetDir = this.validateProjectDir(candidateDir, state.ownerUid);
    } else {
      targetDir = this.validateProjectDir(targetDir, state.ownerUid);
    }

    const allowOverwriteNewer = Boolean(metadata.allowOverwriteNewer);
    const wasStubDir = this.isMetadataStubOnlyDir(targetDir);
    let recoveredFilesCount = 0;
    let skippedExistingCount = 0;
    let totalExtractedBytes = 0;

    for (const item of normalizedEntries) {
      const rel = stripPrefix ? item.rel.slice(stripPrefix.length) : item.rel;
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        conflictsDetected.push({ path: item.rel, reason: 'unsafe_path' });
        continue;
      }
      let buf: Buffer;
      try {
        buf = await item.entry.async('nodebuffer');
      } catch {
        conflictsDetected.push({ path: rel, reason: 'corrupted_entry' });
        continue;
      }
      if (limits.maxSingleFileBytes > 0 && buf.length > limits.maxSingleFileBytes) {
        conflictsDetected.push({ path: rel, reason: 'corrupted_entry' });
        continue;
      }
      totalExtractedBytes += buf.length;
      if (limits.maxUncompressedBytes > 0 && totalExtractedBytes > limits.maxUncompressedBytes) {
        throw new Error(`El contenido descomprimido supera el límite (${limits.maxUncompressedMb} MB).`);
      }

      let dest: string;
      try {
        dest = this.safePath(rel, targetDir, false, state.ownerUid);
      } catch {
        conflictsDetected.push({ path: rel, reason: 'unsafe_path' });
        continue;
      }

      const entryTimeMs = item.entry.date ? item.entry.date.getTime() : 0;
      const sourceSha = computeBufferSha256(buf);
      if (fs.existsSync(dest)) {
        const destStat = fs.statSync(dest);
        const destSha = computeBufferSha256(fs.readFileSync(dest));
        if (destSha === sourceSha) {
          skippedExistingCount += 1;
          continue;
        }
        const isStubFile = wasStubDir && (rel === '.minato-project.json' || rel === 'README.md');
        if (!isStubFile && destStat.mtimeMs > entryTimeMs && !allowOverwriteNewer) {
          conflictsDetected.push({
            path: rel,
            reason: 'local_file_newer',
            localUpdatedAt: destStat.mtime.toISOString(),
            sourceTimestamp: entryTimeMs > 0 ? new Date(entryTimeMs).toISOString() : undefined,
          });
          continue;
        }
        if (!isStubFile && allowOverwriteNewer) {
          try {
            this.createBackupRecord(rel, dest, targetDir, 'before-restore-', state.ownerUid);
          } catch {
            // non-fatal
          }
        }
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
      recoveredFilesCount += 1;
    }

    // If the ZIP did not include a custom .minato-project.json, update stub marker cleanly so projectId stays linked
    if (wasStubDir) {
      const markerPath = path.join(targetDir, '.minato-project.json');
      const marker = this.readMetadataMarker(targetDir);
      if (marker?.source === 'firebase_metadata_only' || marker?.source === 'firebase_metadata_recovery') {
        try {
          fs.unlinkSync(markerPath);
        } catch {
          // ignore
        }
      }
    }

    const outcome: ProjectRecoveryOutcome =
      recoveredFilesCount === 0 && skippedExistingCount === 0
        ? 'pending_source_import'
        : conflictsDetected.length > 0
          ? 'partial'
          : 'full';

    const checkedAt = new Date().toISOString();
    const zipLabel = metadata.zipFilename || 'respaldo.zip';
    const message =
      outcome === 'full'
        ? `Recuperación completa desde ZIP (${zipLabel}): ${recoveredFilesCount} archivo(s) restaurados${
            skippedExistingCount > 0 ? `, ${skippedExistingCount} ya idénticos` : ''
          }.`
        : outcome === 'partial'
          ? `Recuperación parcial desde ZIP (${zipLabel}): ${recoveredFilesCount} restaurado(s), ${conflictsDetected.length} entrada(s)/conflicto(s) protegidos.`
          : `No se pudo restaurar ningún archivo válido desde ${zipLabel}.`;

    const sourcesChecked: ProjectRecoverySourceCheck[] = [
      ...discovery.sourcesChecked.filter((s) => s.source !== 'zip_archive'),
      {
        source: 'zip_archive',
        found: recoveredFilesCount > 0 || skippedExistingCount > 0,
        itemCount: normalizedEntries.length,
        pathOrId: zipLabel,
        latestTimestamp: checkedAt,
        detail: message,
      },
    ];

    const recoveryReport: ProjectRecoveryReport = {
      projectId: cleanId,
      outcome,
      sourceKind: 'zip_archive',
      recoveredFilesCount,
      skippedExistingCount,
      conflictsDetected,
      availableVersions: discovery.availableVersions,
      zipCandidates: discovery.zipCandidates.map(({ filename, size, modifiedAt }) => ({
        filename,
        size,
        modifiedAt,
      })),
      sourcesChecked,
      message,
      backupsPreserved: true,
      checkedAt,
    };

    const record: ProjectRecord = {
      projectId: cleanId,
      ownerUid: state.ownerUid,
      name: displayName,
      path: targetDir,
      description: metadata.description ?? existing?.description ?? '',
      goal: metadata.goal ?? existing?.goal ?? '',
      projectType: metadata.projectType || existing?.projectType || 'web',
      techStack: Array.isArray(metadata.techStack)
        ? metadata.techStack
        : existing?.techStack || [],
      customInstructions: metadata.customInstructions ?? existing?.customInstructions ?? '',
      status: metadata.status || existing?.status || 'En desarrollo',
      archived: metadata.archived ?? existing?.archived ?? false,
      deletedAt: metadata.deletedAt !== undefined ? metadata.deletedAt : (existing?.deletedAt ?? null),
      createdAt: metadata.createdAt || existing?.createdAt || checkedAt,
      updatedAt: checkedAt,
      lastSavedAt: checkedAt,
      lastActivityAt: checkedAt,
      versionCount: existing?.versionCount || 0,
      errorCount: existing?.errorCount || 0,
      recoveryOutcome: outcome,
      recoverySourceKind: 'zip_archive',
      recoveryReport,
      lastAgentAction: `Código fuente recuperado desde ZIP (${recoveredFilesCount} archivo(s))`,
      ...(existing?.lastError ? { lastError: existing.lastError } : {}),
    };

    if (existingIdx >= 0) {
      state.projects[existingIdx] = record;
    } else {
      state.projects = [record, ...state.projects].slice(0, MAX_WORKSPACE_PROJECTS);
    }
    if (!record.deletedAt) {
      state.activePath = targetDir;
    }
    this.saveWorkspaceState(state);

    if (recoveredFilesCount > 0) {
      try {
        const snap = this.createProjectVersionSnapshot(
          cleanId,
          {
            label: `Recuperado desde ZIP (${zipLabel})`,
            summary: `${recoveredFilesCount} archivo(s) restaurados desde ${zipLabel}`,
            actorName: 'Usuario',
            trigger: 'import_zip',
          },
          state.ownerUid
        );
        if (snap.treeHash) {
          recoveryReport.verifiedTreeHash = snap.treeHash;
          recoveryReport.integrityVerified = true;
        }
      } catch (snapErr) {
        const errMsg = snapErr instanceof Error ? snapErr.message : String(snapErr);
        record.lastBackupError = `Fallo al crear snapshot post-ZIP: ${errMsg}`;
        this.artifactOutbox.markProjectStatus(state.ownerUid, cleanId, 'SYNC_FAILED', {
          error: record.lastBackupError,
        });
        if (process.env.NODE_ENV !== 'test') {
          console.error(`[Minato Persistence] ${record.lastBackupError}`);
        }
      }
    }

    this.recordOperation(
      'recover_project_zip',
      targetDir,
      message,
      outcome === 'full' ? 'ok' : 'warning',
      targetDir,
      state.ownerUid
    );
    invalidateProjectTechInventory(targetDir);
    this.emitActivity(
      {
        type: 'backup_restored',
        agentName: 'Sistema',
        path: targetDir,
        status: 'ok',
        message: `Código recuperado desde ZIP: ${displayName}`,
      },
      state.ownerUid
    );

    const counts = this.countProjectEntries(targetDir);
    const savedRec = state.projects.find((p) => p.projectId === cleanId) || record;
    return {
      project: {
        ...savedRec,
        localExists: true,
        fileCount: counts.fileCount,
        folderCount: counts.folderCount,
        deletedBackupCount: this.countDeletedBackups(targetDir, state.ownerUid),
        recoveryState: outcome === 'full' ? 'healthy' : outcome === 'partial' ? 'conflict' : 'needs_local_recovery',
        recoveryOutcome: outcome,
        recoverySourceKind: 'zip_archive',
        recoveryReport,
        storageLocation: 'local_and_firebase',
      },
      recoveryReport,
    };
  }

  async recoverProjectFromZipFile(
    projectId: string,
    zipFilePath: string,
    metadata: Parameters<WorkspaceManager['recoverProjectFromZipBuffer']>[1],
    ownerUid = 'local'
  ): ReturnType<WorkspaceManager['recoverProjectFromZipBuffer']> {
    const buffer = fs.readFileSync(zipFilePath);
    return this.recoverProjectFromZipBuffer(projectId, metadata, buffer, ownerUid);
  }

  restoreProjectsBulk(
    projectIds: string[],
    ownerUid = 'local'
  ): {
    restored: ProjectRecord[];
    failed: Array<{ projectId: string; error: string; code?: ProjectErrorCode }>;
  } {
    const restored: ProjectRecord[] = [];
    const failed: Array<{ projectId: string; error: string; code?: ProjectErrorCode }> = [];
    const seen = new Set<string>();
    for (const rawId of projectIds) {
      const pid = String(rawId || '').trim();
      if (!pid || seen.has(pid)) continue;
      seen.add(pid);
      try {
        restored.push(this.restoreProject(pid, ownerUid));
      } catch (err: unknown) {
        failed.push({
          projectId: pid,
          error: err instanceof Error ? err.message : String(err),
          code: err instanceof WorkspaceProjectError ? err.code : undefined,
        });
      }
    }
    return { restored, failed };
  }

  permanentlyDeleteProject(
    projectIdOrPath: string,
    ownerUid = 'local',
    options?: {
      requireTrash?: boolean;
      confirmed?: boolean;
      actorType?: 'user' | 'system' | 'auto';
    }
  ): {
    deleted: string;
    projectId: string;
    existedLocally: boolean;
    deletedLocal: boolean;
    nextActivePath: string;
    nextActiveProjectId?: string;
    cleanedVersions: number;
    cleanedBackups: number;
  } {
    if (options?.confirmed === false) {
      throw new WorkspaceProjectError(
        'PROJECT_INVALID',
        'Se requiere confirmación explícita para eliminar un proyecto permanentemente.',
        400
      );
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const target = this.resolveProjectOrThrow(state, projectIdOrPath);
    if (options?.requireTrash && !target.deletedAt) {
      throw new WorkspaceProjectError(
        'PROJECT_INVALID',
        `El proyecto "${target.name}" no está en la papelera. Envíalo primero a la papelera antes de eliminarlo permanentemente.`,
        409
      );
    }
    state.projects = state.projects.filter((p) => p.projectId !== target.projectId);
    if (
      target.path.startsWith(`${state.userSandboxRoot}${path.sep}`) &&
      path.basename(target.path) === 'minato-demo-api'
    ) {
      state.demoSeedDismissed = true;
    }

    // Remove folder on disk ONLY if it is a real non-symlink directory strictly inside the owner's sandbox root
    let deletedLocal = false;
    if (target.path && isStrictlyInsideRoot(target.path, state.userSandboxRoot)) {
      fs.rmSync(target.path, { recursive: true, force: true });
      invalidateProjectTechInventory(target.path);
      deletedLocal = true;
    }

    // Clean up project versions directory safely inside VERSIONS_ROOT
    let cleanedVersions = 0;
    const versionsDir = this.getProjectVersionsDir(state.ownerUid, target.projectId);
    if (isStrictlyInsideRoot(versionsDir, VERSIONS_ROOT)) {
      try {
        cleanedVersions = fs
          .readdirSync(versionsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory()).length;
        fs.rmSync(versionsDir, { recursive: true, force: true });
      } catch {
        // Non-fatal cleanup error; project record itself is already removed
      }
    }
    void this.artifactStore.deleteProjectArtifacts(state.ownerUid, target.projectId);
    this.artifactOutbox.deleteProjectEntries(state.ownerUid, target.projectId);

    // Clean up project backup bucket safely inside BACKUPS_ROOT
    let cleanedBackups = 0;
    if (target.path) {
      const bucket = this.getBackupBucket(target.path, state.ownerUid);
      const bucketDir = path.resolve(BACKUPS_ROOT, bucket);
      const bucketPrefix = `${bucket}:`;
      for (const k of Array.from(this.backupIndex.keys())) {
        if (k.startsWith(bucketPrefix)) {
          this.backupIndex.delete(k);
        }
      }
      if (isStrictlyInsideRoot(bucketDir, BACKUPS_ROOT)) {
        try {
          cleanedBackups = fs
            .readdirSync(bucketDir, { recursive: true })
            .filter((entry) => String(entry).endsWith('.manifest.json')).length;
          fs.rmSync(bucketDir, { recursive: true, force: true });
        } catch {
          // Non-fatal cleanup error
        }
      }
      for (const attrKey of Array.from(state.fileAttributions.keys())) {
        if (attrKey === target.path || attrKey.startsWith(`${target.path}${path.sep}`)) {
          state.fileAttributions.delete(attrKey);
        }
      }
    }

    if (state.activePath === target.path) {
      state.activePath =
        state.projects.find((p) => !p.deletedAt && !p.archived)?.path || '';
    }
    const nextActiveRec = state.activePath
      ? state.projects.find((p) => p.path === state.activePath)
      : undefined;
    this.saveWorkspaceState(state);
    this.recordOperation(
      'delete_project_permanent',
      target.path,
      `Eliminado permanentemente: ${target.name} (${cleanedVersions} versión(es), ${cleanedBackups} backup(s))`,
      'warning',
      target.path,
      state.ownerUid,
      { projectId: target.projectId, actorType: options?.actorType || 'user' }
    );
    return {
      deleted: target.projectId,
      projectId: target.projectId,
      existedLocally: true,
      deletedLocal,
      nextActivePath: state.activePath,
      nextActiveProjectId: nextActiveRec?.projectId,
      cleanedVersions,
      cleanedBackups,
    };
  }

  /**
   * Elimina permanentemente múltiples proyectos que se encuentren en la papelera del propietario,
   * exigiendo confirmación explícita y aislando cualquier fallo individual sin afectar a los demás.
   */
  permanentlyDeleteProjectsBulk(
    projectIds: string[],
    ownerUid = 'local',
    options?: { requireTrash?: boolean; confirmed?: boolean }
  ): {
    deleted: Array<{
      projectId: string;
      deletedLocal: boolean;
      cleanedVersions: number;
      cleanedBackups: number;
    }>;
    failed: Array<{ projectId: string; error: string; code?: ProjectErrorCode }>;
  } {
    if (!options?.confirmed) {
      throw new WorkspaceProjectError(
        'PROJECT_INVALID',
        'Se requiere confirmación explícita para eliminar proyectos permanentemente.',
        400
      );
    }
    const deleted: Array<{
      projectId: string;
      deletedLocal: boolean;
      cleanedVersions: number;
      cleanedBackups: number;
    }> = [];
    const failed: Array<{ projectId: string; error: string; code?: ProjectErrorCode }> = [];
    const seen = new Set<string>();
    for (const rawId of projectIds) {
      const pid = String(rawId || '').trim();
      if (!pid || seen.has(pid)) continue;
      seen.add(pid);
      try {
        const res = this.permanentlyDeleteProject(pid, ownerUid, {
          requireTrash: options.requireTrash !== false,
          confirmed: true,
          actorType: 'user',
        });
        deleted.push({
          projectId: res.projectId,
          deletedLocal: res.deletedLocal,
          cleanedVersions: res.cleanedVersions,
          cleanedBackups: res.cleanedBackups,
        });
      } catch (err: unknown) {
        failed.push({
          projectId: pid,
          error: err instanceof Error ? err.message : String(err),
          code: err instanceof WorkspaceProjectError ? err.code : undefined,
        });
      }
    }
    this.recordOperation(
      'delete_projects_permanent_bulk',
      `${deleted.length} proyecto(s)`,
      `Eliminación masiva en papelera: ${deleted.length} eliminados, ${failed.length} fallidos`,
      failed.length > 0 ? 'warning' : 'ok',
      '',
      ownerUid,
      { actorType: 'user' }
    );
    return { deleted, failed };
  }

  async exportProjectZip(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): Promise<{ filename: string; buffer: Buffer; fileCount: number }> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    const root = rec
      ? this.assertPathAllowedForOwner(state, rec.path)
      : this.activeRoot(projectIdOrPath, state.ownerUid);
    const limits = getZipImportLimits();
    const zip = new JSZip();
    const files = this.listFiles('', root, limits.maxListFiles, state.ownerUid);
    let added = 0;
    for (const f of files) {
      if (isSensitiveFilename(path.basename(f.path))) continue;
      if (limits.maxSingleFileBytes > 0 && f.size > limits.maxSingleFileBytes) continue;
      try {
        const abs = this.safePath(f.path, root, false, state.ownerUid);
        const bytes = fs.readFileSync(abs);
        zip.file(f.path, bytes);
        added += 1;
      } catch {
        continue;
      }
    }
    const baseName = (rec?.name || path.basename(root) || 'minato-project')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-');
    const buffer = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
    return {
      filename: `${baseName}.zip`,
      buffer,
      fileCount: added,
    };
  }

  private resolveSafeZipRelativePath(
    rawName: string,
    fallbackName: string
  ): { ok: true; segments: string[]; normalized: string } | { ok: false; reason: string } {
    if (rawName.includes('\0') || fallbackName.includes('\0')) {
      return { ok: false, reason: 'Ruta con byte nulo (\\0) detectada.' };
    }
    if (
      /^([A-Za-z]:|[\\/])/.test(rawName) ||
      /^([A-Za-z]:|[\\/])/.test(fallbackName)
    ) {
      return { ok: false, reason: 'Ruta absoluta o peligrosa (Zip-Slip) detectada en el archivo ZIP.' };
    }
    const unix = rawName.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
    const segments = unix.split('/').filter((s) => s.length > 0 && s !== '.');
    if (segments.some((s) => s === '..')) {
      return { ok: false, reason: 'Ruta traversal peligrosa (Zip-Slip) detectada en el archivo ZIP.' };
    }
    if (segments.length === 0) {
      return { ok: false, reason: 'Ruta vacía tras normalizar.' };
    }
    return { ok: true, segments, normalized: segments.join('/') };
  }

  private buildDuplicateSafePath(relPath: string, counter: number): string {
    const ext = path.posix.extname(relPath);
    const base = relPath.slice(0, relPath.length - ext.length);
    return `${base}.__duplicate-${counter}${ext}`;
  }

  async importProjectZipFromFile(
    zipFilePath: string,
    projectName?: string,
    options?: ZipImportOptions,
    ownerUid = 'local'
  ): Promise<{ project: ProjectRecord; report: ZipImportReport }> {
    const limits = getZipImportLimits();
    const stat = fs.statSync(zipFilePath);
    if (limits.maxUploadBytes > 0 && stat.size > limits.maxUploadBytes) {
      throw new Error(
        `El archivo ZIP (${(stat.size / (1024 * 1024)).toFixed(1)} MB) supera el límite configurado de MINATO (${limits.maxUploadMb} MB). Puedes ajustarlo con MINATO_ZIP_MAX_UPLOAD_MB.`
      );
    }
    const buffer = fs.readFileSync(zipFilePath);
    return this.importProjectZipDetailed(buffer, projectName, options, ownerUid);
  }

  async importProjectZipDetailed(
    buffer: Buffer,
    projectName?: string,
    options?: ZipImportOptions,
    ownerUid = 'local'
  ): Promise<{ project: ProjectRecord; report: ZipImportReport }> {
    const t0 = Date.now();
    const state = this.getOrCreateOwnerState(ownerUid);
    const limits = getZipImportLimits();
    const batchSize = Math.max(
      5,
      Math.min(500, options?.batchSize ?? limits.batchSize)
    );
    const signal = options?.signal;
    const emitProgress = (p: ZipImportProgress) => {
      try {
        options?.onProgress?.(p);
      } catch {
        // Non-fatal UI callback error
      }
    };

    if (signal?.aborted) {
      throw new Error('Importación ZIP cancelada por el usuario.');
    }

    if (limits.maxUploadBytes > 0 && buffer.length > limits.maxUploadBytes) {
      throw new Error(
        `El archivo ZIP (${(buffer.length / (1024 * 1024)).toFixed(1)} MB) supera el límite configurado de MINATO (${limits.maxUploadMb} MB).`
      );
    }

    emitProgress({
      phase: 'scanning',
      processed: 0,
      total: 0,
      extractedFiles: 0,
      extractedBytes: 0,
      batchIndex: 0,
      totalBatches: 0,
      warningsCount: 0,
      errorsCount: 0,
    });

    let zip: JSZip;
    let resilientCrcFallback = false;
    try {
      zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
    } catch (strictErr) {
      try {
        zip = await JSZip.loadAsync(buffer, { checkCRC32: false });
        resilientCrcFallback = true;
      } catch (err) {
        throw new Error(
          `El archivo ZIP está corrupto o no tiene un formato válido: ${err instanceof Error ? err.message : String(strictErr)}`
        );
      }
    }

    const entries = Object.values(zip.files).filter((entry) => !entry.dir);
    if (entries.length === 0) {
      throw new Error('El archivo ZIP no contiene archivos válidos.');
    }
    if (limits.maxFiles > 0 && entries.length > limits.maxFiles) {
      throw new Error(
        `El ZIP contiene ${entries.length} archivos y supera el límite configurado de ${limits.maxFiles} (configurable mediante MINATO_ZIP_MAX_FILES=0 para ilimitado).`
      );
    }

    const duplicates: ZipImportDuplicateInfo[] = [];
    const corruptedEntries: Array<{ path: string; error: string }> = [];
    const unsafePaths: Array<{ path: string; reason: string }> = [];
    const skippedIgnoredSamples: string[] = [];
    const skippedSensitiveSamples: string[] = [];
    const skippedOversizedFiles: Array<{ path: string; size: number; limitBytes: number }> = [];
    const warnings: string[] = [];
    let skippedIgnoredCount = 0;
    let skippedSensitiveCount = 0;

    const normalizedEntries: Array<{ rel: string; entry: JSZip.JSZipObject }> = [];
    for (const entry of entries) {
      const rawEntryName =
        (entry as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName ||
        entry.name;
      const resolved = this.resolveSafeZipRelativePath(rawEntryName, entry.name);
      if (!resolved.ok) {
        if (options?.skipUnsafeEntries) {
          unsafePaths.push({ path: rawEntryName.slice(0, 260), reason: resolved.reason });
          continue;
        }
        throw new Error(resolved.reason);
      }
      const { segments, normalized } = resolved;
      if (
        !options?.includeIgnoredDirs &&
        (segments.some((s) => s === '.git') || segments.some((s) => IGNORED_DIRS.has(s)))
      ) {
        skippedIgnoredCount += 1;
        if (skippedIgnoredSamples.length < 20) skippedIgnoredSamples.push(normalized);
        continue;
      }
      const base = segments[segments.length - 1];
      if (isSensitiveFilename(base)) {
        skippedSensitiveCount += 1;
        if (skippedSensitiveSamples.length < 20) skippedSensitiveSamples.push(normalized);
        continue;
      }
      normalizedEntries.push({ rel: normalized, entry });
    }

    if (normalizedEntries.length === 0) {
      throw new Error('No se encontraron archivos seguros para importar en el ZIP.');
    }

    const firstSegs = new Set(normalizedEntries.map((e) => e.rel.split('/')[0]));
    const stripPrefix =
      !options?.preserveRootFolder &&
      firstSegs.size === 1 &&
      normalizedEntries.every((e) => e.rel.includes('/'))
        ? `${Array.from(firstSegs)[0]}/`
        : '';

    const cleanTitle =
      projectName?.trim() ||
      (stripPrefix ? stripPrefix.slice(0, -1) : '') ||
      `proyecto-importado-${crypto.randomUUID().slice(0, 6)}`;

    // Prepare isolated staging directory on disk (avoids holding all file buffers in RAM)
    const slugBase =
      cleanTitle
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'proyecto';
    const importId = crypto.randomUUID().slice(0, 10);
    const stagingDir = path.join(state.userSandboxRoot, `.import-staging-${importId}`);
    const journalPath = path.join(state.userSandboxRoot, `.import-journal-${importId}.json`);
    fs.mkdirSync(stagingDir, { recursive: true });
    const stagingRealRoot = fs.realpathSync(stagingDir);

    let extractedFiles = 0;
    let totalExtractedBytes = 0;
    let maxDepth = 0;
    const totalBatches = Math.ceil(normalizedEntries.length / batchSize);
    const seenExact = new Map<string, string>(); // rel -> sha256
    const seenLower = new Map<string, string>(); // lowerRel -> originalRel
    const dupCounters = new Map<string, number>();

    const writeJournal = (phase: string, processed: number) => {
      try {
        fs.writeFileSync(
          journalPath,
          JSON.stringify({
            importId,
            ownerUid: state.ownerUid,
            projectName: cleanTitle,
            phase,
            processed,
            total: normalizedEntries.length,
            extractedFiles,
            totalExtractedBytes,
            corruptedCount: corruptedEntries.length,
            updatedAt: new Date().toISOString(),
          }),
          'utf-8'
        );
      } catch {
        // Non-fatal journal error
      }
    };

    try {
      for (let b = 0; b < totalBatches; b += 1) {
        if (signal?.aborted) {
          throw new Error('Importación ZIP cancelada por el usuario.');
        }
        const start = b * batchSize;
        const batch = normalizedEntries.slice(start, start + batchSize);

        for (let i = 0; i < batch.length; i += 1) {
          if (signal?.aborted) {
            throw new Error('Importación ZIP cancelada por el usuario.');
          }
          const item = batch[i];
          let rel = stripPrefix ? item.rel.slice(stripPrefix.length) : item.rel;
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            unsafePaths.push({ path: item.rel, reason: 'Ruta inválida tras quitar prefijo raíz.' });
            continue;
          }

          let buf: Buffer;
          try {
            buf = await item.entry.async('nodebuffer');
            if (resilientCrcFallback) {
              const entryMeta = item.entry as JSZip.JSZipObject & {
                _data?: { crc32?: number; uncompressedSize?: number };
              };
              const expectedCrc = entryMeta._data?.crc32;
              if (typeof expectedCrc === 'number') {
                const actualCrc = computeBufferCrc32(buf);
                if ((expectedCrc >>> 0) !== actualCrc) {
                  throw new Error('CRC32 inválido: la entrada está dañada.');
                }
              }
              const expectedSize = entryMeta._data?.uncompressedSize;
              if (typeof expectedSize === 'number' && expectedSize >= 0 && buf.length !== expectedSize) {
                throw new Error(
                  `Tamaño descomprimido inconsistente (esperado ${expectedSize}, recibido ${buf.length}).`
                );
              }
            }
          } catch (err) {
            corruptedEntries.push({
              path: rel,
              error: err instanceof Error ? err.message : String(err),
            });
            continue;
          }

          if (limits.maxSingleFileBytes > 0 && buf.length > limits.maxSingleFileBytes) {
            skippedOversizedFiles.push({
              path: rel,
              size: buf.length,
              limitBytes: limits.maxSingleFileBytes,
            });
            continue;
          }

          totalExtractedBytes += buf.length;
          if (limits.maxUncompressedBytes > 0 && totalExtractedBytes > limits.maxUncompressedBytes) {
            throw new Error(
              `El contenido descomprimido supera el límite configurado de ${limits.maxUncompressedMb} MB (configurable con MINATO_ZIP_MAX_UNCOMPRESSED_MB).`
            );
          }

          // Guard against extreme zip-bomb decompression ratios once extracted payload is substantial (> 10 MB)
          if (
            limits.maxCompressionRatio > 0 &&
            buffer.length > 0 &&
            totalExtractedBytes > 10 * 1024 * 1024 &&
            totalExtractedBytes / buffer.length > limits.maxCompressionRatio
          ) {
            throw new Error(
              `Posible zip-bomb detectado: proporción de compresión superior a ${limits.maxCompressionRatio}x.`
            );
          }

          const sha256 = computeBufferSha256(buf);
          let targetRel = rel;
          const prevHash = seenExact.get(rel);
          if (prevHash !== undefined) {
            if (prevHash === sha256) {
              duplicates.push({
                originalPath: rel,
                savedAs: rel,
                action: 'deduplicated_identical',
                sha256,
              });
              continue;
            }
            const nextCount = (dupCounters.get(rel) || 0) + 1;
            dupCounters.set(rel, nextCount);
            targetRel = this.buildDuplicateSafePath(rel, nextCount);
            duplicates.push({
              originalPath: rel,
              savedAs: targetRel,
              action: 'preserved_renamed',
              sha256,
            });
          } else {
            seenExact.set(rel, sha256);
            const lowerRel = rel.toLowerCase();
            const existingCase = seenLower.get(lowerRel);
            if (existingCase && existingCase !== rel) {
              duplicates.push({
                originalPath: rel,
                savedAs: rel,
                action: 'case_collision_preserved',
                sha256,
              });
            } else {
              seenLower.set(lowerRel, rel);
            }
          }

          // Strict confinement check against staging root (path traversal protection)
          const candidateTarget = path.resolve(stagingRealRoot, ...targetRel.split('/'));
          if (
            candidateTarget === stagingRealRoot ||
            !candidateTarget.startsWith(`${stagingRealRoot}${path.sep}`)
          ) {
            if (options?.skipUnsafeEntries) {
              unsafePaths.push({ path: targetRel, reason: 'Ruta fuera del directorio destino.' });
              continue;
            }
            throw new Error('Ruta peligrosa (Zip-Slip) detectada durante la extracción.');
          }

          fs.mkdirSync(path.dirname(candidateTarget), { recursive: true });
          fs.writeFileSync(candidateTarget, buf);
          extractedFiles += 1;
          const depth = targetRel.split('/').length - 1;
          if (depth > maxDepth) maxDepth = depth;
        }

        const processed = Math.min(normalizedEntries.length, start + batch.length);
        writeJournal('extracting', processed);
        emitProgress({
          phase: 'extracting',
          processed,
          total: normalizedEntries.length,
          extractedFiles,
          extractedBytes: totalExtractedBytes,
          batchIndex: b + 1,
          totalBatches,
          currentFile: batch[batch.length - 1]?.rel,
          warningsCount: duplicates.length + skippedIgnoredCount + skippedSensitiveCount + skippedOversizedFiles.length,
          errorsCount: corruptedEntries.length + unsafePaths.length,
        });

        // Yield to the event loop between batches so HTTP/SSE/health endpoints stay responsive
        if (b + 1 < totalBatches) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      if (extractedFiles === 0) {
        throw new Error('No se pudo extraer ningún archivo válido del ZIP.');
      }

      emitProgress({
        phase: 'finalizing',
        processed: normalizedEntries.length,
        total: normalizedEntries.length,
        extractedFiles,
        extractedBytes: totalExtractedBytes,
        batchIndex: totalBatches,
        totalBatches,
        warningsCount: duplicates.length + skippedIgnoredCount + skippedSensitiveCount + skippedOversizedFiles.length,
        errorsCount: corruptedEntries.length + unsafePaths.length,
      });

      // Atomically move staging folder into final project directory
      let finalDir = path.join(state.userSandboxRoot, slugBase);
      if (fs.existsSync(finalDir)) {
        finalDir = path.join(state.userSandboxRoot, `${slugBase}-${importId.slice(0, 6)}`);
      }
      fs.renameSync(stagingDir, finalDir);
      const resolvedDir = this.validateProjectDir(finalDir);
      try {
        if (fs.existsSync(journalPath)) fs.unlinkSync(journalPath);
      } catch {
        // ignore cleanup
      }

      const now = new Date().toISOString();
      const projectId = `proj-${crypto.randomUUID().slice(0, 12)}`;
      const record: ProjectRecord = {
        projectId,
        ownerUid: state.ownerUid,
        name: cleanTitle,
        path: resolvedDir,
        description: options?.description?.trim() || 'Importado desde archivo ZIP en MINATO Beta.',
        goal: '',
        projectType: options?.projectType || 'web',
        techStack: options?.techStack || [],
        customInstructions: '',
        status: 'Nuevo',
        archived: false,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
        lastSavedAt: now,
        lastActivityAt: now,
        lastAgentAction: `ZIP importado (${extractedFiles} archivo(s))`,
        versionCount: 0,
        errorCount: corruptedEntries.length,
      };

      state.projects = [record, ...state.projects].slice(0, MAX_WORKSPACE_PROJECTS);
      state.activePath = resolvedDir;
      this.saveWorkspaceState(state);

      let snapshotCreated = false;
      let snapshotNote: string | undefined;
      if (limits.snapshotMaxFiles === 0 || extractedFiles <= limits.snapshotMaxFiles) {
        try {
          this.createProjectVersionSnapshot(
            record.projectId,
            {
              label: 'ZIP Importado (completo)',
              summary: `${extractedFiles} archivo(s) importados desde ZIP`,
              actorName: 'Usuario',
              trigger: 'manual',
            },
            state.ownerUid
          );
          snapshotCreated = true;
        } catch (err) {
          snapshotNote = `No se pudo generar instantánea automática: ${err instanceof Error ? err.message : String(err)}`;
        }
      } else {
        snapshotNote = `Instantánea automática omitida para optimizar rendimiento (${extractedFiles} archivos > límite ${limits.snapshotMaxFiles}; configurable con MINATO_ZIP_SNAPSHOT_MAX_FILES).`;
        warnings.push(snapshotNote);
      }

      if (skippedIgnoredCount > 0) {
        warnings.push(
          `${skippedIgnoredCount} archivo(s) en carpetas ignoradas (ej. node_modules/.git) omitidos.`
        );
      }
      if (skippedSensitiveCount > 0) {
        warnings.push(
          `${skippedSensitiveCount} archivo(s) sensible(s) protegidos omitidos (ej. .env/llaves).`
        );
      }
      if (duplicates.length > 0) {
        warnings.push(`${duplicates.length} colisión(es)/duplicado(s) detectados sin pérdida silenciosa.`);
      }
      if (corruptedEntries.length > 0) {
        warnings.push(`${corruptedEntries.length} entrada(s) corrupta(s) aisladas durante la extracción.`);
      }
      if (skippedOversizedFiles.length > 0) {
        warnings.push(`${skippedOversizedFiles.length} archivo(s) superaron el límite individual.`);
      }

      this.recordOperation(
        'import_zip',
        resolvedDir,
        `ZIP importado: ${extractedFiles} archivo(s) en "${cleanTitle}" (${totalBatches} lote(s))`,
        corruptedEntries.length > 0 ? 'warning' : 'ok',
        resolvedDir,
        state.ownerUid
      );
      invalidateProjectTechInventory(resolvedDir);
      this.emitActivity(
        {
          type: 'project_created',
          agentName: 'Usuario',
          path: resolvedDir,
          status: 'ok',
          message: `ZIP importado: ${cleanTitle}`,
        },
        state.ownerUid
      );

      const report: ZipImportReport = {
        totalEntriesInZip: entries.length,
        extractedFiles,
        totalExtractedBytes,
        maxDepth,
        batchesProcessed: totalBatches,
        batchSize,
        strippedRootPrefix: stripPrefix,
        durationMs: Date.now() - t0,
        duplicates,
        corruptedEntries,
        unsafePaths,
        skippedIgnoredCount,
        skippedIgnoredSamples,
        skippedSensitiveCount,
        skippedSensitiveSamples,
        skippedOversizedFiles,
        snapshotCreated,
        snapshotNote,
        warnings,
        limitsApplied: {
          maxFiles: limits.maxFiles,
          maxUncompressedBytes: limits.maxUncompressedBytes,
          maxSingleFileBytes: limits.maxSingleFileBytes,
          maxCompressionRatio: limits.maxCompressionRatio,
        },
      };

      emitProgress({
        phase: 'completed',
        processed: normalizedEntries.length,
        total: normalizedEntries.length,
        extractedFiles,
        extractedBytes: totalExtractedBytes,
        batchIndex: totalBatches,
        totalBatches,
        warningsCount: warnings.length,
        errorsCount: corruptedEntries.length + unsafePaths.length,
      });

      return {
        project: this.getProjectRecord(record.projectId, state.ownerUid) || record,
        report,
      };
    } catch (err) {
      // Recovery: clean up partial staging directory & journal so no corrupt half-project stays behind
      try {
        if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      try {
        if (fs.existsSync(journalPath)) fs.unlinkSync(journalPath);
      } catch {
        // ignore cleanup error
      }
      emitProgress({
        phase: signal?.aborted ? 'cancelled' : 'failed',
        processed: extractedFiles,
        total: normalizedEntries.length,
        extractedFiles,
        extractedBytes: totalExtractedBytes,
        batchIndex: 0,
        totalBatches,
        warningsCount: warnings.length,
        errorsCount: corruptedEntries.length + 1,
      });
      throw err;
    }
  }

  async importProjectZip(
    buffer: Buffer,
    projectName?: string,
    options?: ZipImportOptions,
    ownerUid = 'local'
  ): Promise<ProjectRecord> {
    const { project } = await this.importProjectZipDetailed(buffer, projectName, options, ownerUid);
    return project;
  }

  private getProjectVersionsDir(ownerUid: string, projectId: string): string {
    return path.join(VERSIONS_ROOT, safeOwnerSlug(ownerUid), projectId);
  }

  private recordRemoteVersionHighWater(
    ownerUid: string,
    projectId: string,
    versionNumber: number
  ): void {
    if (!Number.isFinite(versionNumber) || versionNumber <= 0) return;
    const key = `${ownerUid}::${projectId}`;
    const prev = this.remoteHighWaterVersionNumbers.get(key) || 0;
    if (versionNumber > prev) {
      this.remoteHighWaterVersionNumbers.set(key, versionNumber);
    }
  }

  private allocateNextVersionIdentity(
    ownerUid: string,
    projectId: string,
    rec: ProjectRecord | undefined,
    versionsDir: string,
    existing: ProjectVersionSnapshot[]
  ): { versionNumber: number; versionId: string } {
    const key = `${ownerUid}::${projectId}`;
    let maxKnown = 0;

    for (const v of existing) {
      maxKnown = Math.max(maxKnown, v.versionNumber || 0, parseVersionNumberFromId(v.versionId));
    }
    if (fs.existsSync(versionsDir)) {
      for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          maxKnown = Math.max(maxKnown, parseVersionNumberFromId(entry.name));
        }
      }
    }
    maxKnown = Math.max(
      maxKnown,
      this.artifactOutbox.getHighestKnownVersionNumber(ownerUid, projectId),
      this.remoteHighWaterVersionNumbers.get(key) || 0,
      this.lastAllocatedVersionNumbers.get(key) || 0,
      parseVersionNumberFromId(rec?.lastRemoteVersionId),
      parseVersionNumberFromId(rec?.recoveryReport?.selectedVersionId)
    );

    const versionNumber = maxKnown + 1;
    const baseStamp = formatTimestamp();
    let candidate = `v${versionNumber}-${baseStamp}`;
    while (
      this.artifactStore.getVersionManifestSync(ownerUid, projectId, candidate) !== null ||
      fs.existsSync(path.join(versionsDir, candidate)) ||
      this.artifactOutbox.hasVersionEntry(ownerUid, projectId, candidate)
    ) {
      this.snapshotSeqCounter = (this.snapshotSeqCounter + 1) % 10_000;
      candidate = `v${versionNumber}-${baseStamp}_${String(this.snapshotSeqCounter).padStart(4, '0')}`;
    }

    this.lastAllocatedVersionNumbers.set(key, versionNumber);
    return { versionNumber, versionId: candidate };
  }

  createProjectVersionSnapshot(
    projectIdOrPath: string,
    meta?: {
      label?: string;
      summary?: string;
      actorName?: string;
      trigger?: ProjectVersionSnapshot['trigger'];
      enqueueRemote?: boolean;
    },
    ownerUid = 'local'
  ): ProjectVersionSnapshot {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec =
      this.getProjectRecord(projectIdOrPath, state.ownerUid) ||
      this.toProjectRecord(state, { path: this.activeRoot(projectIdOrPath, state.ownerUid) });
    const root = this.assertPathAllowedForOwner(state, rec.path);
    const versionsDir = this.getProjectVersionsDir(state.ownerUid, rec.projectId);
    fs.mkdirSync(versionsDir, { recursive: true });

    const existing = this.listProjectVersions(rec.projectId, state.ownerUid);
    const prevLatestCas = this.artifactStore.listProjectVersionsSync(state.ownerUid, rec.projectId)[0];
    const key = `${state.ownerUid}::${rec.projectId}`;
    const pendingSnapTimer = this.autoSnapshotTimers.get(key);
    if (pendingSnapTimer) {
      clearTimeout(pendingSnapTimer);
      this.autoSnapshotTimers.delete(key);
    }

    const { versionNumber, versionId } = this.allocateNextVersionIdentity(
      state.ownerUid,
      rec.projectId,
      rec,
      versionsDir,
      existing
    );
    const createdAt = new Date().toISOString();

    // 1. Build complete SHA-256 manifest with NO artificial 1.5 MB cap and explicit exclusions
    const manifest = buildProjectManifestSync(root, {
      projectId: rec.projectId,
      ownerUid: state.ownerUid,
      versionId,
      versionNumber,
      label: meta?.label?.trim() || `Versión ${versionNumber}`,
      summary: meta?.summary?.trim() || '',
      actorName: meta?.actorName || 'Usuario',
      trigger: meta?.trigger || 'manual',
      createdAt,
      ignoredDirs: IGNORED_DIRS,
    });
    if (!manifest.summary) {
      manifest.summary = `${manifest.fileCount} archivo(s) verificados por SHA-256 (${manifest.excludedFiles.filter((e) => e.reason === 'sensitive_secret').length} secreto(s) excluido(s))`;
    }

    // 2. Store & verify ALL blobs in LocalCasArtifactStore (atomic write + read-after-write SHA-256)
    const casRes = this.artifactStore.putManifestAndFilesSync(
      state.ownerUid,
      manifest,
      root
    );
    if (!casRes.ok || !casRes.verified) {
      const errMsg = casRes.error || 'No se pudo verificar la escritura del snapshot en el almacén CAS.';
      this.artifactOutbox.markProjectStatus(state.ownerUid, rec.projectId, 'SYNC_FAILED', {
        error: errMsg,
      });
      throw new Error(errMsg);
    }

    // 3. Mirror manifest & files into legacy VERSIONS_ROOT for backwards compatibility (no silent 1.5 MB drop)
    const snapDir = path.join(versionsDir, versionId);
    const filesDir = path.join(snapDir, 'files');
    fs.mkdirSync(filesDir, { recursive: true });
    for (const f of manifest.files) {
      const src = this.safePath(f.path, root, false, state.ownerUid);
      const dest = path.join(filesDir, ...f.path.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }

    const dirsChanged =
      JSON.stringify(manifest.directories || []) !==
      JSON.stringify(prevLatestCas?.directories || []);

    // 4. Register in outbox (auto-enqueues remote upload when a remote adapter is configured)
    const outboxRec = this.artifactOutbox.recordLocalSnapshotVerified({
      ownerUid: state.ownerUid,
      projectId: rec.projectId,
      versionId,
      versionNumber,
      treeHash: manifest.treeHash,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      excludedFileCount: manifest.excludedFiles.length,
      sourceDir: root,
      enqueueRemote: meta?.enqueueRemote,
      forceEnqueue: dirsChanged,
    });

    const snapshot: ProjectVersionSnapshot = {
      versionId,
      projectId: rec.projectId,
      versionNumber,
      label: manifest.label,
      summary: manifest.summary,
      actorName: manifest.actorName,
      trigger: manifest.trigger,
      createdAt,
      fileCount: manifest.fileCount,
      files: manifest.files.map((f) => ({
        path: f.path,
        size: f.size,
        sha256: f.sha256,
      })),
      treeHash: manifest.treeHash,
      totalBytes: manifest.totalBytes,
      complete: manifest.complete,
      ...(manifest.directories && manifest.directories.length > 0
        ? { directories: manifest.directories }
        : {}),
      excludedFiles: manifest.excludedFiles,
      artifactStatus: outboxRec.persistenceStatus,
      integrityVerified: true,
      remoteBackedUp: outboxRec.persistenceStatus === 'BACKED_UP_VERIFIED',
    };
    writeFileAtomicSync(
      path.join(snapDir, 'manifest.json'),
      JSON.stringify(snapshot, null, 2)
    );

    const idx = state.projects.findIndex((p) => p.projectId === rec.projectId);
    if (idx >= 0) {
      state.projects[idx] = {
        ...state.projects[idx],
        versionCount: Math.max(0, existing.length + 1),
        persistenceStatus: outboxRec.persistenceStatus,
        treeHash: manifest.treeHash,
        totalBytes: manifest.totalBytes,
        excludedFileCount: manifest.excludedFiles.length,
        lastLocalSnapshotAt: createdAt,
        lastRemoteBackupAt: outboxRec.lastRemoteBackupAt || state.projects[idx].lastRemoteBackupAt,
        lastRemoteVersionId: outboxRec.lastRemoteVersionId || state.projects[idx].lastRemoteVersionId,
        lastVerifiedAt: createdAt,
        lastBackupError: undefined,
        lastSavedAt: snapshot.createdAt,
        updatedAt: snapshot.createdAt,
      };
      this.saveWorkspaceState(state);
    }

    if (meta?.enqueueRemote !== false) {
      this.scheduleAutoBackup(state.ownerUid, rec.projectId);
    }
    return snapshot;
  }

  listProjectVersions(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): ProjectVersionSnapshot[] {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!rec) return [];

    const outboxRec = this.artifactOutbox.getProjectStatus(state.ownerUid, rec.projectId);
    const byId = new Map<string, ProjectVersionSnapshot>();

    // 1. Load verified manifests from CAS
    const casManifests = this.artifactStore.listProjectVersionsSync(state.ownerUid, rec.projectId);
    for (const m of casManifests) {
      const remoteBackedUp =
        (outboxRec?.persistenceStatus === 'BACKED_UP_VERIFIED' &&
          outboxRec.treeHash === m.treeHash) ||
        outboxRec?.lastRemoteVersionId === m.versionId;
      byId.set(m.versionId, this.manifestToVersionSnapshot(m, remoteBackedUp));
    }

    // 2. Merge legacy VERSIONS_ROOT snapshots
    const versionsDir = this.getProjectVersionsDir(state.ownerUid, rec.projectId);
    if (fs.existsSync(versionsDir)) {
      for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (byId.has(entry.name)) continue;
        const manifestPath = path.join(versionsDir, entry.name, 'manifest.json');
        if (!fs.existsSync(manifestPath)) continue;
        try {
          const legacy = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as ProjectVersionSnapshot;
          byId.set(legacy.versionId || entry.name, legacy);
        } catch {
          continue;
        }
      }
    }

    return Array.from(byId.values()).sort((a, b) => {
      if (b.versionNumber !== a.versionNumber) return b.versionNumber - a.versionNumber;
      return b.createdAt.localeCompare(a.createdAt);
    });
  }

  async listProjectVersionsWithRemote(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): Promise<ProjectVersionSnapshot[]> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!rec) return [];

    const localVersions = this.listProjectVersions(rec.projectId, state.ownerUid);
    const byId = new Map<string, ProjectVersionSnapshot>(
      localVersions.map((v) => [v.versionId, v])
    );

    if (this.remoteArtifactStore.getStatus().configured) {
      try {
        const remoteManifests = await this.remoteArtifactStore.listProjectVersions(
          state.ownerUid,
          rec.projectId
        );
        for (const rm of remoteManifests) {
          this.recordRemoteVersionHighWater(
            state.ownerUid,
            rec.projectId,
            Math.max(rm.versionNumber || 0, parseVersionNumberFromId(rm.versionId))
          );
          const existing = byId.get(rm.versionId);
          if (existing) {
            byId.set(rm.versionId, {
              ...existing,
              remoteBackedUp: true,
              artifactStatus: 'BACKED_UP_VERIFIED',
            });
          } else {
            byId.set(rm.versionId, this.manifestToVersionSnapshot(rm, true));
          }
        }
      } catch {
        // Offline or unauthenticated remote check must still return local CAS versions
      }
    }

    return Array.from(byId.values()).sort((a, b) => {
      if (b.versionNumber !== a.versionNumber) return b.versionNumber - a.versionNumber;
      return b.createdAt.localeCompare(a.createdAt);
    });
  }

  diffProjectVersions(
    projectIdOrPath: string,
    fromVersionId: string,
    toVersionId: string,
    ownerUid = 'local'
  ): Array<{
    path: string;
    status: 'added' | 'removed' | 'modified' | 'unchanged';
    patch: string;
  }> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!rec) throw new Error('Proyecto no encontrado.');
    const versionsDir = this.getProjectVersionsDir(state.ownerUid, rec.projectId);
    const fromDir = path.join(versionsDir, path.basename(fromVersionId), 'files');
    const toDir = path.join(versionsDir, path.basename(toVersionId), 'files');
    if (!fs.existsSync(fromDir) || !fs.existsSync(toDir)) {
      throw new Error('Una o ambas versiones solicitadas no existen.');
    }

    const collect = (dir: string): Map<string, string> => {
      const map = new Map<string, string>();
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, e.name);
          if (e.isDirectory()) walk(full);
          else if (e.isFile()) {
            const rel = path.relative(dir, full).split(path.sep).join('/');
            const buf = fs.readFileSync(full);
            map.set(rel, buf.includes(0) ? '[archivo binario]' : buf.toString('utf-8'));
          }
        }
      };
      walk(dir);
      return map;
    };

    const aMap = collect(fromDir);
    const bMap = collect(toDir);
    const allPaths = Array.from(new Set([...aMap.keys(), ...bMap.keys()])).sort();
    const diffs: Array<{
      path: string;
      status: 'added' | 'removed' | 'modified' | 'unchanged';
      patch: string;
    }> = [];

    for (const rel of allPaths) {
      const before = aMap.get(rel);
      const after = bMap.get(rel);
      if (before === undefined && after !== undefined) {
        diffs.push({
          path: rel,
          status: 'added',
          patch: createTwoFilesPatch(rel, rel, '', after, fromVersionId, toVersionId),
        });
      } else if (before !== undefined && after === undefined) {
        diffs.push({
          path: rel,
          status: 'removed',
          patch: createTwoFilesPatch(rel, rel, before, '', fromVersionId, toVersionId),
        });
      } else if (before !== undefined && after !== undefined && before !== after) {
        diffs.push({
          path: rel,
          status: 'modified',
          patch: createTwoFilesPatch(rel, rel, before, after, fromVersionId, toVersionId),
        });
      }
    }
    return diffs;
  }

  rollbackToVersion(
    projectIdOrPath: string,
    versionId: string,
    ownerUid = 'local'
  ): {
    restoredVersion: ProjectVersionSnapshot;
    safetySnapshot: ProjectVersionSnapshot;
    restoredFiles: number;
  } {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!rec) throw new Error('Proyecto no encontrado.');
    const root = this.assertPathAllowedForOwner(state, rec.path);
    this.assertProjectWritable(state, root);
    const safeVid = path.basename(versionId);
    const versionsDir = this.getProjectVersionsDir(state.ownerUid, rec.projectId);
    const manifestPath = path.join(versionsDir, safeVid, 'manifest.json');
    const filesDir = path.join(versionsDir, safeVid, 'files');

    const casManifest = this.artifactStore.getVersionManifestSync(
      state.ownerUid,
      rec.projectId,
      safeVid
    );

    let restoredVersion: ProjectVersionSnapshot;
    if (casManifest) {
      // Strictly verify EVERY blob in CAS BEFORE creating safety snapshot or touching workspace
      const casVerify = this.artifactStore.verifyVersionSync(
        state.ownerUid,
        rec.projectId,
        safeVid
      );
      if (!casVerify.ok) {
        throw new Error(
          `Rollback abortado sin modificar archivos: ${casVerify.detail}`
        );
      }
      // Also verify legacy VERSIONS_ROOT mirror integrity if present on disk
      if (fs.existsSync(filesDir)) {
        for (const fm of casManifest.files) {
          const mirrorPath = path.join(filesDir, ...fm.path.split('/'));
          if (fs.existsSync(mirrorPath) && fs.statSync(mirrorPath).isFile()) {
            const mirrorSha = computeFileSha256ChunkedSync(mirrorPath);
            if (mirrorSha !== fm.sha256) {
              throw new Error(
                `Rollback abortado: integridad de instantánea comprometida para ${fm.path} (SHA-256 no coincide).`
              );
            }
          }
        }
      }
      restoredVersion = this.manifestToVersionSnapshot(casManifest);
    } else {
      if (!fs.existsSync(manifestPath) || !fs.existsSync(filesDir)) {
        throw new Error(`La versión "${versionId}" no existe.`);
      }
      restoredVersion = JSON.parse(
        fs.readFileSync(manifestPath, 'utf-8')
      ) as ProjectVersionSnapshot;

      // STRICT verification: ANY missing or corrupted file aborts rollback before touching workspace!
      const missing: string[] = [];
      for (const fileMeta of restoredVersion.files) {
        const src = path.join(filesDir, ...fileMeta.path.split('/'));
        if (!fs.existsSync(src)) {
          missing.push(fileMeta.path);
          continue;
        }
        if (fileMeta.sha256) {
          const srcHash = computeFileSha256ChunkedSync(src);
          if (srcHash !== fileMeta.sha256) {
            throw new Error(
              `Rollback abortado: integridad de instantánea comprometida para ${fileMeta.path} (SHA-256 no coincide).`
            );
          }
        }
      }
      if (missing.length > 0) {
        throw new Error(
          `Rollback abortado sin modificar archivos: faltan ${missing.length} archivo(s) en la instantánea (${missing.slice(0, 5).join(', ')}).`
        );
      }
    }

    // Automatic pre-rollback safety restore point
    const safetySnapshot = this.createProjectVersionSnapshot(
      rec.projectId,
      {
        label: `Punto de restauración antes de ${restoredVersion.label}`,
        summary: `Respaldo automático antes de revertir a ${safeVid}`,
        actorName: 'Sistema',
        trigger: 'pre_rollback',
      },
      state.ownerUid
    );

    // Back up any file removed by rollback BEFORE unlinking so nothing can ever vanish silently
    const currentFiles = this.listFiles('', root, getProjectListMaxFiles(), state.ownerUid);
    const targetPaths = new Set(restoredVersion.files.map((f) => f.path));
    for (const f of currentFiles) {
      if (!targetPaths.has(f.path) && !isSecretExcludedFilename(path.posix.basename(f.path))) {
        try {
          const abs = this.safePath(f.path, root, false, state.ownerUid);
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            this.createBackupRecord(f.path, abs, root, 'before-delete-', state.ownerUid);
            fs.unlinkSync(abs);
          }
        } catch {
          // preserve file on any backup/unlink error
        }
      }
    }

    let restoredFiles = 0;
    if (casManifest) {
      const res = this.artifactStore.restoreVersionToDirSync(
        state.ownerUid,
        rec.projectId,
        safeVid,
        root,
        { allowOverwriteNewer: true, replaceAll: true }
      );
      if (!res.ok) {
        throw new Error(`Rollback falló durante la restauración verificada: ${res.detail}`);
      }
      restoredFiles = res.restoredFiles + res.skippedIdentical;
      const postCheck = verifyDirectoryAgainstManifest(root, casManifest, { ignoreExtra: true });
      if (!postCheck.ok) {
        throw new Error(`Verificación post-rollback falló: ${postCheck.detail}`);
      }
    } else {
      for (const fileMeta of restoredVersion.files) {
        const src = path.join(filesDir, ...fileMeta.path.split('/'));
        const dst = this.safePath(fileMeta.path, root, false, state.ownerUid);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        if (fileMeta.sha256) {
          const dstHash = computeFileSha256ChunkedSync(dst);
          if (dstHash !== fileMeta.sha256) {
            throw new Error(`Verificación post-rollback falló para ${fileMeta.path}.`);
          }
        }
        restoredFiles += 1;
      }
    }

    // Automatic post-rollback snapshot so the restored state becomes the active verified version (and auto-backs up)
    this.createProjectVersionSnapshot(
      rec.projectId,
      {
        label: `Restaurado desde ${restoredVersion.label}`,
        summary: `Estado verificado tras revertir a ${safeVid} (${restoredFiles} archivo(s))`,
        actorName: 'Sistema',
        trigger: 'recovery',
      },
      state.ownerUid
    );

    this.recordOperation(
      'project_rollback',
      rec.path,
      `Revertido y verificado a ${restoredVersion.label} (${restoredFiles} archivos)`,
      'ok',
      rec.path,
      state.ownerUid
    );
    invalidateProjectTechInventory(root);
    this.emitActivity(
      {
        type: 'backup_restored',
        agentName: 'Usuario',
        path: rec.path,
        status: 'ok',
        message: `Proyecto revertido a ${restoredVersion.label}`,
      },
      state.ownerUid
    );
    return { restoredVersion, safetySnapshot, restoredFiles };
  }

  async rollbackToVersionAsync(
    projectIdOrPath: string,
    versionId: string,
    ownerUid = 'local'
  ): Promise<{
    restoredVersion: ProjectVersionSnapshot;
    safetySnapshot: ProjectVersionSnapshot;
    restoredFiles: number;
  }> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.resolveProjectOrThrow(state, projectIdOrPath);
    const safeVid = path.basename(versionId);
    const versionsDir = this.getProjectVersionsDir(state.ownerUid, rec.projectId);
    const hasLocalCas = Boolean(
      this.artifactStore.getVersionManifestSync(state.ownerUid, rec.projectId, safeVid)
    );
    const hasLegacy = fs.existsSync(path.join(versionsDir, safeVid, 'files'));

    if (hasLocalCas || hasLegacy) {
      return this.rollbackToVersion(rec.projectId, safeVid, state.ownerUid);
    }

    if (!this.remoteArtifactStore.getStatus().configured) {
      throw new Error(`La versión "${versionId}" no existe.`);
    }

    const remoteManifest = await this.remoteArtifactStore.getVersionManifest(
      state.ownerUid,
      rec.projectId,
      safeVid
    );
    if (!remoteManifest) {
      throw new Error(`La versión "${versionId}" no existe ni local ni remotamente.`);
    }

    const root = this.assertPathAllowedForOwner(state, rec.path);
    this.assertProjectWritable(state, root);

    const safetySnapshot = this.createProjectVersionSnapshot(
      rec.projectId,
      {
        label: `Punto de restauración antes de ${remoteManifest.label}`,
        summary: `Respaldo automático antes de revertir a ${safeVid}`,
        actorName: 'Sistema',
        trigger: 'pre_rollback',
      },
      state.ownerUid
    );

    const currentFiles = this.listFiles('', root, getProjectListMaxFiles(), state.ownerUid);
    const targetPaths = new Set(remoteManifest.files.map((f) => f.path));
    for (const f of currentFiles) {
      if (!targetPaths.has(f.path) && !isSecretExcludedFilename(path.posix.basename(f.path))) {
        try {
          const abs = this.safePath(f.path, root, false, state.ownerUid);
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            this.createBackupRecord(f.path, abs, root, 'before-delete-', state.ownerUid);
            fs.unlinkSync(abs);
          }
        } catch {
          // preserve file on any backup/unlink error
        }
      }
    }

    const remoteRestore = await this.remoteArtifactStore.restoreVersionToDir(
      state.ownerUid,
      rec.projectId,
      safeVid,
      root,
      { allowOverwriteNewer: true, replaceAll: true }
    );
    if (!remoteRestore.ok) {
      throw new Error(`Rollback remoto falló: ${remoteRestore.detail}`);
    }

    this.createProjectVersionSnapshot(
      rec.projectId,
      {
        label: `Restaurado desde ${remoteManifest.label}`,
        summary: `Versión remota ${safeVid} restaurada desde GitHub (${remoteRestore.restoredFiles + remoteRestore.skippedIdentical} archivos)`,
        actorName: 'Sistema',
        trigger: 'recovery',
      },
      state.ownerUid
    );

    return {
      restoredVersion: this.manifestToVersionSnapshot(remoteManifest, true),
      safetySnapshot,
      restoredFiles: remoteRestore.restoredFiles + remoteRestore.skippedIdentical,
    };
  }

  getProjectActivitySummary(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): ProjectActivitySummary {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec =
      this.getProjectRecord(projectIdOrPath, state.ownerUid) ||
      this.toProjectRecord(state, { path: this.activeRoot(projectIdOrPath, state.ownerUid) });
    const files = fs.existsSync(rec.path)
      ? this.listFiles('', rec.path, getProjectListMaxFiles(), state.ownerUid)
      : [];
    const versions = this.listProjectVersions(rec.projectId, state.ownerUid);
    const recentOps = state.operations.filter((o) => o.project === rec.path).slice(0, 15);
    return {
      projectId: rec.projectId,
      name: rec.name,
      path: rec.path,
      status: rec.status,
      fileCount: files.length,
      versionCount: versions.length,
      errorCount:
        rec.errorCount +
        recentOps.filter((o) => o.status === 'error').length,
      lastSavedAt: rec.lastSavedAt,
      lastActivityAt: rec.lastActivityAt,
      lastAgentAction: rec.lastAgentAction,
      lastError: rec.lastError,
      recentOperations: recentOps,
    };
  }

  /**
   * Verifies that a projectId (and optional projectPath) belongs strictly to the owner,
   * matches the canonical workspace record and on-disk project.json, and is writable if required.
   */
  verifyProjectIdentity(
    projectIdOrPath: string,
    expectedProjectPath?: string,
    ownerUid = 'local',
    options?: { requireWritable?: boolean }
  ): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const key = String(projectIdOrPath || '').trim();
    if (!key) {
      throw new WorkspaceProjectError(
        'PROJECT_NOT_FOUND',
        'Se requiere un projectId válido para verificar la identidad del proyecto.',
        400
      );
    }
    const rec = this.resolveProjectOrThrow(
      state,
      key,
      `No existe ningún proyecto registrado para el identificador "${key}".`
    );
    const canonicalRecPath = path.resolve(rec.path);
    if (expectedProjectPath && expectedProjectPath.trim()) {
      const canonicalExpected = path.resolve(expectedProjectPath.trim());
      if (canonicalRecPath !== canonicalExpected) {
        throw new WorkspaceProjectError(
          'PROJECT_INVALID',
          `Conflicto de aislamiento: el projectId "${rec.projectId}" apunta a "${rec.name}" y no coincide con la ruta solicitada.`,
          409
        );
      }
    }
    if (!fs.existsSync(canonicalRecPath) || !fs.statSync(canonicalRecPath).isDirectory()) {
      throw new WorkspaceProjectError(
        'LOCAL_FILES_MISSING',
        `El workspace del proyecto "${rec.name}" (${rec.projectId}) no existe en disco.`,
        404
      );
    }
    this.assertPathAllowedForOwner(state, canonicalRecPath);
    if (options?.requireWritable) {
      this.assertProjectWritable(state, canonicalRecPath);
    }
    const metaPath = path.join(canonicalRecPath, 'project.json');
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as { id?: string };
        if (
          typeof meta.id === 'string' &&
          meta.id.startsWith('proj-') &&
          rec.projectId.startsWith('proj-') &&
          meta.id !== rec.projectId
        ) {
          throw new WorkspaceProjectError(
            'PROJECT_INVALID',
            `Conflicto de integridad en project.json: esperado "${rec.projectId}", encontrado "${meta.id}".`,
            409
          );
        }
      } catch (err) {
        if (err instanceof WorkspaceProjectError) throw err;
      }
    }
    return { ...rec };
  }

  getProjectStructureSummary(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): {
    project: ProjectRecord;
    files: Array<{ path: string; size: number }>;
    versions: ProjectVersionSnapshot[];
    activity: ProjectActivitySummary;
  } {
    const rec = this.verifyProjectIdentity(projectIdOrPath, undefined, ownerUid);
    const rawFiles = this.listFiles('', rec.path, getProjectListMaxFiles(), ownerUid);
    const files = rawFiles.map((f) => ({ path: f.path, size: f.size ?? 0 }));
    const versions = this.listProjectVersions(rec.projectId, ownerUid);
    const activity = this.getProjectActivitySummary(rec.projectId, ownerUid);
    return {
      project: rec,
      files,
      versions,
      activity,
    };
  }

  getProjectTechInventory(
    projectIdOrPath: string,
    ownerUid = 'local',
    options?: { forceRefresh?: boolean }
  ): ProjectTechInventory {
    const state = this.getOrCreateOwnerState(ownerUid);
    let rec = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!rec) {
      const trimmed = String(projectIdOrPath || '').trim();
      if (!trimmed || trimmed.startsWith('proj-')) {
        throw new WorkspaceProjectError(
          'LOCAL_FILES_MISSING',
          'Este proyecto no tiene archivos locales disponibles para analizar en este backend.',
          404
        );
      }
      const resolved = this.activeRoot(trimmed, state.ownerUid);
      rec = this.toProjectRecord(state, { path: resolved });
    }
    if (!rec.path || !fs.existsSync(rec.path) || !fs.statSync(rec.path).isDirectory()) {
      throw new WorkspaceProjectError(
        'LOCAL_FILES_MISSING',
        'Este proyecto no tiene archivos locales disponibles para analizar en este backend.',
        404
      );
    }
    return analyzeProjectTechInventory(rec.projectId, rec.path, options);
  }

  switchProject(folderPath: string, ownerUid = 'local'): string {
    return this.authorizeProject(folderPath, ownerUid);
  }

  removeProject(projectIdOrPath: string, ownerUid = 'local'): string {
    const state = this.getOrCreateOwnerState(ownerUid);
    const key = String(projectIdOrPath || '').trim();
    const record = key ? this.getProjectRecord(key, state.ownerUid) : undefined;
    const targetPath = record?.path || (key && !key.startsWith('proj-') ? path.resolve(key) : '');
    const targetId = record?.projectId || (key.startsWith('proj-') ? key : '');
    state.projects = state.projects.filter(
      (p) =>
        !(
          (targetId && p.projectId === targetId) ||
          (targetPath && p.path === targetPath)
        )
    );
    if (targetPath && state.activePath === targetPath) {
      state.activePath =
        state.projects.find((p) => !p.deletedAt && !p.archived)?.path || '';
    }
    this.saveWorkspaceState(state);
    this.recordOperation(
      'remove_project',
      targetPath || key,
      'Proyecto quitado de la lista',
      'ok',
      targetPath || key,
      state.ownerUid
    );
    return state.activePath;
  }

  activeRoot(workspacePath?: string, ownerUid = 'local'): string {
    const state = this.getOrCreateOwnerState(ownerUid);
    const base = workspacePath || state.activePath;
    if (!base) {
      throw new Error('No hay ningún proyecto autorizado.');
    }
    return this.assertPathAllowedForOwner(state, base);
  }

  safePath(
    relativePath: string,
    workspacePath?: string,
    allowSensitive = false,
    ownerUid = 'local'
  ): string {
    const root = this.activeRoot(workspacePath, ownerUid);
    const rawRel = String(relativePath || '').trim();
    if (!rawRel) {
      throw new Error('Ruta vacía.');
    }
    if (path.isAbsolute(rawRel)) {
      throw new Error('No se permiten rutas absolutas.');
    }

    const parts = rawRel.split(/[\\/]+/).filter(Boolean);
    if (parts.length === 0) {
      throw new Error('Ruta vacía.');
    }

    let current = root;
    for (const part of parts) {
      if (part === '.') continue;
      if (part === '..') {
        throw new Error('No se permiten rutas ascendentes.');
      }
      if (part === '.git') {
        throw new Error('Acceso restringido al directorio .git.');
      }
      current = path.join(current, part);
      if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
        throw new Error('No se permiten enlaces simbólicos.');
      }
    }

    const target = path.resolve(root, ...parts);
    const relCheck = path.relative(root, target);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error('Ruta fuera del proyecto autorizado.');
    }

    if (fs.existsSync(target)) {
      const canonicalTarget = fs.realpathSync(target);
      const relReal = path.relative(root, canonicalTarget);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
        throw new Error('La ruta real escapa del proyecto autorizado.');
      }
    }

    const baseName = path.basename(target);
    if (!allowSensitive && isSensitiveFilename(baseName)) {
      throw new Error(`Archivo sensible protegido: ${baseName}`);
    }

    return target;
  }

  listFiles(
    query = '',
    workspacePath?: string,
    maxFiles = getProjectListMaxFiles(),
    ownerUid = 'local'
  ): WorkspaceFileEntry[] {
    const root = this.activeRoot(workspacePath, ownerUid);
    const needle = query.trim().toLowerCase();
    const items: WorkspaceFileEntry[] = [];

    const walk = (dir: string) => {
      if (items.length >= maxFiles) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      for (const entry of entries) {
        if (items.length >= maxFiles) return;
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;

        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          const rel = path.relative(root, full).split(path.sep).join('/');
          if (needle && !rel.toLowerCase().includes(needle)) continue;
          try {
            const stat = fs.statSync(full);
            items.push({ path: rel, size: stat.size });
          } catch {
            continue;
          }
        }
      }
    };

    walk(root);
    return items;
  }

  readFile(
    relativePath: string,
    workspacePath?: string,
    ownerUid = 'local'
  ): string {
    const target = this.safePath(relativePath, workspacePath, false, ownerUid);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error('El archivo no existe.');
    }
    if (fs.statSync(target).size > 2_000_000) {
      throw new Error('Límite de lectura: 2 MB.');
    }
    return fs.readFileSync(target, 'utf-8');
  }

  createFile(
    relativePath: string,
    content = '',
    approved = false,
    workspacePath?: string,
    actor?: WorkspaceActor,
    ownerUid = 'local'
  ): string {
    if (!approved) {
      throw new Error('Creación de archivo requiere aprobación explícita.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    this.assertProjectWritable(state, root);
    const target = this.safePath(relativePath, root, false, state.ownerUid);
    if (fs.existsSync(target)) {
      throw new Error('El archivo ya existe.');
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.minato-tmp`;
    try {
      fs.writeFileSync(tmp, content, 'utf-8');
      fs.renameSync(tmp, target);
    } catch (err) {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      throw err;
    }
    const cleanRel = relativePath.split(/[\\/]+/).join('/');
    this.recordOperation(
      'create_file',
      cleanRel,
      actor?.agentName ? `Creado por ${actor.agentName}` : 'Archivo creado',
      'ok',
      root,
      state.ownerUid,
      { actorType: actor?.agentId ? 'agent' : 'user' }
    );
    this.setFileAttribution(state, root, cleanRel, 'created', actor, 'Archivo creado');
    this.emitActivity(
      {
        type: 'file_created',
        agentId: actor?.agentId,
        agentName: actor?.agentName || 'Usuario',
        path: cleanRel,
        status: 'ok',
        message: actor?.summary || `Archivo creado: ${cleanRel}`,
      },
      state.ownerUid
    );
    this.touchProjectTimestamp(state, root, `Archivo creado: ${cleanRel}`);
    this.scheduleAutoSnapshot(state.ownerUid, root, `Archivo creado: ${cleanRel}`, actor?.agentId ? 'agent' : 'file_edit');
    return target;
  }

  saveBinaryFile(
    relativePath: string,
    buffer: Buffer,
    approved = false,
    workspacePath?: string,
    actor?: WorkspaceActor,
    ownerUid = 'local'
  ): { saved: string; backup: string | null; existed: boolean } {
    if (!approved) {
      throw new Error('Escritura de archivo binario requiere aprobación explícita.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    this.assertProjectWritable(state, root);
    const target = this.safePath(relativePath, root, false, state.ownerUid);
    const cleanRel = relativePath.split(/[\\/]+/).join('/');
    const existed = fs.existsSync(target) && fs.statSync(target).isFile();
    let backup: string | null = null;
    if (existed) {
      backup = this.createBackupRecord(cleanRel, target, root, 'binary-edit-', state.ownerUid);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.minato-tmp`;
    try {
      fs.writeFileSync(tmp, buffer);
      fs.renameSync(tmp, target);
    } catch (err) {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      throw err;
    }
    this.recordOperation(
      existed ? 'save_file' : 'create_file',
      cleanRel,
      actor?.agentName
        ? `Recurso binario por ${actor.agentName}`
        : existed
          ? 'Recurso binario actualizado'
          : 'Recurso binario creado',
      'ok',
      root,
      state.ownerUid,
      { actorType: actor?.agentId ? 'agent' : 'user' }
    );
    this.setFileAttribution(
      state,
      root,
      cleanRel,
      existed ? 'modified' : 'created',
      actor,
      existed ? 'Recurso binario actualizado' : 'Recurso binario creado'
    );
    this.emitActivity(
      {
        type: existed ? 'file_modified' : 'file_created',
        agentId: actor?.agentId,
        agentName: actor?.agentName || 'Usuario',
        path: cleanRel,
        status: 'ok',
        message: actor?.summary || `Recurso binario guardado: ${cleanRel}`,
      },
      state.ownerUid
    );
    this.touchProjectTimestamp(state, root, `Recurso binario: ${cleanRel}`);
    this.scheduleAutoSnapshot(
      state.ownerUid,
      root,
      `Recurso binario: ${cleanRel}`,
      actor?.agentId ? 'agent' : 'file_edit'
    );
    return { saved: target, backup, existed };
  }

  saveFile(
    relativePath: string,
    content: string,
    approved = false,
    workspacePath?: string,
    actor?: WorkspaceActor,
    ownerUid = 'local'
  ): { saved: string; backup: string } {
    if (!approved) {
      throw new Error('Modificación de archivo requiere aprobación explícita.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    this.assertProjectWritable(state, root);
    const target = this.safePath(relativePath, root, false, state.ownerUid);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error('El archivo no existe.');
    }

    const timestamp = formatTimestamp();
    const bucket = this.getBackupBucket(root, state.ownerUid);
    const backupPath = path.join(
      BACKUPS_ROOT,
      bucket,
      timestamp,
      ...relativePath.split(/[\\/]+/)
    );
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.copyFileSync(target, backupPath);

    const cleanRel = relativePath.split(/[\\/]+/).join('/');
    const backupSize = fs.statSync(backupPath).size;
    const backupSha256 = computeFileSha256(backupPath);
    const record: BackupRecord = {
      id: `${timestamp}/${cleanRel}`,
      path: backupPath,
      relative_path: cleanRel,
      timestamp,
      size: backupSize,
      project_path: root,
    };
    writeBackupManifest(backupPath, {
      id: record.id,
      relative_path: cleanRel,
      timestamp,
      size: backupSize,
      sha256: backupSha256,
      project_path: root,
    });
    this.backupIndex.set(`${bucket}:${record.id}`, record);

    const tmp = `${target}.minato-tmp`;
    try {
      fs.writeFileSync(tmp, content, 'utf-8');
      fs.renameSync(tmp, target);
    } catch (err) {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      throw err;
    }

    this.recordOperation(
      'save_file',
      cleanRel,
      actor?.agentName ? `Editado por ${actor.agentName} · Backup: ${timestamp}` : `Backup: ${timestamp}`,
      'ok',
      root,
      state.ownerUid,
      { actorType: actor?.agentId ? 'agent' : 'user' }
    );
    this.setFileAttribution(state, root, cleanRel, 'modified', actor, `Backup: ${timestamp}`);
    this.emitActivity(
      {
        type: 'file_modified',
        agentId: actor?.agentId,
        agentName: actor?.agentName || 'Usuario',
        path: cleanRel,
        status: 'ok',
        message: actor?.summary || `Archivo modificado: ${cleanRel}`,
      },
      state.ownerUid
    );
    this.touchProjectTimestamp(state, root, `Archivo guardado: ${cleanRel}`);
    this.scheduleAutoSnapshot(state.ownerUid, root, `Editado: ${cleanRel}`, actor?.agentId ? 'agent' : 'file_edit');
    return { saved: target, backup: backupPath };
  }

  createFolder(
    relativePath: string,
    approved = false,
    workspacePath?: string,
    actor?: WorkspaceActor,
    ownerUid = 'local'
  ): string {
    if (!approved) {
      throw new Error('Creación de carpeta requiere aprobación explícita.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    this.assertProjectWritable(state, root);
    const target = this.safePath(relativePath, root, false, state.ownerUid);
    if (fs.existsSync(target)) {
      throw new Error('La ruta ya existe.');
    }
    fs.mkdirSync(target, { recursive: true });
    const cleanRel = relativePath.split(/[\\/]+/).join('/');
    this.recordOperation('create_folder', cleanRel, 'Carpeta creada', 'ok', root, state.ownerUid, {
      actorType: actor?.agentId ? 'agent' : 'user',
    });
    this.emitActivity(
      {
        type: 'folder_created',
        agentId: actor?.agentId,
        agentName: actor?.agentName || 'Usuario',
        path: cleanRel,
        status: 'ok',
        message: `Carpeta creada: ${cleanRel}`,
      },
      state.ownerUid
    );
    this.touchProjectTimestamp(state, root, `Carpeta creada: ${cleanRel}`);
    this.scheduleAutoSnapshot(state.ownerUid, root, `Carpeta creada: ${cleanRel}`, actor?.agentId ? 'agent' : 'file_edit');
    return target;
  }

  renameEntry(
    oldRelativePath: string,
    newRelativePath: string,
    approved = false,
    workspacePath?: string,
    actor?: WorkspaceActor,
    ownerUid = 'local'
  ): { from: string; to: string } {
    if (!approved) {
      throw new Error('Renombrar archivo o carpeta requiere aprobación explícita.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    this.assertProjectWritable(state, root);
    const srcTarget = this.safePath(oldRelativePath, root, false, state.ownerUid);
    const dstTarget = this.safePath(newRelativePath, root, false, state.ownerUid);
    if (!fs.existsSync(srcTarget)) {
      throw new Error('El elemento origen no existe.');
    }
    if (fs.existsSync(dstTarget)) {
      throw new Error('Ya existe un archivo o carpeta con el nombre destino.');
    }
    fs.mkdirSync(path.dirname(dstTarget), { recursive: true });
    fs.renameSync(srcTarget, dstTarget);
    const cleanOld = oldRelativePath.split(/[\\/]+/).join('/');
    const cleanNew = newRelativePath.split(/[\\/]+/).join('/');
    this.recordOperation('rename_entry', cleanOld, `-> ${cleanNew}`, 'ok', root, state.ownerUid);
    this.setFileAttribution(state, root, cleanNew, 'modified', actor, `Renombrado desde ${cleanOld}`);
    this.emitActivity(
      {
        type: 'path_renamed',
        agentId: actor?.agentId,
        agentName: actor?.agentName || 'Usuario',
        path: cleanNew,
        status: 'ok',
        message: `Renombrado ${cleanOld} → ${cleanNew}`,
      },
      state.ownerUid
    );
    this.touchProjectTimestamp(state, root, `Renombrado: ${cleanOld} → ${cleanNew}`);
    this.scheduleAutoSnapshot(state.ownerUid, root, `Renombrado: ${cleanOld} → ${cleanNew}`, actor?.agentId ? 'agent' : 'file_edit');
    return { from: cleanOld, to: cleanNew };
  }

  deleteEntry(
    relativePath: string,
    approved = false,
    workspacePath?: string,
    actor?: WorkspaceActor,
    ownerUid = 'local'
  ): { deleted: string; backup: string | null } {
    if (!approved) {
      throw new Error('Eliminar archivo o carpeta requiere aprobación explícita.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    this.assertProjectWritable(state, root);
    const target = this.safePath(relativePath, root, false, state.ownerUid);
    if (!fs.existsSync(target)) {
      throw new Error('El archivo o carpeta no existe.');
    }
    const cleanRel = relativePath.split(/[\\/]+/).join('/');
    let backup: string | null = null;
    if (fs.statSync(target).isFile()) {
      backup = this.createBackupRecord(cleanRel, target, root, 'before-delete-', state.ownerUid);
      fs.unlinkSync(target);
    } else {
      // Back up EVERY non-sensitive file inside the directory before deleting it!
      const backupDirRecursive = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) continue;
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!IGNORED_DIRS.has(entry.name)) backupDirRecursive(abs);
          } else if (entry.isFile() && !isSensitiveFilename(entry.name)) {
            const relFile = path.relative(root, abs).split(path.sep).join('/');
            const b = this.createBackupRecord(relFile, abs, root, 'before-delete-', state.ownerUid);
            if (!backup) backup = b;
          }
        }
      };
      backupDirRecursive(target);
      fs.rmSync(target, { recursive: true, force: false });
    }
    this.recordOperation('delete_entry', cleanRel, 'Eliminado con respaldo previo', 'ok', root, state.ownerUid, {
      actorType: actor?.agentId ? 'agent' : 'user',
    });
    this.setFileAttribution(state, root, cleanRel, 'deleted', actor, 'Eliminado');
    this.emitActivity(
      {
        type: 'path_deleted',
        agentId: actor?.agentId,
        agentName: actor?.agentName || 'Usuario',
        path: cleanRel,
        status: 'warning',
        message: `Eliminado: ${cleanRel}`,
      },
      state.ownerUid
    );
    this.touchProjectTimestamp(state, root, `Eliminado (con respaldo): ${cleanRel}`);
    this.scheduleAutoSnapshot(state.ownerUid, root, `Eliminado: ${cleanRel}`, actor?.agentId ? 'agent' : 'file_edit');
    return { deleted: cleanRel, backup };
  }

  searchInProject(
    query: string,
    workspacePath?: string,
    maxMatches = 120,
    ownerUid = 'local'
  ): WorkspaceSearchMatch[] {
    const clean = String(query || '').trim();
    if (!clean) return [];
    const root = this.activeRoot(workspacePath, ownerUid);
    const files = this.listFiles('', root, getProjectListMaxFiles(), ownerUid);
    const lowerNeedle = clean.toLowerCase();
    const matches: WorkspaceSearchMatch[] = [];

    for (const entry of files) {
      if (matches.length >= maxMatches) break;
      if (entry.size > 400_000) continue;
      const lowerPath = entry.path.toLowerCase();
      if (/\.(png|jpg|jpeg|webp|gif|ico|woff2?|ttf|pdf|zip|lock)$/i.test(lowerPath)) {
        continue;
      }
      try {
        const text = this.readFile(entry.path, root, ownerUid);
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          const lineText = lines[i];
          const col = lineText.toLowerCase().indexOf(lowerNeedle);
          if (col !== -1) {
            matches.push({
              path: entry.path,
              line: i + 1,
              column: col + 1,
              preview: lineText.trim().slice(0, 200),
            });
            if (matches.length >= maxMatches) break;
          }
        }
      } catch {
        continue;
      }
    }
    return matches;
  }

  readBackupContent(
    backupId: string,
    workspacePath?: string,
    ownerUid = 'local'
  ): { relative_path: string; content: string; timestamp: string } {
    const root = this.activeRoot(workspacePath, ownerUid);
    const bucket = this.getBackupBucket(root, ownerUid);
    const bucketDir = path.resolve(BACKUPS_ROOT, bucket);
    const cleanId = String(backupId || '').trim();
    const parts = cleanId.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new Error('Identificador de backup inválido.');
    }
    const backupFile = path.resolve(bucketDir, ...parts);
    const relFromBucket = path.relative(bucketDir, backupFile);
    if (relFromBucket.startsWith('..') || path.isAbsolute(relFromBucket)) {
      throw new Error('Backup fuera del directorio autorizado.');
    }
    if (
      !fs.existsSync(backupFile) ||
      fs.lstatSync(backupFile).isSymbolicLink() ||
      !fs.statSync(backupFile).isFile()
    ) {
      throw new Error('Backup inexistente.');
    }
    return {
      relative_path: parts.slice(1).join('/'),
      timestamp: parts[0],
      content: fs.readFileSync(backupFile, 'utf-8'),
    };
  }

  createBackupRecord(
    relativePath: string,
    sourceFile: string,
    workspacePath?: string,
    prefix = '',
    ownerUid = 'local'
  ): string {
    const root = this.activeRoot(workspacePath, ownerUid);
    const timestamp = `${prefix}${formatTimestamp()}`;
    const bucket = this.getBackupBucket(root, ownerUid);
    const backupPath = path.join(
      BACKUPS_ROOT,
      bucket,
      timestamp,
      ...relativePath.split(/[\\/]+/)
    );
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.copyFileSync(sourceFile, backupPath);

    const cleanRel = relativePath.split(/[\\/]+/).join('/');
    const backupSize = fs.statSync(backupPath).size;
    const backupSha256 = computeFileSha256(backupPath);
    const record: BackupRecord = {
      id: `${timestamp}/${cleanRel}`,
      path: backupPath,
      relative_path: cleanRel,
      timestamp,
      size: backupSize,
      project_path: root,
    };
    writeBackupManifest(backupPath, {
      id: record.id,
      relative_path: cleanRel,
      timestamp,
      size: backupSize,
      sha256: backupSha256,
      project_path: root,
    });
    this.backupIndex.set(`${bucket}:${record.id}`, record);
    return backupPath;
  }

  listBackups(
    workspacePath?: string,
    includeSafety = false,
    ownerUid = 'local',
    kindFilter?: 'all' | 'deleted' | 'edit' | 'safety'
  ): BackupRecord[] {
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = workspacePath
      ? this.assertPathAllowedForOwner(state, workspacePath)
      : state.activePath;
    if (!root) return [];
    const projRec = state.projects.find((p) => p.path === path.resolve(root));
    const bucket = this.getBackupBucket(root, state.ownerUid);
    const bucketDir = path.join(BACKUPS_ROOT, bucket);
    if (!fs.existsSync(bucketDir)) return [];

    const records: BackupRecord[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          if (entry.name.endsWith('.manifest.json')) continue;
          const rel = path.relative(bucketDir, full).split(path.sep);
          if (rel.length < 2) continue;
          const timestamp = rel[0];
          const isSafety =
            timestamp.startsWith('before-restore-') ||
            timestamp.includes('_before_restore');
          if (!includeSafety && isSafety && kindFilter !== 'safety') {
            continue;
          }
          const isDeleted = timestamp.startsWith('before-delete-');
          const kind: 'deleted' | 'edit' | 'safety' = isDeleted
            ? 'deleted'
            : isSafety
              ? 'safety'
              : 'edit';
          if (kindFilter && kindFilter !== 'all' && kind !== kindFilter) {
            continue;
          }
          const relativePath = rel.slice(1).join('/');
          records.push({
            id: `${timestamp}/${relativePath}`,
            path: full,
            relative_path: relativePath,
            timestamp,
            size: fs.statSync(full).size,
            project_path: root,
            projectId: projRec?.projectId,
            projectName: projRec?.name || path.basename(root),
            kind,
            isDeleted,
          });
        }
      }
    };

    walk(bucketDir);
    return records.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  restoreBackup(
    backupId: string,
    approved = false,
    workspacePath?: string,
    ownerUid = 'local'
  ): { restored: string; safety_backup: string } {
    if (!approved) {
      throw new Error('Restauración no autorizada.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    this.assertProjectWritable(state, root);
    const bucket = this.getBackupBucket(root, state.ownerUid);
    const bucketDir = path.resolve(BACKUPS_ROOT, bucket);
    const cleanId = String(backupId || '').trim();
    const parts = cleanId.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new Error('Ruta de backup inválida.');
    }

    const backupFile = path.resolve(bucketDir, ...parts);
    const relFromBucket = path.relative(bucketDir, backupFile);
    if (relFromBucket.startsWith('..') || path.isAbsolute(relFromBucket)) {
      throw new Error('Backup fuera del directorio autorizado.');
    }
    if (
      !fs.existsSync(backupFile) ||
      fs.lstatSync(backupFile).isSymbolicLink() ||
      !fs.statSync(backupFile).isFile()
    ) {
      throw new Error('Backup inexistente.');
    }

    const manifestPath = `${backupFile}.manifest.json`;
    if (fs.existsSync(manifestPath)) {
      let manifest: BackupManifest;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as BackupManifest;
      } catch {
        throw new Error('Integridad de backup comprometida: manifiesto SHA-256 corrupto.');
      }
      const actualSize = fs.statSync(backupFile).size;
      const actualSha256 = computeFileSha256(backupFile);
      if (manifest.sha256 !== actualSha256 || manifest.size !== actualSize) {
        throw new Error(
          'Integridad de backup comprometida: el checksum SHA-256 o tamaño no coincide.'
        );
      }
    }

    const relTarget = parts.slice(1).join('/');
    const target = this.safePath(relTarget, root, false, state.ownerUid);
    const targetExists = fs.existsSync(target);
    if (targetExists && !fs.statSync(target).isFile()) {
      throw new Error('La ruta de destino existe y no es un archivo.');
    }

    // Create safety backup ONLY when overwriting an existing file;
    // deleted files (`before-delete-*`) can now be recovered cleanly.
    const safetyBackup = targetExists
      ? this.createBackupRecord(
          relTarget,
          target,
          root,
          'before-restore-',
          state.ownerUid
        )
      : '';

    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.minato-restore-tmp`;
    try {
      fs.copyFileSync(backupFile, tmp);
      fs.renameSync(tmp, target);
    } catch (err) {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      throw err;
    }

    this.recordOperation('restore_backup', cleanId, target, 'ok', root, state.ownerUid);
    this.setFileAttribution(
      state,
      root,
      relTarget,
      'restored',
      undefined,
      targetExists ? `Restaurado desde ${parts[0]}` : `Archivo eliminado recuperado desde ${parts[0]}`
    );
    this.touchProjectTimestamp(
      state,
      root,
      targetExists ? `Backup restaurado: ${relTarget}` : `Archivo recuperado: ${relTarget}`
    );
    this.emitActivity(
      {
        type: 'backup_restored',
        agentName: 'Usuario',
        path: relTarget,
        status: 'ok',
        message: targetExists
          ? `Versión restaurada: ${relTarget} (${parts[0]})`
          : `Archivo eliminado recuperado: ${relTarget} (${parts[0]})`,
      },
      state.ownerUid
    );
    return { restored: target, safety_backup: safetyBackup };
  }

  restoreBackupsBulk(
    backupIds: string[],
    approved = false,
    workspacePath?: string,
    ownerUid = 'local'
  ): {
    restored: Array<{ backupId: string; restored: string; safety_backup: string }>;
    failed: Array<{ backupId: string; error: string }>;
  } {
    if (!approved) {
      throw new Error('Restauración masiva no autorizada.');
    }
    const restored: Array<{ backupId: string; restored: string; safety_backup: string }> = [];
    const failed: Array<{ backupId: string; error: string }> = [];
    const seen = new Set<string>();
    for (const rawId of backupIds) {
      const backupId = String(rawId || '').trim();
      if (!backupId || seen.has(backupId)) continue;
      seen.add(backupId);
      try {
        const res = this.restoreBackup(backupId, true, workspacePath, ownerUid);
        restored.push({ backupId, ...res });
      } catch (err: unknown) {
        failed.push({
          backupId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { restored, failed };
  }
}
