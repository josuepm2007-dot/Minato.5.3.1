import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyPatch as applyUnifiedDiffPatch } from 'diff';
import { redactSecrets } from '../cryptoVault.ts';
import {
  extractExportedSymbols,
  verifyCrossModuleCompatibility,
} from './incrementalBuilder.ts';

export type IncrementalRepairOutcome =
  | 'applied_verified'
  | 'applied_pending_tests'
  | 'blocked_protected_file'
  | 'blocked_scope_violation'
  | 'rolled_back_regression'
  | 'rollback_incomplete'
  | 'rejected_no_valid_changes';

export interface RollbackSnapshotInput {
  relPath: string;
  existed: boolean;
  originalContent: string;
}

export interface RollbackFileResult {
  relPath: string;
  kind: 'modified' | 'created';
  verified: boolean;
  expectedSha256?: string;
  actualSha256?: string;
  deleted?: boolean;
  reason?: string;
}

export interface RollbackVerificationReport {
  allVerified: boolean;
  totalFiles: number;
  verifiedCount: number;
  failedFiles: string[];
  results: RollbackFileResult[];
}

export interface ProtectedPathCheck {
  blocked: boolean;
  reason?: string;
}

export interface PublicInterfaceDiff {
  file: string;
  removedExports: string[];
  addedExports: string[];
}

export interface ErrorDiffSummary {
  preExistingErrors: Array<{ file: string; message: string }>;
  newlyIntroducedErrors: Array<{ file: string; message: string }>;
  resolvedErrors: Array<{ file: string; message: string }>;
}

export interface IncrementalRepairRecord {
  id: string;
  ownerUid: string;
  incidentId?: string;
  projectPath: string;
  timestamp: string;
  originalError: string;
  rootCause: string;
  modifiedFiles: string[];
  blockedFiles: Array<{ path: string; reason: string }>;
  changesSummary: string;
  dependenciesChecked: {
    ok: boolean;
    checkedLinks: number;
    issues: Array<{ fromFile: string; importSpecifier: string; reason: string }>;
    missingDependencies: Array<{ fromFile: string; packageName: string }>;
    status?: 'ok' | 'failed' | 'skipped' | 'unavailable';
    error?: string;
  };
  publicInterfaceChanges: PublicInterfaceDiff[];
  errorDiff: ErrorDiffSummary;
  testsExecuted: {
    executed: boolean;
    ok: boolean | null;
    summary: string;
  };
  rollbackVerified: boolean;
  rollbackDetails?: RollbackVerificationReport;
  result: IncrementalRepairOutcome;
  risks: string[];
}

const PROTECTED_BASENAME_PATTERNS: Array<{ rx: RegExp; reason: string }> = [
  { rx: /^\.env(\..+)?$/i, reason: 'Archivo de variables de entorno/secretos protegido.' },
  { rx: /^firestore\.rules$/i, reason: 'Reglas de seguridad de Firestore protegidas.' },
  { rx: /^storage\.rules$/i, reason: 'Reglas de seguridad de Storage protegidas.' },
  { rx: /^firebase-applet-config\.json$/i, reason: 'Configuración base de Firebase protegida.' },
  { rx: /^firebase\.json$/i, reason: 'Configuración de despliegue de Firebase protegida.' },
  { rx: /^\.firebaserc$/i, reason: 'Referencia de proyecto Firebase protegida.' },
  { rx: /^metadata\.json$/i, reason: 'Metadatos de aplicación protegidos.' },
  { rx: /\.(pem|key|p12|pfx|keystore|jks)$/i, reason: 'Clave privada o certificado protegido.' },
  { rx: /^id_(rsa|ed25519|ecdsa)(\.pub)?$/i, reason: 'Clave SSH protegida.' },
  { rx: /(credential|secret|zero-knowledge|zk-vault|vault-store|providers\.json|tokens\.json)/i, reason: 'Almacén de credenciales o bóveda protegida.' },
  { rx: /^wrangler\.toml$/i, reason: 'Configuración de Cloudflare Worker protegida.' },
  { rx: /^(?:cloudflare|server\/persistence)\//i, reason: 'Infraestructura de respaldo y persistencia protegida.' },
];

const PROTECTED_DIR_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.minato-audit-baseline',
  'dist',
]);

export function checkProtectedRepairPath(
  relPath: string,
  projectRoot?: string
): ProtectedPathCheck {
  const raw = String(relPath || '').trim().replace(/\\/g, '/');
  if (!raw) {
    return { blocked: true, reason: 'Ruta vacía no permitida.' };
  }
  if (raw.includes('\0')) {
    return { blocked: true, reason: 'Carácter nulo detectado en la ruta.' };
  }
  if (path.isAbsolute(raw) && projectRoot) {
    const resolvedRoot = path.resolve(projectRoot);
    const resolvedTarget = path.resolve(raw);
    if (
      resolvedTarget !== resolvedRoot &&
      !resolvedTarget.startsWith(resolvedRoot + path.sep)
    ) {
      return { blocked: true, reason: 'La ruta escapa del directorio del proyecto autorizado.' };
    }
  }
  const normalized = path.posix.normalize(raw.replace(/^\/+/, ''));
  if (normalized.startsWith('..') || normalized.includes('/../')) {
    return { blocked: true, reason: 'Intento de path traversal bloqueado.' };
  }
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    if (PROTECTED_DIR_SEGMENTS.has(seg)) {
      return { blocked: true, reason: `Directorio protegido no modificable: ${seg}` };
    }
  }
  const baseName = segments[segments.length - 1] || normalized;
  for (const rule of PROTECTED_BASENAME_PATTERNS) {
    if (rule.rx.test(baseName) || rule.rx.test(normalized)) {
      return { blocked: true, reason: rule.reason };
    }
  }
  return { blocked: false };
}

