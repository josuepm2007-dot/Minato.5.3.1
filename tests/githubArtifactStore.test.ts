import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GitHubArtifactStore,
  LocalCasArtifactStore,
  buildProjectManifestSync,
  computeFileSha256ChunkedSync,
} from '../server/persistence/projectArtifactStore.ts';

/**
 * Local loopback HTTP protocol test suite for GitHubArtifactStore.
 *
 * IMPORTANT: These tests validate the GitHub REST API v3 protocol, encoding,
 * security guards, >1 MB Git Blob raw fallback, SHA-256 verification, and
 * full A–J backup/delete/recovery flow against an in-process loopback server.
 * They do NOT test or claim connectivity with real github.com.
 */

interface MockRepoConfig {
  private: boolean;
  archived?: boolean;
  forceErrorStatus?: number | null;
}

interface StoredObject {
  content: Buffer;
  sha: string;
}

function gitBlobSha(buf: Buffer): string {
  const header = Buffer.from(`blob ${buf.length}\0`, 'utf-8');
  return crypto.createHash('sha1').update(header).update(buf).digest('hex');
}

function startLoopbackGitHubServer(repos: Map<string, MockRepoConfig>) {
  const files = new Map<string, StoredObject>(); // key: `${repo}::${decodedPath}`
  const blobs = new Map<string, Buffer>(); // key: git sha
  let blobApiHits = 0;

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad credentials' }));
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const parts = reqUrl.pathname.split('/').filter(Boolean);
    // /repos/:owner/:repo
    if (parts[0] !== 'repos' || parts.length < 3) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Not Found' }));
      return;
    }

    const repoFull = `${parts[1]}/${parts[2]}`;
    const cfg = repos.get(repoFull);
    if (!cfg) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Not Found' }));
      return;
    }

    if (cfg.forceErrorStatus) {
      res.writeHead(cfg.forceErrorStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: `Injected HTTP ${cfg.forceErrorStatus}` }));
      return;
    }

    // GET /repos/:owner/:repo
    if (parts.length === 3 && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          full_name: repoFull,
          private: cfg.private,
          archived: Boolean(cfg.archived),
        })
      );
      return;
    }

    // GET /repos/:owner/:repo/git/blobs/:sha
    if (parts[3] === 'git' && parts[4] === 'blobs' && parts[5] && req.method === 'GET') {
      blobApiHits += 1;
      const sha = decodeURIComponent(parts[5]);
      const buf = blobs.get(sha);
      if (!buf) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Blob Not Found' }));
        return;
      }
      if ((req.headers.accept || '').includes('raw')) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(buf);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          sha,
          size: buf.length,
          encoding: 'base64',
          content: buf.toString('base64'),
        })
      );
      return;
    }

    // /repos/:owner/:repo/contents/...
    if (parts[3] === 'contents') {
      const decodedPath = parts.slice(4).map((s) => decodeURIComponent(s)).join('/');
      const key = `${repoFull}::${decodedPath}`;

      if (req.method === 'GET') {
        const stored = files.get(key);
        if (stored) {
          const isLarge = stored.content.length > 1024 * 1024;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'file',
              name: path.posix.basename(decodedPath),
              path: decodedPath,
              sha: stored.sha,
              size: stored.content.length,
              encoding: isLarge ? 'none' : 'base64',
              content: isLarge ? '' : stored.content.toString('base64'),
            })
          );
          return;
        }

        // Check directory listing
        const prefix = `${repoFull}::${decodedPath ? `${decodedPath}/` : ''}`;
        const childMap = new Map<string, 'file' | 'dir'>();
        for (const k of files.keys()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          const slashIdx = rest.indexOf('/');
          if (slashIdx === -1) {
            childMap.set(rest, 'file');
          } else {
            childMap.set(rest.slice(0, slashIdx), 'dir');
          }
        }
        if (childMap.size > 0) {
          const listing = Array.from(childMap.entries()).map(([name, type]) => ({
            name,
            type,
            path: decodedPath ? `${decodedPath}/${name}` : name,
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(listing));
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Not Found' }));
        return;
      }

      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
            content?: string;
          };
          const content = Buffer.from(body.content || '', 'base64');
          const sha = gitBlobSha(content);
          files.set(key, { content, sha });
          blobs.set(sha, content);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              content: {
                path: decodedPath,
                sha,
                size: content.length,
              },
            })
          );
        });
        return;
      }
    }

    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Method Not Allowed' }));
  });

  return {
    start: () =>
      new Promise<string>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          if (addr && typeof addr === 'object') {
            resolve(`http://127.0.0.1:${addr.port}`);
          }
        });
      }),
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
    getStoredKeys: () => Array.from(files.keys()),
    getBlobApiHits: () => blobApiHits,
  };
}

