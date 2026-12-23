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
  resolveBackupGatewayConfig,
} from '../server/persistence/gatewayConfig.ts';
import { runRealBackupRecoveryE2ETest } from '../server/persistence/gatewayE2E.ts';
import {
  GitHubArtifactStore,
  LocalCasArtifactStore,
  buildProjectManifestSync,
} from '../server/persistence/projectArtifactStore.ts';

const PROJECT_ID = 'gentle-scout-bc43l';
const BACKUP_REPO = DEFAULT_BACKUP_REPO;
const KID = 'e2e-audit-kid';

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
      sub: 'uid-e2e-audit',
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

function createInProcessGitHubGateway(allowedEmail: string, jwk: { kty: string; n: string; e: string; kid: string; alg: string; use: string }) {
  const files = new Map<string, Buffer>();
  const methodsSeen: Array<{ method: string; path: string }> = [];

  const env: GatewayEnv = {
    GITHUB_BACKUP_TOKEN: 'ghp_server_only_mock_secret',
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
              content: exact.toString('base64'),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        // Simulate GitHub directory listing for immediate children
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
    return new Response(JSON.stringify({ message: 'Unhandled' }), { status: 404 });
  };

  const fetchFn: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    methodsSeen.push({ method: req.method, path: new URL(req.url).pathname });
    return handleGatewayRequest(req, env, {
      fetchFn: mockGitHub,
      jwksOverride: [jwk],
    });
  };

  return { fetchFn, files, methodsSeen };
}

describe('Backup E2E recovery, outbox auth deferral & remote project listing', () => {
  it('completes real 9-step backup, local wipe, v2 + v1 restore, SHA-256 & Node execution test', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, 'owner@example.com');
    const { fetchFn, methodsSeen } = createInProcessGitHubGateway('owner@example.com', jwk);

    const res = await runRealBackupRecoveryE2ETest({
      ownerUid: 'uid-e2e-audit',
      getToken: () => jwt,
      config: resolveBackupGatewayConfig({}),
      fetchFn,
    });

    expect(res.ok).toBe(true);
    expect(res.localWipedSimulated).toBe(true);
    expect(res.restoredV2Match).toBe(true);
    expect(res.restoredV1Match).toBe(true);
    expect(res.restoredExecutionOk).toBe(true);
    expect(res.cleanup.localTempCleaned).toBe(true);
    expect(res.cleanup.remoteCleanupStatus).toBe('manual_required');
    expect(methodsSeen.some((m) => m.method === 'DELETE')).toBe(false);

    const parsedOut = JSON.parse(res.restoredExecutionOutput || '{}') as {
      version: string;
      tag: string;
      result: number;
    };
    expect(parsedOut).toEqual({
      version: 'v2',
      tag: 'recovered-v2-verified',
      result: 84,
    });
  });

  it('defers pending outbox backups without burning retries when Firebase token is absent, then succeeds after sign-in', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, 'owner@example.com');
    const { fetchFn } = createInProcessGitHubGateway('owner@example.com', jwk);

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-outbox-audit-'));
    const projDir = path.join(tempRoot, 'real-proj');
    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projDir, 'src', 'app.ts'), 'export const ok = true;\n', 'utf-8');

    try {
      let token: string | undefined = undefined;
      const cas = new LocalCasArtifactStore(tempRoot);
      const remote = new GitHubArtifactStore({
        repo: BACKUP_REPO,
        branch: DEFAULT_BACKUP_BRANCH,
        gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
        sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
        authTokenProvider: () => token,
        fetchFn,
      });
      const outbox = new ArtifactSyncOutbox(tempRoot, remote, { shouldPersist: true });

      const manifest = buildProjectManifestSync(projDir, {
        projectId: 'real-proj-01',
        ownerUid: 'uid-e2e-audit',
        versionId: 'v1-init',
        versionNumber: 1,
        label: 'Inicial',
        summary: 'Test',
        actorName: 'Tester',
        trigger: 'manual',
      });
      cas.putManifestAndFilesSync('uid-e2e-audit', manifest, projDir);
      outbox.recordLocalSnapshotVerified({
        ownerUid: 'uid-e2e-audit',
        projectId: 'real-proj-01',
        versionId: manifest.versionId,
        treeHash: manifest.treeHash,
        fileCount: manifest.fileCount,
        totalBytes: manifest.totalBytes,
        excludedFileCount: 0,
        sourceDir: projDir,
      });

      // Attempt flush BEFORE sign-in -> must stay pending with 0 burned attempts!
      const beforeLogin = await outbox.flushPending(
        (u, p, v) => cas.getVersionManifest(u, p, v),
        { ownerUid: 'uid-e2e-audit', forceRetry: true }
      );
      expect(beforeLogin.succeeded).toBe(0);
      expect(beforeLogin.failed).toBe(1);
      const pendingAfterWait = outbox.listPendingEntries('uid-e2e-audit');
      expect(pendingAfterWait).toHaveLength(1);
      expect(pendingAfterWait[0].status).toBe('pending');
      expect(pendingAfterWait[0].attempts).toBe(0);

      // Now user signs in -> force flush succeeds!
      token = jwt;
      const afterLogin = await outbox.flushPending(
        (u, p, v) => cas.getVersionManifest(u, p, v),
        { ownerUid: 'uid-e2e-audit', forceRetry: true }
      );
      expect(afterLogin.succeeded).toBe(1);
      expect(afterLogin.failed).toBe(0);
      expect(outbox.getProjectStatus('uid-e2e-audit', 'real-proj-01')?.persistenceStatus).toBe(
        'BACKED_UP_VERIFIED'
      );
      expect(outbox.listOwnerUidsWithPending()).toEqual([]);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('lists real remote projects while excluding _diagnostics and _e2e_backup_test_* and surfaces HTTP 403', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, 'owner@example.com');
    const { fetchFn, files } = createInProcessGitHubGateway('owner@example.com', jwk);

    files.set('minato-backups/shared/_diagnostics/probe.json', Buffer.from('{}'));
    files.set('minato-backups/shared/_e2e_backup_test_123/versions/v1/manifest.json', Buffer.from('{}'));
    files.set('minato-backups/shared/proj-alpha/versions/v1/manifest.json', Buffer.from('{}'));
    files.set('minato-backups/shared/proj-beta/versions/v1/manifest.json', Buffer.from('{}'));

    const allowedStore = new GitHubArtifactStore({
      repo: BACKUP_REPO,
      branch: DEFAULT_BACKUP_BRANCH,
      gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
      sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
      authTokenProvider: () => jwt,
      fetchFn,
    });
    expect(await allowedStore.listBackedUpProjects('uid-e2e-audit')).toEqual([
      'proj-alpha',
      'proj-beta',
    ]);
    expect(
      await allowedStore.listBackedUpProjects('uid-e2e-audit', { includeDiagnostics: true })
    ).toEqual(['_diagnostics', '_e2e_backup_test_123', 'proj-alpha', 'proj-beta']);

    const unauthorizedJwt = signTestJwt(privateKey, 'blocked@example.com');
    const deniedStore = new GitHubArtifactStore({
      repo: BACKUP_REPO,
      branch: DEFAULT_BACKUP_BRANCH,
      gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
      sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
      authTokenProvider: () => unauthorizedJwt,
      fetchFn,
    });
    await expect(deniedStore.listBackedUpProjects('uid-blocked')).rejects.toThrow(/403/);
  });
});
