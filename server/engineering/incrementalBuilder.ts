import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {
  extractClosedExportedMembers,
  findImportedMemberAccessMismatches,
  findSameStemExtensionCollisions,
  isBogusIdentifierFilename,
  isNodeBuiltinModule,
  loadAllProjectAliases,
  looksLikeInternalAlias,
  type ExportedMemberDescriptor,
  type ImportedBindingBindingRef,
} from './coordination/integrityInventory.ts';

export type ModuleBuildStatus =
  | 'pending'
  | 'generating'
  | 'incomplete'
  | 'verified'
  | 'failed';

export interface BuildModuleSpec {
  id: string;
  path: string;
  responsibility: string;
  dependsOnModules: string[];
  expectedExports: string[];
  status: ModuleBuildStatus;
  lineCount: number;
  checksum?: string;
  continuationCount: number;
  issues: string[];
  updatedAt: string;
}

export interface ProjectBuildManifest {
  id: string;
  runId: string;
  projectPath: string;
  projectName: string;
  createdAt: string;
  updatedAt: string;
  modules: BuildModuleSpec[];
  totalLines: number;
  verifiedCount: number;
  incompleteCount: number;
  failedCount: number;
  status: 'in_progress' | 'completed' | 'incomplete';
}

export interface FileCompletenessReport {
  filePath: string;
  complete: boolean;
  truncated: boolean;
  lineCount: number;
  charCount: number;
  issues: string[];
  syntaxErrors: Array<{ line: number; message: string }>;
  missingExports: string[];
  discoveredExports: string[];
  unbalancedDelimiters: {
    braces: number;
    parens: number;
    brackets: number;
  };
  tailSnippet: string;
}

const TRUNCATION_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\/\/\s*\.\.\.\s*(?:rest(?:o)?|existing|more|remaining|truncated|omitted|implement)/i, reason: 'Marcador de truncamiento tipo "// ... resto/existing"' },
  { re: /\/\*\s*\.\.\.\s*(?:rest(?:o)?|existing|more|truncated|omitted)[\s\S]*?\*\//i, reason: 'Bloque de comentario indicando código omitido' },
  { re: /^\s*\/\/\s*\.\.\.\s*$/m, reason: 'Comentario de elipsis "// ..." indicando código omitido' },
  { re: /<!--\s*\.\.\.\s*(?:rest|more|truncated)/i, reason: 'Comentario HTML indicando contenido omitido' },
  { re: /\b(?:TODO|FIXME):\s*(?:implement|complete|finish|add remaining)\b/i, reason: 'Marcador TODO/FIXME de implementación incompleta' },
  { re: /throw new Error\(\s*['"](?:Not implemented|TODO)['"]\s*\)/i, reason: 'Stub "Not implemented" detectado' },
  { re: /\{\s*\/\*\s*(?:TODO|FIXME|\.\.\.)\s*\*\/\s*\}/i, reason: 'Cuerpo de bloque/función vacío con marcador TODO o elipsis' },
  { re: /^\s*\/\*\s*(?:contenido(?:\s+\w+)?\s+completo|placeholder|full\s+(?:json|code|content)(?:\s+here)?)\s*\*\/\s*$/i, reason: 'Placeholder de comentario sin contenido real' },
];

export function countDelimiterBalance(code: string, ext: string): {
  braces: number;
  parens: number;
  brackets: number;
  unclosedString: boolean;
} {
  let braces = 0;
  let parens = 0;
  let brackets = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  const templateBraceStack: number[] = [];
  let inRegex = false;
  let inRegexClass = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  let lastNonWs = '';
  const isCodeLike = /\.(ts|tsx|js|jsx|mjs|cjs|css|scss|json|glsl)$/i.test(ext);
  const isJsLike = /\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(ext);
  if (!isCodeLike) {
    return { braces: 0, parens: 0, brackets: 0, unclosedString: false };
  }

  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    const next = code[i + 1] || '';

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inRegex) {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === '[') {
        inRegexClass = true;
      } else if (ch === ']') {
        inRegexClass = false;
      } else if (ch === '/' && !inRegexClass) {
        inRegex = false;
        lastNonWs = '/';
      } else if (ch === '\n') {
        inRegex = false;
        inRegexClass = false;
      }
      continue;
    }
    if ((inSingle || inDouble || inTemplate) && ch === '\\') {
      escaped = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'" || ch === '\n') {
        inSingle = false;
        lastNonWs = "'";
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"' || ch === '\n') {
        inDouble = false;
        lastNonWs = '"';
      }
      continue;
    }
    if (inTemplate) {
      if (ch === '`') {
        inTemplate = false;
        lastNonWs = '`';
      } else if (ch === '$' && next === '{') {
        templateBraceStack.push(braces);
        braces += 1;
        inTemplate = false;
        i += 1;
        lastNonWs = '{';
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (isJsLike && ch === '/' && next !== '>' && code[i - 1] !== '<') {
      const canStartRegex =
        lastNonWs === '' ||
        '(=,:;[!&|?{}\n+-*%^~'.includes(lastNonWs) ||
        /\b(?:return|case|throw|typeof|void|delete|in|of|new|yield|await)\s*$/.test(
          code.slice(Math.max(0, i - 16), i)
        );
      if (canStartRegex) {
        inRegex = true;
        inRegexClass = false;
        continue;
      }
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      continue;
    }

    if (ch === '{') braces += 1;
    else if (ch === '}') {
      braces -= 1;
      if (
        templateBraceStack.length > 0 &&
        braces === templateBraceStack[templateBraceStack.length - 1]
      ) {
        templateBraceStack.pop();
        inTemplate = true;
        continue;
      }
    } else if (ch === '(') parens += 1;
    else if (ch === ')') parens -= 1;
    else if (ch === '[') brackets += 1;
    else if (ch === ']') brackets -= 1;

    if (!/\s/.test(ch)) {
      lastNonWs = ch;
    }
  }

  return {
    braces,
    parens,
    brackets,
    unclosedString: inTemplate || inBlockComment || templateBraceStack.length > 0,
  };
}

export function extractExportedSymbols(code: string): string[] {
  const exportsSet = new Set<string>();
  const declRe =
    /export\s+(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
  for (const m of code.matchAll(declRe)) {
    if (m[1]) exportsSet.add(m[1]);
  }
  const namedRe = /export\s+(?:type\s+)?\{([^}]+)\}(?:\s+from\s+["'][^"']+["'])?/g;
  for (const m of code.matchAll(namedRe)) {
    const items = (m[1] || '').split(',');
    for (const item of items) {
      const clean = item
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/i)
        .pop()
        ?.trim();
      if (clean) exportsSet.add(clean);
    }
  }
  if (/export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["'][^"']+["']/.test(code)) {
    for (const m of code.matchAll(/export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["'][^"']+["']/g)) {
      if (m[1]) exportsSet.add(m[1]);
    }
  }
  if (/export\s+\*\s+from\s+["'][^"']+["']/.test(code)) {
    exportsSet.add('*');
  }
  if (/export\s+default\b/.test(code)) {
    exportsSet.add('default');
  }
  return Array.from(exportsSet);
}