export function detectPublicInterfaceChanges(
  proposals: Array<{ path: string; originalContent: string; newContent: string; existed: boolean }>
): PublicInterfaceDiff[] {
  const diffs: PublicInterfaceDiff[] = [];
  for (const p of proposals) {
    if (!p.existed || !/\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(p.path)) continue;
    const before = new Set(extractExportedSymbols(p.originalContent));
    const after = new Set(extractExportedSymbols(p.newContent));
    const removedExports = Array.from(before).filter((sym) => !after.has(sym));
    const addedExports = Array.from(after).filter((sym) => !before.has(sym));
    if (removedExports.length > 0 || addedExports.length > 0) {
      diffs.push({
        file: p.path,
        removedExports,
        addedExports,
      });
    }
  }
  return diffs;
}

export function diffDiagnosticErrors(
  beforeReports: Array<{ file: string; issues: Array<{ severity: string; line: number; message: string }> }>,
  afterReports: Array<{ file: string; issues: Array<{ severity: string; line: number; message: string }> }>
): ErrorDiffSummary {
  const flatten = (
    reports: Array<{ file: string; issues: Array<{ severity: string; line: number; message: string }> }>
  ) => {
    const map = new Map<string, { file: string; message: string }>();
    for (const r of reports) {
      for (const issue of r.issues) {
        if (issue.severity !== 'error') continue;
        const cleanMsg = redactSecrets(String(issue.message || '').trim());
        const key = `${r.file}::${cleanMsg}`;
        map.set(key, { file: r.file, message: cleanMsg });
      }
    }
    return map;
  };

  const beforeMap = flatten(beforeReports);
  const afterMap = flatten(afterReports);

  const preExistingErrors: Array<{ file: string; message: string }> = [];
  const newlyIntroducedErrors: Array<{ file: string; message: string }> = [];
  const resolvedErrors: Array<{ file: string; message: string }> = [];

  for (const [key, item] of beforeMap.entries()) {
    if (afterMap.has(key)) {
      preExistingErrors.push(item);
    } else {
      resolvedErrors.push(item);
    }
  }
  for (const [key, item] of afterMap.entries()) {
    if (!beforeMap.has(key)) {
      newlyIntroducedErrors.push(item);
    }
  }

  return { preExistingErrors, newlyIntroducedErrors, resolvedErrors };
}

export function evaluateMinimalScope(
  proposals: Array<{ path: string; existed: boolean; originalContent: string; newContent: string }>,
  projectRoot?: string,
  allowedHintFiles?: string[]
): {
  allowed: Array<{ path: string; existed: boolean; originalContent: string; newContent: string }>;
  blocked: Array<{ path: string; reason: string }>;
  risks: string[];
} {
  const allowed: Array<{ path: string; existed: boolean; originalContent: string; newContent: string }> = [];
  const blocked: Array<{ path: string; reason: string }> = [];
  const risks: string[] = [];

  const hints = new Set((allowedHintFiles || []).map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '')));

  for (const prop of proposals) {
    const guard = checkProtectedRepairPath(prop.path, projectRoot);
    if (guard.blocked) {
      blocked.push({ path: prop.path, reason: guard.reason || 'Ruta protegida.' });
      continue;
    }
    if (prop.existed && prop.originalContent === prop.newContent) {
      continue;
    }
    allowed.push(prop);
    if (hints.size > 0) {
      const norm = prop.path.replace(/\\/g, '/').replace(/^\.\//, '');
      if (!hints.has(norm)) {
        risks.push(`Archivo adicional fuera de la pista inicial: ${norm}.`);
      }
    }
  }

  const ifaceChanges = detectPublicInterfaceChanges(allowed);
  for (const ch of ifaceChanges) {
    if (ch.removedExports.length > 0) {
      risks.push(
        `Cambio de interfaz pública en ${ch.file}: export(s) eliminado(s) [${ch.removedExports.join(', ')}].`
      );
    }
  }

  if (allowed.length > 8) {
    risks.push(
      `Alcance amplio (${allowed.length} archivos). Verifica que todas las modificaciones sean estrictamente necesarias.`
    );
  }

  return { allowed, blocked, risks };
}

export interface RollbackOperations {
  exists: (relPath: string) => boolean;
  readFile: (relPath: string) => string | Buffer;
  restoreFile: (relPath: string, content: string) => void;
  deleteFile: (relPath: string) => void;
}

function sha256Hex(content: string | Buffer): string {
  return crypto
    .createHash('sha256')
    .update(content)
    .digest('hex');
}

/**
 * Executes rollback for modified and newly created files and verifies each file individually:
 * - Modified files must match the original content's SHA-256 hash after restoration.
 * - Created files must no longer exist on disk after deletion.
 */
export function executeVerifiedRollback(
  snapshots: RollbackSnapshotInput[],
  ops: RollbackOperations
): RollbackVerificationReport {
  const results: RollbackFileResult[] = [];

  for (const snap of snapshots) {
    if (!snap.existed) {
      try {
        if (ops.exists(snap.relPath)) {
          ops.deleteFile(snap.relPath);
        }
        const stillExists = ops.exists(snap.relPath);
        results.push({
          relPath: snap.relPath,
          kind: 'created',
          verified: !stillExists,
          deleted: !stillExists,
          reason: stillExists
            ? 'El archivo creado aún existe tras el intento de eliminación.'
            : 'Archivo creado eliminado y verificado.',
        });
      } catch (err: unknown) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        results.push({
          relPath: snap.relPath,
          kind: 'created',
          verified: false,
          deleted: false,
          reason: `Error al eliminar archivo creado: ${msg}`,
        });
      }
      continue;
    }

    const expectedSha256 = sha256Hex(Buffer.from(snap.originalContent, 'utf-8'));
    try {
      ops.restoreFile(snap.relPath, snap.originalContent);
      const restored = ops.readFile(snap.relPath);
      const restoredBuf = Buffer.isBuffer(restored) ? restored : Buffer.from(restored, 'utf-8');
      const actualSha256 = sha256Hex(restoredBuf);
      const verified = actualSha256 === expectedSha256;
      results.push({
        relPath: snap.relPath,
        kind: 'modified',
        verified,
        expectedSha256,
        actualSha256,
        reason: verified
          ? 'Restaurado y verificado por SHA-256.'
          : `Discrepancia SHA-256: esperado ${expectedSha256.slice(0, 12)}, actual ${actualSha256.slice(0, 12)}.`,
      });
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      results.push({
        relPath: snap.relPath,
        kind: 'modified',
        verified: false,
        expectedSha256,
        reason: `Error al restaurar/verificar archivo modificado: ${msg}`,
      });
    }
  }

  const failedFiles = results.filter((r) => !r.verified).map((r) => r.relPath);
  const verifiedCount = results.filter((r) => r.verified).length;
  return {
    allVerified: snapshots.length > 0 && failedFiles.length === 0,
    totalFiles: snapshots.length,
    verifiedCount,
    failedFiles,
    results,
  };
}

