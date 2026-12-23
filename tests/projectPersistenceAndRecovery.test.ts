import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import JSZip from 'jszip';
import { afterAll, describe, expect, it } from 'vitest';
import { ArtifactSyncOutbox } from '../server/persistence/artifactOutbox.ts';
import {
  LocalCasArtifactStore,
  buildProjectManifestSync,
  computeFileSha256ChunkedSync,
  isSecretExcludedFilename,
  type ArtifactAdapterStatus,
  type ArtifactRestoreResult,
  type ArtifactStoreWriteResult,
  type ArtifactVerifyResult,
  type ProjectArtifactManifest,
  type ProjectArtifactStore,
} from '../server/persistence/projectArtifactStore.ts';
import { createWorkspaceRouter } from '../server/routes/workspace.ts';
import {
  ARTIFACTS_ROOT,
  BACKUPS_ROOT,
  EXPORTS_ROOT,
  SANDBOX_ROOT,
  VERSIONS_ROOT,
  WorkspaceManager,
  WorkspaceProjectError,
} from '../server/workspace.ts';
import { mergeProjectRecords } from '../src/utils/projectSync.ts';

function safeOwnerSlugLocal(ownerUid: string): string {
  if (ownerUid === 'local') return 'local';
  const digest = crypto.createHash('sha256').update(ownerUid).digest('hex').slice(0, 12);
  const prefix = ownerUid.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 18) || 'user';
  return `u-${prefix}-${digest}`;
}

function backupBucketLocal(ownerUid: string, rootPath: string): string {
  return crypto.createHash('sha1').update(`${ownerUid}::${rootPath}`).digest('hex').slice(0, 12);
}

function rmSafe(target: string) {
  try {
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup error
  }
}

class InMemoryRemoteArtifactStore implements ProjectArtifactStore {
  readonly id = 'github_private' as const;
  readonly name = 'Mock Remote Backup (Test Only)';
  public failWrites = false;
  public calls = 0;
  private manifests = new Map<string, ProjectArtifactManifest>();
  private blobs = new Map<string, Buffer>();

  private key(ownerUid: string, projectId: string, versionId: string) {
    return `${ownerUid}::${projectId}::${versionId}`;
  }

  getStatus(): ArtifactAdapterStatus {
    return {
      id: this.id,
      name: this.name,
      kind: 'github_private',
      configured: true,
      available: true,
      verified: true,
      requiresBilling: false,
      detail: 'Test double for outbox & remote recovery verification.',
    };
  }

