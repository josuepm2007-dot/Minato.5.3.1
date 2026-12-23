import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { redactSecrets } from '../../cryptoVault.ts';
import { isSensitiveSecretPath } from '../../autonomous/executionPolicy.ts';
import { detectProjectArchitecture } from '../../capabilities/previewArchitectureDetector.ts';
import { resolveCompatibleModuleRoot } from '../../capabilities/livePreviewValidator.ts';
import { inspectFileCompleteness } from '../incrementalBuilder.ts';
import {
  extractNpmPackageName,
  loadAllProjectAliases,
  runProjectIntegrityInventory,
  type AliasMappingRule,
  type LayeredStageStatus,
  type ProjectIntegrityInventory,
  type StageProbeOutcome,
} from './integrityInventory.ts';

// ---------------------------------------------------------------------------
// Constants & Process Lifecycle Tracking
// ---------------------------------------------------------------------------
const RESERVED_PORTS = new Set([3000, 3001, 5173, 8080, 9229]);
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_CONCURRENT_PROBES = 3;
const DEFAULT_INTEGRATION_TIMEOUT_MS = 25_000;
const DEFAULT_HTTP_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_HTTP_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_MODULE_LOAD_TIMEOUT_MS = 8_000;

const INTEGRATION_FILE_RE =
  /(?:^|\/)(?:tests?\/integration|__tests__\/integration|integration|tests?\/e2e|e2e)\/.*\.(?:[cm]?[jt]sx?|py)$|\.(?:int|integration|e2e)\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:test_integration.*|.*_integration_test|integration_test.*)\.py$/i;

const UNIT_TEST_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  '.minato-worktrees',
  'coverage',
  '__pycache__',
]);

