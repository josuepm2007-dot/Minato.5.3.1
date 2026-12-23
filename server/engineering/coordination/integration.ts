import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  validateViteConfigAndScripts,
  verifyCrossModuleCompatibility,
  type CrossModuleLinkIssue,
  type ViteConfigOrScriptIssue,
} from '../incrementalBuilder.ts';
import {
  applyIncrementalEditsToText,
  checkProtectedRepairPath,
  executeVerifiedRollback,
  type IncrementalEditBlock,
  type RollbackOperations,
  type RollbackSnapshotInput,
  type RollbackVerificationReport,
} from '../incrementalRepair.ts';
import type { TechnicalAuthority } from './authority.ts';
import {
  isNodeBuiltinModule,
  loadAllProjectAliases,
  looksLikeInternalAlias,
  runProjectIntegrityInventory,
  verifyAgentDeliveredFilesOnDisk,
  type ProjectIntegrityInventory,
} from './integrityInventory.ts';

export function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf-8')).digest('hex');
}

export function normalizeRelPath(filePath: string, rootPath?: string): string {
  const raw = String(filePath || '').trim().replace(/\\/g, '/');
  if (rootPath && path.isAbsolute(raw)) {
    const rel = path.relative(path.resolve(rootPath), path.resolve(raw)).replace(/\\/g, '/');
    return path.posix.normalize(rel);
  }
  return path.posix.normalize(raw.replace(/^\/+/, ''));
}

export type FileReservationStatus = 'active' | 'released' | 'expired' | 'aborted';

export interface FileReservationRecord {
  id: string;
  runId: string;
  agentId: string;
  taskId: string;
  rootPath: string;
  filePath: string;
  baseSha256: string | null;
  status: FileReservationStatus;
  acquiredAt: string;
  updatedAt: string;
  expiresAt: string;
  pid: number;
  releaseReason?: string;
}

export interface ReserveFileInput {
  runId: string;
  agentId: string;
  taskId: string;
  rootPath: string;
  filePath: string;
  baseSha256?: string | null;
  ttlMs?: number;
  allowSameAgentReuse?: boolean;
}

export type ReservationRejectionCode =
  | 'ROOT_PATH_MISMATCH'
  | 'INVALID_PATH'
  | 'PROTECTED_PATH'
  | 'STALE_BASE_HASH'
  | 'RESERVATION_CONFLICT';

export interface ReserveFileResult {
  acquired: boolean;
  reservation?: FileReservationRecord;
  code?: ReservationRejectionCode;
  conflictOwner?: FileReservationRecord;
  reason?: string;
}

export interface FileChangeProposal {
  id: string;
  runId?: string;
  taskId: string;
  agentId: string;
  rootPath: string;
  filePath: string;
  action: 'create' | 'modify' | 'delete';
  proposedContent: string;
  baseSha256: string | null;
  baseContent?: string;
  edits?: IncrementalEditBlock[];
  diff?: string;
  createdAt: string;
}

export type ProposalMergeStatus = 'merged' | 'rejected_conflict' | 'stale_base_hash';

export interface ProposalMergeOutcome {
  status: ProposalMergeStatus;
  mergedContent?: string;
  reason: string;
  proposalIds: string[];
  conflictingRegions?: string[];
}

export interface StagedPatch {
  patchId: string;
  taskId: string;
  agentId: string;
  rootPath: string;
  filePath: string;
  action: 'create' | 'modify' | 'delete';
  baseExisted: boolean;
  baseSha256: string | null;
  proposedContent: string;
  authorizedPaths: string[];
  createdAt: string;
}

export interface FileConflictRecord {
  id: string;
  filePath: string;
  existingPatchId: string;
  existingAgentId: string;
  existingTaskId: string;
  incomingAgentId: string;
  incomingTaskId: string;
  reason: string;
  detectedAt: string;
}

export type PatchRejectionCode =
  | 'ROOT_PATH_MISMATCH'
  | 'PROTECTED_PATH'
  | 'UNAUTHORIZED_PATH'
  | 'STALE_BASE_HASH'
  | 'FILE_CONFLICT'
  | 'INVALID_PATH';

export interface PatchStageResult {
  accepted: boolean;
  patch?: StagedPatch;
  code?: PatchRejectionCode;
  reason?: string;
  conflict?: FileConflictRecord;
  mergedProposal?: boolean;
  mergedContent?: string;
  proposal?: FileChangeProposal;
  reservation?: FileReservationRecord;
}

export interface StagePatchInput {
  runId?: string;
  taskId: string;
  agentId: string;
  rootPath: string;
  filePath: string;
  action: 'create' | 'modify' | 'delete';
  proposedContent: string;
  authorizedPaths?: string[];
  expectedBaseSha256?: string | null;
  authorityRootPath?: string;
  coordinateProposals?: boolean;
  baseContent?: string;
  edits?: IncrementalEditBlock[];
  diff?: string;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EPERM') return true;
    return false;
  }
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function deepMergeJsonValues(
  baseVal: unknown,
  curVal: unknown,
  incVal: unknown
): unknown {
  if (incVal === undefined) return curVal;
  if (curVal === undefined) return incVal;

  if (Array.isArray(curVal) && Array.isArray(incVal)) {
    const merged = [...curVal];
    for (const item of incVal) {
      const itemKey = typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item);
      const exists = merged.some((m) =>
        typeof m === 'object' && m !== null ? JSON.stringify(m) === itemKey : String(m) === itemKey
      );
      if (!exists) merged.push(item);
    }
    return merged;
  }

  if (isPlainObject(curVal) && isPlainObject(incVal)) {
    const baseObj = isPlainObject(baseVal) ? baseVal : {};
    const result: Record<string, unknown> = { ...curVal };
    for (const [k, v] of Object.entries(incVal)) {
      if (!(k in result)) {
        result[k] = v;
      } else {
        result[k] = deepMergeJsonValues(baseObj[k], result[k], v);
      }
    }
    return result;
  }

  if (baseVal !== undefined) {
    const baseStr = JSON.stringify(baseVal);
    const curStr = JSON.stringify(curVal);
    const incStr = JSON.stringify(incVal);
    if (curStr === baseStr && incStr !== baseStr) {
      return incVal;
    }
  }
  return curVal;
}

export function mergeJsonDocuments(
  baseText: string | null,
  currentText: string,
  incomingText: string
): { ok: boolean; merged?: string; reason: string } {
  let curObj: unknown;
  let incObj: unknown;
  let baseObj: unknown = undefined;

  try {
    curObj = JSON.parse(currentText);
  } catch {
    return { ok: false, reason: 'El archivo JSON base actual no es válido.' };
  }
  try {
    incObj = JSON.parse(incomingText);
  } catch {
    return { ok: false, reason: 'La propuesta JSON entrante contiene sintaxis inválida y fue descartada sin corromper el archivo.' };
  }
  if (typeof baseText === 'string' && baseText.trim()) {
    try {
      baseObj = JSON.parse(baseText);
    } catch {
      baseObj = undefined;
    }
  }

  const mergedObj = deepMergeJsonValues(baseObj, curObj, incObj);
  return {
    ok: true,
    merged: `${JSON.stringify(mergedObj, null, 2)}\n`,
    reason: 'Propuestas JSON integradas preservando dependencias, scripts y configuración de ambos agentes.',
  };
}

