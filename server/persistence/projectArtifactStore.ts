import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

export type ArtifactPersistenceStatus =
  | 'LOCAL_ONLY'
  | 'BACKUP_PENDING'
  | 'UPLOADING'
  | 'BACKED_UP_VERIFIED'
  | 'SYNC_FAILED'
  | 'METADATA_ONLY'
  | 'SOURCE_MISSING'
  | 'INTEGRITY_FAILED'
  | 'RECOVERING'
  | 'RECOVERED_VERIFIED';

export interface ArtifactFileEntry {
  path: string;
  size: number;
  sha256: string;
  mimeType: string;
  modifiedAt: string;
}

export interface ArtifactExcludedFile {
  path: string;
  reason: 'sensitive_secret' | 'ignored_dir' | 'symlink' | 'unsafe_path' | 'read_error';
  detail?: string;
}

export interface ProjectArtifactManifest {
  version: 1;
  projectId: string;
  ownerUid: string;
  versionId: string;
  versionNumber: number;
  label: string;
  summary: string;
  actorName: string;
  trigger: 'initial' | 'manual' | 'file_edit' | 'pre_rollback' | 'agent' | 'recovery' | 'import_zip';
  createdAt: string;
  fileCount: number;
  totalBytes: number;
  treeHash: string;
  complete: boolean;
  directories?: string[];
  files: ArtifactFileEntry[];
  excludedFiles: ArtifactExcludedFile[];
}

export interface ArtifactAdapterStatus {
  id: 'local_cas' | 'github_private';
  name: string;
  kind: 'local_cas' | 'github_private';
  configured: boolean;
  available: boolean;
  verified: boolean;
  requiresBilling: false;
  ephemeralWarning?: boolean;
  lastVerifiedAt?: string;
  detail: string;
}

export interface ArtifactStoreWriteResult {
  ok: boolean;
  adapterId: 'local_cas' | 'github_private';
  verified: boolean;
  versionId: string;
  treeHash: string;
  storedBlobs: number;
  reusedBlobs: number;
  totalBytes: number;
  excludedCount: number;
  remotePath?: string;
  warnings: string[];
  error?: string;
}

export interface ArtifactVerifyResult {
  ok: boolean;
  status: 'verified' | 'missing' | 'corrupted' | 'partial';
  expectedTreeHash: string;
  actualTreeHash: string;
  checkedFiles: number;
  missingFiles: string[];
  corruptedFiles: Array<{ path: string; expectedSha256: string; actualSha256: string }>;
  extraFiles: string[];
  detail: string;
}

export interface ArtifactRestoreResult {
  ok: boolean;
  status: ArtifactPersistenceStatus;
  versionId: string;
  treeHash: string;
  restoredFiles: number;
  skippedIdentical: number;
  missingFiles: string[];
  corruptedFiles: Array<{ path: string; expectedSha256: string; actualSha256: string }>;
  conflicts: Array<{ path: string; reason: 'local_file_newer' | 'unsafe_path' }>;
  detail: string;
}

export type ArtifactBlobResolver = (
  fileMeta: ArtifactFileEntry
) => Buffer | null | Promise<Buffer | null>;

export interface ProjectArtifactStore {
  readonly id: 'local_cas' | 'github_private';
  readonly name: string;
  getStatus(): ArtifactAdapterStatus;
  putManifestAndFiles(
    ownerUid: string,
    manifest: ProjectArtifactManifest,
    sourceDir: string,
    options?: { readFileBuffer?: ArtifactBlobResolver }
  ): Promise<ArtifactStoreWriteResult>;
  getVersionManifest(
    ownerUid: string,
    projectId: string,
    versionId: string
  ): Promise<ProjectArtifactManifest | null>;
  listProjectVersions(
    ownerUid: string,
    projectId: string
  ): Promise<ProjectArtifactManifest[]>;
  listBackedUpProjects?(
    ownerUid: string,
    options?: { includeDiagnostics?: boolean }
  ): Promise<string[]>;
  verifyVersion(
    ownerUid: string,
    projectId: string,
    versionId: string
  ): Promise<ArtifactVerifyResult>;
  restoreVersionToDir(
    ownerUid: string,
    projectId: string,
    versionId: string,
    targetDir: string,
    options?: { allowOverwriteNewer?: boolean; replaceAll?: boolean }
  ): Promise<ArtifactRestoreResult>;
  readVersionFileBuffer(
    ownerUid: string,
    projectId: string,
    versionId: string,
    relPath: string
  ): Promise<Buffer | null>;
  deleteProjectArtifacts(ownerUid: string, projectId: string): Promise<{ deletedVersions: number }>;
}

const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  'dist',
  'build',
  'target',
  '.cache',
]);

const SENSITIVE_FILENAMES = new Set([
  'providers.json',
  'secrets.json',
  'credentials.json',
  'id_rsa',
  'id_ed25519',
  'service-account.json',
  'serviceaccount.json',
  '.npmrc',
  '.pypirc',
]);

const SENSITIVE_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'];

const SAFE_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);

export function isSecretExcludedFilename(filename: string): boolean {
  const lower = filename.toLowerCase();
  if (SAFE_ENV_TEMPLATES.has(lower)) return false;
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (SENSITIVE_FILENAMES.has(lower)) return true;
  return SENSITIVE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function safeOwnerSlug(ownerUid: string): string {
  const clean = String(ownerUid || 'local').trim() || 'local';
  if (clean === 'local') return 'local';
  const digest = crypto.createHash('sha256').update(clean).digest('hex').slice(0, 12);
  const prefix = clean.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 18) || 'user';
  return `u-${prefix}-${digest}`;
}

export function safeSegment(raw: string, fallback = 'item'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned.slice(0, 128);
}

export function isStrictlyInsideDir(candidate: string, allowedRoot: string): boolean {
  const resolvedRoot = path.resolve(allowedRoot);
  const resolvedCandidate = path.resolve(candidate);
  if (
    resolvedCandidate === resolvedRoot ||
    !resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    return false;
  }
  if (!fs.existsSync(candidate) || !fs.existsSync(allowedRoot)) {
    return true;
  }
  try {
    const realRoot = fs.realpathSync(allowedRoot);
    const realCandidate = fs.realpathSync(candidate);
    return realCandidate !== realRoot && realCandidate.startsWith(`${realRoot}${path.sep}`);
  } catch {
    return false;
  }
}

export function isSafeRelativeFilePath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) return false;
  if (/^[A-Za-z]:/.test(relPath)) return false;
  const parts = relPath.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((p) => p !== '..' && p !== '.' && p !== '.git');
}

export function inferMimeType(relPath: string): string {
  const ext = path.posix.extname(relPath).toLowerCase();
  const map: Record<string, string> = {
    '.ts': 'text/typescript',
    '.tsx': 'text/typescript',
    '.js': 'text/javascript',
    '.jsx': 'text/javascript',
    '.mjs': 'text/javascript',
    '.cjs': 'text/javascript',
    '.json': 'application/json',
    '.html': 'text/html',
    '.css': 'text/css',
    '.scss': 'text/x-scss',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.py': 'text/x-python',
    '.rs': 'text/x-rust',
    '.go': 'text/x-go',
    '.java': 'text/x-java',
    '.sql': 'application/sql',
    '.yaml': 'text/yaml',
    '.yml': 'text/yaml',
    '.toml': 'text/toml',
    '.xml': 'application/xml',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.wasm': 'application/wasm',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
  };
  return map[ext] || 'application/octet-stream';
}

/**
 * Chunked synchronous SHA-256 computation — supports arbitrarily large files
 * without loading the entire file buffer into memory.
 */
export function computeFileSha256ChunkedSync(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    do {
      bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead > 0) {
        hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function computeTreeHash(files: Array<{ path: string; size: number; sha256: string }>): string {
  const sorted = files
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path));
  const hash = crypto.createHash('sha256');
  for (const f of sorted) {
    hash.update(`${f.path}\0${f.size}\0${f.sha256}\n`, 'utf-8');
  }
  return hash.digest('hex');
}

export function writeFileAtomicSync(destPath: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error on failure
    }
    throw err;
  }
}

function copyFileAtomicSync(srcPath: string, destPath: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.copyFileSync(srcPath, tmpPath);
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error on failure
    }
    throw err;
  }
}

