import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  handleGatewayRequest,
  type GatewayEnv,
} from '../cloudflare/minato-backup-gateway/src/index.ts';
import {
  DEFAULT_BACKUP_BRANCH,
  DEFAULT_BACKUP_REPO,
  DEFAULT_BACKUP_SHARED_NAMESPACE,
} from '../server/persistence/gatewayConfig.ts';
import {
  GitHubArtifactStore,
  LocalCasArtifactStore,
  buildProjectManifestSync,
} from '../server/persistence/projectArtifactStore.ts';

const PROJECT_ID = 'gentle-scout-bc43l';
const BACKUP_REPO = DEFAULT_BACKUP_REPO;
const KID = 'sync-existing-kid';

function makeRs256KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
  return { privateKey, jwk: { ...jwk, kid: KID, alg: 'RS256', use: 'sig' } };
}

function signTestJwt(privateKey: crypto.KeyObject, email = 'owner@example.com'): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      aud: PROJECT_ID,
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      sub: 'uid-sync-existing',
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

function createGateway(allowedEmail: string, jwk: { kty: string; n: string; e: string; kid: string; alg: string; use: string }) {
  const files = new Map<string, Buffer>();
  let putCount = 0;

  const env: GatewayEnv = {
    GITHUB_BACKUP_TOKEN: 'ghp_mock_only',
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
    return handleGatewayRequest(req, env, { fetchFn: mockGitHub, jwksOverride: [jwk] });
  };

  return { fetchFn, files, getPutCount: () => putCount };
}

describe('WorkspaceManager.syncExistingProjectsToRemote()', () => {
  let tempDataRoot = '';
  const ownerUid = 'uid-sync-existing';

  beforeAll(() => {
    tempDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-sync-existing-'));
    process.env.MINATO_DATA_DIR = tempDataRoot;
    vi.resetModules();
  });

  afterAll(() => {
    delete process.env.MINATO_DATA_DIR;
    if (tempDataRoot && fs.existsSync(tempDataRoot)) {
      fs.rmSync(tempDataRoot, { recursive: true, force: true });
    }
  });

  it('audits real local & CAS projects, skips diagnostics/metadata-only/trashed, backs up once and verifies GET + SHA-256', async () => {
    const { WorkspaceManager } = await import('../server/workspace.ts');
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, 'owner@example.com');
    const gw = createGateway('owner@example.com', jwk);
    let activeToken: string | undefined = undefined;

    const remote = new GitHubArtifactStore({
      repo: BACKUP_REPO,
      branch: DEFAULT_BACKUP_BRANCH,
      gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
      sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
      authTokenProvider: () => activeToken,
      fetchFn: gw.fetchFn,
    });

    const wm = new WorkspaceManager({ remoteArtifactStore: remote });

    // 1. Real active local project (created without remote snapshot)
    const realProj = wm.createStructuredProject({ name: 'Mi App Real', projectType: 'web' }, ownerUid);
    wm.createFile('src/main.ts', 'export const real = true;\n', true, realProj.path, undefined, ownerUid);
    wm.createFile('src/utils/math.ts', 'export const double = (n: number) => n * 2;\n', true, realProj.path, undefined, ownerUid);

    // 2. CAS-only project (sourceDir removed, blobs exist in LocalCasArtifactStore)
    const casOnlySource = path.join(tempDataRoot, 'temp-cas-only');
    fs.mkdirSync(path.join(casOnlySource, 'src'), { recursive: true });
    fs.writeFileSync(path.join(casOnlySource, 'src', 'index.js'), 'console.log("cas-only");\n');
    const cas = new LocalCasArtifactStore(tempDataRoot);
    const casOnlyManifest = buildProjectManifestSync(casOnlySource, {
      ownerUid,
      projectId: 'proj-cas-only',
      versionId: 'v1-cas',
      versionNumber: 1,
      label: 'CAS only v1',
      summary: 'Only in CAS',
      actorName: 'Auditor',
      trigger: 'manual',
    });
    cas.putManifestAndFilesSync(ownerUid, casOnlyManifest, casOnlySource);
    fs.rmSync(casOnlySource, { recursive: true, force: true });

    // 3. Synthetic E2E dir in CAS -> must be skipped
    const diagSource = path.join(tempDataRoot, 'temp-diag');
    fs.mkdirSync(diagSource, { recursive: true });
    fs.writeFileSync(path.join(diagSource, 'probe.txt'), 'probe');
    const diagManifest = buildProjectManifestSync(diagSource, {
      ownerUid,
      projectId: '_e2e_backup_test_999',
      versionId: 'v1',
      versionNumber: 1,
      label: 'diag',
      summary: 'diag',
      actorName: 'Test',
      trigger: 'manual',
    });
    cas.putManifestAndFilesSync(ownerUid, diagManifest, diagSource);
    fs.rmSync(diagSource, { recursive: true, force: true });

    // 4. Trashed project -> must be skipped
    const trashedProj = wm.createStructuredProject({ name: 'Borrador Vieja', projectType: 'web' }, ownerUid);
    wm.createFile('index.js', 'console.log("trash");\n', true, trashedProj.path, undefined, ownerUid);
    wm.trashProject(trashedProj.projectId, ownerUid);

    // Dry-run audit first (0 PUTs)
    const dryReport = await wm.syncExistingProjectsToRemote(ownerUid, { dryRun: true });
    expect(dryReport.ok).toBe(true);
    expect(dryReport.realProjectsFound).toBe(2);
    expect(dryReport.projectsBackedUp).toBe(0);
    expect(dryReport.skippedProjects.map((s) => s.reason).sort()).toEqual([
      'test_or_diagnostic',
      'trashed',
    ]);
    expect(gw.getPutCount()).toBe(0);

    // Real initial sync after user signs in with Firebase
    activeToken = jwt;
    const syncReport = await wm.syncExistingProjectsToRemote(ownerUid, { dryRun: false });
    expect(syncReport.ok).toBe(true);
    expect(syncReport.realProjectsFound).toBe(2);
    expect(syncReport.projectsBackedUp).toBe(2);
    expect(syncReport.filesSynced).toBeGreaterThanOrEqual(3);
    expect(syncReport.errors).toEqual([]);
    expect(syncReport.remoteVerification.every((v) => v.ok)).toBe(true);

    // Re-running sync is idempotent (0 new PUTs, both reported as already synced)
    const putsAfterFirst = gw.getPutCount();
    const secondReport = await wm.syncExistingProjectsToRemote(ownerUid, { dryRun: false });
    expect(secondReport.ok).toBe(true);
    expect(secondReport.projectsBackedUp).toBe(0);
    expect(secondReport.projectsAlreadySynced).toBe(2);
    expect(gw.getPutCount()).toBe(putsAfterFirst);
  });
});