export function checkAffectedModuleDependencies(
  projectRoot: string,
  modifiedFiles: string[],
  verifier: typeof verifyCrossModuleCompatibility = verifyCrossModuleCompatibility
): IncrementalRepairRecord['dependenciesChecked'] {
  if (!projectRoot || modifiedFiles.length === 0 || !fs.existsSync(projectRoot)) {
    return {
      ok: true,
      checkedLinks: 0,
      issues: [],
      missingDependencies: [],
      status: 'skipped',
    };
  }
  try {
    const result = verifier(projectRoot, modifiedFiles);
    return {
      ...result,
      status: result.ok ? 'ok' : 'failed',
    };
  } catch (err: unknown) {
    const safeError = redactSecrets(err instanceof Error ? err.message : String(err));
    return {
      ok: false,
      checkedLinks: 0,
      issues: [
        {
          fromFile: modifiedFiles[0] || projectRoot,
          importSpecifier: '*',
          reason: `No se pudo verificar dependencias: ${safeError}`,
        },
      ],
      missingDependencies: [],
      status: 'failed',
      error: safeError,
    };
  }
}

export class IncrementalRepairLedger {
  private readonly filePath: string;
  private records: IncrementalRepairRecord[] = [];
  private readonly maxRecords = 250;

  constructor(dataRoot: string) {
    const dir = path.join(dataRoot, 'repair');
    fs.mkdirSync(dir, { recursive: true });
    this.filePath = path.join(dir, 'incremental-repair-ledger.json');
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
      if (Array.isArray(raw)) {
        this.records = raw.filter(
          (r): r is IncrementalRepairRecord => Boolean(r && typeof r.id === 'string' && typeof r.ownerUid === 'string')
        );
      }
    } catch {
      this.records = [];
    }
  }

  private persist(): void {
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.records, null, 2), 'utf-8');
    fs.renameSync(tmp, this.filePath);
  }

  record(input: Omit<IncrementalRepairRecord, 'id' | 'timestamp'>): IncrementalRepairRecord {
    const cleanOwner = String(input.ownerUid || 'local').trim() || 'local';
    const entry: IncrementalRepairRecord = {
      ...input,
      id: `inc-rep-${crypto.randomUUID().slice(0, 10)}`,
      timestamp: new Date().toISOString(),
      ownerUid: cleanOwner,
      originalError: redactSecrets(String(input.originalError || '')).slice(0, 1500),
      rootCause: redactSecrets(String(input.rootCause || '')).slice(0, 1500),
      changesSummary: redactSecrets(String(input.changesSummary || '')).slice(0, 1200),
      risks: (input.risks || []).map((r) => redactSecrets(String(r)).slice(0, 400)),
      testsExecuted: {
        ...input.testsExecuted,
        summary: redactSecrets(String(input.testsExecuted?.summary || '')).slice(0, 600),
      },
    };
    this.records.unshift(entry);
    if (this.records.length > this.maxRecords) {
      this.records = this.records.slice(0, this.maxRecords);
    }
    this.persist();
    return entry;
  }

  listByOwner(ownerUid: string, limit = 50, projectPath?: string): IncrementalRepairRecord[] {
    const cleanOwner = String(ownerUid || 'local').trim() || 'local';
    const normProject = projectPath ? path.resolve(projectPath) : '';
    return this.records
      .filter((r) => {
        if (r.ownerUid !== cleanOwner) return false;
        if (normProject && path.resolve(r.projectPath || '') !== normProject) return false;
        return true;
      })
      .slice(0, Math.max(1, Math.min(200, limit)));
  }

  getById(id: string, ownerUid: string): IncrementalRepairRecord | null {
    const cleanOwner = String(ownerUid || 'local').trim() || 'local';
    const found = this.records.find((r) => r.id === id && r.ownerUid === cleanOwner);
    return found || null;
  }
}

// ---------------------------------------------------------------------------
// INCREMENTAL_REPAIR_MODE Engine (Detection, Localization, Patching & Guards)
// ---------------------------------------------------------------------------

export type IncrementalScope = 'single_file' | 'multi_file' | 'architectural';

export interface IncrementalEditBlock {
  search: string;
  replace: string;
}

export interface IncrementalRepairModeDecision {
  enabled: boolean;
  scope: IncrementalScope;
  reason: string;
  isExplicitRebuildFromScratch: boolean;
}

export interface LocalizedFileHit {
  path: string;
  score: number;
  reasons: string[];
  role: 'target' | 'dependency' | 'caller';
  snippet: string;
  lineCount: number;
}

export interface WorkspaceLocalizationResult {
  projectPath: string;
  tree: string[];
  targetFiles: string[];
  dependencyFiles: string[];
  hits: LocalizedFileHit[];
  estimatedScope: IncrementalScope;
  summary: string;
}

const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  '.minato-worktrees',
  '.minato-audit-baseline',
  'coverage',
  '__pycache__',
]);

