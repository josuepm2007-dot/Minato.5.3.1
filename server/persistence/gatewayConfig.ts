import crypto from 'node:crypto';
import { redactSecrets } from '../cryptoVault.ts';
import { safeSegment } from './projectArtifactStore.ts';

export const DEFAULT_BACKUP_GATEWAY_URL = 'https://minato-5-1-1.josue-pm2007.workers.dev';
export const DEFAULT_BACKUP_REPO = 'josuepm2007-dot/MINATO-PROJECT-BACKUPS';
export const DEFAULT_BACKUP_BRANCH = 'main';
export const DEFAULT_BACKUP_SHARED_NAMESPACE = 'shared';

const BLOCKED_MAIN_REPOS = new Set(['josuepm2007-dot/minato.5.1.0']);
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface BackupGatewayConfig {
  configured: boolean;
  gatewayUrl: string;
  repo: string;
  branch: string;
  sharedNamespace: string;
  mode: 'gateway' | 'direct_pat' | 'unconfigured';
  sources: {
    gatewayUrl: 'env' | 'default' | 'unset';
    repo: 'env' | 'default' | 'unset';
    branch: 'env' | 'default';
    sharedNamespace: 'env' | 'default';
  };
  deleteSupportedByGateway: false;
}

function isValidGatewayUrl(raw: string): boolean {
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

/**
 * Applies non-secret Cloudflare Backup Gateway defaults to process.env ONLY when
 * unset and when direct GitHub PAT mode (MINATO_GITHUB_BACKUP_TOKEN) is not active.
 * Never writes or reads secrets/tokens.
 */
export function applyDefaultBackupGatewayEnv(env: NodeJS.ProcessEnv = process.env): BackupGatewayConfig {
  const hasDirectToken = Boolean(env.MINATO_GITHUB_BACKUP_TOKEN?.trim());
  if (!hasDirectToken) {
    if (!env.MINATO_GITHUB_BACKUP_GATEWAY_URL?.trim()) {
      env.MINATO_GITHUB_BACKUP_GATEWAY_URL = DEFAULT_BACKUP_GATEWAY_URL;
    }
    if (!env.MINATO_GITHUB_BACKUP_REPO?.trim()) {
      env.MINATO_GITHUB_BACKUP_REPO = DEFAULT_BACKUP_REPO;
    }
    if (!env.MINATO_GITHUB_BACKUP_BRANCH?.trim()) {
      env.MINATO_GITHUB_BACKUP_BRANCH = DEFAULT_BACKUP_BRANCH;
    }
    if (!env.MINATO_GITHUB_BACKUP_SHARED_NAMESPACE?.trim()) {
      env.MINATO_GITHUB_BACKUP_SHARED_NAMESPACE = DEFAULT_BACKUP_SHARED_NAMESPACE;
    }
  }
  return resolveBackupGatewayConfig(env);
}

export function resolveBackupGatewayConfig(env: NodeJS.ProcessEnv = process.env): BackupGatewayConfig {
  const hasDirectToken = Boolean(env.MINATO_GITHUB_BACKUP_TOKEN?.trim());
  const rawGatewayEnv = (env.MINATO_GITHUB_BACKUP_GATEWAY_URL || '').trim();
  const rawRepoEnv = (env.MINATO_GITHUB_BACKUP_REPO || '').trim();
  const rawBranchEnv = (env.MINATO_GITHUB_BACKUP_BRANCH || '').trim();
  const rawNsEnv = (env.MINATO_GITHUB_BACKUP_SHARED_NAMESPACE || '').trim();

  const gatewayUrl = rawGatewayEnv
    ? isValidGatewayUrl(rawGatewayEnv)
      ? rawGatewayEnv.replace(/\/+$/, '')
      : ''
    : hasDirectToken
      ? ''
      : DEFAULT_BACKUP_GATEWAY_URL;

  const repo = rawRepoEnv || (hasDirectToken ? '' : DEFAULT_BACKUP_REPO);
  const branch = rawBranchEnv || DEFAULT_BACKUP_BRANCH;
  const sharedNamespace = safeSegment(rawNsEnv || DEFAULT_BACKUP_SHARED_NAMESPACE, 'shared');

  const validRepo = REPO_RE.test(repo) && !BLOCKED_MAIN_REPOS.has(repo.toLowerCase());
  const mode: BackupGatewayConfig['mode'] = hasDirectToken && validRepo
    ? 'direct_pat'
    : gatewayUrl && validRepo
      ? 'gateway'
      : 'unconfigured';

  return {
    configured: mode !== 'unconfigured',
    gatewayUrl,
    repo,
    branch,
    sharedNamespace,
    mode,
    sources: {
      gatewayUrl: rawGatewayEnv ? 'env' : gatewayUrl ? 'default' : 'unset',
      repo: rawRepoEnv ? 'env' : repo ? 'default' : 'unset',
      branch: rawBranchEnv ? 'env' : 'default',
      sharedNamespace: rawNsEnv ? 'env' : 'default',
    },
    deleteSupportedByGateway: false,
  };
}

export type DiagnosticStepStatus = 'ok' | 'failed' | 'skipped' | 'blocked_by_design';

export interface GatewayDiagnosticStep {
  id: 'health' | 'firebase_auth' | 'github_repo' | 'write_put' | 'read_get' | 'sha256_verify' | 'delete_cleanup';
  label: string;
  status: DiagnosticStepStatus;
  httpStatus: number | null;
  detail: string;
  durationMs?: number;
}

export interface GatewayDiagnosticResult {
  ok: boolean;
  diagnosticId: string;
  executedAt: string;
  gatewayUrl: string;
  repo: string;
  branch: string;
  sharedNamespace: string;
  diagnosticPath: string | null;
  expectedSha256: string | null;
  actualSha256: string | null;
  sha256Match: boolean | null;
  repoPrivate: boolean | null;
  repoArchived: boolean | null;
  cleanup: {
    attempted: false;
    methodAllowed: false;
    status: 'not_needed' | 'manual_required';
    path: string | null;
    note: string;
  };
  steps: GatewayDiagnosticStep[];
}

function encodeGitHubPath(remotePath: string): string {
  return remotePath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function safeDetail(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw || '');
  return redactSecrets(msg).slice(0, 320);
}

/**
 * Runs a real end-to-end authenticated diagnostic against the Cloudflare Backup Gateway
 * using the in-memory Firebase ID Token of the currently signed-in user.
 *
 * Security guarantees:
 * - Never logs, persists, or returns any token or secret.
 * - Writes exclusively under `minato-backups/<namespace>/_diagnostics/` with a unique filename.
 * - Never modifies or reads real project backups.
 * - Never attempts DELETE because the gateway explicitly allows only GET and PUT.
 */
export async function runGatewayDiagnostic(params: {
  uid: string;
  email?: string;
  getToken: (uid: string) => string | undefined | Promise<string | undefined>;
  config?: BackupGatewayConfig;
  fetchFn?: typeof fetch;
}): Promise<GatewayDiagnosticResult> {
  const config = params.config || resolveBackupGatewayConfig();
  const fetchFn = params.fetchFn || fetch;
  const diagnosticId = `diag-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const executedAt = new Date().toISOString();
  const steps: GatewayDiagnosticStep[] = [];

  const baseResult: GatewayDiagnosticResult = {
    ok: false,
    diagnosticId,
    executedAt,
    gatewayUrl: config.gatewayUrl,
    repo: config.repo,
    branch: config.branch,
    sharedNamespace: config.sharedNamespace,
    diagnosticPath: null,
    expectedSha256: null,
    actualSha256: null,
    sha256Match: null,
    repoPrivate: null,
    repoArchived: null,
    cleanup: {
      attempted: false,
      methodAllowed: false,
      status: 'not_needed',
      path: null,
      note: 'No se creó ningún archivo temporal.',
    },
    steps,
  };

  if (config.mode !== 'gateway' || !config.gatewayUrl) {
    steps.push({
      id: 'health',
      label: 'Configuración del gateway',
      status: 'failed',
      httpStatus: null,
      detail: 'El backend no está configurado en modo Cloudflare Backup Gateway.',
    });
    return baseResult;
  }

  // Step 1: Health check (unauthenticated)
  const healthStart = Date.now();
  try {
    const hRes = await fetchFn(`${config.gatewayUrl}/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    steps.push({
      id: 'health',
      label: 'Salud del gateway (/health)',
      status: hRes.ok ? 'ok' : 'failed',
      httpStatus: hRes.status,
      detail: hRes.ok
        ? 'Gateway en línea y respondiendo.'
        : `El gateway respondió HTTP ${hRes.status} en /health.`,
      durationMs: Date.now() - healthStart,
    });
  } catch (err) {
    steps.push({
      id: 'health',
      label: 'Salud del gateway (/health)',
      status: 'failed',
      httpStatus: null,
      detail: `No se pudo contactar /health: ${safeDetail(err)}`,
      durationMs: Date.now() - healthStart,
    });
    return baseResult;
  }

  // Step 2: Obtain active in-memory Firebase ID Token (never exposed or logged)
  const idToken = (await params.getToken(params.uid))?.trim();
  if (!idToken) {
    steps.push({
      id: 'firebase_auth',
      label: 'Autenticación Firebase (Bearer)',
      status: 'failed',
      httpStatus: null,
      detail: 'FIREBASE_TOKEN_UNAVAILABLE: No hay Firebase ID Token vigente en memoria para la sesión actual.',
    });
    steps.push(
      {
        id: 'github_repo',
        label: 'Conexión GitHub (repo privado)',
        status: 'skipped',
        httpStatus: null,
        detail: 'Omitida por falta de Firebase ID Token activo.',
      },
      {
        id: 'write_put',
        label: 'Escritura temporal (PUT)',
        status: 'skipped',
        httpStatus: null,
        detail: 'Omitida.',
      },
      {
        id: 'read_get',
        label: 'Lectura temporal (GET)',
        status: 'skipped',
        httpStatus: null,
        detail: 'Omitida.',
      },
      {
        id: 'sha256_verify',
        label: 'Verificación SHA-256',
        status: 'skipped',
        httpStatus: null,
        detail: 'Omitida.',
      },
      {
        id: 'delete_cleanup',
        label: 'Eliminación temporal (DELETE)',
        status: 'blocked_by_design',
        httpStatus: null,
        detail: 'El gateway solo permite GET y PUT en /contents/.',
      }
    );
    return baseResult;
  }

  const authHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${idToken}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'minato-ai-studio-diagnostic',
    ...extra,
  });

  // Step 3: Authenticated repo metadata check (validates Firebase Auth + allowlist + GitHub connection)
  const repoStart = Date.now();
  let repoRes: Response;
  try {
    repoRes = await fetchFn(`${config.gatewayUrl}/repos/${config.repo}`, {
      method: 'GET',
      headers: authHeaders(),
    });
  } catch (err) {
    steps.push({
      id: 'firebase_auth',
      label: 'Autenticación Firebase (Bearer)',
      status: 'failed',
      httpStatus: null,
      detail: `Error de red al validar token contra el gateway: ${safeDetail(err)}`,
      durationMs: Date.now() - repoStart,
    });
    return baseResult;
  }

  if (repoRes.status === 401 || repoRes.status === 403) {
    let errText = '';
    try {
      const errJson = (await repoRes.json()) as { error?: string };
      errText = errJson.error || '';
    } catch {
      errText = '';
    }
    const isGatewayAuthRejection = /UNAUTHORIZED|AUTH_REQUIRED|FORBIDDEN|ALLOWED|EMAIL_NOT_VERIFIED/i.test(errText);
    steps.push({
      id: 'firebase_auth',
      label: 'Autenticación Firebase (Bearer)',
      status: isGatewayAuthRejection ? 'failed' : 'ok',
      httpStatus: repoRes.status,
      detail: isGatewayAuthRejection
        ? `Gateway rechazó la autenticación o autorización: ${safeDetail(errText || `HTTP ${repoRes.status}`)}`
        : 'Token enviado; GitHub devolvió rechazo de acceso al repositorio.',
      durationMs: Date.now() - repoStart,
    });
    steps.push({
      id: 'github_repo',
      label: 'Conexión GitHub (repo privado)',
      status: 'failed',
      httpStatus: repoRes.status,
      detail: safeDetail(errText || `HTTP ${repoRes.status} al consultar ${config.repo}.`),
      durationMs: Date.now() - repoStart,
    });
    return baseResult;
  }

  steps.push({
    id: 'firebase_auth',
    label: 'Autenticación Firebase (Bearer)',
    status: 'ok',
    httpStatus: repoRes.status,
    detail: 'Gateway aceptó el Firebase ID Token RS256 y la cuenta autorizada.',
    durationMs: Date.now() - repoStart,
  });

  if (!repoRes.ok) {
    steps.push({
      id: 'github_repo',
      label: 'Conexión GitHub (repo privado)',
      status: 'failed',
      httpStatus: repoRes.status,
      detail: `GitHub API devolvió HTTP ${repoRes.status} al consultar ${config.repo}.`,
      durationMs: Date.now() - repoStart,
    });
    return baseResult;
  }

  const repoMeta = (await repoRes.json()) as {
    full_name?: string;
    private?: boolean;
    archived?: boolean;
  };
  baseResult.repoPrivate = repoMeta.private === true;
  baseResult.repoArchived = repoMeta.archived === true;

  if (!baseResult.repoPrivate) {
    steps.push({
      id: 'github_repo',
      label: 'Conexión GitHub (repo privado)',
      status: 'failed',
      httpStatus: repoRes.status,
      detail: `Seguridad: el repositorio ${repoMeta.full_name || config.repo} NO está marcado como privado.`,
      durationMs: Date.now() - repoStart,
    });
    return baseResult;
  }
  if (baseResult.repoArchived) {
    steps.push({
      id: 'github_repo',
      label: 'Conexión GitHub (repo privado)',
      status: 'failed',
      httpStatus: repoRes.status,
      detail: `El repositorio ${repoMeta.full_name || config.repo} está archivado (solo lectura).`,
      durationMs: Date.now() - repoStart,
    });
    return baseResult;
  }

  steps.push({
    id: 'github_repo',
    label: 'Conexión GitHub (repo privado)',
    status: 'ok',
    httpStatus: repoRes.status,
    detail: `Conectado a ${repoMeta.full_name || config.repo} (privado, activo).`,
    durationMs: Date.now() - repoStart,
  });

  // Step 4: Write unique diagnostic file under dedicated _diagnostics prefix
  const safeStamp = executedAt.replace(/[:.]/g, '-');
  const randomSuffix = crypto.randomBytes(6).toString('hex');
  const diagnosticPath = `minato-backups/${config.sharedNamespace}/_diagnostics/gateway-probe-${safeStamp}-${randomSuffix}.json`;
  const encodedPath = encodeGitHubPath(diagnosticPath);

  const payloadBuffer = Buffer.from(
    JSON.stringify(
      {
        kind: 'minato_backup_gateway_diagnostic',
        diagnosticId,
        createdAt: executedAt,
        sharedNamespace: config.sharedNamespace,
        nonce: crypto.randomBytes(16).toString('hex'),
        note: 'Archivo temporal de diagnóstico. Puede eliminarse manualmente desde GitHub.',
      },
      null,
      2
    ),
    'utf-8'
  );
  const expectedSha256 = crypto.createHash('sha256').update(payloadBuffer).digest('hex');

  baseResult.diagnosticPath = diagnosticPath;
  baseResult.expectedSha256 = expectedSha256;

  const putStart = Date.now();
  let putRes: Response;
  try {
    putRes = await fetchFn(`${config.gatewayUrl}/repos/${config.repo}/contents/${encodedPath}`, {
      method: 'PUT',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        message: `diagnostic(minato): ${diagnosticId}`,
        content: payloadBuffer.toString('base64'),
        branch: config.branch,
      }),
    });
  } catch (err) {
    steps.push({
      id: 'write_put',
      label: 'Escritura temporal (PUT)',
      status: 'failed',
      httpStatus: null,
      detail: `Error de red al escribir archivo temporal: ${safeDetail(err)}`,
      durationMs: Date.now() - putStart,
    });
    return baseResult;
  }

  if (!putRes.ok) {
    let errText = '';
    try {
      const errJson = (await putRes.json()) as { error?: string; message?: string };
      errText = errJson.error || errJson.message || '';
    } catch {
      errText = '';
    }
    steps.push({
      id: 'write_put',
      label: 'Escritura temporal (PUT)',
      status: 'failed',
      httpStatus: putRes.status,
      detail: `PUT falló con HTTP ${putRes.status}${errText ? `: ${safeDetail(errText)}` : '.'}`,
      durationMs: Date.now() - putStart,
    });
    return baseResult;
  }

  steps.push({
    id: 'write_put',
    label: 'Escritura temporal (PUT)',
    status: 'ok',
    httpStatus: putRes.status,
    detail: `Archivo temporal escrito en ${diagnosticPath} (${payloadBuffer.length} bytes).`,
    durationMs: Date.now() - putStart,
  });

  baseResult.cleanup = {
    attempted: false,
    methodAllowed: false,
    status: 'manual_required',
    path: diagnosticPath,
    note: 'El gateway solo permite GET y PUT (DELETE bloqueado con HTTP 405). Elimina manualmente este archivo en GitHub si deseas limpiar el prefijo _diagnostics/.',
  };

  // Step 5: Read file back through gateway
  const getStart = Date.now();
  let getRes: Response;
  try {
    getRes = await fetchFn(
      `${config.gatewayUrl}/repos/${config.repo}/contents/${encodedPath}?ref=${encodeURIComponent(config.branch)}`,
      {
        method: 'GET',
        headers: authHeaders(),
      }
    );
  } catch (err) {
    steps.push({
      id: 'read_get',
      label: 'Lectura temporal (GET)',
      status: 'failed',
      httpStatus: null,
      detail: `Error de red al leer archivo temporal: ${safeDetail(err)}`,
      durationMs: Date.now() - getStart,
    });
    return baseResult;
  }

  if (!getRes.ok) {
    steps.push({
      id: 'read_get',
      label: 'Lectura temporal (GET)',
      status: 'failed',
      httpStatus: getRes.status,
      detail: `GET falló con HTTP ${getRes.status} al leer ${diagnosticPath}.`,
      durationMs: Date.now() - getStart,
    });
    return baseResult;
  }

  let readBuffer: Buffer | null = null;
  try {
    const filePayload = (await getRes.json()) as {
      content?: string;
      encoding?: string;
      sha?: string;
      size?: number;
    };
    if (filePayload.encoding === 'base64' && typeof filePayload.content === 'string') {
      readBuffer = Buffer.from(filePayload.content.replace(/\s+/g, ''), 'base64');
    } else if (filePayload.sha) {
      const blobRes = await fetchFn(
        `${config.gatewayUrl}/repos/${config.repo}/git/blobs/${encodeURIComponent(filePayload.sha)}`,
        {
          method: 'GET',
          headers: authHeaders({ Accept: 'application/vnd.github.raw+json' }),
        }
      );
      if (blobRes.ok) {
        readBuffer = Buffer.from(await blobRes.arrayBuffer());
      }
    }
  } catch (err) {
    steps.push({
      id: 'read_get',
      label: 'Lectura temporal (GET)',
      status: 'failed',
      httpStatus: getRes.status,
      detail: `Error decodificando contenido leído: ${safeDetail(err)}`,
      durationMs: Date.now() - getStart,
    });
    return baseResult;
  }

  if (!readBuffer) {
    steps.push({
      id: 'read_get',
      label: 'Lectura temporal (GET)',
      status: 'failed',
      httpStatus: getRes.status,
      detail: 'El gateway no devolvió contenido legible para el archivo temporal.',
      durationMs: Date.now() - getStart,
    });
    return baseResult;
  }

  steps.push({
    id: 'read_get',
    label: 'Lectura temporal (GET)',
    status: 'ok',
    httpStatus: getRes.status,
    detail: `Archivo temporal leído correctamente (${readBuffer.length} bytes).`,
    durationMs: Date.now() - getStart,
  });

  // Step 6: SHA-256 verification
  const actualSha256 = crypto.createHash('sha256').update(readBuffer).digest('hex');
  const sha256Match = actualSha256 === expectedSha256;
  baseResult.actualSha256 = actualSha256;
  baseResult.sha256Match = sha256Match;

  steps.push({
    id: 'sha256_verify',
    label: 'Verificación SHA-256',
    status: sha256Match ? 'ok' : 'failed',
    httpStatus: null,
    detail: sha256Match
      ? `SHA-256 verificado y coincidente (${actualSha256.slice(0, 16)}…).`
      : `Discrepancia SHA-256: esperado ${expectedSha256.slice(0, 16)}…, leído ${actualSha256.slice(0, 16)}….`,
  });

  // Step 7: Document DELETE restriction (do NOT attempt DELETE)
  steps.push({
    id: 'delete_cleanup',
    label: 'Eliminación temporal (DELETE)',
    status: 'blocked_by_design',
    httpStatus: null,
    detail: 'No intentada: el gateway solo permite GET y PUT (DELETE devuelve HTTP 405). Requiere limpieza manual en GitHub.',
  });

  baseResult.ok = sha256Match;
  return baseResult;
}
