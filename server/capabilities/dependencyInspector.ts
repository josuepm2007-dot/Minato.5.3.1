import fs from 'node:fs';
import path from 'node:path';
import {
  isNodeBuiltinModule,
  loadAllProjectAliases,
  looksLikeInternalAlias,
  type AliasMappingRule,
} from '../engineering/coordination/integrityInventory.ts';

export interface DependencyCheckItem {
  name: string;
  declaredInPackageJson: boolean;
  declaredSection?: 'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies' | null;
  installedInNodeModules: boolean;
  esmImportMapSupported: boolean;
  importedInFiles: string[];
  status: 'installed' | 'esm_cdn_ready' | 'missing' | 'builtin' | 'internal_alias' | 'wrong_section' | 'undeclared';
  alternativeHint?: string;
}

export interface DependencyPreflightReport {
  projectPath: string;
  hasPackageJson: boolean;
  packageJsonValid: boolean;
  packageJsonError?: string;
  hasNodeModules: boolean;
  hasTypeScriptConfig: boolean;
  checkedAt: string;
  items: DependencyCheckItem[];
  missingPackages: string[];
  undeclaredPackages: string[];
  wrongSectionPackages: string[];
  builtinModules: string[];
  internalAliases: string[];
  esmFallbackPackages: string[];
  requiresInstallApproval: boolean;
  summary: string;
}

const KNOWN_ESM_PACKAGES = new Set([
  'react',
  'react-dom',
  'three',
  'lucide-react',
  'zod',
  'clsx',
  'd3',
  'chart.js',
]);

const TEST_OR_BUILD_ONLY_PACKAGES = new Set([
  'jest',
  '@jest/globals',
  'vitest',
  'supertest',
  'msw',
  'jsdom',
  'happy-dom',
  '@testing-library/react',
  '@testing-library/jest-dom',
  'vite',
  '@vitejs/plugin-react',
  'typescript',
  'esbuild',
  'tailwindcss',
  'postcss',
  'autoprefixer',
  'tsx',
  'ts-node',
  'eslint',
  'prettier',
]);

const TEST_OR_CONFIG_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|\.(?:test|spec|config)\.[cm]?[jt]sx?$/i;

const SAFE_ALTERNATIVES: Record<string, string> = {
  three: 'Disponible vía three + @types/three instalado o Import Map esm.sh en Live Studio (evita @react-three/fiber en React 19 si no está instalado).',
  '@react-three/fiber': 'Usar Three.js imperativo con React useRef + OrbitControls (compatible con React 19 y cero conflictos de peerDeps).',
  '@react-three/drei': 'Implementar OrbitControls desde three/addons/controls/OrbitControls.js y helpers geométricos nativos de Three.js.',
  axios: 'Usar fetch() nativo del estándar Web/Node 20+.',
  lodash: 'Usar utilidades ES2022 nativas de TypeScript.',
  howler: 'Usar Web Audio API nativo (AudioContext + Osciladores/Filtros procedurales) sin archivos de audio externos.',
  tone: 'Usar Web Audio API nativo procedural.',
};

function normalizePackageRoot(specifier: string): string {
  const clean = specifier.trim();
  if (clean.startsWith('node:')) {
    return clean;
  }
  if (clean.startsWith('@')) {
    const parts = clean.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : clean;
  }
  return clean.split('/')[0] || clean;
}

function collectSourceFiles(rootDir: string, maxFiles = 260): string[] {
  const out: string[] = [];
  const skip = new Set(['node_modules', '.git', 'dist', '.minato-worktrees', 'coverage']);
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
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(rootDir);
  return out;
}

