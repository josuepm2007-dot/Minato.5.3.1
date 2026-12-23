import fs from 'node:fs';
import path from 'node:path';

export type PreviewFrameworkKind = 'cra' | 'vite' | 'nextjs' | 'html' | 'unknown';

export interface PreviewFrameworkDetection {
  framework: PreviewFrameworkKind;
  usesCraPublicUrl: boolean;
  hasViteConfig: boolean;
  hasNextConfig: boolean;
  subprojectRootRel: string;
}

/**
 * Resolves the logical subproject root relative to `activeRoot`.
 * For example, if the HTML entry is `inventory-manager/frontend/public/index.html`,
 * its logical subproject root is `inventory-manager/frontend`.
 */
export function resolveSubprojectRootRel(htmlRelDir: string): string {
  const clean = String(htmlRelDir || '')
    .split(path.sep)
    .join('/')
    .replace(/^\/+|\/+$/g, '');
  if (!clean || clean === '.') return '';
  if (clean === 'public' || clean === 'dist' || clean === 'build') return '';
  if (/(?:^|\/)(?:public|dist|build)$/i.test(clean)) {
    return clean.replace(/(?:^|\/)(?:public|dist|build)$/i, '');
  }
  return clean;
}

export function detectPreviewFramework(
  projectRoot: string,
  htmlRelDir = '',
  rawHtml = ''
): PreviewFrameworkDetection {
  const subprojectRootRel = resolveSubprojectRootRel(htmlRelDir);
  const candidateRoots = [
    subprojectRootRel ? path.join(projectRoot, subprojectRootRel) : '',
    projectRoot,
  ].filter(Boolean);

  let hasReactScripts = false;
  let hasVite = false;
  let hasNext = false;
  let hasViteConfig = false;
  let hasNextConfig = false;
  let hasPkg = false;

  for (const root of candidateRoots) {
    if (!fs.existsSync(root)) continue;
    const pkgPath = path.join(root, 'package.json');
    if (fs.existsSync(pkgPath)) {
      hasPkg = true;
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
          scripts?: Record<string, string>;
        };
        const allDeps = {
          ...(pkg.dependencies || {}),
          ...(pkg.devDependencies || {}),
        };
        const scriptsText = Object.values(pkg.scripts || {}).join(' ');
        if ('react-scripts' in allDeps || /\breact-scripts\b/i.test(scriptsText)) {
          hasReactScripts = true;
        }
        if ('vite' in allDeps || /\bvite\b/i.test(scriptsText)) {
          hasVite = true;
        }
        if ('next' in allDeps || /\bnext\s+(?:dev|build|start)\b/i.test(scriptsText)) {
          hasNext = true;
        }
      } catch {
        // ignore invalid package.json here; handled by validator/overlay
      }
    }
    if (
      fs.existsSync(path.join(root, 'vite.config.ts')) ||
      fs.existsSync(path.join(root, 'vite.config.js')) ||
      fs.existsSync(path.join(root, 'vite.config.mjs')) ||
      fs.existsSync(path.join(root, 'vite.config.mts'))
    ) {
      hasViteConfig = true;
    }
    if (
      fs.existsSync(path.join(root, 'next.config.js')) ||
      fs.existsSync(path.join(root, 'next.config.mjs')) ||
      fs.existsSync(path.join(root, 'next.config.ts'))
    ) {
      hasNextConfig = true;
    }
    if (hasReactScripts || hasVite || hasViteConfig || hasNext || hasNextConfig) {
      break;
    }
  }

  let framework: PreviewFrameworkKind = 'unknown';
  if (hasNext || hasNextConfig) {
    framework = 'nextjs';
  } else if (hasVite || hasViteConfig) {
    framework = 'vite';
  } else if (hasReactScripts) {
    framework = 'cra';
  } else if (!hasPkg || rawHtml.trim().length > 0) {
    framework = 'html';
  }

  const usesCraPublicUrl =
    framework === 'cra' && /%PUBLIC_URL%|%25PUBLIC_URL%25/i.test(rawHtml);

  return {
    framework,
    usesCraPublicUrl,
    hasViteConfig,
    hasNextConfig,
    subprojectRootRel,
  };
}

/**
 * Strips accidental wrapping/escaped/encoded quotes around URLs.
 * Examples:
 * - `"https://cdn.tailwindcss.com/"` -> `https://cdn.tailwindcss.com/`
 * - `%22https://cdn.tailwindcss.com/%22` -> `https://cdn.tailwindcss.com/`
 * - `/%22https://cdn.tailwindcss.com/%22` -> `https://cdn.tailwindcss.com/`
 * - `&quot;https://cdn.tailwindcss.com/&quot;` -> `https://cdn.tailwindcss.com/`
 */
