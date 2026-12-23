import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  handleGatewayRequest,
  type GatewayEnv,
} from '../cloudflare/minato-backup-gateway/src/index.ts';
import { ArtifactSyncOutbox } from '../server/persistence/artifactOutbox.ts';
import {
  DEFAULT_BACKUP_BRANCH,
  DEFAULT_BACKUP_REPO,
  DEFAULT_BACKUP_SHARED_NAMESPACE,
} from '../server/persistence/gatewayConfig.ts';
import {
  GitHubArtifactStore,
  LocalCasArtifactStore,
  buildProjectManifestSync,
  computeFileSha256ChunkedSync,
} from '../server/persistence/projectArtifactStore.ts';
import {
  ARTIFACTS_ROOT,
  BACKUPS_ROOT,
  EXPORTS_ROOT,
  SANDBOX_ROOT,
  VERSIONS_ROOT,
  WorkspaceManager,
} from '../server/workspace.ts';
import { mergeProjectRecords } from '../src/utils/projectSync.ts';

const FIREBASE_PROJECT_ID = 'gentle-scout-bc43l';
const BACKUP_REPO = DEFAULT_BACKUP_REPO;
const KID = 'universal-autobackup-kid';

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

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

function makeRs256KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const jwk = publicKey.export({ format: 'jwk' }) as {
    kty: string;
    n: string;
    e: string;
  };
  return {
    privateKey,
    jwk: { ...jwk, kid: KID, alg: 'RS256', use: 'sig' },
  };
}

function signTestJwt(privateKey: crypto.KeyObject, ownerUid: string, email = 'owner@example.com'): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      aud: FIREBASE_PROJECT_ID,
      iss: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
      sub: ownerUid,
      email,
      email_verified: true,
      iat: now - 10,
      auth_time: now - 10,
      exp: now + 3600,
    })
  ).toString('base64url');
  const sig = crypto
    .sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey)
    .toString('base64url');
  return `${header}.${payload}.${sig}`;
}