const BILINGUAL_REPAIR_SYNONYMS: Array<[RegExp, string[]]> = [
  [/\b(eliminar|elimina|borrar|borra|quitar|quita|suprimir|delete|remove|trash)\b/i, ['delete', 'remove', 'eliminar', 'borrar', 'trash', 'handledelete', 'ondelete', 'removetask', 'deletetask']],
  [/\b(guardar|guarda|grabar|salva|save|submit|persist|actualizar|update)\b/i, ['save', 'submit', 'update', 'persist', 'guardar', 'handlesave', 'onsubmit', 'onsave']],
  [/\b(crear|crea|agregar|agrega|añadir|añade|nuevo|nueva|add|create)\b/i, ['add', 'create', 'insert', 'handleadd', 'handlecreate', 'oncreate']],
  [/\b(tarea|tareas|task|tasks|todo|todos)\b/i, ['task', 'tasks', 'todo', 'todos', 'tarea', 'tareas']],
  [/\b(bot[oó]n|botones|button|btn|clic|click)\b/i, ['button', 'onclick', 'btn', 'submit', 'handler']],
  [/\b(sidebar|barra\s+lateral|men[uú]\s+lateral|drawer|nav|navegaci[oó]n)\b/i, ['sidebar', 'aside', 'nav', 'navbar', 'drawer', 'menu', 'navigation']],
  [/\b(dise[ñn]o|estilo|estilos|css|layout|responsive|tema|color|interfaz)\b/i, ['css', 'style', 'styles', 'className', 'tailwind', 'layout', 'theme', 'sidebar']],
  [/\b(login|sesi[oó]n|auth|autenticaci[oó]n|usuario|password|contrase[ñn]a)\b/i, ['login', 'auth', 'signin', 'signup', 'user', 'password', 'session', 'token']],
  [/\b(dashboard|tablero|panel|m[eé]tricas|gr[aá]fica|chart)\b/i, ['dashboard', 'panel', 'metrics', 'chart', 'kpi']],
  [/\b(formulario|form|input|campo|validaci[oó]n)\b/i, ['form', 'input', 'field', 'validate', 'validation', 'onsubmit', 'onchange']],
  [/\b(ruta|route|endpoint|api|servidor|server|controlador|servicio|service)\b/i, ['route', 'router', 'endpoint', 'api', 'server', 'controller', 'service', 'fetch']],
];

export function detectIncrementalRepairMode(params: {
  instruction: string;
  operationIntent?: 'new_project' | 'update_project' | 'unselected';
  hasExistingWorkspaceFiles?: boolean;
  workspaceFileCount?: number;
  workspaceFiles?: string[];
  allowWorkspaceWrite?: boolean;
}): IncrementalRepairModeDecision {
  const clean = String(params.instruction || '').trim();
  const lower = clean.toLowerCase();
  const hasFiles = Boolean(params.hasExistingWorkspaceFiles) && (params.workspaceFileCount ?? 0) > 0;

  if (!hasFiles || params.operationIntent === 'new_project') {
    return {
      enabled: false,
      scope: 'architectural',
      reason: 'Proyecto nuevo o workspace vacío sin código previo.',
      isExplicitRebuildFromScratch: false,
    };
  }

  const boilerplateOnlyRx =
    /^(?:package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|tsconfig\.json|project\.json|readme\.md|\.gitignore|\.env\.example|eslint\.config\.[a-z]+|\.eslintrc(?:\.[a-z]+)?|vitest\.config\.[a-z]+)$/i;
  const nonBoilerplateFiles = Array.isArray(params.workspaceFiles)
    ? params.workspaceFiles.filter((f) => !boilerplateOnlyRx.test(path.posix.basename(String(f || '').replace(/\\/g, '/'))))
    : null;
  const isGreenfieldPrompt =
    /^\s*(?:construye|crea|genera|desarrolla|programa|dise[ñn]a(?:\s+y\s+construye)?|haz|build|create|develop|generate|make)\s+(?:una?|un|an?|the)\s+(?:aplicaci[oó]n|app|landing\s+page|sistema|plataforma|sitio|p[aá]gina|web|dashboard|api|proyecto|herramienta|counter|contador)\b/i.test(
      lower
    ) &&
    !/\b(?:corrige|arregla|repara|soluciona|modifica|actualiza|cambia|ajusta|no\s+funciona|no\s+responde|no\s+guarda|no\s+elimina|error(?:es)?|falla|bug|roto|fix|repair|debug|modify|update|patch)\b/i.test(
      lower
    );
  if (
    params.operationIntent !== 'update_project' &&
    (isGreenfieldPrompt ||
      (nonBoilerplateFiles !== null &&
        nonBoilerplateFiles.length === 0 &&
        /^\s*(?:construye|crea|genera|desarrolla|programa|dise[ñn]a|haz|build|create|develop|generate|make)\b/i.test(
          lower
        ) &&
        !/\b(?:corrige|arregla|repara|soluciona|modifica|actualiza|cambia|error|falla|bug|roto|no\s+funciona|no\s+responde|fix|repair|debug|modify|update)\b/i.test(
          lower
        )))
  ) {
    return {
      enabled: false,
      scope: 'architectural',
      reason: 'Solicitud explícita de creación de aplicación nueva (sin intención update_project ni solicitud de reparación).',
      isExplicitRebuildFromScratch: false,
    };
  }

  const explicitRebuildFromScratch =
    /\b(desde\s+cero|borra\s+todo\s+y\s+reconstruye|reconstruye\s+desde\s+cero|rehaz\s+todo\s+desde\s+cero|rewrite\s+from\s+scratch|start\s+over\s+from\s+scratch)\b/i.test(
      lower
    );

  if (explicitRebuildFromScratch && params.operationIntent !== 'update_project') {
    return {
      enabled: false,
      scope: 'architectural',
      reason: 'El usuario solicitó explícitamente reconstruir desde cero.',
      isExplicitRebuildFromScratch: true,
    };
  }

  const explicitFileMatches = Array.from(
    new Set(
      clean.match(
        /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|css|scss|html|json|py)\b/gi
      ) || []
    )
  );

  const architecturalRx =
    /\b(arquitectura|reestructura(?:r)?\s+(?:todo|el\s+proyecto)|migra(?:r)?\s+(?:a|de|hacia)|cambia(?:r)?\s+el\s+framework|microservicios|multi-?tenant|redise[ñn]a(?:r)?\s+la\s+arquitectura)\b/i;

  const multiFileSignals =
    explicitFileMatches.length >= 2 ||
    /\b(frontend\s+y\s+backend|backend\s+y\s+frontend|cliente\s+y\s+servidor|servicio\s+y\s+componente|api\s+y\s+ui|base\s+de\s+datos\s+y\s+api|varios\s+archivos|todos\s+los\s+componentes|flujo\s+completo|end[\s-]to[\s-]end|dependencias\s+entre)\b/i.test(
      lower
    );

  let scope: IncrementalScope = 'single_file';
  if (architecturalRx.test(lower)) {
    scope = 'architectural';
  } else if (multiFileSignals) {
    scope = 'multi_file';
  }

  return {
    enabled: true,
    scope,
    reason:
      params.operationIntent === 'update_project'
        ? `INCREMENTAL_REPAIR_MODE activo (${scope}) sobre proyecto existente con ${params.workspaceFileCount} archivo(s).`
        : `INCREMENTAL_REPAIR_MODE inferido (${scope}) al operar sobre workspace existente (${params.workspaceFileCount} archivos).`,
    isExplicitRebuildFromScratch: explicitRebuildFromScratch,
  };
}