export function extractBareImportsFromCode(code: string, aliases: AliasMappingRule[] = []): string[] {
  const found = new Set<string>();
  const importRe =
    /(?:import|export)\s+(?:[^"'`;\n]+\s+from\s+)?["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)|import\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of code.matchAll(importRe)) {
    const spec = (m[1] || m[2] || m[3] || '').trim();
    if (
      !spec ||
      spec.startsWith('.') ||
      spec.startsWith('/') ||
      spec.startsWith('http:') ||
      spec.startsWith('https:') ||
      spec.startsWith('data:') ||
      spec.startsWith('blob:') ||
      looksLikeInternalAlias(spec, aliases)
    ) {
      continue;
    }
    if (isNodeBuiltinModule(spec)) {
      found.add(spec);
      continue;
    }
    found.add(normalizePackageRoot(spec));
  }
  return Array.from(found);
}

export function inspectProjectDependencies(
  projectPath: string,
  extraExpectedPackages: string[] = []
): DependencyPreflightReport {
  const resolvedRoot = path.resolve(projectPath);
  const pkgPath = path.join(resolvedRoot, 'package.json');
  const hasPackageJson = fs.existsSync(pkgPath);
  const nodeModulesDir = path.join(resolvedRoot, 'node_modules');
  const hasNodeModules = fs.existsSync(nodeModulesDir);
  const hasTypeScriptConfig =
    fs.existsSync(path.join(resolvedRoot, 'tsconfig.json')) ||
    fs.existsSync(path.join(resolvedRoot, 'jsconfig.json'));
  const aliases = fs.existsSync(resolvedRoot) ? loadAllProjectAliases(resolvedRoot) : [];

  const declaredSections = new Map<string, 'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies'>();
  let declaredDeps = new Set<string>();
  let packageJsonValid = !hasPackageJson;
  let packageJsonError: string | undefined;
  if (hasPackageJson) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      packageJsonValid = true;
      for (const k of Object.keys(parsed.optionalDependencies || {})) declaredSections.set(k, 'optionalDependencies');
      for (const k of Object.keys(parsed.peerDependencies || {})) declaredSections.set(k, 'peerDependencies');
      for (const k of Object.keys(parsed.devDependencies || {})) declaredSections.set(k, 'devDependencies');
      for (const k of Object.keys(parsed.dependencies || {})) declaredSections.set(k, 'dependencies');
      declaredDeps = new Set(declaredSections.keys());
    } catch (err: unknown) {
      packageJsonValid = false;
      packageJsonError =
        err instanceof Error ? err.message : 'JSON inválido en package.json';
      declaredDeps = new Set<string>();
    }
  }

  const pkgUsage = new Map<string, Set<string>>();
  for (const pkg of declaredDeps) {
    pkgUsage.set(pkg, new Set<string>());
  }
  for (const exp of extraExpectedPackages) {
    if (looksLikeInternalAlias(exp, aliases)) continue;
    const rootPkg = isNodeBuiltinModule(exp) ? exp : normalizePackageRoot(exp);
    if (rootPkg && !pkgUsage.has(rootPkg)) {
      pkgUsage.set(rootPkg, new Set<string>(['<planned>']));
    }
  }

  const internalAliases = new Set<string>();
  const sourceFiles = fs.existsSync(resolvedRoot) ? collectSourceFiles(resolvedRoot, 260) : [];
  for (const absFile of sourceFiles) {
    let content = '';
    try {
      content = fs.readFileSync(absFile, 'utf-8');
    } catch {
      continue;
    }
    const rel = path.relative(resolvedRoot, absFile).replace(/\\/g, '/');
    const aliasScanRe = /(?:import|export)\s+(?:[^"'`;\n]+\s+from\s+)?["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)/g;
    for (const m of content.matchAll(aliasScanRe)) {
      const spec = (m[1] || m[2] || '').trim();
      if (spec && looksLikeInternalAlias(spec, aliases)) internalAliases.add(spec);
    }
    for (const pkg of extractBareImportsFromCode(content, aliases)) {
      if (!pkgUsage.has(pkg)) pkgUsage.set(pkg, new Set());
      pkgUsage.get(pkg)!.add(rel);
    }
  }

  const items: DependencyCheckItem[] = [];
  const missingPackages: string[] = [];
  const undeclaredPackages: string[] = [];
  const wrongSectionPackages: string[] = [];
  const builtinModules: string[] = [];
  const esmFallbackPackages: string[] = [];

  for (const [pkg, filesSet] of Array.from(pkgUsage.entries()).sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    const importedInFiles = Array.from(filesSet);
    const isBuiltin = isNodeBuiltinModule(pkg);
    if (isBuiltin) {
      builtinModules.push(pkg);
      items.push({
        name: pkg,
        declaredInPackageJson: declaredDeps.has(pkg),
        declaredSection: declaredSections.get(pkg) || null,
        installedInNodeModules: true,
        esmImportMapSupported: false,
        importedInFiles,
        status: 'builtin',
      });
      continue;
    }

    const declaredInPackageJson = declaredDeps.has(pkg);
    const declaredSection = declaredSections.get(pkg) || null;
    const installedInNodeModules =
      hasNodeModules && fs.existsSync(path.join(nodeModulesDir, ...pkg.split('/')));
    const esmImportMapSupported =
      KNOWN_ESM_PACKAGES.has(pkg) || (declaredInPackageJson && !hasNodeModules);
    const usedInRuntime = importedInFiles.some((f) => f !== '<planned>' && !TEST_OR_CONFIG_FILE_RE.test(f));

    let status: DependencyCheckItem['status'] = 'missing';
    if (!declaredInPackageJson && importedInFiles.length > 0) {
      status = 'undeclared';
      undeclaredPackages.push(pkg);
      missingPackages.push(pkg);
    } else if (declaredInPackageJson && usedInRuntime && declaredSection === 'devDependencies' && !TEST_OR_BUILD_ONLY_PACKAGES.has(pkg)) {
      status = 'wrong_section';
      wrongSectionPackages.push(pkg);
    } else if (installedInNodeModules) {
      status = 'installed';
    } else if (esmImportMapSupported && declaredInPackageJson) {
      status = 'esm_cdn_ready';
      esmFallbackPackages.push(pkg);
    } else {
      missingPackages.push(pkg);
    }

    items.push({
      name: pkg,
      declaredInPackageJson,
      declaredSection,
      installedInNodeModules,
      esmImportMapSupported,
      importedInFiles,
      status,
      alternativeHint: SAFE_ALTERNATIVES[pkg],
    });
  }

  const requiresInstallApproval = missingPackages.length > 0 || undeclaredPackages.length > 0;
  const summary =
    hasPackageJson && !packageJsonValid
      ? `package.json inválido o corrupto: ${packageJsonError || 'error de sintaxis JSON'}.`
      : missingPackages.length === 0 && wrongSectionPackages.length === 0 && esmFallbackPackages.length === 0
        ? `Dependencias verificadas (${items.length} elemento(s), ${builtinModules.length} nativo(s), ${internalAliases.size} alias interno(s)): todas disponibles.`
        : missingPackages.length === 0 && wrongSectionPackages.length === 0
          ? `Dependencias listas vía Import Map ESM (${esmFallbackPackages.join(', ')}) sin node_modules local.`
          : `Problemas de dependencias: ${undeclaredPackages.length} no declarada(s) [${undeclaredPackages.join(', ')}], ${missingPackages.filter((p) => !undeclaredPackages.includes(p)).length} no instalada(s), ${wrongSectionPackages.length} en sección incorrecta [${wrongSectionPackages.join(', ')}].`;

  return {
    projectPath: resolvedRoot,
    hasPackageJson,
    packageJsonValid,
    packageJsonError,
    hasNodeModules,
    hasTypeScriptConfig,
    checkedAt: new Date().toISOString(),
    items,
    missingPackages,
    undeclaredPackages,
    wrongSectionPackages,
    builtinModules,
    internalAliases: Array.from(internalAliases).sort(),
    esmFallbackPackages,
    requiresInstallApproval,
    summary,
  };
}