function createInProcessGateway(
  allowedEmail: string,
  jwk: { kty: string; n: string; e: string; kid: string; alg: string; use: string }
) {
  const files = new Map<string, Buffer>();
  let failPutStatus: number | null = null;

  const env: GatewayEnv = {
    GITHUB_BACKUP_TOKEN: 'ghp_mock_secret_only',
    GITHUB_BACKUP_REPO: BACKUP_REPO,
    GITHUB_BACKUP_BRANCH: DEFAULT_BACKUP_BRANCH,
    FIREBASE_PROJECT_ID,
    ALLOWED_EMAILS: allowedEmail,
    SHARED_NAMESPACE: DEFAULT_BACKUP_SHARED_NAMESPACE,
  };

  const mockGitHub: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const parts = url.pathname.split('/').filter(Boolean);

    if (parts.length === 3 && req.method === 'GET') {
      return new Response(
        JSON.stringify({ full_name: BACKUP_REPO, private: true, archived: false }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (parts[3] === 'contents') {
      const targetPath = parts.slice(4).map(decodeURIComponent).join('/');
      if (req.method === 'PUT') {
        if (failPutStatus !== null) {
          return new Response(JSON.stringify({ message: 'Transient remote outage' }), {
            status: failPutStatus,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const body = (await req.json()) as { content: string };
        files.set(targetPath, Buffer.from(body.content, 'base64'));
        return new Response(JSON.stringify({ content: { path: targetPath } }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (req.method === 'GET') {
        const exact = files.get(targetPath);
        if (exact) {
          return new Response(
            JSON.stringify({
              encoding: 'base64',
              size: exact.length,
              sha: crypto.createHash('sha1').update(exact).digest('hex'),
              content: exact.toString('base64'),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        const prefix = targetPath.endsWith('/') ? targetPath : `${targetPath}/`;
        const childNames = new Set<string>();
        const entries: Array<{ name: string; type: 'dir' | 'file' }> = [];
        for (const key of files.keys()) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          const slash = rest.indexOf('/');
          const name = slash >= 0 ? rest.slice(0, slash) : rest;
          if (!name || childNames.has(name)) continue;
          childNames.add(name);
          entries.push({ name, type: slash >= 0 ? 'dir' : 'file' });
        }
        if (entries.length > 0) {
          return new Response(JSON.stringify(entries), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
    }

    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  };

  const fetchFn: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handleGatewayRequest(req, env, {
      fetchFn: mockGitHub,
      jwksOverride: [jwk],
    });
  };

  return {
    fetchFn,
    files,
    setFailPutStatus: (status: number | null) => {
      failPutStatus = status;
    },
  };
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5000,
  stepMs = 40
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(await predicate());
}

describe('Universal & Permanent Autobackup (creation -> mutations -> wipe -> GitHub recovery -> execution)', () => {
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ownerA = `auto-a-${tag}`;
  const ownerB = `auto-b-${tag}`;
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

  it('automatically backs up project creation, empty folders, code, binaries, edits, deletions, survives local wipe, recovers & executes, and supports remote rollback', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, ownerA, 'owner@example.com');
    const gw = createInProcessGateway('owner@example.com', jwk);

    const remote = new GitHubArtifactStore({
      repo: BACKUP_REPO,
      branch: DEFAULT_BACKUP_BRANCH,
      gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
      sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
      authTokenProvider: () => jwt,
      fetchFn: gw.fetchFn,
    });

    const wm = new WorkspaceManager({ remoteArtifactStore: remote });

    // 1. Create project -> first snapshot & remote auto-backup happen automatically (no manual button)
    const proj = wm.createStructuredProject(
      {
        name: 'Universal Autobackup App',
        projectType: 'script',
        description: 'Proyecto con respaldo automático completo',
      },
      ownerA
    );
    extraDirs.push(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, proj.path)));

    const initialSynced = await waitForCondition(() => {
      const rec = wm.getProjectRecord(proj.projectId, ownerA);
      return Boolean(rec?.persistenceStatus === 'BACKED_UP_VERIFIED' && rec?.lastRemoteVersionId);
    });
    expect(initialSynced).toBe(true);

    const recAfterCreate = wm.getProjectRecord(proj.projectId, ownerA)!;
    expect(recAfterCreate.lastRemoteBackupAt).toBeTruthy();
    expect(recAfterCreate.lastRemoteVersionId).toBeTruthy();

    // 2. Add nested empty folder, binary PNG, config JSON, and executable Node entrypoint WITHOUT manual snapshot calls
    wm.createFolder('empty-dir/nested', true, proj.path, undefined, ownerA);
    wm.saveBinaryFile('assets/logo.png', SAMPLE_PNG, true, proj.path, undefined, ownerA);
    wm.createFile(
      'config/app-config.json',
      JSON.stringify({ featureFlag: true, env: 'prod' }, null, 2),
      true,
      proj.path,
      undefined,
      ownerA
    );
    wm.createFile(
      'src/runner.mjs',
      `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url));
const png = fs.readFileSync(path.join(dir, '../assets/logo.png'));
console.log(JSON.stringify({ stage: 'v2-with-config', pngBytes: png.length }));
`,
      true,
      proj.path,
      undefined,
      ownerA
    );

    const afterAdditionsVersionCount = await waitForCondition(() => {
      const vers = wm.listProjectVersions(proj.projectId, ownerA);
      const rec = wm.getProjectRecord(proj.projectId, ownerA);
      return (
        vers.length >= 2 &&
        rec?.persistenceStatus === 'BACKED_UP_VERIFIED' &&
        rec?.lastRemoteVersionId === vers[0].versionId
      );
    }, 6000);
    expect(afterAdditionsVersionCount).toBe(true);

    const v2Snapshot = wm.listProjectVersions(proj.projectId, ownerA)[0];
    expect(v2Snapshot.directories).toContain('empty-dir/nested');
    expect(v2Snapshot.files.some((f) => f.path === 'assets/logo.png')).toBe(true);
    expect(v2Snapshot.files.some((f) => f.path === 'config/app-config.json')).toBe(true);

    // 3. Modify runner.mjs and DELETE config/app-config.json -> verify auto-backup records a consistent deletion version
    wm.saveFile(
      'src/runner.mjs',
      `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url));
const png = fs.readFileSync(path.join(dir, '../assets/logo.png'));
const hasEmptyDir = fs.existsSync(path.join(dir, '../empty-dir/nested'));
console.log(JSON.stringify({ stage: 'v3-final', pngBytes: png.length, hasEmptyDir }));
`,
      true,
      proj.path,
      undefined,
      ownerA
    );
    wm.deleteEntry('config/app-config.json', true, proj.path, undefined, ownerA);

    const afterDeleteSynced = await waitForCondition(() => {
      const vers = wm.listProjectVersions(proj.projectId, ownerA);
      const rec = wm.getProjectRecord(proj.projectId, ownerA);
      return (
        vers.length >= 3 &&
        vers[0].versionId !== v2Snapshot.versionId &&
        rec?.persistenceStatus === 'BACKED_UP_VERIFIED' &&
        rec?.lastRemoteVersionId === vers[0].versionId
      );
    }, 6000);
    expect(afterDeleteSynced).toBe(true);

    const latestBeforeWipe = wm.listProjectVersions(proj.projectId, ownerA)[0];
    expect(latestBeforeWipe.files.some((f) => f.path === 'config/app-config.json')).toBe(false);
    expect(latestBeforeWipe.files.some((f) => f.path === 'assets/logo.png')).toBe(true);

    // Verify GitHub holds both v2 (with config) and latestBeforeWipe (without config)
    const remoteVerifyLatest = await remote.verifyVersion(
      ownerA,
      proj.projectId,
      latestBeforeWipe.versionId
    );
    expect(remoteVerifyLatest.ok).toBe(true);
    expect(remoteVerifyLatest.actualTreeHash).toBe(latestBeforeWipe.treeHash);

    const pngShaBeforeWipe = computeFileSha256ChunkedSync(path.join(proj.path, 'assets', 'logo.png'));

    // 4. Simulate total ephemeral container wipe (project dir, local VERSIONS_ROOT, BACKUPS_ROOT, local CAS objects & manifests)
    const slugA = safeOwnerSlugLocal(ownerA);
    rmSafe(proj.path);
    rmSafe(path.join(BACKUPS_ROOT, backupBucketLocal(ownerA, proj.path)));
    rmSafe(path.join(VERSIONS_ROOT, slugA));
    rmSafe(path.join(ARTIFACTS_ROOT, 'projects', slugA));
    rmSafe(path.join(ARTIFACTS_ROOT, 'objects', slugA));
    expect(fs.existsSync(proj.path)).toBe(false);

    // 5. Cold-start a fresh WorkspaceManager instance and recover from private GitHub
    const wmRecovered = new WorkspaceManager({ remoteArtifactStore: remote });
    const recovered = await wmRecovered.recoverOrHydrateProjectAsync(
      {
        projectId: proj.projectId,
        name: proj.name,
        description: proj.description,
        projectType: 'script',
        targetPath: proj.path,
      },
      ownerA
    );

    expect(recovered.recoveryReport.sourceKind).toBe('github_private');
    expect(recovered.recoveryReport.outcome).toBe('full');
    expect(recovered.project.persistenceStatus).toBe('RECOVERED_VERIFIED');
    expect(recovered.project.lastRemoteVersionId).toBe(latestBeforeWipe.versionId);
    expect(wmRecovered.getProjectRecord(proj.projectId, ownerA)?.persistenceStatus).toBe(
      'BACKED_UP_VERIFIED'
    );

    // Verify folder structure, binary SHA-256, deletion consistency, and treeHash
    expect(fs.existsSync(path.join(recovered.project.path, 'empty-dir', 'nested'))).toBe(true);
    expect(fs.existsSync(path.join(recovered.project.path, 'config', 'app-config.json'))).toBe(false);
    const restoredPngPath = path.join(recovered.project.path, 'assets', 'logo.png');
    expect(computeFileSha256ChunkedSync(restoredPngPath)).toBe(pngShaBeforeWipe);
    expect(fs.readFileSync(restoredPngPath)).toEqual(SAMPLE_PNG);

    const rebuiltManifest = buildProjectManifestSync(recovered.project.path, {
      projectId: proj.projectId,
      ownerUid: ownerA,
      versionId: latestBeforeWipe.versionId,
      versionNumber: latestBeforeWipe.versionNumber,
      label: latestBeforeWipe.label,
      summary: latestBeforeWipe.summary,
      actorName: 'Auditor',
      trigger: 'recovery',
    });
    expect(rebuiltManifest.treeHash).toBe(latestBeforeWipe.treeHash);

    // 6. Execute the restored project directly with Node.js!
    const stdout = execFileSync(process.execPath, [path.join(recovered.project.path, 'src', 'runner.mjs')], {
      encoding: 'utf-8',
    });
    expect(JSON.parse(stdout.trim())).toEqual({
      stage: 'v3-final',
      pngBytes: SAMPLE_PNG.length,
      hasEmptyDir: true,
    });

    // 7. List remote versions & rollback to v2 (which exists only in remote GitHub!) and verify deleted file returns
    const allVers = await wmRecovered.listProjectVersionsWithRemote(proj.projectId, ownerA);
    expect(allVers.some((v) => v.versionId === v2Snapshot.versionId && v.remoteBackedUp)).toBe(true);

    const rollbackRes = await wmRecovered.rollbackToVersionAsync(
      proj.projectId,
      v2Snapshot.versionId,
      ownerA
    );
    expect(rollbackRes.restoredVersion.versionId).toBe(v2Snapshot.versionId);
    expect(fs.existsSync(path.join(recovered.project.path, 'config', 'app-config.json'))).toBe(true);
    const rollbackStdout = execFileSync(
      process.execPath,
      [path.join(recovered.project.path, 'src', 'runner.mjs')],
      { encoding: 'utf-8' }
    );
    expect(JSON.parse(rollbackStdout.trim())).toEqual({
      stage: 'v2-with-config',
      pngBytes: SAMPLE_PNG.length,
    });
  });

  it('preserves lastRemoteBackupAt & lastRemoteVersionId when a later edit fails, handles revert to earlier treeHash, and preserves remote metadata in mergeProjectRecords', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, ownerB, 'owner@example.com');
    const gw = createInProcessGateway('owner@example.com', jwk);

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-universal-meta-'));
    extraDirs.push(tempRoot);

    const remote = new GitHubArtifactStore({
      repo: BACKUP_REPO,
      branch: DEFAULT_BACKUP_BRANCH,
      gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
      sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
      authTokenProvider: () => jwt,
      fetchFn: gw.fetchFn,
    });

    const cas = new LocalCasArtifactStore(tempRoot);
    const outbox = new ArtifactSyncOutbox(tempRoot, remote, { shouldPersist: true });
    const srcDir = path.join(tempRoot, 'proj');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'index.js'), 'export const step = 1;\n');

    const m1 = buildProjectManifestSync(srcDir, {
      ownerUid: ownerB,
      projectId: 'proj-revert-meta',
      versionId: 'v1',
      versionNumber: 1,
      label: 'v1',
      summary: 'initial',
      actorName: 'Tester',
      trigger: 'initial',
    });
    cas.putManifestAndFilesSync(ownerB, m1, srcDir);
    outbox.recordLocalSnapshotVerified({
      ownerUid: ownerB,
      projectId: 'proj-revert-meta',
      versionId: 'v1',
      treeHash: m1.treeHash,
      fileCount: m1.fileCount,
      totalBytes: m1.totalBytes,
      excludedFileCount: 0,
      sourceDir: srcDir,
    });
    const r1 = await outbox.flushPending((u, p, v) => cas.getVersionManifest(u, p, v), {
      ownerUid: ownerB,
      readBlobBuffer: (u, s) => cas.readBlobBufferSync(u, s),
    });
    expect(r1.succeeded).toBe(1);

    const st1 = outbox.getProjectStatus(ownerB, 'proj-revert-meta')!;
    expect(st1.persistenceStatus).toBe('BACKED_UP_VERIFIED');
    expect(st1.lastRemoteVersionId).toBe('v1');
    const savedRemoteAt = st1.lastRemoteBackupAt;
    expect(savedRemoteAt).toBeTruthy();

    // Edit file -> outage during v2 upload must preserve v1's lastRemoteBackupAt & lastRemoteVersionId
    fs.writeFileSync(path.join(srcDir, 'index.js'), 'export const step = 2;\n');
    const m2 = buildProjectManifestSync(srcDir, {
      ownerUid: ownerB,
      projectId: 'proj-revert-meta',
      versionId: 'v2',
      versionNumber: 2,
      label: 'v2',
      summary: 'edit 2',
      actorName: 'Tester',
      trigger: 'file_edit',
    });
    cas.putManifestAndFilesSync(ownerB, m2, srcDir);
    outbox.recordLocalSnapshotVerified({
      ownerUid: ownerB,
      projectId: 'proj-revert-meta',
      versionId: 'v2',
      treeHash: m2.treeHash,
      fileCount: m2.fileCount,
      totalBytes: m2.totalBytes,
      excludedFileCount: 0,
      sourceDir: srcDir,
    });

    gw.setFailPutStatus(503);
    const r2Fail = await outbox.flushPending((u, p, v) => cas.getVersionManifest(u, p, v), {
      ownerUid: ownerB,
      forceRetry: true,
      readBlobBuffer: (u, s) => cas.readBlobBufferSync(u, s),
    });
    expect(r2Fail.failed).toBe(1);

    const stAfterFail = outbox.getProjectStatus(ownerB, 'proj-revert-meta')!;
    expect(stAfterFail.persistenceStatus).toBe('SYNC_FAILED');
    expect(stAfterFail.lastRemoteVersionId).toBe('v1');
    expect(stAfterFail.lastRemoteBackupAt).toBe(savedRemoteAt);

    // Gateway recovers -> v2 succeeds -> revert content back to exact m1.treeHash as v3 must NOT be skipped!
    gw.setFailPutStatus(null);
    await outbox.flushPending((u, p, v) => cas.getVersionManifest(u, p, v), {
      ownerUid: ownerB,
      forceRetry: true,
      readBlobBuffer: (u, s) => cas.readBlobBufferSync(u, s),
    });
    expect(outbox.getProjectStatus(ownerB, 'proj-revert-meta')?.lastRemoteVersionId).toBe('v2');

    fs.writeFileSync(path.join(srcDir, 'index.js'), 'export const step = 1;\n');
    const m3 = buildProjectManifestSync(srcDir, {
      ownerUid: ownerB,
      projectId: 'proj-revert-meta',
      versionId: 'v3',
      versionNumber: 3,
      label: 'v3 revert',
      summary: 'back to step 1',
      actorName: 'Tester',
      trigger: 'file_edit',
    });
    expect(m3.treeHash).toBe(m1.treeHash);
    cas.putManifestAndFilesSync(ownerB, m3, srcDir);
    outbox.recordLocalSnapshotVerified({
      ownerUid: ownerB,
      projectId: 'proj-revert-meta',
      versionId: 'v3',
      treeHash: m3.treeHash,
      fileCount: m3.fileCount,
      totalBytes: m3.totalBytes,
      excludedFileCount: 0,
      sourceDir: srcDir,
    });
    expect(outbox.listPendingEntries(ownerB).some((e) => e.versionId === 'v3')).toBe(true);

    const r3 = await outbox.flushPending((u, p, v) => cas.getVersionManifest(u, p, v), {
      ownerUid: ownerB,
      forceRetry: true,
      readBlobBuffer: (u, s) => cas.readBlobBufferSync(u, s),
    });
    expect(r3.succeeded).toBe(1);
    expect(outbox.getProjectStatus(ownerB, 'proj-revert-meta')?.lastRemoteVersionId).toBe('v3');

    // Merge check: Firestore record without remote GitHub fields must not erase local lastRemoteBackupAt / lastRemoteVersionId
    const merged = mergeProjectRecords({
      ownerUid: ownerB,
      remoteAvailable: true,
      localRecords: [
        {
          projectId: 'proj-revert-meta',
          ownerUid: ownerB,
          name: 'Revert Meta',
          description: '',
          goal: '',
          projectType: 'script',
          techStack: [],
          path: srcDir,
          status: 'En desarrollo',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:01:00.000Z',
          lastActivityAt: '2026-01-01T00:01:00.000Z',
          versionCount: 3,
          persistenceStatus: 'BACKED_UP_VERIFIED',
          lastRemoteBackupAt: '2026-01-01T00:02:00.000Z',
          lastRemoteVersionId: 'v3',
        },
      ],
      remoteRecords: [
        {
          projectId: 'proj-revert-meta',
          ownerUid: ownerB,
          name: 'Revert Meta',
          description: '',
          goal: '',
          projectType: 'script',
          techStack: [],
          path: '',
          status: 'En desarrollo',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:03:00.000Z',
          lastActivityAt: '2026-01-01T00:03:00.000Z',
          versionCount: 3,
        },
      ],
    });
    expect(merged).toHaveLength(1);
    expect(merged[0].lastRemoteVersionId).toBe('v3');
    expect(merged[0].lastRemoteBackupAt).toBe('2026-01-01T00:02:00.000Z');
    expect(merged[0].persistenceStatus).toBe('BACKED_UP_VERIFIED');
  });
});