export function mergeHtmlDocuments(
  currentText: string,
  incomingText: string
): { ok: boolean; merged?: string; reason: string } {
  if (currentText.trim() === incomingText.trim()) {
    return { ok: true, merged: currentText, reason: 'HTML idéntico sin cambios conflictivos.' };
  }

  let merged = currentText;
  const extractTags = (html: string, rx: RegExp): string[] => {
    const out: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = rx.exec(html)) !== null) {
      if (m[0]) out.push(m[0]);
    }
    return out;
  };

  // Preserve better <title> if current has a generic placeholder
  const curTitleMatch = merged.match(/<title>([\s\S]*?)<\/title>/i);
  const incTitleMatch = incomingText.match(/<title>([\s\S]*?)<\/title>/i);
  if (curTitleMatch && incTitleMatch) {
    const curTitle = curTitleMatch[1].trim();
    const incTitle = incTitleMatch[1].trim();
    if (/^(vite|react|app|document|minato|untitled)?$/i.test(curTitle) && incTitle && curTitle !== incTitle) {
      merged = merged.replace(curTitleMatch[0], incTitleMatch[0]);
    }
  }

  // Merge missing <meta ...> and <link ...> into <head>
  const incHeadMatch = incomingText.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
  const incHeadInner = incHeadMatch ? incHeadMatch[1] : incomingText;
  const candidateHeadTags = [
    ...extractTags(incHeadInner, /<meta\b[^>]*>/gi),
    ...extractTags(incHeadInner, /<link\b[^>]*>/gi),
    ...extractTags(incHeadInner, /<style\b[^>]*>[\s\S]*?<\/style>/gi),
  ];

  const tagsToInjectHead: string[] = [];
  for (const tag of candidateHeadTags) {
    const normTag = tag.replace(/\s+/g, ' ').trim();
    const hrefMatch = tag.match(/\bhref=["']([^"']+)["']/i);
    const nameMatch = tag.match(/\b(?:name|property)=["']([^"']+)["']/i);
    const alreadyHasSame =
      merged.includes(normTag) ||
      (hrefMatch && merged.includes(hrefMatch[1])) ||
      (nameMatch && new RegExp(`<meta[^>]+(?:name|property)=["']${nameMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`, 'i').test(merged));
    if (!alreadyHasSame) {
      tagsToInjectHead.push(`    ${tag.trim()}`);
    }
  }

  if (tagsToInjectHead.length > 0 && /<\/head>/i.test(merged)) {
    merged = merged.replace(/<\/head>/i, `${tagsToInjectHead.join('\n')}\n  </head>`);
  }

  // Merge missing <script ... src="..."> in <body> without duplicating entry script
  const incScripts = extractTags(incomingText, /<script\b[^>]*>[\s\S]*?<\/script>/gi);
  const scriptsToInject: string[] = [];
  for (const sc of incScripts) {
    const srcMatch = sc.match(/\bsrc=["']([^"']+)["']/i);
    if (srcMatch) {
      const srcNorm = srcMatch[1].replace(/^\.\//, '').replace(/^\//, '');
      const hasSrc = new RegExp(`src=["'](?:\\.?/)?${srcNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`, 'i').test(merged);
      if (!hasSrc) scriptsToInject.push(`    ${sc.trim()}`);
    } else if (!merged.includes(sc.trim())) {
      scriptsToInject.push(`    ${sc.trim()}`);
    }
  }
  if (scriptsToInject.length > 0 && /<\/body>/i.test(merged)) {
    merged = merged.replace(/<\/body>/i, `${scriptsToInject.join('\n')}\n  </body>`);
  }

  return {
    ok: true,
    merged,
    reason: 'Propuestas HTML integradas preservando cabecera, metadatos, estilos y scripts sin duplicados.',
  };
}

function splitImportBlockAndBody(text: string): { imports: string[]; body: string } {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const imports: string[] = [];
  const bodyLines: string[] = [];
  let inHeader = true;
  let inMultiLineImport = false;
  let curImport = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (inMultiLineImport) {
      curImport += `\n${line}`;
      if (/from\s+['"][^'"]+['"]/.test(trimmed) || trimmed.endsWith(';')) {
        imports.push(curImport);
        curImport = '';
        inMultiLineImport = false;
      }
      continue;
    }
    if (inHeader && /^import\s+/.test(trimmed)) {
      if (trimmed.includes('from ') || /^import\s+['"]/.test(trimmed)) {
        imports.push(line);
      } else {
        inMultiLineImport = true;
        curImport = line;
      }
      continue;
    }
    if (inHeader && trimmed === '' && bodyLines.length === 0) {
      continue;
    }
    inHeader = false;
    bodyLines.push(line);
  }
  if (curImport) imports.push(curImport);
  return { imports, body: bodyLines.join('\n') };
}

function mergeImportStatements(curImports: string[], incImports: string[]): string[] {
  const result = [...curImports];
  const seenExact = new Set(curImports.map((i) => i.replace(/\s+/g, ' ').trim()));
  for (const inc of incImports) {
    const norm = inc.replace(/\s+/g, ' ').trim();
    if (!norm || seenExact.has(norm)) continue;

    // Try merging named specifiers for the same module specifier: import { A } from './mod'
    const namedMatch = norm.match(/^import\s+(type\s+)?\{([^}]+)\}\s+from\s+(['"][^'"]+['"]);?$/);
    if (namedMatch) {
      const isType = Boolean(namedMatch[1]);
      const incSpecs = namedMatch[2].split(',').map((s) => s.trim()).filter(Boolean);
      const fromMod = namedMatch[3];
      const existingIdx = result.findIndex((r) => {
        const rm = r.replace(/\s+/g, ' ').trim().match(/^import\s+(type\s+)?\{([^}]+)\}\s+from\s+(['"][^'"]+['"]);?$/);
        return rm && Boolean(rm[1]) === isType && rm[3] === fromMod;
      });
      if (existingIdx !== -1) {
        const rm = result[existingIdx].replace(/\s+/g, ' ').trim().match(/^import\s+(type\s+)?\{([^}]+)\}\s+from\s+(['"][^'"]+['"]);?$/)!;
        const curSpecs = rm[2].split(',').map((s) => s.trim()).filter(Boolean);
        const combined = Array.from(new Set([...curSpecs, ...incSpecs]));
        result[existingIdx] = `import ${isType ? 'type ' : ''}{ ${combined.join(', ')} } from ${fromMod};`;
        seenExact.add(norm);
        continue;
      }
    }

    result.push(inc);
    seenExact.add(norm);
  }
  return result;
}

function attemptLineThreeWayMerge(
  baseText: string,
  currentText: string,
  incomingText: string
): { ok: boolean; merged?: string; conflictingLines?: string[] } {
  if (currentText === baseText) return { ok: true, merged: incomingText };
  if (incomingText === baseText) return { ok: true, merged: currentText };
  if (currentText === incomingText) return { ok: true, merged: currentText };

  const baseLines = baseText.replace(/\r\n/g, '\n').split('\n');
  const curLines = currentText.replace(/\r\n/g, '\n').split('\n');
  const incLines = incomingText.replace(/\r\n/g, '\n').split('\n');

  // Simple aligned line-by-line 3-way merge when lengths match or trailing lines appended
  const minLen = baseLines.length;
  const maxLen = Math.max(baseLines.length, curLines.length, incLines.length);
  const merged: string[] = [];
  const conflicts: string[] = [];

  // Prefix / suffix hunk comparison against baseLines
  let curPrefix = 0;
  while (curPrefix < minLen && curPrefix < curLines.length && baseLines[curPrefix] === curLines[curPrefix]) curPrefix++;
  let incPrefix = 0;
  while (incPrefix < minLen && incPrefix < incLines.length && baseLines[incPrefix] === incLines[incPrefix]) incPrefix++;

  let curSuffix = 0;
  while (
    curSuffix < minLen - curPrefix &&
    curSuffix < curLines.length - curPrefix &&
    baseLines[baseLines.length - 1 - curSuffix] === curLines[curLines.length - 1 - curSuffix]
  ) {
    curSuffix++;
  }
  let incSuffix = 0;
  while (
    incSuffix < minLen - incPrefix &&
    incSuffix < incLines.length - incPrefix &&
    baseLines[baseLines.length - 1 - incSuffix] === incLines[incLines.length - 1 - incSuffix]
  ) {
    incSuffix++;
  }

  const curEndInBase = baseLines.length - curSuffix;
  const incEndInBase = baseLines.length - incSuffix;

  // Disjoint edits (e.g. cur modified earlier lines, inc modified later lines or appended)
  if (curEndInBase <= incPrefix) {
    const out = [
      ...curLines.slice(0, curLines.length - curSuffix),
      ...baseLines.slice(curEndInBase, incPrefix),
      ...incLines.slice(incPrefix),
    ];
    return { ok: true, merged: out.join('\n') };
  }
  if (incEndInBase <= curPrefix) {
    const out = [
      ...incLines.slice(0, incLines.length - incSuffix),
      ...baseLines.slice(incEndInBase, curPrefix),
      ...curLines.slice(curPrefix),
    ];
    return { ok: true, merged: out.join('\n') };
  }

  // Fallback equal-line 3-way check if line counts match base
  if (curLines.length === baseLines.length && incLines.length === baseLines.length) {
    for (let i = 0; i < maxLen; i++) {
      const b = baseLines[i];
      const c = curLines[i];
      const n = incLines[i];
      if (c === n) merged.push(c);
      else if (c === b) merged.push(n);
      else if (n === b) merged.push(c);
      else conflicts.push(`Línea ${i + 1}: "${c}" vs "${n}"`);
    }
    if (conflicts.length === 0) return { ok: true, merged: merged.join('\n') };
    return { ok: false, conflictingLines: conflicts };
  }

  return { ok: false, conflictingLines: [`Rango solapado en líneas ${Math.min(curPrefix, incPrefix) + 1}..${Math.max(curEndInBase, incEndInBase)}`] };
}

