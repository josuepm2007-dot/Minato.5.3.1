import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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

const PROJECT_ID = 'gentle-scout-bc43l';
const BACKUP_REPO = DEFAULT_BACKUP_REPO;
const KID = 'cas-retry-kid';

// Valid minimal 1x1 PNG binary buffer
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
      aud: PROJECT_ID,
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      sub: 'uid-cas-retry',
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

function createMockGateway(allowedEmail: string, jwk: { kty: string; n: string; e: string; kid: string; alg: string; use: string }) {
  const files = new Map<string, Buffer>();
  let failPutStatus: number | null = null;
  let putCount = 0;

  const env: GatewayEnv = {
    GITHUB_BACKUP_TOKEN: 'ghp_mock_secret_only',
    GITHUB_BACKUP_REPO: BACKUP_REPO,
    GITHUB_BACKUP_BRANCH: DEFAULT_BACKUP_BRANCH,
    FIREBASE_PROJECT_ID: PROJECT_ID,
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
          return new Response(JSON.stringify({ message: 'Transient outage' }), {
            status: failPutStatus,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        putCount += 1;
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
    getPutCount: () => putCount,
  };
}

function collectHashes(rootDir: string, cur = rootDir): Map<string, string> {
  const result = new Map<string, string>();
  for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
    const abs = path.join(cur, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of collectHashes(rootDir, abs).entries()) {
        result.set(k, v);
      }
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, abs).split(path.sep).join('/');
      result.set(rel, computeFileSha256ChunkedSync(abs));
    }
  }
  return result;
}

