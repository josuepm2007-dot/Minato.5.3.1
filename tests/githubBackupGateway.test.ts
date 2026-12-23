import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  handleGatewayRequest,
  type GatewayEnv,
} from '../cloudflare/minato-backup-gateway/src/index.ts';
import {
  clearActiveFirebaseIdToken,
  getActiveFirebaseIdToken,
  setActiveFirebaseIdToken,
} from '../server/persistence/githubGatewayAuth.ts';
import {
  GitHubArtifactStore,
  LocalCasArtifactStore,
  buildProjectManifestSync,
  computeFileSha256ChunkedSync,
} from '../server/persistence/projectArtifactStore.ts';

/**
 * Automated verification of the Cloudflare Workers Shared Backup Gateway
 * wired end-to-end with GitHubArtifactStore (gateway mode) and LocalCasArtifactStore.
 *
 * NOTE: Uses a real RS256 keypair and an in-process mock GitHub upstream.
 * Does NOT claim deployment to Cloudflare or connectivity to real github.com.
 */

const PROJECT_ID = 'gentle-scout-bc43l';
const BACKUP_REPO = 'josuepm2007-dot/MINATO-PROJECT-BACKUPS';
const MAIN_REPO = 'josuepm2007-dot/Minato.5.1.0';
const SHARED_NS = 'shared';
const TEST_GH_TOKEN = 'ghp_server_only_cloudflare_secret_DO_NOT_LEAK';
const KID = 'test-firebase-kid-1';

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