export function mergeCodeOrTextDocuments(
  baseText: string | null,
  currentText: string,
  incomingText: string,
  filePath = ''
): { ok: boolean; merged?: string; reason: string; conflictingLines?: string[] } {
  const normCur = currentText.replace(/\r\n/g, '\n');
  const normInc = incomingText.replace(/\r\n/g, '\n');
  if (normCur === normInc) {
    return { ok: true, merged: currentText, reason: 'Contenido equivalente sin diferencias.' };
  }
  if (typeof baseText === 'string' && normCur === baseText.replace(/\r\n/g, '\n')) {
    return { ok: true, merged: incomingText, reason: 'Actualización limpia directa sobre la versión base.' };
  }

  const ext = path.posix.extname(filePath).toLowerCase();
  if (ext === '.json') {
    return mergeJsonDocuments(baseText, currentText, incomingText);
  }
  if (ext === '.html' || ext === '.htm') {
    return mergeHtmlDocuments(currentText, incomingText);
  }

  const isScript = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(ext);
  if (isScript) {
    const curSplit = splitImportBlockAndBody(normCur);
    const incSplit = splitImportBlockAndBody(normInc);
    const mergedImports = mergeImportStatements(curSplit.imports, incSplit.imports);
    const baseSplit = typeof baseText === 'string' ? splitImportBlockAndBody(baseText.replace(/\r\n/g, '\n')) : null;

    if (curSplit.body.trim() === incSplit.body.trim()) {
      const joined = `${mergedImports.join('\n')}${mergedImports.length ? '\n\n' : ''}${curSplit.body}`;
      return { ok: true, merged: joined, reason: 'Imports integrados sin conflicto en el cuerpo del módulo.' };
    }

    if (baseSplit) {
      const bodyMerge = attemptLineThreeWayMerge(baseSplit.body, curSplit.body, incSplit.body);
      if (bodyMerge.ok && bodyMerge.merged !== undefined) {
        const joined = `${mergedImports.join('\n')}${mergedImports.length ? '\n\n' : ''}${bodyMerge.merged}`;
        return { ok: true, merged: joined, reason: 'Merge 3-vías aplicado sobre regiones disjuntas e imports.' };
      }
    }

    // Additive exported symbols check (e.g., src/types/index.ts with disjoint interfaces/types)
    const curExports = new Set(extractDeclaredExports(curSplit.body));
    const incExports = extractDeclaredExports(incSplit.body);
    if (incExports.length > 0 && incExports.some((sym) => !curExports.has(sym))) {
      // Extract only incoming lines/blocks that define symbols NOT yet present in curExports
      const missingExportNames = incExports.filter((sym) => !curExports.has(sym));
      const overlapExports = incExports.filter((sym) => curExports.has(sym));
      if (overlapExports.length === 0) {
        const joined = `${mergedImports.join('\n')}${mergedImports.length ? '\n\n' : ''}${curSplit.body.trimEnd()}\n\n${incSplit.body.trimStart()}`;
        return {
          ok: true,
          merged: joined,
          reason: `Declaraciones exportadas complementarias integradas (${missingExportNames.join(', ')}).`,
        };
      }
    }
  }

  if (typeof baseText === 'string') {
    const lineMerge = attemptLineThreeWayMerge(baseText, normCur, normInc);
    if (lineMerge.ok && lineMerge.merged !== undefined) {
      return { ok: true, merged: lineMerge.merged, reason: 'Merge 3-vías sobre regiones disjuntas del archivo.' };
    }
    return {
      ok: false,
      reason: `Conflicto no trivial en el mismo bloque de "${filePath || 'archivo'}": requiere resolución explícita.`,
      conflictingLines: lineMerge.conflictingLines,
    };
  }

  // Additive append for CSS rules when selectors don't overlap
  if (ext === '.css' || ext === '.scss') {
    if (!normCur.includes(normInc.trim())) {
      const curSelectors = new Set(Array.from(normCur.matchAll(/([.#a-zA-Z0-9_-]+)\s*\{/g)).map((m) => m[1]));
      const incSelectors = Array.from(normInc.matchAll(/([.#a-zA-Z0-9_-]+)\s*\{/g)).map((m) => m[1]);
      if (incSelectors.length > 0 && incSelectors.every((sel) => !curSelectors.has(sel))) {
        return {
          ok: true,
          merged: `${normCur.trimEnd()}\n\n${normInc.trimStart()}`,
          reason: 'Reglas CSS disjuntas integradas limpiamente.',
        };
      }
    }
  }

  return {
    ok: false,
    reason: `Dos agentes propusieron contenidos completos divergentes para "${filePath || 'archivo'}" sin base común ni ediciones disjuntas.`,
  };
}

export class StagedPatchManager {
  private patchesByFile = new Map<string, StagedPatch>();
  private allPatches: StagedPatch[] = [];
  private conflicts: FileConflictRecord[] = [];
  private activeReservationsByKey = new Map<string, FileReservationRecord>();
  private reservationHistory: FileReservationRecord[] = [];
  private proposalsByFile = new Map<string, FileChangeProposal[]>();
  private readonly lockedRootPath?: string;
  private readonly leaseFilePath?: string;
  private readonly defaultTtlMs: number;
  private readonly ownerPid: number;

  constructor(options?: {
    rootPath?: string;
    leaseFilePath?: string;
    defaultTtlMs?: number;
    pid?: number;
    autoRecoverOnInit?: boolean;
    recoverOtherPidsOnInit?: boolean;
  }) {
    this.lockedRootPath = options?.rootPath ? path.resolve(options.rootPath) : undefined;
    this.leaseFilePath = options?.leaseFilePath ? path.resolve(options.leaseFilePath) : undefined;
    this.defaultTtlMs = Math.max(1_000, options?.defaultTtlMs ?? 10 * 60 * 1000);
    this.ownerPid = options?.pid ?? process.pid;

    if (this.leaseFilePath) {
      this.loadReservationsFromDisk();
      if (options?.autoRecoverOnInit !== false) {
        this.recoverOrphanedReservations({
          currentPid: this.ownerPid,
          recoverOtherPids: options?.recoverOtherPidsOnInit !== false,
        });
      }
    }
  }

  private leaseKey(filePath: string, rootPath?: string): string {
    const root = path.resolve(rootPath || this.lockedRootPath || process.cwd());
    const rel = normalizeRelPath(filePath, root);
    return `${root}::${rel}`;
  }

  private loadReservationsFromDisk(): void {
    if (!this.leaseFilePath || !fs.existsSync(this.leaseFilePath)) return;
    try {
      const raw = fs.readFileSync(this.leaseFilePath, 'utf-8');
      const parsed = JSON.parse(raw) as {
        active?: FileReservationRecord[];
        history?: FileReservationRecord[];
      };
      this.activeReservationsByKey.clear();
      if (Array.isArray(parsed.active)) {
        for (const rec of parsed.active) {
          if (rec && rec.filePath && rec.status === 'active') {
            this.activeReservationsByKey.set(this.leaseKey(rec.filePath, rec.rootPath), rec);
          }
        }
      }
      if (Array.isArray(parsed.history)) {
        this.reservationHistory = parsed.history.slice(-200);
      }
    } catch {
      // Corrupt or unreadable lease journal recovers cleanly to empty state
      this.activeReservationsByKey.clear();
    }
  }

  private persistReservations(): void {
    if (!this.leaseFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.leaseFilePath), { recursive: true });
      const payload = {
        updatedAt: new Date().toISOString(),
        pid: this.ownerPid,
        active: Array.from(this.activeReservationsByKey.values()),
        history: this.reservationHistory.slice(-200),
      };
      const tmpPath = `${this.leaseFilePath}.${this.ownerPid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmpPath, this.leaseFilePath);
    } catch {
      // Non-fatal persistence safeguard
    }
  }

  recoverOrphanedReservations(opts?: {
    currentPid?: number;
    recoverOtherPids?: boolean;
    forceRecoverAll?: boolean;
    nowMs?: number;
  }): FileReservationRecord[] {
    if (this.leaseFilePath) {
      this.loadReservationsFromDisk();
    }
    const nowMs = opts?.nowMs ?? Date.now();
    const curPid = opts?.currentPid ?? this.ownerPid;
    const recoverOtherPids = opts?.recoverOtherPids ?? true;
    const recovered: FileReservationRecord[] = [];
    const nowIso = new Date(nowMs).toISOString();

    for (const [key, rec] of Array.from(this.activeReservationsByKey.entries())) {
      const expMs = Date.parse(rec.expiresAt);
      const isExpired = Number.isFinite(expMs) && expMs <= nowMs;
      const isDeadPid = !isPidAlive(rec.pid);
      const isOtherPid = rec.pid !== curPid;
      if (opts?.forceRecoverAll || isExpired || isDeadPid || (recoverOtherPids && isOtherPid)) {
        const updated: FileReservationRecord = {
          ...rec,
          status: isExpired ? 'expired' : 'aborted',
          updatedAt: nowIso,
          releaseReason: opts?.forceRecoverAll
            ? 'forced_recovery'
            : isExpired
              ? 'ttl_expired'
              : isDeadPid
                ? 'dead_process_recovery'
                : 'process_restart_orphan_recovery',
        };
        this.activeReservationsByKey.delete(key);
        this.reservationHistory.push(updated);
        recovered.push(updated);
      }
    }

    if (recovered.length > 0) {
      this.persistReservations();
    }
    return recovered;
  }

  reserveFile(input: ReserveFileInput): ReserveFileResult {
    const resolvedRoot = path.resolve(input.rootPath);
    if (this.lockedRootPath && resolvedRoot !== this.lockedRootPath) {
      return {
        acquired: false,
        code: 'ROOT_PATH_MISMATCH',
        reason: `Directorio raíz divergente en reserva: "${resolvedRoot}" vs "${this.lockedRootPath}".`,
      };
    }

    const relPath = normalizeRelPath(input.filePath, resolvedRoot);
    if (!relPath || relPath === '.' || relPath.startsWith('..') || relPath.includes('/../')) {
      return {
        acquired: false,
        code: 'INVALID_PATH',
        reason: `Ruta inválida para reserva: "${input.filePath}".`,
      };
    }

    const protection = checkProtectedRepairPath(relPath, resolvedRoot);
    if (protection.blocked) {
      return {
        acquired: false,
        code: 'PROTECTED_PATH',
        reason: protection.reason || `Ruta protegida no reservable: "${relPath}".`,
      };
    }

    const nowMs = Date.now();
    this.recoverOrphanedReservations({ currentPid: this.ownerPid, recoverOtherPids: false, nowMs });

    const key = this.leaseKey(relPath, resolvedRoot);
    const existing = this.activeReservationsByKey.get(key);
    if (existing && existing.status === 'active') {
      const sameOwner =
        existing.agentId === input.agentId &&
        (input.allowSameAgentReuse !== false || existing.taskId === input.taskId);
      if (!sameOwner) {
        return {
          acquired: false,
          code: 'RESERVATION_CONFLICT',
          conflictOwner: { ...existing },
          reason: `Archivo "${relPath}" reservado exclusivamente por ${existing.agentId} (run=${existing.runId}, task=${existing.taskId}) hasta ${existing.expiresAt}.`,
        };
      }
      const renewed: FileReservationRecord = {
        ...existing,
        updatedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + Math.max(1_000, input.ttlMs ?? this.defaultTtlMs)).toISOString(),
      };
      this.activeReservationsByKey.set(key, renewed);
      this.persistReservations();
      return { acquired: true, reservation: { ...renewed } };
    }

    const absTarget = path.join(resolvedRoot, relPath);
    const diskExists = fs.existsSync(absTarget) && fs.statSync(absTarget).isFile();
    const diskSha = diskExists ? sha256Text(fs.readFileSync(absTarget, 'utf-8')) : null;
    if (input.baseSha256 !== undefined && input.baseSha256 !== diskSha) {
      return {
        acquired: false,
        code: 'STALE_BASE_HASH',
        reason: `Hash base obsoleto al reservar "${relPath}": esperado ${input.baseSha256 ?? 'inexistente'}, actual en disco ${diskSha ?? 'inexistente'}.`,
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    const ttl = Math.max(1_000, input.ttlMs ?? this.defaultTtlMs);
    const record: FileReservationRecord = {
      id: `lease-${crypto.randomUUID().slice(0, 8)}`,
      runId: input.runId,
      agentId: input.agentId,
      taskId: input.taskId,
      rootPath: resolvedRoot,
      filePath: relPath,
      baseSha256: diskSha,
      status: 'active',
      acquiredAt: nowIso,
      updatedAt: nowIso,
      expiresAt: new Date(nowMs + ttl).toISOString(),
      pid: this.ownerPid,
    };
    this.activeReservationsByKey.set(key, record);
    this.persistReservations();
    return { acquired: true, reservation: { ...record } };
  }

  reserveFiles(inputs: ReserveFileInput[]): {
    allAcquired: boolean;
    acquired: FileReservationRecord[];
    conflicts: ReserveFileResult[];
  } {
    const acquired: FileReservationRecord[] = [];
    const conflicts: ReserveFileResult[] = [];
    for (const inp of inputs) {
      const res = this.reserveFile(inp);
      if (res.acquired && res.reservation) {
        acquired.push(res.reservation);
      } else {
        conflicts.push(res);
      }
    }
    return { allAcquired: conflicts.length === 0, acquired, conflicts };
  }

  releaseReservation(
    filePath: string,
    agentId?: string,
    rootPath?: string,
    reason = 'released'
  ): number {
    if (this.leaseFilePath) {
      this.loadReservationsFromDisk();
    }
    const key = this.leaseKey(filePath, rootPath);
    const existing = this.activeReservationsByKey.get(key);
    if (!existing) return 0;
    if (agentId && existing.agentId !== agentId) return 0;

    const released: FileReservationRecord = {
      ...existing,
      status: reason.includes('abort') || reason.includes('cancel') || reason.includes('error') ? 'aborted' : 'released',
      updatedAt: new Date().toISOString(),
      releaseReason: reason,
    };
    this.activeReservationsByKey.delete(key);
    this.reservationHistory.push(released);
    this.persistReservations();
    return 1;
  }

  releaseAgentReservations(agentId: string, reason = 'agent_finished', runId?: string): number {
    if (this.leaseFilePath) {
      this.loadReservationsFromDisk();
    }
    let count = 0;
    const nowIso = new Date().toISOString();
    const isAbort = /error|fail|cancel|abort|disconnect|timeout/i.test(reason);
    for (const [key, rec] of Array.from(this.activeReservationsByKey.entries())) {
      if (rec.agentId !== agentId) continue;
      if (runId && rec.runId !== runId) continue;
      this.activeReservationsByKey.delete(key);
      this.reservationHistory.push({
        ...rec,
        status: isAbort ? 'aborted' : 'released',
        updatedAt: nowIso,
        releaseReason: reason,
      });
      count += 1;
    }
    if (count > 0) this.persistReservations();
    return count;
  }

  releaseRunReservations(runId: string, reason = 'run_finished'): number {
    if (this.leaseFilePath) {
      this.loadReservationsFromDisk();
    }
    let count = 0;
    const nowIso = new Date().toISOString();
    const isAbort = /error|fail|cancel|abort|disconnect|timeout/i.test(reason);
    for (const [key, rec] of Array.from(this.activeReservationsByKey.entries())) {
      if (rec.runId !== runId) continue;
      this.activeReservationsByKey.delete(key);
      this.reservationHistory.push({
        ...rec,
        status: isAbort ? 'aborted' : 'released',
        updatedAt: nowIso,
        releaseReason: reason,
      });
      count += 1;
    }
    if (count > 0) this.persistReservations();
    return count;
  }

  getActiveReservations(rootPath?: string): FileReservationRecord[] {
    this.recoverOrphanedReservations({ currentPid: this.ownerPid, recoverOtherPids: false });
    const targetRoot = rootPath ? path.resolve(rootPath) : undefined;
    return Array.from(this.activeReservationsByKey.values())
      .filter((r) => !targetRoot || r.rootPath === targetRoot)
      .map((r) => ({ ...r }));
  }

  getReservationOwner(filePath: string, rootPath?: string): FileReservationRecord | undefined {
    this.recoverOrphanedReservations({ currentPid: this.ownerPid, recoverOtherPids: false });
    const found = this.activeReservationsByKey.get(this.leaseKey(filePath, rootPath));
    return found ? { ...found } : undefined;
  }

  getAllReservationHistory(): FileReservationRecord[] {
    return this.reservationHistory.map((r) => ({ ...r }));
  }

  submitProposal(input: {
    runId?: string;
    taskId: string;
    agentId: string;
    rootPath: string;
    filePath: string;
    action: 'create' | 'modify' | 'delete';
    proposedContent: string;
    expectedBaseSha256?: string | null;
    baseContent?: string;
    edits?: IncrementalEditBlock[];
    diff?: string;
  }): FileChangeProposal {
    const resolvedRoot = path.resolve(input.rootPath);
    const relPath = normalizeRelPath(input.filePath, resolvedRoot);
    const proposal: FileChangeProposal = {
      id: `prop-${crypto.randomUUID().slice(0, 8)}`,
      runId: input.runId,
      taskId: input.taskId,
      agentId: input.agentId,
      rootPath: resolvedRoot,
      filePath: relPath,
      action: input.action,
      proposedContent: input.proposedContent,
      baseSha256: input.expectedBaseSha256 ?? null,
      baseContent: input.baseContent,
      edits: input.edits,
      diff: input.diff,
      createdAt: new Date().toISOString(),
    };
    const list = this.proposalsByFile.get(relPath) || [];
    list.push(proposal);
    this.proposalsByFile.set(relPath, list);
    return proposal;
  }

  getProposalsForFile(filePath: string, rootPath?: string): FileChangeProposal[] {
    const rel = normalizeRelPath(filePath, rootPath || this.lockedRootPath);
    return (this.proposalsByFile.get(rel) || []).map((p) => ({ ...p }));
  }

  integrateProposals(filePath: string, rootPath?: string): ProposalMergeOutcome {
    const resolvedRoot = path.resolve(rootPath || this.lockedRootPath || process.cwd());
    const rel = normalizeRelPath(filePath, resolvedRoot);
    const proposals = this.proposalsByFile.get(rel) || [];
    const existingPatch = this.patchesByFile.get(rel);

    if (proposals.length === 0 && !existingPatch) {
      return {
        status: 'rejected_conflict',
        reason: `No existen propuestas ni parches para "${rel}".`,
        proposalIds: [],
      };
    }

    const absTarget = path.join(resolvedRoot, rel);
    const diskExists = fs.existsSync(absTarget) && fs.statSync(absTarget).isFile();
    const diskContent = diskExists ? fs.readFileSync(absTarget, 'utf-8') : null;
    const diskSha = diskContent !== null ? sha256Text(diskContent) : null;

    let currentMerged = existingPatch ? existingPatch.proposedContent : (diskContent ?? proposals[0].proposedContent);
    const acceptedBaseSha = existingPatch ? existingPatch.baseSha256 : diskSha;
    const proposalIds: string[] = [];

    for (const prop of proposals) {
      if (
        prop.baseSha256 !== null &&
        prop.baseSha256 !== diskSha &&
        prop.baseSha256 !== acceptedBaseSha
      ) {
        return {
          status: 'stale_base_hash',
          reason: `Propuesta ${prop.id} (${prop.agentId}) sobre "${rel}" tiene hash base obsoleto (${prop.baseSha256} vs actual ${diskSha ?? acceptedBaseSha ?? 'inexistente'}).`,
          proposalIds,
        };
      }

      if ((prop.edits && prop.edits.length > 0) || prop.diff) {
        try {
          currentMerged = applyIncrementalEditsToText(currentMerged, prop.edits, prop.diff);
          proposalIds.push(prop.id);
          continue;
        } catch (err: unknown) {
          return {
            status: 'rejected_conflict',
            reason: err instanceof Error ? err.message : `Fallo aplicando edits/diff de ${prop.agentId} sobre "${rel}".`,
            proposalIds,
          };
        }
      }

      const mergeAttempt = mergeCodeOrTextDocuments(
        prop.baseContent ?? diskContent,
        currentMerged,
        prop.proposedContent,
        rel
      );
      if (!mergeAttempt.ok || mergeAttempt.merged === undefined) {
        return {
          status: 'rejected_conflict',
          reason: mergeAttempt.reason,
          proposalIds,
          conflictingRegions: mergeAttempt.conflictingLines,
        };
      }
      currentMerged = mergeAttempt.merged;
      proposalIds.push(prop.id);
    }

    if (existingPatch) {
      existingPatch.proposedContent = currentMerged;
    }

    return {
      status: 'merged',
      mergedContent: currentMerged,
      reason: `Integradas ${proposalIds.length} propuesta(s) sobre "${rel}" sin sobrescrituras destructivas.`,
      proposalIds,
    };
  }

  stagePatch(input: StagePatchInput): PatchStageResult {
    const resolvedRoot = path.resolve(input.rootPath);
    const requiredRoot = input.authorityRootPath
      ? path.resolve(input.authorityRootPath)
      : this.lockedRootPath;

    if (requiredRoot && resolvedRoot !== requiredRoot) {
      return {
        accepted: false,
        code: 'ROOT_PATH_MISMATCH',
        reason: `Directorio raíz divergente: el agente "${input.agentId}" intentó escribir en "${resolvedRoot}", pero la raíz autorizada es "${requiredRoot}".`,
      };
    }

    const relPath = normalizeRelPath(input.filePath, resolvedRoot);
    if (!relPath || relPath === '.' || relPath.startsWith('..') || relPath.includes('/../')) {
      return {
        accepted: false,
        code: 'INVALID_PATH',
        reason: `Ruta inválida o fuera del proyecto: "${input.filePath}".`,
      };
    }

    // Check protected paths (reuses IncrementalRepair security policy)
    const protection = checkProtectedRepairPath(relPath, resolvedRoot);
    if (protection.blocked) {
      return {
        accepted: false,
        code: 'PROTECTED_PATH',
        reason: protection.reason || `Ruta protegida no modificable: "${relPath}".`,
      };
    }

    // Check authorized paths boundary for task isolation
    const authorizedPaths = (input.authorizedPaths || []).map((p) =>
      normalizeRelPath(p, resolvedRoot)
    );
    if (authorizedPaths.length > 0) {
      const allowed = authorizedPaths.some(
        (authPath) =>
          relPath === authPath ||
          (authPath.endsWith('/') && relPath.startsWith(authPath)) ||
          relPath.startsWith(`${authPath}/`)
      );
      if (!allowed) {
        return {
          accepted: false,
          code: 'UNAUTHORIZED_PATH',
          reason: `El agente "${input.agentId}" intentó modificar "${relPath}" fuera de su alcance autorizado (${authorizedPaths.join(', ')}).`,
        };
      }
    }

    // Check disk base hash for stale overwrite detection
    const absTarget = path.join(resolvedRoot, relPath);
    const baseExisted = fs.existsSync(absTarget) && fs.statSync(absTarget).isFile();
    const diskContent = baseExisted ? fs.readFileSync(absTarget, 'utf-8') : null;
    const currentDiskSha = diskContent !== null ? sha256Text(diskContent) : null;
    const existing = this.patchesByFile.get(relPath);

    if (input.expectedBaseSha256 !== undefined && input.expectedBaseSha256 !== currentDiskSha) {
      const matchesConcurrentBase =
        Boolean(input.coordinateProposals) &&
        Boolean(existing) &&
        input.expectedBaseSha256 === existing!.baseSha256;
      if (!matchesConcurrentBase) {
        return {
          accepted: false,
          code: 'STALE_BASE_HASH',
          reason: `Hash base obsoleto para "${relPath}": esperado ${input.expectedBaseSha256 ?? 'inexistente'}, actual en disco ${currentDiskSha ?? 'inexistente'}.`,
        };
      }
    }

    // Check active lease ownership if a different agent holds an exclusive lock on this file
    const activeLease = this.getReservationOwner(relPath, resolvedRoot);
    if (activeLease && activeLease.agentId !== input.agentId && !input.coordinateProposals) {
      const conflict: FileConflictRecord = {
        id: `conf-${crypto.randomUUID().slice(0, 8)}`,
        filePath: relPath,
        existingPatchId: activeLease.id,
        existingAgentId: activeLease.agentId,
        existingTaskId: activeLease.taskId,
        incomingAgentId: input.agentId,
        incomingTaskId: input.taskId,
        reason: `Conflicto de escritura concurrente sobre "${relPath}": archivo reservado por ${activeLease.agentId} (${activeLease.taskId}), nueva escritura de ${input.agentId} (${input.taskId}).`,
        detectedAt: new Date().toISOString(),
      };
      this.conflicts.push(conflict);
      return {
        accepted: false,
        code: 'FILE_CONFLICT',
        reason: conflict.reason,
        conflict,
      };
    }

    // Detect concurrent/overlapping modifications on the same file by a different agent or task
    if (existing && (existing.agentId !== input.agentId || existing.taskId !== input.taskId)) {
      if (input.coordinateProposals && existing.action !== 'delete' && input.action !== 'delete') {
        const proposal = this.submitProposal({
          runId: input.runId,
          taskId: input.taskId,
          agentId: input.agentId,
          rootPath: resolvedRoot,
          filePath: relPath,
          action: input.action,
          proposedContent: input.proposedContent,
          expectedBaseSha256: input.expectedBaseSha256,
          baseContent: input.baseContent,
          edits: input.edits,
          diff: input.diff,
        });

        let mergeAttempt: { ok: boolean; merged?: string; reason: string };
        if ((input.edits && input.edits.length > 0) || input.diff) {
          try {
            const patched = applyIncrementalEditsToText(
              existing.proposedContent,
              input.edits,
              input.diff
            );
            mergeAttempt = {
              ok: true,
              merged: patched,
              reason: `Propuesta incremental (${input.agentId}) integrada sobre versión de ${existing.agentId}.`,
            };
          } catch (editErr: unknown) {
            mergeAttempt = {
              ok: false,
              reason: editErr instanceof Error ? editErr.message : 'Fallo aplicando edición incremental sobre versión concurrente.',
            };
          }
        } else {
          const isMidRunFreshOverlap =
            input.action === 'create' ||
            (!existing.baseExisted &&
              typeof input.baseContent === 'string' &&
              input.baseContent === existing.proposedContent);
          mergeAttempt = mergeCodeOrTextDocuments(
            isMidRunFreshOverlap ? null : (input.baseContent ?? null),
            existing.proposedContent,
            input.proposedContent,
            relPath
          );
        }

        if (mergeAttempt.ok && mergeAttempt.merged !== undefined) {
          existing.proposedContent = mergeAttempt.merged;
          const mergedPatch: StagedPatch = {
            ...existing,
            authorizedPaths: Array.from(new Set([...existing.authorizedPaths, ...authorizedPaths])),
          };
          this.patchesByFile.set(relPath, mergedPatch);
          this.allPatches.push({
            ...mergedPatch,
            patchId: `patch-${crypto.randomUUID().slice(0, 8)}`,
            agentId: input.agentId,
            taskId: input.taskId,
            proposedContent: mergeAttempt.merged,
            createdAt: new Date().toISOString(),
          });
          return {
            accepted: true,
            patch: mergedPatch,
            mergedProposal: true,
            mergedContent: mergeAttempt.merged,
            proposal,
            reason: mergeAttempt.reason,
          };
        }

        const conflict: FileConflictRecord = {
          id: `conf-${crypto.randomUUID().slice(0, 8)}`,
          filePath: relPath,
          existingPatchId: existing.patchId,
          existingAgentId: existing.agentId,
          existingTaskId: existing.taskId,
          incomingAgentId: input.agentId,
          incomingTaskId: input.taskId,
          reason: `Conflicto de coordinación sobre "${relPath}" (${existing.agentId} vs ${input.agentId}): ${mergeAttempt.reason}`,
          detectedAt: new Date().toISOString(),
        };
        this.conflicts.push(conflict);
        return {
          accepted: false,
          code: 'FILE_CONFLICT',
          reason: conflict.reason,
          conflict,
          proposal,
        };
      }

      const conflict: FileConflictRecord = {
        id: `conf-${crypto.randomUUID().slice(0, 8)}`,
        filePath: relPath,
        existingPatchId: existing.patchId,
        existingAgentId: existing.agentId,
        existingTaskId: existing.taskId,
        incomingAgentId: input.agentId,
        incomingTaskId: input.taskId,
        reason: `Conflicto de escritura concurrente sobre "${relPath}": ya modificado por ${existing.agentId} (${existing.taskId}), nueva escritura de ${input.agentId} (${input.taskId}).`,
        detectedAt: new Date().toISOString(),
      };
      this.conflicts.push(conflict);
      return {
        accepted: false,
        code: 'FILE_CONFLICT',
        reason: conflict.reason,
        conflict,
      };
    }

    let reservation: FileReservationRecord | undefined;
    if (input.runId) {
      const leaseRes = this.reserveFile({
        runId: input.runId,
        agentId: input.agentId,
        taskId: input.taskId,
        rootPath: resolvedRoot,
        filePath: relPath,
        allowSameAgentReuse: true,
      });
      if (leaseRes.acquired) {
        reservation = leaseRes.reservation;
      }
    }

    const patch: StagedPatch = {
      patchId: `patch-${crypto.randomUUID().slice(0, 8)}`,
      taskId: input.taskId,
      agentId: input.agentId,
      rootPath: resolvedRoot,
      filePath: relPath,
      action: input.action,
      baseExisted,
      baseSha256: currentDiskSha,
      proposedContent: input.proposedContent,
      authorizedPaths,
      createdAt: new Date().toISOString(),
    };

    this.patchesByFile.set(relPath, patch);
    this.allPatches.push(patch);
    return { accepted: true, patch, reservation };
  }

  getPatches(): StagedPatch[] {
    return Array.from(this.patchesByFile.values()).map((p) => ({
      ...p,
      authorizedPaths: [...p.authorizedPaths],
    }));
  }

  getPatchesForTask(taskId: string): StagedPatch[] {
    return this.allPatches
      .filter((p) => p.taskId === taskId)
      .map((p) => ({ ...p, authorizedPaths: [...p.authorizedPaths] }));
  }

  getConflicts(): FileConflictRecord[] {
    return this.conflicts.map((c) => ({ ...c }));
  }

  clear(): void {
    this.patchesByFile.clear();
    this.allPatches = [];
    this.conflicts = [];
    this.proposalsByFile.clear();
    this.activeReservationsByKey.clear();
    this.reservationHistory = [];
    this.persistReservations();
  }
}

export function createDiskRollbackOps(projectPath: string): RollbackOperations {
  const root = path.resolve(projectPath);
  const resolveSafe = (relPath: string): string => {
    const target = path.resolve(root, relPath);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`Ruta fuera del directorio autorizado: ${relPath}`);
    }
    return target;
  };
  return {
    exists: (relPath) => fs.existsSync(resolveSafe(relPath)),
    readFile: (relPath) => fs.readFileSync(resolveSafe(relPath)),
    restoreFile: (relPath, content) => {
      const target = resolveSafe(relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf-8');
    },
    deleteFile: (relPath) => {
      const target = resolveSafe(relPath);
      if (fs.existsSync(target)) fs.unlinkSync(target);
    },
  };
}

function extractDeclaredExports(content: string): string[] {
  const names: string[] = [];
  const rx = /\bexport\s+(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(content)) !== null) {
    if (m[1]) names.push(m[1]);
  }
  return names;
}

function listNodePackageNamesInContent(content: string, rootPath?: string): string[] {
  const aliases = rootPath && fs.existsSync(rootPath) ? loadAllProjectAliases(rootPath) : [];
  const specs: string[] = [];
  const importRx = /(?:import\s+(?:[^'"]*?\s+from\s+)?|export\s+(?:[^'"]*?\s+from\s+)?|require\s*\()\s*['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = importRx.exec(content)) !== null) {
    const spec = m[1];
    if (
      !spec ||
      spec.startsWith('.') ||
      spec.startsWith('/') ||
      /^https?:\/\//i.test(spec) ||
      looksLikeInternalAlias(spec, aliases) ||
      isNodeBuiltinModule(spec)
    ) {
      continue;
    }
    const pkgName = spec.startsWith('@')
      ? spec.split('/').slice(0, 2).join('/')
      : spec.split('/')[0];
    if (pkgName && !isNodeBuiltinModule(pkgName)) {
      specs.push(pkgName);
    }
  }
  return Array.from(new Set(specs));
}

export interface IntegrationResult {
  status: 'INTEGRATION_COMPLETED' | 'BLOCKED' | 'FAILED';
  integrated: boolean;
  reason: string;
  appliedFiles: string[];
  checkedLinks: number;
  issues: CrossModuleLinkIssue[];
  viteConfigIssues: ViteConfigOrScriptIssue[];
  scriptIssues: ViteConfigOrScriptIssue[];
  missingDependencies: Array<{ fromFile: string; packageName: string }>;
  undeclaredDependencies: Array<{ fromFile: string; packageName: string }>;
  architectureConflicts: string[];
  conflicts: string[];
  duplicateExports: string[];
  inventory?: ProjectIntegrityInventory;
  rollbackReport?: RollbackVerificationReport;
  rollbackSnapshots: RollbackSnapshotInput[];
  durationMs: number;
}

export class MandatoryIntegrator {
  integrate(params: {
    projectPath: string;
    patches: StagedPatch[];
    skipped?: boolean;
    authority?: TechnicalAuthority;
    existingConflicts?: FileConflictRecord[];
    applyToDisk?: boolean;
  }): IntegrationResult {
    const startMs = Date.now();
    const root = path.resolve(params.projectPath);
    const applyToDisk = params.applyToDisk !== false;
    const conflicts: string[] = (params.existingConflicts || []).map((c) => c.reason);
    const duplicateExports: string[] = [];
    const undeclaredDependencies: Array<{ fromFile: string; packageName: string }> = [];
    const rollbackSnapshots: RollbackSnapshotInput[] = [];

    if (params.skipped && params.patches.length > 0) {
      return {
        status: 'BLOCKED',
        integrated: false,
        reason: 'La integración obligatoria no puede omitirse cuando existen parches o archivos modificados por los agentes.',
        appliedFiles: [],
        checkedLinks: 0,
        issues: [],
        viteConfigIssues: [],
        scriptIssues: [],
        missingDependencies: [],
        undeclaredDependencies: [],
        architectureConflicts: [],
        conflicts,
        duplicateExports,
        rollbackSnapshots,
        durationMs: Date.now() - startMs,
      };
    }

    // Check divergent root paths & duplicate file writes across distinct agents/tasks
    const seenByFile = new Map<string, StagedPatch>();
    for (const p of params.patches) {
      const patchRoot = path.resolve(p.rootPath);
      if (patchRoot !== root) {
        conflicts.push(
          `Directorio raíz divergente en parche ${p.patchId} (${p.agentId}): "${patchRoot}" vs proyecto "${root}".`
        );
      }
      const norm = normalizeRelPath(p.filePath, root);
      const protection = checkProtectedRepairPath(norm, root);
      if (protection.blocked) {
        conflicts.push(
          `Archivo protegido bloqueado en integración (${norm}): ${protection.reason || 'protegido'}`
        );
      }
      const prev = seenByFile.get(norm);
      if (prev && (prev.agentId !== p.agentId || prev.taskId !== p.taskId)) {
        conflicts.push(
          `Conflicto sin resolver en "${norm}" entre ${prev.agentId} (${prev.taskId}) y ${p.agentId} (${p.taskId}).`
        );
      } else {
        seenByFile.set(norm, p);
      }
    }

    if (conflicts.length > 0) {
      return {
        status: 'BLOCKED',
        integrated: false,
        reason: `Integración bloqueada por ${conflicts.length} conflicto(s) o violación(es) de alcance.`,
        appliedFiles: [],
        checkedLinks: 0,
        issues: [],
        viteConfigIssues: [],
        scriptIssues: [],
        missingDependencies: [],
        undeclaredDependencies: [],
        architectureConflicts: [],
        conflicts,
        duplicateExports,
        rollbackSnapshots,
        durationMs: Date.now() - startMs,
      };
    }

    // Check duplicate export symbols across newly created/modified source files in the same directory scope
    const exportOwners = new Map<string, string[]>();
    for (const p of seenByFile.values()) {
      if (p.action === 'delete' || !/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(p.filePath)) continue;
      const dirKey = path.posix.dirname(normalizeRelPath(p.filePath, root));
      for (const exp of extractDeclaredExports(p.proposedContent)) {
        const key = `${dirKey}::${exp}`;
        const owners = exportOwners.get(key) || [];
        owners.push(p.filePath);
        exportOwners.set(key, owners);
      }
    }
    for (const [key, files] of exportOwners.entries()) {
      if (files.length > 1) {
        const [, symbol] = key.split('::');
        duplicateExports.push(`Exportación duplicada "${symbol}" en: ${files.join(', ')}`);
      }
    }

    // Snapshot & apply patches to disk if requested
    const appliedFiles: string[] = [];
    const rollbackOps = createDiskRollbackOps(root);

    if (applyToDisk) {
      for (const p of seenByFile.values()) {
        const rel = normalizeRelPath(p.filePath, root);
        const abs = path.join(root, rel);
        const existed = fs.existsSync(abs) && fs.statSync(abs).isFile();
        const originalContent = existed ? fs.readFileSync(abs, 'utf-8') : '';
        rollbackSnapshots.push({ relPath: rel, existed, originalContent });

        if (p.action === 'delete') {
          if (existed) fs.unlinkSync(abs);
        } else {
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, p.proposedContent, 'utf-8');
        }
        appliedFiles.push(rel);
      }
    } else {
      for (const p of seenByFile.values()) {
        appliedFiles.push(normalizeRelPath(p.filePath, root));
      }
    }

    // Validate undeclared dependencies against package.json and TechnicalAuthority
    const allowedDeps = new Set<string>();
    const pkgPath = path.join(root, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
          peerDependencies?: Record<string, string>;
          optionalDependencies?: Record<string, string>;
        };
        for (const group of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies, pkg.optionalDependencies]) {
          for (const k of Object.keys(group || {})) allowedDeps.add(k);
        }
      } catch {
        // Leave empty so missing deps are surfaced honestly
      }
    }
    if (params.authority) {
      const bp = params.authority.getBlueprint();
      for (const k of Object.keys(bp.authorizedDependencies)) allowedDeps.add(k);
      for (const k of Object.keys(bp.authorizedDevDependencies)) allowedDeps.add(k);
    }

    if (fs.existsSync(pkgPath) || params.authority) {
      for (const p of seenByFile.values()) {
        if (p.action === 'delete' || !/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(p.filePath)) continue;
        for (const pkgName of listNodePackageNamesInContent(p.proposedContent, root)) {
          if (!allowedDeps.has(pkgName)) {
            undeclaredDependencies.push({ fromFile: normalizeRelPath(p.filePath, root), packageName: pkgName });
          }
        }
      }
    }

    // Run real cross-module compatibility, Vite config validation, AND full-project integrity inventory
    const filesToCheck = appliedFiles.filter((rel) => {
      const abs = path.join(root, rel);
      return fs.existsSync(abs) && /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(rel);
    });
    const compat = verifyCrossModuleCompatibility(root, filesToCheck);
    const viteCheck = validateViteConfigAndScripts(root);
    const inventory = fs.existsSync(root) ? runProjectIntegrityInventory(root) : undefined;
    const architectureConflicts = inventory
      ? inventory.architecture.conflicts.filter((c) => c.severity === 'critical').map((c) => c.message)
      : [];

    // Merge any project-wide undeclared deps or broken internal imports discovered by the full inventory
    const mergedIssues: CrossModuleLinkIssue[] = [...compat.issues];
    const seenIssueKeys = new Set(mergedIssues.map((i) => `${i.fromFile}::${i.importSpecifier}::${i.reason}`));
    const seenUndeclared = new Set(undeclaredDependencies.map((d) => `${d.fromFile}::${d.packageName}`));
    if (inventory) {
      for (const iss of inventory.issues) {
        if (iss.severity !== 'critical') continue;
        if (iss.code === 'UNDECLARED_DEPENDENCY' && iss.packageName) {
          const dk = `${iss.file}::${iss.packageName}`;
          if (!seenUndeclared.has(dk)) {
            seenUndeclared.add(dk);
            undeclaredDependencies.push({ fromFile: iss.file, packageName: iss.packageName });
          }
        }
        if (['MISSING_INTERNAL_MODULE', 'MISSING_EXPORT', 'ALIAS_UNCONFIGURED', 'CASING_MISMATCH', 'SYNTAX_ERROR', 'MODULE_SYSTEM_MISMATCH'].includes(iss.code)) {
          const key = `${iss.file}::${iss.specifier || iss.code}::${iss.message}`;
          if (!seenIssueKeys.has(key)) {
            seenIssueKeys.add(key);
            mergedIssues.push({
              fromFile: iss.file,
              importSpecifier: iss.specifier || iss.code,
              reason: iss.message,
              severity: 'critical',
            });
          }
        }
      }
    }

    const hasCriticalFailure =
      !compat.ok ||
      mergedIssues.some((i) => (i.severity || 'critical') === 'critical') ||
      compat.criticalCount > 0 ||
      undeclaredDependencies.length > 0 ||
      duplicateExports.length > 0 ||
      architectureConflicts.length > 0 ||
      viteCheck.viteConfigIssues.some((i) => i.severity === 'critical') ||
      viteCheck.scriptIssues.some((i) => i.severity === 'critical');

    if (hasCriticalFailure) {
      let rollbackReport: RollbackVerificationReport | undefined;
      if (applyToDisk && rollbackSnapshots.length > 0) {
        rollbackReport = executeVerifiedRollback(rollbackSnapshots, rollbackOps);
      }
      const reasons: string[] = [];
      if (mergedIssues.length > 0) reasons.push(`${mergedIssues.length} import(s)/módulo(s) roto(s)`);
      if (undeclaredDependencies.length > 0) {
        reasons.push(
          `${undeclaredDependencies.length} dependencia(s) no declarada(s): ${Array.from(new Set(undeclaredDependencies.map((d) => d.packageName))).join(', ')}`
        );
      }
      if (duplicateExports.length > 0) reasons.push(`${duplicateExports.length} exportación(es) duplicada(s)`);
      if (architectureConflicts.length > 0) reasons.push(`${architectureConflicts.length} conflicto(s) de arquitectura`);
      if (compat.criticalCount > 0) reasons.push(`${compat.criticalCount} dependencia(s) crítica(s) faltante(s)`);

      return {
        status: 'FAILED',
        integrated: false,
        reason: `Integración fallida: ${reasons.join('; ')}.${rollbackReport ? ` Rollback verificado: ${rollbackReport.allVerified ? 'sí' : 'incompleto'}.` : ''}`,
        appliedFiles: [],
        checkedLinks: Math.max(compat.checkedLinks, inventory?.checkedInternalLinks ?? 0),
        issues: mergedIssues,
        viteConfigIssues: viteCheck.viteConfigIssues,
        scriptIssues: viteCheck.scriptIssues,
        missingDependencies: compat.missingDependencies,
        undeclaredDependencies,
        architectureConflicts,
        conflicts,
        duplicateExports,
        inventory,
        rollbackReport,
        rollbackSnapshots,
        durationMs: Date.now() - startMs,
      };
    }

    return {
      status: 'INTEGRATION_COMPLETED',
      integrated: true,
      reason: `Integración completada y verificada sobre ${appliedFiles.length} archivo(s) (${Math.max(compat.checkedLinks, inventory?.checkedInternalLinks ?? 0)} enlace(s) revisado(s)).`,
      appliedFiles,
      checkedLinks: Math.max(compat.checkedLinks, inventory?.checkedInternalLinks ?? 0),
      issues: [],
      viteConfigIssues: viteCheck.viteConfigIssues,
      scriptIssues: viteCheck.scriptIssues,
      missingDependencies: compat.missingDependencies,
      undeclaredDependencies: [],
      architectureConflicts: [],
      conflicts: [],
      duplicateExports: [],
      inventory,
      rollbackSnapshots,
      durationMs: Date.now() - startMs,
    };
  }
}

export interface FreshnessCacheEntry<T = unknown> {
  key: string;
  fileHashes: Record<string, string>;
  result: T;
  computedAt: string;
}

export class FreshnessCacheValidator {
  private store = new Map<string, FreshnessCacheEntry>();

  set<T>(key: string, projectPath: string, relFilePaths: string[], result: T): FreshnessCacheEntry<T> {
    const root = path.resolve(projectPath);
    const fileHashes: Record<string, string> = {};
    for (const rel of relFilePaths) {
      const normalized = normalizeRelPath(rel, root);
      const abs = path.join(root, normalized);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        fileHashes[normalized] = sha256Text(fs.readFileSync(abs, 'utf-8'));
      } else {
        fileHashes[normalized] = '__MISSING__';
      }
    }
    const entry: FreshnessCacheEntry<T> = {
      key,
      fileHashes,
      result,
      computedAt: new Date().toISOString(),
    };
    this.store.set(key, entry);
    return entry;
  }

  getIfFresh<T = unknown>(
    key: string,
    projectPath: string
  ): { fresh: boolean; staleFiles: string[]; result: T | null; reason?: string } {
    const entry = this.store.get(key) as FreshnessCacheEntry<T> | undefined;
    if (!entry) {
      return { fresh: false, staleFiles: [], result: null, reason: 'No existe entrada en caché.' };
    }
    const root = path.resolve(projectPath);
    const staleFiles: string[] = [];
    for (const [rel, expectedHash] of Object.entries(entry.fileHashes)) {
      const abs = path.join(root, rel);
      const currentHash =
        fs.existsSync(abs) && fs.statSync(abs).isFile()
          ? sha256Text(fs.readFileSync(abs, 'utf-8'))
          : '__MISSING__';
      if (currentHash !== expectedHash) {
        staleFiles.push(rel);
      }
    }
    if (staleFiles.length > 0) {
      return {
        fresh: false,
        staleFiles,
        result: null,
        reason: `Resultado en caché obsoleto; cambiaron ${staleFiles.length} archivo(s): ${staleFiles.join(', ')}.`,
      };
    }
    return { fresh: true, staleFiles: [], result: entry.result };
  }

  clear(): void {
    this.store.clear();
  }
}

export interface AgentTaskDeliveryCheck {
  agentCompleted: boolean;
  taskCompleted: boolean;
  artifactCreated: boolean;
  status: 'TASK_COMPLETED' | 'FAILED';
  reason: string;
}

export function verifyAgentTaskDelivery(params: {
  agentId: string;
  taskId: string;
  expectsCodeArtifacts: boolean;
  agentReportedComplete: boolean;
  stagedPatches: StagedPatch[];
  deliveredFiles?: string[];
  projectPath?: string;
}): AgentTaskDeliveryCheck {
  const delivered = params.deliveredFiles || [];
  const artifactCount = params.stagedPatches.length + delivered.length;

  if (!params.agentReportedComplete) {
    return {
      agentCompleted: false,
      taskCompleted: false,
      artifactCreated: artifactCount > 0,
      status: 'FAILED',
      reason: `El agente "${params.agentId}" no finalizó la tarea "${params.taskId}".`,
    };
  }

  if (params.expectsCodeArtifacts && artifactCount === 0) {
    return {
      agentCompleted: true,
      taskCompleted: false,
      artifactCreated: false,
      status: 'FAILED',
      reason: `El agente "${params.agentId}" declaró la tarea "${params.taskId}" completada sin entregar ningún archivo ni parche verificable.`,
    };
  }

  // Real physical verification: agents cannot mark COMPLETED if their delivered files
  // are missing, syntactically invalid, have broken imports/exports, or undeclared runtime deps.
  if (params.projectPath && delivered.length > 0 && fs.existsSync(params.projectPath)) {
    const check = verifyAgentDeliveredFilesOnDisk(params.projectPath, delivered);
    if (!check.ok) {
      const reasons: string[] = [];
      if (check.missingFiles.length > 0) {
        reasons.push(`archivos inexistentes: ${check.missingFiles.join(', ')}`);
      }
      if (check.issues.length > 0) {
        reasons.push(check.issues.slice(0, 3).map((i) => i.message).join(' | '));
      }
      return {
        agentCompleted: true,
        taskCompleted: false,
        artifactCreated: check.missingFiles.length < delivered.length,
        status: 'FAILED',
        reason: `El agente "${params.agentId}" no puede marcar "${params.taskId}" como COMPLETED: ${reasons.join('; ')}.`,
      };
    }
  }

  return {
    agentCompleted: true,
    taskCompleted: true,
    artifactCreated: artifactCount > 0,
    status: 'TASK_COMPLETED',
    reason:
      artifactCount > 0
        ? `Tarea "${params.taskId}" completada y verificada con ${artifactCount} artefacto(s) real(es).`
        : `Tarea "${params.taskId}" completada (sin artefactos de código esperados).`,
  };
}

export interface DeploymentClaim {
  declared: boolean;
  executed?: boolean;
  exitCode?: number | null;
  deploymentUrl?: string;
  artifactId?: string;
  verifiedAt?: string;
}

export function validateNoFakeDeployment(claim: DeploymentClaim): {
  status: 'DEPLOYMENT_CONFIRMED' | 'BLOCKED';
  confirmed: boolean;
  reason: string;
} {
  if (!claim.declared) {
    return {
      status: 'BLOCKED',
      confirmed: false,
      reason: 'No se declaró ni ejecutó ningún despliegue.',
    };
  }
  const hasEvidence =
    claim.executed === true &&
    claim.exitCode === 0 &&
    Boolean((claim.deploymentUrl && claim.deploymentUrl.trim()) || (claim.artifactId && claim.artifactId.trim())) &&
    Boolean(claim.verifiedAt && claim.verifiedAt.trim());

  if (!hasEvidence) {
    return {
      status: 'BLOCKED',
      confirmed: false,
      reason: 'Despliegue declarado sin evidencia verificada de ejecución real (requiere executed=true, exitCode=0, URL/artifactId y verifiedAt).',
    };
  }
  return {
    status: 'DEPLOYMENT_CONFIRMED',
    confirmed: true,
    reason: `Despliegue confirmado con evidencia (${claim.deploymentUrl || claim.artifactId}).`,
  };
}
