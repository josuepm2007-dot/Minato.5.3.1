import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  handleGatewayRequest,
  type GatewayEnv,
} from '../cloudflare/minato-backup-gateway/src/index.ts';
import {
  DEFAULT_BACKUP_BRANCH,
  DEFAULT_BACKUP_GATEWAY_URL,
  DEFAULT_BACKUP_REPO,
  DEFAULT_BACKUP_SHARED_NAMESPACE,
  applyDefaultBackupGatewayEnv,
  resolveBackupGatewayConfig,
  runGatewayDiagnostic,
} from '../server/persistence/gatewayConfig.ts';

const PROJECT_ID = 'gentle-scout-bc43l';
const BACKUP_REPO = DEFAULT_BACKUP_REPO;
const KID = 'diag-test-kid-1';
const TEST_GH_SECRET = 'ghp_unit_test_secret_NEVER_EXPOSED';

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

function signTestJwt(
  privateKey: crypto.KeyObject,
  email: string,
  sub = 'uid-diag-user'
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      aud: PROJECT_ID,
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      sub,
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

function makeGatewayBackedFetch(opts: {
  allowedEmail: string;
  jwk: { kty: string; n: string; e: string; kid: string; alg: string; use: string };
  corruptReadByte?: boolean;
}) {
  const files = new Map<string, Buffer>();
  const methodsSeen: Array<{ method: string; path: string }> = [];

  const env: GatewayEnv = {
    GITHUB_BACKUP_TOKEN: TEST_GH_SECRET,
    GITHUB_BACKUP_REPO: BACKUP_REPO,
    GITHUB_BACKUP_BRANCH: DEFAULT_BACKUP_BRANCH,
    FIREBASE_PROJECT_ID: PROJECT_ID,
    ALLOWED_EMAILS: opts.allowedEmail,
    SHARED_NAMESPACE: DEFAULT_BACKUP_SHARED_NAMESPACE,
  };

  const mockGitHubFetch: typeof fetch = async (input, init) => {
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
      const filePath = parts.slice(4).map(decodeURIComponent).join('/');
      if (req.method === 'PUT') {
        const body = (await req.json()) as { content: string };
        files.set(filePath, Buffer.from(body.content, 'base64'));
        return new Response(JSON.stringify({ content: { path: filePath } }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (req.method === 'GET') {
        const stored = files.get(filePath);
        if (!stored) {
          return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
        }
        const out = opts.corruptReadByte ? Buffer.concat([stored, Buffer.from('X')]) : stored;
        return new Response(
          JSON.stringify({
            encoding: 'base64',
            size: out.length,
            content: out.toString('base64'),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }
    return new Response(JSON.stringify({ message: 'Unhandled' }), { status: 404 });
  };

  const gatewayFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    methodsSeen.push({ method: req.method, path: new URL(req.url).pathname });
    return handleGatewayRequest(req, env, {
      fetchFn: mockGitHubFetch,
      jwksOverride: [opts.jwk],
    });
  };

  return { gatewayFetch, files, methodsSeen };
}

describe('Cloudflare Backup Gateway config & diagnostic runner', () => {
  it('applies non-secret defaults only when unset and direct PAT is absent', () => {
    const env: NodeJS.ProcessEnv = {};
    const cfg = applyDefaultBackupGatewayEnv(env);
    expect(cfg.mode).toBe('gateway');
    expect(cfg.gatewayUrl).toBe(DEFAULT_BACKUP_GATEWAY_URL);
    expect(cfg.repo).toBe(DEFAULT_BACKUP_REPO);
    expect(cfg.branch).toBe(DEFAULT_BACKUP_BRANCH);
    expect(cfg.sharedNamespace).toBe(DEFAULT_BACKUP_SHARED_NAMESPACE);
    expect(cfg.deleteSupportedByGateway).toBe(false);

    const directEnv: NodeJS.ProcessEnv = {
      MINATO_GITHUB_BACKUP_TOKEN: 'ghp_override',
      MINATO_GITHUB_BACKUP_REPO: 'owner/custom-backups',
    };
    const directCfg = applyDefaultBackupGatewayEnv(directEnv);
    expect(directCfg.mode).toBe('direct_pat');
    expect(directEnv.MINATO_GITHUB_BACKUP_GATEWAY_URL).toBeUndefined();
  });

  it('fails closed without touching GitHub when no Firebase ID Token is cached', async () => {
    const { jwk } = makeRs256KeyPair();
    const { gatewayFetch, files, methodsSeen } = makeGatewayBackedFetch({
      allowedEmail: 'allowed@example.com',
      jwk,
    });
    const res = await runGatewayDiagnostic({
      uid: 'uid-none',
      getToken: () => undefined,
      config: resolveBackupGatewayConfig({}),
      fetchFn: gatewayFetch,
    });
    expect(res.ok).toBe(false);
    expect(res.diagnosticPath).toBeNull();
    expect(files.size).toBe(0);
    expect(methodsSeen.map((m) => m.path)).toEqual(['/health']);
    expect(res.steps.find((s) => s.id === 'firebase_auth')?.status).toBe('failed');
  });

  it('completes real protocol flow (auth, repo, PUT, GET, SHA-256) under _diagnostics/ without DELETE or token leaks', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, 'allowed@example.com');
    const { gatewayFetch, files, methodsSeen } = makeGatewayBackedFetch({
      allowedEmail: 'allowed@example.com',
      jwk,
    });

    const res = await runGatewayDiagnostic({
      uid: 'uid-diag-user',
      email: 'allowed@example.com',
      getToken: () => jwt,
      config: resolveBackupGatewayConfig({}),
      fetchFn: gatewayFetch,
    });

    expect(res.ok).toBe(true);
    expect(res.repoPrivate).toBe(true);
    expect(res.sha256Match).toBe(true);
    expect(res.expectedSha256).toBe(res.actualSha256);
    expect(res.diagnosticPath).toMatch(
      /^minato-backups\/shared\/_diagnostics\/gateway-probe-.*\.json$/
    );
    expect(files.size).toBe(1);
    expect(methodsSeen.some((m) => m.method === 'DELETE')).toBe(false);
    expect(res.cleanup.attempted).toBe(false);
    expect(res.cleanup.status).toBe('manual_required');

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(jwt);
    expect(serialized).not.toContain(TEST_GH_SECRET);
  });

  it('reports auth failure when email is not allowed by gateway', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, 'other@example.com');
    const { gatewayFetch, files } = makeGatewayBackedFetch({
      allowedEmail: 'allowed@example.com',
      jwk,
    });

    const res = await runGatewayDiagnostic({
      uid: 'uid-other',
      email: 'other@example.com',
      getToken: () => jwt,
      config: resolveBackupGatewayConfig({}),
      fetchFn: gatewayFetch,
    });

    expect(res.ok).toBe(false);
    expect(res.steps.find((s) => s.id === 'firebase_auth')?.status).toBe('failed');
    expect(res.steps.find((s) => s.id === 'firebase_auth')?.httpStatus).toBe(403);
    expect(files.size).toBe(0);
  });

  it('detects SHA-256 mismatch when read content differs', async () => {
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, 'allowed@example.com');
    const { gatewayFetch } = makeGatewayBackedFetch({
      allowedEmail: 'allowed@example.com',
      jwk,
      corruptReadByte: true,
    });

    const res = await runGatewayDiagnostic({
      uid: 'uid-diag-user',
      getToken: () => jwt,
      config: resolveBackupGatewayConfig({}),
      fetchFn: gatewayFetch,
    });

    expect(res.ok).toBe(false);
    expect(res.sha256Match).toBe(false);
    expect(res.steps.find((s) => s.id === 'sha256_verify')?.status).toBe('failed');
  });
});
