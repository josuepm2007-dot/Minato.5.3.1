import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import ts from 'typescript';

// ---------------------------------------------------------------------------
// Complete Node.js built-in module detection (never confused with npm pkgs)
// ---------------------------------------------------------------------------
const BUILTIN_SET: ReadonlySet<string> = (() => {
  const s = new Set<string>();
  for (const mod of builtinModules) {
    s.add(mod);
    s.add(mod.replace(/^node:/, ''));
    s.add(`node:${mod.replace(/^node:/, '')}`);
  }
  // Ensure common subpath built-ins are always recognized across Node versions
  for (const extra of [
    'fs/promises',
    'dns',
    'dns/promises',
    'stream/promises',
    'stream/web',
    'stream/consumers',
    'timers/promises',
    'path/posix',
    'path/win32',
    'util/types',
    'assert/strict',
    'readline/promises',
    'test',
    'sqlite',
    'crypto',
    'http',
    'https',
    'http2',
    'net',
    'tls',
    'dgram',
    'cluster',
    'worker_threads',
    'async_hooks',
    'perf_hooks',
    'child_process',
    'events',
    'buffer',
    'url',
    'querystring',
    'os',
    'zlib',
    'tty',
    'vm',
    'v8',
    'module',
    'inspector',
    'string_decoder',
    'diagnostics_channel',
  ]) {
    s.add(extra);
    s.add(`node:${extra}`);
  }
  return s;
})();

export function isNodeBuiltinModule(specifier: string): boolean {
  const clean = String(specifier || '').trim();
  if (!clean) return false;
  if (clean.startsWith('node:')) return true;
  if (BUILTIN_SET.has(clean)) return true;
  const root = clean.split('/')[0];
  return BUILTIN_SET.has(root) && (clean === root || clean.includes('/promises') || BUILTIN_SET.has(clean));
}

export function extractNpmPackageName(specifier: string): string {
  const clean = String(specifier || '').trim();
  if (!clean) return '';
  if (clean.startsWith('@')) {
    const parts = clean.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : clean;
  }
  return clean.split('/')[0] || clean;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type DependencySection =
  | 'dependencies'
  | 'devDependencies'
  | 'peerDependencies'
  | 'optionalDependencies';

export type ImportKind = 'relative' | 'alias' | 'subpath_import' | 'builtin' | 'external' | 'asset' | 'url';

export interface ParsedImportRef {
  specifier: string;
  line: number;
  kind: ImportKind;
  syntax: 'esm_import' | 'esm_export_from' | 'dynamic_import' | 'commonjs_require';
  isTypeOnly: boolean;
  defaultBinding?: string;
  namedBindings: string[];
  namespaceBinding?: boolean;
  sideEffectOnly?: boolean;
}

export interface AliasMappingRule {
  find: string;
  isPrefix: boolean;
  targets: string[]; // absolute directories/files inside project root
  sourceConfig: string;
}

export interface InventoryIssue {
  code:
    | 'MISSING_INTERNAL_MODULE'
    | 'MISSING_EXPORT'
    | 'CASING_MISMATCH'
    | 'UNDECLARED_DEPENDENCY'
    | 'WRONG_DEPENDENCY_SECTION'
    | 'MISSING_IN_NODE_MODULES'
    | 'ALIAS_UNCONFIGURED'
    | 'INVALID_PACKAGE_JSON'
    | 'SYNTAX_ERROR'
    | 'DUPLICATE_FILE_CONFLICT'
    | 'ARCHITECTURE_CONFLICT'
    | 'MODULE_SYSTEM_MISMATCH'
    | 'API_CONTRACT_MISMATCH'
    | 'DEPENDENCY_INCOMPATIBILITY'
    | 'INCOMPLETE_FILE';
  severity: 'critical' | 'warning' | 'info';
  file: string;
  targetFile?: string;
  line?: number;
  specifier?: string;
  packageName?: string;
  message: string;
  recommendedFix: string;
  assignedRole:
    | 'dependency_auditor'
    | 'build_fixer'
    | 'integration_specialist'
    | 'backend_developer'
    | 'frontend_developer'
    | 'software_architect'
    | 'testing_specialist';
}

export interface DependencyInventoryEntry {
  packageName: string;
  classification: 'builtin' | 'internal_alias' | 'dependency' | 'devDependency' | 'peerDependency' | 'optionalDependency' | 'undeclared';
  expectedSection: DependencySection | 'builtin' | 'internal_alias';
  declaredSection: DependencySection | null;
  declaredVersion?: string;
  installedInNodeModules: boolean;
  usedInFiles: string[];
  usedInRuntimeFiles: string[];
  usedInTestOrBuildFiles: string[];
  status: 'ok' | 'builtin' | 'wrong_section' | 'undeclared' | 'not_installed';
}

export interface SingleArchitectureReport {
  ok: boolean;
  architectureType: 'frontend' | 'backend' | 'fullstack_monorepo' | 'fullstack_single' | 'library' | 'static' | 'unknown';
  primaryEntryPoint: string | null;
  frontendRoot: string | null;
  backendRoot: string | null;
  serverFrameworks: string[];
  frontendFrameworks: string[];
  databases: string[];
  serverEntryFiles: string[];
  frontendEntryFiles: string[];
  apiRoutesDefined: string[];
  apiEndpointsCalled: Array<{ file: string; endpoint: string }>;
  unmatchedApiCalls: Array<{ file: string; endpoint: string }>;
  moduleSystem: 'esm' | 'commonjs' | 'mixed' | 'unknown';
  conflicts: InventoryIssue[];
}

export interface FileInventoryEntry {
  relPath: string;
  role: 'runtime_frontend' | 'runtime_backend' | 'runtime_shared' | 'config' | 'test' | 'script' | 'asset' | 'other';
  exports: string[];
  imports: ParsedImportRef[];
  syntaxOk: boolean;
  syntaxErrors: Array<{ line: number; message: string }>;
  nearestPackageJson: string | null;
}

export interface ProjectIntegrityInventory {
  projectPath: string;
  checkedAt: string;
  ok: boolean;
  filesScanned: number;
  checkedInternalLinks: number;
  aliases: AliasMappingRule[];
  files: FileInventoryEntry[];
  dependencies: DependencyInventoryEntry[];
  undeclaredDependencies: string[];
  wrongSectionDependencies: string[];
  missingInstalledDependencies: string[];
  builtinModulesUsed: string[];
  internalAliasesUsed: string[];
  brokenInternalImports: InventoryIssue[];
  exportMismatches: InventoryIssue[];
  architecture: SingleArchitectureReport;
  issues: InventoryIssue[];
  criticalCount: number;
  warningCount: number;
  summary: string;
}

export type LayeredStageId =
  | 'A_STRUCTURAL'
  | 'B_IMPORTS'
  | 'C_DEPENDENCIES'
  | 'D_SYNTAX'
  | 'E_TYPESCRIPT'
  | 'F_BUILD'
  | 'G_UNIT_TESTS'
  | 'H_INTEGRATION_TESTS'
  | 'I_HTTP_TESTS'
  | 'J_LIVE_PREVIEW'
  | 'K_FUNCTIONAL_MODULES';

export type LayeredStageStatus = 'PASS' | 'FAIL' | 'WARNING' | 'NOT_RUN' | 'NOT_APPLICABLE';

export interface LayeredStageResult {
  id: LayeredStageId;
  label: string;
  critical: boolean;
  status: LayeredStageStatus;
  executed: boolean;
  summary: string;
  issues: string[];
  durationMs: number;
}

export interface LayeredValidationReport {
  projectPath: string;
  generatedAt: string;
  stages: LayeredStageResult[];
  canDeclareCompleted: boolean;
  overallStatus: 'PASSED' | 'FAILED' | 'INCOMPLETE';
  blockingStages: LayeredStageId[];
  notRunStages: LayeredStageId[];
  passedCount: number;
  failedCount: number;
  warningCount: number;
  notRunCount: number;
  notApplicableCount?: number;
  requiredStages?: LayeredStageId[];
  missingRequiredStages?: LayeredStageId[];
  inventory: ProjectIntegrityInventory;
  repairPlan: RepairAssignmentItem[];
  summary: string;
}

export interface RepairAssignmentItem {
  phase: 'DETECTAR' | 'DIAGNOSTICAR' | 'ASIGNAR' | 'CORREGIR' | 'INTEGRAR' | 'VALIDAR';
  assignedRole: InventoryIssue['assignedRole'];
  issueCode: InventoryIssue['code'];
  file: string;
  severity: InventoryIssue['severity'];
  diagnosis: string;
  recommendedFix: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const ASSET_EXT_RE = /\.(css|scss|sass|less|json|svg|png|jpg|jpeg|webp|gif|ico|bmp|avif|woff2?|ttf|eot|mp3|wav|mp4|webm|wasm|glsl|vert|frag)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const CONFIG_FILE_RE = /(?:^|\/)(?:vite|vitest|postcss|tailwind|rollup|webpack|esbuild|babel|jest|playwright|cypress|next|eslint|prettier|drizzle|tsconfig|jsconfig)\.config\.[cm]?[jt]s$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.turbo', '.cache', '.minato-worktrees', 'coverage', '__pycache__']);

const KNOWN_TEST_PKGS = new Set([
  'jest',
  '@jest/globals',
  'vitest',
  'mocha',
  'chai',
  'sinon',
  'supertest',
  'msw',
  'jsdom',
  'happy-dom',
  '@testing-library/react',
  '@testing-library/jest-dom',
  '@testing-library/user-event',
  '@testing-library/dom',
  '@playwright/test',
  'cypress',
  'ts-jest',
  'babel-jest',
]);

const KNOWN_BUILD_PKGS = new Set([
  'vite',
  '@vitejs/plugin-react',
  '@vitejs/plugin-react-swc',
  '@vitejs/plugin-vue',
  'typescript',
  'esbuild',
  'tailwindcss',
  '@tailwindcss/vite',
  '@tailwindcss/postcss',
  'postcss',
  'autoprefixer',
  'webpack',
  'rollup',
  'babel-loader',
  '@babel/core',
  '@babel/preset-env',
  '@babel/preset-react',
  '@babel/preset-typescript',
  'ts-node',
  'tsx',
  'nodemon',
  'eslint',
  'prettier',
  'concurrently',
]);

const SERVER_FRAMEWORK_PKGS = ['express', 'fastify', 'koa', 'hono', '@nestjs/core'];
const FRONTEND_FRAMEWORK_PKGS = ['react', 'vue', 'svelte', '@angular/core', 'solid-js', 'next'];
const DATABASE_PKGS: Array<{ pkg: string; family: string }> = [
  { pkg: 'pg', family: 'postgresql' },
  { pkg: 'postgres', family: 'postgresql' },
  { pkg: 'better-sqlite3', family: 'sqlite' },
  { pkg: 'sqlite3', family: 'sqlite' },
  { pkg: 'mysql', family: 'mysql' },
  { pkg: 'mysql2', family: 'mysql' },
  { pkg: 'mariadb', family: 'mysql' },
  { pkg: 'mongodb', family: 'mongodb' },
  { pkg: 'mongoose', family: 'mongodb' },
  { pkg: 'firebase-admin', family: 'firestore' },
  { pkg: 'firebase', family: 'firestore' },
  { pkg: '@prisma/client', family: 'prisma' },
  { pkg: 'sequelize', family: 'sequelize' },
  { pkg: 'typeorm', family: 'typeorm' },
];

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/,\s*([}\]])/g, '$1');
}