const UNSAFE_SCRIPT_META_RE = /[;&|`$<>\\]|(?:\brm\b|\bcurl\b|\bwget\b|\bsudo\b|\bchmod\b|\bchown\b|\bkill\b|\bpkill\b|\bdd\b|\bmkfs\b|\bsh\b|\bbash\b|\bzsh\b|\bnc\b|\bnetcat\b|\bssh\b|\bscp\b|\beval\b)/i;

const activeChildProcesses = new Set<ChildProcess>();
const activeTempDirs = new Set<string>();
const inFlightProbes = new Map<string, Promise<unknown>>();
let lifecycleHookRegistered = false;
let currentActiveProbes = 0;

function ensureProcessCleanupHooks(): void {
  if (lifecycleHookRegistered) return;
  lifecycleHookRegistered = true;
  process.once('exit', () => {
    for (const proc of activeChildProcesses) {
      try {
        if (proc.exitCode === null && !proc.killed) {
          proc.kill('SIGKILL');
        }
      } catch {
        // best effort on exit
      }
    }
    for (const dir of activeTempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort on exit
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------
export interface IntegrationTestStageResult extends StageProbeOutcome {
  projectPath: string;
  runId?: string;
  framework: string | null;
  command: string | null;
  detectedFiles: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  reason?: string;
}

export interface HttpEndpointProbeResult {
  method: 'GET';
  path: string;
  status: number | null;
  ok: boolean;
  contentType: string | null;
  jsonValid?: boolean;
  durationMs: number;
  error?: string;
}

export interface HttpTestStageResult extends StageProbeOutcome {
  projectPath: string;
  runId?: string;
  entryFile: string | null;
  runtime: 'node' | 'tsx' | null;
  port: number | null;
  serverStarted: boolean;
  serverStopped: boolean;
  endpointsTested: HttpEndpointProbeResult[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  reason?: string;
}

export type FunctionalModuleClassification =
  | 'mandatory'
  | 'shared'
  | 'optional'
  | 'not_applicable';

export type FunctionalModuleVerificationMethod =
  | 'runtime_import'
  | 'esbuild_transform'
  | 'esbuild_bundle'
  | 'static_contract'
  | 'missing'
  | 'skipped';

export interface FunctionalModuleCheckEntry {
  path: string;
  classification: FunctionalModuleClassification;
  verificationMethod: FunctionalModuleVerificationMethod;
  status: LayeredStageStatus;
  exports: string[];
  importsChecked: number;
  linkedUnitTests: string[];
  issues: string[];
  durationMs: number;
}

export interface FunctionalModulesStageResult extends StageProbeOutcome {
  projectPath: string;
  runId?: string;
  modules: FunctionalModuleCheckEntry[];
  mandatoryCount: number;
  sharedCount: number;
  optionalCount: number;
  missingMandatory: string[];
  failedModules: string[];
  durationMs: number;
  reason?: string;
}

export interface StageExecutionOptions {
  projectPath: string;
  inventory?: ProjectIntegrityInventory;
  runId?: string;
  timeoutMs?: number;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  allowHostFallbackCompiler?: boolean;
}

// ---------------------------------------------------------------------------
// Security, Sandboxing & Utility Helpers
// ---------------------------------------------------------------------------
function safeRealpath(target: string): string {
  const abs = path.resolve(target);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function isInsideWorkspaceRoot(candidatePath: string, workspaceRoot: string): boolean {
  const rootReal = safeRealpath(workspaceRoot);
  const absCandidate = path.resolve(rootReal, candidatePath);
  if (absCandidate !== rootReal && !absCandidate.startsWith(`${rootReal}${path.sep}`)) {
    return false;
  }
  if (fs.existsSync(absCandidate)) {
    try {
      const lstat = fs.lstatSync(absCandidate);
      if (lstat.isSymbolicLink()) {
        const real = fs.realpathSync(absCandidate);
        if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) {
          return false;
        }
      }
      const real = fs.realpathSync(absCandidate);
      if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function assertSafeWorkspaceRelativeFile(
  relPath: string,
  workspaceRoot: string
): { ok: true; rel: string; abs: string } | { ok: false; reason: string } {
  const raw = String(relPath || '').trim();
  if (!raw || raw.includes('\0')) {
    return { ok: false, reason: 'Ruta vacía o contiene bytes nulos.' };
  }
  if (path.isAbsolute(raw)) {
    return { ok: false, reason: `Ruta absoluta no permitida: ${raw}` };
  }
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.includes('..') || segments.includes('.git')) {
    return { ok: false, reason: `Ruta relativa peligrosa bloqueada: ${raw}` };
  }
  if (isSensitiveSecretPath(normalized)) {
    return { ok: false, reason: `Acceso a archivo sensible bloqueado: ${normalized}` };
  }
  const rootReal = safeRealpath(workspaceRoot);
  const abs = path.resolve(rootReal, normalized);
  if (abs !== rootReal && !abs.startsWith(`${rootReal}${path.sep}`)) {
    return { ok: false, reason: `La ruta escapa del workspace autorizado: ${raw}` };
  }
  if (!isInsideWorkspaceRoot(abs, rootReal)) {
    return { ok: false, reason: `Enlace simbólico o ruta real fuera del workspace: ${raw}` };
  }
  return { ok: true, rel: normalized, abs };
}

function isEngineSelfRoot(projectPath: string): boolean {
  return safeRealpath(projectPath) === safeRealpath(process.cwd());
}

function sanitizeOutput(text: string, maxChars = 4000): string {
  const redacted = redactSecrets(String(text || ''));
  return redacted.length > maxChars ? redacted.slice(0, maxChars) : redacted;
}

function buildIsolatedStageEnv(
  sandboxHome: string,
  options?: { port?: number; extraNodePath?: string }
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: process.env.LANG || 'C.UTF-8',
    LC_ALL: process.env.LC_ALL || 'C.UTF-8',
    TERM: 'dumb',
    PYTHONDONTWRITEBYTECODE: '1',
    HOME: sandboxHome,
    TMPDIR: sandboxHome,
    TEMP: sandboxHome,
    TMP: sandboxHome,
    MINATO_HOME: sandboxHome,
    MINATO_DATA_DIR: path.join(sandboxHome, 'data'),
    MINATO_PREVIEW_SANDBOX: '1',
    NODE_ENV: 'test',
  };
  if (options?.port !== undefined) {
    env.HOST = '127.0.0.1';
    env.BIND_HOST = '127.0.0.1';
    env.PORT = String(options.port);
  }
  if (options?.extraNodePath) {
    env.NODE_PATH = options.extraNodePath;
  }
  return env;
}

function createTempSandboxDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  activeTempDirs.add(dir);
  return dir;
}

function cleanupTempDir(dir: string | null): void {
  if (!dir) return;
  activeTempDirs.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}

async function stopChildProcessSafely(proc: ChildProcess | null, waitMs = 2_000): Promise<void> {
  if (!proc) return;
  activeChildProcesses.delete(proc);
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        if (proc.exitCode === null) proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      done();
    }, waitMs);
    timer.unref();
    proc.once('exit', done);
    proc.once('error', done);
    try {
      proc.kill('SIGTERM');
    } catch {
      done();
    }
  });
}

async function withDedupAndConcurrencyLimit<T>(
  key: string,
  fn: () => Promise<T>
): Promise<T> {
  const existing = inFlightProbes.get(key);
  if (existing) {
    return existing as Promise<T>;
  }
  const runPromise = (async () => {
    const deadline = Date.now() + 15_000;
    while (currentActiveProbes >= MAX_CONCURRENT_PROBES && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 80));
    }
    currentActiveProbes += 1;
    try {
      return await fn();
    } finally {
      currentActiveProbes = Math.max(0, currentActiveProbes - 1);
      inFlightProbes.delete(key);
    }
  })();
  inFlightProbes.set(key, runPromise);
  return runPromise;
}

interface SubprocessRunOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  error?: string;
}

async function runIsolatedSubprocess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  }
): Promise<SubprocessRunOutput> {
  ensureProcessCleanupHooks();
  const started = performance.now();
  return new Promise<SubprocessRunOutput>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    let proc: ChildProcess;
    try {
      proc = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
      });
    } catch (err: unknown) {
      resolve({
        exitCode: 1,
        stdout: '',
        stderr: '',
        timedOut: false,
        durationMs: Math.round(performance.now() - started),
        error: sanitizeOutput(err instanceof Error ? err.message : String(err)),
      });
      return;
    }

    activeChildProcesses.add(proc);

    const timer = setTimeout(() => {
      timedOut = true;
      void stopChildProcessSafely(proc, 1_500);
    }, options.timeoutMs);
    timer.unref();

    proc.stdout?.on('data', (buf: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += buf.toString('utf-8').slice(0, MAX_OUTPUT_BYTES - stdout.length);
      }
    });
    proc.stderr?.on('data', (buf: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += buf.toString('utf-8').slice(0, MAX_OUTPUT_BYTES - stderr.length);
      }
    });

    const finish = (exitCode: number | null, errorMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeChildProcesses.delete(proc);
      resolve({
        exitCode,
        stdout: sanitizeOutput(stdout),
        stderr: sanitizeOutput(stderr),
        timedOut,
        durationMs: Math.round(performance.now() - started),
        error: errorMsg ? sanitizeOutput(errorMsg) : undefined,
      });
    };

    proc.once('error', (err) => finish(1, err.message));
    proc.once('exit', (code) => finish(code));
  });
}

function readPackageJsonSafe(root: string): {
  ok: boolean;
  data: Record<string, unknown>;
  scripts: Record<string, string>;
} {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return { ok: false, data: {}, scripts: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as Record<string, unknown>;
    const scriptsObj: Record<string, string> = {};
    if (raw.scripts && typeof raw.scripts === 'object') {
      for (const [k, v] of Object.entries(raw.scripts as Record<string, unknown>)) {
        if (typeof v === 'string') scriptsObj[k] = v;
      }
    }
    return { ok: true, data: raw, scripts: scriptsObj };
  } catch {
    return { ok: false, data: {}, scripts: {} };
  }
}

function collectWorkspaceFilesSafe(root: string, maxFiles = 350): string[] {
  const out: string[] = [];
  if (!fs.existsSync(root)) return out;
  const rootReal = safeRealpath(root);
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
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (isInsideWorkspaceRoot(full, rootReal)) walk(full);
      } else if (entry.isFile()) {
        out.push(path.relative(rootReal, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(rootReal);
  return out.sort();
}

function splitSimpleArgs(cmd: string): string[] | null {
  if (!cmd || UNSAFE_SCRIPT_META_RE.test(cmd)) return null;
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        parts.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (quote) return null;
  if (current) parts.push(current);
  return parts.length > 0 ? parts : null;
}

function validateSafeScriptInvocation(
  scriptCmd: string,
  workspaceRoot: string
): {
  ok: true;
  framework: string;
  binary: string;
  args: string[];
  displayCommand: string;
} | { ok: false; reason: string } {
  const trimmed = String(scriptCmd || '').trim();
  if (!trimmed) return { ok: false, reason: 'Script de integración vacío.' };
  const tokens = splitSimpleArgs(trimmed);
  if (!tokens) {
    return {
      ok: false,
      reason: 'El script de integración contiene operadores o sintaxis de shell no permitida.',
    };
  }
  const head = tokens[0];
  const rest = tokens.slice(1);

  // Reject any path argument escaping workspace
  for (const tok of rest) {
    if (tok.startsWith('-')) continue;
    if (tok.includes('..') || path.isAbsolute(tok)) {
      return {
        ok: false,
        reason: `Argumento de ruta no permitido en script de integración: ${tok}`,
      };
    }
    if (tok.includes('/') || tok.includes('\\')) {
      const check = assertSafeWorkspaceRelativeFile(tok, workspaceRoot);
      if (!check.ok) return { ok: false, reason: check.reason };
    }
  }

  if (head === 'node' && rest[0] === '--test') {
    return {
      ok: true,
      framework: 'node:test',
      binary: process.execPath,
      args: rest,
      displayCommand: trimmed,
    };
  }
  if (head === 'vitest') {
    const localVitest = path.join(workspaceRoot, 'node_modules', 'vitest', 'vitest.mjs');
    if (!fs.existsSync(localVitest)) {
      return {
        ok: false,
        reason: 'El script usa vitest pero node_modules/vitest no está instalado en el workspace.',
      };
    }
    const finalArgs = rest.includes('run') ? rest : ['run', ...rest];
    return {
      ok: true,
      framework: 'vitest',
      binary: process.execPath,
      args: [localVitest, ...finalArgs],
      displayCommand: `vitest ${finalArgs.join(' ')}`,
    };
  }
  if (head === 'jest') {
    const localJest = path.join(workspaceRoot, 'node_modules', 'jest', 'bin', 'jest.js');
    if (!fs.existsSync(localJest)) {
      return {
        ok: false,
        reason: 'El script usa jest pero node_modules/jest no está instalado en el workspace.',
      };
    }
    return {
      ok: true,
      framework: 'jest',
      binary: process.execPath,
      args: [localJest, ...rest],
      displayCommand: trimmed,
    };
  }
  if (head === 'npx' && (rest[0] === 'vitest' || rest[0] === 'jest')) {
    return validateSafeScriptInvocation(rest.join(' '), workspaceRoot);
  }
  if (head === 'pytest') {
    return {
      ok: true,
      framework: 'pytest',
      binary: 'pytest',
      args: rest,
      displayCommand: trimmed,
    };
  }
  if ((head === 'python3' || head === 'python') && rest[0] === '-m' && (rest[1] === 'unittest' || rest[1] === 'pytest')) {
    return {
      ok: true,
      framework: rest[1] === 'pytest' ? 'pytest' : 'python-unittest',
      binary: head,
      args: rest,
      displayCommand: trimmed,
    };
  }
  if (head === 'tsx') {
    const localTsx = path.join(workspaceRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    if (!fs.existsSync(localTsx)) {
      return {
        ok: false,
        reason: 'El script usa tsx pero node_modules/tsx no está instalado en el workspace.',
      };
    }
    return {
      ok: true,
      framework: 'node:test+tsx',
      binary: process.execPath,
      args: [localTsx, ...rest],
      displayCommand: trimmed,
    };
  }

  return {
    ok: false,
    reason: `Comando de integración "${head}" no está en la lista segura permitida.`,
  };
}

// ---------------------------------------------------------------------------
// Stage H: H_INTEGRATION_TESTS
// ---------------------------------------------------------------------------
export async function runIntegrationTestsStage(
  options: StageExecutionOptions
): Promise<IntegrationTestStageResult> {
  const root = safeRealpath(options.projectPath);
  const started = performance.now();
  const dedupKey = `H_INTEGRATION::${root}`;

  return withDedupAndConcurrencyLimit(dedupKey, async () => {
    const makeBase = (partial: Partial<IntegrationTestStageResult>): IntegrationTestStageResult => ({
      executed: false,
      ok: null,
      summary: '',
      issues: [],
      durationMs: Math.round(performance.now() - started),
      projectPath: root,
      runId: options.runId,
      framework: null,
      command: null,
      detectedFiles: [],
      exitCode: null,
      stdout: '',
      stderr: '',
      ...partial,
    });

    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      return makeBase({
        reason: 'El directorio del workspace no existe.',
        summary: 'No se pudo ejecutar integración: el workspace no existe.',
      });
    }

    if (isEngineSelfRoot(root)) {
      return makeBase({
        reason: 'Por seguridad no se ejecutan pruebas de integración sobre el directorio raíz del motor MINATO.',
        summary: 'Ejecución de integración bloqueada sobre el propio motor MINATO.',
      });
    }

    const inventory = options.inventory || runProjectIntegrityInventory(root);
    const pkg = readPackageJsonSafe(root);
    const allFiles = collectWorkspaceFilesSafe(root);
    const archType = inventory.architecture.architectureType;

    // Detect dedicated integration test files (distinct from pure unit tests)
    const rawIntegrationFiles = allFiles.filter((f) => INTEGRATION_FILE_RE.test(f));
    const safeIntegrationFiles: string[] = [];
    const blockedFiles: string[] = [];
    for (const rel of rawIntegrationFiles) {
      const check = assertSafeWorkspaceRelativeFile(rel, root);
      if (check.ok) safeIntegrationFiles.push(check.rel);
      else blockedFiles.push(`${rel}: ${check.reason}`);
    }

    if (blockedFiles.length > 0 && safeIntegrationFiles.length === 0) {
      return makeBase({
        reason: 'Archivos de integración bloqueados por política de confinamiento del workspace.',
        summary: 'Pruebas de integración bloqueadas por rutas no seguras fuera del workspace.',
        issues: blockedFiles,
      });
    }

    // Check explicit integration scripts in package.json
    const integrationScriptEntry = ['test:integration', 'test:int', 'integration', 'test:e2e']
      .map((name) => ({ name, cmd: pkg.scripts[name] }))
      .find((item) => typeof item.cmd === 'string' && item.cmd.trim().length > 0);

    const hasApiContractPair =
      inventory.architecture.apiRoutesDefined.length > 0 &&
      inventory.architecture.apiEndpointsCalled.length > 0;

    const integrationRequired =
      archType === 'fullstack_single' ||
      archType === 'fullstack_monorepo' ||
      hasApiContractPair ||
      safeIntegrationFiles.length > 0 ||
      Boolean(integrationScriptEntry);

    if (!integrationRequired) {
      return makeBase({
        notApplicable: true,
        reason: `Proyecto ${archType} sin suite de integración ni acoplamiento frontend↔backend detectado.`,
        summary: `No aplicable: proyecto ${archType} sin pruebas ni requisitos de integración.`,
      });
    }

    const apiMismatchIssues = inventory.issues
      .filter((i) => i.code === 'API_CONTRACT_MISMATCH')
      .map((i) => `${i.file}: ${i.message}`);

    const timeoutMs = Math.max(2_000, Math.min(90_000, options.timeoutMs ?? DEFAULT_INTEGRATION_TIMEOUT_MS));
    let sandboxHome: string | null = null;

    // 1. Prefer explicit integration script if validated safe
    if (integrationScriptEntry) {
      const validated = validateSafeScriptInvocation(integrationScriptEntry.cmd, root);
      if (!validated.ok) {
        return makeBase({
          detectedFiles: safeIntegrationFiles,
          command: integrationScriptEntry.cmd,
          reason: validated.reason,
          summary: `Integración no ejecutada: ${validated.reason}`,
          issues: [validated.reason, ...apiMismatchIssues],
        });
      }
      sandboxHome = createTempSandboxDir('minato-int-');
      try {
        const res = await runIsolatedSubprocess(validated.binary, validated.args, {
          cwd: root,
          env: buildIsolatedStageEnv(sandboxHome),
          timeoutMs,
        });
        const ok = !res.timedOut && !res.error && res.exitCode === 0;
        const issues = ok
          ? apiMismatchIssues
          : [
              res.timedOut
                ? `Tiempo de espera agotado (${Math.round(timeoutMs / 1000)}s) ejecutando ${validated.displayCommand}.`
                : `Pruebas de integración fallaron (exit=${res.exitCode ?? 'null'}).`,
              ...(res.error ? [res.error] : []),
              ...(res.stderr ? [res.stderr.slice(0, 600)] : []),
              ...apiMismatchIssues,
            ];
        return makeBase({
          executed: true,
          ok,
          warning: ok && apiMismatchIssues.length > 0,
          framework: validated.framework,
          command: validated.displayCommand,
          detectedFiles: safeIntegrationFiles,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          durationMs: res.durationMs,
          summary: ok
            ? `Pruebas de integración aprobadas (${validated.framework}, ${res.durationMs}ms).`
            : `Pruebas de integración fallaron (${validated.framework}, exit=${res.exitCode ?? 'null'}).`,
          issues,
        });
      } finally {
        cleanupTempDir(sandboxHome);
      }
    }

    // 2. Otherwise detect and run dedicated integration test files directly
    if (safeIntegrationFiles.length > 0) {
      const nodeFiles = safeIntegrationFiles.filter((f) => /\.(?:mjs|cjs|js)$/i.test(f));
      const tsFiles = safeIntegrationFiles.filter((f) => /\.(?:ts|tsx|mts|cts)$/i.test(f));
      const pyFiles = safeIntegrationFiles.filter((f) => /\.py$/i.test(f));

      let binary = '';
      let args: string[] = [];
      let framework = '';
      let displayCommand = '';

      if (nodeFiles.length > 0) {
        // Check if files use vitest/jest vs node:test
        const usesVitest = nodeFiles.some((f) => {
          try {
            return /from\s+['"]vitest['"]|require\(['"]vitest['"]\)/.test(
              fs.readFileSync(path.join(root, f), 'utf-8')
            );
          } catch {
            return false;
          }
        });
        const usesJest = nodeFiles.some((f) => {
          try {
            return /from\s+['"]@jest\/globals['"]/.test(
              fs.readFileSync(path.join(root, f), 'utf-8')
            );
          } catch {
            return false;
          }
        });
        if (usesVitest) {
          const localVitest = path.join(root, 'node_modules', 'vitest', 'vitest.mjs');
          if (!fs.existsSync(localVitest)) {
            return makeBase({
              detectedFiles: safeIntegrationFiles,
              framework: 'vitest',
              reason: 'Las pruebas de integración requieren vitest, pero no está instalado en node_modules del workspace.',
              summary: 'Integración NOT_RUN: vitest no instalado en el workspace.',
              issues: ['Instala vitest en el workspace o migra la suite de integración a node:test.', ...apiMismatchIssues],
            });
          }
          binary = process.execPath;
          args = [localVitest, 'run', ...nodeFiles];
          framework = 'vitest';
          displayCommand = `vitest run ${nodeFiles.join(' ')}`;
        } else if (usesJest) {
          const localJest = path.join(root, 'node_modules', 'jest', 'bin', 'jest.js');
          if (!fs.existsSync(localJest)) {
            return makeBase({
              detectedFiles: safeIntegrationFiles,
              framework: 'jest',
              reason: 'Las pruebas de integración requieren jest, pero no está instalado en node_modules del workspace.',
              summary: 'Integración NOT_RUN: jest no instalado en el workspace.',
              issues: ['Instala jest en el workspace para ejecutar las pruebas de integración.', ...apiMismatchIssues],
            });
          }
          binary = process.execPath;
          args = [localJest, ...nodeFiles];
          framework = 'jest';
          displayCommand = `jest ${nodeFiles.join(' ')}`;
        } else {
          binary = process.execPath;
          args = ['--test', ...nodeFiles];
          framework = 'node:test';
          displayCommand = `node --test ${nodeFiles.join(' ')}`;
        }
      } else if (tsFiles.length > 0) {
        const localVitest = path.join(root, 'node_modules', 'vitest', 'vitest.mjs');
        const localJest = path.join(root, 'node_modules', 'jest', 'bin', 'jest.js');
        const localTsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
        if (fs.existsSync(localVitest)) {
          binary = process.execPath;
          args = [localVitest, 'run', ...tsFiles];
          framework = 'vitest';
          displayCommand = `vitest run ${tsFiles.join(' ')}`;
        } else if (fs.existsSync(localJest)) {
          binary = process.execPath;
          args = [localJest, ...tsFiles];
          framework = 'jest';
          displayCommand = `jest ${tsFiles.join(' ')}`;
        } else if (fs.existsSync(localTsx)) {
          binary = process.execPath;
          args = [localTsx, '--test', ...tsFiles];
          framework = 'node:test+tsx';
          displayCommand = `tsx --test ${tsFiles.join(' ')}`;
        } else {
          return makeBase({
            detectedFiles: safeIntegrationFiles,
            reason: 'Las pruebas de integración TypeScript requieren vitest, jest o tsx instalado en node_modules del workspace.',
            summary: 'Integración NOT_RUN: sin runner TypeScript disponible en el workspace.',
            issues: ['No se encontró vitest, jest ni tsx en node_modules del workspace.', ...apiMismatchIssues],
          });
        }
      } else if (pyFiles.length > 0) {
        binary = 'python3';
        args = ['-m', 'unittest', ...pyFiles, '-v'];
        framework = 'python-unittest';
        displayCommand = `python3 -m unittest ${pyFiles.join(' ')} -v`;
      }

      if (binary) {
        sandboxHome = createTempSandboxDir('minato-int-');
        try {
          const res = await runIsolatedSubprocess(binary, args, {
            cwd: root,
            env: buildIsolatedStageEnv(sandboxHome),
            timeoutMs,
          });
          const ok = !res.timedOut && !res.error && res.exitCode === 0;
          const issues = ok
            ? apiMismatchIssues
            : [
                res.timedOut
                  ? `Tiempo de espera agotado (${Math.round(timeoutMs / 1000)}s) en ${displayCommand}.`
                  : `Suite de integración falló (exit=${res.exitCode ?? 'null'}).`,
                ...(res.error ? [res.error] : []),
                ...(res.stderr ? [res.stderr.slice(0, 600)] : []),
                ...apiMismatchIssues,
              ];
          return makeBase({
            executed: true,
            ok,
            warning: ok && apiMismatchIssues.length > 0,
            framework,
            command: displayCommand,
            detectedFiles: safeIntegrationFiles,
            exitCode: res.exitCode,
            stdout: res.stdout,
            stderr: res.stderr,
            durationMs: res.durationMs,
            summary: ok
              ? `Pruebas de integración aprobadas: ${safeIntegrationFiles.length} archivo(s) con ${framework} (${res.durationMs}ms).`
              : `Pruebas de integración fallaron con ${framework} (exit=${res.exitCode ?? 'null'}).`,
            issues,
          });
        } finally {
          cleanupTempDir(sandboxHome);
        }
      }
    }

    // 3. Integration is required by architecture, but no dedicated integration test suite/script exists.
    // Do NOT confuse unit tests with integration tests and do NOT fabricate PASS.
    const reason = hasApiContractPair
      ? 'El proyecto acopla rutas backend y llamadas API frontend, pero no contiene pruebas de integración ejecutables.'
      : `Arquitectura ${archType} requiere pruebas de integración, pero no se encontraron suites (tests/integration/*, *.int.test.*, *.integration.test.*) ni script test:integration.`;

    return makeBase({
      executed: false,
      ok: null,
      reason,
      summary: `Integración NOT_RUN: ${reason}`,
      issues: apiMismatchIssues.length > 0 ? apiMismatchIssues : [reason],
    });
  });
}

// ---------------------------------------------------------------------------
// Stage I: I_HTTP_TESTS
// ---------------------------------------------------------------------------
async function allocateEphemeralLoopbackPort(): Promise<number> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const allocated = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close((err) => (err ? reject(err) : resolve(allocated)));
      });
    });
    if (Number.isInteger(port) && port >= 1024 && port <= 65535 && !RESERVED_PORTS.has(port)) {
      return port;
    }
  }
  throw new Error('No se pudo asignar un puerto libre seguro en 127.0.0.1.');
}

function checkTcpPortOpen(port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

function extractStaticGetRoutes(projectRoot: string, files: string[]): string[] {
  const routes = new Set<string>();
  const getRe = /\b(?:app|router|server|fastify)\.(?:get)\s*\(\s*["'](\/[^"']*)["']/g;
  const rawHttpRouteRe = /req\.url\s*===?\s*["'](\/[^"']*)["']/g;
  for (const rel of files) {
    if (UNIT_TEST_FILE_RE.test(rel)) continue;
    if (!/\.(?:[cm]?[jt]s)$/i.test(rel)) continue;
    const abs = path.join(projectRoot, rel);
    try {
      const text = fs.readFileSync(abs, 'utf-8');
      for (const m of text.matchAll(getRe)) {
        const route = m[1].trim();
        if (route && !route.includes(':') && !route.includes('*')) {
          routes.add(route);
        }
      }
      for (const m of text.matchAll(rawHttpRouteRe)) {
        const route = m[1].trim();
        if (route && !route.includes(':') && !route.includes('*')) {
          routes.add(route);
        }
      }
    } catch {
      // ignore unreadable
    }
  }
  // Prefer health/status routes first, cap at 8
  const sorted = Array.from(routes).sort((a, b) => {
    const aHealth = /health|status|ping/i.test(a) ? 0 : 1;
    const bHealth = /health|status|ping/i.test(b) ? 0 : 1;
    if (aHealth !== bHealth) return aHealth - bHealth;
    return a.localeCompare(b);
  });
  return sorted.slice(0, 8);
}

async function probeGetEndpoint(
  port: number,
  endpointPath: string,
  timeoutMs: number
): Promise<HttpEndpointProbeResult> {
  const started = performance.now();
  const safePath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();

  try {
    const res = await fetch(`http://127.0.0.1:${port}${safePath}`, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'application/json, text/plain, text/html, */*' },
    });
    const contentType = res.headers.get('content-type');
    const bodyText = await res.text();
    let jsonValid: boolean | undefined;
    let error: string | undefined;

    if (contentType && /application\/json/i.test(contentType)) {
      try {
        JSON.parse(bodyText);
        jsonValid = true;
      } catch (parseErr: unknown) {
        jsonValid = false;
        error = `Respuesta JSON malformada: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`;
      }
    }

    const statusOk = res.status >= 200 && res.status < 400;
    const ok = statusOk && jsonValid !== false;
    if (!statusOk && !error) {
      error = `HTTP ${res.status} inesperado en GET ${safePath}`;
    }
    return {
      method: 'GET',
      path: safePath,
      status: res.status,
      ok,
      contentType,
      ...(jsonValid !== undefined ? { jsonValid } : {}),
      durationMs: Math.round(performance.now() - started),
      ...(error ? { error } : {}),
    };
  } catch (err: unknown) {
    return {
      method: 'GET',
      path: safePath,
      status: null,
      ok: false,
      contentType: null,
      durationMs: Math.round(performance.now() - started),
      error: sanitizeOutput(err instanceof Error ? err.message : String(err), 300),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runHttpTestsStage(
  options: StageExecutionOptions
): Promise<HttpTestStageResult> {
  const root = safeRealpath(options.projectPath);
  const started = performance.now();
  const dedupKey = `I_HTTP::${root}`;

  return withDedupAndConcurrencyLimit(dedupKey, async () => {
    const makeBase = (partial: Partial<HttpTestStageResult>): HttpTestStageResult => ({
      executed: false,
      ok: null,
      summary: '',
      issues: [],
      durationMs: Math.round(performance.now() - started),
      projectPath: root,
      runId: options.runId,
      entryFile: null,
      runtime: null,
      port: null,
      serverStarted: false,
      serverStopped: true,
      endpointsTested: [],
      exitCode: null,
      stdout: '',
      stderr: '',
      ...partial,
    });

    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      return makeBase({
        reason: 'El directorio del workspace no existe.',
        summary: 'No se pudo ejecutar pruebas HTTP: workspace inexistente.',
      });
    }

    if (isEngineSelfRoot(root)) {
      return makeBase({
        reason: 'Por seguridad no se inicia el propio motor MINATO como servidor de pruebas.',
        summary: 'Pruebas HTTP bloqueadas sobre el propio directorio raíz de MINATO.',
      });
    }

    const inventory = options.inventory || runProjectIntegrityInventory(root);
    const archType = inventory.architecture.architectureType;
    const archReport = detectProjectArchitecture(root);
    const hasHttpRequirement =
      archType === 'backend' ||
      archType === 'fullstack_single' ||
      archType === 'fullstack_monorepo' ||
      inventory.architecture.apiRoutesDefined.length > 0 ||
      Boolean(archReport.backendCandidate);

    if (!hasHttpRequirement) {
      return makeBase({
        notApplicable: true,
        reason: `Proyecto ${archType} sin servidor HTTP ni endpoints REST detectados.`,
        summary: `No aplicable: proyecto ${archType} sin servicios HTTP.`,
      });
    }

    // Resolve server entry file (prefer detector candidate, fallback to inventory serverEntryFiles)
    let entryFileRel = archReport.backendCandidate?.entryFile || inventory.architecture.serverEntryFiles[0] || null;
    let runtime: 'node' | 'tsx' | null = archReport.backendCandidate?.runtime || null;

    // Also look for exported Express/HTTP server file even without .listen() (e.g. export default app)
    let exportOnlyAppFile: string | null = null;
    if (!entryFileRel) {
      const candidateFiles = inventory.files
        .filter((f) => f.role === 'runtime_backend' || /(?:^|\/)(?:server|app)\.(?:[cm]?[jt]s)$/i.test(f.relPath))
        .map((f) => f.relPath);
      for (const rel of candidateFiles) {
        try {
          const text = fs.readFileSync(path.join(root, rel), 'utf-8');
          if (/\bexpress\s*\(/.test(text) && /\bexport\s+default\b/.test(text)) {
            exportOnlyAppFile = rel;
            entryFileRel = rel;
            runtime = /\.(?:ts|mts)$/i.test(rel) ? 'tsx' : 'node';
            break;
          }
        } catch {
          // ignore
        }
      }
    }

    if (!entryFileRel) {
      const reason = 'Se detectaron rutas o arquitectura HTTP, pero no se encontró un punto de entrada ejecutable del servidor.';
      return makeBase({
        reason,
        summary: `Pruebas HTTP NOT_RUN: ${reason}`,
        issues: [reason],
      });
    }

    const safeEntry = assertSafeWorkspaceRelativeFile(entryFileRel, root);
    if (!safeEntry.ok) {
      return makeBase({
        entryFile: entryFileRel,
        reason: safeEntry.reason,
        summary: `Pruebas HTTP bloqueadas: ${safeEntry.reason}`,
        issues: [safeEntry.reason],
      });
    }

    if (!runtime) {
      runtime = /\.(?:ts|mts)$/i.test(safeEntry.rel) ? 'tsx' : 'node';
    }

    const compat = resolveCompatibleModuleRoot(root, safeEntry.abs);
    const extraNodePath =
      compat.mode === 'shared-compatible' && compat.moduleRoot
        ? path.join(compat.moduleRoot, 'node_modules')
        : undefined;

    let command = process.execPath;
    let spawnArgs: string[] = [];
    let tsxCli = '';

    if (runtime === 'tsx') {
      const projTsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const hostTsx = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
      tsxCli = fs.existsSync(projTsx)
        ? projTsx
        : (options.allowHostFallbackCompiler ?? Boolean(extraNodePath)) && fs.existsSync(hostTsx)
          ? hostTsx
          : '';
      if (!tsxCli) {
        const reason = 'El servidor TypeScript requiere `tsx` instalado en node_modules del workspace para ejecutarse en pruebas HTTP.';
        return makeBase({
          entryFile: safeEntry.rel,
          runtime,
          reason,
          summary: `Pruebas HTTP NOT_RUN: ${reason}`,
          issues: [reason],
        });
      }
    }

    const allFiles = collectWorkspaceFilesSafe(root);
    const detectedGetRoutes = extractStaticGetRoutes(root, allFiles);
    const endpointsToProbe = detectedGetRoutes.length > 0 ? detectedGetRoutes : ['/'];

    const port = await allocateEphemeralLoopbackPort();
    const sandboxHome = createTempSandboxDir('minato-http-');
    let stdout = '';
    let stderr = '';
    let proc: ChildProcess | null = null;
    let exitCode: number | null = null;
    let serverStarted = false;
    let serverStopped = true;
    let earlyExit = false;

    try {
      if (exportOnlyAppFile) {
        // Safe isolated ephemeral bootstrapper for `export default app` Express apps without .listen()
        const wrapperPath = path.join(sandboxHome, 'minato-http-probe-wrapper.mjs');
        const entryUrl = pathToFileURL(safeEntry.abs).href;
        fs.writeFileSync(
          wrapperPath,
          [
            `import mod from ${JSON.stringify(entryUrl)};`,
            `const app = mod?.default || mod?.app || mod;`,
            `if (!app || typeof app.listen !== 'function') {`,
            `  console.error('MINATO_HTTP_WRAPPER: El módulo no exporta un servidor HTTP/Express con .listen().');`,
            `  process.exit(2);`,
            `}`,
            `const port = Number(process.env.PORT);`,
            `const srv = app.listen(port, '127.0.0.1');`,
            `process.on('SIGTERM', () => srv.close(() => process.exit(0)));`,
          ].join('\n'),
          'utf-8'
        );
        spawnArgs = runtime === 'tsx' ? [tsxCli, wrapperPath] : [wrapperPath];
      } else {
        spawnArgs = runtime === 'tsx' ? [tsxCli, safeEntry.abs] : [safeEntry.abs];
      }

      const env = buildIsolatedStageEnv(sandboxHome, { port, extraNodePath });
      ensureProcessCleanupHooks();

      proc = spawn(command, spawnArgs, {
        cwd: root,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
      });
      activeChildProcesses.add(proc);
      serverStopped = false;

      proc.stdout?.on('data', (buf: Buffer) => {
        if (stdout.length < MAX_OUTPUT_BYTES) {
          stdout += buf.toString('utf-8').slice(0, MAX_OUTPUT_BYTES - stdout.length);
        }
      });
      proc.stderr?.on('data', (buf: Buffer) => {
        if (stderr.length < MAX_OUTPUT_BYTES) {
          stderr += buf.toString('utf-8').slice(0, MAX_OUTPUT_BYTES - stderr.length);
        }
      });
      proc.once('exit', (code) => {
        earlyExit = true;
        exitCode = code;
        serverStopped = true;
      });
      proc.once('error', (err) => {
        earlyExit = true;
        stderr += `\n${err.message}`;
        serverStopped = true;
      });

      const startupTimeoutMs = Math.max(
        1_500,
        Math.min(30_000, options.startupTimeoutMs ?? DEFAULT_HTTP_STARTUP_TIMEOUT_MS)
      );
      const deadline = Date.now() + startupTimeoutMs;
      while (Date.now() < deadline && !earlyExit) {
        if (await checkTcpPortOpen(port, 250)) {
          serverStarted = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }

      if (!serverStarted) {
        const cleanErr = sanitizeOutput(stderr || stdout);
        // Check if failure is explicitly missing external secrets vs actual startup crash
        const missingModule = /ERR_MODULE_NOT_FOUND|Cannot find module/i.test(cleanErr);
        const missingSecret =
          archReport.backendCandidate?.requiresSecrets &&
          /(?:DATABASE_URL|API_KEY|SECRET|TOKEN|PASSWORD).*(?:missing|required|not set|undefined)/i.test(cleanErr);

        if (missingSecret) {
          return makeBase({
            entryFile: safeEntry.rel,
            runtime,
            port,
            serverStarted: false,
            serverStopped: true,
            exitCode,
            stdout: sanitizeOutput(stdout),
            stderr: cleanErr,
            reason: `El servidor requiere variables secretas externas (${archReport.backendCandidate?.missingSecretHints.join(', ')}) no provistas en el entorno aislado.`,
            summary: `Pruebas HTTP NOT_RUN: el servidor requiere secretos externos para iniciar.`,
            issues: [cleanErr.slice(0, 500) || 'Secretos requeridos ausentes en entorno aislado.'],
          });
        }

        const failMsg = missingModule
          ? `El servidor falló al iniciar por módulo faltante: ${cleanErr.slice(0, 400)}`
          : earlyExit
            ? `El servidor terminó antes de abrir el puerto ${port} (exit=${exitCode ?? 'null'}).`
            : `Tiempo de espera agotado (${Math.round(startupTimeoutMs / 1000)}s) esperando al servidor en 127.0.0.1:${port}.`;
        return makeBase({
          executed: true,
          ok: false,
          entryFile: safeEntry.rel,
          runtime,
          port,
          serverStarted: false,
          serverStopped: true,
          exitCode,
          stdout: sanitizeOutput(stdout),
          stderr: cleanErr,
          summary: failMsg,
          issues: [failMsg, ...(cleanErr ? [cleanErr.slice(0, 500)] : [])],
        });
      }

      const requestTimeoutMs = Math.max(
        1_000,
        Math.min(15_000, options.requestTimeoutMs ?? DEFAULT_HTTP_REQUEST_TIMEOUT_MS)
      );
      const endpointsTested: HttpEndpointProbeResult[] = [];
      for (const ep of endpointsToProbe) {
        endpointsTested.push(await probeGetEndpoint(port, ep, requestTimeoutMs));
      }

      const failedEndpoints = endpointsTested.filter((e) => !e.ok);
      const allOk = failedEndpoints.length === 0;
      const issues = failedEndpoints.map(
        (e) => `GET ${e.path} -> ${e.error || `HTTP ${e.status ?? 'sin respuesta'}`}`
      );

      return makeBase({
        executed: true,
        ok: allOk,
        entryFile: safeEntry.rel,
        runtime,
        port,
        serverStarted: true,
        serverStopped: true,
        endpointsTested,
        exitCode,
        stdout: sanitizeOutput(stdout),
        stderr: sanitizeOutput(stderr),
        summary: allOk
          ? `Pruebas HTTP aprobadas: servidor iniciado en 127.0.0.1:${port} y ${endpointsTested.length} endpoint(s) GET verificados.`
          : `Pruebas HTTP fallaron: ${failedEndpoints.length}/${endpointsTested.length} endpoint(s) con error.`,
        issues,
      });
    } finally {
      await stopChildProcessSafely(proc, 2_000);
      serverStopped = true;
      cleanupTempDir(sandboxHome);
    }
  });
}

// ---------------------------------------------------------------------------
// Stage K: K_FUNCTIONAL_MODULES
// ---------------------------------------------------------------------------
const BROWSER_OR_SIDE_EFFECT_RE =
  /\b(?:window\.|document\.|HTMLElement|localStorage|sessionStorage|navigator\.|requestAnimationFrame|createRoot|ReactDOM|addEventListener|new\s+WebSocket|THREE\.WebGLRenderer|\.listen\s*\(|process\.exit\s*\(|child_process|fs\.rmSync|fs\.unlink|fs\.writeFileSync\s*\()\b/;

function classifyModuleRole(
  relPath: string,
  inventoryRole: string,
  entrypointSet: ReadonlySet<string>
): FunctionalModuleClassification {
  if (/\.d\.ts$/i.test(relPath)) return 'not_applicable';
  if (inventoryRole === 'test' || inventoryRole === 'config' || inventoryRole === 'asset') {
    return 'not_applicable';
  }
  if (entrypointSet.has(relPath)) return 'mandatory';
  if (inventoryRole === 'runtime_backend' || inventoryRole === 'runtime_frontend') {
    return 'mandatory';
  }
  if (/(?:^|\/)(?:src\/)?(?:index|main|app|server)\.(?:[cm]?[jt]sx?)$/i.test(relPath)) {
    return 'mandatory';
  }
  if (inventoryRole === 'runtime_shared') return 'shared';
  return 'optional';
}

function findMissingDeclaredEntrypoints(
  root: string,
  pkgData: Record<string, unknown>
): string[] {
  const missing: string[] = [];
  const candidates: string[] = [];
  if (typeof pkgData.main === 'string' && pkgData.main.trim()) {
    candidates.push(pkgData.main.trim());
  }
  if (typeof pkgData.module === 'string' && pkgData.module.trim()) {
    candidates.push(pkgData.module.trim());
  }
  if (typeof pkgData.bin === 'string' && pkgData.bin.trim()) {
    candidates.push(pkgData.bin.trim());
  } else if (pkgData.bin && typeof pkgData.bin === 'object') {
    for (const v of Object.values(pkgData.bin as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) candidates.push(v.trim());
    }
  }
  for (const rel of candidates) {
    // Only flag missing if it doesn't point into unbuilt dist/ when no build has run yet
    const clean = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (/^(?:dist|build)\//i.test(clean)) continue;
    const check = assertSafeWorkspaceRelativeFile(clean, root);
    if (!check.ok || !fs.existsSync(check.abs)) {
      missing.push(clean);
    }
  }

  // Check index.html local module scripts
  const indexHtml = path.join(root, 'index.html');
  if (fs.existsSync(indexHtml)) {
    try {
      const html = fs.readFileSync(indexHtml, 'utf-8');
      for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) {
        const src = m[1].trim();
        if (/^(?:https?:|data:|\/\/)/i.test(src)) continue;
        const clean = src.replace(/^\/+/, '').replace(/^\.\//, '');
        if (!clean || /^(?:dist|assets)\//i.test(clean)) continue;
        const check = assertSafeWorkspaceRelativeFile(clean, root);
        if (!check.ok || !fs.existsSync(check.abs)) {
          missing.push(clean);
        }
      }
    } catch {
      // ignore
    }
  }

  return Array.from(new Set(missing));
}

function collectDeclaredEntrypoints(
  root: string,
  pkgData: Record<string, unknown>,
  inventory: ProjectIntegrityInventory
): Set<string> {
  const set = new Set<string>([
    ...inventory.architecture.serverEntryFiles,
    ...inventory.architecture.frontendEntryFiles,
  ]);
  for (const field of ['main', 'module']) {
    if (typeof pkgData[field] === 'string' && pkgData[field].trim()) {
      set.add(pkgData[field].trim().replace(/\\/g, '/').replace(/^\.\//, ''));
    }
  }
  if (typeof pkgData.bin === 'string' && pkgData.bin.trim()) {
    set.add(pkgData.bin.trim().replace(/\\/g, '/').replace(/^\.\//, ''));
  }
  const indexHtml = path.join(root, 'index.html');
  if (fs.existsSync(indexHtml)) {
    try {
      const html = fs.readFileSync(indexHtml, 'utf-8');
      for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) {
        const src = m[1].trim();
        if (/^(?:https?:|data:|\/\/)/i.test(src)) continue;
        set.add(src.replace(/^\/+/, '').replace(/^\.\//, ''));
      }
    } catch {
      // ignore
    }
  }
  return set;
}

function inferEsbuildLoader(filePath: string): 'ts' | 'tsx' | 'js' | 'jsx' {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.tsx') return 'tsx';
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'ts';
  if (ext === '.jsx') return 'jsx';
  return 'js';
}

async function probeModulesRuntimeImport(
  root: string,
  relPaths: string[],
  timeoutMs: number
): Promise<Map<string, { ok: boolean; exports: string[]; error?: string; durationMs: number }>> {
  const results = new Map<string, { ok: boolean; exports: string[]; error?: string; durationMs: number }>();
  if (relPaths.length === 0) return results;

  const sandboxHome = createTempSandboxDir('minato-mod-');
  const harnessPath = path.join(sandboxHome, 'load-probe.mjs');
  const payload = relPaths.map((rel) => ({
    rel,
    url: pathToFileURL(path.join(root, rel)).href,
  }));

  fs.writeFileSync(
    harnessPath,
    [
      `const targets = ${JSON.stringify(payload)};`,
      `const out = [];`,
      `for (const t of targets) {`,
      `  const s = performance.now();`,
      `  try {`,
      `    const mod = await import(t.url);`,
      `    out.push({ rel: t.rel, ok: true, exports: Object.keys(mod || {}).slice(0, 40), durationMs: Math.round(performance.now() - s) });`,
      `  } catch (err) {`,
      `    out.push({ rel: t.rel, ok: false, exports: [], error: String(err && err.message ? err.message : err).slice(0, 400), durationMs: Math.round(performance.now() - s) });`,
      `  }`,
      `}`,
      `process.stdout.write('__MINATO_MOD_PROBE__' + JSON.stringify(out));`,
    ].join('\n'),
    'utf-8'
  );

  try {
    const res = await runIsolatedSubprocess(process.execPath, [harnessPath], {
      cwd: root,
      env: buildIsolatedStageEnv(sandboxHome),
      timeoutMs,
    });
    const markerIdx = res.stdout.indexOf('__MINATO_MOD_PROBE__');
    if (markerIdx >= 0) {
      const jsonStr = res.stdout.slice(markerIdx + '__MINATO_MOD_PROBE__'.length);
      const parsed = JSON.parse(jsonStr) as Array<{
        rel: string;
        ok: boolean;
        exports: string[];
        error?: string;
        durationMs: number;
      }>;
      for (const item of parsed) {
        results.set(item.rel, {
          ok: item.ok,
          exports: item.exports || [],
          error: item.error,
          durationMs: item.durationMs || 0,
        });
      }
    } else {
      const fallbackErr = res.timedOut
        ? `Timeout (${Math.round(timeoutMs / 1000)}s) al cargar módulos en entorno aislado.`
        : sanitizeOutput(res.stderr || res.error || 'No se recibió resultado del cargador de módulos.');
      for (const rel of relPaths) {
        results.set(rel, { ok: false, exports: [], error: fallbackErr, durationMs: res.durationMs });
      }
    }
  } catch (err: unknown) {
    const msg = sanitizeOutput(err instanceof Error ? err.message : String(err));
    for (const rel of relPaths) {
      results.set(rel, { ok: false, exports: [], error: msg, durationMs: 0 });
    }
  } finally {
    cleanupTempDir(sandboxHome);
  }
  return results;
}

export async function runFunctionalModulesStage(
  options: StageExecutionOptions
): Promise<FunctionalModulesStageResult> {
  const root = safeRealpath(options.projectPath);
  const started = performance.now();
  const dedupKey = `K_MODULES::${root}`;

  return withDedupAndConcurrencyLimit(dedupKey, async () => {
    const makeBase = (partial: Partial<FunctionalModulesStageResult>): FunctionalModulesStageResult => ({
      executed: false,
      ok: null,
      summary: '',
      issues: [],
      durationMs: Math.round(performance.now() - started),
      projectPath: root,
      runId: options.runId,
      modules: [],
      mandatoryCount: 0,
      sharedCount: 0,
      optionalCount: 0,
      missingMandatory: [],
      failedModules: [],
      ...partial,
    });

    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      return makeBase({
        reason: 'El directorio del workspace no existe.',
        summary: 'No se pudo validar módulos: workspace inexistente.',
      });
    }

    if (isEngineSelfRoot(root)) {
      return makeBase({
        reason: 'Por seguridad no se ejecuta verificación de módulos sobre el propio directorio raíz de MINATO.',
        summary: 'Validación de módulos bloqueada sobre el propio motor MINATO.',
      });
    }

    const inventory = options.inventory || runProjectIntegrityInventory(root);
    const pkg = readPackageJsonSafe(root);
    const entrypointSet = collectDeclaredEntrypoints(root, pkg.data, inventory);
    const missingMandatory = findMissingDeclaredEntrypoints(root, pkg.data);
    const unitTestFiles = inventory.files.filter((f) => f.role === 'test').map((f) => f.relPath);

    // Index inventory critical/warning issues per file
    const issuesByFile = new Map<string, string[]>();
    for (const iss of inventory.issues) {
      if (iss.severity === 'info') continue;
      const arr = issuesByFile.get(iss.file) || [];
      arr.push(`[${iss.code}] ${iss.message}`);
      issuesByFile.set(iss.file, arr);
    }

    const codeFiles = inventory.files.filter((f) => /\.(?:[cm]?[jt]sx?)$/i.test(f.relPath));
    const classified = codeFiles.map((f) => ({
      file: f,
      classification: classifyModuleRole(f.relPath, f.role, entrypointSet),
    }));

    const mandatoryFiles = classified.filter((c) => c.classification === 'mandatory');
    const sharedFiles = classified.filter((c) => c.classification === 'shared');
    const optionalFiles = classified.filter((c) => c.classification === 'optional');

    if (
      mandatoryFiles.length === 0 &&
      sharedFiles.length === 0 &&
      missingMandatory.length === 0
    ) {
      return makeBase({
        notApplicable: true,
        optionalCount: optionalFiles.length,
        reason: 'El proyecto no contiene módulos funcionales obligatorios ni compartidos.',
        summary: 'No aplicable: sin módulos funcionales obligatorios detectados.',
      });
    }

    const moduleResults: FunctionalModuleCheckEntry[] = [];
    const failedModules: string[] = [];
    const topIssues: string[] = [];

    // 1. Record missing mandatory declared entrypoints immediately as FAIL
    for (const missingPath of missingMandatory) {
      const msg = `Módulo/entrypoint obligatorio ausente en disco: ${missingPath}`;
      moduleResults.push({
        path: missingPath,
        classification: 'mandatory',
        verificationMethod: 'missing',
        status: 'FAIL',
        exports: [],
        importsChecked: 0,
        linkedUnitTests: [],
        issues: [msg],
        durationMs: 0,
      });
      failedModules.push(missingPath);
      topIssues.push(msg);
    }

    // 2. Select modules to check deeply (prioritize mandatory, then shared; cap 40)
    const toVerify = [...mandatoryFiles, ...sharedFiles].slice(0, 40);
    const runtimeImportCandidates: string[] = [];
    const contentByRel = new Map<string, string>();

    for (const { file } of toVerify) {
      const check = assertSafeWorkspaceRelativeFile(file.relPath, root);
      if (!check.ok) continue;
      let content = '';
      try {
        content = fs.readFileSync(check.abs, 'utf-8');
        contentByRel.set(file.relPath, content);
      } catch {
        continue;
      }

      const ext = path.extname(file.relPath).toLowerCase();
      const isPlainNodeJs = ext === '.mjs' || ext === '.cjs' || ext === '.js';
      const hasMissingExternalPkg = file.imports.some(
        (imp) =>
          imp.kind === 'external' &&
          !imp.isTypeOnly &&
          inventory.missingInstalledDependencies.includes(extractNpmPackageName(imp.specifier))
      );
      const hasUndeclaredExternalPkg = file.imports.some(
        (imp) =>
          imp.kind === 'external' &&
          !imp.isTypeOnly &&
          inventory.undeclaredDependencies.includes(extractNpmPackageName(imp.specifier))
      );
      const unsafeToImport =
        BROWSER_OR_SIDE_EFFECT_RE.test(content) ||
        hasMissingExternalPkg ||
        hasUndeclaredExternalPkg ||
        file.syntaxErrors.length > 0;

      // Also skip plain .js if package.json isn't module and file has ESM syntax or vice versa
      const pkgTypeMismatch =
        ext === '.js' &&
        ((pkg.data.type === 'module' && /\b(?:require\s*\(|module\.exports\s*=)/.test(content)) ||
          (pkg.data.type !== 'module' && /^\s*(?:import|export)\s/m.test(content)));

      if (isPlainNodeJs && !unsafeToImport && !pkgTypeMismatch && file.role !== 'runtime_frontend') {
        runtimeImportCandidates.push(file.relPath);
      }
    }

    // 3. Batch runtime import probe for safe Node.js modules in isolated child process
    const runtimeLoadMap = await probeModulesRuntimeImport(
      root,
      runtimeImportCandidates.slice(0, 20),
      Math.max(2_000, Math.min(20_000, options.timeoutMs ?? DEFAULT_MODULE_LOAD_TIMEOUT_MS))
    );

    // 4. Load esbuild lazily for TS/TSX/JSX/frontend compilation verification
    let esbuildMod: typeof import('esbuild') | null = null;
    try {
      esbuildMod = await import('esbuild');
    } catch {
      esbuildMod = null;
    }

    for (const { file, classification } of toVerify) {
      const mStart = performance.now();
      const modIssues: string[] = [];
      const check = assertSafeWorkspaceRelativeFile(file.relPath, root);
      if (!check.ok) {
        modIssues.push(check.reason);
        moduleResults.push({
          path: file.relPath,
          classification,
          verificationMethod: 'skipped',
          status: 'FAIL',
          exports: file.exports,
          importsChecked: file.imports.length,
          linkedUnitTests: [],
          issues: modIssues,
          durationMs: Math.round(performance.now() - mStart),
        });
        failedModules.push(file.relPath);
        topIssues.push(`${file.relPath}: ${check.reason}`);
        continue;
      }

      const content = contentByRel.get(file.relPath) ?? '';
      let method: FunctionalModuleVerificationMethod = 'static_contract';
      let hasCriticalFailure = false;
      let hasWarning = false;

      // Completeness check (truncation / unclosed blocks / empty file)
      if (!content.trim()) {
        hasCriticalFailure = true;
        modIssues.push('El módulo está vacío.');
      } else {
        const comp = inspectFileCompleteness(file.relPath, content);
        if (!comp.complete) {
          hasCriticalFailure = true;
          modIssues.push(`Archivo incompleto/truncado: ${comp.issues.slice(0, 2).join('; ')}`);
        }
      }

      // Syntax errors from AST parser
      if (!file.syntaxOk || file.syntaxErrors.length > 0) {
        hasCriticalFailure = true;
        for (const se of file.syntaxErrors.slice(0, 3)) {
          modIssues.push(`Error de sintaxis línea ${se.line}: ${se.message}`);
        }
      }

      // Inventory issues affecting this module (broken imports, missing exports, undeclared deps)
      const invFileIssues = inventory.issues.filter((i) => i.file === file.relPath);
      for (const iss of invFileIssues) {
        if (iss.severity === 'critical') {
          hasCriticalFailure = true;
          modIssues.push(`[${iss.code}] ${iss.message}`);
        } else if (iss.severity === 'warning') {
          hasWarning = true;
          modIssues.push(`[${iss.code}] ${iss.message}`);
        }
      }

      // Unimplemented stub detection on mandatory entrypoints
      if (
        classification === 'mandatory' &&
        /throw\s+new\s+Error\s*\(\s*["']not\s+implemented/i.test(content)
      ) {
        hasCriticalFailure = true;
        modIssues.push('El módulo obligatorio contiene stubs sin implementar ("Not implemented").');
      }

      // Real runtime import verification (if eligible & executed)
      const rt = runtimeLoadMap.get(file.relPath);
      let verifiedExports = [...file.exports];
      if (rt) {
        method = 'runtime_import';
        if (!rt.ok) {
          hasCriticalFailure = true;
          modIssues.push(`Fallo al cargar módulo en runtime aislado: ${rt.error || 'error desconocido'}`);
        } else if (rt.exports.length > 0) {
          verifiedExports = Array.from(new Set([...verifiedExports, ...rt.exports]));
        }
      } else if (esbuildMod && content.trim() && file.syntaxOk) {
        // Real compilation verification via esbuild transform (proves TS/TSX/JSX/JS compiles cleanly)
        try {
          await esbuildMod.transform(content, {
            loader: inferEsbuildLoader(file.relPath),
            sourcefile: file.relPath,
            format: 'esm',
            target: 'es2022',
          });
          method = 'esbuild_transform';
        } catch (err: unknown) {
          hasCriticalFailure = true;
          method = 'esbuild_transform';
          const msg = err instanceof Error ? err.message : String(err);
          modIssues.push(`Error de compilación esbuild: ${sanitizeOutput(msg, 300)}`);
        }
      }

      // Link matching unit tests as supporting evidence
      const baseName = path.posix.basename(file.relPath).replace(/\.[^.]+$/, '').toLowerCase();
      const linkedUnitTests = unitTestFiles.filter((t) => {
        const tBase = path.posix.basename(t).toLowerCase();
        return baseName.length >= 3 && tBase.includes(baseName);
      });

      const status: LayeredStageStatus = hasCriticalFailure
        ? 'FAIL'
        : hasWarning
          ? 'WARNING'
          : 'PASS';

      if (status === 'FAIL') {
        failedModules.push(file.relPath);
        topIssues.push(`${file.relPath}: ${modIssues[0] || 'fallo de validación'}`);
      }

      moduleResults.push({
        path: file.relPath,
        classification,
        verificationMethod: method,
        status,
        exports: verifiedExports,
        importsChecked: file.imports.length,
        linkedUnitTests,
        issues: modIssues,
        durationMs: Math.round(performance.now() - mStart),
      });
    }

    const passedRuntimeLoads = moduleResults.filter(
      (m) => m.verificationMethod === 'runtime_import' && m.status === 'PASS'
    ).length;
    const passedEsbuild = moduleResults.filter(
      (m) => m.verificationMethod === 'esbuild_transform' && m.status === 'PASS'
    ).length;
    const hasFailure = failedModules.length > 0;
    const warningOnly = !hasFailure && moduleResults.some((m) => m.status === 'WARNING');

    return makeBase({
      executed: true,
      ok: !hasFailure,
      warning: warningOnly,
      modules: moduleResults,
      mandatoryCount: mandatoryFiles.length + missingMandatory.length,
      sharedCount: sharedFiles.length,
      optionalCount: optionalFiles.length,
      missingMandatory,
      failedModules,
      summary: hasFailure
        ? `Validación funcional falló en ${failedModules.length} módulo(s) (${missingMandatory.length} obligatorio(s) ausente(s)).`
        : `Módulos funcionales verificados (${moduleResults.length} comprobados: ${passedRuntimeLoads} cargados en runtime, ${passedEsbuild} compilados con esbuild).`,
      issues: topIssues,
    });
  });
}

// ---------------------------------------------------------------------------
// Stage E: E_TYPESCRIPT (Real TypeScript Compiler Validation Engine)
// ---------------------------------------------------------------------------
const DEFAULT_TYPESCRIPT_TIMEOUT_MS = 30_000;
const TS_SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;
const JS_SOURCE_EXT_RE = /\.(?:js|jsx|mjs|cjs)$/i;
const NODE_USAGE_RE =
  /\b(?:process\.(?:env|cwd|exit|argv|stdout|stderr|nextTick|on|once|platform|version|versions|hrtime)|Buffer\.|__dirname\b|__filename\b|global\.|require\s*\()|from\s+['"]node:[^'"]+['"]/;

export type TypeScriptDiagnosticCategory =
  | 'type_error'
  | 'syntax_error'
  | 'missing_external_dependency'
  | 'missing_internal_module'
  | 'config_error'
  | 'compiler_unavailable'
  | 'runtime_error';

export interface TypeScriptDiagnosticEntry {
  file: string;
  line: number | null;
  column: number | null;
  code: string | null;
  category: TypeScriptDiagnosticCategory;
  message: string;
  raw: string;
}

export interface TypeScriptCheckOptions {
  projectPath: string;
  inventory?: ProjectIntegrityInventory;
  runId?: string;
  timeoutMs?: number;
  tscBinaryPath?: string;
  allowSharedTypes?: boolean;
}

export interface TypeScriptStageResult extends StageProbeOutcome {
  projectPath: string;
  runId?: string;
  mode: 'project_tsconfig' | 'temp_config' | 'not_applicable' | 'unavailable';
  usedTempConfig: boolean;
  tempConfigCleaned: boolean;
  tsconfigPreserved: boolean;
  detectedFiles: string[];
  detectedTsFiles: string[];
  detectedJsFiles: string[];
  detectedStack: string[];
  compilerPath: string | null;
  compilerVersion: string | null;
  sharedTypesReused: string[];
  diagnostics: TypeScriptDiagnosticEntry[];
  categories: Partial<Record<TypeScriptDiagnosticCategory, number>>;
  failingFiles: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  reason?: string;
}

function sha256File(filePath: string): string | null {
  try {
    return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

function parseJsoncLoose(raw: string): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  try {
    // Strip UTF-8 BOM
    let src = raw.replace(/^\uFEFF/, '');
    let out = '';
    let inString = false;
    let escape = false;
    for (let i = 0; i < src.length; i += 1) {
      const ch = src[i];
      const next = src[i + 1];
      if (inString) {
        out += ch;
        if (escape) {
          escape = false;
        } else if (ch === '\\') {
          escape = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        out += ch;
        continue;
      }
      if (ch === '/' && next === '/') {
        while (i < src.length && src[i] !== '\n') i += 1;
        out += '\n';
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
        i += 1;
        continue;
      }
      out += ch;
    }
    // Remove trailing commas before } or ]
    const cleaned = out.replace(/,\s*([}\]])/g, '$1');
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'tsconfig.json debe contener un objeto JSON.' };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function extractMajorVersion(spec: string | undefined): number | null {
  if (!spec || typeof spec !== 'string') return null;
  const cleaned = spec.trim();
  if (!cleaned || cleaned === '*' || cleaned.toLowerCase() === 'latest') return null;
  const m = cleaned.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  const major = Number(m[1]);
  return Number.isFinite(major) ? major : null;
}

function readPackageVersion(pkgJsonPath: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8')) as { version?: unknown };
    return typeof raw.version === 'string' ? raw.version : null;
  } catch {
    return null;
  }
}

function resolveTypeScriptCompiler(
  workspaceRoot: string,
  explicitBinary?: string
): { path: string; version: string | null } | null {
  if (explicitBinary !== undefined) {
    const trimmed = explicitBinary.trim();
    if (!trimmed || !fs.existsSync(trimmed)) return null;
    const pkgPath = path.resolve(path.dirname(trimmed), '..', 'package.json');
    return { path: trimmed, version: readPackageVersion(pkgPath) };
  }

  const localTsc = path.join(workspaceRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  if (fs.existsSync(localTsc)) {
    const localPkg = path.join(workspaceRoot, 'node_modules', 'typescript', 'package.json');
    return { path: localTsc, version: readPackageVersion(localPkg) };
  }

  const hostTsc = path.join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc');
  if (fs.existsSync(hostTsc)) {
    const hostPkg = path.join(process.cwd(), 'node_modules', 'typescript', 'package.json');
    return { path: hostTsc, version: readPackageVersion(hostPkg) };
  }

  return null;
}

function isAliasSpecifier(specifier: string, aliases: AliasMappingRule[]): boolean {
  for (const rule of aliases) {
    if (rule.isPrefix) {
      if (specifier.startsWith(rule.find)) return true;
    } else if (specifier === rule.find) {
      return true;
    }
  }
  return false;
}

function classifyTsDiagnosticCode(
  tsCode: string | null,
  message: string,
  aliases: AliasMappingRule[]
): TypeScriptDiagnosticCategory {
  if (!tsCode) return 'type_error';
  const num = Number(tsCode.replace(/^TS/i, ''));
  if (!Number.isFinite(num)) return 'type_error';

  if (num === 18002 || num === 18003 || (num >= 5000 && num < 7000)) {
    return 'config_error';
  }
  if (num >= 1000 && num < 2000) {
    return 'syntax_error';
  }
  if (num === 2307 || num === 2792 || num === 2580 || num === 2591 || num === 2688) {
    const quoted = message.match(/['"]([^'"]+)['"]/);
    const spec = quoted?.[1]?.trim() || '';
    if (num === 2688) return 'missing_external_dependency';
    if (num === 2580 || num === 2591) return 'missing_external_dependency';
    if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
      return 'missing_internal_module';
    }
    if (spec && isAliasSpecifier(spec, aliases)) {
      return 'missing_internal_module';
    }
    return 'missing_external_dependency';
  }
  return 'type_error';
}

function normalizeDiagnosticFile(fileRaw: string, workspaceRoot: string): string {
  const cleaned = fileRaw.trim();
  if (!cleaned) return '<config>';
  const abs = path.isAbsolute(cleaned) ? cleaned : path.resolve(workspaceRoot, cleaned);
  if (isInsideWorkspaceRoot(abs, workspaceRoot)) {
    return path.relative(safeRealpath(workspaceRoot), safeRealpath(abs)).replace(/\\/g, '/');
  }
  return cleaned.replace(/\\/g, '/');
}

function parseTscDiagnostics(
  output: string,
  workspaceRoot: string,
  aliases: AliasMappingRule[]
): TypeScriptDiagnosticEntry[] {
  const diagnostics: TypeScriptDiagnosticEntry[] = [];
  const lineRe = /^(.+?)\((\d+),(\d+)\):\s+(?:error|warning)\s+(TS\d+):\s+(.+)$/;
  const globalRe = /^(?:error|warning)\s+(TS\d+):\s+(.+)$/;

  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const m = trimmed.match(lineRe);
    if (m) {
      const code = m[4].toUpperCase();
      const message = m[5].trim();
      diagnostics.push({
        file: normalizeDiagnosticFile(m[1], workspaceRoot),
        line: Number(m[2]),
        column: Number(m[3]),
        code,
        category: classifyTsDiagnosticCode(code, message, aliases),
        message,
        raw: sanitizeOutput(trimmed, 400),
      });
      continue;
    }
    const gm = trimmed.match(globalRe);
    if (gm) {
      const code = gm[1].toUpperCase();
      const message = gm[2].trim();
      diagnostics.push({
        file: 'tsconfig.json',
        line: null,
        column: null,
        code,
        category: classifyTsDiagnosticCode(code, message, aliases),
        message,
        raw: sanitizeOutput(trimmed, 400),
      });
    }
  }
  return diagnostics;
}

function countDiagnosticCategories(
  diagnostics: TypeScriptDiagnosticEntry[]
): Partial<Record<TypeScriptDiagnosticCategory, number>> {
  const counts: Partial<Record<TypeScriptDiagnosticCategory, number>> = {};
  for (const d of diagnostics) {
    counts[d.category] = (counts[d.category] ?? 0) + 1;
  }
  return counts;
}

function toTypesPackageName(pkgName: string): string {
  if (pkgName.startsWith('@')) {
    return `@types/${pkgName.slice(1).replace('/', '__')}`;
  }
  return `@types/${pkgName}`;
}

function resolveSharedHostTypesForTempConfig(
  workspaceRoot: string,
  pkgData: Record<string, unknown>,
  usesNodeGlobalsOrBuiltins: boolean
): {
  paths: Record<string, string[]>;
  typeRoots?: string[];
  types?: string[];
  reused: string[];
} {
  const paths: Record<string, string[]> = {};
  const reused: string[] = [];
  const hostNodeModules = path.join(process.cwd(), 'node_modules');
  const workspaceNodeModules = path.join(workspaceRoot, 'node_modules');
  if (!fs.existsSync(hostNodeModules)) {
    return { paths, reused };
  }

  const declaredDeps: Record<string, string> = {};
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
    const map = pkgData[field];
    if (map && typeof map === 'object') {
      for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
        if (typeof v === 'string' && !(k in declaredDeps)) {
          declaredDeps[k] = v;
        }
      }
    }
  }

  const registerPkgPathsFromDir = (pkgName: string, pkgDir: string, entryLabel: string): boolean => {
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) return false;
    let info: Record<string, unknown> = {};
    try {
      info = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8')) as Record<string, unknown>;
    } catch {
      return false;
    }

    const typesField =
      (typeof info.types === 'string' && info.types) ||
      (typeof info.typings === 'string' && info.typings) ||
      'index.d.ts';
    const rootTarget = path.resolve(pkgDir, typesField);
    if (fs.existsSync(rootTarget)) {
      paths[pkgName] = [rootTarget];
    } else if (fs.existsSync(path.join(pkgDir, 'index.d.ts'))) {
      paths[pkgName] = [path.join(pkgDir, 'index.d.ts')];
    } else {
      return false;
    }

    // Map subpath exports (e.g. @types/three exports "./addons/*" -> "./examples/jsm/*")
    if (info.exports && typeof info.exports === 'object' && !Array.isArray(info.exports)) {
      for (const [subKey, subVal] of Object.entries(info.exports as Record<string, unknown>)) {
        if (subKey === '.' || subKey === './package.json') continue;
        const cleanSub = subKey.replace(/^\.\//, '');
        if (!cleanSub) continue;
        let targetStr: string | null = null;
        if (typeof subVal === 'string') {
          targetStr = subVal;
        } else if (subVal && typeof subVal === 'object') {
          const obj = subVal as Record<string, unknown>;
          if (typeof obj.types === 'string') targetStr = obj.types;
          else if (typeof obj.import === 'string') targetStr = obj.import;
          else if (typeof obj.default === 'string') targetStr = obj.default;
        }
        if (targetStr) {
          const resolvedTarget = path.resolve(pkgDir, targetStr);
          // For wildcard JS targets inside @types packages, keep wildcard mapping
          if (cleanSub.includes('*')) {
            paths[`${pkgName}/${cleanSub}`] = [resolvedTarget];
          } else if (fs.existsSync(resolvedTarget) || fs.existsSync(resolvedTarget.replace(/\.[cm]?js$/i, '.d.ts'))) {
            const dtsCandidate = resolvedTarget.replace(/\.[cm]?js$/i, '.d.ts');
            paths[`${pkgName}/${cleanSub}`] = [fs.existsSync(dtsCandidate) ? dtsCandidate : resolvedTarget];
          }
        }
      }
    }

    // Generic wildcard fallback (e.g. react/jsx-runtime -> @types/react/jsx-runtime.d.ts)
    if (!paths[`${pkgName}/*`]) {
      paths[`${pkgName}/*`] = [path.join(pkgDir, '*')];
    }

    reused.push(entryLabel);
    return true;
  };

  for (const [depName, depRange] of Object.entries(declaredDeps)) {
    // Only reuse host read-only types for packages NOT installed in the workspace
    if (fs.existsSync(path.join(workspaceNodeModules, depName))) continue;
    const typesPkg = toTypesPackageName(depName);
    if (fs.existsSync(path.join(workspaceNodeModules, typesPkg))) continue;

    const declaredMajor = extractMajorVersion(depRange);
    const hostTypesDir = path.join(hostNodeModules, typesPkg);
    const hostPkgDir = path.join(hostNodeModules, depName);

    // Prefer @types/<depName> if major version matches (or range is unconstrained)
    if (fs.existsSync(hostTypesDir)) {
      const hostTypesVer = readPackageVersion(path.join(hostTypesDir, 'package.json'));
      const hostMajor = extractMajorVersion(hostTypesVer ?? undefined);
      const compatible =
        declaredMajor === null ||
        hostMajor === null ||
        declaredMajor === hostMajor ||
        ((depName === 'react' || depName === 'react-dom') && declaredMajor >= 18 && hostMajor >= 18) ||
        (depName === 'three' && declaredMajor === 0 && hostMajor === 0);
      if (compatible && registerPkgPathsFromDir(depName, hostTypesDir, `${typesPkg}@${hostTypesVer || 'host'}`)) {
        continue;
      }
    }

    // Otherwise check bundled types inside host package itself
    if (fs.existsSync(hostPkgDir)) {
      const hostVer = readPackageVersion(path.join(hostPkgDir, 'package.json'));
      const hostMajor = extractMajorVersion(hostVer ?? undefined);
      const compatible = declaredMajor === null || hostMajor === null || declaredMajor === hostMajor;
      if (compatible) {
        registerPkgPathsFromDir(depName, hostPkgDir, `${depName}@${hostVer || 'host'}`);
      }
    }
  }

  // Provide @types/node ONLY via explicit `types: ["node"]` when Node globals/built-ins are used
  // and workspace does not already have @types/node. Using explicit `types` prevents leaking other
  // host @types/* packages into the user's workspace check.
  const hostTypesRoot = path.join(hostNodeModules, '@types');
  const workspaceHasNodeTypes = fs.existsSync(path.join(workspaceNodeModules, '@types', 'node'));
  const hostHasNodeTypes = fs.existsSync(path.join(hostTypesRoot, 'node', 'index.d.ts'));
  if (usesNodeGlobalsOrBuiltins && !workspaceHasNodeTypes && hostHasNodeTypes) {
    const nodeTypesVer = readPackageVersion(path.join(hostTypesRoot, 'node', 'package.json'));
    reused.push(`@types/node@${nodeTypesVer || 'host'}`);
    return {
      paths,
      typeRoots: [hostTypesRoot],
      types: ['node'],
      reused,
    };
  }

  return { paths, reused };
}

function detectProjectStackForTsConfig(
  root: string,
  tsFiles: string[],
  jsFiles: string[],
  pkgData: Record<string, unknown>
): {
  stack: string[];
  hasReact: boolean;
  hasDom: boolean;
  hasNode: boolean;
  hasMixedJs: boolean;
} {
  const stack = new Set<string>();
  const allDeps = new Set<string>();
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
    const obj = pkgData[field];
    if (obj && typeof obj === 'object') {
      for (const k of Object.keys(obj as Record<string, unknown>)) allDeps.add(k);
    }
  }

  const hasTsx = tsFiles.some((f) => /\.tsx$/i.test(f));
  const hasHtml = fs.existsSync(path.join(root, 'index.html'));
  let hasReact = allDeps.has('react') || allDeps.has('react-dom') || hasTsx;
  let hasDom = hasHtml || hasReact || allDeps.has('three') || allDeps.has('vite') || allDeps.has('vue') || allDeps.has('svelte');
  let hasNode =
    allDeps.has('express') ||
    allDeps.has('fastify') ||
    allDeps.has('koa') ||
    allDeps.has('@types/node') ||
    tsFiles.some((f) => /^(?:server|api|backend)\//i.test(f));

  if (hasTsx) stack.add('tsx');
  if (hasReact) stack.add('react');
  if (allDeps.has('vite')) stack.add('vite');
  if (allDeps.has('three')) stack.add('three');
  if (allDeps.has('express')) stack.add('express');

  // Sample file contents for imports/globals (bounded to 40 TS files)
  for (const rel of tsFiles.slice(0, 40)) {
    try {
      const text = fs.readFileSync(path.join(root, rel), 'utf-8');
      if (/from\s+['"]react['"]/.test(text)) {
        hasReact = true;
        hasDom = true;
        stack.add('react');
      }
      if (/from\s+['"]three(?:\/[^'"]*)?['"]/.test(text)) {
        hasDom = true;
        stack.add('three');
      }
      if (/from\s+['"]express['"]/.test(text)) {
        hasNode = true;
        stack.add('express');
      }
      if (/\b(?:document\.|window\.|HTMLElement|HTMLCanvasElement|requestAnimationFrame|localStorage)\b/.test(text)) {
        hasDom = true;
        stack.add('browser');
      }
      if (NODE_USAGE_RE.test(text)) {
        hasNode = true;
        stack.add('node');
      }
    } catch {
      // ignore unreadable
    }
  }

  if (hasNode && hasDom) stack.add('fullstack');
  else if (hasNode) stack.add('node');
  else if (hasDom) stack.add('frontend');

  const hasMixedJs = jsFiles.length > 0;
  if (hasMixedJs) stack.add('mixed-js-ts');
  if (stack.size === 0) stack.add('typescript');

  return {
    stack: Array.from(stack),
    hasReact,
    hasDom,
    hasNode,
    hasMixedJs,
  };
}

export async function runTypeScriptCheckStage(
  options: TypeScriptCheckOptions
): Promise<TypeScriptStageResult> {
  const root = safeRealpath(options.projectPath);
  const started = performance.now();
  const dedupKey = `E_TYPESCRIPT::${root}::${options.tscBinaryPath ?? 'auto'}`;

  return withDedupAndConcurrencyLimit(dedupKey, async () => {
    const makeBase = (partial: Partial<TypeScriptStageResult>): TypeScriptStageResult => ({
      executed: false,
      ok: null,
      summary: '',
      issues: [],
      durationMs: Math.round(performance.now() - started),
      projectPath: root,
      runId: options.runId,
      mode: 'unavailable',
      usedTempConfig: false,
      tempConfigCleaned: true,
      tsconfigPreserved: true,
      detectedFiles: [],
      detectedTsFiles: [],
      detectedJsFiles: [],
      detectedStack: [],
      compilerPath: null,
      compilerVersion: null,
      sharedTypesReused: [],
      diagnostics: [],
      categories: {},
      failingFiles: [],
      exitCode: null,
      stdout: '',
      stderr: '',
      ...partial,
    });

    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      return makeBase({
        mode: 'unavailable',
        categories: { runtime_error: 1 },
        reason: 'El directorio del workspace no existe.',
        summary: 'TypeScript NOT_RUN: el workspace no existe.',
        issues: ['El directorio del workspace no existe.'],
      });
    }

    const allFiles = collectWorkspaceFilesSafe(root, 600);
    const tsFiles = allFiles.filter((f) => TS_SOURCE_EXT_RE.test(f));
    const jsFiles = allFiles.filter((f) => JS_SOURCE_EXT_RE.test(f));
    const tsconfigPath = path.join(root, 'tsconfig.json');
    const hasTsConfig = fs.existsSync(tsconfigPath);

    if (tsFiles.length === 0 && !hasTsConfig) {
      return makeBase({
        notApplicable: true,
        mode: 'not_applicable',
        detectedFiles: allFiles.filter((f) => JS_SOURCE_EXT_RE.test(f)),
        detectedJsFiles: jsFiles,
        detectedStack: jsFiles.length > 0 ? ['javascript'] : [],
        reason: 'Proyecto JavaScript puro o sin archivos TypeScript ni tsconfig.json.',
        summary: 'No aplicable: proyecto sin archivos TypeScript ni tsconfig.json.',
      });
    }

    const compiler = resolveTypeScriptCompiler(root, options.tscBinaryPath);
    if (!compiler) {
      const reason = 'Compilador TypeScript (tsc) no disponible en el workspace ni en el entorno host.';
      return makeBase({
        mode: 'unavailable',
        detectedFiles: [...tsFiles, ...jsFiles],
        detectedTsFiles: tsFiles,
        detectedJsFiles: jsFiles,
        categories: { compiler_unavailable: 1 },
        reason,
        summary: `TypeScript NOT_RUN: ${reason}`,
        issues: [reason],
      });
    }

    const pkg = readPackageJsonSafe(root);
    const aliases = loadAllProjectAliases(root);
    const stackInfo = detectProjectStackForTsConfig(root, tsFiles, jsFiles, pkg.data);
    const timeoutMs = Math.max(3_000, Math.min(90_000, options.timeoutMs ?? DEFAULT_TYPESCRIPT_TIMEOUT_MS));

    // -----------------------------------------------------------------------
    // MODE A: Project already has tsconfig.json — use verbatim, never modify
    // -----------------------------------------------------------------------
    if (hasTsConfig) {
      const hashBefore = sha256File(tsconfigPath);
      let rawCfg = '';
      try {
        rawCfg = fs.readFileSync(tsconfigPath, 'utf-8');
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return makeBase({
          executed: true,
          ok: false,
          mode: 'project_tsconfig',
          tsconfigPreserved: true,
          detectedFiles: [...tsFiles, ...jsFiles],
          detectedTsFiles: tsFiles,
          detectedJsFiles: jsFiles,
          detectedStack: stackInfo.stack,
          compilerPath: compiler.path,
          compilerVersion: compiler.version,
          categories: { config_error: 1 },
          diagnostics: [
            {
              file: 'tsconfig.json',
              line: null,
              column: null,
              code: 'CONFIG_READ',
              category: 'config_error',
              message: `No se pudo leer tsconfig.json: ${msg}`,
              raw: msg,
            },
          ],
          failingFiles: ['tsconfig.json'],
          summary: 'TypeScript falló: no se pudo leer tsconfig.json.',
          issues: [`No se pudo leer tsconfig.json: ${msg}`],
        });
      }

      const parsedCfg = parseJsoncLoose(rawCfg);
      if (!parsedCfg.ok) {
        const diag: TypeScriptDiagnosticEntry = {
          file: 'tsconfig.json',
          line: null,
          column: null,
          code: 'CONFIG_PARSE',
          category: 'config_error',
          message: `tsconfig.json inválido: ${parsedCfg.error}`,
          raw: parsedCfg.error,
        };
        return makeBase({
          executed: true,
          ok: false,
          mode: 'project_tsconfig',
          tsconfigPreserved: sha256File(tsconfigPath) === hashBefore,
          detectedFiles: [...tsFiles, ...jsFiles],
          detectedTsFiles: tsFiles,
          detectedJsFiles: jsFiles,
          detectedStack: stackInfo.stack,
          compilerPath: compiler.path,
          compilerVersion: compiler.version,
          categories: { config_error: 1 },
          diagnostics: [diag],
          failingFiles: ['tsconfig.json'],
          summary: `TypeScript falló: configuración inválida en tsconfig.json (${parsedCfg.error}).`,
          issues: [diag.message],
        });
      }

      const configsToCheck: string[] = [];
      const refs = parsedCfg.data.references;
      const filesArr = parsedCfg.data.files;
      if (Array.isArray(refs) && refs.length > 0 && Array.isArray(filesArr) && filesArr.length === 0) {
        for (const ref of refs) {
          if (ref && typeof ref === 'object' && typeof (ref as { path?: unknown }).path === 'string') {
            const refPathRaw = String((ref as { path: string }).path);
            const resolved = path.resolve(root, refPathRaw);
            const targetCfg = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
              ? path.join(resolved, 'tsconfig.json')
              : resolved;
            if (isInsideWorkspaceRoot(targetCfg, root) && fs.existsSync(targetCfg)) {
              configsToCheck.push(targetCfg);
            }
          }
        }
      }
      if (configsToCheck.length === 0) {
        configsToCheck.push(tsconfigPath);
      }

      const sandboxHome = createTempSandboxDir('minato-tsc-home-');
      let combinedStdout = '';
      let combinedStderr = '';
      let lastExitCode: number | null = 0;
      let anyTimedOut = false;
      let anyRuntimeError: string | undefined;
      let totalDurationMs = 0;
      const allDiagnostics: TypeScriptDiagnosticEntry[] = [];
      let modeASharedTypesReused: string[] = [];

      const hasWorkspaceNodeModules = fs.existsSync(path.join(root, 'node_modules'));
      const sharedModeA =
        !hasWorkspaceNodeModules && options.allowSharedTypes !== false
          ? resolveSharedHostTypesForTempConfig(root, pkg.data, stackInfo.hasNode)
          : { paths: {}, reused: [] };
      if (sharedModeA.reused.length > 0) {
        modeASharedTypesReused = sharedModeA.reused;
      }

      try {
        for (let idx = 0; idx < configsToCheck.length; idx++) {
          const cfgPath = configsToCheck[idx];
          let effectiveCfgPath = cfgPath;

          if (sharedModeA.reused.length > 0) {
            let cfgData: Record<string, unknown> = cfgPath === tsconfigPath ? parsedCfg.data : {};
            if (cfgPath !== tsconfigPath) {
              try {
                const subParsed = parseJsoncLoose(fs.readFileSync(cfgPath, 'utf-8'));
                if (subParsed.ok) cfgData = subParsed.data;
              } catch {
                cfgData = {};
              }
            }
            const userOpts =
              cfgData.compilerOptions && typeof cfgData.compilerOptions === 'object'
                ? (cfgData.compilerOptions as Record<string, unknown>)
                : {};
            const userBaseDir = path.resolve(
              path.dirname(cfgPath),
              typeof userOpts.baseUrl === 'string' && userOpts.baseUrl.trim() ? userOpts.baseUrl : '.'
            );
            const mergedPaths: Record<string, string[]> = { ...sharedModeA.paths };
            for (const rule of aliases) {
              if (rule.targets.length === 0) continue;
              const key = rule.isPrefix ? `${rule.find}*` : rule.find;
              if (!mergedPaths[key]) {
                mergedPaths[key] = rule.isPrefix ? rule.targets.map((t) => `${t}/*`) : rule.targets;
              }
            }
            if (userOpts.paths && typeof userOpts.paths === 'object') {
              for (const [pattern, rawTargets] of Object.entries(userOpts.paths as Record<string, unknown>)) {
                if (Array.isArray(rawTargets)) {
                  mergedPaths[pattern] = rawTargets.map((t) => path.resolve(userBaseDir, String(t)));
                }
              }
            }
            const extCompilerOptions: Record<string, unknown> = {
              skipLibCheck: true,
              paths: mergedPaths,
            };
            if (typeof userOpts.baseUrl === 'string' && userOpts.baseUrl.trim()) {
              extCompilerOptions.baseUrl = userBaseDir;
            }
            if (Array.isArray(userOpts.typeRoots)) {
              const resolvedUserRoots = userOpts.typeRoots.map((tr) =>
                path.resolve(path.dirname(cfgPath), String(tr))
              );
              extCompilerOptions.typeRoots = Array.from(
                new Set([...resolvedUserRoots, ...(sharedModeA.typeRoots || [])])
              );
            } else if (sharedModeA.typeRoots && sharedModeA.typeRoots.length > 0) {
              extCompilerOptions.typeRoots = sharedModeA.typeRoots;
            }
            if (Array.isArray(userOpts.types)) {
              extCompilerOptions.types = userOpts.types;
            } else if (sharedModeA.types && sharedModeA.types.length > 0) {
              extCompilerOptions.types = sharedModeA.types;
            }
            const extCfgPath = path.join(sandboxHome, `tsconfig.minato-extends-${idx}.json`);
            fs.writeFileSync(
              extCfgPath,
              JSON.stringify({ extends: cfgPath, compilerOptions: extCompilerOptions }, null, 2),
              'utf-8'
            );
            effectiveCfgPath = extCfgPath;
          }

          const res = await runIsolatedSubprocess(
            process.execPath,
            [compiler.path, '--noEmit', '-p', effectiveCfgPath, '--pretty', 'false'],
            {
              cwd: root,
              env: buildIsolatedStageEnv(sandboxHome),
              timeoutMs,
            }
          );
          totalDurationMs += res.durationMs;
          if (res.stdout) combinedStdout += (combinedStdout ? '\n' : '') + res.stdout;
          if (res.stderr) combinedStderr += (combinedStderr ? '\n' : '') + res.stderr;
          if (res.exitCode !== 0) lastExitCode = res.exitCode;
          if (res.timedOut) anyTimedOut = true;
          if (res.error && !anyRuntimeError) anyRuntimeError = res.error;
          allDiagnostics.push(...parseTscDiagnostics(`${res.stdout}\n${res.stderr}`, root, aliases));
        }
      } finally {
        cleanupTempDir(sandboxHome);
      }

      const hashAfter = sha256File(tsconfigPath);
      const tsconfigPreserved = hashBefore !== null && hashBefore === hashAfter;

      if (anyTimedOut || anyRuntimeError) {
        allDiagnostics.push({
          file: 'tsconfig.json',
          line: null,
          column: null,
          code: null,
          category: 'runtime_error',
          message: anyTimedOut
            ? `Tiempo de espera agotado (${Math.round(timeoutMs / 1000)}s) ejecutando TypeScript.`
            : anyRuntimeError || 'Error de ejecución del compilador TypeScript.',
          raw: anyRuntimeError || 'timeout',
        });
      }

      const ok = !anyTimedOut && !anyRuntimeError && lastExitCode === 0 && allDiagnostics.length === 0;
      const categories = countDiagnosticCategories(allDiagnostics);
      const failingFiles = Array.from(
        new Set(allDiagnostics.map((d) => d.file).filter((f) => f && f !== '<config>'))
      );
      const issues = allDiagnostics
        .slice(0, 20)
        .map((d) =>
          `${d.file}${d.line !== null ? `:${d.line}:${d.column ?? 1}` : ''} [${d.category}${d.code ? ` ${d.code}` : ''}] ${d.message}`
        );

      return makeBase({
        executed: true,
        ok,
        mode: 'project_tsconfig',
        usedTempConfig: false,
        tempConfigCleaned: !fs.existsSync(sandboxHome),
        tsconfigPreserved,
        detectedFiles: [...tsFiles, ...jsFiles],
        detectedTsFiles: tsFiles,
        detectedJsFiles: jsFiles,
        detectedStack: stackInfo.stack,
        compilerPath: compiler.path,
        compilerVersion: compiler.version,
        sharedTypesReused: modeASharedTypesReused,
        diagnostics: allDiagnostics,
        categories,
        failingFiles,
        exitCode: lastExitCode,
        stdout: sanitizeOutput(combinedStdout),
        stderr: sanitizeOutput(combinedStderr),
        durationMs: totalDurationMs,
        summary: ok
          ? `TypeScript sin errores (tsconfig.json del proyecto, tsc ${compiler.version || 'local'}, ${totalDurationMs}ms).`
          : `TypeScript reportó ${allDiagnostics.length || 1} problema(s) con tsconfig.json (exit=${lastExitCode ?? 'null'}).`,
        issues: ok ? [] : issues.length > 0 ? issues : [`TypeScript falló (exit=${lastExitCode ?? 'null'}).`],
      });
    }

    // -----------------------------------------------------------------------
    // MODE B: No tsconfig.json — create temporary diagnostic config in tmpdir
    // -----------------------------------------------------------------------
    const tempDir = createTempSandboxDir('minato-tsc-');
    const tempConfigPath = path.join(tempDir, 'tsconfig.minato.json');
    let tempConfigCleaned = false;

    try {
      const pathsMap: Record<string, string[]> = {};

      // Mirror project aliases (from vite.config.*, package.json#imports, etc.)
      for (const rule of aliases) {
        if (rule.targets.length === 0) continue;
        if (rule.isPrefix) {
          pathsMap[`${rule.find}*`] = rule.targets.map((t) => `${t}/*`);
        } else {
          pathsMap[rule.find] = rule.targets;
        }
      }

      // Optionally reuse compatible read-only host types for declared packages missing in workspace
      let sharedTypesReused: string[] = [];
      let typeRoots: string[] | undefined;
      let types: string[] | undefined;

      if (options.allowSharedTypes !== false) {
        const shared = resolveSharedHostTypesForTempConfig(root, pkg.data, stackInfo.hasNode);
        for (const [k, v] of Object.entries(shared.paths)) {
          if (!pathsMap[k]) pathsMap[k] = v;
        }
        sharedTypesReused = shared.reused;
        typeRoots = shared.typeRoots;
        types = shared.types;
      }

      const absTsFiles = tsFiles
        .map((rel) => assertSafeWorkspaceRelativeFile(rel, root))
        .filter((res): res is { ok: true; rel: string; abs: string } => res.ok)
        .map((res) => res.abs);

      const compilerOptions: Record<string, unknown> = {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        lib: stackInfo.hasDom ? ['ES2022', 'DOM', 'DOM.Iterable'] : ['ES2022'],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        isolatedModules: true,
        esModuleInterop: true,
        allowSyntheticDefaultImports: true,
        resolveJsonModule: true,
        allowImportingTsExtensions: true,
        allowJs: stackInfo.hasMixedJs,
        checkJs: false,
      };

      if (stackInfo.hasReact) {
        compilerOptions.jsx = 'react-jsx';
      }
      if (Object.keys(pathsMap).length > 0) {
        compilerOptions.paths = pathsMap;
      }
      if (typeRoots && typeRoots.length > 0) {
        compilerOptions.typeRoots = typeRoots;
      }
      if (types && types.length > 0) {
        compilerOptions.types = types;
      }

      const tempTsConfig = {
        compilerOptions,
        files: absTsFiles,
      };

      fs.writeFileSync(tempConfigPath, JSON.stringify(tempTsConfig, null, 2), 'utf-8');

      const res = await runIsolatedSubprocess(
        process.execPath,
        [compiler.path, '--noEmit', '-p', tempConfigPath, '--pretty', 'false'],
        {
          cwd: root,
          env: buildIsolatedStageEnv(tempDir),
          timeoutMs,
        }
      );

      const diagnostics = parseTscDiagnostics(`${res.stdout}\n${res.stderr}`, root, aliases);
      if (res.timedOut || res.error) {
        diagnostics.push({
          file: 'tsconfig.json',
          line: null,
          column: null,
          code: null,
          category: 'runtime_error',
          message: res.timedOut
            ? `Tiempo de espera agotado (${Math.round(timeoutMs / 1000)}s) ejecutando TypeScript.`
            : res.error || 'Error de ejecución del compilador TypeScript.',
          raw: res.error || 'timeout',
        });
      }

      const ok = !res.timedOut && !res.error && res.exitCode === 0 && diagnostics.length === 0;
      const categories = countDiagnosticCategories(diagnostics);
      const failingFiles = Array.from(
        new Set(diagnostics.map((d) => d.file).filter((f) => f && f !== '<config>'))
      );
      const issues = diagnostics
        .slice(0, 20)
        .map((d) =>
          `${d.file}${d.line !== null ? `:${d.line}:${d.column ?? 1}` : ''} [${d.category}${d.code ? ` ${d.code}` : ''}] ${d.message}`
        );

      return makeBase({
        executed: true,
        ok,
        mode: 'temp_config',
        usedTempConfig: true,
        tempConfigCleaned: true,
        tsconfigPreserved: true,
        detectedFiles: [...tsFiles, ...jsFiles],
        detectedTsFiles: tsFiles,
        detectedJsFiles: jsFiles,
        detectedStack: stackInfo.stack,
        compilerPath: compiler.path,
        compilerVersion: compiler.version,
        sharedTypesReused,
        diagnostics,
        categories,
        failingFiles,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        durationMs: res.durationMs,
        summary: ok
          ? `TypeScript sin errores (config temporal limpia, stack: ${stackInfo.stack.join('+')}, tsc ${compiler.version || 'host'}, ${res.durationMs}ms).`
          : `TypeScript reportó ${diagnostics.length || 1} problema(s) con config temporal (exit=${res.exitCode ?? 'null'}).`,
        issues: ok ? [] : issues.length > 0 ? issues : [`TypeScript falló (exit=${res.exitCode ?? 'null'}).`],
      });
    } finally {
      cleanupTempDir(tempDir);
      tempConfigCleaned = !fs.existsSync(tempDir);
      // tempConfigCleaned is guaranteed false only if OS refused deletion
      void tempConfigCleaned;
    }
  });
}

