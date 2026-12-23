/**
 * MINATO AI STUDIO — Cloudflare Workers Shared GitHub Backup Gateway
 *
 * Plan: 100% gratuito (Cloudflare Workers Free, sin R2, sin KV, sin tarjeta).
 * Seguridad:
 *  1. Verifica Firebase Auth ID Token (JWT RS256 firmado por Google) para cada cuenta.
 *  2. Exige email_verified === true y pertenencia a ALLOWED_EMAILS (fail-closed).
 *  3. Impide cualquier acceso a otros repositorios y bloquea el repo principal de MINATO.
 *  4. Confina todas las lecturas/escrituras al espacio compartido `minato-backups/<SHARED_NAMESPACE>/`.
 *  5. El token de GitHub vive EXCLUSIVAMENTE en Cloudflare Secrets; nunca se envía al cliente ni a AI Studio.
 *  6. Hace streaming de blobs raw (>1 MB) para respetar el límite de 128 MB de RAM del plan Free.
 */

export interface GatewayEnv {
  GITHUB_BACKUP_TOKEN?: string;
  GITHUB_BACKUP_REPO?: string;
  GITHUB_BACKUP_BRANCH?: string;
  FIREBASE_PROJECT_ID?: string;
  ALLOWED_EMAILS?: string;
  SHARED_NAMESPACE?: string;
}

export interface GatewayDeps {
  fetchFn?: typeof fetch;
  githubApiBaseUrl?: string;
  jwksOverride?: JwkKey[];
  nowSec?: () => number;
}

interface JwkKey {
  kid?: string;
  kty?: string;
  alg?: string;
  n?: string;
  e?: string;
  use?: string;
}

interface FirebaseTokenPayload {
  aud?: string;
  iss?: string;
  sub?: string;
  exp?: number;
  iat?: number;
  auth_time?: number;
  email?: string;
  email_verified?: boolean;
}

const GOOGLE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const BLOCKED_MAIN_REPOS = new Set(['josuepm2007-dot/minato.5.1.0']);
const MAX_PUT_BODY_BYTES = 100 * 1024 * 1024; // Límite gratuito GitHub / Workers Free
const GIT_SHA1_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_NAMESPACE_RE = /^[A-Za-z0-9_-]{1,64}$/;

let jwksCache: { keys: JwkKey[]; expiresAtMs: number } | null = null;

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function base64UrlToUint8Array(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function base64UrlToJson<T>(input: string): T {
  const bytes = base64UrlToUint8Array(input);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 3600;
  const m = cacheControl.match(/max-age=(\d+)/i);
  const val = m ? Number(m[1]) : 3600;
  return Number.isFinite(val) && val > 60 ? Math.min(val, 86_400) : 3600;
}

async function fetchGoogleJwks(
  fetchFn: typeof fetch,
  forceRefresh = false
): Promise<JwkKey[]> {
  if (!forceRefresh && jwksCache && Date.now() < jwksCache.expiresAtMs) {
    return jwksCache.keys;
  }
  const res = await fetchFn(GOOGLE_JWKS_URL, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`No se pudieron obtener llaves públicas de Firebase Auth (HTTP ${res.status}).`);
  }
  const data = (await res.json()) as { keys?: JwkKey[] };
  if (!Array.isArray(data.keys) || data.keys.length === 0) {
    throw new Error('JWKS de Firebase Auth vacío o inválido.');
  }
  const ttlSec = parseMaxAgeSeconds(res.headers.get('Cache-Control'));
  jwksCache = {
    keys: data.keys,
    expiresAtMs: Date.now() + ttlSec * 1000,
  };
  return data.keys;
}