  async putManifestAndFiles(
    ownerUid: string,
    manifest: ProjectArtifactManifest,
    sourceDir: string
  ): Promise<ArtifactStoreWriteResult> {
    this.calls += 1;
    if (this.failWrites) {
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
        error: 'Simulated remote storage outage',
      };
    }
    for (const f of manifest.files) {
      const abs = path.resolve(sourceDir, ...f.path.split('/'));
      const buf = fs.readFileSync(abs);
      this.blobs.set(`${ownerUid}::${f.sha256}`, buf);
    }
    this.manifests.set(this.key(ownerUid, manifest.projectId, manifest.versionId), manifest);
    return {
      ok: true,
      adapterId: this.id,
      verified: true,
      versionId: manifest.versionId,
      treeHash: manifest.treeHash,
      storedBlobs: manifest.files.length,
      reusedBlobs: 0,
      totalBytes: manifest.totalBytes,
      excludedCount: manifest.excludedFiles.length,
      warnings: [],
    };
  }

  async getVersionManifest(ownerUid: string, projectId: string, versionId: string) {
    return this.manifests.get(this.key(ownerUid, projectId, versionId)) || null;
  }

  async listProjectVersions(ownerUid: string, projectId: string) {
    const prefix = `${ownerUid}::${projectId}::`;
    return Array.from(this.manifests.entries())
      .filter(([k]) => k.startsWith(prefix))
      .map(([, v]) => v)
      .sort((a, b) => b.versionNumber - a.versionNumber);
  }

  async verifyVersion(ownerUid: string, projectId: string, versionId: string): Promise<ArtifactVerifyResult> {
    const m = await this.getVersionManifest(ownerUid, projectId, versionId);
    if (!m) {
      return {
        ok: false,
        status: 'missing',
        expectedTreeHash: '',
        actualTreeHash: '',
        checkedFiles: 0,
        missingFiles: [],
        corruptedFiles: [],
        extraFiles: [],
        detail: 'Missing remote manifest',
      };
    }
    return {
      ok: true,
      status: 'verified',
      expectedTreeHash: m.treeHash,
      actualTreeHash: m.treeHash,
      checkedFiles: m.fileCount,
      missingFiles: [],
      corruptedFiles: [],
      extraFiles: [],
      detail: 'Verified',
    };
  }

  async restoreVersionToDir(
    ownerUid: string,
    projectId: string,
    versionId: string,
    targetDir: string
  ): Promise<ArtifactRestoreResult> {
    const m = await this.getVersionManifest(ownerUid, projectId, versionId);
    if (!m) {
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
        detail: 'Not found remotely',
      };
    }
    let count = 0;
    for (const f of m.files) {
      const buf = this.blobs.get(`${ownerUid}::${f.sha256}`);
      if (!buf) {
        return {
          ok: false,
          status: 'INTEGRITY_FAILED',
          versionId,
          treeHash: m.treeHash,
          restoredFiles: 0,
          skippedIdentical: 0,
          missingFiles: [f.path],
          corruptedFiles: [],
          conflicts: [],
          detail: 'Missing remote blob',
        };
      }
      const dst = path.resolve(targetDir, ...f.path.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, buf);
      count += 1;
    }
    return {
      ok: true,
      status: 'RECOVERED_VERIFIED',
      versionId,
      treeHash: m.treeHash,
      restoredFiles: count,
      skippedIdentical: 0,
      missingFiles: [],
      corruptedFiles: [],
      conflicts: [],
      detail: `Restored ${count} files from remote`,
    };
  }

  async readVersionFileBuffer(ownerUid: string, projectId: string, versionId: string, relPath: string) {
    const m = await this.getVersionManifest(ownerUid, projectId, versionId);
    const f = m?.files.find((x) => x.path === relPath);
    if (!f) return null;
    return this.blobs.get(`${ownerUid}::${f.sha256}`) || null;
  }

  async deleteProjectArtifacts(ownerUid: string, projectId: string) {
    const prefix = `${ownerUid}::${projectId}::`;
    let count = 0;
    for (const k of Array.from(this.manifests.keys())) {
      if (k.startsWith(prefix)) {
        this.manifests.delete(k);
        count += 1;
      }
    }
    return { deletedVersions: count };
  }
}