export function unwrapQuotedUrl(raw: string): string {
  let value = String(raw || '').trim();
  if (!value) return '';

  // Strip up to 3 layers of wrapping entities/encoded quotes/backslashed quotes
  for (let i = 0; i < 3; i += 1) {
    const prev = value;
    value = value
      .replace(/^\/+(?=(?:%22|%27|&quot;|&apos;|&#34;|&#x22;|&#39;|\\["']|["']))/i, '')
      .replace(/^(?:&quot;|&#34;|&#x22;|&#0*34;|%22|\\"|"|&apos;|&#39;|&#x27;|%27|\\'|')+/i, '')
      .replace(/(?:&quot;|&#34;|&#x22;|&#0*34;|%22|\\"|"|&apos;|&#39;|&#x27;|%27|\\'|')+$/i, '')
      .trim();
    if (value === prev) break;
  }

  // Handle leading slash accidentally prepended to an external URL (e.g. /https://cdn.tailwindcss.com/)
  value = value.replace(/^\/+(?=https?:\/\/|\/\/)/i, '');

  // Handle %3A%2F%2F encoded protocol right after quote unwrapping
  if (/^https?%3A%2F%2F/i.test(value)) {
    try {
      value = decodeURIComponent(value);
    } catch {
      // keep raw
    }
  }

  return value.trim();
}

export function isExternalOrSpecialUrl(url: string): boolean {
  const clean = unwrapQuotedUrl(url);
  if (!clean) return false;
  return (
    /^(?:https?:|data:|blob:|mailto:|tel:|javascript:)/i.test(clean) ||
    clean.startsWith('//') ||
    clean.startsWith('#')
  );
}

/**
 * Collapses duplicate slashes inside local paths and strips spurious trailing
 * slashes on file paths (e.g. `main.js///` -> `main.js`), while preserving
 * query strings and hashes verbatim.
 */
export function normalizeLocalPathSlashes(rawPath: string): string {
  const str = String(rawPath || '').trim();
  if (!str) return '';

  // Split path from ?query and #hash
  const hashIdx = str.indexOf('#');
  const beforeHash = hashIdx >= 0 ? str.slice(0, hashIdx) : str;
  const hashPart = hashIdx >= 0 ? str.slice(hashIdx) : '';

  const queryIdx = beforeHash.indexOf('?');
  let pathPart = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  const queryPart = queryIdx >= 0 ? beforeHash.slice(queryIdx) : '';

  // Collapse multiple consecutive slashes (e.g. `//` or `///` -> `/`)
  pathPart = pathPart.replace(/\/{2,}/g, '/');

  // If the path ends with a file extension followed by one or more slashes (e.g. `main.js///`),
  // strip those spurious trailing slashes so the browser requests the actual file.
  if (/\.[A-Za-z0-9]{1,10}\/+$/.test(pathPart)) {
    pathPart = pathPart.replace(/\/+$/, '');
  }

  return `${pathPart}${queryPart}${hashPart}`;
}

export interface SanitizedAssetUrlResult {
  url: string;
  isExternal: boolean;
  isSpecial: boolean;
  hadPublicUrlPlaceholder: boolean;
  hadQuotedWrapper: boolean;
}

/**
 * Central URL sanitizer shared by Live Preview HTML rewriting, validator,
 * and static asset routing.
 */
export function sanitizeRawAssetUrl(rawUrl: string): SanitizedAssetUrlResult {
  const original = String(rawUrl || '').trim();
  const unwrapped = unwrapQuotedUrl(original);
  const hadQuotedWrapper = unwrapped !== original;
  const hadPublicUrlPlaceholder = /%PUBLIC_URL%|%25PUBLIC_URL%25/i.test(unwrapped);

  if (!unwrapped) {
    return {
      url: '',
      isExternal: false,
      isSpecial: false,
      hadPublicUrlPlaceholder,
      hadQuotedWrapper,
    };
  }

  // External HTTP/HTTPS/protocol-relative URLs remain strictly external
  if (/^https?:\/\//i.test(unwrapped) || unwrapped.startsWith('//')) {
    return {
      url: unwrapped,
      isExternal: true,
      isSpecial: false,
      hadPublicUrlPlaceholder: false,
      hadQuotedWrapper,
    };
  }

  if (/^(?:data:|blob:|mailto:|tel:|javascript:)/i.test(unwrapped) || unwrapped.startsWith('#')) {
    return {
      url: unwrapped,
      isExternal: false,
      isSpecial: true,
      hadPublicUrlPlaceholder: false,
      hadQuotedWrapper,
    };
  }

  return {
    url: normalizeLocalPathSlashes(unwrapped),
    isExternal: false,
    isSpecial: false,
    hadPublicUrlPlaceholder,
    hadQuotedWrapper,
  };
}

/**
 * Replaces `%PUBLIC_URL%` / `%25PUBLIC_URL%25` placeholders and normalizes
 * slashes according to the detected framework and subproject base.
 */
export function resolvePublicUrlPlaceholders(
  rawUrl: string,
  framework: PreviewFrameworkKind,
  publicBasePrefix: string
): { url: string; replaced: boolean; unexpectedVitePlaceholder: boolean } {
  const hasPlaceholder = /%PUBLIC_URL%|%25PUBLIC_URL%25/i.test(rawUrl);
  if (!hasPlaceholder) {
    return { url: rawUrl, replaced: false, unexpectedVitePlaceholder: false };
  }
  const baseClean = publicBasePrefix.replace(/\/+$/, '');
  const replacedUrl = rawUrl.replace(/(?:%PUBLIC_URL%|%25PUBLIC_URL%25)\/*/gi, () =>
    baseClean ? `${baseClean}/` : ''
  );
  return {
    url: normalizeLocalPathSlashes(replacedUrl),
    replaced: true,
    unexpectedVitePlaceholder: framework === 'vite',
  };
}

function rewriteSingleAttributeUrl(
  rawValue: string,
  options: {
    tokenPrefix: string;
    framework: PreviewFrameworkKind;
    subprojectRootRel: string;
  }
): {
  nextUrl: string;
  unexpectedVitePublicUrl: boolean;
} {
  const { tokenPrefix, framework, subprojectRootRel } = options;
  const sanitized = sanitizeRawAssetUrl(rawValue);
  if (!sanitized.url || sanitized.isExternal || sanitized.isSpecial) {
    return { nextUrl: sanitized.url, unexpectedVitePublicUrl: false };
  }

  let working = sanitized.url;
  let unexpectedVitePublicUrl = false;

  // Resolve `%PUBLIC_URL%` (and `%25PUBLIC_URL%25`) so it NEVER reaches the browser raw
  if (/%PUBLIC_URL%|%25PUBLIC_URL%25/i.test(working)) {
    const publicBase = subprojectRootRel ? `${tokenPrefix}${subprojectRootRel}` : tokenPrefix;
    const pubRes = resolvePublicUrlPlaceholders(working, framework, publicBase);
    working = pubRes.url;
    unexpectedVitePublicUrl = pubRes.unexpectedVitePlaceholder;
  }

  // Resolve Vite `%BASE_URL%` when present in preview HTML
  if (/%BASE_URL%|%25BASE_URL%25/i.test(working)) {
    const viteBase = subprojectRootRel ? `${tokenPrefix}${subprojectRootRel}/` : tokenPrefix;
    working = normalizeLocalPathSlashes(
      working.replace(/(?:%BASE_URL%|%25BASE_URL%25)\/*/gi, viteBase)
    );
  }

  // Collapse duplicate slashes & strip trailing slashes on files (e.g. `main.js///` -> `main.js`)
  working = normalizeLocalPathSlashes(working);

  // Never double-prefix already-scoped `/live-preview/` URLs
  if (working.startsWith('/live-preview/')) {
    return { nextUrl: working, unexpectedVitePublicUrl };
  }

  // Rewrite root-relative local asset URLs (`/foo.js`, `/assets/a.png`) into the token sandbox
  if (working.startsWith('/') && !working.startsWith('//')) {
    const trimmedRel = working.replace(/^\/+/, '');
    const scopedBase = subprojectRootRel ? `${tokenPrefix}${subprojectRootRel}/` : tokenPrefix;
    const nextUrl = normalizeLocalPathSlashes(`${scopedBase}${trimmedRel}`);
    return { nextUrl, unexpectedVitePublicUrl };
  }

  return { nextUrl: working, unexpectedVitePublicUrl };
}

/**
 * Rewrites `src`, `href`, `poster`, and `srcset` attributes safely inside HTML
 * served by Live Preview without ever mutating project source files on disk.
 */
export function normalizeHtmlAssetAttributes(
  rawHtml: string,
  options: {
    tokenPrefix: string;
    framework: PreviewFrameworkKind;
    subprojectRootRel: string;
  }
): { html: string; warnings: string[] } {
  const warnings: string[] = [];
  let sawUnexpectedVitePublicUrl = false;

  // Handle standard quoted attributes (`src="..."`, `href='...'`) including inner escaped/entity quotes
  const attrRe =
    /(\b(?:src|href|poster)\s*=\s*)(?:("([^"]*(?:\\"[^"]*)*)")|('([^']*(?:\\'[^']*)*)'))/gi;

  let html = rawHtml.replace(
    attrRe,
    (fullMatch, prefix: string, doubleWhole: string | undefined, doubleInner: string | undefined, singleWhole: string | undefined, singleInner: string | undefined) => {
      const quote = doubleWhole !== undefined ? '"' : "'";
      const inner = doubleWhole !== undefined ? (doubleInner ?? '') : (singleInner ?? '');
      // Check if an LLM wrapped an external URL in the OTHER quote type (e.g. src='"https://cdn..."'`)
      const res = rewriteSingleAttributeUrl(inner, options);
      if (res.unexpectedVitePublicUrl) sawUnexpectedVitePublicUrl = true;
      // Only rewrite when something actually changed to preserve original HTML verbatim
      if (res.nextUrl === inner) return fullMatch;
      const safeOut = quote === '"' ? res.nextUrl.replace(/"/g, '&quot;') : res.nextUrl.replace(/'/g, '&#39;');
      return `${prefix}${quote}${safeOut}${quote}`;
    }
  );

  // Catch rare broken double-same-quote pattern like `src=""https://cdn.tailwindcss.com/""`
  html = html.replace(
    /(\b(?:src|href|poster)\s*=\s*)(["'])\2((?:https?:\/\/|\/\/|\/?%22https?:\/\/)[^"'<>]+)\2\2/gi,
    (_m, prefix: string, quote: string, inner: string) => {
      const res = rewriteSingleAttributeUrl(inner, options);
      if (res.unexpectedVitePublicUrl) sawUnexpectedVitePublicUrl = true;
      return `${prefix}${quote}${res.nextUrl}${quote}`;
    }
  );

  // Normalize `srcset` entries individually while preserving density/width descriptors (e.g. `2x`, `640w`)
  html = html.replace(
    /(\bsrcset\s*=\s*)(["'])([^"']+)\2/gi,
    (_m, prefix: string, quote: string, srcsetBody: string) => {
      const rewritten = srcsetBody
        .split(',')
        .map((part) => {
          const trimmed = part.trim();
          if (!trimmed) return '';
          const [rawUrl, ...descriptors] = trimmed.split(/\s+/);
          const res = rewriteSingleAttributeUrl(rawUrl, options);
          if (res.unexpectedVitePublicUrl) sawUnexpectedVitePublicUrl = true;
          return [res.nextUrl, ...descriptors].join(' ');
        })
        .filter(Boolean)
        .join(', ');
      return `${prefix}${quote}${rewritten}${quote}`;
    }
  );

  // Final safety net: if `%PUBLIC_URL%` still appears in any remaining unquoted src/href attribute, resolve it
  if (/%PUBLIC_URL%|%25PUBLIC_URL%25/i.test(html)) {
    const publicBase = options.subprojectRootRel
      ? `${options.tokenPrefix}${options.subprojectRootRel}`
      : options.tokenPrefix;
    html = html.replace(
      /(\b(?:src|href|poster)\s*=\s*)([^\s"'<>]+)/gi,
      (_m, prefix: string, val: string) => {
        const res = rewriteSingleAttributeUrl(val, options);
        if (res.unexpectedVitePublicUrl) sawUnexpectedVitePublicUrl = true;
        return `${prefix}"${res.nextUrl}"`;
      }
    );
    // Clean any residual placeholder inside meta/link tags
    html = html.replace(/(?:%PUBLIC_URL%|%25PUBLIC_URL%25)\/*/gi, () =>
      publicBase.endsWith('/') ? publicBase : `${publicBase}/`
    );
  }

  if (sawUnexpectedVitePublicUrl) {
    warnings.push(
      'Este proyecto usa Vite, pero el HTML contenía un marcador %PUBLIC_URL% propio de Create React App. Se resolvió únicamente en la vista previa sin alterar el archivo original.'
    );
  }

  return { html, warnings };
}