async function verifyFirebaseJwt(
  token: string,
  expectedProjectId: string,
  deps: GatewayDeps
): Promise<{ uid: string; email: string }> {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Formato JWT inválido.');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  let header: { alg?: string; kid?: string };
  let payload: FirebaseTokenPayload;
  try {
    header = base64UrlToJson<{ alg?: string; kid?: string }>(headerB64);
    payload = base64UrlToJson<FirebaseTokenPayload>(payloadB64);
  } catch {
    throw new Error('No se pudo decodificar el JWT.');
  }

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Algoritmo o kid JWT inválido.');
  }

  const nowSec = (deps.nowSec ? deps.nowSec() : Math.floor(Date.now() / 1000));
  if (payload.aud !== expectedProjectId) {
    throw new Error('Audiencia (aud) inválida.');
  }
  if (payload.iss !== `https://securetoken.google.com/${expectedProjectId}`) {
    throw new Error('Emisor (iss) inválido.');
  }
  if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 128) {
    throw new Error('Sujeto (sub) inválido.');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Token expirado.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Claim iat inválido.');
  }
  if (typeof payload.auth_time !== 'number' || payload.auth_time > nowSec + 300) {
    throw new Error('Claim auth_time inválido.');
  }

  const fetchFn = deps.fetchFn || fetch;
  let keys = deps.jwksOverride || (await fetchGoogleJwks(fetchFn, false));
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk && !deps.jwksOverride) {
    keys = await fetchGoogleJwks(fetchFn, true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk || !jwk.n || !jwk.e) {
    throw new Error('Llave pública para kid no encontrada.');
  }

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'RSA',
      n: jwk.n,
      e: jwk.e,
      alg: 'RS256',
      ext: true,
    },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = base64UrlToUint8Array(sigB64);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    signature,
    signingInput
  );
  if (!valid) {
    throw new Error('Firma criptográfica del token inválida.');
  }

  if (payload.email_verified !== true || typeof payload.email !== 'string' || !payload.email.trim()) {
    const err = new Error('EMAIL_NOT_VERIFIED');
    throw err;
  }

  return {
    uid: payload.sub.trim(),
    email: payload.email.trim().toLowerCase(),
  };
}

function parseAllowedEmails(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const cleaned = part.trim().toLowerCase();
    if (cleaned && cleaned.includes('@')) {
      out.add(cleaned);
    }
  }
  return out;
}

function validateAndDecodeContentsPath(
  rawSegments: string[],
  sharedNamespace: string
): string | null {
  if (rawSegments.length < 2) return null;
  const decoded: string[] = [];
  for (const raw of rawSegments) {
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (!seg || seg === '.' || seg === '..') return null;
    if (seg.includes('/') || seg.includes('\\') || seg.includes('\0')) return null;
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(seg)) return null;
    decoded.push(seg);
  }
  // Confinamiento estricto al espacio compartido: minato-backups/<SHARED_NAMESPACE>/...
  if (decoded[0] !== 'minato-backups' || decoded[1] !== sharedNamespace) {
    return null;
  }
  return decoded.map((s) => encodeURIComponent(s)).join('/');
}

function buildGitHubHeaders(token: string, request: Request): Headers {
  const headers = new Headers();
  headers.set('Authorization', `Bearer ${token}`);
  headers.set('X-GitHub-Api-Version', '2022-11-28');
  headers.set('User-Agent', 'minato-backup-gateway-worker');
  const accept = request.headers.get('Accept');
  if (accept && (accept === 'application/vnd.github.raw+json' || accept === 'application/vnd.github+json')) {
    headers.set('Accept', accept);
  } else {
    headers.set('Accept', 'application/vnd.github+json');
  }
  const contentType = request.headers.get('Content-Type');
  if (contentType && request.method === 'PUT') {
    headers.set('Content-Type', 'application/json');
  }
  return headers;
}

function sanitizeResponseHeaders(upstream: Response): Headers {
  const headers = new Headers();
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  const ct = upstream.headers.get('Content-Type');
  if (ct) headers.set('Content-Type', ct);
  const cl = upstream.headers.get('Content-Length');
  if (cl) headers.set('Content-Length', cl);
  const etag = upstream.headers.get('ETag');
  if (etag) headers.set('ETag', etag);
  return headers;
}