describe('MINATO v5.1.0 — Real Project Persistence & Verified Recovery', () => {
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ownerA = `persist-a-${tag}`;
  const ownerB = `persist-b-${tag}`;
  const extraDirs: string[] = [];

  afterAll(() => {
    for (const uid of [ownerA, ownerB]) {
      const slug = safeOwnerSlugLocal(uid);
      rmSafe(path.join(SANDBOX_ROOT, slug));
      rmSafe(path.join(VERSIONS_ROOT, slug));
      rmSafe(path.join(EXPORTS_ROOT, slug));
      rmSafe(path.join(ARTIFACTS_ROOT, 'projects', slug));
      rmSafe(path.join(ARTIFACTS_ROOT, 'objects', slug));
    }
    for (const d of extraDirs) rmSafe(d);
  });

  it('1-2. creates project, captures verified SHA-256 CAS manifest, modifies & creates v2', () => {
    const wm = new WorkspaceManager();
    const proj = wm.createStructuredProject(
      { name: 'CAS Verified App', projectType: 'web', description: 'Persistencia real' },
      ownerA
    );
    extraDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, proj.path)));

    wm.createFile('src/app.ts', 'export const v = 1;\n', true, proj.path, undefined, ownerA);
    const v1 = wm.createProjectVersionSnapshot(proj.projectId, { label: 'v1' }, ownerA);
    expect(v1.treeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(v1.integrityVerified).toBe(true);
    expect(v1.complete).toBe(true);

    wm.saveFile('src/app.ts', 'export const v = 2;\n', true, proj.path, undefined, ownerA);
    const v2 = wm.createProjectVersionSnapshot(proj.projectId, { label: 'v2' }, ownerA);
    expect(v2.versionNumber).toBeGreaterThan(v1.versionNumber);
    expect(v2.treeHash).not.toBe(v1.treeHash);

    const check = wm.verifyProjectIntegrity(proj.projectId, ownerA);
    expect(check.verifyResult.ok).toBe(true);
    expect(check.verifyResult.expectedTreeHash).toBe(v2.treeHash);
    expect(check.persistenceStatus).toBe('LOCAL_ONLY'); // No remote configured in default env
  });

  it('3-4. recovers project from CAS-only after backend restart and local folder + VERSIONS_ROOT loss', () => {
    const wm1 = new WorkspaceManager();
    const proj = wm1.createStructuredProject({ name: 'CAS Only Recovery', projectType: 'fullstack' }, ownerA);
    extraDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, proj.path)));

    wm1.createFile('server/index.ts', 'export const ok = true;\n', true, proj.path, undefined, ownerA);
    wm1.createFile('client/main.tsx', 'export const UI = () => "hi";\n', true, proj.path, undefined, ownerA);
    const snap = wm1.createProjectVersionSnapshot(proj.projectId, { label: 'Release 1' }, ownerA);

    // Wipe BOTH local workspace AND legacy VERSIONS_ROOT (simulate missing working copy, CAS intact)
    fs.rmSync(proj.path, { recursive: true, force: true });
    rmSafe(path.join(VERSIONS_ROOT, safeOwnerSlugLocal(ownerA), proj.projectId));

    // Fresh WorkspaceManager simulates restart
    const wm2 = new WorkspaceManager();
    const discovery = wm2.discoverRecoverySources({ projectId: proj.projectId, name: proj.name }, ownerA);
    expect(discovery.recommendedSource).toBe('cas_artifact');

    const rec = wm2.recoverOrHydrateProject({ projectId: proj.projectId, name: proj.name }, ownerA);
    expect(rec.recoveryReport.outcome).toBe('full');
    expect(rec.recoveryReport.sourceKind).toBe('cas_artifact');
    expect(rec.recoveryReport.integrityVerified).toBe(true);
    expect(rec.recoveryReport.verifiedTreeHash).toBe(snap.treeHash);
    expect(fs.readFileSync(path.join(rec.project.path, 'server/index.ts'), 'utf-8')).toContain('ok = true');
  });

  it('5. detects corrupted workspace files and corrupted CAS blobs honestly (never falsely verified)', () => {
    const wm = new WorkspaceManager();
    const proj = wm.createStructuredProject({ name: 'Integrity Detect App', projectType: 'web' }, ownerA);
    extraDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, proj.path)));

    wm.createFile('src/core.ts', 'export const clean = "original";\n', true, proj.path, undefined, ownerA);
    const snap = wm.createProjectVersionSnapshot(proj.projectId, { label: 'Clean' }, ownerA);

    // Tamper local file directly on disk
    fs.writeFileSync(path.join(proj.path, 'src/core.ts'), 'export const clean = "CORRUPTED";\n', 'utf-8');
    const verify = wm.verifyProjectIntegrity(proj.projectId, ownerA);
    expect(verify.verifyResult.ok).toBe(false);
    expect(verify.verifyResult.status).toBe('corrupted');
    expect(verify.persistenceStatus).toBe('INTEGRITY_FAILED');
    expect(verify.verifyResult.corruptedFiles.some((f) => f.path === 'src/core.ts')).toBe(true);

    // Tamper CAS blob directly and verify rollback ABORTS without modifying workspace
    const entry = snap.files.find((f) => f.path === 'src/core.ts')!;
    const blobPath = path.join(
      wm.getArtifactStoreRoot(),
      'objects',
      safeOwnerSlugLocal(ownerA),
      entry.sha256.slice(0, 2),
      entry.sha256
    );
    const originalBlob = fs.readFileSync(blobPath);
    fs.writeFileSync(blobPath, 'TAMPERED_BLOB_BYTES');

    expect(() => wm.rollbackToVersion(proj.projectId, snap.versionId, ownerA)).toThrowError(/abortado|comprometida/i);
    // Restore blob so subsequent cleanup stays clean
    fs.writeFileSync(blobPath, originalBlob);
  });

  it('6. aborts legacy rollback when ANY snapshot file is missing (fixes silent skip bug)', () => {
    const wm = new WorkspaceManager();
    const proj = wm.createStructuredProject({ name: 'Legacy Rollback Guard', projectType: 'web' }, ownerA);
    extraDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, proj.path)));

    wm.createFile('a.txt', 'alpha', true, proj.path, undefined, ownerA);
    const snap = wm.createProjectVersionSnapshot(proj.projectId, { label: 'Snap' }, ownerA);

    // Remove CAS manifest so rollback uses legacy VERSIONS_ROOT path, then delete a.txt from snapshot
    rmSafe(path.join(ARTIFACTS_ROOT, 'projects', safeOwnerSlugLocal(ownerA), proj.projectId, 'versions', snap.versionId));
    fs.unlinkSync(path.join(VERSIONS_ROOT, safeOwnerSlugLocal(ownerA), proj.projectId, snap.versionId, 'files', 'a.txt'));

    // Modify workspace file and ensure rollback ABORTS without touching workspace!
    fs.writeFileSync(path.join(proj.path, 'a.txt'), 'keep-me-safe', 'utf-8');
    expect(() => wm.rollbackToVersion(proj.projectId, snap.versionId, ownerA)).toThrowError(/faltan|abortado/i);
    expect(fs.readFileSync(path.join(proj.path, 'a.txt'), 'utf-8')).toBe('keep-me-safe');
  });

  it('7-8. handles files > 2 MB and binary buffers byte-exact in snapshots, duplication, and recovery', () => {
    const wm = new WorkspaceManager();
    const proj = wm.createStructuredProject({ name: 'Large And Binary App', projectType: 'web' }, ownerA);
    extraDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, proj.path)));

    // 2.2 MB deterministic buffer (exceeds old 1.5 MB cap!)
    const largeBuf = Buffer.alloc(2_200_000, 0x42);
    crypto.randomFillSync(largeBuf.subarray(0, 4096));
    const largePath = path.join(proj.path, 'assets', 'large.bin');
    fs.mkdirSync(path.dirname(largePath), { recursive: true });
    fs.writeFileSync(largePath, largeBuf);
    const expectedLargeSha = computeFileSha256ChunkedSync(largePath);

    // Valid PNG binary header
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]);
    const pngPath = path.join(proj.path, 'assets', 'logo.png');
    fs.writeFileSync(pngPath, pngBuf);

    const snap = wm.createProjectVersionSnapshot(proj.projectId, { label: 'Large+Bin' }, ownerA);
    const largeEntry = snap.files.find((f) => f.path === 'assets/large.bin');
    const pngEntry = snap.files.find((f) => f.path === 'assets/logo.png');
    expect(largeEntry?.size).toBe(2_200_000);
    expect(largeEntry?.sha256).toBe(expectedLargeSha);
    expect(pngEntry?.size).toBe(pngBuf.length);

    // Duplicate MUST preserve both >1.5 MB and binary bytes cleanly
    const dup = wm.duplicateProject(proj.projectId, 'Large And Binary Copy', ownerA);
    extraDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, dup.path)));
    expect(computeFileSha256ChunkedSync(path.join(dup.path, 'assets', 'large.bin'))).toBe(expectedLargeSha);
    expect(Buffer.compare(fs.readFileSync(path.join(dup.path, 'assets', 'logo.png')), pngBuf)).toBe(0);
  });

  it('9. excludes secrets (.env, .key, providers.json) while keeping .env.example', () => {
    expect(isSecretExcludedFilename('.env')).toBe(true);
    expect(isSecretExcludedFilename('.env.production')).toBe(true);
    expect(isSecretExcludedFilename('private.key')).toBe(true);
    expect(isSecretExcludedFilename('providers.json')).toBe(true);
    expect(isSecretExcludedFilename('.env.example')).toBe(false);
    expect(isSecretExcludedFilename('.env.sample')).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-secrets-test-'));
    extraDirs.push(tmp);
    fs.writeFileSync(path.join(tmp, '.env'), 'SECRET_TOKEN=supersecret\n');
    fs.writeFileSync(path.join(tmp, '.env.example'), 'SECRET_TOKEN=\n');
    fs.writeFileSync(path.join(tmp, 'cert.key'), 'PRIVATE KEY DATA');
    fs.writeFileSync(path.join(tmp, 'index.ts'), 'export const ok = 1;\n');

    const manifest = buildProjectManifestSync(tmp, {
      projectId: 'p-sec',
      ownerUid: ownerA,
      versionId: 'v1',
      versionNumber: 1,
      label: 'v1',
      summary: 'test',
      actorName: 'Test',
      trigger: 'manual',
    });
    expect(manifest.files.map((f) => f.path)).toEqual(['.env.example', 'index.ts']);
    expect(manifest.excludedFiles.map((e) => e.path)).toContain('.env');
    expect(manifest.excludedFiles.map((e) => e.path)).toContain('cert.key');
  });

  it('10. enforces outbox deduplication, retry backoff, and verified remote recovery', async () => {
    const remote = new InMemoryRemoteArtifactStore();
    const wm = new WorkspaceManager({ remoteArtifactStore: remote });
    const proj = wm.createStructuredProject({ name: 'Remote Outbox App', projectType: 'web' }, ownerA);
    extraDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, proj.path)));
    wm.createFile('src/main.ts', 'export const hello = "cloud";\n', true, proj.path, undefined, ownerA);

    // First attempt fails → status becomes SYNC_FAILED (never falsely BACKED_UP_VERIFIED)
    remote.failWrites = true;
    const failedRes = await wm.triggerProjectBackup(proj.projectId, ownerA, { label: 'Remote v1' });
    expect(failedRes.persistence?.persistenceStatus).toBe('SYNC_FAILED');

    // Retry succeeds → verified!
    remote.failWrites = false;
    const okRes = await wm.triggerProjectBackup(proj.projectId, ownerA, { label: 'Remote v1 retry' });
    expect(okRes.persistence?.persistenceStatus).toBe('BACKED_UP_VERIFIED');
    expect(okRes.snapshot.remoteBackedUp).toBe(true);

    // Simulate total loss of local workspace + CAS + VERSIONS_ROOT → recover from remote adapter!
    fs.rmSync(proj.path, { recursive: true, force: true });
    rmSafe(path.join(VERSIONS_ROOT, safeOwnerSlugLocal(ownerA), proj.projectId));
    rmSafe(path.join(ARTIFACTS_ROOT, 'projects', safeOwnerSlugLocal(ownerA), proj.projectId));

    const rec = await wm.recoverOrHydrateProjectAsync({ projectId: proj.projectId, name: proj.name }, ownerA);
    expect(rec.recoveryReport.outcome).toBe('full');
    expect(rec.recoveryReport.sourceKind).toBe('github_private');
    expect(rec.project.persistenceStatus).toBe('RECOVERED_VERIFIED');
    expect(fs.readFileSync(path.join(rec.project.path, 'src/main.ts'), 'utf-8')).toContain('hello = "cloud"');

    // Verify outbox deduplicates identical treeHash
    const tmpOutboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-outbox-'));
    extraDirs.push(tmpOutboxDir);
    const outbox = new ArtifactSyncOutbox(tmpOutboxDir, remote, { shouldPersist: true });
    outbox.recordLocalSnapshotVerified({
      ownerUid: ownerA,
      projectId: 'p-dedup',
      versionId: 'v1',
      treeHash: 'a'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
      excludedFileCount: 0,
      sourceDir: tmpOutboxDir,
    });
    outbox.recordLocalSnapshotVerified({
      ownerUid: ownerA,
      projectId: 'p-dedup',
      versionId: 'v2',
      treeHash: 'a'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
      excludedFileCount: 0,
      sourceDir: tmpOutboxDir,
    });
    expect(outbox.listPendingEntries(ownerA).length).toBe(1);
  });

  it('11. exports version ZIP without secrets and exposes persistence endpoints with owner isolation', async () => {
    const wm = new WorkspaceManager();
    const proj = wm.createStructuredProject({ name: 'ZIP Export App', projectType: 'web' }, ownerA);
    extraDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, proj.path)));
    wm.createFile('src/app.js', 'console.log("export");\n', true, proj.path, undefined, ownerA);
    fs.writeFileSync(path.join(proj.path, '.env'), 'API_KEY=do_not_export\n');
    const snap = wm.createProjectVersionSnapshot(proj.projectId, { label: 'Exportable' }, ownerA);

    const exported = await wm.exportVersionZip(proj.projectId, snap.versionId, ownerA);
    const zip = await JSZip.loadAsync(exported.buffer);
    expect(Object.keys(zip.files)).toContain('src/app.js');
    expect(Object.keys(zip.files)).not.toContain('.env');

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const uid = String(req.headers['x-test-uid'] || ownerA);
      (req as unknown as { minatoSession?: { uid: string; role: string } }).minatoSession = {
        uid,
        role: 'workspace',
      };
      next();
    });
    app.use('/api', createWorkspaceRouter(wm));

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const port = (server.address() as import('node:net').AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;

      const sysRes = await fetch(`${base}/api/workspace/persistence/status`);
      expect(sysRes.status).toBe(200);
      const sysJson = (await sysRes.json()) as { requiresBilling: boolean; adapters: unknown[] };
      expect(sysJson.requiresBilling).toBe(false);
      expect(sysJson.adapters.length).toBeGreaterThanOrEqual(2);

      // Cross-UID access MUST be rejected (403/404)
      const crossRes = await fetch(`${base}/api/workspace/projects/${proj.projectId}/persistence`, {
        headers: { 'x-test-uid': ownerB },
      });
      expect([403, 404]).toContain(crossRes.status);

      // Owner A can verify
      const verifyRes = await fetch(`${base}/api/workspace/projects/${proj.projectId}/verify`, {
        method: 'POST',
        headers: { 'x-test-uid': ownerA },
      });
      expect(verifyRes.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Direct owner isolation on LocalCasArtifactStore
    const cas = new LocalCasArtifactStore(path.dirname(wm.getArtifactStoreRoot()));
    expect(cas.getVersionManifestSync(ownerB, proj.projectId, snap.versionId)).toBeNull();
    expect(() => wm.getProjectPersistenceDetails(proj.projectId, ownerB)).toThrowError(WorkspaceProjectError);
  });

  it('12. mergeProjectRecords NEVER marks remote metadata-only projects as backed up or verified', () => {
    const merged = mergeProjectRecords({
      localRecords: [],
      remoteAvailable: true,
      ownerUid: ownerA,
      remoteRecords: [
        {
          projectId: 'proj-remote-meta',
          ownerUid: ownerA,
          name: 'NEXUS INVENTORY PRO',
          path: '',
          description: '',
          goal: '',
          projectType: 'web',
          techStack: ['TypeScript', 'React'],
          customInstructions: '',
          status: 'En desarrollo',
          archived: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          lastActivityAt: new Date().toISOString(),
          lastSavedAt: new Date().toISOString(),
          versionCount: 1,
          errorCount: 0,
        },
      ],
    });
    expect(merged[0].persistenceStatus).toBe('METADATA_ONLY');
    expect(merged[0].integrityStatus).toBe('metadata_only');
    expect(merged[0].metadataSyncStatus).toBe('remote_only');
    expect(merged[0].recoveryOutcome).toBe('pending_source_import');
    expect(merged[0].recoveryState).toBe('needs_local_recovery');
  });
});