function listScannableFiles(projectPath: string, maxFiles = 260): string[] {
  const results: string[] = [];
  const walk = (dir: string, relBase: string) => {
    if (results.length >= maxFiles) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      if (SKIP_SCAN_DIRS.has(ent.name)) continue;
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs, rel);
      } else if (ent.isFile()) {
        results.push(rel);
      }
    }
  };
  walk(projectPath, '');
  return results;
}

function resolveRelativeImportInList(
  fromRel: string,
  specifier: string,
  knownSet: Set<string>
): string | null {
  if (!specifier.startsWith('.')) return null;
  const fromDir = path.posix.dirname(fromRel);
  const raw = path.posix.normalize(fromDir === '.' ? specifier : `${fromDir}/${specifier}`);
  const candidates = [
    raw,
    `${raw}.ts`,
    `${raw}.tsx`,
    `${raw}.js`,
    `${raw}.jsx`,
    `${raw}.mts`,
    `${raw}.mjs`,
    `${raw}/index.ts`,
    `${raw}/index.tsx`,
    `${raw}/index.js`,
    `${raw}/index.jsx`,
  ];
  const stripped = raw.replace(/\.(js|jsx|mjs|cjs)$/i, '');
  if (stripped !== raw) {
    candidates.push(`${stripped}.ts`, `${stripped}.tsx`);
  }
  for (const c of candidates) {
    if (knownSet.has(c)) return c;
  }
  return null;
}

function buildFocusedLineSnippet(
  relPath: string,
  content: string,
  searchTerms: string[],
  maxLines = 120,
  maxChars = 2600
): string {
  const fmt = (idx: number, line: string): string => {
    const clean = line.length > 260 ? `${line.slice(0, 257)}...` : line;
    return `${idx + 1}: ${clean}`;
  };
  const lines = content.split(/\r?\n/);
  if (lines.length <= maxLines && content.length <= maxChars) {
    return lines.map((l, idx) => fmt(idx, l)).join('\n');
  }
  const hitLineIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const low = lines[i].toLowerCase();
    if (searchTerms.some((t) => t.length >= 3 && low.includes(t))) {
      hitLineIndices.push(i);
    }
  }
  if (hitLineIndices.length === 0) {
    const head = lines.slice(0, 60).map((l, idx) => fmt(idx, l)).join('\n');
    return head.slice(0, maxChars);
  }
  const included = new Set<number>();
  for (const center of hitLineIndices.slice(0, 8)) {
    const start = Math.max(0, center - 12);
    const end = Math.min(lines.length - 1, center + 16);
    for (let i = start; i <= end; i++) included.add(i);
  }
  // Always include top imports (first 20 lines) for symbol/type awareness
  for (let i = 0; i < Math.min(20, lines.length); i++) included.add(i);

  const sorted = Array.from(included).sort((a, b) => a - b);
  const out: string[] = [];
  let prev = -1;
  for (const idx of sorted) {
    if (prev !== -1 && idx > prev + 1) {
      out.push(`... (${idx - prev - 1} líneas sin cambios en ${relPath}) ...`);
    }
    out.push(fmt(idx, lines[idx]));
    prev = idx;
  }
  return out.join('\n').slice(0, maxChars);
}

