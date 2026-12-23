/**
 * In-memory-only store for short-lived Firebase ID Tokens of active authenticated
 * sessions. Used strictly by the backend to authenticate against the centralized
 * Cloudflare Workers backup gateway without ever persisting tokens to disk,
 * localStorage, or Git.
 */

interface CachedFirebaseToken {
  idToken: string;
  expiresAtMs: number;
}

const activeTokens = new Map<string, CachedFirebaseToken>();

function decodeJwtExpMs(jwt: string): number {
  try {
    const parts = jwt.split('.');
    if (parts.length !== 3) return Date.now() + 5 * 60_000;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as {
      exp?: unknown;
    };
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch {
    // Fallback conservative TTL
  }
  return Date.now() + 5 * 60_000;
}

export function setActiveFirebaseIdToken(uid: string, idToken: string): void {
  const cleanUid = String(uid || '').trim();
  const cleanToken = String(idToken || '').trim();
  if (!cleanUid || !cleanToken) return;
  const expiresAtMs = decodeJwtExpMs(cleanToken);
  if (expiresAtMs <= Date.now()) return;
  activeTokens.set(cleanUid, { idToken: cleanToken, expiresAtMs });
}

export function getActiveFirebaseIdToken(uid: string): string | undefined {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) return undefined;
  const entry = activeTokens.get(cleanUid);
  if (!entry) return undefined;
  // Require at least 15s remaining before expiry
  if (entry.expiresAtMs <= Date.now() + 15_000) {
    activeTokens.delete(cleanUid);
    return undefined;
  }
  return entry.idToken;
}

export function clearActiveFirebaseIdToken(uid?: string): void {
  if (uid && uid.trim()) {
    activeTokens.delete(uid.trim());
    return;
  }
  activeTokens.clear();
}