export function checkTypeScriptSyntax(
  filePath: string,
  content: string
): Array<{ line: number; message: string }> {
  const ext = path.extname(filePath).toLowerCase();
  if (!['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    return [];
  }
  const parseWithKind = (kind: ts.ScriptKind) => {
    const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.ES2022, true, kind);
    const parseDiags =
      (sf as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics || [];
    return { sf, parseDiags };
  };
  const primaryKind =
    ext === '.tsx'
      ? ts.ScriptKind.TSX
      : ext === '.jsx'
        ? ts.ScriptKind.JSX
        : ext === '.js' || ext === '.mjs' || ext === '.cjs'
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  let { sf, parseDiags } = parseWithKind(primaryKind);
  // Allow valid JSX inside .js/.mjs files without false-positive syntax failures
  if (
    parseDiags.length > 0 &&
    (ext === '.js' || ext === '.mjs' || ext === '.cjs') &&
    /(?:return|render|createElement|\(|=>|,|:|=)\s*(?:<[A-Za-z][A-Za-z0-9._-]*[\s/>]|<>)/m.test(content) &&
    !/^\s*<!DOCTYPE\s+html/i.test(content)
  ) {
    const jsxAttempt = parseWithKind(ts.ScriptKind.JSX);
    if (jsxAttempt.parseDiags.length === 0) {
      sf = jsxAttempt.sf;
      parseDiags = [];
    }
  }
  return parseDiags.slice(0, 12).map((d) => {
    const line =
      typeof d.start === 'number'
        ? sf.getLineAndCharacterOfPosition(d.start).line + 1
        : 1;
    return {
      line,
      message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
    };
  });
}

export function inspectFileCompleteness(
  filePath: string,
  content: string,
  expectedExports: string[] = []
): FileCompletenessReport {
  const normalized = String(content || '');
  const trimmed = normalized.trim();
  const lines = normalized.split(/\r?\n/);
  const ext = path.extname(filePath).toLowerCase();
  const issues: string[] = [];
  let truncated = false;

  if (!trimmed) {
    issues.push('Archivo vacío sin contenido.');
    truncated = true;
  }

  for (const pat of TRUNCATION_PATTERNS) {
    if (pat.re.test(normalized)) {
      issues.push(pat.reason);
      truncated = true;
    }
  }

  if (/\.html?$/i.test(ext)) {
    if (!/<\/html>\s*$/i.test(trimmed)) {
      issues.push('Documento HTML sin etiqueta de cierre </html>.');
      truncated = true;
    }
    const openScripts = (normalized.match(/<script\b/gi) || []).length;
    const closeScripts = (normalized.match(/<\/script>/gi) || []).length;
    if (openScripts > closeScripts) {
      issues.push(`Etiqueta <script> sin cerrar (${openScripts} abiertas vs ${closeScripts} cerradas).`);
      truncated = true;
    }
  }

  if (/\.(?:js|jsx|mjs|cjs|ts|tsx|json|css)$/i.test(ext)) {
    if (/^(?:<!DOCTYPE\s+html|<html\b)/i.test(trimmed)) {
      issues.push('Documento HTML guardado erróneamente dentro de un archivo de código/configuración.');
      truncated = true;
    }
  }

  if (ext === '.json') {
    try {
      JSON.parse(normalized);
    } catch (err: unknown) {
      issues.push(`JSON inválido o truncado: ${err instanceof Error ? err.message : String(err)}`);
      truncated = true;
    }
  }

  const balance = countDelimiterBalance(normalized, ext);
  if (balance.braces !== 0) {
    issues.push(`Llaves desbalanceadas (diferencia { vs }: ${balance.braces}).`);
    truncated = true;
  }
  if (balance.parens !== 0) {
    issues.push(`Paréntesis desbalanceados (diferencia ( vs ): ${balance.parens}).`);
    truncated = true;
  }
  if (balance.brackets !== 0) {
    issues.push(`Corchetes desbalanceados (diferencia [ vs ]: ${balance.brackets}).`);
    truncated = true;
  }
  if (balance.unclosedString) {
    issues.push('Template literal o comentario multilínea sin cerrar.');
    truncated = true;
  }

  const syntaxErrors = checkTypeScriptSyntax(filePath, normalized);
  if (syntaxErrors.length > 0) {
    for (const se of syntaxErrors.slice(0, 4)) {
      issues.push(`Sintaxis L${se.line}: ${se.message}`);
    }
    if (
      syntaxErrors.some((s) =>
        /expected|unterminated|end of file|closing/i.test(s.message)
      )
    ) {
      truncated = true;
    }
  }

  const discoveredExports = extractExportedSymbols(normalized);
  const missingExports = expectedExports.filter(
    (exp) => !discoveredExports.includes(exp)
  );
  if (missingExports.length > 0) {
    issues.push(`Faltan exportaciones esperadas: ${missingExports.join(', ')}.`);
  }

  return {
    filePath,
    complete: issues.length === 0,
    truncated,
    lineCount: lines.length,
    charCount: normalized.length,
    issues,
    syntaxErrors,
    missingExports,
    discoveredExports,
    unbalancedDelimiters: {
      braces: balance.braces,
      parens: balance.parens,
      brackets: balance.brackets,
    },
    tailSnippet: lines.slice(-18).join('\n'),
  };
}

export function buildContinuationPrompt(
  report: FileCompletenessReport,
  moduleSpec?: BuildModuleSpec
): string {
  const expectedLine =
    moduleSpec && moduleSpec.expectedExports.length > 0
      ? `\nExportaciones requeridas: ${moduleSpec.expectedExports.join(', ')}.`
      : '';
  return [
    `CONTINUACIÓN OBLIGATORIA SIN TRUNCAMIENTO para "${report.filePath}".`,
    `El archivo actual quedó incompleto (${report.lineCount} líneas). Problemas detectados:`,
    ...report.issues.map((i) => `- ${i}`),
    expectedLine,
    `\nÚltimas líneas ya escritas en "${report.filePath}":\n\`\`\`\n${report.tailSnippet}\n\`\`\``,
    `\nINSTRUCCIÓN: Devuelve el archivo COMPLETO y sintácticamente cerrado dentro de \`\`\`minato-actions (o únicamente la continuación limpia marcada con "// MINATO_CONTINUATION_APPEND" si solo falta el cierre final), sin "..." ni placeholders ni TODOs.`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function mergeContinuedContent(
  existingContent: string,
  incomingContent: string
): string {
  const marker = '// MINATO_CONTINUATION_APPEND';
  const idx = incomingContent.indexOf(marker);
  if (idx >= 0) {
    const appendPart = incomingContent.slice(idx + marker.length).replace(/^\r?\n/, '');
    return `${existingContent.replace(/\s+$/, '')}\n${appendPart}`;
  }
  return incomingContent;
}

export interface CrossModuleLinkIssue {
  fromFile: string;
  importSpecifier: string;
  reason: string;
  severity?: 'critical' | 'warning' | 'optional';
}

export type DependencyIssueCategory = 'runtime' | 'build' | 'test_dev' | 'optional';
export type DependencyIssueSeverity = 'critical' | 'warning' | 'optional';

export interface ClassifiedMissingDependency {
  fromFile: string;
  packageName: string;
  category: DependencyIssueCategory;
  severity: DependencyIssueSeverity;
  reason: string;
}

export interface ViteConfigOrScriptIssue {
  file: string;
  severity: 'critical' | 'warning';
  code: string;
  reason: string;
}

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[jt]sx?$/i;
const BUILD_CONFIG_FILE_RE = /(?:^|\/)(?:vite|vitest|postcss|tailwind|rollup|webpack|esbuild|babel|jest)\.config\.[cm]?[jt]s$/i;
const KNOWN_TEST_PACKAGES = new Set([
  '@testing-library/react',
  '@testing-library/jest-dom',
  '@testing-library/user-event',
  '@testing-library/dom',
  'vitest',
  'jest',
  '@jest/globals',
  'supertest',
  'msw',
  'jsdom',
  'happy-dom',
]);
const KNOWN_BUILD_PACKAGES = new Set([
  'vite',
  '@vitejs/plugin-react',
  '@vitejs/plugin-react-swc',
  '@vitejs/plugin-vue',
  'typescript',
  'esbuild',
  'tailwindcss',
  '@tailwindcss/vite',
  'postcss',
  'autoprefixer',
  'tsx',
  'ts-node',
]);
const SCRIPT_CLI_TO_PKG: Array<{ cli: RegExp; pkg: string; label: string }> = [
  { cli: /(?:^|[;&|]\s*|\bnpx\s+)vite(?:\s|$)/, pkg: 'vite', label: 'vite' },
  { cli: /(?:^|[;&|]\s*|\bnpx\s+)vitest(?:\s|$)/, pkg: 'vitest', label: 'vitest' },
  { cli: /(?:^|[;&|]\s*|\bnpx\s+)tsc(?:\s|$)/, pkg: 'typescript', label: 'typescript (tsc)' },
  { cli: /(?:^|[;&|]\s*|\bnpx\s+)tsx(?:\s|$)/, pkg: 'tsx', label: 'tsx' },
  { cli: /(?:^|[;&|]\s*|\bnpx\s+)esbuild(?:\s|$)/, pkg: 'esbuild', label: 'esbuild' },
];

export function extractPackageNameFromSpecifier(spec: string): string {
  const clean = String(spec || '').trim();
  if (!clean) return '';
  if (clean.startsWith('@')) return clean.split('/').slice(0, 2).join('/');
  return clean.split('/')[0];
}

export function validateViteConfigAndScripts(projectPath: string): {
  viteConfigIssues: ViteConfigOrScriptIssue[];
  scriptIssues: ViteConfigOrScriptIssue[];
} {
  const viteConfigIssues: ViteConfigOrScriptIssue[] = [];
  const scriptIssues: ViteConfigOrScriptIssue[] = [];
  const pkgPath = path.join(projectPath, 'package.json');
  let allDeclared = new Set<string>();
  let pkgScripts: Record<string, string> = {};

  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      allDeclared = new Set([
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.devDependencies || {}),
        ...Object.keys(pkg.peerDependencies || {}),
        ...Object.keys(pkg.optionalDependencies || {}),
      ]);
      pkgScripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};

      for (const [scriptName, cmd] of Object.entries(pkgScripts)) {
        if (typeof cmd !== 'string' || !cmd.trim()) {
          scriptIssues.push({
            file: 'package.json',
            severity: 'warning',
            code: 'EMPTY_SCRIPT',
            reason: `El script "${scriptName}" en package.json está vacío.`,
          });
          continue;
        }
        for (const rule of SCRIPT_CLI_TO_PKG) {
          if (rule.cli.test(cmd) && !allDeclared.has(rule.pkg)) {
            const isTestOnly = scriptName === 'test' || scriptName.startsWith('test:');
            scriptIssues.push({
              file: 'package.json',
              severity: isTestOnly ? 'warning' : 'critical',
              code: 'SCRIPT_MISSING_BINARY_PKG',
              reason: `El script "${scriptName}" ejecuta "${rule.label}" pero "${rule.pkg}" no está declarado en dependencies ni devDependencies.`,
            });
          }
        }
      }
    } catch (err: unknown) {
      scriptIssues.push({
        file: 'package.json',
        severity: 'critical',
        code: 'INVALID_PACKAGE_JSON',
        reason: `package.json inválido: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const cfgFile of ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs']) {
    const absCfg = path.join(projectPath, cfgFile);
    if (!fs.existsSync(absCfg)) continue;
    let content = '';
    try {
      content = fs.readFileSync(absCfg, 'utf-8');
    } catch {
      continue;
    }
    const syntaxErrs = checkTypeScriptSyntax(cfgFile, content);
    if (syntaxErrs.length > 0) {
      viteConfigIssues.push({
        file: cfgFile,
        severity: 'critical',
        code: 'VITE_CONFIG_SYNTAX_ERROR',
        reason: `Error de sintaxis en ${cfgFile} (línea ${syntaxErrs[0].line}): ${syntaxErrs[0].message}`,
      });
    }
    if (!/export\s+default\b/.test(content) && !/module\.exports\s*=/.test(content)) {
      viteConfigIssues.push({
        file: cfgFile,
        severity: 'critical',
        code: 'VITE_CONFIG_NO_EXPORT',
        reason: `${cfgFile} no contiene "export default" ni "module.exports".`,
      });
    }
    if (fs.existsSync(pkgPath)) {
      for (const m of content.matchAll(/(?:import\s+(?:[\s\S]*?from\s+)?|require\s*\(\s*)["']([^"']+)["']/g)) {
        const spec = m[1];
        if (!spec || spec.startsWith('.') || spec.startsWith('node:')) continue;
        const pkgName = extractPackageNameFromSpecifier(spec);
        if (!pkgName || allDeclared.has(pkgName)) continue;
        const alreadyReported = viteConfigIssues.some(
          (i) => i.file === cfgFile && i.reason.includes(`"${pkgName}"`)
        );
        if (!alreadyReported) {
          viteConfigIssues.push({
            file: cfgFile,
            severity: 'critical',
            code: 'VITE_CONFIG_MISSING_DEP',
            reason: `Dependencia de configuración "${pkgName}" importada en ${cfgFile} no está declarada en package.json.`,
          });
        }
      }
    }
  }

  return { viteConfigIssues, scriptIssues };
}

export function verifyCrossModuleCompatibility(
  projectPath: string,
  filePaths: string[]
): {
  ok: boolean;
  checkedLinks: number;
  issues: CrossModuleLinkIssue[];
  missingDependencies: Array<{ fromFile: string; packageName: string }>;
  classifiedMissingDependencies: ClassifiedMissingDependency[];
  viteConfigIssues: ViteConfigOrScriptIssue[];
  scriptIssues: ViteConfigOrScriptIssue[];
  criticalCount: number;
  warningCount: number;
  optionalCount: number;
} {
  const issues: CrossModuleLinkIssue[] = [];
  const missingDependencies: Array<{ fromFile: string; packageName: string }> = [];
  const classifiedMissingDependencies: ClassifiedMissingDependency[] = [];
  const seenMissingPkgFile = new Set<string>();
  let checkedLinks = 0;
  const exportCache = new Map<string, Set<string>>();
  const dirEntriesCache = new Map<string, Set<string>>();

  // Optional package.json declared dependency sets for bare-import validation
  let declaredPkgDeps: Set<string> | null = null;
  let declaredOptionalDeps = new Set<string>();
  try {
    const pkgPath = path.join(projectPath, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      declaredOptionalDeps = new Set(Object.keys(pkg.optionalDependencies || {}));
      declaredPkgDeps = new Set([
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.devDependencies || {}),
        ...Object.keys(pkg.peerDependencies || {}),
        ...Object.keys(pkg.optionalDependencies || {}),
      ]);
    }
  } catch {
    declaredPkgDeps = null;
  }

  const { viteConfigIssues, scriptIssues } = validateViteConfigAndScripts(projectPath);
  const projectAliases = fs.existsSync(projectPath) ? loadAllProjectAliases(projectPath) : [];

  const getDirEntries = (absDir: string): Set<string> => {
    const cached = dirEntriesCache.get(absDir);
    if (cached) return cached;
    try {
      const entries = new Set(fs.readdirSync(absDir));
      dirEntriesCache.set(absDir, entries);
      return entries;
    } catch {
      return new Set<string>();
    }
  };

  const hasExactCasing = (relPath: string): { exact: boolean; actualPath?: string } => {
    const parts = relPath.split('/').filter(Boolean);
    let currentAbs = projectPath;
    const actualParts: string[] = [];
    for (const part of parts) {
      const entries = getDirEntries(currentAbs);
      if (entries.has(part)) {
        actualParts.push(part);
        currentAbs = path.join(currentAbs, part);
        continue;
      }
      const lower = part.toLowerCase();
      const ciMatch = Array.from(entries).find((e) => e.toLowerCase() === lower);
      if (ciMatch) {
        actualParts.push(ciMatch);
        return { exact: false, actualPath: [...actualParts, ...parts.slice(actualParts.length)].join('/') };
      }
      return { exact: false };
    }
    return { exact: true, actualPath: actualParts.join('/') };
  };

  const resolveRelativeTarget = (
    fromRel: string,
    spec: string
  ): { resolved: string | null; casingMismatch?: string } => {
    const baseDir = path.posix.dirname(fromRel.replace(/\\/g, '/'));
    const joined = path.posix.normalize(
      baseDir === '.' ? spec : `${baseDir}/${spec}`
    );
    const candidates = path.posix.extname(joined)
      ? joined.endsWith('.js')
        ? [joined, `${joined.slice(0, -3)}.ts`, `${joined.slice(0, -3)}.tsx`]
        : [joined]
      : [
          joined,
          `${joined}.ts`,
          `${joined}.tsx`,
          `${joined}.js`,
          `${joined}.jsx`,
          `${joined}.mjs`,
          `${joined}.cjs`,
          `${joined}/index.ts`,
          `${joined}/index.tsx`,
          `${joined}/index.js`,
          `${joined}/index.jsx`,
        ];
    for (const c of candidates) {
      const abs = path.join(projectPath, c);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const casing = hasExactCasing(c);
        if (!casing.exact && casing.actualPath) {
          return { resolved: casing.actualPath, casingMismatch: casing.actualPath };
        }
        return { resolved: c };
      }
    }
    return { resolved: null };
  };

  const resolveAliasTarget = (
    spec: string
  ): { resolved: string | null; aliasUnconfigured?: boolean; casingMismatch?: string } => {
    let matched = false;
    for (const rule of projectAliases) {
      let tail: string | null = null;
      if (rule.isPrefix && spec.startsWith(rule.find)) {
        tail = spec.slice(rule.find.length);
      } else if (!rule.isPrefix && spec === rule.find) {
        tail = '';
      } else if (!rule.isPrefix && spec.startsWith(`${rule.find}/`)) {
        tail = spec.slice(rule.find.length + 1);
      }
      if (tail === null) continue;
      matched = true;
      for (const dir of rule.targets) {
        const absBase = path.join(dir, tail);
        const relBase = path.relative(projectPath, absBase).replace(/\\/g, '/');
        if (relBase.startsWith('..')) continue;
        const hit = resolveRelativeTarget('index.ts', `./${relBase}`);
        if (hit.resolved) return hit;
      }
    }
    return matched ? { resolved: null } : { resolved: null, aliasUnconfigured: true };
  };

  const getExportsFor = (relTarget: string, visited = new Set<string>()): Set<string> => {
    if (visited.has(relTarget)) return new Set<string>();
    const cached = exportCache.get(relTarget);
    if (cached) return cached;
    visited.add(relTarget);
    try {
      const content = fs.readFileSync(path.join(projectPath, relTarget), 'utf-8');
      const set = new Set(extractExportedSymbols(content));
      // Follow `export * from '...'` re-exports safely
      if (set.has('*')) {
        for (const rm of content.matchAll(/export\s+\*\s+from\s+["'](\.{1,2}\/[^"']+)["']/g)) {
          const reResolved = resolveRelativeTarget(relTarget, rm[1]).resolved;
          if (reResolved) {
            for (const sym of getExportsFor(reResolved, visited)) {
              if (sym !== 'default' && sym !== '*') set.add(sym);
            }
          }
        }
      }
      exportCache.set(relTarget, set);
      return set;
    } catch {
      return new Set<string>();
    }
  };

  const classifyMissingDep = (
    fromRel: string,
    pkgName: string,
    isDynamic: boolean
  ): { category: DependencyIssueCategory; severity: DependencyIssueSeverity } => {
    if (declaredOptionalDeps.has(pkgName)) {
      return { category: 'optional', severity: 'optional' };
    }
    const isTestFile = TEST_FILE_RE.test(fromRel);
    if (isTestFile || KNOWN_TEST_PACKAGES.has(pkgName)) {
      return {
        category: 'test_dev',
        severity: isTestFile ? 'warning' : 'critical',
      };
    }
    if (BUILD_CONFIG_FILE_RE.test(fromRel) || KNOWN_BUILD_PACKAGES.has(pkgName)) {
      return { category: 'build', severity: 'critical' };
    }
    if (isDynamic) {
      return { category: 'optional', severity: 'optional' };
    }
    return { category: 'runtime', severity: 'critical' };
  };

  const recordMissingDep = (fromRel: string, spec: string, isDynamic = false) => {
    if (!declaredPkgDeps || isNodeBuiltinModule(spec)) {
      return;
    }
    if (/^https?:\/\//i.test(spec) || looksLikeInternalAlias(spec, projectAliases)) return;
    const pkgName = extractPackageNameFromSpecifier(spec);
    if (!pkgName || isNodeBuiltinModule(pkgName) || declaredPkgDeps.has(pkgName)) return;
    const dedup = `${fromRel}::${pkgName}`;
    if (seenMissingPkgFile.has(dedup)) return;
    seenMissingPkgFile.add(dedup);
    const { category, severity } = classifyMissingDep(fromRel, pkgName, isDynamic);
    const reason = `Dependencia ${category === 'test_dev' ? 'de pruebas' : category === 'build' ? 'de compilación' : category === 'optional' ? 'opcional' : 'externa'} "${pkgName}" importada en ${fromRel} no está declarada en package.json.`;
    missingDependencies.push({ fromFile: fromRel, packageName: pkgName });
    classifiedMissingDependencies.push({ fromFile: fromRel, packageName: pkgName, category, severity, reason });
    issues.push({
      fromFile: fromRel,
      importSpecifier: spec,
      reason,
      severity,
    });
  };

  // Match all static import/re-export forms:
  // - import Default from 'mod'
  // - import { a, b as c } from 'mod'
  // - import Default, { a, b } from 'mod'
  // - import * as ns from 'mod'
  // - import Default, * as ns from 'mod'
  // - export { a, b } from 'mod'
  // - export * from 'mod'
  const clauseFromRe =
    /(?:import|export)\s+(?:type\s+)?(?:([A-Za-z_$][\w$]*)\s*,\s*)?(?:\{([^}]*)\}|\*\s+as\s+[A-Za-z_$][\w$]*|\*|([A-Za-z_$][\w$]*))\s+from\s+["']([^"']+)["']/g;
  const sideEffectImportRe = /(?:^|\n)\s*import\s+["']([^"']+)["']/g;
  const dynamicOrRequireRe = /(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;

  for (const rel of filePaths) {
    if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(rel)) continue;
    let content = '';
    try {
      content = fs.readFileSync(path.join(projectPath, rel), 'utf-8');
    } catch {
      continue;
    }

    const inspectAlias = (
      spec: string,
      defaultName: string,
      namedGroup: string,
      isExportFrom: boolean
    ) => {
      checkedLinks += 1;
      const res = resolveAliasTarget(spec);
      if (res.aliasUnconfigured) {
        issues.push({
          fromFile: rel,
          importSpecifier: spec,
          reason: `Alias interno "${spec}" no está configurado en tsconfig.json, jsconfig.json ni vite.config.*`,
          severity: 'critical',
        });
        return;
      }
      if (!res.resolved) {
        issues.push({
          fromFile: rel,
          importSpecifier: spec,
          reason: `Módulo destino no encontrado para alias: "${spec}"`,
          severity: 'critical',
        });
        return;
      }
      const targetExports = getExportsFor(res.resolved);
      if (!isExportFrom && defaultName && !targetExports.has('default')) {
        issues.push({
          fromFile: rel,
          importSpecifier: spec,
          reason: `Importación por defecto "${defaultName}" no exportada (falta "export default") en ${res.resolved}.`,
          severity: 'critical',
        });
      }
      if (namedGroup) {
        for (const rawSym of namedGroup.split(',')) {
          const sym = rawSym
            .trim()
            .replace(/^type\s+/, '')
            .split(/\s+as\s+/i)[0]
            ?.trim();
          if (!sym || sym === 'default') continue;
          if (!targetExports.has(sym) && !targetExports.has('*')) {
            issues.push({
              fromFile: rel,
              importSpecifier: `${spec} -> ${sym}`,
              reason: `Símbolo "${sym}" importado en ${rel} no está exportado por ${res.resolved}.`,
              severity: 'critical',
            });
          }
        }
      }
    };

    const inspectRelative = (
      spec: string,
      defaultName: string,
      namedGroup: string,
      isExportFrom: boolean
    ) => {
      checkedLinks += 1;
      const { resolved: targetRel, casingMismatch } = resolveRelativeTarget(rel, spec);
      if (!targetRel) {
        issues.push({
          fromFile: rel,
          importSpecifier: spec,
          reason: `Módulo destino no encontrado: "${spec}"`,
          severity: 'critical',
        });
        return;
      }
      if (casingMismatch) {
        issues.push({
          fromFile: rel,
          importSpecifier: spec,
          reason: `Mayúsculas/minúsculas no coinciden para "${spec}" (archivo real: "${casingMismatch}").`,
          severity: 'critical',
        });
      }
      const targetExports = getExportsFor(targetRel);
      if (!isExportFrom && defaultName && !targetExports.has('default')) {
        issues.push({
          fromFile: rel,
          importSpecifier: spec,
          reason: `Importación por defecto "${defaultName}" no exportada (falta "export default") en ${targetRel}.`,
          severity: 'critical',
        });
      }
      if (namedGroup) {
        for (const rawSym of namedGroup.split(',')) {
          const sym = rawSym
            .trim()
            .replace(/^type\s+/, '')
            .split(/\s+as\s+/i)[0]
            ?.trim();
          if (!sym || sym === 'default') continue;
          if (!targetExports.has(sym) && !targetExports.has('*')) {
            issues.push({
              fromFile: rel,
              importSpecifier: `${spec} -> ${sym}`,
              reason: `Símbolo "${sym}" importado en ${rel} no está exportado por ${targetRel}.`,
              severity: 'critical',
            });
          }
        }
      }
    };

    for (const m of content.matchAll(clauseFromRe)) {
      const fullMatch = m[0] || '';
      const isExportFrom = /^\s*export\b/.test(fullMatch);
      const isTypeOnly = /^\s*(?:import|export)\s+type\b/.test(fullMatch);
      const defaultName = m[1] || m[3] || '';
      const namedGroup = m[2] || '';
      const spec = m[4];
      if (!spec || /\.(css|scss|sass|less|json|svg|png|jpg|jpeg|webp|gif|ico|woff2?|ttf)$/i.test(spec)) {
        continue;
      }
      if (spec.startsWith('./') || spec.startsWith('../')) {
        inspectRelative(spec, defaultName, namedGroup, isExportFrom);
      } else if (looksLikeInternalAlias(spec, projectAliases)) {
        inspectAlias(spec, defaultName, namedGroup, isExportFrom);
      } else if (!isTypeOnly) {
        recordMissingDep(rel, spec, false);
      }
    }

    for (const m of content.matchAll(sideEffectImportRe)) {
      const spec = m[1];
      if (!spec || /\.(css|scss|sass|less|json|svg|png|jpg|jpeg|webp|gif|ico|woff2?|ttf)$/i.test(spec)) {
        continue;
      }
      if (spec.startsWith('./') || spec.startsWith('../')) {
        inspectRelative(spec, '', '', false);
      } else if (looksLikeInternalAlias(spec, projectAliases)) {
        inspectAlias(spec, '', '', false);
      } else {
        recordMissingDep(rel, spec, false);
      }
    }

    for (const m of content.matchAll(dynamicOrRequireRe)) {
      const spec = m[1];
      if (!spec || /\.(css|scss|sass|less|json|svg|png|jpg|jpeg|webp|gif|ico|woff2?|ttf)$/i.test(spec)) {
        continue;
      }
      const isDynamicImport = /^\s*import\s*\(/.test(m[0] || '');
      if (spec.startsWith('./') || spec.startsWith('../')) {
        inspectRelative(spec, '', '', false);
      } else if (looksLikeInternalAlias(spec, projectAliases)) {
        inspectAlias(spec, '', '', false);
      } else {
        recordMissingDep(rel, spec, isDynamicImport);
      }
    }
  }

  // Flag bogus JS-identifier root filenames (e.g. "React.lazy") and same-stem extension collisions
  for (const rel of filePaths) {
    if (isBogusIdentifierFilename(rel)) {
      issues.push({
        fromFile: rel,
        importSpecifier: rel,
        reason: `Archivo inválido con nombre de identificador JS/React detectado en raíz: "${rel}".`,
        severity: 'critical',
      });
    }
  }
  for (const col of findSameStemExtensionCollisions(filePaths)) {
    issues.push({
      fromFile: col.group[0],
      importSpecifier: col.group[1],
      reason: `Colisión de extensiones para el mismo módulo en la misma carpeta: ${col.group.join(' y ')}. Consolida en un único archivo.`,
      severity: 'critical',
    });
  }

  // Verify imported object/namespace member accesses (e.g. storageService.getTasks())
  const closedMemberCache = new Map<string, ExportedMemberDescriptor>();
  const getClosedDescriptor = (relTarget: string) => {
    let cached = closedMemberCache.get(relTarget);
    if (!cached) {
      try {
        const targetText = fs.readFileSync(path.join(projectPath, relTarget), 'utf-8');
        cached = extractClosedExportedMembers(relTarget, targetText);
      } catch {
        cached = { namedMembers: new Map(), defaultMembers: null };
      }
      closedMemberCache.set(relTarget, cached);
    }
    const exports = getExportsFor(relTarget);
    return {
      exports,
      namedMembers: cached.namedMembers,
      defaultMembers: cached.defaultMembers,
      hasStarReexport: exports.has('*'),
    };
  };

  for (const rel of filePaths) {
    if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(rel)) continue;
    let content = '';
    try {
      content = fs.readFileSync(path.join(projectPath, rel), 'utf-8');
    } catch {
      continue;
    }
    const ext = path.extname(rel).toLowerCase();
    const sk =
      ext === '.tsx'
        ? ts.ScriptKind.TSX
        : ext === '.jsx'
          ? ts.ScriptKind.JSX
          : ext === '.js' || ext === '.mjs' || ext === '.cjs'
            ? ts.ScriptKind.JS
            : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2022, true, sk);
    const bindings: ImportedBindingBindingRef[] = [];
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const spec = st.moduleSpecifier.text;
      const clause = st.importClause;
      if (!clause || clause.isTypeOnly) continue;
      if (/\.(css|scss|sass|less|json|svg|png|jpg|jpeg|webp|gif|ico|woff2?|ttf)$/i.test(spec)) continue;
      let resolvedTarget: string | null = null;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        resolvedTarget = resolveRelativeTarget(rel, spec).resolved;
      } else if (looksLikeInternalAlias(spec, projectAliases)) {
        resolvedTarget = resolveAliasTarget(spec).resolved;
      }
      if (!resolvedTarget || !/\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(resolvedTarget)) continue;
      if (clause.name) {
        bindings.push({
          localName: clause.name.text,
          specifier: spec,
          resolvedTarget,
          importedName: 'default',
        });
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          bindings.push({
            localName: clause.namedBindings.name.text,
            specifier: spec,
            resolvedTarget,
            importedName: '*',
          });
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            bindings.push({
              localName: el.name.text,
              specifier: spec,
              resolvedTarget,
              importedName: (el.propertyName || el.name).text,
            });
          }
        }
      }
    }
    if (bindings.length > 0) {
      const mismatches = findImportedMemberAccessMismatches({
        fileRel: rel,
        content,
        bindings,
        getTargetDescriptor: getClosedDescriptor,
      });
      for (const mm of mismatches) {
        const availableStr =
          mm.availableMembers.length > 0 ? mm.availableMembers.join(', ') : '(ninguno)';
        issues.push({
          fromFile: mm.file,
          importSpecifier: `${mm.specifier} -> ${mm.localName}.${mm.propertyName}`,
          reason: `La propiedad/método ".${mm.propertyName}" usada en "${mm.localName}" (${mm.file}:${mm.line}) no existe en ${mm.targetFile} (miembros exportados: ${availableStr}).`,
          severity: 'critical',
        });
      }
    }
  }

  for (const vi of viteConfigIssues) {
    issues.push({
      fromFile: vi.file,
      importSpecifier: vi.code,
      reason: vi.reason,
      severity: vi.severity,
    });
  }
  for (const si of scriptIssues) {
    issues.push({
      fromFile: si.file,
      importSpecifier: si.code,
      reason: si.reason,
      severity: si.severity,
    });
  }

  const criticalCount = issues.filter((i) => (i.severity || 'critical') === 'critical').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const optionalCount = issues.filter((i) => i.severity === 'optional').length;

  return {
    ok: criticalCount === 0,
    checkedLinks,
    issues,
    missingDependencies,
    classifiedMissingDependencies,
    viteConfigIssues,
    scriptIssues,
    criticalCount,
    warningCount,
    optionalCount,
  };
}

export class IncrementalBuildTracker {
  createManifest(params: {
    runId: string;
    projectPath: string;
    modules: Array<{
      path: string;
      responsibility: string;
      dependsOnModules?: string[];
      expectedExports?: string[];
    }>;
  }): ProjectBuildManifest {
    const now = new Date().toISOString();
    const modules: BuildModuleSpec[] = params.modules.map((m, idx) => ({
      id: `mod-${idx + 1}-${crypto.createHash('sha1').update(m.path).digest('hex').slice(0, 6)}`,
      path: m.path.replace(/^\.\//, ''),
      responsibility: m.responsibility,
      dependsOnModules: m.dependsOnModules || [],
      expectedExports: m.expectedExports || [],
      status: 'pending',
      lineCount: 0,
      continuationCount: 0,
      issues: [],
      updatedAt: now,
    }));

    return {
      id: `manifest-${crypto.randomUUID().slice(0, 10)}`,
      runId: params.runId,
      projectPath: params.projectPath,
      projectName: path.basename(params.projectPath || 'workspace'),
      createdAt: now,
      updatedAt: now,
      modules,
      totalLines: 0,
      verifiedCount: 0,
      incompleteCount: 0,
      failedCount: 0,
      status: 'in_progress',
    };
  }

  recordModuleResult(
    manifest: ProjectBuildManifest,
    modulePath: string,
    content: string
  ): { manifest: ProjectBuildManifest; report: FileCompletenessReport } {
    const cleanPath = modulePath.replace(/^\.\//, '');
    let mod = manifest.modules.find((m) => m.path === cleanPath);
    if (!mod) {
      mod = {
        id: `mod-${manifest.modules.length + 1}-${crypto.createHash('sha1').update(cleanPath).digest('hex').slice(0, 6)}`,
        path: cleanPath,
        responsibility: 'Módulo generado incrementalmente',
        dependsOnModules: [],
        expectedExports: [],
        status: 'pending',
        lineCount: 0,
        continuationCount: 0,
        issues: [],
        updatedAt: new Date().toISOString(),
      };
      manifest.modules.push(mod);
    }

    const report = inspectFileCompleteness(cleanPath, content, mod.expectedExports);
    mod.lineCount = report.lineCount;
    mod.checksum = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
    mod.issues = report.issues;
    mod.status = report.complete ? 'verified' : report.truncated ? 'incomplete' : 'failed';
    if (!report.complete) mod.continuationCount += 1;
    mod.updatedAt = new Date().toISOString();

    manifest.totalLines = manifest.modules.reduce((acc, m) => acc + m.lineCount, 0);
    manifest.verifiedCount = manifest.modules.filter((m) => m.status === 'verified').length;
    manifest.incompleteCount = manifest.modules.filter((m) => m.status === 'incomplete').length;
    manifest.failedCount = manifest.modules.filter((m) => m.status === 'failed').length;
    manifest.updatedAt = new Date().toISOString();
    manifest.status =
      manifest.modules.length > 0 &&
      manifest.modules.every((m) => m.status === 'verified')
        ? 'completed'
        : 'incomplete';

    return { manifest, report };
  }
}