export async function handleGatewayRequest(
  request: Request,
  env: GatewayEnv,
  deps: GatewayDeps = {}
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  // Endpoint de salud sin revelar secretos, repo ni correos
  if (url.pathname === '/health' && method === 'GET') {
    return jsonResponse({ ok: true, service: 'minato-backup-gateway', mode: 'shared_namespace' }, 200);
  }

  // Verificar configuración del servidor (fail-closed)
  const ghToken = (env.GITHUB_BACKUP_TOKEN || '').trim();
  const targetRepo = (env.GITHUB_BACKUP_REPO || '').trim();
  const targetBranch = (env.GITHUB_BACKUP_BRANCH || 'main').trim() || 'main';
  const firebaseProjectId = (env.FIREBASE_PROJECT_ID || '').trim();
  const sharedNamespace = (env.SHARED_NAMESPACE || 'shared').trim();
  const allowedEmails = parseAllowedEmails(env.ALLOWED_EMAILS);

  if (!ghToken || !REPO_RE.test(targetRepo) || !firebaseProjectId || !SAFE_NAMESPACE_RE.test(sharedNamespace)) {
    return jsonResponse(
      { error: 'GATEWAY_MISCONFIGURED: Variables obligatorias no configuradas en Cloudflare Workers.' },
      503
    );
  }
  if (BLOCKED_MAIN_REPOS.has(targetRepo.toLowerCase())) {
    return jsonResponse(
      { error: 'GATEWAY_FORBIDDEN_REPO: El repositorio principal de MINATO está bloqueado.' },
      403
    );
  }
  if (allowedEmails.size === 0) {
    return jsonResponse(
      { error: 'GATEWAY_ALLOWLIST_EMPTY: Define ALLOWED_EMAILS en secretos de Cloudflare Workers.' },
      403
    );
  }

  // Autenticación individual mediante Firebase ID Token
  const authHeader = request.headers.get('Authorization') || '';
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  if (!bearerToken) {
    return jsonResponse({ error: 'AUTH_REQUIRED: Falta Firebase ID Token.' }, 401);
  }

  let identity: { uid: string; email: string };
  try {
    identity = await verifyFirebaseJwt(bearerToken, firebaseProjectId, deps);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'EMAIL_NOT_VERIFIED') {
      return jsonResponse({ error: 'FORBIDDEN: La cuenta de Google debe tener correo verificado.' }, 403);
    }
    return jsonResponse({ error: `UNAUTHORIZED: ${msg}` }, 401);
  }

  if (!allowedEmails.has(identity.email)) {
    return jsonResponse({ error: 'FORBIDDEN: Esta cuenta no está autorizada para acceder al espacio compartido.' }, 403);
  }

  // Validación estricta de ruta y repositorio único permitido
  const rawParts = url.pathname.split('/').filter(Boolean);
  if (rawParts.length < 3 || rawParts[0] !== 'repos') {
    return jsonResponse({ error: 'FORBIDDEN: Ruta no permitida en el gateway.' }, 403);
  }
  const requestedRepo = `${rawParts[1]}/${rawParts[2]}`;
  if (requestedRepo.toLowerCase() !== targetRepo.toLowerCase()) {
    return jsonResponse({ error: 'FORBIDDEN: Acceso bloqueado a repositorios distintos al de respaldos.' }, 403);
  }

  const fetchFn = deps.fetchFn || fetch;
  const ghBase = (deps.githubApiBaseUrl || 'https://api.github.com').replace(/\/+$/, '');
  const upstreamHeaders = buildGitHubHeaders(ghToken, request);

  // Ruta 1: GET /repos/:owner/:repo (solo metadatos sanitizados para verificar privacidad)
  if (rawParts.length === 3) {
    if (method !== 'GET') {
      return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405);
    }
    const upstream = await fetchFn(`${ghBase}/repos/${targetRepo}`, {
      method: 'GET',
      headers: upstreamHeaders,
    });
    if (!upstream.ok) {
      return jsonResponse({ error: `GitHub API devolvió HTTP ${upstream.status}.` }, upstream.status);
    }
    const meta = (await upstream.json()) as {
      full_name?: string;
      private?: boolean;
      archived?: boolean;
    };
    return jsonResponse(
      {
        full_name: meta.full_name || targetRepo,
        private: meta.private === true,
        archived: meta.archived === true,
      },
      200
    );
  }

  // Ruta 2: GET /repos/:owner/:repo/git/blobs/:sha (streaming raw para archivos > 1 MB)
  if (rawParts[3] === 'git' && rawParts[4] === 'blobs' && rawParts.length === 6) {
    if (method !== 'GET') {
      return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405);
    }
    const sha = decodeURIComponent(rawParts[5]);
    if (!GIT_SHA1_RE.test(sha)) {
      return jsonResponse({ error: 'BAD_REQUEST: SHA de blob inválido.' }, 400);
    }
    const upstream = await fetchFn(`${ghBase}/repos/${targetRepo}/git/blobs/${sha}`, {
      method: 'GET',
      headers: upstreamHeaders,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: sanitizeResponseHeaders(upstream),
    });
  }

  // Ruta 3: GET | PUT /repos/:owner/:repo/contents/minato-backups/<SHARED_NAMESPACE>/...
  if (rawParts[3] === 'contents') {
    if (method !== 'GET' && method !== 'PUT') {
      return jsonResponse({ error: 'METHOD_NOT_ALLOWED: Solo GET y PUT están permitidos.' }, 405);
    }
    const safeEncodedPath = validateAndDecodeContentsPath(rawParts.slice(4), sharedNamespace);
    if (!safeEncodedPath) {
      return jsonResponse(
        { error: 'FORBIDDEN: La ruta debe estar estrictamente dentro del espacio compartido autorizado.' },
        403
      );
    }

    let upstreamUrl = `${ghBase}/repos/${targetRepo}/contents/${safeEncodedPath}`;
    if (method === 'GET') {
      const requestedRef = (url.searchParams.get('ref') || targetBranch).trim();
      if (requestedRef !== targetBranch) {
        return jsonResponse({ error: 'FORBIDDEN: Rama no autorizada.' }, 403);
      }
      upstreamUrl += `?ref=${encodeURIComponent(targetBranch)}`;
      const upstream = await fetchFn(upstreamUrl, {
        method: 'GET',
        headers: upstreamHeaders,
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: sanitizeResponseHeaders(upstream),
      });
    }

    // PUT: validar tamaño y fijar rama autorizada en el servidor
    const contentLenHeader = Number(request.headers.get('Content-Length') || 0);
    if (Number.isFinite(contentLenHeader) && contentLenHeader > MAX_PUT_BODY_BYTES) {
      return jsonResponse({ error: 'PAYLOAD_TOO_LARGE: Máximo 100 MB.' }, 413);
    }
    const rawBody = await request.text();
    if (rawBody.length > MAX_PUT_BODY_BYTES) {
      return jsonResponse({ error: 'PAYLOAD_TOO_LARGE: Máximo 100 MB.' }, 413);
    }
    let parsedBody: Record<string, unknown>;
    try {
      parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: 'BAD_REQUEST: Cuerpo JSON inválido.' }, 400);
    }
    if (typeof parsedBody.content !== 'string') {
      return jsonResponse({ error: 'BAD_REQUEST: Falta campo content base64.' }, 400);
    }
    // Forzar rama y no permitir sobrescribir ref arbitrario desde el cliente
    const sanitizedBody = JSON.stringify({
      message:
        typeof parsedBody.message === 'string'
          ? parsedBody.message.slice(0, 240)
          : `minato-backup (${identity.uid})`,
      content: parsedBody.content,
      branch: targetBranch,
      ...(typeof parsedBody.sha === 'string' && GIT_SHA1_RE.test(parsedBody.sha)
        ? { sha: parsedBody.sha }
        : {}),
    });

    const upstream = await fetchFn(upstreamUrl, {
      method: 'PUT',
      headers: upstreamHeaders,
      body: sanitizedBody,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: sanitizeResponseHeaders(upstream),
    });
  }

  return jsonResponse({ error: 'FORBIDDEN: Endpoint no permitido en el gateway.' }, 403);
}

export default {
  async fetch(request: Request, env: GatewayEnv): Promise<Response> {
    return handleGatewayRequest(request, env);
  },
};