function collectFilesRecursive(rootDir: string, currentDir = rootDir): Map<string, string> {
  const result = new Map<string, string>();
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of collectFilesRecursive(rootDir, abs).entries()) {
        result.set(k, v);
      }
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, abs).split(path.sep).join('/');
      result.set(rel, computeFileSha256ChunkedSync(abs));
    }
  }
  return result;
}

describe('GitHubArtifactStore — loopback HTTP protocol verification', () => {
  const repos = new Map<string, MockRepoConfig>([
    ['owner/private-backup', { private: true }],
    ['owner/public-repo', { private: false }],
    ['owner/archived-private', { private: true, archived: true }],
    ['owner/failing-repo', { private: true, forceErrorStatus: null }],
    ['josuepm2007-dot/Minato.5.1.0', { private: true }],
  ]);

  const mock = startLoopbackGitHubServer(repos);
  let apiBaseUrl = '';
  let tmpRoot = '';

  beforeAll(async () => {
    apiBaseUrl = await mock.start();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-gh-loopback-'));
  });

  afterAll(async () => {
    await mock.stop();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reports REMOTE_BACKUP_NOT_CONFIGURED when token or repo is missing', () => {
    const store = new GitHubArtifactStore({ token: '', repo: '' });
    expect(store.isConfigured()).toBe(false);
    expect(store.getRemoteStateCode()).toBe('REMOTE_BACKUP_NOT_CONFIGURED');
    expect(store.getStatus().detail).toContain('REMOTE_BACKUP_NOT_CONFIGURED');
  });

  it('hard-blocks the main MINATO repository from being used for backups', async () => {
    const srcDir = path.join(tmpRoot, 'proj-main-block');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'index.ts'), 'export const x = 1;\n');
    const manifest = buildProjectManifestSync(srcDir, {
      ownerUid: 'u-test',
      projectId: 'proj-main-block',
      versionId: 'v1',
      versionNumber: 1,
      label: 'v1',
      summary: 'main repo guard',
      actorName: 'test',
      trigger: 'manual',
    });
    const store = new GitHubArtifactStore({
      token: 'ghp_loopback_dummy_token',
      repo: 'josuepm2007-dot/Minato.5.1.0',
      apiBaseUrl,
    });
    const res = await store.putManifestAndFiles('u-test', manifest, srcDir);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('repositorio principal');
    expect(store.getRemoteStateCode()).toBe('REMOTE_BACKUP_FAILED');
  });

  it('hard-blocks public repositories and archived private repositories', async () => {
    const srcDir = path.join(tmpRoot, 'proj-vis-block');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'app.ts'), 'console.log("hi");\n');
    const manifest = buildProjectManifestSync(srcDir, {
      ownerUid: 'u-test',
      projectId: 'proj-vis-block',
      versionId: 'v1',
      versionNumber: 1,
      label: 'v1',
      summary: 'visibility guard',
      actorName: 'test',
      trigger: 'manual',
    });

    const pubStore = new GitHubArtifactStore({
      token: 'ghp_loopback_dummy_token',
      repo: 'owner/public-repo',
      apiBaseUrl,
    });
    const pubRes = await pubStore.putManifestAndFiles('u-test', manifest, srcDir);
    expect(pubRes.ok).toBe(false);
    expect(pubRes.error).toContain('NO es privado');
    expect(pubStore.getRemoteStateCode()).toBe('REMOTE_BACKUP_FAILED');

    const archStore = new GitHubArtifactStore({
      token: 'ghp_loopback_dummy_token',
      repo: 'owner/archived-private',
      apiBaseUrl,
    });
    const archRes = await archStore.putManifestAndFiles('u-test', manifest, srcDir);
    expect(archRes.ok).toBe(false);
    expect(archRes.error).toContain('archivado');
    expect(archStore.getRemoteStateCode()).toBe('REMOTE_BACKUP_FAILED');
  });

  it('executes full A–J backup, verify, delete local, recover & SHA-256 compare cycle (including special chars, 0-byte, and >1 MB blob fallback)', async () => {
    const ownerUid = 'owner-loopback-1';
    const projectId = 'proj-loopback-aj';
    const versionId = '20261222_v1';

    // A & B: Create project with nested folders, special chars, 0-byte file, and >1 MB binary asset
    const workspaceDir = path.join(tmpRoot, 'workspace-original');
    const casRoot = path.join(tmpRoot, 'local-cas');
    fs.mkdirSync(path.join(workspaceDir, 'src', 'features'), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, 'assets'), { recursive: true });

    fs.writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: projectId, version: '1.0.0' }, null, 2));
    fs.writeFileSync(path.join(workspaceDir, 'src', 'index.ts'), 'export const greet = () => "hola";\n');
    fs.writeFileSync(
      path.join(workspaceDir, 'src', 'features', 'nota #1 (100% ok).md'),
      '# Prueba de codificación\nCaracteres: # ? % & espacios\n'
    );
    fs.writeFileSync(path.join(workspaceDir, 'docs', 'empty.txt'), '');
    // 1.15 MB deterministic buffer -> forces GitHub Contents API to omit `content` and use /git/blobs/:sha
    const largeBuf = Buffer.alloc(1_150_000);
    for (let i = 0; i < largeBuf.length; i += 1) {
      largeBuf[i] = (i * 31 + 7) % 256;
    }
    fs.writeFileSync(path.join(workspaceDir, 'assets', 'large-bundle.bin'), largeBuf);

    const originalHashes = collectFilesRecursive(workspaceDir);
    expect(originalHashes.size).toBe(5);

    // C: Build SHA-256 manifest and store version in LocalCasArtifactStore (BACKUP_LOCAL_VERIFIED)
    const localCas = new LocalCasArtifactStore(casRoot);
    const manifest = buildProjectManifestSync(workspaceDir, {
      ownerUid,
      projectId,
      versionId,
      versionNumber: 1,
      label: 'v1 loopback',
      summary: 'A-J loopback test',
      actorName: 'test-runner',
      trigger: 'manual',
    });
    const localWrite = await localCas.putManifestAndFiles(ownerUid, manifest, workspaceDir);
    expect(localWrite.ok).toBe(true);
    expect(localWrite.verified).toBe(true);

    // D: Back up to loopback private GitHub repo
    const ghStore = new GitHubArtifactStore({
      token: 'ghp_loopback_dummy_token',
      repo: 'owner/private-backup',
      apiBaseUrl,
    });
    expect(ghStore.getRemoteStateCode()).toBe('BACKUP_LOCAL_VERIFIED');

    const remoteWrite = await ghStore.putManifestAndFiles(ownerUid, manifest, workspaceDir);
    expect(remoteWrite.ok).toBe(true);
    expect(remoteWrite.verified).toBe(true);
    expect(remoteWrite.storedBlobs).toBe(5);
    expect(ghStore.getRemoteStateCode()).toBe('BACKUP_REMOTE_VERIFIED');

    // E: Confirm files actually exist in loopback GitHub store and >1 MB used Git Blob raw API
    const storedKeys = mock.getStoredKeys();
    expect(storedKeys.some((k) => k.endsWith('/manifest.json'))).toBe(true);
    expect(storedKeys.some((k) => k.endsWith('/files/src/features/nota #1 (100% ok).md'))).toBe(true);
    expect(storedKeys.some((k) => k.endsWith('/files/assets/large-bundle.bin'))).toBe(true);
    expect(mock.getBlobApiHits()).toBeGreaterThan(0);

    // F: Verify SHA-256 hashes remotely
    const verifyRes = await ghStore.verifyVersion(ownerUid, projectId, versionId);
    expect(verifyRes.ok).toBe(true);
    expect(verifyRes.status).toBe('verified');
    expect(verifyRes.expectedTreeHash).toBe(manifest.treeHash);
    expect(verifyRes.actualTreeHash).toBe(manifest.treeHash);
    expect(verifyRes.missingFiles).toEqual([]);
    expect(verifyRes.corruptedFiles).toEqual([]);

    const versions = await ghStore.listProjectVersions(ownerUid, projectId);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.versionId).toBe(versionId);

    // G: Delete ONLY the local copy + temporary local CAS of the test project
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(casRoot, { recursive: true, force: true });
    expect(fs.existsSync(workspaceDir)).toBe(false);
    expect(fs.existsSync(casRoot)).toBe(false);

    // H: Recover from loopback GitHub store
    const recoveredDir = path.join(tmpRoot, 'workspace-recovered');
    const restoreRes = await ghStore.restoreVersionToDir(ownerUid, projectId, versionId, recoveredDir);
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.status).toBe('RECOVERED_VERIFIED');
    expect(restoreRes.restoredFiles).toBe(5);
    expect(restoreRes.missingFiles).toEqual([]);
    expect(restoreRes.corruptedFiles).toEqual([]);
    expect(ghStore.getRemoteStateCode()).toBe('RECOVERY_REMOTE_VERIFIED');

    // I & J: Compare every recovered file SHA-256 with originals and confirm zero loss
    const recoveredHashes = collectFilesRecursive(recoveredDir);
    expect(recoveredHashes.size).toBe(originalHashes.size);
    for (const [relPath, expectedSha] of originalHashes.entries()) {
      expect(recoveredHashes.get(relPath)).toBe(expectedSha);
    }
  });

  it('transitions honestly to REMOTE_BACKUP_FAILED on HTTP 403/500 during upload', async () => {
    const srcDir = path.join(tmpRoot, 'proj-http-err');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'file.txt'), 'test error path\n');
    const manifest = buildProjectManifestSync(srcDir, {
      ownerUid: 'u-err',
      projectId: 'proj-http-err',
      versionId: 'v1',
      versionNumber: 1,
      label: 'v1',
      summary: 'error test',
      actorName: 'test',
      trigger: 'manual',
    });

    const failingCfg = repos.get('owner/failing-repo')!;
    failingCfg.forceErrorStatus = 403;
    const store = new GitHubArtifactStore({
      token: 'ghp_loopback_dummy_token',
      repo: 'owner/failing-repo',
      apiBaseUrl,
    });
    const res403 = await store.putManifestAndFiles('u-err', manifest, srcDir);
    expect(res403.ok).toBe(false);
    expect(store.getRemoteStateCode()).toBe('REMOTE_BACKUP_FAILED');
    expect(store.getStatus().detail).toContain('REMOTE_BACKUP_FAILED');

    failingCfg.forceErrorStatus = 500;
    const res500 = await store.putManifestAndFiles('u-err', manifest, srcDir);
    expect(res500.ok).toBe(false);
    expect(store.getRemoteStateCode()).toBe('REMOTE_BACKUP_FAILED');
    failingCfg.forceErrorStatus = null;
  });
});