describe('ArtifactSyncOutbox.flushPending() — CAS-backed retry without sourceDir', () => {
  it('retries from LocalCasArtifactStore after remote interruption, deleted sourceDir, and backend restart with full SHA-256 & treeHash verification', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, 'owner@example.com');
    const gw = createMockGateway('owner@example.com', jwk);

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-cas-retry-'));
    const ownerUid = 'uid-cas-retry';
    const projectId = 'proj-cas-retry';

    try {
      // 1. Create a real project with nested folders, source, config, and binary PNG
      const sourceDir = path.join(tempRoot, 'workspace', projectId);
      fs.mkdirSync(path.join(sourceDir, 'src', 'utils'), { recursive: true });
      fs.mkdirSync(path.join(sourceDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(sourceDir, 'package.json'), JSON.stringify({ name: projectId, version: '1.0.0' }, null, 2));
      fs.writeFileSync(path.join(sourceDir, 'src', 'index.mjs'), 'export const msg = "from-cas-v1";\n');
      fs.writeFileSync(path.join(sourceDir, 'src', 'utils', 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
      fs.writeFileSync(path.join(sourceDir, 'assets', 'pixel.png'), SAMPLE_PNG);
      fs.writeFileSync(path.join(sourceDir, 'empty.txt'), '');

      const originalHashesV1 = collectHashes(sourceDir);
      expect(originalHashesV1.size).toBe(5);

      // 2. Store blobs & manifest in LocalCasArtifactStore
      const cas = new LocalCasArtifactStore(tempRoot);
      const manifestV1 = buildProjectManifestSync(sourceDir, {
        ownerUid,
        projectId,
        versionId: 'v1',
        versionNumber: 1,
        label: 'CAS v1',
        summary: 'Saved before sourceDir deletion',
        actorName: 'Auditor',
        trigger: 'manual',
      });
      const casWrite = cas.putManifestAndFilesSync(ownerUid, manifestV1, sourceDir);
      expect(casWrite.ok).toBe(true);
      expect(casWrite.verified).toBe(true);

      const makeRemote = () =>
        new GitHubArtifactStore({
          repo: BACKUP_REPO,
          branch: DEFAULT_BACKUP_BRANCH,
          gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
          sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
          authTokenProvider: () => jwt,
          fetchFn: gw.fetchFn,
        });

      const outbox1 = new ArtifactSyncOutbox(tempRoot, makeRemote(), { shouldPersist: true });
      outbox1.recordLocalSnapshotVerified({
        ownerUid,
        projectId,
        versionId: manifestV1.versionId,
        treeHash: manifestV1.treeHash,
        fileCount: manifestV1.fileCount,
        totalBytes: manifestV1.totalBytes,
        excludedFileCount: 0,
        sourceDir,
      });

      // Deduplication check: same treeHash must not create duplicate entries
      outbox1.recordLocalSnapshotVerified({
        ownerUid,
        projectId,
        versionId: 'v1-dup',
        treeHash: manifestV1.treeHash,
        fileCount: manifestV1.fileCount,
        totalBytes: manifestV1.totalBytes,
        excludedFileCount: 0,
        sourceDir,
      });
      expect(outbox1.listPendingEntries(ownerUid)).toHaveLength(1);

      // 3. Interrupt remote sync (HTTP 503 outage)
      gw.setFailPutStatus(503);
      const interrupted = await outbox1.flushPending(
        (u, p, v) => cas.getVersionManifest(u, p, v),
        {
          ownerUid,
          forceRetry: true,
          readBlobBuffer: (u, sha) => cas.readBlobBufferSync(u, sha),
        }
      );
      expect(interrupted.succeeded).toBe(0);
      expect(interrupted.failed).toBe(1);
      const pendingAfterFail = outbox1.listPendingEntries(ownerUid);
      expect(pendingAfterFail).toHaveLength(1);
      expect(pendingAfterFail[0].status).toBe('pending');
      expect(pendingAfterFail[0].attempts).toBe(1);
      expect(Date.parse(pendingAfterFail[0].nextRetryAt)).toBeGreaterThan(Date.now());

      // 4. Delete ONLY sourceDir (CAS blobs and outbox file remain intact)
      fs.rmSync(sourceDir, { recursive: true, force: true });
      expect(fs.existsSync(sourceDir)).toBe(false);
      expect(cas.verifyVersionSync(ownerUid, projectId, 'v1').ok).toBe(true);

      // 5. Simulate backend crash/restart mid-upload: mark entry as 'uploading' on disk
      const outboxFile = path.join(tempRoot, 'artifact-sync-outbox.json');
      const rawOutbox = JSON.parse(fs.readFileSync(outboxFile, 'utf-8')) as {
        entries: Array<{ status: string }>;
      };
      rawOutbox.entries[0].status = 'uploading';
      fs.writeFileSync(outboxFile, JSON.stringify(rawOutbox, null, 2));

      const casAfterRestart = new LocalCasArtifactStore(tempRoot);
      const remoteAfterRestart = makeRemote();
      const outboxAfterRestart = new ArtifactSyncOutbox(tempRoot, remoteAfterRestart, {
        shouldPersist: true,
      });

      // Restart recovers uploading -> pending and preserves backoff when forceRetry is false
      const reloadedEntries = outboxAfterRestart.listPendingEntries(ownerUid);
      expect(reloadedEntries).toHaveLength(1);
      expect(reloadedEntries[0].status).toBe('pending');
      expect(reloadedEntries[0].attempts).toBe(1);

      gw.setFailPutStatus(null);
      const respectingBackoff = await outboxAfterRestart.flushPending(
        (u, p, v) => casAfterRestart.getVersionManifest(u, p, v),
        {
          ownerUid,
          forceRetry: false,
          readBlobBuffer: (u, sha) => casAfterRestart.readBlobBufferSync(u, sha),
        }
      );
      expect(respectingBackoff.processed).toBe(0);

      // 6. Retry from CAS with forceRetry: true while sourceDir STILL does not exist!
      const retried = await outboxAfterRestart.flushPending(
        (u, p, v) => casAfterRestart.getVersionManifest(u, p, v),
        {
          ownerUid,
          forceRetry: true,
          readBlobBuffer: (u, sha) => casAfterRestart.readBlobBufferSync(u, sha),
        }
      );
      expect(retried.processed).toBe(1);
      expect(retried.succeeded).toBe(1);
      expect(retried.failed).toBe(0);
      expect(fs.existsSync(sourceDir)).toBe(false);
      expect(outboxAfterRestart.getProjectStatus(ownerUid, projectId)?.persistenceStatus).toBe(
        'BACKED_UP_VERIFIED'
      );

      // 7. Verify remote write & read + SHA-256 & treeHash
      const remoteVerifyV1 = await remoteAfterRestart.verifyVersion(ownerUid, projectId, 'v1');
      expect(remoteVerifyV1.ok).toBe(true);
      expect(remoteVerifyV1.expectedTreeHash).toBe(manifestV1.treeHash);
      expect(remoteVerifyV1.actualTreeHash).toBe(manifestV1.treeHash);
      expect(remoteVerifyV1.missingFiles).toEqual([]);
      expect(remoteVerifyV1.corruptedFiles).toEqual([]);

      const restoreV1Dir = path.join(tempRoot, 'restored-v1');
      const restoreRes = await remoteAfterRestart.restoreVersionToDir(
        ownerUid,
        projectId,
        'v1',
        restoreV1Dir
      );
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.treeHash).toBe(manifestV1.treeHash);
      const restoredHashesV1 = collectHashes(restoreV1Dir);
      expect(restoredHashesV1.size).toBe(originalHashesV1.size);
      for (const [rel, sha] of originalHashesV1.entries()) {
        expect(restoredHashesV1.get(rel)).toBe(sha);
      }

      // 8. Queue continues working after another restart with a new v2 whose sourceDir is also deleted
      const sourceV2 = path.join(tempRoot, 'workspace-v2', projectId);
      fs.cpSync(restoreV1Dir, sourceV2, { recursive: true });
      fs.writeFileSync(path.join(sourceV2, 'src', 'index.mjs'), 'export const msg = "from-cas-v2";\n');
      const manifestV2 = buildProjectManifestSync(sourceV2, {
        ownerUid,
        projectId,
        versionId: 'v2',
        versionNumber: 2,
        label: 'CAS v2',
        summary: 'Post-restart v2',
        actorName: 'Auditor',
        trigger: 'file_edit',
      });
      casAfterRestart.putManifestAndFilesSync(ownerUid, manifestV2, sourceV2);
      outboxAfterRestart.recordLocalSnapshotVerified({
        ownerUid,
        projectId,
        versionId: 'v2',
        treeHash: manifestV2.treeHash,
        fileCount: manifestV2.fileCount,
        totalBytes: manifestV2.totalBytes,
        excludedFileCount: 0,
        sourceDir: sourceV2,
      });
      fs.rmSync(sourceV2, { recursive: true, force: true });
      expect(fs.existsSync(sourceV2)).toBe(false);

      // Restart again before flushing v2
      const outboxFinal = new ArtifactSyncOutbox(tempRoot, makeRemote(), { shouldPersist: true });
      const v2Flush = await outboxFinal.flushPending(
        (u, p, v) => casAfterRestart.getVersionManifest(u, p, v),
        {
          ownerUid,
          readBlobBuffer: (u, sha) => casAfterRestart.readBlobBufferSync(u, sha),
        }
      );
      expect(v2Flush.succeeded).toBe(1);
      expect(v2Flush.failed).toBe(0);
      expect((await remoteAfterRestart.verifyVersion(ownerUid, projectId, 'v2')).actualTreeHash).toBe(
        manifestV2.treeHash
      );
      // v1 remains completely intact remotely
      expect((await remoteAfterRestart.verifyVersion(ownerUid, projectId, 'v1')).actualTreeHash).toBe(
        manifestV1.treeHash
      );
      expect(outboxFinal.listPendingEntries(ownerUid)).toEqual([]);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite an existing remote version with a different treeHash', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, 'owner@example.com');
    const gw = createMockGateway('owner@example.com', jwk);

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-cas-conflict-'));
    const ownerUid = 'uid-cas-retry';
    const projectId = 'proj-conflict';

    try {
      const dirA = path.join(tempRoot, 'v1-a');
      const dirB = path.join(tempRoot, 'v1-b');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      fs.writeFileSync(path.join(dirA, 'app.txt'), 'original remote v1\n');
      fs.writeFileSync(path.join(dirB, 'app.txt'), 'conflicting local v1\n');

      const cas = new LocalCasArtifactStore(tempRoot);
      const manifestA = buildProjectManifestSync(dirA, {
        ownerUid,
        projectId,
        versionId: 'v1',
        versionNumber: 1,
        label: 'v1 A',
        summary: 'Remote original',
        actorName: 'Auditor',
        trigger: 'manual',
      });
      const manifestB = buildProjectManifestSync(dirB, {
        ownerUid,
        projectId,
        versionId: 'v1',
        versionNumber: 1,
        label: 'v1 B',
        summary: 'Conflicting payload',
        actorName: 'Auditor',
        trigger: 'manual',
      });
      cas.putManifestAndFilesSync(ownerUid, manifestA, dirA);
      cas.putManifestAndFilesSync(ownerUid, manifestB, dirB);

      const remote = new GitHubArtifactStore({
        repo: BACKUP_REPO,
        branch: DEFAULT_BACKUP_BRANCH,
        gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
        sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
        authTokenProvider: () => jwt,
        fetchFn: gw.fetchFn,
      });

      const first = await remote.putManifestAndFiles(ownerUid, manifestA, dirA, {
        readFileBuffer: (f) => cas.readBlobBufferSync(ownerUid, f.sha256),
      });
      expect(first.ok).toBe(true);

      // Idempotent retry of the EXACT same treeHash skips redundant PUTs
      const putsBefore = gw.getPutCount();
      const idempotent = await remote.putManifestAndFiles(ownerUid, manifestA, path.join(tempRoot, 'gone'), {
        readFileBuffer: (f) => cas.readBlobBufferSync(ownerUid, f.sha256),
      });
      expect(idempotent.ok).toBe(true);
      expect(idempotent.reusedBlobs).toBe(manifestA.files.length);
      expect(gw.getPutCount()).toBe(putsBefore);

      // Conflicting treeHash for the same versionId must FAIL without overwriting
      const conflict = await remote.putManifestAndFiles(ownerUid, manifestB, dirB, {
        readFileBuffer: (f) => cas.readBlobBufferSync(ownerUid, f.sha256),
      });
      expect(conflict.ok).toBe(false);
      expect(conflict.error).toMatch(/Conflicto de versión remota/i);

      // Remote still has manifestA intact!
      const verify = await remote.verifyVersion(ownerUid, projectId, 'v1');
      expect(verify.ok).toBe(true);
      expect(verify.actualTreeHash).toBe(manifestA.treeHash);
      const buf = await remote.readVersionFileBuffer(ownerUid, projectId, 'v1', 'app.txt');
      expect(buf?.toString('utf-8')).toBe('original remote v1\n');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('aborts upload without touching remote if a CAS blob is corrupted or missing', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, 'owner@example.com');
    const gw = createMockGateway('owner@example.com', jwk);

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-cas-corrupt-'));
    const ownerUid = 'uid-cas-retry';
    const projectId = 'proj-corrupt';

    try {
      const srcDir = path.join(tempRoot, 'src-proj');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'data.txt'), 'clean content\n');

      const cas = new LocalCasArtifactStore(tempRoot);
      const manifest = buildProjectManifestSync(srcDir, {
        ownerUid,
        projectId,
        versionId: 'v1',
        versionNumber: 1,
        label: 'v1',
        summary: 'Integrity guard',
        actorName: 'Auditor',
        trigger: 'manual',
      });
      cas.putManifestAndFilesSync(ownerUid, manifest, srcDir);
      fs.rmSync(srcDir, { recursive: true, force: true });

      // Tamper with the stored CAS blob on disk
      const sha = manifest.files[0].sha256;
      const objectsRoot = path.join(cas.getRootDir(), 'objects');
      const walkFind = (dir: string): string | null => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const abs = path.join(dir, e.name);
          if (e.isDirectory()) {
            const hit = walkFind(abs);
            if (hit) return hit;
          } else if (e.name === sha) {
            return abs;
          }
        }
        return null;
      };
      const blobFile = walkFind(objectsRoot);
      expect(blobFile).toBeTruthy();
      fs.writeFileSync(blobFile!, 'CORRUPTED BYTES');

      const remote = new GitHubArtifactStore({
        repo: BACKUP_REPO,
        branch: DEFAULT_BACKUP_BRANCH,
        gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
        sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
        authTokenProvider: () => jwt,
        fetchFn: gw.fetchFn,
      });
      const outbox = new ArtifactSyncOutbox(tempRoot, remote, { shouldPersist: true });
      outbox.recordLocalSnapshotVerified({
        ownerUid,
        projectId,
        versionId: 'v1',
        treeHash: manifest.treeHash,
        fileCount: manifest.fileCount,
        totalBytes: manifest.totalBytes,
        excludedFileCount: 0,
        sourceDir: srcDir,
      });

      const res = await outbox.flushPending(
        (u, p, v) => cas.getVersionManifest(u, p, v),
        {
          ownerUid,
          forceRetry: true,
          readBlobBuffer: (u, s) => cas.readBlobBufferSync(u, s),
        }
      );
      expect(res.succeeded).toBe(0);
      expect(res.failed).toBe(1);
      expect(gw.getPutCount()).toBe(0);
      const pending = outbox.listPendingEntries(ownerUid);
      expect(pending[0].status).toBe('pending');
      expect(pending[0].lastError).toMatch(/Integridad comprometida/i);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