function safeReadJson<T>(absPath: string): { ok: true; data: T } | { ok: false; error: string } {
  try {
    const raw = fs.readFileSync(absPath, 'utf-8');
    return { ok: true, data: JSON.parse(stripJsonComments(raw)) as T };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function isInsideRoot(candidate: string, root: string): boolean {
  const absC = path.resolve(candidate);
  const absR = path.resolve(root);
  return absC === absR || absC.startsWith(`${absR}${path.sep}`);
}

function collectFiles(rootDir: string, maxFiles = 500): string[] {
  const out: string[] = [];
  if (!fs.existsSync(rootDir)) return out;
  const walk = (dir: string) => {
    if (out.length >= maxFiles) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        out.push(path.relative(rootDir, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(rootDir);
  return out.sort();
}

function findNearestPackageJson(projectRoot: string, relFile: string): string | null {
  let dir = path.posix.dirname(relFile.replace(/\\/g, '/'));
  for (let i = 0; i < 8; i++) {
    const relPkg = dir === '.' ? 'package.json' : `${dir}/package.json`;
    const absPkg = path.join(projectRoot, relPkg);
    if (fs.existsSync(absPkg) && fs.statSync(absPkg).isFile()) {
      return relPkg;
    }
    if (dir === '.' || dir === '/' || !dir) break;
    dir = path.posix.dirname(dir);
  }
  return null;
}

function classifyFileRole(relPath: string): FileInventoryEntry['role'] {
  const norm = relPath.replace(/\\/g, '/');
  if (TEST_FILE_RE.test(norm)) return 'test';
  if (CONFIG_FILE_RE.test(norm) || /(?:^|\/)(?:tsconfig|jsconfig)\.json$/i.test(norm)) return 'config';
  if (/(?:^|\/)scripts?\//i.test(norm)) return 'script';
  if (ASSET_EXT_RE.test(norm)) return 'asset';
  if (/(?:^|\/)(?:backend|server|api|controllers?|services?|models?|schemas?|routes?|middleware|db|database)\//i.test(norm)) {
    return 'runtime_backend';
  }
  if (/(?:^|\/)(?:frontend|client|web|ui|components?|pages?|views?|hooks?|styles?)\//i.test(norm) || /\.(tsx|jsx)$/i.test(norm)) {
    return 'runtime_frontend';
  }
  if (/(?:^|\/)(?:shared|common|lib|utils?|types?)\//i.test(norm)) return 'runtime_shared';
  return 'other';
}

// ---------------------------------------------------------------------------
// Alias Resolution (tsconfig.json, jsconfig.json, vite.config.*, package.json#imports)
// ---------------------------------------------------------------------------
export function loadAllProjectAliases(projectRoot: string): AliasMappingRule[] {
  const root = path.resolve(projectRoot);
  const rules: AliasMappingRule[] = [];

  const addRule = (find: string, targets: string[], sourceConfig: string, baseDir: string) => {
    const cleanFind = find.trim();
    if (!cleanFind) return;
    const resolvedTargets: string[] = [];
    for (const t of targets) {
      const cleanT = String(t || '').trim().replace(/\/\*$/, '');
      if (!cleanT || cleanT.startsWith('http://') || cleanT.startsWith('https://')) continue;
      const abs = path.resolve(baseDir, cleanT);
      if (isInsideRoot(abs, root)) resolvedTargets.push(abs);
    }
    if (resolvedTargets.length === 0) return;

    if (cleanFind.endsWith('/*')) {
      rules.push({
        find: cleanFind.slice(0, -1),
        isPrefix: true,
        targets: resolvedTargets,
        sourceConfig,
      });
    } else if (cleanFind.endsWith('/')) {
      rules.push({
        find: cleanFind,
        isPrefix: true,
        targets: resolvedTargets,
        sourceConfig,
      });
    } else {
      rules.push({
        find: cleanFind,
        isPrefix: false,
        targets: resolvedTargets,
        sourceConfig,
      });
    }
  };

  // Scan root and first-level frontend/backend/client/server subprojects
  const candidateRoots = ['.', 'frontend', 'client', 'web', 'backend', 'server', 'api', 'app'];
  for (const sub of candidateRoots) {
    const subAbs = sub === '.' ? root : path.join(root, sub);
    if (!fs.existsSync(subAbs) || !fs.statSync(subAbs).isDirectory()) continue;

    // 1. tsconfig.json & jsconfig.json
    for (const cfgName of ['tsconfig.json', 'tsconfig.app.json', 'jsconfig.json']) {
      const cfgPath = path.join(subAbs, cfgName);
      if (!fs.existsSync(cfgPath)) continue;
      const parsed = safeReadJson<{
        compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
      }>(cfgPath);
      if (!parsed.ok) continue;
      const baseUrl = parsed.data.compilerOptions?.baseUrl || '.';
      const baseDir = path.resolve(subAbs, baseUrl);
      const pathsMap = parsed.data.compilerOptions?.paths || {};
      for (const [aliasKey, targets] of Object.entries(pathsMap)) {
        if (!Array.isArray(targets)) continue;
        addRule(aliasKey, targets, path.relative(root, cfgPath).replace(/\\/g, '/'), baseDir);
      }
    }

    // 2. vite.config.* resolve.alias (static parse — never executes user code)
    for (const cfgName of ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cjs']) {
      const cfgPath = path.join(subAbs, cfgName);
      if (!fs.existsSync(cfgPath)) continue;
      try {
        const raw = fs.readFileSync(cfgPath, 'utf-8');
        const aliasBlock = raw.match(/alias\s*:\s*\{([\s\S]*?)\}/);
        if (aliasBlock) {
          const entryRe =
            /["']([^"']+)["']\s*:\s*(?:path\.resolve\s*\(\s*__dirname\s*,\s*["']([^"']+)["']\s*\)|fileURLToPath\s*\(\s*new\s+URL\s*\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)\s*\)|["']([^"']+)["'])/g;
          for (const m of aliasBlock[1].matchAll(entryRe)) {
            const key = m[1];
            const target = m[2] || m[3] || m[4];
            if (key && target && !target.startsWith('http')) {
              const relCfg = path.relative(root, cfgPath).replace(/\\/g, '/');
              addRule(key.endsWith('/') ? key : `${key}/`, [target], relCfg, subAbs);
              addRule(key, [target], relCfg, subAbs);
            }
          }
        }
      } catch {
        // ignore unreadable config
      }
    }

    // 3. package.json Node subpath "imports" (#alias -> ./src/...)
    const pkgPath = path.join(subAbs, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const parsed = safeReadJson<{ imports?: Record<string, string | Record<string, string>> }>(pkgPath);
      if (parsed.ok && parsed.data.imports) {
        const relCfg = path.relative(root, pkgPath).replace(/\\/g, '/');
        for (const [k, v] of Object.entries(parsed.data.imports)) {
          const target = typeof v === 'string' ? v : (v?.default || v?.node || v?.import);
          if (typeof target === 'string' && target.startsWith('.')) {
            addRule(k, [target], relCfg, subAbs);
          }
        }
      }
    }
  }

  // Prefer longest prefix first so "@/lib/" beats "@/"
  rules.sort((a, b) => b.find.length - a.find.length);
  return rules;
}

export function looksLikeInternalAlias(specifier: string, aliases: AliasMappingRule[]): boolean {
  const s = String(specifier || '').trim();
  if (!s) return false;
  if (s.startsWith('@/') || s.startsWith('~/') || s.startsWith('#/')) return true;
  if (s.startsWith('#') && !s.startsWith('#!')) return true;
  for (const r of aliases) {
    if (r.isPrefix && s.startsWith(r.find)) return true;
    if (!r.isPrefix && (s === r.find || s.startsWith(`${r.find}/`))) return true;
  }
  return false;
}

function resolveWithAlias(
  specifier: string,
  aliases: AliasMappingRule[]
): { matchedRule: AliasMappingRule | null; candidateBases: string[] } {
  for (const rule of aliases) {
    if (rule.isPrefix && specifier.startsWith(rule.find)) {
      const tail = specifier.slice(rule.find.length);
      return {
        matchedRule: rule,
        candidateBases: rule.targets.map((dir) => path.join(dir, tail)),
      };
    }
    if (!rule.isPrefix && specifier === rule.find) {
      return { matchedRule: rule, candidateBases: [...rule.targets] };
    }
    if (!rule.isPrefix && specifier.startsWith(`${rule.find}/`)) {
      const tail = specifier.slice(rule.find.length + 1);
      return {
        matchedRule: rule,
        candidateBases: rule.targets.map((dir) => path.join(dir, tail)),
      };
    }
  }
  return { matchedRule: null, candidateBases: [] };
}

function checkExactCasing(projectRoot: string, relPath: string): { exact: boolean; actualPath?: string } {
  const parts = relPath.split('/').filter(Boolean);
  let currentAbs = projectRoot;
  const actualParts: string[] = [];
  for (const part of parts) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(currentAbs);
    } catch {
      return { exact: false };
    }
    if (entries.includes(part)) {
      actualParts.push(part);
      currentAbs = path.join(currentAbs, part);
      continue;
    }
    const lower = part.toLowerCase();
    const ci = entries.find((e) => e.toLowerCase() === lower);
    if (ci) {
      actualParts.push(ci);
      return {
        exact: false,
        actualPath: [...actualParts, ...parts.slice(actualParts.length)].join('/'),
      };
    }
    return { exact: false };
  }
  return { exact: true, actualPath: actualParts.join('/') };
}

function resolveCandidateFileOnDisk(
  projectRoot: string,
  absBase: string
): { resolvedRel: string | null; casingMismatch?: string } {
  if (!isInsideRoot(absBase, projectRoot)) return { resolvedRel: null };
  const ext = path.extname(absBase).toLowerCase();
  const candidates: string[] = [];
  if (ext && CODE_EXTS.has(ext)) {
    candidates.push(absBase);
    // ESM TypeScript allows importing .ts/.tsx using .js/.jsx specifier
    if (ext === '.js') {
      candidates.push(absBase.slice(0, -3) + '.ts', absBase.slice(0, -3) + '.tsx');
    } else if (ext === '.jsx') {
      candidates.push(absBase.slice(0, -4) + '.tsx');
    } else if (ext === '.mjs') {
      candidates.push(absBase.slice(0, -4) + '.mts');
    }
  } else if (ext && ASSET_EXT_RE.test(absBase)) {
    candidates.push(absBase);
  } else {
    candidates.push(
      absBase,
      `${absBase}.ts`,
      `${absBase}.tsx`,
      `${absBase}.js`,
      `${absBase}.jsx`,
      `${absBase}.mjs`,
      `${absBase}.cjs`,
      `${absBase}.json`,
      path.join(absBase, 'index.ts'),
      path.join(absBase, 'index.tsx'),
      path.join(absBase, 'index.js'),
      path.join(absBase, 'index.jsx'),
      path.join(absBase, 'index.mjs'),
      path.join(absBase, 'index.cjs')
    );
  }

  for (const cand of candidates) {
    if (!isInsideRoot(cand, projectRoot)) continue;
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        const rel = path.relative(projectRoot, cand).replace(/\\/g, '/');
        const casing = checkExactCasing(projectRoot, rel);
        if (!casing.exact && casing.actualPath) {
          return { resolvedRel: casing.actualPath, casingMismatch: casing.actualPath };
        }
        return { resolvedRel: rel };
      }
    } catch {
      // ignore
    }
  }
  return { resolvedRel: null };
}

// ---------------------------------------------------------------------------
// AST-Powered Import / Export Parser (handles ESM + CommonJS cleanly)
// ---------------------------------------------------------------------------
function classifySpecifier(specifier: string, aliases: AliasMappingRule[]): ImportKind {
  if (/^(?:https?:|data:|blob:)/i.test(specifier)) return 'url';
  if (ASSET_EXT_RE.test(specifier) && (specifier.startsWith('.') || specifier.startsWith('/') || looksLikeInternalAlias(specifier, aliases))) {
    return 'asset';
  }
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..') {
    return 'relative';
  }
  if (specifier.startsWith('/')) return 'relative';
  if (looksLikeInternalAlias(specifier, aliases)) {
    return specifier.startsWith('#') ? 'subpath_import' : 'alias';
  }
  if (isNodeBuiltinModule(specifier)) return 'builtin';
  return 'external';
}

export function parseImportsAndExports(
  filePath: string,
  content: string,
  aliases: AliasMappingRule[] = []
): {
  imports: ParsedImportRef[];
  exports: string[];
  hasEsmSyntax: boolean;
  hasCommonJsSyntax: boolean;
  syntaxErrors: Array<{ line: number; message: string }>;
} {
  const ext = path.extname(filePath).toLowerCase();
  const scriptKind =
    ext === '.tsx'
      ? ts.ScriptKind.TSX
      : ext === '.jsx'
        ? ts.ScriptKind.JSX
        : ext === '.js' || ext === '.mjs' || ext === '.cjs'
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.ES2022, true, scriptKind);
  const parseDiags = (sf as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics || [];
  const syntaxErrors = parseDiags.slice(0, 12).map((d) => ({
    line: typeof d.start === 'number' ? sf.getLineAndCharacterOfPosition(d.start).line + 1 : 1,
    message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
  }));

  const imports: ParsedImportRef[] = [];
  const exportsSet = new Set<string>();
  let hasEsmSyntax = false;
  let hasCommonJsSyntax = false;

  const getLine = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const hasExportModifier = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  const hasDefaultModifier = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));

  const visit = (node: ts.Node) => {
    // 1. ESM import declaration
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      hasEsmSyntax = true;
      const spec = node.moduleSpecifier.text;
      const clause = node.importClause;
      const isTypeOnly = Boolean(clause?.isTypeOnly);
      let defaultBinding: string | undefined;
      const namedBindings: string[] = [];
      let namespaceBinding = false;
      const sideEffectOnly = !clause;

      if (clause) {
        if (clause.name) defaultBinding = clause.name.text;
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            namespaceBinding = true;
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue;
              namedBindings.push((el.propertyName || el.name).text);
            }
          }
        }
      }

      imports.push({
        specifier: spec,
        line: getLine(node),
        kind: classifySpecifier(spec, aliases),
        syntax: 'esm_import',
        isTypeOnly,
        defaultBinding,
        namedBindings,
        namespaceBinding,
        sideEffectOnly,
      });
    }

    // 2. ESM export declarations (including re-exports)
    else if (ts.isExportDeclaration(node)) {
      hasEsmSyntax = true;
      const spec = node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : null;
      const namedBindings: string[] = [];
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          exportsSet.add(el.name.text);
          if (spec && !el.isTypeOnly) {
            namedBindings.push((el.propertyName || el.name).text);
          }
        }
      } else if (spec && !node.exportClause) {
        exportsSet.add('*');
      } else if (spec && node.exportClause && ts.isNamespaceExport(node.exportClause)) {
        exportsSet.add(node.exportClause.name.text);
      }

      if (spec) {
        imports.push({
          specifier: spec,
          line: getLine(node),
          kind: classifySpecifier(spec, aliases),
          syntax: 'esm_export_from',
          isTypeOnly: Boolean(node.isTypeOnly),
          namedBindings,
        });
      }
    }

    // 3. export default
    else if (ts.isExportAssignment(node) && !node.isExportEquals) {
      hasEsmSyntax = true;
      exportsSet.add('default');
    } else if (ts.isExportAssignment(node) && node.isExportEquals) {
      hasCommonJsSyntax = true;
      exportsSet.add('default');
    }

    // 4. export function / class / interface / type / enum / variable
    else if (
      (ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isEnumDeclaration(node)) &&
      hasExportModifier(node)
    ) {
      hasEsmSyntax = true;
      if (hasDefaultModifier(node)) exportsSet.add('default');
      if (node.name) exportsSet.add(node.name.text);
    } else if (ts.isVariableStatement(node) && hasExportModifier(node)) {
      hasEsmSyntax = true;
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          exportsSet.add(decl.name.text);
        } else if (ts.isObjectBindingPattern(decl.name)) {
          for (const el of decl.name.elements) {
            if (ts.isIdentifier(el.name)) exportsSet.add(el.name.text);
          }
        }
      }
    }

    // 5. CommonJS require('...') & dynamic import('...')
    else if (ts.isCallExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        hasCommonJsSyntax = true;
        const spec = node.arguments[0].text;
        const namedBindings: string[] = [];
        let defaultBinding: string | undefined;
        // Detect destructured require: const { a, b: c } = require('./mod')
        const parent = node.parent;
        if (parent && ts.isVariableDeclaration(parent)) {
          if (ts.isObjectBindingPattern(parent.name)) {
            for (const el of parent.name.elements) {
              const prop = el.propertyName && ts.isIdentifier(el.propertyName)
                ? el.propertyName.text
                : ts.isIdentifier(el.name)
                  ? el.name.text
                  : '';
              if (prop) namedBindings.push(prop);
            }
          } else if (ts.isIdentifier(parent.name)) {
            defaultBinding = parent.name.text;
          }
        }
        imports.push({
          specifier: spec,
          line: getLine(node),
          kind: classifySpecifier(spec, aliases),
          syntax: 'commonjs_require',
          isTypeOnly: false,
          defaultBinding,
          namedBindings,
        });
      } else if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        const spec = node.arguments[0].text;
        let isLazyDefaultImport = false;
        let cur: ts.Node | undefined = node.parent;
        // Direct `lazy(() => import('./X'))` or `lazy(() => { return import('./X'); })` without `.then(...)`
        while (cur && (ts.isParenthesizedExpression(cur) || ts.isReturnStatement(cur) || ts.isBlock(cur))) {
          cur = cur.parent;
        }
        if (cur && (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.parent && ts.isCallExpression(cur.parent)) {
          const callee = cur.parent.expression;
          if (
            (ts.isIdentifier(callee) && callee.text === 'lazy') ||
            (ts.isPropertyAccessExpression(callee) && callee.name.text === 'lazy')
          ) {
            isLazyDefaultImport = true;
          }
        }
        imports.push({
          specifier: spec,
          line: getLine(node),
          kind: classifySpecifier(spec, aliases),
          syntax: 'dynamic_import',
          isTypeOnly: false,
          ...(isLazyDefaultImport ? { defaultBinding: 'React.lazy' } : {}),
          namedBindings: [],
        });
      }
    }

    // 6. CommonJS module.exports / exports.foo
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = node.left;
      if (ts.isPropertyAccessExpression(left)) {
        const objText = left.expression.getText(sf);
        const propText = left.name.text;
        if (objText === 'module' && propText === 'exports') {
          hasCommonJsSyntax = true;
          exportsSet.add('default');
          if (ts.isObjectLiteralExpression(node.right)) {
            for (const p of node.right.properties) {
              if (ts.isShorthandPropertyAssignment(p)) exportsSet.add(p.name.text);
              else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) exportsSet.add(p.name.text);
              else if (ts.isMethodDeclaration(p) && ts.isIdentifier(p.name)) exportsSet.add(p.name.text);
            }
          }
        } else if (objText === 'exports' || objText === 'module.exports') {
          hasCommonJsSyntax = true;
          exportsSet.add(propText);
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  return {
    imports,
    exports: Array.from(exportsSet),
    hasEsmSyntax,
    hasCommonJsSyntax,
    syntaxErrors,
  };
}

