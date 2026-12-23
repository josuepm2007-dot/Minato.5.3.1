import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
  type ProjectArtifactManifest,
} from '../server/persistence/projectArtifactStore.ts';

const FIREBASE_PROJECT_ID = 'gentle-scout-bc43l';
const BACKUP_REPO = DEFAULT_BACKUP_REPO;
const KID = 'repair-suite-kid';

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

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

function signTestJwt(privateKey: crypto.KeyObject, email = 'owner@example.com'): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      aud: FIREBASE_PROJECT_ID,
      iss: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
      sub: 'uid-repair-test',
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

function gitBlobSha(buf: Buffer): string {
  const header = Buffer.from(`blob ${buf.length}\0`, 'utf-8');
  return crypto.createHash('sha1').update(header).update(buf).digest('hex');
}

function createStrictGitHubGateway(
  allowedEmail: string,
  jwk: { kty: string; n: string; e: string; kid: string; alg: string; use: string }
) {
  const files = new Map<string, { content: Buffer; sha: string }>();
  let activePutInFlight = 0;
  let concurrentOverlapDetected = false;
  let injectNext409 = 0;
  let injectNext422 = 0;
  let hideGetOnceForPath: string | null = null;
  let putCount = 0;

  const env: GatewayEnv = {
    GITHUB_BACKUP_TOKEN: 'ghp_mock_secret_repair_suite',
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
      if (req.method === 'GET') {
        if (hideGetOnceForPath && targetPath === hideGetOnceForPath) {
          hideGetOnceForPath = null;
          return new Response(JSON.stringify({ message: 'Not Found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const exact = files.get(targetPath);
        if (exact) {
          return new Response(
            JSON.stringify({
              type: 'file',
              name: path.posix.basename(targetPath),
              path: targetPath,
              sha: exact.sha,
              size: exact.content.length,
              encoding: 'base64',
              content: exact.content.toString('base64'),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        const prefix = targetPath.endsWith('/') ? targetPath : `${targetPath}/`;
        const childNames = new Set<string>();
        const entries: Array<{ name: string; type: 'dir' | 'file' }> = [];
        for (const k of files.keys()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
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

      if (req.method === 'PUT') {
        activePutInFlight += 1;
        if (activePutInFlight > 1) {
          concurrentOverlapDetected = true;
        }
        try {
          await new Promise((r) => setTimeout(r, 8));
          if (injectNext409 > 0) {
            injectNext409 -= 1;
            return new Response(
              JSON.stringify({
                message: 'refs/heads/main expected to be at abc123, conflict on branch head',
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (injectNext422 > 0) {
            injectNext422 -= 1;
            return new Response(
              JSON.stringify({
                message: 'Invalid request.\n\n"sha" wasn\'t supplied.',
              }),
              { status: 422, headers: { 'Content-Type': 'application/json' } }
            );
          }

          const body = (await req.json()) as { content: string; sha?: string };
          const existing = files.get(targetPath);
          if (existing) {
            if (!body.sha) {
              return new Response(
                JSON.stringify({ message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }),
                { status: 422, headers: { 'Content-Type': 'application/json' } }
              );
            }
            if (body.sha !== existing.sha) {
              return new Response(
                JSON.stringify({
                  message: `${targetPath} does not match ${body.sha}`,
                }),
                { status: 409, headers: { 'Content-Type': 'application/json' } }
              );
            }
          }
          const content = Buffer.from(body.content, 'base64');
          const sha = gitBlobSha(content);
          files.set(targetPath, { content, sha });
          putCount += 1;
          return new Response(JSON.stringify({ content: { path: targetPath, sha } }), {
            status: existing ? 200 : 201,
            headers: { 'Content-Type': 'application/json' },
          });
        } finally {
          activePutInFlight -= 1;
        }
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
    getPutCount: () => putCount,
    wasConcurrentOverlapDetected: () => concurrentOverlapDetected,
    setInjectNext409: (n: number) => {
      injectNext409 = n;
    },
    setInjectNext422: (n: number) => {
      injectNext422 = n;
    },
    setHideGetOnceForPath: (p: string) => {
      hideGetOnceForPath = p;
    },
  };
}

function collectSha256Map(rootDir: string, cur = rootDir): Map<string, string> {
  const out = new Map<string, string>();
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
    const abs = path.join(cur, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of collectSha256Map(rootDir, abs).entries()) {
        out.set(k, v);
      }
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, abs).split(path.sep).join('/');
      out.set(rel, computeFileSha256ChunkedSync(abs));
    }
  }
  return out;
}

describe('Autobackup Safe Repair Suite (409/422, Concurrency, Version Isolation & 13 Real-Flow Scenarios)', () => {
  let tempDataRoot = '';
  const ownerUid = 'uid-repair-test';

  beforeAll(() => {
    tempDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-autobackup-repair-'));
    process.env.MINATO_DATA_DIR = tempDataRoot;
    vi.resetModules();
  });

  afterAll(() => {
    delete process.env.MINATO_DATA_DIR;
    if (tempDataRoot && fs.existsSync(tempDataRoot)) {
      fs.rmSync(tempDataRoot, { recursive: true, force: true });
    }
  });

  it('recovers idempotently from injected HTTP 409 branch conflicts and HTTP 422 missing-sha / eventual-consistency lag without overwriting existing files', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey);
    const gw = createStrictGitHubGateway('owner@example.com', jwk);

    const workDir = path.join(tempDataRoot, 'proj-409-422');
    fs.mkdirSync(path.join(workDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(workDir, 'src', 'b.ts'), 'export const b = 2;\n');

    const manifestV1 = buildProjectManifestSync(workDir, {
      ownerUid,
      projectId: 'proj-409-422',
      versionId: 'v1-20261222_164000_000000',
      versionNumber: 1,
      label: 'v1',
      summary: '409/422 recovery',
      actorName: 'Tester',
      trigger: 'manual',
    });

    const remote = new GitHubArtifactStore({
      repo: BACKUP_REPO,
      branch: DEFAULT_BACKUP_BRANCH,
      gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
      sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
      authTokenProvider: () => jwt,
      fetchFn: gw.fetchFn,
    });

    // Simulate a partial prior upload where src/a.ts already exists remotely,
    // plus transient 409 conflict & transient 422 missing-sha on GET 404 lag!
    const remotePathA = `minato-backups/shared/proj-409-422/versions/v1-20261222_164000_000000/files/src/a.ts`;
    const bufA = fs.readFileSync(path.join(workDir, 'src', 'a.ts'));
    gw.files.set(remotePathA, { content: bufA, sha: gitBlobSha(bufA) });
    gw.setHideGetOnceForPath(remotePathA); // First GET returns 404 -> triggers real 422 from mock!
    gw.setInjectNext409(1); // Plus an injected HTTP 409 branch conflict

    const res = await remote.putManifestAndFiles(ownerUid, manifestV1, workDir);
    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);

    // Confirm remote verification matches 100%
    const verify = await remote.verifyVersion(ownerUid, 'proj-409-422', manifestV1.versionId);
    expect(verify.ok).toBe(true);
    expect(verify.actualTreeHash).toBe(manifestV1.treeHash);

    // Now test permanent 422 diagnostic preservation when exhausted
    gw.setInjectNext422(10);
    const manifestV2 = buildProjectManifestSync(workDir, {
      ownerUid,
      projectId: 'proj-409-422',
      versionId: 'v2-20261222_164001_000000',
      versionNumber: 2,
      label: 'v2',
      summary: 'Permanent 422 test',
      actorName: 'Tester',
      trigger: 'manual',
    });
    const outbox = new ArtifactSyncOutbox(path.join(tempDataRoot, 'outbox-422-diag'), remote);
    const cas = new LocalCasArtifactStore(path.join(tempDataRoot, 'outbox-422-diag'));
    cas.putManifestAndFilesSync(ownerUid, manifestV2, workDir);
    outbox.recordLocalSnapshotVerified({
      ownerUid,
      projectId: 'proj-409-422',
      versionId: manifestV2.versionId,
      versionNumber: 2,
      treeHash: manifestV2.treeHash,
      fileCount: manifestV2.fileCount,
      totalBytes: manifestV2.totalBytes,
      excludedFileCount: 0,
      sourceDir: workDir,
    });
    const failFlush = await outbox.flushPending((u, p, v) => cas.getVersionManifest(u, p, v), {
      ownerUid,
      forceRetry: true,
      readBlobBuffer: (u, s) => cas.readBlobBufferSync(u, s),
    });
    expect(failFlush.failed).toBe(1);
    const pending = outbox.listPendingEntries(ownerUid);
    expect(pending).toHaveLength(1);
    expect(pending[0].lastHttpStatus).toBe(422);
    expect(pending[0].lastErrorCode).toBe('HTTP_422');
    expect(pending[0].lastError).toContain('"sha"');
    expect(pending[0].failedPath).toContain('v2-20261222_164001_000000');

    // Clear fault & retry -> succeeds cleanly without losing entry!
    gw.setInjectNext422(0);
    const retryFlush = await outbox.flushPending((u, p, v) => cas.getVersionManifest(u, p, v), {
      ownerUid,
      forceRetry: true,
      readBlobBuffer: (u, s) => cas.readBlobBufferSync(u, s),
    });
    expect(retryFlush.succeeded).toBe(1);
    expect(outbox.listPendingEntries(ownerUid)).toEqual([]);
  });

  it('prevents cross-version path writes, serializes concurrent uploads, and advances monotonically after recovering remote v16 -> v17', async () => {
    const { WorkspaceManager } = await import('../server/workspace.ts');
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey);
    const gw = createStrictGitHubGateway('owner@example.com', jwk);

    const remote = new GitHubArtifactStore({
      repo: BACKUP_REPO,
      branch: DEFAULT_BACKUP_BRANCH,
      gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
      sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
      authTokenProvider: () => jwt,
      fetchFn: gw.fetchFn,
    });

    // Seed remote GitHub with an existing v16 version (simulating LlamadoNexus post-recovery scenario)
    const seedDir = path.join(tempDataRoot, 'seed-v16');
    fs.mkdirSync(path.join(seedDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'src', 'app.ts'), 'export const remoteVer = 16;\n');
    const remoteV16: ProjectArtifactManifest = buildProjectManifestSync(seedDir, {
      ownerUid,
      projectId: 'proj-post-recovery',
      versionId: 'v16-20261222_162512_312000',
      versionNumber: 16,
      label: 'Remote v16',
      summary: 'Existing remote v16',
      actorName: 'User',
      trigger: 'manual',
    });
    const seedRes = await remote.putManifestAndFiles(ownerUid, remoteV16, seedDir);
    expect(seedRes.ok).toBe(true);

    // Recover project into a fresh WorkspaceManager where local CAS is empty
    const wm = new WorkspaceManager({ remoteArtifactStore: remote });
    const recovered = await wm.recoverOrHydrateProjectAsync(
      {
        projectId: 'proj-post-recovery',
        name: 'PostRecoveryApp',
        preferredSource: 'github_private',
      },
      ownerUid
    );
    expect(recovered.recoveryReport.selectedVersionId).toBe('v16-20261222_162512_312000');

    // Recovery creates local CAS verification snapshot v17 (enqueueRemote: false);
    // next user edit + snapshot MUST advance to v18 (never reset to v1!).
    wm.saveFile(
      'src/app.ts',
      'export const remoteVer = 18;\n',
      true,
      recovered.project.path,
      undefined,
      ownerUid
    );
    const snap18 = wm.createProjectVersionSnapshot(
      recovered.project.projectId,
      { label: 'Edit after recovery', trigger: 'file_edit' },
      ownerUid
    );
    expect(snap18.versionNumber).toBe(18);
    expect(snap18.versionId.startsWith('v18-')).toBe(true);

    // Concurrent snapshot creation (same millisecond) + concurrent flushArtifactOutbox
    wm.saveFile(
      'src/app.ts',
      'export const remoteVer = 19;\n',
      true,
      recovered.project.path,
      undefined,
      ownerUid
    );
    const snap19 = wm.createProjectVersionSnapshot(
      recovered.project.projectId,
      { label: 'Concurrent 19', trigger: 'file_edit' },
      ownerUid
    );
    wm.saveFile(
      'src/app.ts',
      'export const remoteVer = 20;\n',
      true,
      recovered.project.path,
      undefined,
      ownerUid
    );
    const snap20 = wm.createProjectVersionSnapshot(
      recovered.project.projectId,
      { label: 'Concurrent 20', trigger: 'file_edit' },
      ownerUid
    );

    expect(new Set([snap18.versionId, snap19.versionId, snap20.versionId]).size).toBe(3);
    expect([snap18.versionNumber, snap19.versionNumber, snap20.versionNumber]).toEqual([18, 19, 20]);

    const flushes = await Promise.all([
      wm.flushArtifactOutbox({ ownerUid, forceRetry: true }),
      wm.flushArtifactOutbox({ ownerUid, forceRetry: true }),
      wm.flushArtifactOutbox({ ownerUid, forceRetry: true }),
    ]);
    expect(flushes.reduce((acc, f) => acc + f.failed, 0)).toBe(0);
    expect(gw.wasConcurrentOverlapDetected()).toBe(false);

    // Verify v16, v18, v19, v20 ALL exist remotely with their exact isolated paths and files!
    const remoteList = await remote.listProjectVersions(ownerUid, 'proj-post-recovery');
    expect(remoteList.map((m) => m.versionNumber)).toEqual([20, 19, 18, 16]);
    expect(
      (await remote.readVersionFileBuffer(ownerUid, 'proj-post-recovery', remoteV16.versionId, 'src/app.ts'))?.toString('utf-8')
    ).toBe('export const remoteVer = 16;\n');
    expect(
      (await remote.readVersionFileBuffer(ownerUid, 'proj-post-recovery', snap18.versionId, 'src/app.ts'))?.toString('utf-8')
    ).toBe('export const remoteVer = 18;\n');
    expect(
      (await remote.readVersionFileBuffer(ownerUid, 'proj-post-recovery', snap19.versionId, 'src/app.ts'))?.toString('utf-8')
    ).toBe('export const remoteVer = 19;\n');
    expect(
      (await remote.readVersionFileBuffer(ownerUid, 'proj-post-recovery', snap20.versionId, 'src/app.ts'))?.toString('utf-8')
    ).toBe('export const remoteVer = 20;\n');
  });

  it('executes full 13-scenario end-to-end backup lifecycle (create, folders, PNG/binary, edit, delete, consecutive sync, concurrency, restart queue recovery, source wipe + CAS recovery, remote restore, SHA-256/treeHash check, non-overwrite)', async () => {
    const { WorkspaceManager } = await import('../server/workspace.ts');
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey);
    const gw = createStrictGitHubGateway('owner@example.com', jwk);

    const makeRemote = () =>
      new GitHubArtifactStore({
        repo: BACKUP_REPO,
        branch: DEFAULT_BACKUP_BRANCH,
        gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
        sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
        authTokenProvider: () => jwt,
        fetchFn: gw.fetchFn,
      });

    const wm1 = new WorkspaceManager({ remoteArtifactStore: makeRemote(), persistOutbox: true });

    // 1. Create new project
    const proj = wm1.createStructuredProject(
      { name: 'Proyecto Prueba Completa', projectType: 'web' },
      ownerUid
    );

    // 2. Create folders (including nested and empty folder) and text/code files
    wm1.createFolder('src/components', true, proj.path, undefined, ownerUid);
    wm1.createFolder('assets/empty-dir', true, proj.path, undefined, ownerUid);
    wm1.createFile(
      'src/components/App.tsx',
      'export const App = () => "v1";\n',
      true,
      proj.path,
      undefined,
      ownerUid
    );
    wm1.createFile(
      'temp-to-delete.txt',
      'archivo temporal que se eliminará en v3\n',
      true,
      proj.path,
      undefined,
      ownerUid
    );

    // 3. Add PNG image and binary file
    const rawBinary = crypto.randomBytes(4096);
    wm1.saveBinaryFile('assets/logo.png', SAMPLE_PNG, true, proj.path, undefined, ownerUid);
    wm1.saveBinaryFile('assets/data.bin', rawBinary, true, proj.path, undefined, ownerUid);

    const v1 = wm1.createProjectVersionSnapshot(
      proj.projectId,
      { label: 'v1 inicial', trigger: 'manual' },
      ownerUid
    );
    const v1Hashes = collectSha256Map(proj.path);

    // 4. Modify files -> v2
    wm1.saveFile(
      'src/components/App.tsx',
      'export const App = () => "v2-modified";\n',
      true,
      proj.path,
      undefined,
      ownerUid
    );
    const v2 = wm1.createProjectVersionSnapshot(
      proj.projectId,
      { label: 'v2 modificada', trigger: 'file_edit' },
      ownerUid
    );
    const v2Hashes = collectSha256Map(proj.path);

    // 5. Delete file -> v3 (also inject a transient 409 during flush to verify resilience)
    wm1.deleteEntry('temp-to-delete.txt', true, proj.path, undefined, ownerUid);
    const v3 = wm1.createProjectVersionSnapshot(
      proj.projectId,
      { label: 'v3 archivo eliminado', trigger: 'file_edit' },
      ownerUid
    );
    const v3Hashes = collectSha256Map(proj.path);

    // 6 & 7 & 8. Sync consecutive versions + concurrent operations without conflicts
    gw.setInjectNext409(2);
    const concurrentFlushes = await Promise.all([
      wm1.flushArtifactOutbox({ ownerUid, projectId: proj.projectId, forceRetry: true }),
      wm1.flushArtifactOutbox({ ownerUid, projectId: proj.projectId, forceRetry: true }),
    ]);
    expect(concurrentFlushes.reduce((a, r) => a + r.failed, 0)).toBe(0);
    expect(gw.wasConcurrentOverlapDetected()).toBe(false);

    // 9 & 10. Create v4, mark uploading in outbox on disk, DELETE sourceDir completely,
    // restart WorkspaceManager, recover queue and upload v4 purely from CAS SHA-256 blobs!
    wm1.saveFile(
      'src/components/App.tsx',
      'export const App = () => "v4-cas-only-after-restart";\n',
      true,
      proj.path,
      undefined,
      ownerUid
    );
    const v4 = wm1.createProjectVersionSnapshot(
      proj.projectId,
      { label: 'v4 antes de reinicio', trigger: 'manual', enqueueRemote: true },
      ownerUid
    );
    const v4Hashes = collectSha256Map(proj.path);

    // Simulate mid-upload crash in persisted outbox JSON and wipe sourceDir
    const outboxPath = path.join(tempDataRoot, 'artifact-sync-outbox.json');
    const diskOutbox = JSON.parse(fs.readFileSync(outboxPath, 'utf-8')) as {
      entries: Array<{ versionId: string; status: string }>;
    };
    const v4Entry = diskOutbox.entries.find((e) => e.versionId === v4.versionId);
    expect(v4Entry).toBeTruthy();
    v4Entry!.status = 'uploading';
    fs.writeFileSync(outboxPath, JSON.stringify(diskOutbox, null, 2));

    fs.rmSync(proj.path, { recursive: true, force: true });
    expect(fs.existsSync(proj.path)).toBe(false);

    // Process restart (new WorkspaceManager instance reading persisted outbox + CAS)
    const wm2 = new WorkspaceManager({ remoteArtifactStore: makeRemote(), persistOutbox: true });
    expect(wm2.getPersistenceSystemStatus().pendingBackups).toBe(1);

    const restartFlush = await wm2.flushArtifactOutbox({
      ownerUid,
      projectId: proj.projectId,
      forceRetry: true,
    });
    expect(restartFlush.succeeded).toBe(1);
    expect(restartFlush.failed).toBe(0);
    expect(fs.existsSync(proj.path)).toBe(false); // Still deleted, uploaded 100% from CAS!

    // 11 & 12. Restore v1, v3, v4 from remote GitHub store and compare EVERY SHA-256 & treeHash
    const remoteReader = makeRemote();
    for (const [snap, expectedMap] of [
      [v1, v1Hashes],
      [v3, v3Hashes],
      [v4, v4Hashes],
    ] as Array<[typeof v1, Map<string, string>]>) {
      const verify = await remoteReader.verifyVersion(ownerUid, proj.projectId, snap.versionId);
      expect(verify.ok).toBe(true);
      expect(verify.expectedTreeHash).toBe(snap.treeHash);
      expect(verify.actualTreeHash).toBe(snap.treeHash);

      const restoreDir = path.join(tempDataRoot, `restore-${snap.versionId}`);
      const restored = await remoteReader.restoreVersionToDir(
        ownerUid,
        proj.projectId,
        snap.versionId,
        restoreDir
      );
      expect(restored.ok).toBe(true);
      expect(restored.treeHash).toBe(snap.treeHash);

      const restoredHashes = collectSha256Map(restoreDir);
      expect(restoredHashes.size).toBe(expectedMap.size);
      for (const [rel, sha] of expectedMap.entries()) {
        expect(restoredHashes.get(rel)).toBe(sha);
      }
      // Verify binary PNG & bin exact byte equality
      expect(fs.readFileSync(path.join(restoreDir, 'assets', 'logo.png'))).toEqual(SAMPLE_PNG);
      expect(fs.readFileSync(path.join(restoreDir, 'assets', 'data.bin'))).toEqual(rawBinary);
    }

    // Confirm deleted file exists in v1/v2 and does NOT exist in v3/v4
    expect(
      await remoteReader.readVersionFileBuffer(ownerUid, proj.projectId, v1.versionId, 'temp-to-delete.txt')
    ).not.toBeNull();
    expect(
      await remoteReader.readVersionFileBuffer(ownerUid, proj.projectId, v3.versionId, 'temp-to-delete.txt')
    ).toBeNull();

    // 13. Confirm earlier verified versions are NEVER overwritten even if a rogue manifest collides on versionId
    const rogueDir = path.join(tempDataRoot, 'rogue-overwrite');
    fs.mkdirSync(rogueDir, { recursive: true });
    fs.writeFileSync(path.join(rogueDir, 'evil.txt'), 'overwrite attempt\n');
    const rogueManifest = buildProjectManifestSync(rogueDir, {
      ownerUid,
      projectId: proj.projectId,
      versionId: v2.versionId,
      versionNumber: v2.versionNumber,
      label: 'rogue v2',
      summary: 'must be blocked',
      actorName: 'Rogue',
      trigger: 'manual',
    });
    const blocked = await remoteReader.putManifestAndFiles(ownerUid, rogueManifest, rogueDir);
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toMatch(/Conflicto de versión remota/i);

    const v2StillIntact = await remoteReader.verifyVersion(ownerUid, proj.projectId, v2.versionId);
    expect(v2StillIntact.ok).toBe(true);
    expect(v2StillIntact.actualTreeHash).toBe(v2.treeHash);
    expect(v2Hashes.get('src/components/App.tsx')).toBe(
      crypto.createHash('sha256').update('export const App = () => "v2-modified";\n').digest('hex')
    );
  });
});