export function localizeAffectedFiles(
  projectPath: string,
  instruction: string,
  options?: {
    errorOutput?: string;
    maxTargetFiles?: number;
    maxTotalFiles?: number;
  }
): WorkspaceLocalizationResult {
  const maxTargets = Math.max(1, Math.min(6, options?.maxTargetFiles ?? 4));
  const maxTotal = Math.max(maxTargets, Math.min(8, options?.maxTotalFiles ?? 6));
  const combinedPrompt = `${instruction || ''}\n${options?.errorOutput || ''}`;
  const lowerCombined = combinedPrompt.toLowerCase();

  if (!projectPath || !fs.existsSync(projectPath)) {
    return {
      projectPath,
      tree: [],
      targetFiles: [],
      dependencyFiles: [],
      hits: [],
      estimatedScope: 'single_file',
      summary: 'Workspace inexistente para localización.',
    };
  }

  const allFiles = listScannableFiles(projectPath, 260);
  const codeFiles = allFiles.filter(
    (f) =>
      /\.(ts|tsx|js|jsx|mts|mjs|cjs|css|scss|html|json|py)$/i.test(f) &&
      !/package-lock\.json|yarn\.lock|pnpm-lock\.yaml/i.test(f)
  );
  const codeSet = new Set(codeFiles);

  // Extract explicit paths mentioned in prompt or error diagnostics
  const explicitPaths = new Set<string>();
  const pathMatches =
    combinedPrompt.match(
      /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mts|mjs|cjs|css|scss|html|json|py)\b/gi
    ) || [];
  for (const rawM of pathMatches) {
    const cleanM = rawM.replace(/\\/g, '/').replace(/^\.\//, '');
    for (const f of codeFiles) {
      if (f === cleanM || f.endsWith(`/${cleanM}`) || f.toLowerCase() === cleanM.toLowerCase()) {
        explicitPaths.add(f);
      }
    }
  }

  const rawTokens = Array.from(
    new Set(
      (lowerCombined.normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9_.-]{3,}/g) || [])
        .filter(
          (t) =>
            ![
              'que', 'con', 'para', 'una', 'uno', 'los', 'las', 'del', 'este', 'esta',
              'ahora', 'tambien', 'corrige', 'arregla', 'repara', 'modifica', 'proyecto',
              'archivo', 'error', 'funciona', 'button', 'como', 'cuando', 'sobre', 'from',
              'the', 'and', 'with', 'this', 'that', 'fix', 'bug', 'texto', 'text',
              'src', 'components', 'utils', 'services', 'pages', 'app', 'lib', 'server',
              'hooks', 'types', 'styles', 'assets', 'public', 'dist', 'tests', 'test',
              'tsx', 'jsx', 'css', 'scss', 'json', 'html',
            ].includes(t)
        )
    )
  );
  const expandedTokens = new Set<string>(rawTokens);
  for (const [rx, syns] of BILINGUAL_REPAIR_SYNONYMS) {
    if (rx.test(lowerCombined)) {
      for (const s of syns) expandedTokens.add(s);
    }
  }
  const searchTerms = Array.from(expandedTokens);

  const fileContents = new Map<string, string>();
  const importsMap = new Map<string, string[]>();
  const importedByMap = new Map<string, string[]>();

  for (const rel of codeFiles) {
    try {
      const abs = path.join(projectPath, rel);
      const stat = fs.statSync(abs);
      if (stat.size > 160_000) continue;
      const content = fs.readFileSync(abs, 'utf-8');
      fileContents.set(rel, content);
      const impList: string[] = [];
      const rx = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;
      for (const m of content.matchAll(rx)) {
        const spec = m[1] || m[2];
        if (!spec) continue;
        const resolved = resolveRelativeImportInList(rel, spec, codeSet);
        if (resolved) {
          impList.push(resolved);
          const callers = importedByMap.get(resolved) || [];
          if (!callers.includes(rel)) callers.push(rel);
          importedByMap.set(resolved, callers);
        }
      }
      importsMap.set(rel, Array.from(new Set(impList)));
    } catch {
      // ignore unreadable file
    }
  }

  const scored: Array<{ path: string; score: number; reasons: string[] }> = [];
  for (const [rel, content] of fileContents.entries()) {
    const lowerPath = rel.toLowerCase();
    const baseNoExt = path.posix.basename(lowerPath).replace(/\.[^.]+$/, '');
    const lowerContent = content.toLowerCase();
    let score = 0;
    const reasons: string[] = [];

    if (explicitPaths.has(rel)) {
      score += 100;
      reasons.push('mencionado explícitamente en solicitud/diagnóstico');
    }

    for (const tok of searchTerms) {
      if (lowerPath.includes(tok) || baseNoExt === tok) {
        score += 28;
        reasons.push(`ruta coincide con "${tok}"`);
      }
    }

    // Match handler / function / symbol declarations
    const declMatches =
      content.match(
        /\b(?:function|const|let|class|interface|type)\s+([A-Za-z0-9_]+)/g
      ) || [];
    const declNames = declMatches.map((d) => d.split(/\s+/)[1]?.toLowerCase() || '');
    for (const sym of declNames) {
      if (!sym || sym.length < 3) continue;
      for (const tok of searchTerms) {
        if (tok.length < 3) continue;
        if (sym.includes(tok) || tok.includes(sym)) {
          score += 22;
          reasons.push(`símbolo "${sym}" coincide con "${tok}"`);
          break;
        }
      }
    }

    // Match UI text / JSX props / handlers / CSS classes
    const uiHits = new Set<string>();
    for (const tok of searchTerms) {
      if (tok.length < 3) continue;
      if (lowerContent.includes(tok)) {
        uiHits.add(tok);
      }
    }
    if (uiHits.size > 0) {
      score += Math.min(48, uiHits.size * 10);
      reasons.push(`contenido contiene: ${Array.from(uiHits).slice(0, 5).join(', ')}`);
    }

    // Slightly down-rank root manifest/bootstrap unless explicitly matched
    if ((lowerPath === 'package.json' || lowerPath === 'tsconfig.json') && !explicitPaths.has(rel)) {
      score -= 12;
    }

    if (score > 0) {
      scored.push({
        path: rel,
        score,
        reasons: Array.from(new Set(reasons)).slice(0, 4),
      });
    }
  }

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.path.localeCompare(b.path)));

  const targetFiles = scored
    .slice(0, maxTargets)
    .filter((s) => s.score >= Math.max(15, (scored[0]?.score || 0) * 0.35))
    .map((s) => s.path);

  if (targetFiles.length === 0 && codeFiles.length > 0) {
    const fallbackFile =
      codeFiles.find((f) => /^src\/App\.(tsx|jsx|ts|js)$/i.test(f)) ||
      codeFiles.find((f) => /^src\/.*\.(tsx|ts|jsx|js)$/i.test(f)) ||
      codeFiles[0];
    targetFiles.push(fallbackFile);
  }

  const dependencyFiles: string[] = [];
  const chosenSet = new Set<string>(targetFiles);

  for (const tf of targetFiles) {
    for (const dep of importsMap.get(tf) || []) {
      if (chosenSet.size >= maxTotal) break;
      if (!chosenSet.has(dep)) {
        chosenSet.add(dep);
        dependencyFiles.push(dep);
      }
    }
    for (const caller of importedByMap.get(tf) || []) {
      if (chosenSet.size >= maxTotal) break;
      if (!chosenSet.has(caller)) {
        chosenSet.add(caller);
        dependencyFiles.push(caller);
      }
    }
  }

  const hits: LocalizedFileHit[] = Array.from(chosenSet).map((rel) => {
    const content = fileContents.get(rel) || '';
    const isTarget = targetFiles.includes(rel);
    const sc = scored.find((s) => s.path === rel);
    return {
      path: rel,
      score: sc?.score ?? (isTarget ? 10 : 5),
      reasons: sc?.reasons || [isTarget ? 'objetivo primario' : 'dependencia/consumidor directo'],
      role: isTarget
        ? 'target'
        : targetFiles.some((tf) => (importsMap.get(tf) || []).includes(rel))
          ? 'dependency'
          : 'caller',
      snippet: buildFocusedLineSnippet(rel, content, searchTerms),
      lineCount: content ? content.split(/\r?\n/).length : 0,
    };
  });

  const touchesBothUiAndBackend =
    hits.some((h) => /\.(tsx|jsx|css|scss|html)$/i.test(h.path)) &&
    hits.some((h) => /(?:server|api|routes|controller|backend)/i.test(h.path));
  const estimatedScope: IncrementalScope =
    explicitPaths.size >= 2 || hits.filter((h) => h.role === 'target').length >= 2 || touchesBothUiAndBackend
      ? 'multi_file'
      : 'single_file';

  return {
    projectPath,
    tree: allFiles.slice(0, 120),
    targetFiles,
    dependencyFiles,
    hits,
    estimatedScope,
    summary: `Localizados ${targetFiles.length} archivo(s) objetivo [${targetFiles.join(', ')}] y ${dependencyFiles.length} dependencia(s) directa(s).`,
  };
}