// ---------------------------------------------------------------------------
// Closed Export Member Extraction & Imported Member-Access Verification
// ---------------------------------------------------------------------------
const COMMON_JS_RUNTIME_PROPS = new Set([
  'toString',
  'valueOf',
  'toLocaleString',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'constructor',
  'prototype',
  '__proto__',
  'bind',
  'call',
  'apply',
  'name',
  'length',
  'then',
  'catch',
  'finally',
  '__esModule',
  'default',
]);

export const BOGUS_JS_IDENTIFIER_FILENAME_RE =
  /^(?:React|ReactDOM|Object|Array|Math|JSON|Promise|console|window|document|process|Number|String|Boolean|Date|Error|RegExp|Map|Set|Symbol|Proxy|Reflect|Intl|navigator|history|location|localStorage|sessionStorage)\.[A-Za-z_][A-Za-z0-9_]*$/;

export function isBogusIdentifierFilename(relPath: string): boolean {
  const norm = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || norm.includes('/')) return false;
  return BOGUS_JS_IDENTIFIER_FILENAME_RE.test(norm);
}

export function findSameStemExtensionCollisions(
  relFiles: string[]
): Array<{ group: string[]; key: string }> {
  const byDirAndStem = new Map<string, string[]>();
  for (const rawRel of relFiles) {
    const rel = rawRel.replace(/\\/g, '/');
    if (/^(?:dist|build|node_modules|\.git|\.next|coverage)\//i.test(rel)) continue;
    if (/\.d\.[cm]?ts$/i.test(rel)) continue;
    const ext = path.posix.extname(rel).toLowerCase();
    if (!CODE_EXTS.has(ext)) continue;
    const dir = path.posix.dirname(rel);
    const base = path.posix.basename(rel, ext);
    const key = `${dir}::${base}`.toLowerCase();
    const list = byDirAndStem.get(key) || [];
    list.push(rel);
    byDirAndStem.set(key, list);
  }
  const collisions: Array<{ group: string[]; key: string }> = [];
  for (const [key, group] of byDirAndStem.entries()) {
    if (group.length > 1) {
      collisions.push({ key, group: [...group].sort() });
    }
  }
  return collisions;
}

export interface ExportedMemberDescriptor {
  namedMembers: Map<string, Set<string>>;
  defaultMembers: Set<string> | null;
}

function getPropertyKeyName(nameNode: ts.PropertyName): string | null {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function extractClosedObjectLiteralMembers(expr: ts.Expression): Set<string> | null {
  let inner: ts.Expression = expr;
  while (ts.isParenthesizedExpression(inner)) {
    inner = inner.expression;
  }
  // Allow `... as const` or `<const>...`, but bail out on arbitrary casts (`{} as Record<string, any>`)
  if (ts.isAsExpression(inner)) {
    if (ts.isTypeReferenceNode(inner.type) && ts.isIdentifier(inner.type.typeName) && inner.type.typeName.text === 'const') {
      inner = inner.expression;
    } else if (ts.isObjectLiteralExpression(inner.expression) && inner.expression.properties.length === 0) {
      return null;
    } else {
      inner = inner.expression;
    }
  }
  if (!ts.isObjectLiteralExpression(inner)) return null;

  const members = new Set<string>();
  for (const prop of inner.properties) {
    if (ts.isSpreadAssignment(prop)) {
      // Spread makes the runtime key set non-exhaustive statically
      return null;
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      members.add(prop.name.text);
    } else if (
      ts.isPropertyAssignment(prop) ||
      ts.isMethodDeclaration(prop) ||
      ts.isGetAccessorDeclaration(prop) ||
      ts.isSetAccessorDeclaration(prop)
    ) {
      const name = getPropertyKeyName(prop.name);
      if (!name) return null; // computed property key makes keys dynamic
      members.add(name);
    }
  }
  return members;
}

export function extractClosedExportedMembers(
  filePath: string,
  content: string
): ExportedMemberDescriptor {
  const ext = path.extname(filePath).toLowerCase();
  const scriptKind =
    ext === '.tsx'
      ? ts.ScriptKind.TSX
      : ext === '.jsx'
        ? ts.ScriptKind.JSX
        : ext === '.js' || ext === '.mjs' || ext === '.cjs'
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.ES2022, true, scriptKind);

  const localObjects = new Map<string, Set<string>>();
  const openSymbols = new Set<string>();
  const namedMembers = new Map<string, Set<string>>();
  let defaultMembers: Set<string> | null = null;

  const hasExportMod = (node: ts.Node) =>
    ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));

  // Pass 1: collect top-level object literals & exports
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const isExported = hasExportMod(stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const symName = decl.name.text;
        const members = extractClosedObjectLiteralMembers(decl.initializer);
        if (members) {
          localObjects.set(symName, members);
          if (isExported) namedMembers.set(symName, members);
        } else {
          openSymbols.add(symName);
        }
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        const localName = (el.propertyName || el.name).text;
        const exportedName = el.name.text;
        const members = localObjects.get(localName);
        if (members && !openSymbols.has(localName)) {
          namedMembers.set(exportedName, members);
        }
      }
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      if (ts.isIdentifier(stmt.expression)) {
        const members = localObjects.get(stmt.expression.text);
        if (members && !openSymbols.has(stmt.expression.text)) {
          defaultMembers = members;
        }
      } else {
        const litMembers = extractClosedObjectLiteralMembers(stmt.expression);
        if (litMembers) defaultMembers = litMembers;
      }
    } else if (ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression) && stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = stmt.expression.left;
      if (ts.isPropertyAccessExpression(left) && left.expression.getText(sf) === 'module' && left.name.text === 'exports') {
        const litMembers = extractClosedObjectLiteralMembers(stmt.expression.right);
        if (litMembers) defaultMembers = litMembers;
      }
    }
  }

  // Pass 2: account for direct property mutations (e.g. storageService.extra = ...) or Object.assign(storageService, ...)
  const markMutationVisitor = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
      if (ts.isIdentifier(node.left.expression)) {
        const objName = node.left.expression.text;
        const prop = node.left.name.text;
        localObjects.get(objName)?.add(prop);
        namedMembers.get(objName)?.add(prop);
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Object' &&
      node.expression.name.text === 'assign' &&
      node.arguments.length >= 1 &&
      ts.isIdentifier(node.arguments[0])
    ) {
      const targetName = node.arguments[0].text;
      localObjects.delete(targetName);
      namedMembers.delete(targetName);
    }
    ts.forEachChild(node, markMutationVisitor);
  };
  ts.forEachChild(sf, markMutationVisitor);

  return { namedMembers, defaultMembers };
}

export interface ImportedBindingBindingRef {
  localName: string;
  specifier: string;
  resolvedTarget: string;
  importedName: string; // 'default', '*', or named symbol
}

export function findImportedMemberAccessMismatches(params: {
  fileRel: string;
  content: string;
  bindings: ImportedBindingBindingRef[];
  getTargetDescriptor: (relTarget: string) => {
    exports: Set<string>;
    namedMembers: Map<string, Set<string>>;
    defaultMembers: Set<string> | null;
    hasStarReexport: boolean;
  };
}): Array<{
  file: string;
  targetFile: string;
  line: number;
  localName: string;
  specifier: string;
  propertyName: string;
  availableMembers: string[];
}> {
  if (params.bindings.length === 0) return [];
  const bindingMap = new Map<string, ImportedBindingBindingRef>();
  for (const b of params.bindings) {
    if (b.localName) bindingMap.set(b.localName, b);
  }

  const ext = path.extname(params.fileRel).toLowerCase();
  const scriptKind =
    ext === '.tsx'
      ? ts.ScriptKind.TSX
      : ext === '.jsx'
        ? ts.ScriptKind.JSX
        : ext === '.js' || ext === '.mjs' || ext === '.cjs'
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(params.fileRel, params.content, ts.ScriptTarget.ES2022, true, scriptKind);

  const mismatches: Array<{
    file: string;
    targetFile: string;
    line: number;
    localName: string;
    specifier: string;
    propertyName: string;
    availableMembers: string[];
  }> = [];
  const seen = new Set<string>();
  const scopeStack: Array<Set<string>> = [];

  const isShadowed = (name: string) => scopeStack.some((s) => s.has(name));

  const collectBindingNames = (nameNode: ts.BindingName | undefined, out: Set<string>) => {
    if (!nameNode) return;
    if (ts.isIdentifier(nameNode)) {
      out.add(nameNode.text);
    } else if (ts.isObjectBindingPattern(nameNode)) {
      for (const el of nameNode.elements) collectBindingNames(el.name, out);
    } else if (ts.isArrayBindingPattern(nameNode)) {
      for (const el of nameNode.elements) {
        if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
      }
    }
  };

  const visit = (node: ts.Node) => {
    let pushedScope = false;
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isBlock(node) ||
      ts.isCatchClause(node)
    ) {
      const localVars = new Set<string>();
      if (ts.isFunctionLike(node)) {
        for (const p of node.parameters) collectBindingNames(p.name, localVars);
      }
      if (ts.isCatchClause(node) && node.variableDeclaration) {
        collectBindingNames(node.variableDeclaration.name, localVars);
      }
      if (ts.isBlock(node)) {
        for (const st of node.statements) {
          if (ts.isVariableStatement(st)) {
            for (const d of st.declarationList.declarations) collectBindingNames(d.name, localVars);
          } else if (ts.isFunctionDeclaration(st) && st.name) {
            localVars.add(st.name.text);
          }
        }
      }
      scopeStack.push(localVars);
      pushedScope = true;
    }

    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const localName = node.expression.text;
      const propName = node.name.text;
      const binding = bindingMap.get(localName);
      if (binding && !isShadowed(localName) && !COMMON_JS_RUNTIME_PROPS.has(propName)) {
        const desc = params.getTargetDescriptor(binding.resolvedTarget);
        let closedMembers: Set<string> | null = null;
        if (binding.importedName === '*') {
          if (!desc.hasStarReexport && desc.exports.size > 0) {
            closedMembers = desc.exports;
          }
        } else if (binding.importedName === 'default') {
          closedMembers = desc.defaultMembers;
        } else {
          closedMembers = desc.namedMembers.get(binding.importedName) ?? null;
        }
        if (closedMembers && !closedMembers.has(propName)) {
          const line = sf.getLineAndCharacterOfPosition(node.name.getStart(sf)).line + 1;
          const dedupKey = `${line}::${localName}::${propName}`;
          if (!seen.has(dedupKey)) {
            seen.add(dedupKey);
            mismatches.push({
              file: params.fileRel,
              targetFile: binding.resolvedTarget,
              line,
              localName,
              specifier: binding.specifier,
              propertyName: propName,
              availableMembers: Array.from(closedMembers).sort(),
            });
          }
        }
      }
    }

    ts.forEachChild(node, visit);
    if (pushedScope) scopeStack.pop();
  };

  visit(sf);
  return mismatches;
}