function signTestFirebaseJwt(
  privateKey: crypto.KeyObject,
  overrides: Partial<{
    sub: string;
    email: string;
    email_verified: boolean;
    exp: number;
    iat: number;
    auth_time: number;
    aud: string;
    iss: string;
  }> = {}
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      aud: overrides.aud ?? PROJECT_ID,
      iss: overrides.iss ?? `https://securetoken.google.com/${PROJECT_ID}`,
      sub: overrides.sub ?? 'uid-account-a',
      email: overrides.email ?? 'claudeone93@gmail.com',
      email_verified: overrides.email_verified ?? true,
      iat: overrides.iat ?? now - 10,
      auth_time: overrides.auth_time ?? now - 10,
      exp: overrides.exp ?? now + 3600,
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

function createInProcessGitHubFetch() {
  const files = new Map<string, { content: Buffer; sha: string }>();
  const blobs = new Map<string, Buffer>();
  const seenAuthHeaders: string[] = [];
  let blobApiHits = 0;

  const fetchFn: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const auth = req.headers.get('Authorization') || '';
    seenAuthHeaders.push(auth);
    if (auth !== `Bearer ${TEST_GH_TOKEN}`) {
      return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
    }

    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'repos' || parts.length < 3) {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    const repoFull = `${parts[1]}/${parts[2]}`;
    if (repoFull !== BACKUP_REPO) {
      return new Response(JSON.stringify({ message: 'Should never reach non-backup repo' }), { status: 403 });
    }

    if (parts.length === 3 && req.method === 'GET') {
      return new Response(
        JSON.stringify({ full_name: repoFull, private: true, archived: false }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (parts[3] === 'git' && parts[4] === 'blobs' && parts[5] && req.method === 'GET') {
      blobApiHits += 1;
      const buf = blobs.get(decodeURIComponent(parts[5]));
      if (!buf) return new Response(JSON.stringify({ message: 'Blob not found' }), { status: 404 });
      return new Response(buf, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    }

    if (parts[3] === 'contents') {
      const decodedPath = parts.slice(4).map((s) => decodeURIComponent(s)).join('/');
      const key = `${repoFull}::${decodedPath}`;
      if (req.method === 'GET') {
        const stored = files.get(key);
        if (stored) {
          const isLarge = stored.content.length > 1024 * 1024;
          return new Response(
            JSON.stringify({
              type: 'file',
              name: path.posix.basename(decodedPath),
              path: decodedPath,
              sha: stored.sha,
              size: stored.content.length,
              encoding: isLarge ? 'none' : 'base64',
              content: isLarge ? '' : stored.content.toString('base64'),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        const prefix = `${repoFull}::${decodedPath ? `${decodedPath}/` : ''}`;
        const childMap = new Map<string, 'file' | 'dir'>();
        for (const k of files.keys()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          const slashIdx = rest.indexOf('/');
          childMap.set(slashIdx === -1 ? rest : rest.slice(0, slashIdx), slashIdx === -1 ? 'file' : 'dir');
        }
        if (childMap.size > 0) {
          return new Response(
            JSON.stringify(Array.from(childMap.entries()).map(([name, type]) => ({ name, type }))),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }

      if (req.method === 'PUT') {
        const body = (await req.json()) as { content?: string; branch?: string };
        expect(body.branch).toBe('main');
        const content = Buffer.from(body.content || '', 'base64');
        const sha = gitBlobSha(content);
        files.set(key, { content, sha });
        blobs.set(sha, content);
        return new Response(
          JSON.stringify({ content: { path: decodedPath, sha, size: content.length } }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    return new Response(JSON.stringify({ message: 'Method Not Allowed' }), { status: 405 });
  };

  return {
    fetchFn,
    getKeys: () => Array.from(files.keys()),
    getSeenAuthHeaders: () => seenAuthHeaders,
    getBlobApiHits: () => blobApiHits,
  };
}

function collectHashes(rootDir: string, cur = rootDir): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
    const abs = path.join(cur, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of collectHashes(rootDir, abs)) map.set(k, v);
    } else if (entry.isFile()) {
      map.set(path.relative(rootDir, abs).split(path.sep).join('/'), computeFileSha256ChunkedSync(abs));
    }
  }
  return map;
}

describe('Cloudflare Workers Shared Backup Gateway — multi-account & security suite', () => {
  const { privateKey, jwk } = makeRs256KeyPair();
  const ghMock = createInProcessGitHubFetch();
  const workerEnv: GatewayEnv = {
    GITHUB_BACKUP_TOKEN: TEST_GH_TOKEN,
    GITHUB_BACKUP_REPO: BACKUP_REPO,
    GITHUB_BACKUP_BRANCH: 'main',
    FIREBASE_PROJECT_ID: PROJECT_ID,
    ALLOWED_EMAILS: 'claudeone93@gmail.com, second.authorized@gmail.com',
    SHARED_NAMESPACE: SHARED_NS,
  };

  const gatewayFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const res = await handleGatewayRequest(req, workerEnv, {
      fetchFn: ghMock.fetchFn,
      githubApiBaseUrl: 'https://api.github.com',
      jwksOverride: [jwk],
    });
    // Verify GitHub token NEVER leaks back to caller headers or JSON payloads
    const headerBlob = Array.from(res.headers.values()).join(' ');
    expect(headerBlob).not.toContain(TEST_GH_TOKEN);
    const cloned = res.clone();
    if ((res.headers.get('Content-Type') || '').includes('application/json')) {
      expect(await cloned.text()).not.toContain(TEST_GH_TOKEN);
    }
    return res;
  };

  const tokenA = signTestFirebaseJwt(privateKey, { sub: 'uid-account-a', email: 'claudeone93@gmail.com' });
  const tokenB = signTestFirebaseJwt(privateKey, { sub: 'uid-account-b', email: 'second.authorized@gmail.com' });
  const tokenIntruder = signTestFirebaseJwt(privateKey, { sub: 'uid-intruder', email: 'intruder@evil.com' });
  const tokenUnverified = signTestFirebaseJwt(privateKey, {
    sub: 'uid-unverified',
    email: 'claudeone93@gmail.com',
    email_verified: false,
  });
  const tokenExpired = signTestFirebaseJwt(privateKey, {
    sub: 'uid-expired',
    email: 'claudeone93@gmail.com',
    exp: Math.floor(Date.now() / 1000) - 120,
  });

  let tmpRoot = '';

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-gw-test-'));
    clearActiveFirebaseIdToken();
  });

  afterAll(() => {
    clearActiveFirebaseIdToken();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('caches Firebase ID Tokens strictly in memory and clears on logout', () => {
    setActiveFirebaseIdToken('uid-account-a', tokenA);
    expect(getActiveFirebaseIdToken('uid-account-a')).toBe(tokenA);
    expect(getActiveFirebaseIdToken('uid-account-b')).toBeUndefined();
    clearActiveFirebaseIdToken('uid-account-a');
    expect(getActiveFirebaseIdToken('uid-account-a')).toBeUndefined();
    setActiveFirebaseIdToken('uid-expired', tokenExpired);
    expect(getActiveFirebaseIdToken('uid-expired')).toBeUndefined();
  });

  it('allows two different authorized accounts to share the exact same backups bidirectionally (zero GitHub token in MINATO)', async () => {
    setActiveFirebaseIdToken('uid-account-a', tokenA);
    setActiveFirebaseIdToken('uid-account-b', tokenB);

    const store = new GitHubArtifactStore({
      repo: BACKUP_REPO,
      branch: 'main',
      gatewayUrl: 'https://minato-backup-gateway.example.workers.dev',
      sharedNamespace: SHARED_NS,
      authTokenProvider: (uid) => getActiveFirebaseIdToken(uid),
      fetchFn: gatewayFetch,
    });
    expect(store.isGatewayMode()).toBe(true);
    expect(store.isConfigured()).toBe(true);

    // Account A creates project v1 with nested folders, special chars, 0-byte file, and >1 MB asset
    const projId = 'proj-shared-gw';
    const dirA = path.join(tmpRoot, 'account-a-proj');
    const casA = path.join(tmpRoot, 'account-a-cas');
    fs.mkdirSync(path.join(dirA, 'src', 'components'), { recursive: true });
    fs.mkdirSync(path.join(dirA, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'package.json'), JSON.stringify({ name: projId, version: '1.0.0' }));
    fs.writeFileSync(path.join(dirA, 'src', 'components', 'nota #1 (100%).md'), 'Compartido A -> B\n');
    fs.writeFileSync(path.join(dirA, 'empty.txt'), '');
    const bigBuf = Buffer.alloc(1_120_000, 0x42);
    fs.writeFileSync(path.join(dirA, 'assets', 'data.bin'), bigBuf);

    const hashesV1 = collectHashes(dirA);
    const localCas = new LocalCasArtifactStore(casA);
    const manifestV1 = buildProjectManifestSync(dirA, {
      ownerUid: 'uid-account-a',
      projectId: projId,
      versionId: 'v1',
      versionNumber: 1,
      label: 'v1 from Account A',
      summary: 'Shared gateway backup',
      actorName: 'Account A',
      trigger: 'manual',
    });
    expect((await localCas.putManifestAndFiles('uid-account-a', manifestV1, dirA)).ok).toBe(true);

    const writeA = await store.putManifestAndFiles('uid-account-a', manifestV1, dirA);
    expect(writeA.ok).toBe(true);
    expect(writeA.verified).toBe(true);
    expect(store.getRemoteStateCode()).toBe('BACKUP_REMOTE_VERIFIED');
    expect(ghMock.getKeys().every((k) => k.startsWith(`${BACKUP_REPO}::minato-backups/${SHARED_NS}/`))).toBe(true);
    expect(ghMock.getBlobApiHits()).toBeGreaterThan(0);

    // Account B (different UID, NO local files, NO GitHub token) lists, verifies & recovers Account A's backup
    const versionsSeenByB = await store.listProjectVersions('uid-account-b', projId);
    expect(versionsSeenByB.map((v) => v.versionId)).toEqual(['v1']);

    const verifyByB = await store.verifyVersion('uid-account-b', projId, 'v1');
    expect(verifyByB.ok).toBe(true);
    expect(verifyByB.actualTreeHash).toBe(manifestV1.treeHash);

    const recoveredDirB = path.join(tmpRoot, 'account-b-recovered');
    const restoreB = await store.restoreVersionToDir('uid-account-b', projId, 'v1', recoveredDirB);
    expect(restoreB.ok).toBe(true);
    expect(restoreB.status).toBe('RECOVERED_VERIFIED');
    expect(store.getRemoteStateCode()).toBe('RECOVERY_REMOTE_VERIFIED');

    const recoveredHashesB = collectHashes(recoveredDirB);
    expect(recoveredHashesB.size).toBe(hashesV1.size);
    for (const [rel, sha] of hashesV1.entries()) {
      expect(recoveredHashesB.get(rel)).toBe(sha);
    }

    // Account B modifies project and uploads v2; Account A sees and verifies v2
    fs.writeFileSync(path.join(recoveredDirB, 'src', 'from-b.ts'), 'export const by = "account-b";\n');
    const manifestV2 = buildProjectManifestSync(recoveredDirB, {
      ownerUid: 'uid-account-b',
      projectId: projId,
      versionId: 'v2',
      versionNumber: 2,
      label: 'v2 from Account B',
      summary: 'Bidirectional test',
      actorName: 'Account B',
      trigger: 'manual',
    });
    const writeB = await store.putManifestAndFiles('uid-account-b', manifestV2, recoveredDirB);
    expect(writeB.ok).toBe(true);
    const versionsSeenByA = await store.listProjectVersions('uid-account-a', projId);
    expect(versionsSeenByA.map((v) => v.versionId)).toEqual(['v2', 'v1']);
    expect((await store.verifyVersion('uid-account-a', projId, 'v2')).ok).toBe(true);

    // Every upstream GitHub request used ONLY the Cloudflare secret, never the Firebase JWT
    expect(ghMock.getSeenAuthHeaders().every((h) => h === `Bearer ${TEST_GH_TOKEN}`)).toBe(true);
  });

  it('rejects unauthorized emails, unverified emails, expired/tampered JWTs, and missing allowlist', async () => {
    const base = `https://minato-backup-gateway.example.workers.dev/repos/${BACKUP_REPO}/contents/minato-backups/${SHARED_NS}/proj-shared-gw/versions`;

    const call = (token?: string, envOverride?: GatewayEnv) =>
      handleGatewayRequest(
        new Request(base, {
          method: 'GET',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        }),
        envOverride || workerEnv,
        { fetchFn: ghMock.fetchFn, jwksOverride: [jwk] }
      );

    expect((await call(undefined)).status).toBe(401);
    expect((await call(tokenExpired)).status).toBe(401);
    expect((await call(`${tokenA.slice(0, -4)}XXXX`)).status).toBe(401);
    expect((await call(tokenUnverified)).status).toBe(403);
    expect((await call(tokenIntruder)).status).toBe(403);
    expect((await call(tokenA, { ...workerEnv, ALLOWED_EMAILS: '' })).status).toBe(403);
  });

  it('strictly blocks access to other repositories, main MINATO repo, path traversal, wrong branch, and DELETE', async () => {
    const gwOrigin = 'https://minato-backup-gateway.example.workers.dev';
    const reqWithA = (urlPath: string, method = 'GET') =>
      handleGatewayRequest(
        new Request(`${gwOrigin}${urlPath}`, {
          method,
          headers: { Authorization: `Bearer ${tokenA}` },
        }),
        workerEnv,
        { fetchFn: ghMock.fetchFn, jwksOverride: [jwk] }
      );

    // Main repo & other repo blocked
    expect((await reqWithA(`/repos/${MAIN_REPO}`)).status).toBe(403);
    expect((await reqWithA(`/repos/someone/other-private-repo/contents/minato-backups/shared/x`)).status).toBe(403);
    // Path traversal & outside shared namespace blocked
    expect((await reqWithA(`/repos/${BACKUP_REPO}/contents/README.md`)).status).toBe(403);
    expect((await reqWithA(`/repos/${BACKUP_REPO}/contents/minato-backups/other-user/proj`)).status).toBe(403);
    expect((await reqWithA(`/repos/${BACKUP_REPO}/contents/minato-backups/shared/%2e%2e/secret`)).status).toBe(403);
    // Arbitrary branch blocked
    expect((await reqWithA(`/repos/${BACKUP_REPO}/contents/minato-backups/shared/proj?ref=evil-branch`)).status).toBe(403);
    // DELETE blocked
    expect((await reqWithA(`/repos/${BACKUP_REPO}/contents/minato-backups/shared/proj/a`, 'DELETE')).status).toBe(405);
    // Invalid blob SHA blocked
    expect((await reqWithA(`/repos/${BACKUP_REPO}/git/blobs/not-a-sha`)).status).toBe(400);
    // Health endpoint returns ok without revealing repo or secrets
    const health = await reqWithA('/health');
    expect(health.status).toBe(200);
    const healthText = await health.text();
    expect(healthText).not.toContain(TEST_GH_TOKEN);
    expect(healthText).not.toContain('claudeone93');
  });
});