export function findEquivalentExistingImplementation(
  projectPath: string,
  proposedPath: string,
  proposedContent = ''
): { duplicateOf: string; reason: string } | null {
  if (!projectPath || !fs.existsSync(projectPath)) return null;
  const normProposed = proposedPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const proposedBase = path.posix.basename(normProposed).toLowerCase();
  const proposedStem = proposedBase.replace(/\.(?:tsx|ts|jsx|js|mjs|cjs|css|scss)$/i, '');
  const existing = listScannableFiles(projectPath, 260);

  for (const rel of existing) {
    const relNorm = rel.replace(/\\/g, '/');
    if (relNorm === normProposed) continue;
    const relBase = path.posix.basename(relNorm).toLowerCase();
    const relStem = relBase.replace(/\.(?:tsx|ts|jsx|js|mjs|cjs|css|scss)$/i, '');

    if (relBase === proposedBase && /\.(?:tsx|ts|jsx|js|html)$/i.test(relBase)) {
      if (
        relBase === 'index.html' ||
        /^(?:app|dashboard|sidebar|tasklist|taskservice|taskmanager)$/i.test(proposedStem)
      ) {
        return {
          duplicateOf: relNorm,
          reason: `Ya existe un módulo equivalente "${relNorm}" con el mismo nombre base.`,
        };
      }
    }

    if (
      relStem === proposedStem &&
      path.posix.dirname(relNorm) === path.posix.dirname(normProposed) &&
      /\.(?:tsx|ts|jsx|js|mjs|cjs)$/i.test(relBase)
    ) {
      return {
        duplicateOf: relNorm,
        reason: `Ya existe "${relNorm}" en el mismo directorio con el mismo nombre de módulo.`,
      };
    }
  }

  // Check exported primary symbol collision against existing src/ files
  const proposedExports = extractExportedSymbols(proposedContent).filter(
    (s) => s.length >= 4 && !/^(default|types|props)$/i.test(s)
  );
  if (proposedExports.length > 0 && /\.(ts|tsx|js|jsx)$/i.test(normProposed)) {
    for (const rel of existing) {
      if (!/\.(ts|tsx|js|jsx)$/i.test(rel)) continue;
      if (rel === normProposed) continue;
      try {
        const content = fs.readFileSync(path.join(projectPath, rel), 'utf-8');
        const existingExports = new Set(extractExportedSymbols(content));
        const shared = proposedExports.filter((sym) => existingExports.has(sym));
        if (
          shared.length >= 2 ||
          shared.some((sym) => /^(?:App|Dashboard|Sidebar|TaskManager|TaskList|deleteTask)$/i.test(sym))
        ) {
          return {
            duplicateOf: rel,
            reason: `Ya existe implementación equivalente en "${rel}" exportando [${shared.join(', ')}].`,
          };
        }
      } catch {
        // ignore unreadable
      }
    }
  }

  return null;
}

export function applyIncrementalEditsToText(
  originalText: string,
  edits?: Array<{ search?: string; replace?: string }>,
  unifiedDiff?: string
): string {
  if (typeof unifiedDiff === 'string' && unifiedDiff.trim()) {
    const patched = applyUnifiedDiffPatch(originalText, unifiedDiff);
    if (patched === false) {
      throw new Error('No se pudo aplicar el parche diff unificado sobre el contenido actual del archivo.');
    }
    return patched;
  }

  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error("Se requieren bloques 'edits' o un 'diff' unificado válido.");
  }

  let updated = originalText;
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (
      !edit ||
      typeof edit.search !== 'string' ||
      !edit.search ||
      typeof edit.replace !== 'string'
    ) {
      throw new Error(`Bloque edit #${i + 1} requiere 'search' y 'replace' como texto.`);
    }

    const parts = updated.split(edit.search);
    if (parts.length - 1 === 1) {
      updated = parts[0] + edit.replace + parts[1];
      continue;
    }
    if (parts.length - 1 > 1) {
      throw new Error(`Bloque search #${i + 1} es ambiguo (${parts.length - 1} coincidencias).`);
    }

    // CRLF/LF normalized exact check
    const normSearch = edit.search.replace(/\r\n/g, '\n');
    const normUpdated = updated.replace(/\r\n/g, '\n');
    const normParts = normUpdated.split(normSearch);
    if (normParts.length - 1 === 1) {
      updated = normParts[0] + edit.replace.replace(/\r\n/g, '\n') + normParts[1];
      continue;
    }

    // Line-trimmed single-block match fallback (preserves non-edited regions intact)
    const origLines = normUpdated.split('\n');
    const searchLines = normSearch.split('\n');
    if (searchLines.length >= 1) {
      const trimmedSearch = searchLines.map((l) => l.trim());
      const matches: number[] = [];
      for (let row = 0; row <= origLines.length - searchLines.length; row++) {
        let allMatch = true;
        for (let k = 0; k < searchLines.length; k++) {
          if (origLines[row + k].trim() !== trimmedSearch[k]) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) matches.push(row);
      }
      if (matches.length === 1) {
        const at = matches[0];
        const repLines = edit.replace.replace(/\r\n/g, '\n').split('\n');
        origLines.splice(at, searchLines.length, ...repLines);
        updated = origLines.join('\n');
        continue;
      }
      if (matches.length > 1) {
        throw new Error(`Bloque search #${i + 1} es ambiguo por líneas (${matches.length} coincidencias).`);
      }
    }

    throw new Error(`Bloque search #${i + 1} no encontrado en el archivo.`);
  }

  return updated;
}