// ---------------------------------------------------------------------------
// API Route & Endpoint Extraction (for frontend <-> backend contract checking)
// ---------------------------------------------------------------------------
function extractBackendRoutes(content: string): string[] {
  const routes = new Set<string>();
  const rx = /\b(?:app|router|server|fastify)\.(?:get|post|put|patch|delete|all|use)\s*\(\s*["'](\/[^"']*)["']/gi;
  for (const m of content.matchAll(rx)) {
    const r = m[1].trim();
    if (r && r.startsWith('/')) routes.add(r);
  }
  return Array.from(routes);
}

function extractFrontendApiCalls(content: string): string[] {
  const calls = new Set<string>();
  const rx = /(?:fetch|axios\.(?:get|post|put|patch|delete)|api\.(?:get|post|put|patch|delete))\s*\(\s*[`"'](\/api\/[^`"'?$]*)/gi;
  for (const m of content.matchAll(rx)) {
    const ep = m[1].trim();
    if (ep) calls.add(ep);
  }
  return Array.from(calls);
}

function routeMatchesEndpoint(routePattern: string, endpoint: string): boolean {
  const normRoute = routePattern.replace(/\/+$/, '') || '/';
  const normEp = endpoint.replace(/\/+$/, '') || '/';
  if (normRoute === normEp) return true;
  if (normRoute !== '/' && normEp.startsWith(`${normRoute}/`)) return true;
  const rxStr = '^' + normRoute.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z0-9_]+/g, '[^/]+') + '$';
  try {
    return new RegExp(rxStr).test(normEp);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Single-Architecture Audit
// ---------------------------------------------------------------------------
export function auditSingleArchitecture(
  projectRoot: string,
  files: FileInventoryEntry[],
  pkgMaps: Map<string, {
    type?: string;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    peerDependencies: Record<string, string>;
    optionalDependencies: Record<string, string>;
    scripts: Record<string, string>;
  }>
): SingleArchitectureReport {
  const conflicts: InventoryIssue[] = [];
  const allDeps = new Set<string>();
  let pkgType: string | undefined;

  for (const [relPkg, pkg] of pkgMaps.entries()) {
    if (relPkg === 'package.json') pkgType = pkg.type;
    for (const k of [
      ...Object.keys(pkg.dependencies),
      ...Object.keys(pkg.devDependencies),
      ...Object.keys(pkg.peerDependencies),
      ...Object.keys(pkg.optionalDependencies),
    ]) {
      allDeps.add(k);
    }
  }

  // Also infer server/frontend/db usage from actual imports in code
  const importedExternalPkgs = new Set<string>();
  for (const f of files) {
    if (f.role === 'test') continue;
    for (const imp of f.imports) {
      if (imp.kind === 'external' && !imp.isTypeOnly) {
        importedExternalPkgs.add(extractNpmPackageName(imp.specifier));
      }
    }
  }

  const combinedPkgs = new Set([...allDeps, ...importedExternalPkgs]);
  const serverFrameworks = SERVER_FRAMEWORK_PKGS.filter((fw) => combinedPkgs.has(fw));
  const frontendFrameworks = FRONTEND_FRAMEWORK_PKGS.filter((fw) => combinedPkgs.has(fw));
  const dbFamilies = Array.from(
    new Set(DATABASE_PKGS.filter((d) => combinedPkgs.has(d.pkg)).map((d) => d.family))
  );

  // Detect multiple conflicting HTTP server frameworks
  if (serverFrameworks.length > 1) {
    conflicts.push({
      code: 'ARCHITECTURE_CONFLICT',
      severity: 'critical',
      file: 'package.json',
      message: `Múltiples frameworks de servidor HTTP incompatibles detectados en el mismo proyecto: ${serverFrameworks.join(', ')}.`,
      recommendedFix: `Selecciona un único framework backend (${serverFrameworks[0]}) y elimina las referencias a los demás.`,
      assignedRole: 'software_architect',
    });
  }

  // Detect multiple conflicting database engines (allow prisma/sequelize/typeorm alongside one concrete driver)
  const concreteDbs = dbFamilies.filter((d) => !['prisma', 'sequelize', 'typeorm'].includes(d));
  if (concreteDbs.length > 1) {
    conflicts.push({
      code: 'ARCHITECTURE_CONFLICT',
      severity: 'critical',
      file: 'package.json',
      message: `Múltiples motores de base de datos contradictorios detectados: ${concreteDbs.join(', ')}.`,
      recommendedFix: `Consolida la persistencia en una única base de datos (${concreteDbs[0]}) definida por la Autoridad Técnica Central.`,
      assignedRole: 'software_architect',
    });
  }

  // Detect duplicate server entrypoints
  const serverEntryFiles = files
    .filter((f) =>
      /(?:^|\/)(?:server|app|index)\.(?:ts|js|mjs|cjs)$/i.test(f.relPath) &&
      f.role !== 'test' &&
      f.role !== 'config'
    )
    .filter((f) => {
      try {
        const text = fs.readFileSync(path.join(projectRoot, f.relPath), 'utf-8');
        return /\b(?:express|fastify|koa|hono|http\.createServer|createServer)\s*\(/i.test(text) && /\.(?:listen)\s*\(/.test(text);
      } catch {
        return false;
      }
    })
    .map((f) => f.relPath);

  if (serverEntryFiles.length > 1) {
    conflicts.push({
      code: 'ARCHITECTURE_CONFLICT',
      severity: 'critical',
      file: serverEntryFiles[0],
      message: `Múltiples puntos de entrada de servidor HTTP con .listen() detectados: ${serverEntryFiles.join(', ')}.`,
      recommendedFix: `Mantén un único servidor principal y consolida las rutas como módulos importados desde él.`,
      assignedRole: 'integration_specialist',
    });
  }

  // Detect duplicate frontend entries
  const frontendEntryFiles = files
    .filter((f) => /(?:^|\/)(?:src\/)?(?:main|index)\.(?:tsx|jsx|ts|js)$/i.test(f.relPath))
    .filter((f) => {
      try {
        const text = fs.readFileSync(path.join(projectRoot, f.relPath), 'utf-8');
        return /createRoot|ReactDOM\.render|createApp/.test(text);
      } catch {
        return false;
      }
    })
    .map((f) => f.relPath);

  if (frontendEntryFiles.length > 1) {
    // Only conflict if they are in the same frontend root (e.g. src/main.tsx and src/index.tsx)
    const roots = new Set(frontendEntryFiles.map((p) => path.posix.dirname(p)));
    if (roots.size < frontendEntryFiles.length) {
      conflicts.push({
        code: 'DUPLICATE_FILE_CONFLICT',
        severity: 'critical',
        file: frontendEntryFiles[0],
        message: `Múltiples puntos de entrada frontend en la misma carpeta: ${frontendEntryFiles.join(', ')}.`,
        recommendedFix: `Conserva un único archivo de arranque frontend y elimina el duplicado.`,
        assignedRole: 'frontend_developer',
      });
    }
  }

  // Detect same-directory same-stem extension collisions (e.g. src/services/taskService.ts + taskService.tsx, tailwind.config.js + .cjs)
  for (const col of findSameStemExtensionCollisions(files.map((f) => f.relPath))) {
    conflicts.push({
      code: 'DUPLICATE_FILE_CONFLICT',
      severity: 'critical',
      file: col.group[0],
      targetFile: col.group[1],
      message: `Colisión de extensiones para el mismo módulo en la misma carpeta: ${col.group.join(' y ')}.`,
      recommendedFix: `Consolida "${col.group.join(', ')}" en un único archivo canónico y elimina el duplicado.`,
      assignedRole: 'integration_specialist',
    });
  }

  // Detect duplicate conflicting basenames in parallel backend/src directories (e.g. utils/validation.js vs src/utils/validation.js)
  const fileByTail = new Map<string, string[]>();
  for (const f of files) {
    if (f.role === 'test' || f.role === 'asset' || f.role === 'config') continue;
    const parts = f.relPath.split('/');
    if (parts.length < 2) continue;
    const base = path.posix.basename(f.relPath);
    if (base.startsWith('index.') || /^(?:types|constants|config|styles)\./i.test(base)) continue;
    const tail = parts.slice(-2).join('/').toLowerCase();
    const arr = fileByTail.get(tail) || [];
    arr.push(f.relPath);
    fileByTail.set(tail, arr);
  }
  for (const [tail, group] of fileByTail.entries()) {
    if (group.length > 1) {
      // Allow separate frontend/ and backend/ copies if clearly partitioned
      const onlyTwoSides =
        group.length === 2 &&
        group.some((p) => /^(?:frontend|client|web)\//i.test(p)) &&
        group.some((p) => /^(?:backend|server|api)\//i.test(p));
      if (!onlyTwoSides) {
        conflicts.push({
          code: 'DUPLICATE_FILE_CONFLICT',
          severity: 'warning',
          file: group[0],
          message: `Posibles archivos duplicados/contradictorios para "${tail}": ${group.join(', ')}.`,
          recommendedFix: `Verifica cuál es la ubicación canónica en la arquitectura y elimina o consolida el duplicado.`,
          assignedRole: 'integration_specialist',
        });
      }
    }
  }

  // Detect ESM vs CommonJS mismatch in .js files under package.json "type": "module"
  let esmFiles = 0;
  let cjsFiles = 0;
  for (const f of files) {
    if (f.role === 'test' || f.role === 'config') continue;
    const ext = path.posix.extname(f.relPath).toLowerCase();
    if (ext !== '.js') continue;
    try {
      const content = fs.readFileSync(path.join(projectRoot, f.relPath), 'utf-8');
      const hasEsm = /^\s*(?:import|export)\s/m.test(content);
      const hasCjs = /\b(?:require\s*\(|module\.exports\s*=|exports\.[A-Za-z_])/m.test(content);
      if (hasEsm) esmFiles += 1;
      if (hasCjs) cjsFiles += 1;
      const pkg = f.nearestPackageJson ? pkgMaps.get(f.nearestPackageJson) : undefined;
      if (pkg?.type === 'module' && hasCjs) {
        conflicts.push({
          code: 'MODULE_SYSTEM_MISMATCH',
          severity: 'critical',
          file: f.relPath,
          message: `El archivo "${f.relPath}" usa sintaxis CommonJS (require/module.exports) pero su package.json declara "type": "module".`,
          recommendedFix: `Convierte el archivo a import/export ESM o renómbralo a .cjs.`,
          assignedRole: 'build_fixer',
        });
      }
    } catch {
      // ignore
    }
  }

  // API contract check (only when both frontend calls and backend routes exist)
  const apiRoutesDefined = new Set<string>();
  const apiEndpointsCalled: Array<{ file: string; endpoint: string }> = [];
  for (const f of files) {
    if (f.role === 'test' || f.role === 'asset') continue;
    try {
      const content = fs.readFileSync(path.join(projectRoot, f.relPath), 'utf-8');
      if (f.role === 'runtime_backend' || serverEntryFiles.includes(f.relPath)) {
        for (const r of extractBackendRoutes(content)) apiRoutesDefined.add(r);
      }
      if (f.role === 'runtime_frontend' || frontendEntryFiles.includes(f.relPath)) {
        for (const ep of extractFrontendApiCalls(content)) {
          apiEndpointsCalled.push({ file: f.relPath, endpoint: ep });
        }
      }
    } catch {
      // ignore
    }
  }

  const routesArr = Array.from(apiRoutesDefined);
  const unmatchedApiCalls: Array<{ file: string; endpoint: string }> = [];
  if (routesArr.length > 0 && apiEndpointsCalled.length > 0) {
    for (const call of apiEndpointsCalled) {
      const matched = routesArr.some((r) => routeMatchesEndpoint(r, call.endpoint));
      if (!matched) {
        unmatchedApiCalls.push(call);
        conflicts.push({
          code: 'API_CONTRACT_MISMATCH',
          severity: 'warning',
          file: call.file,
          specifier: call.endpoint,
          message: `El frontend invoca "${call.endpoint}" pero no se encontró ninguna ruta coincidente en el backend (${routesArr.slice(0, 6).join(', ')}).`,
          recommendedFix: `Alinea el contrato API entre "${call.file}" y el router backend correspondiente.`,
          assignedRole: 'integration_specialist',
        });
      }
    }
  }

  const hasFrontendDir = files.some((f) => /^(?:frontend|client|web)\//i.test(f.relPath));
  const hasBackendDir = files.some((f) => /^(?:backend|server|api)\//i.test(f.relPath));
  const architectureType: SingleArchitectureReport['architectureType'] =
    hasFrontendDir && hasBackendDir
      ? 'fullstack_monorepo'
      : frontendFrameworks.length > 0 && serverFrameworks.length > 0
        ? 'fullstack_single'
        : serverFrameworks.length > 0
          ? 'backend'
          : frontendFrameworks.length > 0
            ? 'frontend'
            : files.some((f) => /\.html?$/i.test(f.relPath))
              ? 'static'
              : files.length > 0
                ? 'library'
                : 'unknown';

  const moduleSystem: SingleArchitectureReport['moduleSystem'] =
    esmFiles > 0 && cjsFiles > 0
      ? 'mixed'
      : esmFiles > 0 || pkgType === 'module'
        ? 'esm'
        : cjsFiles > 0 || pkgType === 'commonjs'
          ? 'commonjs'
          : 'unknown';

  return {
    ok: !conflicts.some((c) => c.severity === 'critical'),
    architectureType,
    primaryEntryPoint: serverEntryFiles[0] || frontendEntryFiles[0] || null,
    frontendRoot: hasFrontendDir
      ? (files.find((f) => /^(?:frontend|client|web)\//i.test(f.relPath))?.relPath.split('/')[0] || null)
      : frontendEntryFiles[0]
        ? path.posix.dirname(frontendEntryFiles[0])
        : null,
    backendRoot: hasBackendDir
      ? (files.find((f) => /^(?:backend|server|api)\//i.test(f.relPath))?.relPath.split('/')[0] || null)
      : serverEntryFiles[0]
        ? path.posix.dirname(serverEntryFiles[0])
        : null,
    serverFrameworks,
    frontendFrameworks,
    databases: dbFamilies,
    serverEntryFiles,
    frontendEntryFiles,
    apiRoutesDefined: routesArr,
    apiEndpointsCalled,
    unmatchedApiCalls,
    moduleSystem,
    conflicts,
  };
}

// ---------------------------------------------------------------------------
// Real Full-Project Integrity Inventory
// ---------------------------------------------------------------------------
export function runProjectIntegrityInventory(
  projectPath: string,
  options?: { onlyFiles?: string[]; maxFiles?: number }
): ProjectIntegrityInventory {
  const root = path.resolve(projectPath);
  const issues: InventoryIssue[] = [];
  const aliases = fs.existsSync(root) ? loadAllProjectAliases(root) : [];
  const allDiskFiles = fs.existsSync(root) ? collectFiles(root, options?.maxFiles ?? 400) : [];
  const scopeSet = options?.onlyFiles ? new Set(options.onlyFiles.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, ''))) : null;

  // Load all package.json manifests (root + subprojects)
  const pkgMaps = new Map<
    string,
    {
      type?: string;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
      optionalDependencies: Record<string, string>;
      scripts: Record<string, string>;
      hasWorkspaces?: boolean;
    }
  >();
  for (const rel of allDiskFiles) {
    if (path.posix.basename(rel) !== 'package.json') continue;
    const abs = path.join(root, rel);
    const parsed = safeReadJson<Record<string, unknown>>(abs);
    if (!parsed.ok) {
      issues.push({
        code: 'INVALID_PACKAGE_JSON',
        severity: 'critical',
        file: rel,
        message: `${rel} contiene JSON inválido: ${parsed.error}`,
        recommendedFix: `Corrige la sintaxis JSON en ${rel}.`,
        assignedRole: 'build_fixer',
      });
      continue;
    }
    const obj = parsed.data;
    const wsField = obj.workspaces;
    const hasWorkspaces =
      (Array.isArray(wsField) && wsField.length > 0) ||
      Boolean(
        wsField &&
          typeof wsField === 'object' &&
          Array.isArray((wsField as { packages?: unknown }).packages) &&
          ((wsField as { packages: unknown[] }).packages.length > 0)
      );
    pkgMaps.set(rel, {
      type: typeof obj.type === 'string' ? obj.type : undefined,
      dependencies: (obj.dependencies && typeof obj.dependencies === 'object' ? obj.dependencies : {}) as Record<string, string>,
      devDependencies: (obj.devDependencies && typeof obj.devDependencies === 'object' ? obj.devDependencies : {}) as Record<string, string>,
      peerDependencies: (obj.peerDependencies && typeof obj.peerDependencies === 'object' ? obj.peerDependencies : {}) as Record<string, string>,
      optionalDependencies: (obj.optionalDependencies && typeof obj.optionalDependencies === 'object' ? obj.optionalDependencies : {}) as Record<string, string>,
      scripts: (obj.scripts && typeof obj.scripts === 'object' ? obj.scripts : {}) as Record<string, string>,
      hasWorkspaces,
    });
  }
  const rootIsWorkspaceHost = Boolean(
    pkgMaps.get('package.json')?.hasWorkspaces ||
      fs.existsSync(path.join(root, 'pnpm-workspace.yaml')) ||
      fs.existsSync(path.join(root, 'lerna.json'))
  );

  // Parse all source files into inventory
  const files: FileInventoryEntry[] = [];
  const fileByRel = new Map<string, FileInventoryEntry>();
  for (const rel of allDiskFiles) {
    const ext = path.posix.extname(rel).toLowerCase();
    if (!CODE_EXTS.has(ext)) continue;
    const abs = path.join(root, rel);
    let content = '';
    try {
      content = fs.readFileSync(abs, 'utf-8');
    } catch {
      continue;
    }
    const parsed = parseImportsAndExports(rel, content, aliases);
    const entry: FileInventoryEntry = {
      relPath: rel,
      role: classifyFileRole(rel),
      exports: parsed.exports,
      imports: parsed.imports,
      syntaxOk: parsed.syntaxErrors.length === 0,
      syntaxErrors: parsed.syntaxErrors,
      nearestPackageJson: findNearestPackageJson(root, rel),
    };
    files.push(entry);
    fileByRel.set(rel, entry);
  }

  const rootExportsCache = new Map<string, Set<string>>();
  const getExportsRecursive = (relTarget: string, visited = new Set<string>()): Set<string> => {
    if (visited.has(relTarget)) return new Set();
    const cached = rootExportsCache.get(relTarget);
    if (cached) return cached;
    visited.add(relTarget);
    const entry = fileByRel.get(relTarget);
    if (!entry) return new Set();
    const set = new Set(entry.exports);
    if (set.has('*')) {
      for (const imp of entry.imports) {
        if (imp.syntax !== 'esm_export_from') continue;
        const resolved = resolveImportTarget(relTarget, imp);
        if (resolved.resolvedRel) {
          for (const sym of getExportsRecursive(resolved.resolvedRel, visited)) {
            if (sym !== 'default' && sym !== '*') set.add(sym);
          }
        }
      }
    }
    rootExportsCache.set(relTarget, set);
    return set;
  };

  const resolveImportTarget = (
    fromRel: string,
    imp: ParsedImportRef
  ): { resolvedRel: string | null; casingMismatch?: string; aliasUnconfigured?: boolean } => {
    // Strip Vite/bundler query (?raw, ?inline, ?url) and #hash suffixes before disk lookup
    const cleanSpec = imp.specifier.split(/[?#]/)[0];
    if (!cleanSpec) return { resolvedRel: null };
    const fromDir = path.dirname(path.join(root, fromRel));
    if (imp.kind === 'asset') {
      if (cleanSpec.startsWith('/')) {
        const stripped = cleanSpec.replace(/^\/+/, '');
        const direct = resolveCandidateFileOnDisk(root, path.join(root, stripped));
        if (direct.resolvedRel) return direct;
        const fromPublic = resolveCandidateFileOnDisk(root, path.join(root, 'public', stripped));
        if (fromPublic.resolvedRel) return fromPublic;
        const nearestPkg = fileByRel.get(fromRel)?.nearestPackageJson;
        if (nearestPkg && nearestPkg !== 'package.json') {
          const pkgRoot = path.dirname(path.join(root, nearestPkg));
          const subDirect = resolveCandidateFileOnDisk(root, path.join(pkgRoot, stripped));
          if (subDirect.resolvedRel) return subDirect;
          const subPublic = resolveCandidateFileOnDisk(root, path.join(pkgRoot, 'public', stripped));
          if (subPublic.resolvedRel) return subPublic;
        }
        return { resolvedRel: null };
      }
      if (cleanSpec.startsWith('.')) {
        return resolveCandidateFileOnDisk(root, path.resolve(fromDir, cleanSpec));
      }
      const { matchedRule, candidateBases } = resolveWithAlias(cleanSpec, aliases);
      if (matchedRule) {
        for (const base of candidateBases) {
          const res = resolveCandidateFileOnDisk(root, base);
          if (res.resolvedRel) return res;
        }
        return { resolvedRel: null };
      }
      return resolveCandidateFileOnDisk(root, path.resolve(fromDir, cleanSpec));
    }
    if (imp.kind === 'relative') {
      const absBase = cleanSpec.startsWith('/')
        ? path.join(root, cleanSpec.replace(/^\/+/, ''))
        : path.resolve(fromDir, cleanSpec);
      return resolveCandidateFileOnDisk(root, absBase);
    }
    if (imp.kind === 'alias' || imp.kind === 'subpath_import') {
      const { matchedRule, candidateBases } = resolveWithAlias(cleanSpec, aliases);
      if (!matchedRule) {
        return { resolvedRel: null, aliasUnconfigured: true };
      }
      for (const base of candidateBases) {
        const res = resolveCandidateFileOnDisk(root, base);
        if (res.resolvedRel) return res;
      }
      return { resolvedRel: null };
    }
    return { resolvedRel: null };
  };

  // Validate syntax, imports, exports, aliases, and track external dependencies
  let checkedInternalLinks = 0;
  const brokenInternalImports: InventoryIssue[] = [];
  const exportMismatches: InventoryIssue[] = [];
  const builtinModulesUsed = new Set<string>();
  const internalAliasesUsed = new Set<string>();

  const pkgUsage = new Map<
    string,
    {
      packageName: string;
      usedInFiles: Set<string>;
      usedInRuntimeFiles: Set<string>;
      usedInTestOrBuildFiles: Set<string>;
      nearestPkgRel: string | null;
    }
  >();

  for (const file of files) {
    if (scopeSet && !scopeSet.has(file.relPath)) continue;

    if (!file.syntaxOk) {
      for (const se of file.syntaxErrors.slice(0, 3)) {
        issues.push({
          code: 'SYNTAX_ERROR',
          severity: 'critical',
          file: file.relPath,
          line: se.line,
          message: `Error de sintaxis en ${file.relPath}:${se.line}: ${se.message}`,
          recommendedFix: `Corrige la sintaxis en la línea ${se.line} de ${file.relPath}.`,
          assignedRole: 'build_fixer',
        });
      }
    }

    for (const imp of file.imports) {
      if (imp.kind === 'url' || imp.kind === 'asset') {
        if (imp.kind === 'asset') {
          const target = resolveImportTarget(file.relPath, imp);
          if (!target.resolvedRel && !target.aliasUnconfigured) {
            const issue: InventoryIssue = {
              code: 'MISSING_INTERNAL_MODULE',
              severity: 'warning',
              file: file.relPath,
              line: imp.line,
              specifier: imp.specifier,
              message: `Recurso interno "${imp.specifier}" referenciado en ${file.relPath}:${imp.line} no existe en disco.`,
              recommendedFix: `Crea el recurso "${imp.specifier}" o corrige la ruta en ${file.relPath}.`,
              assignedRole: file.role === 'runtime_frontend' ? 'frontend_developer' : 'integration_specialist',
            };
            brokenInternalImports.push(issue);
            issues.push(issue);
          }
        }
        continue;
      }

      if (imp.kind === 'builtin') {
        builtinModulesUsed.add(imp.specifier);
        continue;
      }

      if (imp.kind === 'relative' || imp.kind === 'alias' || imp.kind === 'subpath_import') {
        if (imp.kind === 'alias' || imp.kind === 'subpath_import') {
          internalAliasesUsed.add(imp.specifier);
        }
        checkedInternalLinks += 1;
        const resolved = resolveImportTarget(file.relPath, imp);

        if (resolved.aliasUnconfigured) {
          const issue: InventoryIssue = {
            code: 'ALIAS_UNCONFIGURED',
            severity: 'critical',
            file: file.relPath,
            line: imp.line,
            specifier: imp.specifier,
            message: `Alias interno "${imp.specifier}" usado en ${file.relPath}:${imp.line} no tiene configuración en tsconfig.json, jsconfig.json, vite.config.* ni package.json#imports.`,
            recommendedFix: `Configura el alias "${imp.specifier.split('/')[0]}/*" en tsconfig.json/jsconfig.json y vite.config.* o reemplázalo por una ruta relativa válida.`,
            assignedRole: 'integration_specialist',
          };
          brokenInternalImports.push(issue);
          issues.push(issue);
          continue;
        }

        if (!resolved.resolvedRel) {
          const issue: InventoryIssue = {
            code: 'MISSING_INTERNAL_MODULE',
            severity: 'critical',
            file: file.relPath,
            line: imp.line,
            specifier: imp.specifier,
            message: `Módulo interno inexistente: "${imp.specifier}" importado en ${file.relPath}:${imp.line}.`,
            recommendedFix: `Implementa el archivo faltante "${imp.specifier}" con sus exports correspondientes o corrige la ruta en ${file.relPath}.`,
            assignedRole: file.role === 'runtime_backend' ? 'backend_developer' : file.role === 'runtime_frontend' ? 'frontend_developer' : 'integration_specialist',
          };
          brokenInternalImports.push(issue);
          issues.push(issue);
          continue;
        }

        if (resolved.casingMismatch) {
          const issue: InventoryIssue = {
            code: 'CASING_MISMATCH',
            severity: 'critical',
            file: file.relPath,
            line: imp.line,
            specifier: imp.specifier,
            message: `Mayúsculas/minúsculas inconsistentes en "${imp.specifier}" (${file.relPath}:${imp.line}); archivo real: "${resolved.casingMismatch}".`,
            recommendedFix: `Ajusta la ruta importada para coincidir exactamente con "${resolved.casingMismatch}".`,
            assignedRole: 'integration_specialist',
          };
          brokenInternalImports.push(issue);
          issues.push(issue);
        }

        // Export <-> Import contract check (skip JSON assets and dynamic side-effects)
        if (!resolved.resolvedRel.endsWith('.json') && CODE_EXTS.has(path.posix.extname(resolved.resolvedRel).toLowerCase())) {
          const targetExports = getExportsRecursive(resolved.resolvedRel);
          if (
            imp.defaultBinding &&
            (imp.syntax === 'esm_import' || (imp.syntax === 'dynamic_import' && imp.defaultBinding === 'React.lazy')) &&
            !imp.isTypeOnly
          ) {
            if (!targetExports.has('default')) {
              const issue: InventoryIssue = {
                code: 'MISSING_EXPORT',
                severity: 'critical',
                file: file.relPath,
                targetFile: resolved.resolvedRel,
                line: imp.line,
                specifier: imp.specifier,
                message: `Import por defecto "${imp.defaultBinding}" en ${file.relPath}:${imp.line} no tiene "export default" en ${resolved.resolvedRel}.`,
                recommendedFix: `Agrega "export default" en ${resolved.resolvedRel} o usa importación nombrada en ${file.relPath}.`,
                assignedRole: 'integration_specialist',
              };
              exportMismatches.push(issue);
              issues.push(issue);
            }
          }
          if (imp.namedBindings.length > 0 && !imp.isTypeOnly) {
            for (const sym of imp.namedBindings) {
              if (!sym || sym === 'default') continue;
              if (!targetExports.has(sym) && !targetExports.has('*')) {
                const issue: InventoryIssue = {
                  code: 'MISSING_EXPORT',
                  severity: 'critical',
                  file: file.relPath,
                  targetFile: resolved.resolvedRel,
                  line: imp.line,
                  specifier: `${imp.specifier} -> ${sym}`,
                  message: `El símbolo "${sym}" importado en ${file.relPath}:${imp.line} no es exportado por ${resolved.resolvedRel}.`,
                  recommendedFix: `Exporta "${sym}" desde ${resolved.resolvedRel} o corrige el import en ${file.relPath}.`,
                  assignedRole: 'integration_specialist',
                };
                exportMismatches.push(issue);
                issues.push(issue);
              }
            }
          }
        }
        continue;
      }

      if (imp.kind === 'external' && !imp.isTypeOnly) {
        const pkgName = extractNpmPackageName(imp.specifier);
        if (!pkgName || isNodeBuiltinModule(pkgName)) continue;
        const ownerPkg = file.nearestPackageJson || 'package.json';
        const usageKey = `${ownerPkg}::${pkgName}`;
        let rec = pkgUsage.get(usageKey);
        if (!rec) {
          rec = {
            packageName: pkgName,
            usedInFiles: new Set(),
            usedInRuntimeFiles: new Set(),
            usedInTestOrBuildFiles: new Set(),
            nearestPkgRel: file.nearestPackageJson,
          };
          pkgUsage.set(usageKey, rec);
        }
        rec.usedInFiles.add(file.relPath);
        if (file.role === 'test' || file.role === 'config' || file.role === 'script') {
          rec.usedInTestOrBuildFiles.add(file.relPath);
        } else {
          rec.usedInRuntimeFiles.add(file.relPath);
        }
      }
    }
  }

  // Flag bogus JS-identifier filenames accidentally written at root (e.g. "React.lazy")
  for (const relDisk of allDiskFiles) {
    if (isBogusIdentifierFilename(relDisk)) {
      issues.push({
        code: 'DUPLICATE_FILE_CONFLICT',
        severity: 'critical',
        file: relDisk,
        message: `Archivo inválido con nombre de identificador JS/React detectado en raíz: "${relDisk}".`,
        recommendedFix: `Elimina "${relDisk}" y asegúrate de que su contenido pertenezca a archivos reales del proyecto.`,
        assignedRole: 'build_fixer',
      });
    }
  }

  // Verify imported object/namespace member accesses (e.g. storageService.getTasks() when storageService only exports { get, set, remove })
  const closedMemberCache = new Map<string, ExportedMemberDescriptor>();
  const getClosedDescriptor = (relTarget: string) => {
    let cached = closedMemberCache.get(relTarget);
    if (!cached) {
      try {
        const targetText = fs.readFileSync(path.join(root, relTarget), 'utf-8');
        cached = extractClosedExportedMembers(relTarget, targetText);
      } catch {
        cached = { namedMembers: new Map(), defaultMembers: null };
      }
      closedMemberCache.set(relTarget, cached);
    }
    const exports = getExportsRecursive(relTarget);
    const hasStarReexport = exports.has('*');
    return {
      exports,
      namedMembers: cached.namedMembers,
      defaultMembers: cached.defaultMembers,
      hasStarReexport,
    };
  };

  for (const file of files) {
    if (scopeSet && !scopeSet.has(file.relPath)) continue;
    let fileText = '';
    try {
      fileText = fs.readFileSync(path.join(root, file.relPath), 'utf-8');
    } catch {
      continue;
    }
    const bindings: ImportedBindingBindingRef[] = [];
    const ext = path.extname(file.relPath).toLowerCase();
    const sk =
      ext === '.tsx'
        ? ts.ScriptKind.TSX
        : ext === '.jsx'
          ? ts.ScriptKind.JSX
          : ext === '.js' || ext === '.mjs' || ext === '.cjs'
            ? ts.ScriptKind.JS
            : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file.relPath, fileText, ts.ScriptTarget.ES2022, true, sk);
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const spec = st.moduleSpecifier.text;
      const kind = classifySpecifier(spec, aliases);
      if (kind !== 'relative' && kind !== 'alias' && kind !== 'subpath_import') continue;
      const clause = st.importClause;
      if (!clause || clause.isTypeOnly) continue;
      const target = resolveImportTarget(file.relPath, {
        specifier: spec,
        line: 1,
        kind,
        syntax: 'esm_import',
        isTypeOnly: false,
        namedBindings: [],
      });
      if (!target.resolvedRel || !CODE_EXTS.has(path.posix.extname(target.resolvedRel).toLowerCase())) {
        continue;
      }
      if (clause.name) {
        bindings.push({
          localName: clause.name.text,
          specifier: spec,
          resolvedTarget: target.resolvedRel,
          importedName: 'default',
        });
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          bindings.push({
            localName: clause.namedBindings.name.text,
            specifier: spec,
            resolvedTarget: target.resolvedRel,
            importedName: '*',
          });
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            bindings.push({
              localName: el.name.text,
              specifier: spec,
              resolvedTarget: target.resolvedRel,
              importedName: (el.propertyName || el.name).text,
            });
          }
        }
      }
    }
    if (bindings.length > 0) {
      const mismatches = findImportedMemberAccessMismatches({
        fileRel: file.relPath,
        content: fileText,
        bindings,
        getTargetDescriptor: getClosedDescriptor,
      });
      for (const mm of mismatches) {
        const availableStr =
          mm.availableMembers.length > 0 ? mm.availableMembers.join(', ') : '(ninguno)';
        const issue: InventoryIssue = {
          code: 'MISSING_EXPORT',
          severity: 'critical',
          file: mm.file,
          targetFile: mm.targetFile,
          line: mm.line,
          specifier: `${mm.specifier} -> ${mm.localName}.${mm.propertyName}`,
          message: `La propiedad/método ".${mm.propertyName}" usada en "${mm.localName}" (${mm.file}:${mm.line}) no existe en ${mm.targetFile} (miembros exportados: ${availableStr}).`,
          recommendedFix: `Implementa y exporta "${mm.propertyName}" en ${mm.targetFile} o actualiza ${mm.file}:${mm.line} para usar los miembros reales (${availableStr}).`,
          assignedRole: 'integration_specialist',
        };
        exportMismatches.push(issue);
        issues.push(issue);
      }
    }
  }

  // Scan HTML files for missing local <script src="..."> and <link rel="stylesheet" href="...">
  const allFilesSet = new Set(allDiskFiles);
  const resolveHtmlLocalAsset = (htmlRelPath: string, rawRef: string): string | null => {
    const cleaned = rawRef.trim().split(/[?#]/)[0].trim();
    if (!cleaned) return null;
    if (/^(?:https?:|\/\/|data:|blob:|mailto:|tel:|#|javascript:)/i.test(cleaned)) return '__external__';
    if (/^\/(?:@vite|@fs|@id|__vite)/i.test(cleaned)) return '__external__';

    const htmlDir = path.posix.dirname(htmlRelPath);
    const nearestDir = (() => {
      const idx = htmlRelPath.lastIndexOf('/');
      if (idx <= 0) return '';
      let cur = htmlRelPath.slice(0, idx);
      while (cur) {
        if (allFilesSet.has(`${cur}/package.json`)) return cur;
        const slash = cur.lastIndexOf('/');
        cur = slash > 0 ? cur.slice(0, slash) : '';
      }
      return '';
    })();

    const candidates: string[] = [];
    if (cleaned.startsWith('/')) {
      const stripped = cleaned.replace(/^\/+/, '');
      if (nearestDir) {
        candidates.push(`${nearestDir}/${stripped}`);
        candidates.push(`${nearestDir}/public/${stripped}`);
      }
      candidates.push(stripped);
      candidates.push(`public/${stripped}`);
    } else {
      const relResolved = path.posix.normalize(
        htmlDir && htmlDir !== '.' ? `${htmlDir}/${cleaned}` : cleaned
      );
      candidates.push(relResolved);
      if (nearestDir) {
        candidates.push(path.posix.normalize(`${nearestDir}/${cleaned}`));
        candidates.push(path.posix.normalize(`${nearestDir}/public/${cleaned}`));
      }
      if (!relResolved.startsWith('public/')) {
        candidates.push(path.posix.normalize(`public/${cleaned}`));
      }
    }

    for (const c of candidates) {
      if (!c || c.startsWith('..')) continue;
      if (allFilesSet.has(c)) return c;
    }
    return null;
  };

  const hasRootIndexHtml = allFilesSet.has('index.html');
  const htmlFilesToAudit = allDiskFiles.filter((relPath) => {
    if (!/\.html?$/i.test(relPath)) return false;
    if (/^(?:dist|build|node_modules|\.git)\//i.test(relPath)) return false;
    return true;
  });

  for (const htmlRelPath of htmlFilesToAudit) {
    let htmlContent = '';
    try {
      htmlContent = fs.readFileSync(path.join(root, htmlRelPath), 'utf-8');
    } catch {
      continue;
    }
    if (!htmlContent) continue;

    // Detect duplicate nested HTML project roots when root index.html already exists
    if (
      hasRootIndexHtml &&
      htmlRelPath !== 'index.html' &&
      htmlRelPath !== 'public/index.html' &&
      /(?:^|\/)index\.html?$/i.test(htmlRelPath)
    ) {
      const topFolder = htmlRelPath.split('/')[0] || '';
      const isInternalSingleSpaConflict = /^(?:src|app|pages)\/index\.html?$/i.test(htmlRelPath);
      if (
        isInternalSingleSpaConflict ||
        (topFolder &&
          !/^(?:dist|build|public|docs|examples|templates|test|tests|e2e|apps|packages|client|frontend|web)$/i.test(
            topFolder
          ))
      ) {
        issues.push({
          code: 'ARCHITECTURE_CONFLICT',
          severity: isInternalSingleSpaConflict ? 'critical' : 'warning',
          file: htmlRelPath,
          message: `Entrada HTML anidada duplicada "${htmlRelPath}" mientras ya existe "index.html" en la raíz.`,
          recommendedFix: `Mantén una sola raíz de proyecto en "index.html" y elimina "${htmlRelPath}" si no es un subproyecto intencional.`,
          assignedRole: 'software_architect',
        });
      }
    }

    const scriptMatches = Array.from(
      htmlContent.matchAll(/<script\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>/gi)
    );
    for (const sm of scriptMatches) {
      const scriptAttrs = `${sm[1] || ''} ${sm[3] || ''}`;
      const rawSrc = sm[2] || '';
      const resolved = resolveHtmlLocalAsset(htmlRelPath, rawSrc);
      const line = htmlContent.slice(0, sm.index ?? 0).split('\n').length;
      if (resolved === null) {
        const issue: InventoryIssue = {
          code: 'MISSING_INTERNAL_MODULE',
          severity: 'critical',
          file: htmlRelPath,
          line,
          specifier: rawSrc,
          message: `Script local "${rawSrc}" referenciado en ${htmlRelPath}:${line} no existe en el proyecto.`,
          recommendedFix: `Crea el archivo "${rawSrc}" en la ruta exacta relativa a ${htmlRelPath} o corrige el atributo src.`,
          assignedRole: 'frontend_developer',
        };
        brokenInternalImports.push(issue);
        issues.push(issue);
      } else if (resolved !== '__external__') {
        const hasTypeModule = /\btype\s*=\s*["']module["']/i.test(scriptAttrs);
        const needsModuleAttr = /\.(?:tsx?|jsx|mts|mjs)$/i.test(resolved) || (() => {
          if (!/\.js$/i.test(resolved)) return false;
          try {
            const sText = fs.readFileSync(path.join(root, resolved), 'utf-8');
            return /^\s*(?:import|export)\s/m.test(sText);
          } catch {
            return false;
          }
        })();
        if (needsModuleAttr && !hasTypeModule) {
          issues.push({
            code: 'MODULE_SYSTEM_MISMATCH',
            severity: 'critical',
            file: htmlRelPath,
            targetFile: resolved,
            line,
            specifier: rawSrc,
            message: `La etiqueta <script src="${rawSrc}"> en ${htmlRelPath}:${line} carga un módulo ESM/TypeScript/JSX (${resolved}) sin type="module".`,
            recommendedFix: `Agrega type="module" a <script type="module" src="${rawSrc}"> en ${htmlRelPath}.`,
            assignedRole: 'frontend_developer',
          });
        }
      }
    }

    const linkMatches = Array.from(
      htmlContent.matchAll(/<link\b[^>]*\brel\s*=\s*["'][^"']*\bstylesheet\b[^"']*["'][^>]*>/gi)
    );
    for (const lm of linkMatches) {
      const hrefMatch = lm[0].match(/\bhref\s*=\s*["']([^"']+)["']/i);
      const rawHref = hrefMatch?.[1] || '';
      const resolved = resolveHtmlLocalAsset(htmlRelPath, rawHref);
      if (resolved === null) {
        const line = htmlContent.slice(0, lm.index ?? 0).split('\n').length;
        issues.push({
          code: 'MISSING_INTERNAL_MODULE',
          severity: 'warning',
          file: htmlRelPath,
          line,
          specifier: rawHref,
          message: `Hoja de estilos local "${rawHref}" referenciada en ${htmlRelPath}:${line} no existe en el proyecto.`,
          recommendedFix: `Crea el archivo "${rawHref}" en la ruta exacta relativa a ${htmlRelPath} o corrige el atributo href.`,
          assignedRole: 'frontend_developer',
        });
      }
    }
  }

  // Strict owning-project dependency lookup: never leak declarations from sibling subprojects.
  // Subprojects only inherit root package.json when root explicitly declares workspaces.
  const lookupDeclared = (pkgName: string, nearestPkgRel: string | null): { section: DependencySection | null; version?: string; pkgRel: string | null } => {
    const order: string[] = [];
    if (nearestPkgRel && pkgMaps.has(nearestPkgRel)) {
      order.push(nearestPkgRel);
      if (nearestPkgRel !== 'package.json' && rootIsWorkspaceHost && pkgMaps.has('package.json')) {
        order.push('package.json');
      }
    } else if (pkgMaps.has('package.json')) {
      order.push('package.json');
    }
    const sections: DependencySection[] = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
    for (const relPkg of order) {
      const m = pkgMaps.get(relPkg)!;
      for (const sec of sections) {
        if (Object.prototype.hasOwnProperty.call(m[sec], pkgName)) {
          return { section: sec, version: m[sec][pkgName], pkgRel: relPkg };
        }
      }
    }
    return { section: null, pkgRel: order[0] || nearestPkgRel || 'package.json' };
  };

  // Also include packages referenced inside package.json scripts (e.g. "test": "jest", "build": "vite build")
  const scriptBinMap: Array<{ rx: RegExp; pkg: string; isTest?: boolean }> = [
    { rx: /(?:^|[;&|]\s*|\bnpx\s+)jest(?:\s|$)/, pkg: 'jest', isTest: true },
    { rx: /(?:^|[;&|]\s*|\bnpx\s+)vitest(?:\s|$)/, pkg: 'vitest', isTest: true },
    { rx: /(?:^|[;&|]\s*|\bnpx\s+)vite(?:\s|$)/, pkg: 'vite' },
    { rx: /(?:^|[;&|]\s*|\bnpx\s+)tsc(?:\s|$)/, pkg: 'typescript' },
    { rx: /(?:^|[;&|]\s*|\bnpx\s+)tsx(?:\s|$)/, pkg: 'tsx' },
  ];
  for (const [relPkg, m] of pkgMaps.entries()) {
    for (const [scriptName, cmd] of Object.entries(m.scripts)) {
      if (typeof cmd !== 'string') continue;
      for (const rule of scriptBinMap) {
        if (rule.rx.test(cmd)) {
          const usageKey = `${relPkg}::${rule.pkg}`;
          let rec = pkgUsage.get(usageKey);
          if (!rec) {
            rec = {
              packageName: rule.pkg,
              usedInFiles: new Set(),
              usedInRuntimeFiles: new Set(),
              usedInTestOrBuildFiles: new Set(),
              nearestPkgRel: relPkg,
            };
            pkgUsage.set(usageKey, rec);
          }
          rec.usedInFiles.add(`${relPkg}#scripts.${scriptName}`);
          rec.usedInTestOrBuildFiles.add(`${relPkg}#scripts.${scriptName}`);
        }
      }
    }
  }

  const rootNodeModulesDir = path.join(root, 'node_modules');
  const rootHasNodeModules = fs.existsSync(rootNodeModulesDir);

  const dependencies: DependencyInventoryEntry[] = [];
  const undeclaredDependencies: string[] = [];
  const wrongSectionDependencies: string[] = [];
  const missingInstalledDependencies: string[] = [];

  for (const [, usage] of Array.from(pkgUsage.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    const pkgName = usage.packageName;
    const isRuntime = usage.usedInRuntimeFiles.size > 0;
    const isTestOrBuildPkg = KNOWN_TEST_PKGS.has(pkgName) || KNOWN_BUILD_PKGS.has(pkgName);
    const expectedSection: DependencySection =
      isRuntime && !isTestOrBuildPkg ? 'dependencies' : 'devDependencies';
    const declared = lookupDeclared(pkgName, usage.nearestPkgRel);
    const pkgDir = declared.pkgRel ? path.dirname(path.join(root, declared.pkgRel)) : root;
    const localNm = path.join(pkgDir, 'node_modules');
    const canCheckRootNm =
      !usage.nearestPkgRel || usage.nearestPkgRel === 'package.json' || rootIsWorkspaceHost;
    const nmExists = fs.existsSync(localNm) || (canCheckRootNm && rootHasNodeModules);
    const installedInNodeModules =
      (fs.existsSync(localNm) && fs.existsSync(path.join(localNm, ...pkgName.split('/')))) ||
      (canCheckRootNm && rootHasNodeModules && fs.existsSync(path.join(rootNodeModulesDir, ...pkgName.split('/'))));

    const firstFile = Array.from(usage.usedInFiles)[0] || 'package.json';
    let status: DependencyInventoryEntry['status'] = 'ok';

    if (!declared.section) {
      status = 'undeclared';
      undeclaredDependencies.push(pkgName);
      issues.push({
        code: 'UNDECLARED_DEPENDENCY',
        severity: isRuntime ? 'critical' : 'warning',
        file: firstFile,
        packageName: pkgName,
        specifier: pkgName,
        message: `Dependencia externa "${pkgName}" utilizada en ${firstFile} no está declarada en package.json (sección esperada: ${expectedSection}).`,
        recommendedFix: `Declara "${pkgName}" en "${expectedSection}" de ${declared.pkgRel || 'package.json'} o sustitúyela por una API nativa.`,
        assignedRole: 'dependency_auditor',
      });
    } else if (isRuntime && declared.section === 'devDependencies' && !isTestOrBuildPkg) {
      status = 'wrong_section';
      wrongSectionDependencies.push(pkgName);
      issues.push({
        code: 'WRONG_DEPENDENCY_SECTION',
        severity: 'warning',
        file: firstFile,
        packageName: pkgName,
        specifier: pkgName,
        message: `La dependencia de producción "${pkgName}" (usada en ${Array.from(usage.usedInRuntimeFiles)[0]}) está declarada en "devDependencies" en vez de "dependencies".`,
        recommendedFix: `Mueve "${pkgName}" de "devDependencies" a "dependencies" en ${declared.pkgRel || 'package.json'}.`,
        assignedRole: 'dependency_auditor',
      });
    } else if (nmExists && !installedInNodeModules) {
      status = 'not_installed';
      missingInstalledDependencies.push(pkgName);
      issues.push({
        code: 'MISSING_IN_NODE_MODULES',
        severity: isRuntime ? 'critical' : 'warning',
        file: declared.pkgRel || 'package.json',
        packageName: pkgName,
        specifier: pkgName,
        message: `La dependencia "${pkgName}" está declarada en ${declared.pkgRel || 'package.json'} pero no está instalada en node_modules.`,
        recommendedFix: `Ejecuta la instalación de dependencias (con aprobación) para instalar "${pkgName}".`,
        assignedRole: 'dependency_auditor',
      });
    }

    dependencies.push({
      packageName: pkgName,
      classification: declared.section
        ? (declared.section === 'dependencies'
            ? 'dependency'
            : declared.section === 'devDependencies'
              ? 'devDependency'
              : declared.section === 'peerDependencies'
                ? 'peerDependency'
                : 'optionalDependency')
        : 'undeclared',
      expectedSection,
      declaredSection: declared.section,
      declaredVersion: declared.version,
      installedInNodeModules,
      usedInFiles: Array.from(usage.usedInFiles).sort(),
      usedInRuntimeFiles: Array.from(usage.usedInRuntimeFiles).sort(),
      usedInTestOrBuildFiles: Array.from(usage.usedInTestOrBuildFiles).sort(),
      status,
    });
  }

  // Record built-ins and internal aliases explicitly as non-npm items
  for (const b of Array.from(builtinModulesUsed).sort()) {
    dependencies.push({
      packageName: b,
      classification: 'builtin',
      expectedSection: 'builtin',
      declaredSection: null,
      installedInNodeModules: true,
      usedInFiles: files.filter((f) => f.imports.some((i) => i.specifier === b)).map((f) => f.relPath),
      usedInRuntimeFiles: [],
      usedInTestOrBuildFiles: [],
      status: 'builtin',
    });
  }

  // Check basic version compatibility conflicts (e.g. invalid version strings)
  for (const [relPkg, m] of pkgMaps.entries()) {
    for (const [pkgName, ver] of Object.entries({ ...m.dependencies, ...m.devDependencies })) {
      if (typeof ver !== 'string' || !ver.trim()) {
        issues.push({
          code: 'DEPENDENCY_INCOMPATIBILITY',
          severity: 'warning',
          file: relPkg,
          packageName: pkgName,
          message: `La dependencia "${pkgName}" en ${relPkg} tiene una versión vacía o inválida.`,
          recommendedFix: `Asigna un rango semver válido para "${pkgName}".`,
          assignedRole: 'dependency_auditor',
        });
      }
    }
    // Flag React 19 + @react-three/fiber v8 incompatibility
    const reactVer = m.dependencies.react || m.peerDependencies.react || '';
    const r3fVer = m.dependencies['@react-three/fiber'] || '';
    if (/^[\^~]?19\b/.test(reactVer) && /^[\^~]?8\b/.test(r3fVer)) {
      issues.push({
        code: 'DEPENDENCY_INCOMPATIBILITY',
        severity: 'critical',
        file: relPkg,
        packageName: '@react-three/fiber',
        message: `Incompatibilidad conocida: React ${reactVer} con @react-three/fiber ${r3fVer} provoca conflictos de peerDependencies.`,
        recommendedFix: `Usa Three.js imperativo o actualiza @react-three/fiber a v9 compatible con React 19.`,
        assignedRole: 'dependency_auditor',
      });
    }
  }

  // Single-architecture audit
  const architecture = auditSingleArchitecture(root, files, pkgMaps);
  issues.push(...architecture.conflicts);

  const criticalCount = issues.filter((i) => i.severity === 'critical').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const ok = criticalCount === 0;

  const summary = ok
    ? `Inventario íntegro: ${files.length} archivo(s), ${checkedInternalLinks} enlace(s) interno(s), ${builtinModulesUsed.size} módulo(s) nativo(s), 0 errores críticos${warningCount > 0 ? ` (${warningCount} advertencia(s))` : ''}.`
    : `Inventario con ${criticalCount} error(es) crítico(s) y ${warningCount} advertencia(s): ${brokenInternalImports.length} import(s) roto(s), ${undeclaredDependencies.length} dep(s) no declarada(s), ${exportMismatches.length} export(s) incompatible(s), ${architecture.conflicts.filter((c) => c.severity === 'critical').length} conflicto(s) de arquitectura.`;

  return {
    projectPath: root,
    checkedAt: new Date().toISOString(),
    ok,
    filesScanned: files.length,
    checkedInternalLinks,
    aliases,
    files,
    dependencies,
    undeclaredDependencies,
    wrongSectionDependencies,
    missingInstalledDependencies,
    builtinModulesUsed: Array.from(builtinModulesUsed).sort(),
    internalAliasesUsed: Array.from(internalAliasesUsed).sort(),
    brokenInternalImports,
    exportMismatches,
    architecture,
    issues,
    criticalCount,
    warningCount,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Repair Assignment Plan (DETECTAR → DIAGNOSTICAR → ASIGNAR → ...)
// ---------------------------------------------------------------------------
export function buildRepairPlanFromInventory(inventory: ProjectIntegrityInventory): RepairAssignmentItem[] {
  return inventory.issues
    .filter((i) => i.severity === 'critical' || i.severity === 'warning')
    .slice(0, 40)
    .map((issue) => ({
      phase: 'ASIGNAR',
      assignedRole: issue.assignedRole,
      issueCode: issue.code,
      file: issue.file,
      severity: issue.severity,
      diagnosis: issue.message,
      recommendedFix: issue.recommendedFix,
    }));
}

// ---------------------------------------------------------------------------
// 11-Layer Validation Engine (A..K) with explicit NOT_RUN tracking
// ---------------------------------------------------------------------------
export interface StageProbeOutcome {
  executed: boolean;
  ok?: boolean | null;
  warning?: boolean;
  notApplicable?: boolean;
  summary: string;
  issues?: string[];
  durationMs?: number;
}

export interface LayeredValidationInputs {
  projectPath: string;
  inventory?: ProjectIntegrityInventory;
  typecheck?: StageProbeOutcome;
  build?: StageProbeOutcome;
  unitTests?: StageProbeOutcome;
  integrationTests?: StageProbeOutcome;
  httpTests?: StageProbeOutcome;
  livePreview?: StageProbeOutcome;
  functionalModules?: StageProbeOutcome;
  requireTypecheckWhenApplicable?: boolean;
  requireBuildWhenApplicable?: boolean;
  requireTestsWhenApplicable?: boolean;
  requireIntegrationWhenApplicable?: boolean;
  requireHttpTestsWhenApplicable?: boolean;
  requireLivePreviewWhenApplicable?: boolean;
  requireFunctionalModulesWhenApplicable?: boolean;
}

export function runLayeredValidation(inputs: LayeredValidationInputs): LayeredValidationReport {
  const inventory = inputs.inventory || runProjectIntegrityInventory(inputs.projectPath);
  const stages: LayeredStageResult[] = [];

  // A. Validación estructural
  const structuralIssues = inventory.issues.filter((i) =>
    ['INVALID_PACKAGE_JSON', 'DUPLICATE_FILE_CONFLICT', 'ARCHITECTURE_CONFLICT', 'MODULE_SYSTEM_MISMATCH'].includes(i.code)
  );
  stages.push({
    id: 'A_STRUCTURAL',
    label: 'A. Validación estructural y arquitectura única',
    critical: true,
    executed: true,
    status: structuralIssues.some((i) => i.severity === 'critical')
      ? 'FAIL'
      : structuralIssues.length > 0
        ? 'WARNING'
        : 'PASS',
    summary:
      structuralIssues.length === 0
        ? `Estructura coherente (${inventory.architecture.architectureType}, ${inventory.filesScanned} archivo(s)).`
        : `${structuralIssues.length} problema(s) estructural(es) o de arquitectura.`,
    issues: structuralIssues.map((i) => `[${i.code}] ${i.file}: ${i.message}`),
    durationMs: 0,
  });

  // B. Validación de imports, exports y aliases
  const importIssues = inventory.issues.filter((i) =>
    ['MISSING_INTERNAL_MODULE', 'MISSING_EXPORT', 'CASING_MISMATCH', 'ALIAS_UNCONFIGURED'].includes(i.code)
  );
  stages.push({
    id: 'B_IMPORTS',
    label: 'B. Validación de imports, exports y aliases',
    critical: true,
    executed: true,
    status: importIssues.some((i) => i.severity === 'critical')
      ? 'FAIL'
      : importIssues.length > 0
        ? 'WARNING'
        : 'PASS',
    summary:
      importIssues.length === 0
        ? `${inventory.checkedInternalLinks} enlace(s) interno(s) y ${inventory.internalAliasesUsed.length} alias(es) verificados.`
        : `${importIssues.length} problema(s) de imports/exports/aliases.`,
    issues: importIssues.map((i) => `[${i.code}] ${i.file}:${i.line || 0}: ${i.message}`),
    durationMs: 0,
  });

  // C. Validación de dependencias
  const depIssues = inventory.issues.filter((i) =>
    ['UNDECLARED_DEPENDENCY', 'WRONG_DEPENDENCY_SECTION', 'MISSING_IN_NODE_MODULES', 'DEPENDENCY_INCOMPATIBILITY'].includes(i.code)
  );
  stages.push({
    id: 'C_DEPENDENCIES',
    label: 'C. Validación de dependencias (prod/dev/peer/built-ins)',
    critical: true,
    executed: true,
    status: depIssues.some((i) => i.severity === 'critical')
      ? 'FAIL'
      : depIssues.length > 0
        ? 'WARNING'
        : 'PASS',
    summary:
      depIssues.length === 0
        ? `${inventory.dependencies.filter((d) => d.classification !== 'builtin').length} paquete(s) y ${inventory.builtinModulesUsed.length} nativo(s) verificados.`
        : `${inventory.undeclaredDependencies.length} no declarada(s), ${inventory.wrongSectionDependencies.length} en sección incorrecta, ${inventory.missingInstalledDependencies.length} no instalada(s).`,
    issues: depIssues.map((i) => `[${i.code}] ${i.file}: ${i.message}`),
    durationMs: 0,
  });

  // D. Validación de sintaxis
  const syntaxIssues = inventory.issues.filter((i) => i.code === 'SYNTAX_ERROR' || i.code === 'INCOMPLETE_FILE');
  stages.push({
    id: 'D_SYNTAX',
    label: 'D. Validación de sintaxis',
    critical: true,
    executed: true,
    status: syntaxIssues.length > 0 ? 'FAIL' : 'PASS',
    summary:
      syntaxIssues.length === 0
        ? `Sintaxis válida en ${inventory.filesScanned} archivo(s).`
        : `${syntaxIssues.length} error(es) de sintaxis detectado(s).`,
    issues: syntaxIssues.map((i) => `${i.file}:${i.line || 0}: ${i.message}`),
    durationMs: 0,
  });

  // Determine mandatory applicable stages per project type (do NOT force every stage indiscriminately)
  const rootAbs = path.resolve(inputs.projectPath);
  const archType = inventory.architecture.architectureType;
  const rootPkgParsed = safeReadJson<Record<string, unknown>>(path.join(rootAbs, 'package.json'));
  const rootScripts =
    rootPkgParsed.ok && rootPkgParsed.data.scripts && typeof rootPkgParsed.data.scripts === 'object'
      ? (rootPkgParsed.data.scripts as Record<string, unknown>)
      : {};
  const hasScript = (name: string) => typeof rootScripts[name] === 'string' && String(rootScripts[name]).trim().length > 0;

  const hasTypeScript =
    inventory.files.some((f) => /\.(?:ts|tsx|mts|cts)$/i.test(f.relPath)) ||
    fs.existsSync(path.join(rootAbs, 'tsconfig.json'));
  const hasBuildScript = hasScript('build');
  const hasTestSuite =
    hasScript('test') ||
    inventory.files.some((f) => f.role === 'test') ||
    fs.existsSync(path.join(rootAbs, 'tests')) ||
    fs.existsSync(path.join(rootAbs, '__tests__'));
  const hasIntegrationRequirement =
    archType === 'fullstack_single' ||
    archType === 'fullstack_monorepo' ||
    (inventory.architecture.apiRoutesDefined.length > 0 && inventory.architecture.apiEndpointsCalled.length > 0) ||
    inventory.files.some((f) => /(?:^|\/)integration\b|\.(?:int|integration)\.(?:test|spec)\./i.test(f.relPath));
  const hasHttpRequirement =
    archType === 'backend' ||
    archType === 'fullstack_single' ||
    archType === 'fullstack_monorepo' ||
    inventory.architecture.apiRoutesDefined.length > 0;
  const hasLivePreviewRequirement =
    archType === 'frontend' ||
    archType === 'static' ||
    archType === 'fullstack_single' ||
    archType === 'fullstack_monorepo' ||
    fs.existsSync(path.join(rootAbs, 'index.html')) ||
    inventory.files.some((f) => /\.(?:tsx|jsx|html?)$/i.test(f.relPath)) ||
    inventory.dependencies.some((d) =>
      /^(?:react|react-dom|vue|svelte|@angular\/core|vite|next|three|pixi\.js|phaser|solid-js|preact|astro)$/.test(
        d.packageName
      )
    );
  const hasFunctionalModulesRequirement = inventory.files.some(
    (f) => f.role === 'runtime_backend' || f.role === 'runtime_frontend' || f.role === 'runtime_shared'
  );

  const requireTypecheck = inputs.requireTypecheckWhenApplicable ?? hasTypeScript;
  const requireBuild = inputs.requireBuildWhenApplicable ?? hasBuildScript;
  const requireTests = inputs.requireTestsWhenApplicable ?? hasTestSuite;
  const requireIntegration = inputs.requireIntegrationWhenApplicable ?? hasIntegrationRequirement;
  const requireHttp = inputs.requireHttpTestsWhenApplicable ?? hasHttpRequirement;
  const requireLivePreview = inputs.requireLivePreviewWhenApplicable ?? hasLivePreviewRequirement;
  const requireFunctionalModules = inputs.requireFunctionalModulesWhenApplicable ?? hasFunctionalModulesRequirement;

  const toStage = (
    id: LayeredStageId,
    label: string,
    critical: boolean,
    probe: StageProbeOutcome | undefined,
    defaultNotRunMsg: string,
    explicitRequirementOverride?: boolean
  ): LayeredStageResult => {
    if (probe?.notApplicable) {
      return {
        id,
        label,
        critical: false,
        executed: false,
        status: 'NOT_APPLICABLE',
        summary: probe.summary || 'No aplicable para este tipo de proyecto.',
        issues: [],
        durationMs: probe.durationMs ?? 0,
      };
    }
    if (!probe || !probe.executed) {
      // Auto-detected inapplicable stages (no explicit override forcing NOT_RUN) become NOT_APPLICABLE
      if (!critical && explicitRequirementOverride === undefined) {
        return {
          id,
          label,
          critical: false,
          executed: false,
          status: 'NOT_APPLICABLE',
          summary: probe?.summary || 'No aplicable para este tipo de proyecto.',
          issues: [],
          durationMs: probe?.durationMs ?? 0,
        };
      }
      return {
        id,
        label,
        critical,
        executed: false,
        status: 'NOT_RUN',
        summary: probe?.summary || defaultNotRunMsg,
        issues: [],
        durationMs: probe?.durationMs ?? 0,
      };
    }
    const status: LayeredStageStatus =
      probe.ok === false
        ? 'FAIL'
        : probe.warning
          ? 'WARNING'
          : probe.ok === true
            ? 'PASS'
            : 'NOT_RUN';
    return {
      id,
      label,
      critical,
      executed: status !== 'NOT_RUN',
      status,
      summary: probe.summary,
      issues: probe.issues || [],
      durationMs: probe.durationMs ?? 0,
    };
  };

  // E..K
  stages.push(
    toStage(
      'E_TYPESCRIPT',
      'E. TypeScript (tsc --noEmit)',
      requireTypecheck,
      inputs.typecheck,
      'TypeScript no ejecutado.',
      inputs.requireTypecheckWhenApplicable
    )
  );
  stages.push(
    toStage(
      'F_BUILD',
      'F. Build de producción',
      requireBuild,
      inputs.build,
      'Build no ejecutado.',
      inputs.requireBuildWhenApplicable
    )
  );
  stages.push(
    toStage(
      'G_UNIT_TESTS',
      'G. Pruebas unitarias',
      requireTests,
      inputs.unitTests,
      'Pruebas unitarias no ejecutadas.',
      inputs.requireTestsWhenApplicable
    )
  );
  stages.push(
    toStage(
      'H_INTEGRATION_TESTS',
      'H. Pruebas de integración',
      requireIntegration,
      inputs.integrationTests,
      'Pruebas de integración no ejecutadas.',
      inputs.requireIntegrationWhenApplicable
    )
  );
  stages.push(
    toStage(
      'I_HTTP_TESTS',
      'I. Pruebas HTTP de endpoints',
      requireHttp,
      inputs.httpTests,
      'Pruebas HTTP no ejecutadas.',
      inputs.requireHttpTestsWhenApplicable
    )
  );
  stages.push(
    toStage(
      'J_LIVE_PREVIEW',
      'J. Live Preview',
      requireLivePreview,
      inputs.livePreview,
      'Live Preview no ejecutado.',
      inputs.requireLivePreviewWhenApplicable
    )
  );
  stages.push(
    toStage(
      'K_FUNCTIONAL_MODULES',
      'K. Validación funcional de módulos principales',
      requireFunctionalModules,
      inputs.functionalModules,
      'Validación funcional de módulos no ejecutada.',
      inputs.requireFunctionalModulesWhenApplicable
    )
  );

  // Also reflect API contract mismatches in H_INTEGRATION_TESTS when H wasn't executed
  const apiIssues = inventory.issues.filter((i) => i.code === 'API_CONTRACT_MISMATCH');
  const hStage = stages.find((s) => s.id === 'H_INTEGRATION_TESTS');
  if (hStage && (hStage.status === 'NOT_RUN' || hStage.status === 'NOT_APPLICABLE') && apiIssues.length > 0) {
    hStage.issues = apiIssues.map((i) => `${i.file}: ${i.message}`);
    hStage.summary = `${apiIssues.length} posible(s) desajuste(s) de contrato API (suite de integración no ejecutada).`;
  }

  const blockingStages = stages.filter((s) => s.critical && s.status === 'FAIL').map((s) => s.id);
  const notRunStages = stages.filter((s) => s.status === 'NOT_RUN').map((s) => s.id);
  const requiredStages = stages.filter((s) => s.critical && s.status !== 'NOT_APPLICABLE').map((s) => s.id);
  const missingRequiredStages = stages
    .filter((s) => s.critical && s.status === 'NOT_RUN')
    .map((s) => s.id);
  const passedCount = stages.filter((s) => s.status === 'PASS').length;
  const failedCount = stages.filter((s) => s.status === 'FAIL').length;
  const warningCount = stages.filter((s) => s.status === 'WARNING').length;
  const notRunCount = notRunStages.length;
  const notApplicableCount = stages.filter((s) => s.status === 'NOT_APPLICABLE').length;

  const canDeclareCompleted =
    blockingStages.length === 0 &&
    missingRequiredStages.length === 0 &&
    failedCount === 0;
  const overallStatus: LayeredValidationReport['overallStatus'] =
    failedCount > 0
      ? 'FAILED'
      : missingRequiredStages.length > 0
        ? 'INCOMPLETE'
        : 'PASSED';

  const repairPlan = buildRepairPlanFromInventory(inventory);

  const summary =
    overallStatus === 'PASSED'
      ? `Validación por capas aprobada (${passedCount} PASS, ${warningCount} WARNING, ${notRunCount} NOT_RUN, ${notApplicableCount} NOT_APPLICABLE).`
      : overallStatus === 'FAILED'
        ? `Validación por capas BLOQUEADA por fallo en: ${blockingStages.length > 0 ? blockingStages.join(', ') : 'etapa no crítica'} (${failedCount} FAIL, ${notRunCount} NOT_RUN).`
        : `Validación INCOMPLETA: faltan verificaciones obligatorias (${missingRequiredStages.join(', ')}).`;

  return {
    projectPath: inventory.projectPath,
    generatedAt: new Date().toISOString(),
    stages,
    canDeclareCompleted,
    overallStatus,
    blockingStages,
    notRunStages,
    requiredStages,
    missingRequiredStages,
    passedCount,
    failedCount,
    warningCount,
    notRunCount,
    notApplicableCount,
    inventory,
    repairPlan,
    summary,
  };
}

/**
 * Checks whether a specific set of agent-claimed files actually exists on disk,
 * is syntactically valid, and has zero broken imports, missing exports, or
 * undeclared runtime dependencies.
 */
export function verifyAgentDeliveredFilesOnDisk(
  projectPath: string,
  deliveredFiles: string[]
): {
  ok: boolean;
  missingFiles: string[];
  issues: InventoryIssue[];
  inventory: ProjectIntegrityInventory | null;
} {
  const root = path.resolve(projectPath);
  const normalized = deliveredFiles
    .map((f) => String(f || '').trim().replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(Boolean);

  if (normalized.length === 0) {
    return { ok: true, missingFiles: [], issues: [], inventory: null };
  }

  const missingFiles: string[] = [];
  for (const rel of normalized) {
    const abs = path.resolve(root, rel);
    if (!isInsideRoot(abs, root) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      missingFiles.push(rel);
    }
  }

  const inv = runProjectIntegrityInventory(root, { onlyFiles: normalized });
  const criticalIssues = inv.issues.filter((i) => i.severity === 'critical');

  return {
    ok: missingFiles.length === 0 && criticalIssues.length === 0,
    missingFiles,
    issues: criticalIssues,
    inventory: inv,
  };
}