export function buildProjectManifestSync(
  rootDir: string,
  meta: {
    projectId: string;
    ownerUid: string;
    versionId: string;
    versionNumber: number;
    label: string;
    summary: string;
    actorName: string;
    trigger: ProjectArtifactManifest['trigger'];
    createdAt?: string;
    ignoredDirs?: Set<string>;
  }
): ProjectArtifactManifest {
  const resolvedRoot = path.resolve(rootDir);
  const ignoredDirs = meta.ignoredDirs || DEFAULT_IGNORED_DIRS;
  const files: ArtifactFileEntry[] = [];
  const directories: string[] = [];
  const excludedFiles: ArtifactExcludedFile[] = [];
  let totalBytes = 0;

  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      const relDir = path.relative(resolvedRoot, dir).split(path.sep).join('/') || '.';
      excludedFiles.push({
        path: relDir,
        reason: 'read_error',
        detail: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(resolvedRoot, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        excludedFiles.push({
          path: rel,
          reason: 'symlink',
          detail: 'Enlace simbólico omitido por seguridad.',
        });
        continue;
      }
      if (entry.isDirectory()) {
        if (ignoredDirs.has(entry.name)) {
          excludedFiles.push({
            path: rel,
            reason: 'ignored_dir',
            detail: `Directorio regenerable omitido (${entry.name}).`,
          });
          continue;
        }
        if (isSafeRelativeFilePath(rel)) {
          directories.push(rel);
        }
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith('.minato-tmp') || entry.name.endsWith('.minato-restore-tmp')) {
        continue;
      }
      if (!isSafeRelativeFilePath(rel)) {
        excludedFiles.push({
          path: rel,
          reason: 'unsafe_path',
          detail: 'Ruta relativa insegura omitida.',
        });
        continue;
      }
      if (isSecretExcludedFilename(entry.name)) {
        excludedFiles.push({
          path: rel,
          reason: 'sensitive_secret',
          detail: 'Archivo sensible excluido por política de seguridad (no se almacena en respaldos).',
        });
        continue;
      }
      try {
        const stat = fs.statSync(full);
        const sha256 = computeFileSha256ChunkedSync(full);
        files.push({
          path: rel,
          size: stat.size,
          sha256,
          mimeType: inferMimeType(rel),
          modifiedAt: stat.mtime.toISOString(),
        });
        totalBytes += stat.size;
      } catch (err) {
        excludedFiles.push({
          path: rel,
          reason: 'read_error',
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  walk(resolvedRoot);
  files.sort((a, b) => a.path.localeCompare(b.path));
  directories.sort((a, b) => a.localeCompare(b));
  const hasReadErrors = excludedFiles.some((e) => e.reason === 'read_error');

  return {
    version: 1,
    projectId: meta.projectId,
    ownerUid: meta.ownerUid,
    versionId: meta.versionId,
    versionNumber: meta.versionNumber,
    label: meta.label,
    summary: meta.summary,
    actorName: meta.actorName,
    trigger: meta.trigger,
    createdAt: meta.createdAt || new Date().toISOString(),
    fileCount: files.length,
    totalBytes,
    treeHash: computeTreeHash(files),
    complete: !hasReadErrors,
    ...(directories.length > 0 ? { directories } : {}),
    files,
    excludedFiles,
  };
}

/**
 * Verifies a local workspace directory strictly against a manifest using chunked SHA-256.
 */
export function verifyDirectoryAgainstManifest(
  targetDir: string,
  manifest: ProjectArtifactManifest,
  options?: { ignoreExtra?: boolean; ignoredDirs?: Set<string> }
): ArtifactVerifyResult {
  const resolvedRoot = path.resolve(targetDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    return {
      ok: false,
      status: 'missing',
      expectedTreeHash: manifest.treeHash,
      actualTreeHash: '',
      checkedFiles: 0,
      missingFiles: manifest.files.map((f) => f.path),
      corruptedFiles: [],
      extraFiles: [],
      detail: 'El directorio del proyecto no existe localmente.',
    };
  }

  const missingFiles: string[] = [];
  const corruptedFiles: Array<{ path: string; expectedSha256: string; actualSha256: string }> = [];
  const validEntries: Array<{ path: string; size: number; sha256: string }> = [];
  const expectedSet = new Set<string>();

  for (const fileMeta of manifest.files) {
    expectedSet.add(fileMeta.path);
    if (!isSafeRelativeFilePath(fileMeta.path)) {
      corruptedFiles.push({
        path: fileMeta.path,
        expectedSha256: fileMeta.sha256,
        actualSha256: 'UNSAFE_PATH',
      });
      continue;
    }
    const abs = path.resolve(resolvedRoot, ...fileMeta.path.split('/'));
    if (!isStrictlyInsideDir(abs, resolvedRoot) || !fs.existsSync(abs)) {
      missingFiles.push(fileMeta.path);
      continue;
    }
    try {
      if (fs.lstatSync(abs).isSymbolicLink() || !fs.statSync(abs).isFile()) {
        corruptedFiles.push({
          path: fileMeta.path,
          expectedSha256: fileMeta.sha256,
          actualSha256: 'NOT_REGULAR_FILE',
        });
        continue;
      }
      const stat = fs.statSync(abs);
      const actualSha = computeFileSha256ChunkedSync(abs);
      if (actualSha !== fileMeta.sha256 || stat.size !== fileMeta.size) {
        corruptedFiles.push({
          path: fileMeta.path,
          expectedSha256: fileMeta.sha256,
          actualSha256: actualSha,
        });
      } else {
        validEntries.push({ path: fileMeta.path, size: stat.size, sha256: actualSha });
      }
    } catch {
      corruptedFiles.push({
        path: fileMeta.path,
        expectedSha256: fileMeta.sha256,
        actualSha256: 'READ_ERROR',
      });
    }
  }

  const extraFiles: string[] = [];
  if (!options?.ignoreExtra) {
    const ignoredDirs = options?.ignoredDirs || DEFAULT_IGNORED_DIRS;
    const scanExtra = (dir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!ignoredDirs.has(entry.name)) scanExtra(abs);
        } else if (entry.isFile()) {
          if (isSecretExcludedFilename(entry.name)) continue;
          const rel = path.relative(resolvedRoot, abs).split(path.sep).join('/');
          if (!expectedSet.has(rel)) {
            extraFiles.push(rel);
          }
        }
      }
    };
    scanExtra(resolvedRoot);
  }

  const actualTreeHash = computeTreeHash(validEntries);
  const ok =
    missingFiles.length === 0 &&
    corruptedFiles.length === 0 &&
    actualTreeHash === manifest.treeHash;

  const status: ArtifactVerifyResult['status'] = ok
    ? 'verified'
    : corruptedFiles.length > 0
      ? 'corrupted'
      : missingFiles.length === manifest.files.length && manifest.files.length > 0
        ? 'missing'
        : 'partial';

  return {
    ok,
    status,
    expectedTreeHash: manifest.treeHash,
    actualTreeHash,
    checkedFiles: manifest.files.length,
    missingFiles,
    corruptedFiles,
    extraFiles,
    detail: ok
      ? `Integridad verificada por SHA-256 (${manifest.files.length} archivo(s), treeHash ${manifest.treeHash.slice(0, 12)}).`
      : `Fallo de integridad: ${missingFiles.length} faltante(s), ${corruptedFiles.length} corrupto(s)/modificado(s).`,
  };
}

/**
 * 100% Free Local Content-Addressed Artifact Store.
 * Deduplicates immutable blobs by SHA-256 strictly isolated per ownerUid.
 * Supports arbitrarily large & binary files via chunked disk I/O (no 1.5 MB cap).
 */
export class LocalCasArtifactStore implements ProjectArtifactStore {
  readonly id = 'local_cas' as const;
  readonly name = 'Almacén Local CAS (SHA-256)';
  private readonly rootDir: string;
  private readonly isEphemeral: boolean;

  constructor(dataRoot: string, options?: { isEphemeral?: boolean }) {
    this.rootDir = path.resolve(dataRoot, 'minato-artifacts');
    this.isEphemeral = Boolean(options?.isEphemeral);
  }

  getRootDir(): string {
    return this.rootDir;
  }

  private objectsDir(ownerUid: string): string {
    return path.join(this.rootDir, 'objects', safeOwnerSlug(ownerUid));
  }

  private blobPath(ownerUid: string, sha256: string): string {
    if (!/^[a-f0-9]{64}$/i.test(sha256)) {
      throw new Error(`Hash SHA-256 inválido: ${sha256}`);
    }
    const lower = sha256.toLowerCase();
    return path.join(this.objectsDir(ownerUid), lower.slice(0, 2), lower);
  }

  private projectVersionsDir(ownerUid: string, projectId: string): string {
    return path.join(
      this.rootDir,
      'projects',
      safeOwnerSlug(ownerUid),
      safeSegment(projectId, 'proj'),
      'versions'
    );
  }

  private versionManifestPath(ownerUid: string, projectId: string, versionId: string): string {
    return path.join(
      this.projectVersionsDir(ownerUid, projectId),
      safeSegment(versionId, 'v1'),
      'manifest.json'
    );
  }

  getStatus(): ArtifactAdapterStatus {
    let available = false;
    let detail = '';
    try {
      fs.mkdirSync(this.rootDir, { recursive: true });
      fs.accessSync(this.rootDir, fs.constants.R_OK | fs.constants.W_OK);
      available = true;
      detail = this.isEphemeral
        ? 'Operativo localmente (SHA-256 CAS deduplicado). Advertencia: entorno en contenedor efímero sin volumen persistente configurado.'
        : 'Operativo localmente (SHA-256 CAS deduplicado) con lectura/escritura verificada.';
    } catch (err) {
      detail = `No accesible: ${err instanceof Error ? err.message : String(err)}`;
    }
    return {
      id: this.id,
      name: this.name,
      kind: 'local_cas',
      configured: true,
      available,
      verified: available,
      requiresBilling: false,
      ephemeralWarning: this.isEphemeral,
      lastVerifiedAt: available ? new Date().toISOString() : undefined,
      detail,
    };
  }

  hasBlob(ownerUid: string, sha256: string): boolean {
    try {
      const p = this.blobPath(ownerUid, sha256);
      return fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
      return false;
    }
  }

  readBlobBufferSync(ownerUid: string, sha256: string): Buffer | null {
    const bPath = this.blobPath(ownerUid, sha256);
    if (!isStrictlyInsideDir(bPath, this.rootDir)) return null;
    if (!fs.existsSync(bPath) || !fs.statSync(bPath).isFile()) return null;
    const actualSha = computeFileSha256ChunkedSync(bPath);
    if (actualSha !== sha256.toLowerCase()) {
      throw new Error(
        `Integridad comprometida en blob CAS ${sha256.slice(0, 12)} (SHA-256 actual: ${actualSha.slice(0, 12)}).`
      );
    }
    return fs.readFileSync(bPath);
  }

  putManifestAndFilesSync(
    ownerUid: string,
    manifest: ProjectArtifactManifest,
    sourceDir: string
  ): ArtifactStoreWriteResult {
    const resolvedSource = path.resolve(sourceDir);
    let storedBlobs = 0;
    let reusedBlobs = 0;
    const warnings: string[] = [];

    const objRoot = this.objectsDir(ownerUid);
    fs.mkdirSync(objRoot, { recursive: true });

    for (const entry of manifest.files) {
      if (!isSafeRelativeFilePath(entry.path)) {
        return {
          ok: false,
          adapterId: this.id,
          verified: false,
          versionId: manifest.versionId,
          treeHash: manifest.treeHash,
          storedBlobs,
          reusedBlobs,
          totalBytes: manifest.totalBytes,
          excludedCount: manifest.excludedFiles.length,
          warnings,
          error: `Ruta insegura en manifiesto: ${entry.path}`,
        };
      }
      const targetBlob = this.blobPath(ownerUid, entry.sha256);
      if (fs.existsSync(targetBlob) && fs.statSync(targetBlob).isFile()) {
        // Verify existing blob hash once if size differs
        if (fs.statSync(targetBlob).size === entry.size) {
          reusedBlobs += 1;
          continue;
        }
        warnings.push(`Blob previo con tamaño distinto para ${entry.path}; reemplazando con copia verificada.`);
      }

      const srcAbs = path.resolve(resolvedSource, ...entry.path.split('/'));
      if (!isStrictlyInsideDir(srcAbs, resolvedSource) || !fs.existsSync(srcAbs)) {
        return {
          ok: false,
          adapterId: this.id,
          verified: false,
          versionId: manifest.versionId,
          treeHash: manifest.treeHash,
          storedBlobs,
          reusedBlobs,
          totalBytes: manifest.totalBytes,
          excludedCount: manifest.excludedFiles.length,
          warnings,
          error: `Archivo fuente ausente al crear respaldo CAS: ${entry.path}`,
        };
      }

      copyFileAtomicSync(srcAbs, targetBlob);
      const writtenSha = computeFileSha256ChunkedSync(targetBlob);
      if (writtenSha !== entry.sha256) {
        try {
          fs.unlinkSync(targetBlob);
        } catch {
          // ignore
        }
        return {
          ok: false,
          adapterId: this.id,
          verified: false,
          versionId: manifest.versionId,
          treeHash: manifest.treeHash,
          storedBlobs,
          reusedBlobs,
          totalBytes: manifest.totalBytes,
          excludedCount: manifest.excludedFiles.length,
          warnings,
          error: `Fallo de verificación SHA-256 al escribir blob para ${entry.path}.`,
        };
      }
      storedBlobs += 1;
    }

    const manifestDest = this.versionManifestPath(ownerUid, manifest.projectId, manifest.versionId);
    writeFileAtomicSync(manifestDest, JSON.stringify(manifest, null, 2));

    // Read-after-write verification of manifest
    const verify = this.verifyVersionSync(ownerUid, manifest.projectId, manifest.versionId);
    if (!verify.ok) {
      return {
        ok: false,
        adapterId: this.id,
        verified: false,
        versionId: manifest.versionId,
        treeHash: manifest.treeHash,
        storedBlobs,
        reusedBlobs,
        totalBytes: manifest.totalBytes,
        excludedCount: manifest.excludedFiles.length,
        warnings,
        error: verify.detail,
      };
    }

    if (manifest.excludedFiles.some((e) => e.reason === 'read_error')) {
      warnings.push('Algunos archivos no pudieron leerse y quedaron registrados en excludedFiles.');
    }

    return {
      ok: true,
      adapterId: this.id,
      verified: true,
      versionId: manifest.versionId,
      treeHash: manifest.treeHash,
      storedBlobs,
      reusedBlobs,
      totalBytes: manifest.totalBytes,
      excludedCount: manifest.excludedFiles.length,
      warnings,
    };
  }

  async putManifestAndFiles(
    ownerUid: string,
    manifest: ProjectArtifactManifest,
    sourceDir: string
  ): Promise<ArtifactStoreWriteResult> {
    return this.putManifestAndFilesSync(ownerUid, manifest, sourceDir);
  }

  getVersionManifestSync(
    ownerUid: string,
    projectId: string,
    versionId: string
  ): ProjectArtifactManifest | null {
    const manifestPath = this.versionManifestPath(ownerUid, projectId, versionId);
    if (!isStrictlyInsideDir(manifestPath, this.rootDir) || !fs.existsSync(manifestPath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as ProjectArtifactManifest;
      if (parsed.ownerUid && parsed.ownerUid !== ownerUid) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async getVersionManifest(
    ownerUid: string,
    projectId: string,
    versionId: string
  ): Promise<ProjectArtifactManifest | null> {
    return this.getVersionManifestSync(ownerUid, projectId, versionId);
  }

  listProjectVersionsSync(ownerUid: string, projectId: string): ProjectArtifactManifest[] {
    const dir = this.projectVersionsDir(ownerUid, projectId);
    if (!fs.existsSync(dir) || !isStrictlyInsideDir(dir, this.rootDir)) return [];
    const out: ProjectArtifactManifest[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = this.getVersionManifestSync(ownerUid, projectId, entry.name);
      if (manifest) out.push(manifest);
    }
    return out.sort((a, b) => {
      if (b.versionNumber !== a.versionNumber) return b.versionNumber - a.versionNumber;
      return b.createdAt.localeCompare(a.createdAt);
    });
  }

  async listProjectVersions(
    ownerUid: string,
    projectId: string
  ): Promise<ProjectArtifactManifest[]> {
    return this.listProjectVersionsSync(ownerUid, projectId);
  }

  listProjectsSync(ownerUid: string): string[] {
    const ownerProjectsDir = path.join(this.rootDir, 'projects', safeOwnerSlug(ownerUid));
    if (!fs.existsSync(ownerProjectsDir) || !isStrictlyInsideDir(ownerProjectsDir, this.rootDir)) {
      return [];
    }
    const out: string[] = [];
    for (const entry of fs.readdirSync(ownerProjectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const versionsDir = path.join(ownerProjectsDir, entry.name, 'versions');
      if (fs.existsSync(versionsDir) && fs.statSync(versionsDir).isDirectory()) {
        out.push(entry.name);
      }
    }
    return out.sort((a, b) => a.localeCompare(b));
  }

  verifyVersionSync(
    ownerUid: string,
    projectId: string,
    versionId: string
  ): ArtifactVerifyResult {
    const manifest = this.getVersionManifestSync(ownerUid, projectId, versionId);
    if (!manifest) {
      return {
        ok: false,
        status: 'missing',
        expectedTreeHash: '',
        actualTreeHash: '',
        checkedFiles: 0,
        missingFiles: [],
        corruptedFiles: [],
        extraFiles: [],
        detail: `No existe manifiesto CAS para la versión ${versionId}.`,
      };
    }

    const missingFiles: string[] = [];
    const corruptedFiles: Array<{ path: string; expectedSha256: string; actualSha256: string }> = [];
    const valid: Array<{ path: string; size: number; sha256: string }> = [];

    for (const f of manifest.files) {
      let bPath: string;
      try {
        bPath = this.blobPath(ownerUid, f.sha256);
      } catch {
        corruptedFiles.push({
          path: f.path,
          expectedSha256: f.sha256,
          actualSha256: 'INVALID_HASH',
        });
        continue;
      }
      if (!fs.existsSync(bPath) || !fs.statSync(bPath).isFile()) {
        missingFiles.push(f.path);
        continue;
      }
      try {
        const stat = fs.statSync(bPath);
        const actualSha = computeFileSha256ChunkedSync(bPath);
        if (actualSha !== f.sha256 || stat.size !== f.size) {
          corruptedFiles.push({
            path: f.path,
            expectedSha256: f.sha256,
            actualSha256: actualSha,
          });
        } else {
          valid.push({ path: f.path, size: stat.size, sha256: actualSha });
        }
      } catch {
        corruptedFiles.push({
          path: f.path,
          expectedSha256: f.sha256,
          actualSha256: 'READ_ERROR',
        });
      }
    }

    const actualTreeHash = computeTreeHash(valid);
    const ok =
      missingFiles.length === 0 &&
      corruptedFiles.length === 0 &&
      actualTreeHash === manifest.treeHash;
    const status: ArtifactVerifyResult['status'] = ok
      ? 'verified'
      : corruptedFiles.length > 0
        ? 'corrupted'
        : missingFiles.length === manifest.files.length && manifest.files.length > 0
          ? 'missing'
          : 'partial';

    return {
      ok,
      status,
      expectedTreeHash: manifest.treeHash,
      actualTreeHash,
      checkedFiles: manifest.files.length,
      missingFiles,
      corruptedFiles,
      extraFiles: [],
      detail: ok
        ? `Versión CAS verificada (${manifest.files.length} archivo(s), SHA-256 treeHash ${manifest.treeHash.slice(0, 12)}).`
        : `Versión CAS comprometida: ${missingFiles.length} blob(s) faltante(s), ${corruptedFiles.length} corrupto(s).`,
    };
  }

  async verifyVersion(
    ownerUid: string,
    projectId: string,
    versionId: string
  ): Promise<ArtifactVerifyResult> {
    return this.verifyVersionSync(ownerUid, projectId, versionId);
  }

  /**
   * Restores a version into targetDir using strict pre-verification, staging dir,
   * SHA-256 check on every restored file, and non-destructive conflict protection.
   */
  restoreVersionToDirSync(
    ownerUid: string,
    projectId: string,
    versionId: string,
    targetDir: string,
    options?: {
      allowOverwriteNewer?: boolean;
      replaceAll?: boolean;
      isStubDir?: boolean;
    }
  ): ArtifactRestoreResult {
    const manifest = this.getVersionManifestSync(ownerUid, projectId, versionId);
    if (!manifest) {
      return {
        ok: false,
        status: 'SOURCE_MISSING',
        versionId,
        treeHash: '',
        restoredFiles: 0,
        skippedIdentical: 0,
        missingFiles: [],
        corruptedFiles: [],
        conflicts: [],
        detail: `No se encontró la versión "${versionId}" en el almacén CAS.`,
      };
    }

    // Step 1: Verify ALL blobs BEFORE touching targetDir
    const verify = this.verifyVersionSync(ownerUid, projectId, versionId);
    if (!verify.ok) {
      return {
        ok: false,
        status: 'INTEGRITY_FAILED',
        versionId,
        treeHash: manifest.treeHash,
        restoredFiles: 0,
        skippedIdentical: 0,
        missingFiles: verify.missingFiles,
        corruptedFiles: verify.corruptedFiles,
        conflicts: [],
        detail: `Restauración abortada sin modificar archivos: ${verify.detail}`,
      };
    }

    // Step 2: Restore into isolated staging directory and verify full tree
    const resolvedTarget = path.resolve(targetDir);
    const parentDir = path.dirname(resolvedTarget);
    fs.mkdirSync(parentDir, { recursive: true });
    const stagingDir = path.join(parentDir, `.restore-staging-${crypto.randomUUID().slice(0, 10)}`);
    fs.mkdirSync(stagingDir, { recursive: true });

    try {
      const conflicts: Array<{ path: string; reason: 'local_file_newer' | 'unsafe_path' }> = [];
      let restoredFiles = 0;
      let skippedIdentical = 0;

      for (const fileMeta of manifest.files) {
        if (!isSafeRelativeFilePath(fileMeta.path)) {
          conflicts.push({ path: fileMeta.path, reason: 'unsafe_path' });
          continue;
        }
        const blob = this.blobPath(ownerUid, fileMeta.sha256);
        const stagedFile = path.resolve(stagingDir, ...fileMeta.path.split('/'));
        if (!isStrictlyInsideDir(stagedFile, stagingDir)) {
          conflicts.push({ path: fileMeta.path, reason: 'unsafe_path' });
          continue;
        }
        copyFileAtomicSync(blob, stagedFile);
      }

      const stageVerify = verifyDirectoryAgainstManifest(stagingDir, manifest, {
        ignoreExtra: true,
      });
      if (!stageVerify.ok) {
        return {
          ok: false,
          status: 'INTEGRITY_FAILED',
          versionId,
          treeHash: manifest.treeHash,
          restoredFiles: 0,
          skippedIdentical: 0,
          missingFiles: stageVerify.missingFiles,
          corruptedFiles: stageVerify.corruptedFiles,
          conflicts,
          detail: `Fallo de verificación en staging antes de aplicar cambios: ${stageVerify.detail}`,
        };
      }

      // Step 3: Commit from staging into targetDir preserving newer local files unless authorized
      fs.mkdirSync(resolvedTarget, { recursive: true });
      const snapMs = Date.parse(manifest.createdAt) || 0;
      const allowOverwriteNewer = Boolean(options?.allowOverwriteNewer || options?.replaceAll);
      const isStubDir = Boolean(options?.isStubDir);

      for (const fileMeta of manifest.files) {
        if (!isSafeRelativeFilePath(fileMeta.path)) continue;
        const stagedFile = path.resolve(stagingDir, ...fileMeta.path.split('/'));
        const destFile = path.resolve(resolvedTarget, ...fileMeta.path.split('/'));
        if (!isStrictlyInsideDir(destFile, resolvedTarget)) {
          conflicts.push({ path: fileMeta.path, reason: 'unsafe_path' });
          continue;
        }
        if (fs.existsSync(destFile) && fs.statSync(destFile).isFile()) {
          const destSha = computeFileSha256ChunkedSync(destFile);
          if (destSha === fileMeta.sha256) {
            skippedIdentical += 1;
            continue;
          }
          const isStubFile =
            isStubDir && (fileMeta.path === '.minato-project.json' || fileMeta.path === 'README.md');
          const destStat = fs.statSync(destFile);
          if (!isStubFile && !allowOverwriteNewer && destStat.mtimeMs > snapMs) {
            conflicts.push({ path: fileMeta.path, reason: 'local_file_newer' });
            continue;
          }
        }
        copyFileAtomicSync(stagedFile, destFile);
        restoredFiles += 1;
      }

      if (Array.isArray(manifest.directories)) {
        for (const relDir of manifest.directories) {
          if (!isSafeRelativeFilePath(relDir)) continue;
          const destDir = path.resolve(resolvedTarget, ...relDir.split('/'));
          if (isStrictlyInsideDir(destDir, resolvedTarget)) {
            fs.mkdirSync(destDir, { recursive: true });
          }
        }
      }

      const finalStatus: ArtifactPersistenceStatus =
        conflicts.length > 0 ? 'LOCAL_ONLY' : 'RECOVERED_VERIFIED';

      return {
        ok: true,
        status: finalStatus,
        versionId,
        treeHash: manifest.treeHash,
        restoredFiles,
        skippedIdentical,
        missingFiles: [],
        corruptedFiles: [],
        conflicts,
        detail:
          conflicts.length === 0
            ? `Recuperación verificada por SHA-256 (${restoredFiles} escrito(s), ${skippedIdentical} idéntico(s), treeHash ${manifest.treeHash.slice(0, 12)}).`
            : `Recuperación parcial protegida: ${restoredFiles} escrito(s), ${conflicts.length} conflicto(s) preservados.`,
      };
    } finally {
      try {
        if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore staging cleanup failure
      }
    }
  }

  async restoreVersionToDir(
    ownerUid: string,
    projectId: string,
    versionId: string,
    targetDir: string,
    options?: { allowOverwriteNewer?: boolean; replaceAll?: boolean; isStubDir?: boolean }
  ): Promise<ArtifactRestoreResult> {
    return this.restoreVersionToDirSync(ownerUid, projectId, versionId, targetDir, options);
  }

  readVersionFileBufferSync(
    ownerUid: string,
    projectId: string,
    versionId: string,
    relPath: string
  ): Buffer | null {
    if (!isSafeRelativeFilePath(relPath)) return null;
    const manifest = this.getVersionManifestSync(ownerUid, projectId, versionId);
    if (!manifest) return null;
    const normalized = relPath.split(/[\\/]+/).join('/');
    const fileMeta = manifest.files.find((f) => f.path === normalized);
    if (!fileMeta) return null;
    const bPath = this.blobPath(ownerUid, fileMeta.sha256);
    if (!fs.existsSync(bPath) || !fs.statSync(bPath).isFile()) return null;
    const actualSha = computeFileSha256ChunkedSync(bPath);
    if (actualSha !== fileMeta.sha256) {
      throw new Error(`Integridad comprometida al leer ${normalized} (SHA-256 no coincide).`);
    }
    return fs.readFileSync(bPath);
  }

  async readVersionFileBuffer(
    ownerUid: string,
    projectId: string,
    versionId: string,
    relPath: string
  ): Promise<Buffer | null> {
    return this.readVersionFileBufferSync(ownerUid, projectId, versionId, relPath);
  }

  async exportVersionZipBuffer(
    ownerUid: string,
    projectId: string,
    versionId: string
  ): Promise<{ filename: string; buffer: Buffer; fileCount: number; treeHash: string }> {
    const manifest = this.getVersionManifestSync(ownerUid, projectId, versionId);
    if (!manifest) {
      throw new Error(`Versión "${versionId}" no encontrada en el almacén CAS.`);
    }
    const verify = this.verifyVersionSync(ownerUid, projectId, versionId);
    if (!verify.ok) {
      throw new Error(`No se puede exportar una versión corrupta: ${verify.detail}`);
    }
    const zip = new JSZip();
    for (const entry of manifest.files) {
      if (isSecretExcludedFilename(path.posix.basename(entry.path))) continue;
      const bPath = this.blobPath(ownerUid, entry.sha256);
      zip.file(entry.path, fs.readFileSync(bPath));
    }
    zip.file('.minato-manifest.json', JSON.stringify(manifest, null, 2));
    const buffer = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
    return {
      filename: `${safeSegment(manifest.projectId, 'project')}-${safeSegment(versionId, 'v1')}.zip`,
      buffer,
      fileCount: manifest.files.length,
      treeHash: manifest.treeHash,
    };
  }

  async deleteProjectArtifacts(
    ownerUid: string,
    projectId: string
  ): Promise<{ deletedVersions: number }> {
    const dir = path.join(
      this.rootDir,
      'projects',
      safeOwnerSlug(ownerUid),
      safeSegment(projectId, 'proj')
    );
    if (!fs.existsSync(dir) || !isStrictlyInsideDir(dir, this.rootDir)) {
      return { deletedVersions: 0 };
    }
    let deletedVersions = 0;
    const versionsDir = path.join(dir, 'versions');
    if (fs.existsSync(versionsDir)) {
      deletedVersions = fs
        .readdirSync(versionsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory()).length;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return { deletedVersions };
  }
}

/**
 * 100% Free Remote Adapter using a dedicated PRIVATE GitHub repository via REST API.
 * Strictly isolated per ownerUid/projectId/versionId.
 * Zero billing required. Never activates unless MINATO_GITHUB_BACKUP_TOKEN and
 * MINATO_GITHUB_BACKUP_REPO (owner/repo) are explicitly configured in server env.
 * Never logs or exposes the token.
 */
export type RemoteBackupStateCode =
  | 'BACKUP_LOCAL_VERIFIED'
  | 'BACKUP_REMOTE_VERIFIED'
  | 'RECOVERY_REMOTE_VERIFIED'
  | 'REMOTE_BACKUP_NOT_CONFIGURED'
  | 'REMOTE_BACKUP_FAILED';

const BLOCKED_MAIN_REPOS = new Set(['josuepm2007-dot/minato.5.1.0']);

const remoteBranchWriteQueues = new Map<string, Promise<void>>();

async function withRemoteBranchWriteLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
  const prev = remoteBranchWriteQueues.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(
    () => current,
    () => current
  );
  remoteBranchWriteQueues.set(lockKey, chained);
  await prev;
  try {
    return await task();
  } finally {
    release();
    if (remoteBranchWriteQueues.get(lockKey) === chained) {
      remoteBranchWriteQueues.delete(lockKey);
    }
  }
}

async function parseGitHubErrorResponse(res: Response): Promise<string> {
  try {
    const rawText = await res.text();
    if (!rawText) return '';
    try {
      const parsed = JSON.parse(rawText) as {
        message?: unknown;
        error?: unknown;
        errors?: Array<{ message?: unknown; code?: unknown; field?: unknown; resource?: unknown }>;
      };
      const parts: string[] = [];
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        parts.push(parsed.message.trim());
      } else if (typeof parsed.error === 'string' && parsed.error.trim()) {
        parts.push(parsed.error.trim());
      }
      if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
        const errDetails = parsed.errors
          .slice(0, 4)
          .map((e) =>
            [e?.resource, e?.field, e?.code, e?.message]
              .filter((x) => typeof x === 'string' && x.trim())
              .join(':')
          )
          .filter(Boolean);
        if (errDetails.length > 0) {
          parts.push(errDetails.join('; '));
        }
      }
      return parts.join(' | ').slice(0, 320);
    } catch {
      return rawText.replace(/\s+/g, ' ').trim().slice(0, 320);
    }
  } catch {
    return '';
  }
}

function encodeGitHubPath(remotePath: string): string {
  return remotePath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export class GitHubArtifactStore implements ProjectArtifactStore {
  readonly id = 'github_private' as const;
  readonly name = 'GitHub Private Repo (Gratuito)';
  private readonly token: string;
  private readonly repo: string;
  private readonly branch: string;
  private readonly gatewayUrl: string;
  private readonly sharedNamespace: string;
  private readonly apiBaseUrl: string;
  private readonly skipPrivateCheckForLoopbackTest: boolean;
  private readonly authTokenProvider?: (ownerUid: string) => string | undefined | Promise<string | undefined>;
  private readonly customFetch?: typeof fetch;
  private lastVerifiedAt?: string;
  private lastRecoveredAt?: string;
  private lastError?: string;
  private repoCheckedAt = 0;

  constructor(options?: {
    token?: string;
    repo?: string;
    branch?: string;
    gatewayUrl?: string;
    sharedNamespace?: string;
    apiBaseUrl?: string;
    skipPrivateCheckForLoopbackTest?: boolean;
    authTokenProvider?: (ownerUid: string) => string | undefined | Promise<string | undefined>;
    fetchFn?: typeof fetch;
  }) {
    this.token = (options?.token ?? process.env.MINATO_GITHUB_BACKUP_TOKEN ?? '').trim();
    this.repo = (options?.repo ?? process.env.MINATO_GITHUB_BACKUP_REPO ?? '').trim();
    this.branch = (options?.branch ?? process.env.MINATO_GITHUB_BACKUP_BRANCH ?? 'main').trim() || 'main';
    const rawGateway = (options?.gatewayUrl ?? process.env.MINATO_GITHUB_BACKUP_GATEWAY_URL ?? '').trim();
    this.gatewayUrl = this.isValidGatewayUrl(rawGateway) ? rawGateway.replace(/\/+$/, '') : '';
    const rawNs = (options?.sharedNamespace ?? process.env.MINATO_GITHUB_BACKUP_SHARED_NAMESPACE ?? 'shared').trim();
    this.sharedNamespace = safeSegment(rawNs || 'shared', 'shared');
    this.apiBaseUrl = (
      options?.apiBaseUrl ??
      (this.isGatewayMode() ? this.gatewayUrl : 'https://api.github.com')
    ).replace(/\/+$/, '');
    this.skipPrivateCheckForLoopbackTest = Boolean(options?.skipPrivateCheckForLoopbackTest);
    this.authTokenProvider = options?.authTokenProvider;
    this.customFetch = options?.fetchFn;
  }

  private isValidGatewayUrl(raw: string): boolean {
    if (!raw) return false;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:') return true;
      if (
        parsed.protocol === 'http:' &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
      ) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  isGatewayMode(): boolean {
    return Boolean(!this.token && this.gatewayUrl);
  }

  isConfigured(): boolean {
    const validRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(this.repo);
    if (!validRepo) return false;
    return Boolean(this.token || this.isGatewayMode());
  }

  getRemoteStateCode(): RemoteBackupStateCode {
    if (!this.isConfigured()) return 'REMOTE_BACKUP_NOT_CONFIGURED';
    if (this.lastError) return 'REMOTE_BACKUP_FAILED';
    if (this.lastRecoveredAt && this.lastRecoveredAt >= (this.lastVerifiedAt || '')) {
      return 'RECOVERY_REMOTE_VERIFIED';
    }
    if (this.lastVerifiedAt) return 'BACKUP_REMOTE_VERIFIED';
    return 'BACKUP_LOCAL_VERIFIED';
  }

  private remoteBasePath(ownerUid: string, projectId: string, versionId?: string): string {
    const namespaceSegment = this.isGatewayMode()
      ? this.sharedNamespace
      : safeOwnerSlug(ownerUid);
    const parts = [
      'minato-backups',
      namespaceSegment,
      safeSegment(projectId, 'proj'),
      'versions',
    ];
    if (versionId) parts.push(safeSegment(versionId, 'v1'));
    return parts.join('/');
  }

  private async resolveAuthBearer(ownerUid?: string): Promise<string> {
    if (this.token) return this.token;
    if (this.isGatewayMode()) {
      const provided = this.authTokenProvider
        ? await this.authTokenProvider(ownerUid || '')
        : undefined;
      if (provided && provided.trim()) return provided.trim();
      throw new Error(
        'AUTH_REQUIRED: Inicia sesión con una cuenta de Google autorizada (Firebase Auth) para usar el gateway compartido de respaldos.'
      );
    }
    throw new Error(
      'REMOTE_BACKUP_NOT_CONFIGURED: Faltan MINATO_GITHUB_BACKUP_TOKEN o MINATO_GITHUB_BACKUP_GATEWAY_URL.'
    );
  }

  private async githubRequest(
    apiPath: string,
    init: RequestInit = {},
    ownerUid?: string
  ): Promise<Response> {
    if (!this.isConfigured()) {
      throw new Error(
        'REMOTE_BACKUP_NOT_CONFIGURED: Faltan MINATO_GITHUB_BACKUP_TOKEN o MINATO_GITHUB_BACKUP_GATEWAY_URL / MINATO_GITHUB_BACKUP_REPO.'
      );
    }
    const bearer = await this.resolveAuthBearer(ownerUid);
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${bearer}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'minato-ai-studio-backup',
      ...(init.headers as Record<string, string> | undefined),
    };
    const fetchFn = this.customFetch || fetch;
    return fetchFn(`${this.apiBaseUrl}${apiPath}`, {
      ...init,
      headers,
    });
  }

  /**
   * Verifies that the target repository is dedicated, accessible, PRIVATE,
   * and is NOT the main MINATO source repository before any upload occurs.
   */
  async assertPrivateDedicatedRepo(force = false, ownerUid?: string): Promise<void> {
    if (!this.isConfigured()) {
      throw new Error('REMOTE_BACKUP_NOT_CONFIGURED: GitHub Private Backup no está configurado.');
    }
    if (BLOCKED_MAIN_REPOS.has(this.repo.toLowerCase())) {
      const msg = `Seguridad: rechazado el uso del repositorio principal de MINATO (${this.repo}) como destino de respaldos.`;
      this.lastError = msg;
      throw new Error(msg);
    }
    if (!force && this.repoCheckedAt > 0 && Date.now() - this.repoCheckedAt < 60_000) {
      return;
    }
    const res = await this.githubRequest(`/repos/${this.repo}`, {}, ownerUid);
    if (!res.ok) {
      const detail = await parseGitHubErrorResponse(res);
      const msg =
        res.status === 401 || res.status === 403
          ? `Acceso denegado al repositorio de respaldo ${this.repo} (HTTP ${res.status})${detail ? `: ${detail}` : ''}. Verifica autorización de la cuenta en el gateway o permisos mínimos Contents (Read & write) y Metadata (Read).`
          : `No se pudo validar el repositorio de respaldo ${this.repo} (HTTP ${res.status})${detail ? `: ${detail}` : ''}. Verifica permisos mínimos Contents (Read & write) y Metadata (Read).`;
      this.lastError = msg;
      throw new Error(msg);
    }
    const meta = (await res.json()) as { private?: boolean; full_name?: string; archived?: boolean };
    if (!this.skipPrivateCheckForLoopbackTest && meta.private !== true) {
      const msg = `Seguridad: el repositorio ${meta.full_name || this.repo} NO es privado. Se bloqueó la subida para evitar exponer proyectos.`;
      this.lastError = msg;
      throw new Error(msg);
    }
    if (meta.archived === true) {
      const msg = `El repositorio ${meta.full_name || this.repo} está archivado (solo lectura).`;
      this.lastError = msg;
      throw new Error(msg);
    }
    this.repoCheckedAt = Date.now();
  }

  getStatus(): ArtifactAdapterStatus {
    const configured = this.isConfigured();
    const modeLabel = this.isGatewayMode()
      ? `gateway compartido (${this.sharedNamespace}) hacia ${this.repo}@${this.branch}`
      : `repositorio privado dedicado (${this.repo}@${this.branch})`;
    return {
      id: this.id,
      name: this.isGatewayMode()
        ? 'GitHub Private Repo vía Gateway Compartido (Gratuito)'
        : this.name,
      kind: 'github_private',
      configured,
      available: configured && !this.lastError,
      verified: Boolean(this.lastVerifiedAt) && !this.lastError,
      requiresBilling: false,
      lastVerifiedAt: this.lastVerifiedAt,
      detail: !configured
        ? 'REMOTE_BACKUP_NOT_CONFIGURED: Define MINATO_GITHUB_BACKUP_GATEWAY_URL (recomendado para múltiples cuentas) o MINATO_GITHUB_BACKUP_TOKEN junto con MINATO_GITHUB_BACKUP_REPO.'
        : this.lastError
          ? `REMOTE_BACKUP_FAILED: ${this.lastError}`
          : `Configurado hacia ${modeLabel}. Límite: 100 MB/archivo, <1 GB recomendado.`,
    };
  }

  private async decodeExistingRemotePayload(
    payload: {
      content?: string;
      encoding?: string;
      sha?: string;
      size?: number;
    },
    ownerUid?: string
  ): Promise<Buffer | null> {
    if (
      payload.encoding === 'base64' &&
      typeof payload.content === 'string' &&
      payload.content.length > 0
    ) {
      return Buffer.from(payload.content.replace(/\s+/g, ''), 'base64');
    }
    if (payload.size === 0) {
      return Buffer.alloc(0);
    }
    if (payload.sha) {
      const blobRes = await this.githubRequest(
        `/repos/${this.repo}/git/blobs/${encodeURIComponent(payload.sha)}`,
        { headers: { Accept: 'application/vnd.github.raw+json' } },
        ownerUid
      );
      if (blobRes.ok) {
        return Buffer.from(await blobRes.arrayBuffer());
      }
      const detail = await parseGitHubErrorResponse(blobRes);
      throw new Error(
        `GitHub Blob API GET ${payload.sha} falló con HTTP ${blobRes.status}${detail ? `: ${detail}` : ''}.`
      );
    }
    return null;
  }

  private async putFile(
    remotePath: string,
    contentBuf: Buffer,
    commitMessage: string,
    ownerUid?: string,
    options?: {
      expectedSha256?: string;
      allowRepairExisting?: boolean;
    }
  ): Promise<{ skippedIdentical: boolean }> {
    const encodedPath = encodeGitHubPath(remotePath);
    const expectedSha256 =
      options?.expectedSha256 || crypto.createHash('sha256').update(contentBuf).digest('hex');
    const maxAttempts = 4;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let existingSha: string | undefined;
      const getRes = await this.githubRequest(
        `/repos/${this.repo}/contents/${encodedPath}?ref=${encodeURIComponent(this.branch)}`,
        {},
        ownerUid
      );
      if (getRes.ok) {
        const existing = (await getRes.json()) as {
          sha?: string;
          content?: string;
          encoding?: string;
          size?: number;
        };
        existingSha = typeof existing.sha === 'string' && existing.sha.trim() ? existing.sha.trim() : undefined;
        const remoteBuf = await this.decodeExistingRemotePayload(existing, ownerUid);
        if (remoteBuf !== null) {
          const remoteSha256 = crypto.createHash('sha256').update(remoteBuf).digest('hex');
          if (remoteSha256 === expectedSha256 && remoteBuf.length === contentBuf.length) {
            // Idempotent: identical bytes already live at this exact version path.
            return { skippedIdentical: true };
          }
          if (!options?.allowRepairExisting) {
            throw new Error(
              `REMOTE_PATH_CONFLICT (HTTP 409): La ruta remota ${remotePath} ya existe con contenido distinto (sha256 remoto ${remoteSha256.slice(0, 12)} != ${expectedSha256.slice(0, 12)}). No se sobrescribió.`
            );
          }
        }
      } else if (getRes.status !== 404) {
        const detail = await parseGitHubErrorResponse(getRes);
        throw new Error(
          `GitHub API GET ${remotePath} falló con HTTP ${getRes.status}${detail ? `: ${detail}` : ''}.`
        );
      }

      const body: Record<string, unknown> = {
        message: commitMessage,
        content: contentBuf.toString('base64'),
        branch: this.branch,
      };
      if (existingSha) body.sha = existingSha;

      const putRes = await this.githubRequest(
        `/repos/${this.repo}/contents/${encodedPath}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        ownerUid
      );
      if (putRes.ok) {
        return { skippedIdentical: false };
      }

      const errDetail = await parseGitHubErrorResponse(putRes);
      const isConflictOrShaRetryable = putRes.status === 409 || putRes.status === 422;
      if (isConflictOrShaRetryable && attempt + 1 < maxAttempts) {
        const backoffMs = 25 * (attempt + 1) + Math.floor(Math.random() * 20);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }
      throw new Error(
        `GitHub API PUT ${remotePath} falló con HTTP ${putRes.status}${errDetail ? `: ${errDetail}` : ''}.`
      );
    }

    throw new Error(`GitHub API PUT ${remotePath} agotó los reintentos tras conflicto de escritura.`);
  }

  private async getFileBuffer(remotePath: string, ownerUid?: string): Promise<Buffer | null> {
    const encodedPath = encodeGitHubPath(remotePath);
    const res = await this.githubRequest(
      `/repos/${this.repo}/contents/${encodedPath}?ref=${encodeURIComponent(this.branch)}`,
      {},
      ownerUid
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      const detail = await parseGitHubErrorResponse(res);
      throw new Error(
        `GitHub API GET ${remotePath} falló con HTTP ${res.status}${detail ? `: ${detail}` : ''}.`
      );
    }
    const payload = (await res.json()) as {
      content?: string;
      encoding?: string;
      sha?: string;
      size?: number;
    };
    return this.decodeExistingRemotePayload(payload, ownerUid);
  }

  async putManifestAndFiles(
    ownerUid: string,
    manifest: ProjectArtifactManifest,
    sourceDir: string,
    options?: { readFileBuffer?: ArtifactBlobResolver }
  ): Promise<ArtifactStoreWriteResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        adapterId: this.id,
        verified: false,
        versionId: manifest.versionId,
        treeHash: manifest.treeHash,
        storedBlobs: 0,
        reusedBlobs: 0,
        totalBytes: manifest.totalBytes,
        excludedCount: manifest.excludedFiles.length,
        warnings: [],
        error: 'REMOTE_BACKUP_NOT_CONFIGURED: GitHub Private Backup no está configurado.',
      };
    }

    if (!manifest.projectId?.trim() || !manifest.versionId?.trim()) {
      const msg = 'Manifiesto inválido: projectId y versionId son obligatorios e inmutables.';
      this.lastError = msg;
      return {
        ok: false,
        adapterId: this.id,
        verified: false,
        versionId: manifest.versionId || '',
        treeHash: manifest.treeHash || '',
        storedBlobs: 0,
        reusedBlobs: 0,
        totalBytes: manifest.totalBytes,
        excludedCount: manifest.excludedFiles.length,
        warnings: [],
        error: msg,
      };
    }

    const expectedTreeHash = computeTreeHash(manifest.files);
    if (expectedTreeHash !== manifest.treeHash) {
      const msg = `Manifiesto inconsistente para ${manifest.versionId}: treeHash calculado ${expectedTreeHash.slice(0, 12)} no coincide con ${manifest.treeHash.slice(0, 12)}.`;
      this.lastError = msg;
      return {
        ok: false,
        adapterId: this.id,
        verified: false,
        versionId: manifest.versionId,
        treeHash: manifest.treeHash,
        storedBlobs: 0,
        reusedBlobs: 0,
        totalBytes: manifest.totalBytes,
        excludedCount: manifest.excludedFiles.length,
        warnings: [],
        error: msg,
      };
    }

    for (const fileMeta of manifest.files) {
      const normalizedRel = fileMeta.path.split(/[\\/]+/).join('/');
      if (!isSafeRelativeFilePath(normalizedRel) || normalizedRel !== fileMeta.path) {
        const msg = `Ruta de archivo insegura o no normalizada en ${manifest.versionId}: ${fileMeta.path}`;
        this.lastError = msg;
        return {
          ok: false,
          adapterId: this.id,
          verified: false,
          versionId: manifest.versionId,
          treeHash: manifest.treeHash,
          storedBlobs: 0,
          reusedBlobs: 0,
          totalBytes: manifest.totalBytes,
          excludedCount: manifest.excludedFiles.length,
          warnings: [],
          error: msg,
        };
      }
    }

    const lockKey = `${this.apiBaseUrl}::${this.repo.toLowerCase()}@${this.branch}`;
    return withRemoteBranchWriteLock(lockKey, async () => {
      try {
        await this.assertPrivateDedicatedRepo(false, ownerUid);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        return {
          ok: false,
          adapterId: this.id,
          verified: false,
          versionId: manifest.versionId,
          treeHash: manifest.treeHash,
          storedBlobs: 0,
          reusedBlobs: 0,
          totalBytes: manifest.totalBytes,
          excludedCount: manifest.excludedFiles.length,
          warnings: [],
          error: msg,
        };
      }

      const base = this.remoteBasePath(ownerUid, manifest.projectId, manifest.versionId);
      const warnings: string[] = [];
      const GITHUB_MAX_FILE_BYTES = 100 * 1024 * 1024;
      const GITHUB_WARN_FILE_BYTES = 50 * 1024 * 1024;
      const resolvedSource = sourceDir ? path.resolve(sourceDir) : '';
      let storedBlobs = 0;
      let reusedBlobs = 0;

      try {
        // Prevent silently overwriting a different remote version sharing the same versionId.
        const existingRemote = await this.getVersionManifest(
          ownerUid,
          manifest.projectId,
          manifest.versionId
        );
        let skipPaths: Set<string> | null = null;
        let repairPaths = new Set<string>();
        if (existingRemote) {
          if (
            existingRemote.projectId !== manifest.projectId ||
            existingRemote.versionId !== manifest.versionId ||
            existingRemote.treeHash !== manifest.treeHash
          ) {
            const msg = `Conflicto de versión remota: ${manifest.versionId} ya existe con treeHash ${existingRemote.treeHash.slice(0, 12)} (local ${manifest.treeHash.slice(0, 12)}). No se sobrescribió.`;
            this.lastError = msg;
            return {
              ok: false,
              adapterId: this.id,
              verified: false,
              versionId: manifest.versionId,
              treeHash: manifest.treeHash,
              storedBlobs: 0,
              reusedBlobs: 0,
              totalBytes: manifest.totalBytes,
              excludedCount: manifest.excludedFiles.length,
              remotePath: base,
              warnings,
              error: msg,
            };
          }
          // Same immutable treeHash: verify remotely; skip redundant uploads if already complete.
          const existingVerify = await this.verifyVersion(
            ownerUid,
            manifest.projectId,
            manifest.versionId
          );
          if (existingVerify.ok) {
            this.lastError = undefined;
            this.lastVerifiedAt = new Date().toISOString();
            return {
              ok: true,
              adapterId: this.id,
              verified: true,
              versionId: manifest.versionId,
              treeHash: manifest.treeHash,
              storedBlobs: 0,
              reusedBlobs: manifest.files.length,
              totalBytes: manifest.totalBytes,
              excludedCount: manifest.excludedFiles.length,
              remotePath: base,
              warnings,
            };
          }
          repairPaths = new Set(existingVerify.corruptedFiles.map((f) => f.path));
          const needUpload = new Set<string>([...existingVerify.missingFiles, ...repairPaths]);
          skipPaths = new Set(
            manifest.files.map((f) => f.path).filter((p) => !needUpload.has(p))
          );
        }

        for (const fileMeta of manifest.files) {
          if (skipPaths?.has(fileMeta.path)) {
            reusedBlobs += 1;
            continue;
          }
          if (fileMeta.size > GITHUB_MAX_FILE_BYTES) {
            const msg = `Archivo ${fileMeta.path} (${(fileMeta.size / (1024 * 1024)).toFixed(1)} MB) supera el límite gratuito de GitHub (100 MB).`;
            this.lastError = msg;
            return {
              ok: false,
              adapterId: this.id,
              verified: false,
              versionId: manifest.versionId,
              treeHash: manifest.treeHash,
              storedBlobs,
              reusedBlobs,
              totalBytes: manifest.totalBytes,
              excludedCount: manifest.excludedFiles.length,
              warnings,
              error: msg,
            };
          }
          if (fileMeta.size > GITHUB_WARN_FILE_BYTES) {
            warnings.push(`Archivo grande (${fileMeta.path}) supera 50 MB (advertencia de GitHub).`);
          }

          let buf: Buffer | null = null;
          if (options?.readFileBuffer) {
            buf = await options.readFileBuffer(fileMeta);
            if (buf === null) {
              const msg = `Blob CAS no disponible para ${fileMeta.path} (sha256 ${fileMeta.sha256.slice(0, 12)}).`;
              this.lastError = msg;
              return {
                ok: false,
                adapterId: this.id,
                verified: false,
                versionId: manifest.versionId,
                treeHash: manifest.treeHash,
                storedBlobs,
                reusedBlobs,
                totalBytes: manifest.totalBytes,
                excludedCount: manifest.excludedFiles.length,
                warnings,
                error: msg,
              };
            }
          } else {
            const abs = path.resolve(resolvedSource, ...fileMeta.path.split('/'));
            if (!resolvedSource || !isStrictlyInsideDir(abs, resolvedSource) || !fs.existsSync(abs)) {
              const msg = `Archivo fuente no disponible: ${fileMeta.path}`;
              this.lastError = msg;
              return {
                ok: false,
                adapterId: this.id,
                verified: false,
                versionId: manifest.versionId,
                treeHash: manifest.treeHash,
                storedBlobs,
                reusedBlobs,
                totalBytes: manifest.totalBytes,
                excludedCount: manifest.excludedFiles.length,
                warnings,
                error: msg,
              };
            }
            buf = fs.readFileSync(abs);
          }

          const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
          if (actualSha !== fileMeta.sha256 || buf.length !== fileMeta.size) {
            const msg = `Integridad comprometida antes de subir ${fileMeta.path}: SHA-256 esperado ${fileMeta.sha256.slice(0, 12)}, actual ${actualSha.slice(0, 12)}.`;
            this.lastError = msg;
            return {
              ok: false,
              adapterId: this.id,
              verified: false,
              versionId: manifest.versionId,
              treeHash: manifest.treeHash,
              storedBlobs,
              reusedBlobs,
              totalBytes: manifest.totalBytes,
              excludedCount: manifest.excludedFiles.length,
              warnings,
              error: msg,
            };
          }

          const putOutcome = await this.putFile(
            `${base}/files/${fileMeta.path}`,
            buf,
            `backup(${manifest.projectId}): ${manifest.versionId} ${fileMeta.path}`,
            ownerUid,
            {
              expectedSha256: fileMeta.sha256,
              allowRepairExisting: repairPaths.has(fileMeta.path),
            }
          );
          if (putOutcome.skippedIdentical) {
            reusedBlobs += 1;
          } else {
            storedBlobs += 1;
          }
        }

        if (!existingRemote) {
          const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8');
          const manifestSha256 = crypto.createHash('sha256').update(manifestBuf).digest('hex');
          await this.putFile(
            `${base}/manifest.json`,
            manifestBuf,
            `manifest(${manifest.projectId}): ${manifest.versionId} treeHash=${manifest.treeHash.slice(0, 12)}`,
            ownerUid,
            {
              expectedSha256: manifestSha256,
              allowRepairExisting: false,
            }
          );
        }

        // Real read-after-write verification against GitHub
        const remoteVerify = await this.verifyVersion(ownerUid, manifest.projectId, manifest.versionId);
        if (!remoteVerify.ok) {
          this.lastError = `Verificación remota falló tras subida: ${remoteVerify.detail}`;
          return {
            ok: false,
            adapterId: this.id,
            verified: false,
            versionId: manifest.versionId,
            treeHash: manifest.treeHash,
            storedBlobs,
            reusedBlobs,
            totalBytes: manifest.totalBytes,
            excludedCount: manifest.excludedFiles.length,
            remotePath: base,
            warnings,
            error: this.lastError,
          };
        }

        this.lastError = undefined;
        this.lastVerifiedAt = new Date().toISOString();
        return {
          ok: true,
          adapterId: this.id,
          verified: true,
          versionId: manifest.versionId,
          treeHash: manifest.treeHash,
          storedBlobs,
          reusedBlobs,
          totalBytes: manifest.totalBytes,
          excludedCount: manifest.excludedFiles.length,
          remotePath: base,
          warnings,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        return {
          ok: false,
          adapterId: this.id,
          verified: false,
          versionId: manifest.versionId,
          treeHash: manifest.treeHash,
          storedBlobs,
          reusedBlobs,
          totalBytes: manifest.totalBytes,
          excludedCount: manifest.excludedFiles.length,
          remotePath: base,
          warnings,
          error: msg,
        };
      }
    });
  }

  async getVersionManifest(
    ownerUid: string,
    projectId: string,
    versionId: string
  ): Promise<ProjectArtifactManifest | null> {
    if (!this.isConfigured()) return null;
    const remotePath = `${this.remoteBasePath(ownerUid, projectId, versionId)}/manifest.json`;
    const buf = await this.getFileBuffer(remotePath, ownerUid);
    if (!buf) return null;
    const parsed = JSON.parse(buf.toString('utf-8')) as ProjectArtifactManifest;
    // En modo gateway compartido, todas las cuentas autorizadas acceden a los mismos respaldos.
    if (!this.isGatewayMode() && parsed.ownerUid && parsed.ownerUid !== ownerUid) return null;
    return parsed;
  }

  async listBackedUpProjects(
    ownerUid: string,
    options?: { includeDiagnostics?: boolean }
  ): Promise<string[]> {
    if (!this.isConfigured()) return [];
    const namespaceSegment = this.isGatewayMode()
      ? this.sharedNamespace
      : safeOwnerSlug(ownerUid);
    const rootPath = `minato-backups/${namespaceSegment}`;
    const res = await this.githubRequest(
      `/repos/${this.repo}/contents/${encodeGitHubPath(rootPath)}?ref=${encodeURIComponent(this.branch)}`,
      {},
      ownerUid
    );
    if (res.status === 404) return [];
    if (!res.ok) {
      const msg = `No se pudieron listar los proyectos respaldados en GitHub (HTTP ${res.status}).`;
      this.lastError = msg;
      throw new Error(msg);
    }
    const entries = (await res.json()) as Array<{ name: string; type: string }>;
    if (!Array.isArray(entries)) return [];
    return entries
      .filter((e) => {
        if (e.type !== 'dir' || !e.name) return false;
        if (!options?.includeDiagnostics) {
          if (e.name === '_diagnostics' || e.name.startsWith('_e2e_backup_test_')) {
            return false;
          }
        }
        return true;
      })
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  }

  async listProjectVersions(
    ownerUid: string,
    projectId: string
  ): Promise<ProjectArtifactManifest[]> {
    if (!this.isConfigured()) return [];
    const base = this.remoteBasePath(ownerUid, projectId);
    const res = await this.githubRequest(
      `/repos/${this.repo}/contents/${encodeGitHubPath(base)}?ref=${encodeURIComponent(this.branch)}`,
      {},
      ownerUid
    );
    if (res.status === 404) return [];
    if (!res.ok) {
      const msg = `No se pudieron listar versiones remotas de ${projectId} en GitHub (HTTP ${res.status}).`;
      this.lastError = msg;
      throw new Error(msg);
    }
    const entries = (await res.json()) as Array<{ name: string; type: string }>;
    if (!Array.isArray(entries)) return [];
    const manifests: ProjectArtifactManifest[] = [];
    for (const entry of entries) {
      if (entry.type !== 'dir') continue;
      const m = await this.getVersionManifest(ownerUid, projectId, entry.name);
      if (m) manifests.push(m);
    }
    return manifests.sort((a, b) => b.versionNumber - a.versionNumber);
  }

  async verifyVersion(
    ownerUid: string,
    projectId: string,
    versionId: string
  ): Promise<ArtifactVerifyResult> {
    const manifest = await this.getVersionManifest(ownerUid, projectId, versionId);
    if (!manifest) {
      return {
        ok: false,
        status: 'missing',
        expectedTreeHash: '',
        actualTreeHash: '',
        checkedFiles: 0,
        missingFiles: [],
        corruptedFiles: [],
        extraFiles: [],
        detail: 'Manifiesto no encontrado en GitHub Private Repo.',
      };
    }
    const base = this.remoteBasePath(ownerUid, projectId, versionId);
    const missingFiles: string[] = [];
    const corruptedFiles: Array<{ path: string; expectedSha256: string; actualSha256: string }> = [];
    const valid: Array<{ path: string; size: number; sha256: string }> = [];
    for (const fileMeta of manifest.files) {
      const buf = await this.getFileBuffer(`${base}/files/${fileMeta.path}`, ownerUid);
      if (!buf) {
        missingFiles.push(fileMeta.path);
        continue;
      }
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      if (actualSha !== fileMeta.sha256 || buf.length !== fileMeta.size) {
        corruptedFiles.push({
          path: fileMeta.path,
          expectedSha256: fileMeta.sha256,
          actualSha256: actualSha,
        });
      } else {
        valid.push({ path: fileMeta.path, size: buf.length, sha256: actualSha });
      }
    }
    const actualTreeHash = computeTreeHash(valid);
    const ok =
      missingFiles.length === 0 &&
      corruptedFiles.length === 0 &&
      actualTreeHash === manifest.treeHash;
    return {
      ok,
      status: ok ? 'verified' : corruptedFiles.length > 0 ? 'corrupted' : 'partial',
      expectedTreeHash: manifest.treeHash,
      actualTreeHash,
      checkedFiles: manifest.files.length,
      missingFiles,
      corruptedFiles,
      extraFiles: [],
      detail: ok
        ? `Respaldo remoto GitHub verificado (${manifest.files.length} archivo(s)).`
        : `Discrepancia remota en GitHub: ${missingFiles.length} faltante(s), ${corruptedFiles.length} corrupto(s).`,
    };
  }

  async restoreVersionToDir(
    ownerUid: string,
    projectId: string,
    versionId: string,
    targetDir: string,
    options?: { allowOverwriteNewer?: boolean; replaceAll?: boolean }
  ): Promise<ArtifactRestoreResult> {
    const manifest = await this.getVersionManifest(ownerUid, projectId, versionId);
    if (!manifest) {
      return {
        ok: false,
        status: 'SOURCE_MISSING',
        versionId,
        treeHash: '',
        restoredFiles: 0,
        skippedIdentical: 0,
        missingFiles: [],
        corruptedFiles: [],
        conflicts: [],
        detail: 'Versión remota no encontrada en GitHub.',
      };
    }
    const resolvedTarget = path.resolve(targetDir);
    const stagingDir = path.join(
      path.dirname(resolvedTarget),
      `.gh-restore-staging-${crypto.randomUUID().slice(0, 10)}`
    );
    fs.mkdirSync(stagingDir, { recursive: true });
    try {
      const base = this.remoteBasePath(ownerUid, projectId, versionId);
      const missingFiles: string[] = [];
      const corruptedFiles: Array<{ path: string; expectedSha256: string; actualSha256: string }> = [];
      for (const fileMeta of manifest.files) {
        if (!isSafeRelativeFilePath(fileMeta.path)) continue;
        const buf = await this.getFileBuffer(`${base}/files/${fileMeta.path}`, ownerUid);
        if (!buf) {
          missingFiles.push(fileMeta.path);
          continue;
        }
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        if (sha !== fileMeta.sha256 || buf.length !== fileMeta.size) {
          corruptedFiles.push({
            path: fileMeta.path,
            expectedSha256: fileMeta.sha256,
            actualSha256: sha,
          });
          continue;
        }
        const stagedPath = path.resolve(stagingDir, ...fileMeta.path.split('/'));
        if (isStrictlyInsideDir(stagedPath, stagingDir)) {
          writeFileAtomicSync(stagedPath, buf);
        }
      }
      if (missingFiles.length > 0 || corruptedFiles.length > 0) {
        return {
          ok: false,
          status: 'INTEGRITY_FAILED',
          versionId,
          treeHash: manifest.treeHash,
          restoredFiles: 0,
          skippedIdentical: 0,
          missingFiles,
          corruptedFiles,
          conflicts: [],
          detail: 'Respaldo remoto incompleto o corrupto; restauración abortada sin modificar archivos.',
        };
      }
      fs.mkdirSync(resolvedTarget, { recursive: true });
      let restoredFiles = 0;
      let skippedIdentical = 0;
      const conflicts: Array<{ path: string; reason: 'local_file_newer' | 'unsafe_path' }> = [];
      const snapMs = Date.parse(manifest.createdAt) || 0;
      const allowOverwriteNewer = Boolean(options?.allowOverwriteNewer || options?.replaceAll);
      for (const fileMeta of manifest.files) {
        if (!isSafeRelativeFilePath(fileMeta.path)) {
          conflicts.push({ path: fileMeta.path, reason: 'unsafe_path' });
          continue;
        }
        const src = path.resolve(stagingDir, ...fileMeta.path.split('/'));
        const dst = path.resolve(resolvedTarget, ...fileMeta.path.split('/'));
        if (!isStrictlyInsideDir(dst, resolvedTarget)) {
          conflicts.push({ path: fileMeta.path, reason: 'unsafe_path' });
          continue;
        }
        if (fs.existsSync(dst) && fs.statSync(dst).isFile()) {
          const curSha = computeFileSha256ChunkedSync(dst);
          if (curSha === fileMeta.sha256) {
            skippedIdentical += 1;
            continue;
          }
          if (!allowOverwriteNewer && fs.statSync(dst).mtimeMs > snapMs) {
            conflicts.push({ path: fileMeta.path, reason: 'local_file_newer' });
            continue;
          }
        }
        copyFileAtomicSync(src, dst);
        restoredFiles += 1;
      }
      if (Array.isArray(manifest.directories)) {
        for (const relDir of manifest.directories) {
          if (!isSafeRelativeFilePath(relDir)) continue;
          const destDir = path.resolve(resolvedTarget, ...relDir.split('/'));
          if (isStrictlyInsideDir(destDir, resolvedTarget)) {
            fs.mkdirSync(destDir, { recursive: true });
          }
        }
      }
      if (conflicts.length === 0) {
        this.lastError = undefined;
        this.lastRecoveredAt = new Date().toISOString();
      }
      return {
        ok: true,
        status: conflicts.length > 0 ? 'LOCAL_ONLY' : 'RECOVERED_VERIFIED',
        versionId,
        treeHash: manifest.treeHash,
        restoredFiles,
        skippedIdentical,
        missingFiles: [],
        corruptedFiles: [],
        conflicts,
        detail: `Restauración remota desde GitHub verificada (${restoredFiles} archivo(s)).`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      return {
        ok: false,
        status: 'SOURCE_MISSING',
        versionId,
        treeHash: manifest.treeHash,
        restoredFiles: 0,
        skippedIdentical: 0,
        missingFiles: [],
        corruptedFiles: [],
        conflicts: [],
        detail: `REMOTE_BACKUP_FAILED: ${msg}`,
      };
    } finally {
      try {
        if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  async readVersionFileBuffer(
    ownerUid: string,
    projectId: string,
    versionId: string,
    relPath: string
  ): Promise<Buffer | null> {
    if (!this.isConfigured() || !isSafeRelativeFilePath(relPath)) return null;
    const base = this.remoteBasePath(ownerUid, projectId, versionId);
    return this.getFileBuffer(`${base}/files/${relPath.split(/[\\/]+/).join('/')}`, ownerUid);
  }

  async deleteProjectArtifacts(): Promise<{ deletedVersions: number }> {
    // Non-destructive by default for remote backups; manual deletion required in GitHub UI.
    return { deletedVersions: 0 };
  }
}