export function checkIncrementalReconstructionGuard(params: {
  incrementalMode: boolean;
  projectPath: string;
  relPath: string;
  action: 'create' | 'modify' | 'delete';
  usedPatchMode: boolean;
  originalContent?: string;
  newContent: string;
  existed: boolean;
  authorizedPaths?: string[];
  instruction: string;
}): { allowed: boolean; code?: string; reason?: string } {
  if (!params.incrementalMode) {
    return { allowed: true };
  }

  const normPath = params.relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
  const lowerPath = normPath.toLowerCase();
  const lowerInstr = String(params.instruction || '').toLowerCase();

  // 1. Enforce per-agent authorizedPaths allowlist when explicitly assigned
  if (Array.isArray(params.authorizedPaths) && params.authorizedPaths.length > 0) {
    const authSet = new Set(
      params.authorizedPaths.map((p) => p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, ''))
    );
    if (!authSet.has(normPath)) {
      return {
        allowed: false,
        code: 'scope_authorization_guard',
        reason: `Archivo "${normPath}" fuera de authorizedPaths [${Array.from(authSet).join(', ')}] en INCREMENTAL_REPAIR_MODE.`,
      };
    }
  }

  // 2. Prohibit duplicating existing files or components on 'create'
  if (!params.existed && params.action === 'create') {
    const dup = findEquivalentExistingImplementation(
      params.projectPath,
      normPath,
      params.newContent
    );
    if (dup) {
      return {
        allowed: false,
        code: 'duplicate_component_guard',
        reason: `Creación bloqueada en INCREMENTAL_REPAIR_MODE: ${dup.reason} Modifica "${dup.duplicateOf}" en lugar de duplicar.`,
      };
    }
  }

  // 3. Protect core root files (package.json, App.tsx, main.tsx, index.html) from unprompted regeneration
  const isProtectedCoreFile =
    lowerPath === 'package.json' ||
    lowerPath === 'index.html' ||
    /^src\/(?:app|main|index)\.(?:tsx|ts|jsx|js)$/i.test(lowerPath);
  if (params.existed && isProtectedCoreFile && !params.usedPatchMode) {
    const explicitlyMentioned =
      lowerInstr.includes(lowerPath) ||
      lowerInstr.includes(path.posix.basename(lowerPath)) ||
      (Array.isArray(params.authorizedPaths) &&
        params.authorizedPaths.some((p) => p.toLowerCase() === lowerPath));

    if (!explicitlyMentioned) {
      return {
        allowed: false,
        code: 'reconstruction_guard',
        reason: `Regeneración bloqueada para "${normPath}" en INCREMENTAL_REPAIR_MODE porque no está afectado ni autorizado para reemplazo completo.`,
      };
    }

    // Even if authorized, guard package.json from dropping existing dependencies or scripts
    if (lowerPath === 'package.json' && params.originalContent) {
      try {
        const prevPkg = JSON.parse(params.originalContent) as {
          dependencies?: Record<string, string>;
          scripts?: Record<string, string>;
        };
        const nextPkg = JSON.parse(params.newContent) as {
          dependencies?: Record<string, string>;
          scripts?: Record<string, string>;
        };
        const droppedDeps = Object.keys(prevPkg.dependencies || {}).filter(
          (d) => !nextPkg.dependencies?.[d] && !lowerInstr.includes(d.toLowerCase())
        );
        if (droppedDeps.length > 0) {
          return {
            allowed: false,
            code: 'reconstruction_guard',
            reason: `Bloqueado reemplazo de package.json que eliminaría dependencias existentes: ${droppedDeps.join(', ')}.`,
          };
        }
      } catch {
        // invalid json handled separately by json_integrity_guard
      }
    }
  }

  // 4. Prohibit destructive full-file replacement wiping existing exports or >55% of non-trivial file
  if (params.existed && !params.usedPatchMode && params.originalContent) {
    const origLines = params.originalContent.split(/\r?\n/).length;
    if (origLines > 25 && params.newContent.length < params.originalContent.length * 0.45) {
      return {
        allowed: false,
        code: 'reconstruction_guard',
        reason: `Reemplazo completo sospechoso bloqueado para "${normPath}" (${params.originalContent.length} -> ${params.newContent.length} chars). Usa ediciones por bloques ("edits") preservando el resto del archivo.`,
      };
    }
    if (/\.(ts|tsx|js|jsx)$/i.test(lowerPath)) {
      const beforeExports = extractExportedSymbols(params.originalContent);
      const afterExports = new Set(extractExportedSymbols(params.newContent));
      const droppedExports = beforeExports.filter(
        (sym) => !afterExports.has(sym) && !lowerInstr.includes(sym.toLowerCase())
      );
      if (droppedExports.length > 0 && beforeExports.length >= 2 && droppedExports.length >= beforeExports.length) {
        return {
          allowed: false,
          code: 'reconstruction_guard',
          reason: `Reemplazo bloqueado para "${normPath}": eliminaría todos los exports existentes [${droppedExports.join(', ')}].`,
        };
      }
    }
  }

  return { allowed: true };
}
