import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ProjectTechInventory,
  TechInventoryDependencyItem,
  TechInventoryDependencyType,
  TechInventoryEcosystem,
  TechInventoryFrameworkCategory,
  TechInventoryFrameworkItem,
  TechInventoryInstallStatus,
  TechInventoryLanguageKind,
  TechInventoryLanguageOrFormatItem,
  TechInventoryResourceItem,
  TechInventoryResourceKind,
  TechInventoryToolCategory,
  TechInventoryToolConfigItem,
} from '../types.ts';

const IGNORED_DIRS = new Set([
  '.git',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  'node_modules',
  'dist',
  'build',
  'out',
  '.output',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.astro',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.vite',
  '.eslintcache',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'coverage',
  'target',
  '.gradle',
  '.idea',
  '.vscode',
  '.minato-cache',
  '.minato-worktrees',
  '.minato-backups',
  'tmp',
  '.tmp',
  'temp',
]);

const SENSITIVE_FILENAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  '.env.test',
  '.env.staging',
  'providers.json',
  'secrets.json',
  'secret.json',
  'credentials.json',
  'credential.json',
  'tokens.json',
  '.tokens.json',
  'auth.json',
  'service-account.json',
  'serviceaccount.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.htpasswd',
]);

const SENSITIVE_SUFFIXES = [
  '.pem',
  '.key',
  '.pfx',
  '.p12',
  '.p8',
  '.jks',
  '.keystore',
  '.kdbx',
];

export function isInventorySensitiveFilename(filename: string): boolean {
  const lower = filename.toLowerCase();
  if (SENSITIVE_FILENAMES.has(lower)) return true;
  if (
    lower.startsWith('.env.') &&
    lower !== '.env.example' &&
    lower !== '.env.sample' &&
    lower !== '.env.template'
  ) {
    return true;
  }
  if (/^service[-_]?account.*\.json$/i.test(lower)) return true;
  if (/^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\..+)?$/i.test(lower)) return true;
  return SENSITIVE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

interface ExtensionLanguageSpec {
  id: string;
  name: string;
  kind: TechInventoryLanguageKind;
  kindLabel: string;
  structureBucket: 'code' | 'stylesAndMarkup' | 'dataAndConfig' | 'documentation' | 'other';
}

const KIND_LABELS: Record<TechInventoryLanguageKind, string> = {
  language: 'Lenguaje de programación',
  markup: 'Marcado y plantillas',
  stylesheet: 'Hojas de estilo',
  data_format: 'Formato de datos',
  documentation: 'Documentación',
  script: 'Script / Automatización',
  other: 'Otro formato',
};

const EXT_LANGUAGE_MAP: Record<string, ExtensionLanguageSpec> = {
  '.ts': { id: 'typescript', name: 'TypeScript', kind: 'language', kindLabel: 'Tipado estático', structureBucket: 'code' },
  '.tsx': { id: 'typescript', name: 'TypeScript', kind: 'language', kindLabel: 'Tipado estático', structureBucket: 'code' },
  '.mts': { id: 'typescript', name: 'TypeScript', kind: 'language', kindLabel: 'Tipado estático', structureBucket: 'code' },
  '.cts': { id: 'typescript', name: 'TypeScript', kind: 'language', kindLabel: 'Tipado estático', structureBucket: 'code' },
  '.js': { id: 'javascript', name: 'JavaScript', kind: 'language', kindLabel: 'Lenguaje dinámico', structureBucket: 'code' },
  '.jsx': { id: 'javascript', name: 'JavaScript', kind: 'language', kindLabel: 'Lenguaje dinámico', structureBucket: 'code' },
  '.mjs': { id: 'javascript', name: 'JavaScript', kind: 'language', kindLabel: 'Lenguaje dinámico', structureBucket: 'code' },
  '.cjs': { id: 'javascript', name: 'JavaScript', kind: 'language', kindLabel: 'Lenguaje dinámico', structureBucket: 'code' },
  '.py': { id: 'python', name: 'Python', kind: 'language', kindLabel: 'Lenguaje interpretado', structureBucket: 'code' },
  '.pyw': { id: 'python', name: 'Python', kind: 'language', kindLabel: 'Lenguaje interpretado', structureBucket: 'code' },
  '.pyi': { id: 'python', name: 'Python', kind: 'language', kindLabel: 'Lenguaje interpretado', structureBucket: 'code' },
  '.java': { id: 'java', name: 'Java', kind: 'language', kindLabel: 'Lenguaje compilado (JVM)', structureBucket: 'code' },
  '.cs': { id: 'csharp', name: 'C#', kind: 'language', kindLabel: 'Lenguaje .NET', structureBucket: 'code' },
  '.rs': { id: 'rust', name: 'Rust', kind: 'language', kindLabel: 'Lenguaje de sistemas', structureBucket: 'code' },
  '.go': { id: 'go', name: 'Go', kind: 'language', kindLabel: 'Lenguaje compilado', structureBucket: 'code' },
  '.php': { id: 'php', name: 'PHP', kind: 'language', kindLabel: 'Lenguaje backend web', structureBucket: 'code' },
  '.rb': { id: 'ruby', name: 'Ruby', kind: 'language', kindLabel: 'Lenguaje dinámico', structureBucket: 'code' },
  '.c': { id: 'c', name: 'C', kind: 'language', kindLabel: 'Lenguaje de sistemas', structureBucket: 'code' },
  '.h': { id: 'c-cpp', name: 'C / C++ Header', kind: 'language', kindLabel: 'Cabeceras nativas', structureBucket: 'code' },
  '.cpp': { id: 'cpp', name: 'C++', kind: 'language', kindLabel: 'Lenguaje de sistemas', structureBucket: 'code' },
  '.cc': { id: 'cpp', name: 'C++', kind: 'language', kindLabel: 'Lenguaje de sistemas', structureBucket: 'code' },
  '.hpp': { id: 'cpp', name: 'C++', kind: 'language', kindLabel: 'Lenguaje de sistemas', structureBucket: 'code' },
  '.kt': { id: 'kotlin', name: 'Kotlin', kind: 'language', kindLabel: 'Lenguaje JVM / Multiplataforma', structureBucket: 'code' },
  '.kts': { id: 'kotlin', name: 'Kotlin', kind: 'language', kindLabel: 'Lenguaje JVM / Multiplataforma', structureBucket: 'code' },
  '.swift': { id: 'swift', name: 'Swift', kind: 'language', kindLabel: 'Lenguaje Apple / Nativo', structureBucket: 'code' },
  '.dart': { id: 'dart', name: 'Dart', kind: 'language', kindLabel: 'Lenguaje cliente / Flutter', structureBucket: 'code' },
  '.sql': { id: 'sql', name: 'SQL', kind: 'language', kindLabel: 'Consultas relacionales', structureBucket: 'code' },
  '.graphql': { id: 'graphql', name: 'GraphQL', kind: 'language', kindLabel: 'Esquema y consultas API', structureBucket: 'code' },
  '.gql': { id: 'graphql', name: 'GraphQL', kind: 'language', kindLabel: 'Esquema y consultas API', structureBucket: 'code' },
  '.wasm': { id: 'webassembly', name: 'WebAssembly', kind: 'language', kindLabel: 'Binario portable', structureBucket: 'code' },
  '.lua': { id: 'lua', name: 'Lua', kind: 'language', kindLabel: 'Scripting embebido', structureBucket: 'code' },
  '.r': { id: 'r', name: 'R', kind: 'language', kindLabel: 'Computación estadística', structureBucket: 'code' },
  '.scala': { id: 'scala', name: 'Scala', kind: 'language', kindLabel: 'Lenguaje JVM funcional', structureBucket: 'code' },
  '.html': { id: 'html', name: 'HTML', kind: 'markup', kindLabel: 'Marcado web', structureBucket: 'stylesAndMarkup' },
  '.htm': { id: 'html', name: 'HTML', kind: 'markup', kindLabel: 'Marcado web', structureBucket: 'stylesAndMarkup' },
  '.xml': { id: 'xml', name: 'XML', kind: 'markup', kindLabel: 'Marcado estructurado', structureBucket: 'stylesAndMarkup' },
  '.vue': { id: 'vue-sfc', name: 'Vue SFC', kind: 'markup', kindLabel: 'Plantilla de componente', structureBucket: 'code' },
  '.svelte': { id: 'svelte-sfc', name: 'Svelte', kind: 'markup', kindLabel: 'Plantilla reactiva', structureBucket: 'code' },
  '.astro': { id: 'astro', name: 'Astro', kind: 'markup', kindLabel: 'Plantilla de islas', structureBucket: 'code' },
  '.css': { id: 'css', name: 'CSS', kind: 'stylesheet', kindLabel: 'Hojas de estilo', structureBucket: 'stylesAndMarkup' },
  '.scss': { id: 'scss', name: 'SCSS / Sass', kind: 'stylesheet', kindLabel: 'Preprocesador CSS', structureBucket: 'stylesAndMarkup' },
  '.sass': { id: 'scss', name: 'SCSS / Sass', kind: 'stylesheet', kindLabel: 'Preprocesador CSS', structureBucket: 'stylesAndMarkup' },
  '.less': { id: 'less', name: 'Less', kind: 'stylesheet', kindLabel: 'Preprocesador CSS', structureBucket: 'stylesAndMarkup' },
  '.styl': { id: 'stylus', name: 'Stylus', kind: 'stylesheet', kindLabel: 'Preprocesador CSS', structureBucket: 'stylesAndMarkup' },
  '.json': { id: 'json', name: 'JSON', kind: 'data_format', kindLabel: 'Intercambio de datos', structureBucket: 'dataAndConfig' },
  '.jsonc': { id: 'json', name: 'JSON', kind: 'data_format', kindLabel: 'Intercambio de datos', structureBucket: 'dataAndConfig' },
  '.yaml': { id: 'yaml', name: 'YAML', kind: 'data_format', kindLabel: 'Serialización y config', structureBucket: 'dataAndConfig' },
  '.yml': { id: 'yaml', name: 'YAML', kind: 'data_format', kindLabel: 'Serialización y config', structureBucket: 'dataAndConfig' },
  '.toml': { id: 'toml', name: 'TOML', kind: 'data_format', kindLabel: 'Configuración estructurada', structureBucket: 'dataAndConfig' },
  '.ini': { id: 'ini', name: 'INI / Config', kind: 'data_format', kindLabel: 'Parámetros clave-valor', structureBucket: 'dataAndConfig' },
  '.csv': { id: 'csv', name: 'CSV', kind: 'data_format', kindLabel: 'Datos tabulares', structureBucket: 'dataAndConfig' },
  '.tsv': { id: 'tsv', name: 'TSV', kind: 'data_format', kindLabel: 'Datos tabulares', structureBucket: 'dataAndConfig' },
  '.prisma': { id: 'prisma', name: 'Prisma Schema', kind: 'data_format', kindLabel: 'Modelado de datos', structureBucket: 'dataAndConfig' },
  '.proto': { id: 'protobuf', name: 'Protocol Buffers', kind: 'data_format', kindLabel: 'Serialización binaria', structureBucket: 'dataAndConfig' },
  '.md': { id: 'markdown', name: 'Markdown', kind: 'documentation', kindLabel: 'Documentación técnica', structureBucket: 'documentation' },
  '.mdx': { id: 'markdown', name: 'Markdown', kind: 'documentation', kindLabel: 'Documentación interactiva', structureBucket: 'documentation' },
  '.txt': { id: 'plaintext', name: 'Texto plano', kind: 'documentation', kindLabel: 'Notas y texto', structureBucket: 'documentation' },
  '.rst': { id: 'rst', name: 'reStructuredText', kind: 'documentation', kindLabel: 'Documentación técnica', structureBucket: 'documentation' },
  '.adoc': { id: 'asciidoc', name: 'AsciiDoc', kind: 'documentation', kindLabel: 'Documentación técnica', structureBucket: 'documentation' },
  '.sh': { id: 'shell', name: 'Shell / Bash', kind: 'script', kindLabel: 'Automatización Unix', structureBucket: 'code' },
  '.bash': { id: 'shell', name: 'Shell / Bash', kind: 'script', kindLabel: 'Automatización Unix', structureBucket: 'code' },
  '.zsh': { id: 'shell', name: 'Shell / Zsh', kind: 'script', kindLabel: 'Automatización Unix', structureBucket: 'code' },
  '.ps1': { id: 'powershell', name: 'PowerShell', kind: 'script', kindLabel: 'Automatización Windows', structureBucket: 'code' },
  '.bat': { id: 'batch', name: 'Batch Script', kind: 'script', kindLabel: 'Script de consola', structureBucket: 'code' },
  '.cmd': { id: 'batch', name: 'Batch Script', kind: 'script', kindLabel: 'Script de consola', structureBucket: 'code' },
};

interface ResourceExtensionSpec {
  id: string;
  name: string;
  kind: TechInventoryResourceKind;
  kindLabel: string;
}

const RESOURCE_EXT_MAP: Record<string, ResourceExtensionSpec> = {
  '.md': { id: 'markdown-docs', name: 'Documentación Markdown', kind: 'documentation', kindLabel: 'Documentación' },
  '.mdx': { id: 'markdown-docs', name: 'Documentación MDX', kind: 'documentation', kindLabel: 'Documentación' },
  '.rst': { id: 'rst-docs', name: 'Documentación reStructuredText', kind: 'documentation', kindLabel: 'Documentación' },
  '.adoc': { id: 'adoc-docs', name: 'Documentación AsciiDoc', kind: 'documentation', kindLabel: 'Documentación' },
  '.pdf': { id: 'pdf-docs', name: 'Documentos PDF', kind: 'documentation', kindLabel: 'Documentación' },
  '.txt': { id: 'text-files', name: 'Archivos de texto', kind: 'text', kindLabel: 'Texto' },
  '.png': { id: 'raster-images', name: 'Imágenes raster', kind: 'image', kindLabel: 'Imagen' },
  '.jpg': { id: 'raster-images', name: 'Imágenes raster', kind: 'image', kindLabel: 'Imagen' },
  '.jpeg': { id: 'raster-images', name: 'Imágenes raster', kind: 'image', kindLabel: 'Imagen' },
  '.webp': { id: 'raster-images', name: 'Imágenes raster', kind: 'image', kindLabel: 'Imagen' },
  '.gif': { id: 'raster-images', name: 'Imágenes raster', kind: 'image', kindLabel: 'Imagen' },
  '.bmp': { id: 'raster-images', name: 'Imágenes raster', kind: 'image', kindLabel: 'Imagen' },
  '.avif': { id: 'raster-images', name: 'Imágenes raster', kind: 'image', kindLabel: 'Imagen' },
  '.ico': { id: 'icons', name: 'Iconos (.ico)', kind: 'icon', kindLabel: 'Icono' },
  '.icns': { id: 'icons', name: 'Iconos (.icns)', kind: 'icon', kindLabel: 'Icono' },
  '.svg': { id: 'svg-vectors', name: 'Vectores SVG', kind: 'vector', kindLabel: 'Vector SVG' },
  '.woff': { id: 'fonts', name: 'Fuentes tipográficas', kind: 'font', kindLabel: 'Fuente' },
  '.woff2': { id: 'fonts', name: 'Fuentes tipográficas', kind: 'font', kindLabel: 'Fuente' },
  '.ttf': { id: 'fonts', name: 'Fuentes tipográficas', kind: 'font', kindLabel: 'Fuente' },
  '.otf': { id: 'fonts', name: 'Fuentes tipográficas', kind: 'font', kindLabel: 'Fuente' },
  '.eot': { id: 'fonts', name: 'Fuentes tipográficas', kind: 'font', kindLabel: 'Fuente' },
  '.mp3': { id: 'media-files', name: 'Multimedia (Audio / Video)', kind: 'media', kindLabel: 'Multimedia' },
  '.wav': { id: 'media-files', name: 'Multimedia (Audio / Video)', kind: 'media', kindLabel: 'Multimedia' },
  '.ogg': { id: 'media-files', name: 'Multimedia (Audio / Video)', kind: 'media', kindLabel: 'Multimedia' },
  '.mp4': { id: 'media-files', name: 'Multimedia (Audio / Video)', kind: 'media', kindLabel: 'Multimedia' },
  '.webm': { id: 'media-files', name: 'Multimedia (Audio / Video)', kind: 'media', kindLabel: 'Multimedia' },
  '.mov': { id: 'media-files', name: 'Multimedia (Audio / Video)', kind: 'media', kindLabel: 'Multimedia' },
  '.zip': { id: 'archives', name: 'Archivos comprimidos', kind: 'archive', kindLabel: 'Archivo comprimido' },
  '.tar': { id: 'archives', name: 'Archivos comprimidos', kind: 'archive', kindLabel: 'Archivo comprimido' },
  '.gz': { id: 'archives', name: 'Archivos comprimidos', kind: 'archive', kindLabel: 'Archivo comprimido' },
};

const KNOWN_JSON_CONFIG_NAMES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'jsconfig.json',
  '.eslintrc.json',
  '.prettierrc.json',
  'components.json',
  'firebase.json',
  '.firebaserc',
  'firebase-applet-config.json',
  'firebase-blueprint.json',
  'vercel.json',
  'netlify.json',
  'angular.json',
  'turbo.json',
  'nx.json',
  'deno.json',
  'deno.jsonc',
  'manifest.json',
  'composer.json',
  'composer.lock',
  'appsettings.json',
  'launchsettings.json',
  'project.json',
  'nodemon.json',
  'babel.config.json',
  '.babelrc',
  'tslint.json',
  'typedoc.json',
  'biome.json',
]);

function isJsonConfigFile(relPath: string): boolean {
  const base = path.basename(relPath).toLowerCase();
  if (KNOWN_JSON_CONFIG_NAMES.has(base)) return true;
  if (/^tsconfig\.[a-z0-9_.-]+\.json$/.test(base)) return true;
  if (/^appsettings\.[a-z0-9_.-]+\.json$/.test(base)) return true;
  if (/^minato.*\.json$/.test(base) && !relPath.includes('/')) return true;
  return false;
}

interface ToolRule {
  match: (baseLower: string, relLower: string) => boolean;
  name: string;
  category: TechInventoryToolCategory;
  categoryLabel: string;
  role: string;
  detectedType: string;
}

const TOOL_RULES: ToolRule[] = [
  {
    match: (b) => /^vite\.config\.(ts|js|mjs|cjs|mts|cts)$/.test(b),
    name: 'Vite',
    category: 'bundler',
    categoryLabel: 'Empaquetador / Dev Server',
    role: 'Configura el empaquetador, alias de rutas, plugins y servidor de desarrollo Vite.',
    detectedType: 'Configuración de bundler',
  },
  {
    match: (b) => /^tsconfig(\.[a-z0-9_.-]+)?\.json$/.test(b),
    name: 'TypeScript (tsconfig)',
    category: 'compiler',
    categoryLabel: 'Compilador / Tipos',
    role: 'Define opciones del compilador TypeScript, comprobación estricta de tipos y resolución de módulos.',
    detectedType: 'Configuración JSON',
  },
  {
    match: (b) => b === 'jsconfig.json',
    name: 'JavaScript Config',
    category: 'compiler',
    categoryLabel: 'Compilador / Tipos',
    role: 'Configura rutas base, alias e IntelliSense de JavaScript en el proyecto.',
    detectedType: 'Configuración JSON',
  },
  {
    match: (b) => /^eslint\.config\.(js|mjs|cjs|ts|mts|cts)$/.test(b) || /^\.eslintrc(\..+)?$/.test(b),
    name: 'ESLint',
    category: 'linter',
    categoryLabel: 'Linter / Calidad',
    role: 'Define reglas de análisis estático para detectar errores, malas prácticas y problemas de estilo.',
    detectedType: 'Configuración de linter',
  },
  {
    match: (b) => /^prettier\.config\.(js|mjs|cjs|ts)$/.test(b) || /^\.prettierrc(\..+)?$/.test(b),
    name: 'Prettier',
    category: 'formatter',
    categoryLabel: 'Formateador',
    role: 'Estandariza el formato automático del código fuente (indentación, comillas y saltos de línea).',
    detectedType: 'Configuración de formato',
  },
  {
    match: (b) => b === 'biome.json' || b === 'biome.jsonc',
    name: 'Biome',
    category: 'linter',
    categoryLabel: 'Linter / Formateador',
    role: 'Configura análisis estático y formateo rápido unificado con Biome.',
    detectedType: 'Configuración JSON',
  },
  {
    match: (b) => /^postcss\.config\.(js|cjs|mjs|ts)$/.test(b),
    name: 'PostCSS',
    category: 'css_tooling',
    categoryLabel: 'Procesamiento CSS',
    role: 'Configura la tubería de transformación CSS (autoprefixer, plugins de Tailwind CSS, minificación).',
    detectedType: 'Configuración CSS',
  },
  {
    match: (b) => /^tailwind\.config\.(js|cjs|mjs|ts)$/.test(b),
    name: 'Tailwind CSS',
    category: 'css_tooling',
    categoryLabel: 'Framework CSS',
    role: 'Personaliza temas, colores, tipografías, plugins y rutas de escaneo de utilidades Tailwind CSS.',
    detectedType: 'Configuración CSS',
  },
  {
    match: (b) => /^next\.config\.(js|mjs|ts|cjs)$/.test(b),
    name: 'Next.js',
    category: 'framework_config',
    categoryLabel: 'Framework Full-Stack',
    role: 'Configura renderizado SSR/SSG, imágenes, redirecciones, cabeceras y compilación de Next.js.',
    detectedType: 'Configuración de framework',
  },
  {
    match: (b) => /^nuxt\.config\.(js|ts|mjs)$/.test(b),
    name: 'Nuxt',
    category: 'framework_config',
    categoryLabel: 'Framework Full-Stack',
    role: 'Configura módulos, SSR, rutas y compilación de la aplicación Nuxt / Vue.',
    detectedType: 'Configuración de framework',
  },
  {
    match: (b) => /^svelte\.config\.(js|mjs|ts)$/.test(b),
    name: 'SvelteKit / Svelte',
    category: 'framework_config',
    categoryLabel: 'Framework UI',
    role: 'Define adaptadores de despliegue y preprocesadores para componentes Svelte.',
    detectedType: 'Configuración de framework',
  },
  {
    match: (b) => /^astro\.config\.(js|mjs|ts)$/.test(b),
    name: 'Astro',
    category: 'framework_config',
    categoryLabel: 'Framework Web',
    role: 'Configura integraciones de islas, adaptadores SSR y salida estática de Astro.',
    detectedType: 'Configuración de framework',
  },
  {
    match: (b) => b === 'angular.json',
    name: 'Angular CLI',
    category: 'framework_config',
    categoryLabel: 'Framework Frontend',
    role: 'Define objetivos de build, pruebas, estilos globales y arquitectura de proyectos Angular.',
    detectedType: 'Configuración JSON',
  },
  {
    match: (b) => /^webpack\.config\.(js|ts|cjs|mjs)$/.test(b),
    name: 'Webpack',
    category: 'bundler',
    categoryLabel: 'Empaquetador',
    role: 'Configura puntos de entrada, loaders y plugins de empaquetado con Webpack.',
    detectedType: 'Configuración de bundler',
  },
  {
    match: (b) => /^rollup\.config\.(js|ts|mjs|cjs)$/.test(b),
    name: 'Rollup',
    category: 'bundler',
    categoryLabel: 'Empaquetador',
    role: 'Configura generación de bundles ESM/CJS optimizados con Rollup.',
    detectedType: 'Configuración de bundler',
  },
  {
    match: (b) => /^babel\.config\.(js|json|cjs|mjs)$/.test(b) || /^\.babelrc(\..+)?$/.test(b),
    name: 'Babel',
    category: 'compiler',
    categoryLabel: 'Transpilador',
    role: 'Configura presets y plugins para transpilar JavaScript moderno o JSX.',
    detectedType: 'Configuración de transpilador',
  },
  {
    match: (b) => /^vitest\.config\.(ts|js|mjs|mts)$/.test(b),
    name: 'Vitest',
    category: 'testing',
    categoryLabel: 'Testing',
    role: 'Configura el entorno de ejecución, cobertura y alias para pruebas con Vitest.',
    detectedType: 'Configuración de pruebas',
  },
  {
    match: (b) => /^jest\.config\.(js|ts|mjs|cjs|json)$/.test(b),
    name: 'Jest',
    category: 'testing',
    categoryLabel: 'Testing',
    role: 'Define transformadores, módulos simulados y reglas de pruebas unitarias con Jest.',
    detectedType: 'Configuración de pruebas',
  },
  {
    match: (b) => /^playwright\.config\.(ts|js|mjs)$/.test(b),
    name: 'Playwright',
    category: 'testing',
    categoryLabel: 'Testing E2E',
    role: 'Configura navegadores, timeouts y escenarios de pruebas end-to-end con Playwright.',
    detectedType: 'Configuración de pruebas',
  },
  {
    match: (b) => /^cypress\.config\.(ts|js|mjs|cjs)$/.test(b),
    name: 'Cypress',
    category: 'testing',
    categoryLabel: 'Testing E2E',
    role: 'Configura pruebas automatizadas de interfaz en navegador con Cypress.',
    detectedType: 'Configuración de pruebas',
  },
  {
    match: (b) => b === 'dockerfile' || b.startsWith('dockerfile.'),
    name: 'Docker',
    category: 'container',
    categoryLabel: 'Contenedores',
    role: 'Define la imagen de contenedor, dependencias del sistema y comando de ejecución del proyecto.',
    detectedType: 'Definición de contenedor',
  },
  {
    match: (b) => /^(docker-)?compose\.ya?ml$/.test(b),
    name: 'Docker Compose',
    category: 'container',
    categoryLabel: 'Contenedores',
    role: 'Orquesta servicios multi-contenedor, redes, volúmenes y variables de entorno.',
    detectedType: 'Configuración YAML',
  },
  {
    match: (b) => b === 'package.json',
    name: 'Node.js / npm (package.json)',
    category: 'package_manager',
    categoryLabel: 'Manifiesto Node.js',
    role: 'Declara metadatos del paquete, scripts de ejecución/build y dependencias JavaScript/TypeScript.',
    detectedType: 'Manifiesto JSON',
  },
  {
    match: (b) => b === 'package-lock.json' || b === 'npm-shrinkwrap.json',
    name: 'npm lockfile / shrinkwrap',
    category: 'package_manager',
    categoryLabel: 'Bloqueo de dependencias',
    role: 'Fija el árbol exacto e integridad SHA de dependencias resueltas con npm.',
    detectedType: 'Lockfile JSON',
  },
  {
    match: (b) => b === 'pnpm-lock.yaml' || b === 'pnpm-workspace.yaml',
    name: 'pnpm',
    category: 'package_manager',
    categoryLabel: 'Gestor de paquetes',
    role: 'Bloquea versiones exactas o configura espacios de trabajo monorepo en pnpm.',
    detectedType: 'Lockfile / Workspace YAML',
  },
  {
    match: (b) => b === 'yarn.lock' || b === '.yarnrc.yml',
    name: 'Yarn',
    category: 'package_manager',
    categoryLabel: 'Gestor de paquetes',
    role: 'Fija versiones exactas y resolución determinista de dependencias para Yarn.',
    detectedType: 'Lockfile / Config Yarn',
  },
  {
    match: (b) => b === 'bun.lockb' || b === 'bun.lock' || b === 'bunfig.toml',
    name: 'Bun',
    category: 'runtime',
    categoryLabel: 'Runtime / Gestor JS',
    role: 'Configura el runtime Bun o fija el árbol binario de dependencias.',
    detectedType: 'Configuración / Lockfile Bun',
  },
  {
    match: (b) => b === '.nvmrc' || b === '.node-version' || b === 'nodemon.json',
    name: 'Node.js Runtime Config',
    category: 'runtime',
    categoryLabel: 'Runtime Node.js',
    role: 'Fija la versión requerida de Node.js o el comportamiento de recarga automática.',
    detectedType: 'Configuración Node.js',
  },
  {
    match: (b) => b === 'pyproject.toml',
    name: 'Python (pyproject.toml)',
    category: 'package_manager',
    categoryLabel: 'Configuración Python',
    role: 'Define sistema de compilación, metadatos, dependencias y herramientas Python (PEP 518/621).',
    detectedType: 'Configuración TOML',
  },
  {
    match: (b) => /^requirements([._-][a-z0-9]+)?\.txt$/.test(b),
    name: 'Python pip (requirements)',
    category: 'package_manager',
    categoryLabel: 'Dependencias Python',
    role: 'Lista los paquetes y restricciones de versión para instalar con pip.',
    detectedType: 'Manifiesto de dependencias',
  },
  {
    match: (b) => b === 'pipfile' || b === 'pipfile.lock' || b === 'poetry.lock',
    name: 'Python Lock / Env',
    category: 'package_manager',
    categoryLabel: 'Entorno Python',
    role: 'Declara o fija las dependencias reproducibles del entorno Python (Pipenv / Poetry).',
    detectedType: 'Manifiesto / Lockfile Python',
  },
  {
    match: (b) => b === 'setup.py' || b === 'setup.cfg' || b === 'pytest.ini' || b === 'mypy.ini' || b === '.flake8' || b === 'ruff.toml',
    name: 'Python Tooling Config',
    category: 'runtime',
    categoryLabel: 'Herramientas Python',
    role: 'Configura empaquetado, pruebas (pytest), tipado (mypy) o linting (flake8/ruff) en Python.',
    detectedType: 'Configuración Python',
  },
  {
    match: (b) => b === 'cargo.toml' || b === 'cargo.lock',
    name: 'Rust / Cargo',
    category: 'package_manager',
    categoryLabel: 'Ecosistema Rust',
    role: 'Declara crates, características de compilación o versiones fijadas de Rust con Cargo.',
    detectedType: 'Manifiesto / Lockfile TOML',
  },
  {
    match: (b) => b === 'go.mod' || b === 'go.sum',
    name: 'Go Modules',
    category: 'package_manager',
    categoryLabel: 'Ecosistema Go',
    role: 'Define el módulo Go, versión mínima del lenguaje, dependencias y sumas criptográficas.',
    detectedType: 'Manifiesto Go',
  },
  {
    match: (b) => b === 'pom.xml' || b === 'build.gradle' || b === 'build.gradle.kts',
    name: 'Java / JVM Build',
    category: 'package_manager',
    categoryLabel: 'Ecosistema Java',
    role: 'Gestiona dependencias, ciclo de compilación y empaquetado para Maven o Gradle.',
    detectedType: 'Build JVM',
  },
  {
    match: (b) => b.endsWith('.csproj') || b.endsWith('.sln') || b === 'nuget.config',
    name: '.NET / MSBuild',
    category: 'package_manager',
    categoryLabel: 'Ecosistema .NET',
    role: 'Define SDK objetivo, referencias de paquetes NuGet y compilación de proyectos C# / .NET.',
    detectedType: 'Proyecto .NET',
  },
  {
    match: (b) => b === 'composer.json' || b === 'composer.lock',
    name: 'PHP Composer',
    category: 'package_manager',
    categoryLabel: 'Ecosistema PHP',
    role: 'Declara dependencias, autoloading PSR-4 y versiones fijadas en PHP.',
    detectedType: 'Manifiesto Composer',
  },
  {
    match: (b) => b === 'gemfile' || b === 'gemfile.lock',
    name: 'Ruby Bundler',
    category: 'package_manager',
    categoryLabel: 'Ecosistema Ruby',
    role: 'Declara gemas Ruby y sus versiones exactas administradas con Bundler.',
    detectedType: 'Manifiesto Bundler',
  },
  {
    match: (b) => b === 'firebase.json' || b === 'firestore.rules' || b === '.firebaserc' || b === 'firebase-applet-config.json' || b === 'firebase-blueprint.json',
    name: 'Firebase Config',
    category: 'framework_config',
    categoryLabel: 'Servicios Cloud',
    role: 'Configura reglas de seguridad Firestore, proyecto Firebase y parámetros de despliegue.',
    detectedType: 'Configuración Firebase',
  },
  {
    match: (b) => b === 'components.json',
    name: 'shadcn/ui',
    category: 'css_tooling',
    categoryLabel: 'Componentes UI',
    role: 'Configura estilos, alias y generación de componentes reutilizables shadcn/ui.',
    detectedType: 'Configuración JSON',
  },
  {
    match: (b) => b === 'vercel.json' || b === 'netlify.json' || b === 'wrangler.toml',
    name: 'Despliegue / Edge Hosting',
    category: 'framework_config',
    categoryLabel: 'Despliegue',
    role: 'Define rutas, cabeceras, funciones serverless o workers para despliegue en nube/edge.',
    detectedType: 'Configuración de hosting',
  },
  {
    match: (b) => b === '.gitignore' || b === '.gitattributes',
    name: 'Git',
    category: 'vcs',
    categoryLabel: 'Control de versiones',
    role: 'Especifica patrones excluidos del repositorio o reglas de normalización de archivos Git.',
    detectedType: 'Configuración VCS',
  },
  {
    match: (b) => b === '.editorconfig' || b === '.env.example' || b === '.env.template',
    name: 'Convenciones del entorno',
    category: 'other',
    categoryLabel: 'Entorno y estilo',
    role: 'Documenta variables de entorno de ejemplo o reglas básicas de formato del editor.',
    detectedType: 'Plantilla / Config',
  },
  {
    match: (_b, rel) => rel.startsWith('.github/workflows/') && (rel.endsWith('.yml') || rel.endsWith('.yaml')),
    name: 'GitHub Actions',
    category: 'other',
    categoryLabel: 'CI / CD',
    role: 'Automatiza flujos de integración continua, pruebas y despliegues en GitHub Actions.',
    detectedType: 'Workflow YAML',
  },
];

const LIBRARY_DESCRIPTIONS: Record<string, string> = {
  react: 'Biblioteca para interfaces de usuario declarativas basadas en componentes.',
  'react-dom': 'Adaptador DOM para renderizar componentes React en navegador.',
  'react-router': 'Enrutamiento declarativo entre vistas y URLs en aplicaciones React.',
  'react-router-dom': 'Enrutamiento web para aplicaciones React con historial de navegador.',
  'lucide-react': 'Colección de iconos vectoriales ligeros para componentes React.',
  '@heroicons/react': 'Iconos SVG oficiales diseñados por el equipo de Tailwind CSS.',
  clsx: 'Utilidad ligera para componer clases CSS de forma condicional.',
  'date-fns': 'Biblioteca modular de utilidades para manipulación y formato de fechas.',
  dayjs: 'Biblioteca minimalista e inmutable para parseo y formato de fechas.',
  axios: 'Cliente HTTP basado en promesas para peticiones API en navegador y Node.js.',
  zustand: 'Gestor de estado global minimalista y reactivo mediante hooks.',
  redux: 'Contenedor de estado predecible basado en acciones y reducers.',
  '@reduxjs/toolkit': 'Conjunto oficial de utilidades para configurar Redux de forma simplificada.',
  three: 'Motor 3D WebGL para escenas, geometrías, luces y animaciones en navegador.',
  'framer-motion': 'Biblioteca de animaciones declarativas y transiciones físicas para React.',
  zod: 'Validación e inferencia de esquemas de datos con seguridad de tipos en TypeScript.',
  firebase: 'SDK oficial para Authentication, Firestore, Storage y servicios Firebase.',
  express: 'Framework web minimalista para servidores HTTP y APIs REST en Node.js.',
  tailwindcss: 'Framework CSS basado en clases de utilidad para diseño rápido y consistente.',
  postcss: 'Herramienta para transformar hojas de estilo CSS mediante plugins.',
  autoprefixer: 'Plugin PostCSS que añade prefijos de compatibilidad entre navegadores.',
  vite: 'Herramienta de desarrollo y construcción ultrarrápida con módulos ES nativos.',
  '@vitejs/plugin-react': 'Plugin oficial de Vite para JSX, Fast Refresh y compilación React.',
  typescript: 'Superset tipado de JavaScript que compila a JS estándar.',
  '@types/react': 'Definiciones de tipos TypeScript para la biblioteca React.',
  '@types/react-dom': 'Definiciones de tipos TypeScript para React DOM.',
  vitest: 'Herramienta de pruebas unitarias e integración compatible con Vite.',
  '@testing-library/react': 'Utilidades de pruebas centradas en comportamiento real de componentes React.',
  jest: 'Plataforma de pruebas unitarias y snapshots para JavaScript/TypeScript.',
  playwright: 'Automatización de navegadores y pruebas E2E multi-motor.',
  flask: 'Microframework web ligero para APIs y aplicaciones en Python.',
  django: 'Framework web completo en Python con ORM, autenticación y panel administrativo.',
  fastapi: 'Framework web moderno en Python de alto rendimiento con tipado y OpenAPI.',
  pydantic: 'Validación de datos y modelos basada en anotaciones de tipos en Python.',
  sqlalchemy: 'ORM y kit de herramientas SQL para Python.',
  numpy: 'Computación numérica y arreglos multidimensionales en Python.',
  pandas: 'Análisis y manipulación de datos tabulares en Python.',
  requests: 'Cliente HTTP ergonómico para realizar peticiones web en Python.',
  pytest: 'Framework de pruebas expresivo y extensible para Python.',
  bootstrap: 'Framework CSS y componentes UI responsivos.',
  '@google/genai': 'SDK oficial de Google Gemini para modelos generativos e interacciones.',
  multer: 'Middleware Express para procesamiento de formularios multipart y subida de archivos.',
  helmet: 'Middleware Express para reforzar cabeceras de seguridad HTTP.',
  jszip: 'Creación y lectura de archivos comprimidos ZIP en JavaScript.',
  diff: 'Cálculo de diferencias textuales y parches entre versiones.',
};

interface FrameworkDetectorRule {
  id: string;
  name: string;
  category: TechInventoryFrameworkCategory;
  categoryLabel: string;
  npmPackages?: string[];
  pythonPackages?: string[];
  rustPackages?: string[];
  goPackages?: string[];
  javaArtifacts?: string[];
  phpPackages?: string[];
  rubyGems?: string[];
  dotnetPackages?: string[];
  configRegex?: RegExp;
  codeImportRegex?: RegExp;
  htmlRegex?: RegExp;
}

const FRAMEWORK_RULES: FrameworkDetectorRule[] = [
  {
    id: 'react',
    name: 'React',
    category: 'library',
    categoryLabel: 'Biblioteca UI',
    npmPackages: ['react', 'react-dom'],
    codeImportRegex: /(?:from\s+['"]react(?:\/dom|\/client)?['"]|require\(\s*['"]react['"]\s*\))/,
  },
  {
    id: 'nextjs',
    name: 'Next.js',
    category: 'fullstack',
    categoryLabel: 'Framework Full-Stack',
    npmPackages: ['next'],
    configRegex: /^next\.config\.(js|mjs|ts|cjs)$/i,
    codeImportRegex: /from\s+['"]next(?:\/[a-z0-9_-]+)?['"]/i,
  },
  {
    id: 'vue',
    name: 'Vue',
    category: 'frontend',
    categoryLabel: 'Framework Frontend',
    npmPackages: ['vue'],
    codeImportRegex: /(?:from\s+['"]vue['"]|require\(\s*['"]vue['"]\s*\))/,
  },
  {
    id: 'nuxt',
    name: 'Nuxt',
    category: 'fullstack',
    categoryLabel: 'Framework Full-Stack',
    npmPackages: ['nuxt'],
    configRegex: /^nuxt\.config\.(js|ts|mjs)$/i,
  },
  {
    id: 'angular',
    name: 'Angular',
    category: 'frontend',
    categoryLabel: 'Framework Frontend',
    npmPackages: ['@angular/core'],
    configRegex: /^angular\.json$/i,
    codeImportRegex: /from\s+['"]@angular\/core['"]/,
  },
  {
    id: 'svelte',
    name: 'Svelte',
    category: 'frontend',
    categoryLabel: 'Framework Frontend',
    npmPackages: ['svelte', '@sveltejs/kit'],
    configRegex: /^svelte\.config\.(js|mjs|ts)$/i,
    codeImportRegex: /from\s+['"]svelte(?:\/[a-z0-9_-]+)?['"]/,
  },
  {
    id: 'astro',
    name: 'Astro',
    category: 'fullstack',
    categoryLabel: 'Framework Web',
    npmPackages: ['astro'],
    configRegex: /^astro\.config\.(js|mjs|ts)$/i,
  },
  {
    id: 'vite',
    name: 'Vite',
    category: 'build_tool',
    categoryLabel: 'Herramienta de desarrollo y construcción',
    npmPackages: ['vite'],
    configRegex: /^vite\.config\.(ts|js|mjs|cjs|mts|cts)$/i,
  },
  {
    id: 'nodejs',
    name: 'Node.js',
    category: 'runtime',
    categoryLabel: 'Runtime',
    configRegex: /^(?:\.nvmrc|\.node-version|nodemon\.json)$/i,
    codeImportRegex: /(?:from\s+['"]node:[a-z]+['"]|require\(\s*['"](?:fs|path|http|https|crypto|child_process)['"]\s*\))/,
  },
  {
    id: 'express',
    name: 'Express',
    category: 'backend',
    categoryLabel: 'Framework Backend',
    npmPackages: ['express'],
    codeImportRegex: /(?:from\s+['"]express['"]|require\(\s*['"]express['"]\s*\))/,
  },
  {
    id: 'nestjs',
    name: 'NestJS',
    category: 'backend',
    categoryLabel: 'Framework Backend',
    npmPackages: ['@nestjs/core'],
    configRegex: /^nest-cli\.json$/i,
    codeImportRegex: /from\s+['"]@nestjs\/common['"]/,
  },
  {
    id: 'fastify',
    name: 'Fastify',
    category: 'backend',
    categoryLabel: 'Framework Backend',
    npmPackages: ['fastify'],
    codeImportRegex: /(?:from\s+['"]fastify['"]|require\(\s*['"]fastify['"]\s*\))/,
  },
  {
    id: 'flask',
    name: 'Flask',
    category: 'backend',
    categoryLabel: 'Framework Python',
    pythonPackages: ['flask'],
    codeImportRegex: /(?:from\s+flask\s+import|import\s+flask\b)/i,
  },
  {
    id: 'django',
    name: 'Django',
    category: 'fullstack',
    categoryLabel: 'Framework Python',
    pythonPackages: ['django'],
    codeImportRegex: /(?:from\s+django(?:\.[a-z_]+)*\s+import|import\s+django\b)/i,
  },
  {
    id: 'fastapi',
    name: 'FastAPI',
    category: 'backend',
    categoryLabel: 'Framework Python',
    pythonPackages: ['fastapi'],
    codeImportRegex: /(?:from\s+fastapi\s+import|import\s+fastapi\b)/i,
  },
  {
    id: 'tailwind',
    name: 'Tailwind CSS',
    category: 'styling',
    categoryLabel: 'Framework CSS / Estilos',
    npmPackages: ['tailwindcss', '@tailwindcss/vite', '@tailwindcss/postcss'],
    configRegex: /^tailwind\.config\.(js|cjs|mjs|ts)$/i,
    codeImportRegex: /(?:@import\s+["']tailwindcss["']|@tailwind\s+(?:base|components|utilities))/,
    htmlRegex: /cdn\.tailwindcss\.com/i,
  },
  {
    id: 'bootstrap',
    name: 'Bootstrap',
    category: 'styling',
    categoryLabel: 'Framework CSS / Estilos',
    npmPackages: ['bootstrap', 'react-bootstrap'],
    codeImportRegex: /(?:from\s+['"]bootstrap|@import\s+["']~?bootstrap)/,
    htmlRegex: /bootstrap(?:\.min)?\.(?:css|js)/i,
  },
  {
    id: 'electron',
    name: 'Electron',
    category: 'desktop_mobile',
    categoryLabel: 'Aplicación Desktop',
    npmPackages: ['electron'],
    codeImportRegex: /(?:from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\))/,
  },
  {
    id: 'threejs',
    name: 'Three.js',
    category: '3d_graphics',
    categoryLabel: 'Gráficos 3D / Biblioteca WebGL',
    npmPackages: ['three', '@react-three/fiber'],
    codeImportRegex: /(?:from\s+['"]three(?:\/[^'"]+)?['"]|require\(\s*['"]three['"]\s*\))/,
    htmlRegex: /three(?:\.min|\.module)?\.js/i,
  },
  {
    id: 'spring',
    name: 'Spring Boot',
    category: 'backend',
    categoryLabel: 'Framework Java',
    javaArtifacts: ['spring-boot-starter', 'org.springframework.boot'],
    codeImportRegex: /import\s+org\.springframework\.boot\./,
  },
  {
    id: 'aspnet',
    name: 'ASP.NET Core',
    category: 'backend',
    categoryLabel: 'Framework .NET',
    dotnetPackages: ['microsoft.aspnetcore', 'swashbuckle.aspnetcore'],
    codeImportRegex: /using\s+Microsoft\.AspNetCore/,
  },
  {
    id: 'laravel',
    name: 'Laravel',
    category: 'fullstack',
    categoryLabel: 'Framework PHP',
    phpPackages: ['laravel/framework'],
  },
  {
    id: 'rails',
    name: 'Ruby on Rails',
    category: 'fullstack',
    categoryLabel: 'Framework Ruby',
    rubyGems: ['rails'],
  },
  {
    id: 'vitest',
    name: 'Vitest',
    category: 'testing',
    categoryLabel: 'Herramienta de pruebas',
    npmPackages: ['vitest'],
    configRegex: /^vitest\.config\.(ts|js|mjs|mts)$/i,
    codeImportRegex: /from\s+['"]vitest['"]/,
  },
  {
    id: 'jest',
    name: 'Jest',
    category: 'testing',
    categoryLabel: 'Herramienta de pruebas',
    npmPackages: ['jest'],
    configRegex: /^jest\.config\.(js|ts|mjs|cjs|json)$/i,
    codeImportRegex: /from\s+['"]@jest\/globals['"]/,
  },
  {
    id: 'testing-library',
    name: 'Testing Library',
    category: 'testing',
    categoryLabel: 'Herramienta de pruebas',
    npmPackages: ['@testing-library/react', '@testing-library/dom'],
    codeImportRegex: /from\s+['"]@testing-library\/[a-z0-9_-]+['"]/,
  },
];

interface CachedInventoryEntry {
  fingerprint: string;
  inventory: ProjectTechInventory;
  cachedAtMs: number;
}

const inventoryCache = new Map<string, CachedInventoryEntry>();

export function invalidateProjectTechInventory(projectPath?: string): void {
  if (!projectPath) {
    inventoryCache.clear();
    return;
  }
  const resolved = path.resolve(projectPath);
  for (const key of inventoryCache.keys()) {
    if (key === resolved || key.startsWith(`${resolved}::`)) {
      inventoryCache.delete(key);
    }
  }
}

interface ScannedFileEntry {
  relPath: string;
  absPath: string;
  ext: string;
  baseLower: string;
  size: number;
  mtimeMs: number;
  topDir: string;
}

interface DirectoryWalkResult {
  files: ScannedFileEntry[];
  totalDirectories: number;
  excludedDirectories: string[];
  excludedSensitiveFilesCount: number;
  fingerprint: string;
}

const MAX_WALK_FILES = 6000;

function walkProjectDirectory(projectRoot: string): DirectoryWalkResult {
  const files: ScannedFileEntry[] = [];
  const excludedDirsSet = new Set<string>();
  let totalDirectories = 0;
  let excludedSensitiveFilesCount = 0;

  const walk = (dir: string) => {
    if (files.length >= MAX_WALK_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
    } catch {
      return;
    }

    for (const entry of entries) {
      if (files.length >= MAX_WALK_FILES) return;
      if (entry.isSymbolicLink()) continue;

      const absPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          const relDir = path.relative(projectRoot, absPath).split(path.sep).join('/');
          excludedDirsSet.add(relDir || entry.name);
          continue;
        }
        totalDirectories += 1;
        walk(absPath);
      } else if (entry.isFile()) {
        if (isInventorySensitiveFilename(entry.name)) {
          excludedSensitiveFilesCount += 1;
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.statSync(absPath);
        } catch {
          continue;
        }
        const relPath = path.relative(projectRoot, absPath).split(path.sep).join('/');
        const ext = path.extname(entry.name).toLowerCase();
        const slashIdx = relPath.indexOf('/');
        const topDir = slashIdx === -1 ? '(raíz)' : relPath.slice(0, slashIdx);
        files.push({
          relPath,
          absPath,
          ext,
          baseLower: entry.name.toLowerCase(),
          size: stat.size,
          mtimeMs: Math.round(stat.mtimeMs),
          topDir,
        });
      }
    }
  };

  walk(projectRoot);

  // Include lightweight lockfile / node_modules directory mtime check in fingerprint
  // so installing/removing dependencies immediately invalidates cache without crawling node_modules!
  const nmPath = path.join(projectRoot, 'node_modules');
  let nmStamp = 'no-nm';
  try {
    if (fs.existsSync(nmPath)) {
      const nmStat = fs.statSync(nmPath);
      nmStamp = `nm:${Math.round(nmStat.mtimeMs)}`;
    }
  } catch {
    nmStamp = 'no-nm';
  }

  const hash = crypto.createHash('sha256');
  hash.update(`${totalDirectories}|${excludedSensitiveFilesCount}|${excludedDirsSet.size}|${nmStamp}\n`);
  for (const f of files) {
    hash.update(`${f.relPath}|${f.size}|${f.mtimeMs}\n`);
  }

  return {
    files,
    totalDirectories,
    excludedDirectories: Array.from(excludedDirsSet).sort(),
    excludedSensitiveFilesCount,
    fingerprint: hash.digest('hex').slice(0, 24),
  };
}

function safeReadUtf8Bounded(absPath: string, maxBytes = 512_000): string {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > maxBytes) return '';
    return fs.readFileSync(absPath, 'utf-8');
  } catch {
    return '';
  }
}

function normalizePythonPkgName(name: string): string {
  return name.trim().toLowerCase().replace(/[_.]+/g, '-');
}

const PYTHON_IMPORT_ALIASES: Record<string, string> = {
  pil: 'pillow',
  cv2: 'opencv-python',
  yaml: 'pyyaml',
  bs4: 'beautifulsoup4',
  sklearn: 'scikit-learn',
  dotenv: 'python-dotenv',
  jwt: 'pyjwt',
  dateutil: 'python-dateutil',
};

function scanCodeUsage(
  projectRoot: string,
  files: ScannedFileEntry[],
  ruleCheckers: FrameworkDetectorRule[]
): {
  npmImports: Set<string>;
  pythonImports: Set<string>;
  frameworkCodeMatches: Map<string, string[]>;
  htmlMatches: Map<string, string[]>;
} {
  const npmImports = new Set<string>();
  const pythonImports = new Set<string>();
  const frameworkCodeMatches = new Map<string, string[]>();
  const htmlMatches = new Map<string, string[]>();

  const jsImportRe =
    /(?:import\s+(?:[\s\S]*?\s+from\s+)?|export\s+[\s\S]*?\s+from\s+|require\s*\(\s*|import\s*\(\s*)['"]([^'"./][^'"]*)['"]/g;
  const cssImportRe = /@(?:import|plugin)\s+['"]([^'"./][^'"]*)['"]/g;
  const pyImportRe = /^\s*(?:from\s+([A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z0-9_]+)*\s+import|import\s+([A-Za-z_][A-Za-z0-9_]*))/gm;

  let scanned = 0;
  for (const f of files) {
    if (scanned >= 800) break;
    const isJsTs = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|astro)$/.test(f.relPath);
    const isCss = /\.(css|scss|sass|less)$/.test(f.relPath);
    const isPy = /\.(py|pyw)$/.test(f.relPath);
    const isHtml = /\.(html|htm)$/.test(f.relPath);
    const isOtherCode = /\.(java|cs|rs|go|php|rb)$/.test(f.relPath);

    if (!isJsTs && !isCss && !isPy && !isHtml && !isOtherCode) continue;
    const content = safeReadUtf8Bounded(f.absPath, 256_000);
    if (!content) continue;
    scanned += 1;

    if (isJsTs) {
      jsImportRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = jsImportRe.exec(content)) !== null) {
        const spec = match[1];
        if (!spec || spec.startsWith('node:')) continue;
        const pkgName = spec.startsWith('@')
          ? spec.split('/').slice(0, 2).join('/')
          : spec.split('/')[0];
        if (pkgName) npmImports.add(pkgName);
      }
    }

    if (isCss || isJsTs) {
      cssImportRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = cssImportRe.exec(content)) !== null) {
        const spec = match[1];
        if (!spec) continue;
        const pkgName = spec.startsWith('@')
          ? spec.split('/').slice(0, 2).join('/')
          : spec.split('/')[0];
        if (pkgName) npmImports.add(pkgName);
      }
    }

    if (isPy) {
      pyImportRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pyImportRe.exec(content)) !== null) {
        const mod = (match[1] || match[2] || '').toLowerCase();
        if (!mod) continue;
        pythonImports.add(mod);
        pythonImports.add(normalizePythonPkgName(mod));
        if (PYTHON_IMPORT_ALIASES[mod]) {
          pythonImports.add(PYTHON_IMPORT_ALIASES[mod]);
        }
      }
    }

    for (const rule of ruleCheckers) {
      if (rule.codeImportRegex && (isJsTs || isCss || isPy || isOtherCode)) {
        if (rule.codeImportRegex.test(content)) {
          const list = frameworkCodeMatches.get(rule.id) || [];
          if (list.length < 4) list.push(f.relPath);
          frameworkCodeMatches.set(rule.id, list);
        }
      }
      if (isHtml && rule.htmlRegex && rule.htmlRegex.test(content)) {
        const list = htmlMatches.get(rule.id) || [];
        if (list.length < 4) list.push(f.relPath);
        htmlMatches.set(rule.id, list);
      }
    }
  }

  // Ensure parameter unused lint stays clean if projectRoot needed later
  void projectRoot;

  return { npmImports, pythonImports, frameworkCodeMatches, htmlMatches };
}

function checkNpmPackageInstalled(projectRoot: string, pkgName: string): boolean {
  try {
    const pkgDir = path.join(projectRoot, 'node_modules', ...pkgName.split('/'));
    if (fs.existsSync(path.join(pkgDir, 'package.json'))) return true;
    return (
      fs.existsSync(pkgDir) &&
      fs.statSync(pkgDir).isDirectory() &&
      fs.readdirSync(pkgDir).length > 0
    );
  } catch {
    return false;
  }
}

function findPythonSitePackagesDirs(projectRoot: string): string[] {
  const dirs: string[] = [];
  for (const venvName of ['.venv', 'venv', 'env']) {
    const venvDir = path.join(projectRoot, venvName);
    if (!fs.existsSync(venvDir)) continue;
    // Windows style
    const winSite = path.join(venvDir, 'Lib', 'site-packages');
    if (fs.existsSync(winSite)) dirs.push(winSite);
    // POSIX style: lib/python3.*/site-packages
    const posixLib = path.join(venvDir, 'lib');
    if (fs.existsSync(posixLib)) {
      try {
        for (const ent of fs.readdirSync(posixLib, { withFileTypes: true })) {
          if (ent.isDirectory() && ent.name.startsWith('python')) {
            const sp = path.join(posixLib, ent.name, 'site-packages');
            if (fs.existsSync(sp)) dirs.push(sp);
          }
        }
      } catch {
        // ignore unreadable venv lib
      }
    }
  }
  return dirs;
}

function buildPythonInstalledChecker(sitePkgDirs: string[]): (pkgName: string) => boolean {
  if (sitePkgDirs.length === 0) return () => false;
  const topNames = new Set<string>();
  for (const dir of sitePkgDirs) {
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const lower = ent.name.toLowerCase();
        topNames.add(lower);
        const stripped = lower.replace(/[-_](?:\d.*|dist-info|egg-info).*$/, '');
        if (stripped) {
          topNames.add(normalizePythonPkgName(stripped));
        }
      }
    } catch {
      // ignore
    }
  }
  return (pkgName: string) => {
    const norm = normalizePythonPkgName(pkgName);
    const underscored = norm.replace(/-/g, '_');
    return topNames.has(norm) || topNames.has(underscored);
  };
}

function hasReadableNodeModules(dir: string): boolean {
  try {
    const nm = path.join(dir, 'node_modules');
    return fs.existsSync(nm) && fs.statSync(nm).isDirectory();
  } catch {
    return false;
  }
}

function parsePackageLockVersions(projectRoot: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const fname of ['package-lock.json', 'npm-shrinkwrap.json']) {
    const lockPath = path.join(projectRoot, fname);
    if (!fs.existsSync(lockPath)) continue;
    const rawText = safeReadUtf8Bounded(lockPath, 8 * 1024 * 1024);
    if (!rawText) continue;
    try {
      const parsed = JSON.parse(rawText) as {
        packages?: Record<string, { version?: string }>;
        dependencies?: Record<string, { version?: string }>;
      };
      if (parsed.packages && typeof parsed.packages === 'object') {
        for (const [pkgPath, meta] of Object.entries(parsed.packages)) {
          if (!pkgPath.startsWith('node_modules/') || !meta?.version) continue;
          const name = pkgPath.slice('node_modules/'.length);
          if (!name.includes('node_modules/') && !map.has(name)) {
            map.set(name, String(meta.version));
          }
        }
      }
      if (parsed.dependencies && typeof parsed.dependencies === 'object') {
        for (const [name, meta] of Object.entries(parsed.dependencies)) {
          if (meta?.version && !map.has(name)) {
            map.set(name, String(meta.version));
          }
        }
      }
    } catch {
      // ignore invalid lockfile json
    }
  }
  return map;
}

function parseYarnLockVersions(projectRoot: string): Map<string, string> {
  const map = new Map<string, string>();
  const lockPath = path.join(projectRoot, 'yarn.lock');
  if (!fs.existsSync(lockPath)) return map;
  const rawText = safeReadUtf8Bounded(lockPath, 8 * 1024 * 1024);
  if (!rawText) return map;

  const lines = rawText.split(/\r?\n/);
  let currentNames: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith('#') || line.startsWith('__metadata:')) continue;
    if (!line.startsWith(' ') && line.endsWith(':')) {
      currentNames = [];
      const header = line.slice(0, -1);
      for (const specRaw of header.split(',')) {
        const spec = specRaw.trim().replace(/^["']|["']$/g, '');
        if (!spec) continue;
        // Handle scoped (@scope/pkg@^1.0.0 or @scope/pkg@npm:^1.0.0) vs unscoped (pkg@^1.0.0)
        const atIdx = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@');
        const pkgName = atIdx > 0 ? spec.slice(0, atIdx) : spec;
        if (pkgName) currentNames.push(pkgName);
      }
      continue;
    }
    if (currentNames.length > 0) {
      const m = /^\s+version(?::\s*|\s+)["']?([^"'\s]+)["']?/.exec(line);
      if (m?.[1]) {
        for (const pkgName of currentNames) {
          if (!map.has(pkgName)) map.set(pkgName, m[1]);
        }
        currentNames = [];
      }
    }
  }
  return map;
}

function parsePnpmLockVersions(projectRoot: string): Map<string, string> {
  const map = new Map<string, string>();
  const lockPath = path.join(projectRoot, 'pnpm-lock.yaml');
  if (!fs.existsSync(lockPath)) return map;
  const rawText = safeReadUtf8Bounded(lockPath, 8 * 1024 * 1024);
  if (!rawText) return map;

  // Match lines like "      react:" + "        version: 18.3.1" or "'@types/react':" + "        version: 18.3.0"
  const lines = rawText.split(/\r?\n/);
  let currentPkg = '';
  let inDepsBlock = false;
  for (const line of lines) {
    if (/^\s{2,4}(?:dependencies|devDependencies|optionalDependencies|peerDependencies):\s*$/.test(line)) {
      inDepsBlock = true;
      currentPkg = '';
      continue;
    }
    if (/^[a-zA-Z0-9_-]+:\s*/.test(line) && !line.startsWith(' ')) {
      inDepsBlock = false;
      currentPkg = '';
      continue;
    }
    if (inDepsBlock) {
      const pkgLine = /^\s{4,6}['"]?(@?[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)?)['"]?:\s*$/.exec(line);
      if (pkgLine?.[1]) {
        currentPkg = pkgLine[1];
        continue;
      }
      if (currentPkg) {
        const verLine = /^\s{6,10}version:\s*['"]?([^'"(\s]+)(?:\([^)]*\))?['"]?/.exec(line);
        if (verLine?.[1] && !map.has(currentPkg)) {
          map.set(currentPkg, verLine[1]);
          currentPkg = '';
        }
      }
    }
  }
  return map;
}

function parseRequirementsLines(raw: string): Array<{ name: string; version?: string }> {
  const out: Array<{ name: string; version?: string }> = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const noComment = rawLine.split('#')[0].trim();
    if (!noComment || noComment.startsWith('-')) continue;
    const cleaned = noComment.split(';')[0].trim();
    const m = /^([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*([=<>!~]=?.*)?$/.exec(cleaned);
    if (!m) continue;
    out.push({
      name: m[1].trim(),
      version: m[2]?.trim() || undefined,
    });
  }
  return out;
}

function parsePyprojectTomlDependencies(raw: string): Array<{ name: string; version?: string; dev?: boolean }> {
  const out: Array<{ name: string; version?: string; dev?: boolean }> = [];
  // [project] dependencies = [ "fastapi>=0.110", ... ]
  const depsBlockRe = /\bdependencies\s*=\s*\[([\s\S]*?)\]/g;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = depsBlockRe.exec(raw)) !== null) {
    const itemRe = /["']([^"']+)["']/g;
    let itemMatch: RegExpExecArray | null;
    while ((itemMatch = itemRe.exec(blockMatch[1])) !== null) {
      const parsed = parseRequirementsLines(itemMatch[1]);
      for (const p of parsed) out.push({ ...p, dev: false });
    }
  }
  // Poetry [tool.poetry.dependencies] / [tool.poetry.group.dev.dependencies]
  const poetrySections = raw.split(/\n(?=\[)/);
  for (const section of poetrySections) {
    const header = section.split('\n')[0]?.trim().toLowerCase() || '';
    if (header !== '[tool.poetry.dependencies]' && header !== '[tool.poetry.dev-dependencies]' && !header.includes('.dev.dependencies]')) {
      continue;
    }
    const isDev = header.includes('dev');
    for (const line of section.split('\n').slice(1)) {
      const m = /^([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]+)"|\{[^}]*version\s*=\s*"([^"]+)")/.exec(line.trim());
      if (!m) continue;
      if (m[1].toLowerCase() === 'python') continue;
      out.push({ name: m[1], version: (m[2] || m[3] || '').trim() || undefined, dev: isDev });
    }
  }
  return out;
}

function parseCargoTomlDependencies(raw: string): Array<{ name: string; version?: string; dev?: boolean }> {
  const out: Array<{ name: string; version?: string; dev?: boolean }> = [];
  const sections = raw.split(/\n(?=\[)/);
  for (const section of sections) {
    const header = section.split('\n')[0]?.trim().toLowerCase() || '';
    if (header !== '[dependencies]' && header !== '[dev-dependencies]' && header !== '[build-dependencies]') continue;
    const isDev = header !== '[dependencies]';
    for (const line of section.split('\n').slice(1)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const m = /^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]+)"|\{[^}]*version\s*=\s*"([^"]+)")/.exec(trimmed);
      if (!m) continue;
      out.push({ name: m[1], version: (m[2] || m[3] || '').trim() || undefined, dev: isDev });
    }
  }
  return out;
}

function parseGoModDependencies(raw: string): Array<{ name: string; version?: string }> {
  const out: Array<{ name: string; version?: string }> = [];
  const lines = raw.split(/\r?\n/);
  let inRequire = false;
  for (const line of lines) {
    const clean = line.split('//')[0].trim();
    if (!clean) continue;
    if (clean.startsWith('require (')) {
      inRequire = true;
      continue;
    }
    if (inRequire && clean === ')') {
      inRequire = false;
      continue;
    }
    if (inRequire) {
      const parts = clean.split(/\s+/);
      if (parts[0]) out.push({ name: parts[0], version: parts[1] });
    } else if (clean.startsWith('require ')) {
      const parts = clean.slice('require '.length).trim().split(/\s+/);
      if (parts[0]) out.push({ name: parts[0], version: parts[1] });
    }
  }
  return out;
}

function parsePomXmlDependencies(raw: string): Array<{ name: string; version?: string }> {
  const out: Array<{ name: string; version?: string }> = [];
  const depRe = /<dependency>([\s\S]*?)<\/dependency>/gi;
  let m: RegExpExecArray | null;
  while ((m = depRe.exec(raw)) !== null) {
    const block = m[1];
    const groupId = /<groupId>\s*([^<\s]+)\s*<\/groupId>/i.exec(block)?.[1] || '';
    const artifactId = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/i.exec(block)?.[1] || '';
    const version = /<version>\s*([^<\s]+)\s*<\/version>/i.exec(block)?.[1];
    if (artifactId) {
      out.push({ name: groupId ? `${groupId}:${artifactId}` : artifactId, version });
    }
  }
  return out;
}

function parseCsprojDependencies(raw: string): Array<{ name: string; version?: string }> {
  const out: Array<{ name: string; version?: string }> = [];
  const pkgRe = /<PackageReference\s+[^>]*Include=["']([^"']+)["'](?:[^>]*Version=["']([^"']+)["'])?[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = pkgRe.exec(raw)) !== null) {
    out.push({ name: m[1], version: m[2] });
  }
  return out;
}

function parseComposerJsonDependencies(raw: string): Array<{ name: string; version?: string; dev?: boolean }> {
  const out: Array<{ name: string; version?: string; dev?: boolean }> = [];
  try {
    const parsed = JSON.parse(raw) as {
      require?: Record<string, string>;
      'require-dev'?: Record<string, string>;
    };
    for (const [name, ver] of Object.entries(parsed.require || {})) {
      if (name === 'php' || name.startsWith('ext-')) continue;
      out.push({ name, version: String(ver), dev: false });
    }
    for (const [name, ver] of Object.entries(parsed['require-dev'] || {})) {
      out.push({ name, version: String(ver), dev: true });
    }
  } catch {
    // ignore invalid composer.json
  }
  return out;
}

function parseGemfileDependencies(raw: string): Array<{ name: string; version?: string }> {
  const out: Array<{ name: string; version?: string }> = [];
  const gemRe = /^\s*gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/gm;
  let m: RegExpExecArray | null;
  while ((m = gemRe.exec(raw)) !== null) {
    out.push({ name: m[1], version: m[2] });
  }
  return out;
}

function buildGenericToolItem(file: ScannedFileEntry): TechInventoryToolConfigItem | null {
  for (const rule of TOOL_RULES) {
    if (rule.match(file.baseLower, file.relPath.toLowerCase())) {
      return {
        path: file.relPath,
        name: rule.name,
        category: rule.category,
        categoryLabel: rule.categoryLabel,
        role: rule.role,
        detectedType: rule.detectedType,
      };
    }
  }

  // Generic config detection for *.config.* or *.rc or .*rc
  if (/\.config\.(ts|js|mjs|cjs|mts|json|ya?ml)$/.test(file.baseLower)) {
    return {
      path: file.relPath,
      name: path.basename(file.relPath).replace(/\.config\..+$/, ''),
      category: 'other',
      categoryLabel: 'Configuración de herramienta',
      role: `Archivo de configuración específico detectado en ${file.relPath}.`,
      detectedType: 'Configuración',
    };
  }

  if (file.ext === '.json' && isJsonConfigFile(file.relPath)) {
    return {
      path: file.relPath,
      name: path.basename(file.relPath),
      category: 'other',
      categoryLabel: 'Configuración JSON',
      role: `Archivo de configuración o manifiesto JSON (${file.relPath}).`,
      detectedType: 'Configuración JSON',
    };
  }

  return null;
}

export function analyzeProjectTechInventory(
  projectId: string,
  projectPath: string,
  options?: { forceRefresh?: boolean }
): ProjectTechInventory {
  const resolvedRoot = path.resolve(projectPath);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`El directorio del proyecto no existe: ${projectPath}`);
  }

  const walkResult = walkProjectDirectory(resolvedRoot);
  const cacheKey = `${resolvedRoot}::${projectId}`;
  const cached = inventoryCache.get(cacheKey);
  if (!options?.forceRefresh && cached && cached.fingerprint === walkResult.fingerprint) {
    return {
      ...cached.inventory,
      incremental: true,
    };
  }

  const files = walkResult.files;

  // A. Languages & formats + E. Resources + F. Structure counts
  const langMap = new Map<
    string,
    {
      id: string;
      name: string;
      kind: TechInventoryLanguageKind;
      kindLabel: string;
      extensions: Set<string>;
      fileCount: number;
      totalBytes: number;
      sampleFiles: string[];
    }
  >();

  const resourceMap = new Map<
    string,
    {
      id: string;
      name: string;
      kind: TechInventoryResourceKind;
      kindLabel: string;
      extensions: Set<string>;
      fileCount: number;
      totalBytes: number;
      sampleFiles: string[];
    }
  >();

  const extCountMap = new Map<string, number>();
  const topDirCountMap = new Map<string, number>();
  const toolsAndConfig: TechInventoryToolConfigItem[] = [];
  const configFiles: string[] = [];

  const filesByCategory = {
    code: 0,
    stylesAndMarkup: 0,
    dataAndConfig: 0,
    documentation: 0,
    assetsAndMedia: 0,
    other: 0,
  };

  let totalAnalyzedBytes = 0;

  for (const f of files) {
    totalAnalyzedBytes += f.size;
    topDirCountMap.set(f.topDir, (topDirCountMap.get(f.topDir) || 0) + 1);
    const extLabel = f.ext || '(sin ext.)';
    extCountMap.set(extLabel, (extCountMap.get(extLabel) || 0) + 1);

    const toolItem = buildGenericToolItem(f);
    if (toolItem) {
      toolsAndConfig.push(toolItem);
      configFiles.push(f.relPath);
    }

    const resSpec = RESOURCE_EXT_MAP[f.ext];
    const langSpec = EXT_LANGUAGE_MAP[f.ext];

    // Special check: SVG is vector resource + vector/markup format
    if (f.ext === '.svg') {
      filesByCategory.assetsAndMedia += 1;
      const existingLang = langMap.get('svg') || {
        id: 'svg',
        name: 'SVG (Vector XML)',
        kind: 'markup' as TechInventoryLanguageKind,
        kindLabel: 'Gráfico vectorial / Markup',
        extensions: new Set<string>(),
        fileCount: 0,
        totalBytes: 0,
        sampleFiles: [],
      };
      existingLang.extensions.add('.svg');
      existingLang.fileCount += 1;
      existingLang.totalBytes += f.size;
      if (existingLang.sampleFiles.length < 5) existingLang.sampleFiles.push(f.relPath);
      langMap.set('svg', existingLang);
    } else if (langSpec) {
      filesByCategory[langSpec.structureBucket] += 1;
      const existing = langMap.get(langSpec.id) || {
        id: langSpec.id,
        name: langSpec.name,
        kind: langSpec.kind,
        kindLabel: langSpec.kindLabel,
        extensions: new Set<string>(),
        fileCount: 0,
        totalBytes: 0,
        sampleFiles: [],
      };
      existing.extensions.add(f.ext);
      existing.fileCount += 1;
      existing.totalBytes += f.size;
      if (existing.sampleFiles.length < 5) existing.sampleFiles.push(f.relPath);
      langMap.set(langSpec.id, existing);
    } else if (resSpec) {
      filesByCategory.assetsAndMedia += 1;
    } else if (f.baseLower === 'dockerfile' || f.baseLower.startsWith('dockerfile.')) {
      filesByCategory.dataAndConfig += 1;
      const existing = langMap.get('dockerfile') || {
        id: 'dockerfile',
        name: 'Dockerfile',
        kind: 'data_format' as TechInventoryLanguageKind,
        kindLabel: 'Definición de contenedor',
        extensions: new Set<string>(),
        fileCount: 0,
        totalBytes: 0,
        sampleFiles: [],
      };
      existing.extensions.add('Dockerfile');
      existing.fileCount += 1;
      existing.totalBytes += f.size;
      if (existing.sampleFiles.length < 5) existing.sampleFiles.push(f.relPath);
      langMap.set('dockerfile', existing);
    } else {
      filesByCategory.other += 1;
      if (f.ext) {
        const extId = `ext-${f.ext.slice(1)}`;
        const existing = langMap.get(extId) || {
          id: extId,
          name: f.ext.toUpperCase(),
          kind: 'other' as TechInventoryLanguageKind,
          kindLabel: KIND_LABELS.other,
          extensions: new Set<string>(),
          fileCount: 0,
          totalBytes: 0,
          sampleFiles: [],
        };
        existing.extensions.add(f.ext);
        existing.fileCount += 1;
        existing.totalBytes += f.size;
        if (existing.sampleFiles.length < 5) existing.sampleFiles.push(f.relPath);
        langMap.set(extId, existing);
      }
    }

    // E. Documentation & Resources (strictly separated from code/configs)
    if (resSpec) {
      const existingRes = resourceMap.get(resSpec.id) || {
        id: resSpec.id,
        name: resSpec.name,
        kind: resSpec.kind,
        kindLabel: resSpec.kindLabel,
        extensions: new Set<string>(),
        fileCount: 0,
        totalBytes: 0,
        sampleFiles: [],
      };
      existingRes.extensions.add(f.ext);
      existingRes.fileCount += 1;
      existingRes.totalBytes += f.size;
      if (existingRes.sampleFiles.length < 6) existingRes.sampleFiles.push(f.relPath);
      resourceMap.set(resSpec.id, existingRes);
    } else if (f.ext === '.json' && !isJsonConfigFile(f.relPath)) {
      const existingJsonData = resourceMap.get('data-json') || {
        id: 'data-json',
        name: 'Archivos JSON de datos',
        kind: 'data_json' as TechInventoryResourceKind,
        kindLabel: 'Datos JSON',
        extensions: new Set<string>(),
        fileCount: 0,
        totalBytes: 0,
        sampleFiles: [],
      };
      existingJsonData.extensions.add('.json');
      existingJsonData.fileCount += 1;
      existingJsonData.totalBytes += f.size;
      if (existingJsonData.sampleFiles.length < 6) existingJsonData.sampleFiles.push(f.relPath);
      resourceMap.set('data-json', existingJsonData);
    }
  }

  // Sort languages & formats: programming languages first, then markup/styles, then data/docs, by file count desc
  const kindOrder: Record<TechInventoryLanguageKind, number> = {
    language: 0,
    markup: 1,
    stylesheet: 2,
    script: 3,
    data_format: 4,
    documentation: 5,
    other: 6,
  };
  const languagesAndFormats: TechInventoryLanguageOrFormatItem[] = Array.from(langMap.values())
    .map((item) => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      kindLabel: item.kindLabel,
      extensions: Array.from(item.extensions).sort(),
      fileCount: item.fileCount,
      totalBytes: item.totalBytes,
      sampleFiles: item.sampleFiles,
    }))
    .sort((a, b) => {
      if (kindOrder[a.kind] !== kindOrder[b.kind]) return kindOrder[a.kind] - kindOrder[b.kind];
      if (b.fileCount !== a.fileCount) return b.fileCount - a.fileCount;
      return a.name.localeCompare(b.name);
    });

  // Scan source files for imports & framework usage
  const codeScan = scanCodeUsage(resolvedRoot, files, FRAMEWORK_RULES);

  // C. Libraries & Dependencies (Multi-ecosystem)
  const lockfilesDetected: string[] = [];
  const packageManagers = new Set<string>();
  const dependencyItems: TechInventoryDependencyItem[] = [];
  const seenDeps = new Set<string>();

  const npmLockVersions = parsePackageLockVersions(resolvedRoot);
  const yarnLockVersions = parseYarnLockVersions(resolvedRoot);
  const pnpmLockVersions = parsePnpmLockVersions(resolvedRoot);
  const allNpmLockVersions = new Map<string, string>([
    ...pnpmLockVersions.entries(),
    ...yarnLockVersions.entries(),
    ...npmLockVersions.entries(),
  ]);

  const lockfileNames = [
    'package-lock.json',
    'npm-shrinkwrap.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lockb',
    'bun.lock',
    'poetry.lock',
    'pipfile.lock',
    'cargo.lock',
    'go.sum',
    'composer.lock',
    'gemfile.lock',
  ];
  const lockfileSet = new Set<string>();
  for (const f of files) {
    if (lockfileNames.includes(f.baseLower)) {
      lockfilesDetected.push(f.relPath);
      lockfileSet.add(f.baseLower);
    }
  }

  // NPM package.json (root and workspace sub-manifests if any, root first)
  const npmManifests = files.filter((f) => f.baseLower === 'package.json').sort((a, b) => a.relPath.length - b.relPath.length);
  if (npmManifests.length > 0) packageManagers.add('npm / Node.js');
  if (lockfileSet.has('pnpm-lock.yaml')) packageManagers.add('pnpm');
  if (lockfileSet.has('yarn.lock')) packageManagers.add('Yarn');
  if (lockfileSet.has('bun.lockb') || lockfileSet.has('bun.lock')) packageManagers.add('Bun');

  const hasBinaryNpmLockfile =
    lockfileSet.has('bun.lockb') ||
    lockfileSet.has('bun.lock') ||
    (lockfileSet.has('pnpm-lock.yaml') && pnpmLockVersions.size === 0) ||
    (lockfileSet.has('yarn.lock') && yarnLockVersions.size === 0);
  const rootHasNodeModules = hasReadableNodeModules(resolvedRoot);
  let anyNodeModulesPresent = rootHasNodeModules;
  const npmInstalledPackages = new Set<string>();
  let declaredNodeEngineVersion: string | undefined;

  const hasTsconfig = files.some((f) => /^tsconfig(\.[a-z0-9_.-]+)?\.json$/.test(f.baseLower));
  const hasCssConfig = files.some(
    (f) =>
      /^tailwind\.config\.(js|cjs|mjs|ts)$/.test(f.baseLower) ||
      /^postcss\.config\.(js|cjs|mjs|ts)$/.test(f.baseLower)
  );

  const npmDeclaredVersions = new Map<string, string>();
  for (const mf of npmManifests.slice(0, 6)) {
    const raw = safeReadUtf8Bounded(mf.absPath);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (
        !declaredNodeEngineVersion &&
        parsed.engines &&
        typeof parsed.engines === 'object' &&
        !Array.isArray(parsed.engines)
      ) {
        const nodeVer = (parsed.engines as Record<string, unknown>).node;
        if (typeof nodeVer === 'string' && nodeVer.trim()) {
          declaredNodeEngineVersion = nodeVer.trim();
        }
      }
      const manifestDir = path.dirname(mf.absPath);
      const manifestHasNodeModules =
        hasReadableNodeModules(manifestDir) || rootHasNodeModules;
      if (manifestHasNodeModules) anyNodeModulesPresent = true;

      const sections: Array<[string, TechInventoryDependencyType]> = [
        ['dependencies', 'production'],
        ['devDependencies', 'development'],
        ['peerDependencies', 'peer'],
        ['optionalDependencies', 'optional'],
      ];
      for (const [secKey, depType] of sections) {
        const sec = parsed[secKey];
        if (!sec || typeof sec !== 'object' || Array.isArray(sec)) continue;
        for (const [pkgName, pkgVer] of Object.entries(sec as Record<string, unknown>)) {
          const cleanName = pkgName.trim();
          const verStr = typeof pkgVer === 'string' ? pkgVer.trim() : undefined;
          if (!cleanName) continue;
          if (verStr && !npmDeclaredVersions.has(cleanName)) npmDeclaredVersions.set(cleanName, verStr);
          const dedupKey = `npm::${mf.relPath}::${cleanName}::${depType}`;
          if (seenDeps.has(dedupKey)) continue;
          seenDeps.add(dedupKey);

          const installed =
            manifestHasNodeModules &&
            (checkNpmPackageInstalled(manifestDir, cleanName) ||
              checkNpmPackageInstalled(resolvedRoot, cleanName));
          if (installed) npmInstalledPackages.add(cleanName);
          const lockVer = allNpmLockVersions.get(cleanName);
          const installationStatus: TechInventoryInstallStatus = installed
            ? 'installed_verified'
            : lockVer || hasBinaryNpmLockfile
              ? 'lockfile_resolved'
              : manifestHasNodeModules
                ? 'declared_only'
                : 'unverifiable_env';

          const usedInCode = codeScan.npmImports.has(cleanName);
          const usageLabel = usedInCode
            ? 'Importada en código'
            : cleanName.startsWith('@types/')
              ? 'Definiciones de tipos'
              : cleanName === 'typescript' && hasTsconfig
                ? 'Compilador / tsconfig'
                : (cleanName === 'tailwindcss' || cleanName === 'postcss' || cleanName === 'autoprefixer') &&
                    hasCssConfig
                  ? 'Configurada en estilos'
                  : 'Declarada sin import directo';

          dependencyItems.push({
            name: cleanName,
            version: verStr,
            ecosystem: 'npm',
            dependencyType: depType,
            sourceFile: mf.relPath,
            installationStatus,
            usedInCode,
            usageLabel,
            lockfileVersion: lockVer,
            description: LIBRARY_DESCRIPTIONS[cleanName],
          });
        }
      }
    } catch {
      // ignore malformed package.json
    }
  }

  // Python manifests
  const pySiteDirs = findPythonSitePackagesDirs(resolvedRoot);
  const pythonVenvPresent = pySiteDirs.length > 0;
  const isPythonInstalled = buildPythonInstalledChecker(pySiteDirs);
  const hasPyLock = lockfileSet.has('poetry.lock') || lockfileSet.has('pipfile.lock');
  const pythonDeclared = new Map<string, string | undefined>();
  const pythonInstalledPackages = new Set<string>();

  for (const f of files) {
    if (/^requirements([._-][a-z0-9]+)?\.txt$/.test(f.baseLower)) {
      packageManagers.add('pip (Python)');
      const raw = safeReadUtf8Bounded(f.absPath);
      const isDev = /dev|test|lint/i.test(f.baseLower);
      for (const item of parseRequirementsLines(raw)) {
        const norm = normalizePythonPkgName(item.name);
        if (!pythonDeclared.has(norm)) pythonDeclared.set(norm, item.version);
        const dedupKey = `python::${f.relPath}::${norm}`;
        if (seenDeps.has(dedupKey)) continue;
        seenDeps.add(dedupKey);
        const installed = isPythonInstalled(item.name);
        if (installed) pythonInstalledPackages.add(norm);
        const usedInCode =
          codeScan.pythonImports.has(norm) ||
          codeScan.pythonImports.has(item.name.toLowerCase());
        dependencyItems.push({
          name: item.name,
          version: item.version,
          ecosystem: 'python',
          dependencyType: isDev ? 'development' : 'production',
          sourceFile: f.relPath,
          installationStatus: installed
            ? 'installed_verified'
            : hasPyLock
              ? 'lockfile_resolved'
              : pythonVenvPresent
                ? 'declared_only'
                : 'unverifiable_env',
          usedInCode,
          usageLabel: usedInCode ? 'Importada en código' : 'Declarada sin import directo',
          description: LIBRARY_DESCRIPTIONS[norm],
        });
      }
    } else if (f.baseLower === 'pyproject.toml') {
      packageManagers.add('Python (pyproject)');
      const raw = safeReadUtf8Bounded(f.absPath);
      for (const item of parsePyprojectTomlDependencies(raw)) {
        const norm = normalizePythonPkgName(item.name);
        if (!pythonDeclared.has(norm)) pythonDeclared.set(norm, item.version);
        const dedupKey = `python::${f.relPath}::${norm}`;
        if (seenDeps.has(dedupKey)) continue;
        seenDeps.add(dedupKey);
        const installed = isPythonInstalled(item.name);
        if (installed) pythonInstalledPackages.add(norm);
        const usedInCode =
          codeScan.pythonImports.has(norm) ||
          codeScan.pythonImports.has(item.name.toLowerCase());
        dependencyItems.push({
          name: item.name,
          version: item.version,
          ecosystem: 'python',
          dependencyType: item.dev ? 'development' : 'production',
          sourceFile: f.relPath,
          installationStatus: installed
            ? 'installed_verified'
            : hasPyLock
              ? 'lockfile_resolved'
              : pythonVenvPresent
                ? 'declared_only'
                : 'unverifiable_env',
          usedInCode,
          usageLabel: usedInCode ? 'Importada en código' : 'Declarada sin import directo',
          description: LIBRARY_DESCRIPTIONS[norm],
        });
      }
    }
  }

  // Rust Cargo.toml
  const rustDeclared = new Map<string, string | undefined>();
  for (const f of files.filter((x) => x.baseLower === 'cargo.toml')) {
    packageManagers.add('Cargo (Rust)');
    const raw = safeReadUtf8Bounded(f.absPath);
    for (const item of parseCargoTomlDependencies(raw)) {
      if (!rustDeclared.has(item.name)) rustDeclared.set(item.name, item.version);
      dependencyItems.push({
        name: item.name,
        version: item.version,
        ecosystem: 'rust',
        dependencyType: item.dev ? 'development' : 'production',
        sourceFile: f.relPath,
        installationStatus: lockfileSet.has('cargo.lock') ? 'lockfile_resolved' : 'unverifiable_env',
        usedInCode: false,
        usageLabel: 'Declarada en Cargo.toml',
      });
    }
  }

  // Go go.mod
  const goDeclared = new Map<string, string | undefined>();
  for (const f of files.filter((x) => x.baseLower === 'go.mod')) {
    packageManagers.add('Go Modules');
    const raw = safeReadUtf8Bounded(f.absPath);
    for (const item of parseGoModDependencies(raw)) {
      if (!goDeclared.has(item.name)) goDeclared.set(item.name, item.version);
      dependencyItems.push({
        name: item.name,
        version: item.version,
        ecosystem: 'go',
        dependencyType: 'production',
        sourceFile: f.relPath,
        installationStatus: lockfileSet.has('go.sum') ? 'lockfile_resolved' : 'unverifiable_env',
        usedInCode: false,
        usageLabel: 'Declarada en go.mod',
      });
    }
  }

  // Java Maven
  const javaDeclared = new Map<string, string | undefined>();
  for (const f of files.filter((x) => x.baseLower === 'pom.xml')) {
    packageManagers.add('Maven (Java)');
    const raw = safeReadUtf8Bounded(f.absPath);
    for (const item of parsePomXmlDependencies(raw)) {
      javaDeclared.set(item.name.toLowerCase(), item.version);
      dependencyItems.push({
        name: item.name,
        version: item.version,
        ecosystem: 'java',
        dependencyType: 'production',
        sourceFile: f.relPath,
        installationStatus: 'unverifiable_env',
        usedInCode: false,
        usageLabel: 'Declarada en pom.xml',
      });
    }
  }

  // .NET *.csproj
  const dotnetDeclared = new Map<string, string | undefined>();
  for (const f of files.filter((x) => x.baseLower.endsWith('.csproj'))) {
    packageManagers.add('NuGet (.NET)');
    const raw = safeReadUtf8Bounded(f.absPath);
    for (const item of parseCsprojDependencies(raw)) {
      dotnetDeclared.set(item.name.toLowerCase(), item.version);
      dependencyItems.push({
        name: item.name,
        version: item.version,
        ecosystem: 'dotnet',
        dependencyType: 'production',
        sourceFile: f.relPath,
        installationStatus: 'unverifiable_env',
        usedInCode: false,
        usageLabel: 'Declarada en .csproj',
      });
    }
  }

  // PHP composer.json
  const phpVendorDir = path.join(resolvedRoot, 'vendor');
  const phpVendorPresent = fs.existsSync(phpVendorDir) && fs.statSync(phpVendorDir).isDirectory();
  const phpDeclared = new Map<string, string | undefined>();
  for (const f of files.filter((x) => x.baseLower === 'composer.json')) {
    packageManagers.add('Composer (PHP)');
    const raw = safeReadUtf8Bounded(f.absPath);
    for (const item of parseComposerJsonDependencies(raw)) {
      phpDeclared.set(item.name.toLowerCase(), item.version);
      const vendorExists = phpVendorPresent && fs.existsSync(path.join(phpVendorDir, ...item.name.split('/')));
      dependencyItems.push({
        name: item.name,
        version: item.version,
        ecosystem: 'php',
        dependencyType: item.dev ? 'development' : 'production',
        sourceFile: f.relPath,
        installationStatus: vendorExists
          ? 'installed_verified'
          : lockfileSet.has('composer.lock')
            ? 'lockfile_resolved'
            : phpVendorPresent
              ? 'declared_only'
              : 'unverifiable_env',
        usedInCode: false,
        usageLabel: 'Declarada en composer.json',
      });
    }
  }

  // Ruby Gemfile
  const rubyDeclared = new Map<string, string | undefined>();
  for (const f of files.filter((x) => x.baseLower === 'gemfile')) {
    packageManagers.add('Bundler (Ruby)');
    const raw = safeReadUtf8Bounded(f.absPath);
    for (const item of parseGemfileDependencies(raw)) {
      rubyDeclared.set(item.name.toLowerCase(), item.version);
      dependencyItems.push({
        name: item.name,
        version: item.version,
        ecosystem: 'ruby',
        dependencyType: 'production',
        sourceFile: f.relPath,
        installationStatus: lockfileSet.has('gemfile.lock') ? 'lockfile_resolved' : 'unverifiable_env',
        usedInCode: false,
        usageLabel: 'Declarada en Gemfile',
      });
    }
  }

  // B. Frameworks, Libraries, Runtimes, Build Tools & Testing (strict evidence-based detection, zero project-name matching!)
  const frameworksAndTechnologies: TechInventoryFrameworkItem[] = [];
  for (const rule of FRAMEWORK_RULES) {
    const evidence: string[] = [];
    let version: string | undefined;
    let declaredInManifest = false;
    let importedInCode = false;
    let configuredInProject = false;
    let runtimeVerified = false;

    for (const pkg of rule.npmPackages || []) {
      if (npmDeclaredVersions.has(pkg)) {
        declaredInManifest = true;
        if (!version) version = npmDeclaredVersions.get(pkg);
        evidence.push(`package.json (${pkg})`);
      }
      if (codeScan.npmImports.has(pkg)) {
        importedInCode = true;
        evidence.push(`import '${pkg}'`);
      }
      if (npmInstalledPackages.has(pkg)) {
        runtimeVerified = true;
      }
    }

    for (const pkg of rule.pythonPackages || []) {
      const norm = normalizePythonPkgName(pkg);
      if (pythonDeclared.has(norm)) {
        declaredInManifest = true;
        if (!version) version = pythonDeclared.get(norm);
        evidence.push(`Manifiesto Python (${pkg})`);
      }
      if (codeScan.pythonImports.has(norm)) {
        importedInCode = true;
        evidence.push(`import ${pkg}`);
      }
      if (pythonInstalledPackages.has(norm)) {
        runtimeVerified = true;
      }
    }

    for (const pkg of rule.javaArtifacts || []) {
      for (const [declaredKey, ver] of javaDeclared.entries()) {
        if (declaredKey.includes(pkg.toLowerCase())) {
          declaredInManifest = true;
          if (!version) version = ver;
          evidence.push(`pom.xml (${declaredKey})`);
        }
      }
    }

    for (const pkg of rule.dotnetPackages || []) {
      for (const [declaredKey, ver] of dotnetDeclared.entries()) {
        if (declaredKey.includes(pkg.toLowerCase())) {
          declaredInManifest = true;
          if (!version) version = ver;
          evidence.push(`.csproj (${declaredKey})`);
        }
      }
    }

    for (const pkg of rule.phpPackages || []) {
      if (phpDeclared.has(pkg.toLowerCase())) {
        declaredInManifest = true;
        if (!version) version = phpDeclared.get(pkg.toLowerCase());
        evidence.push(`composer.json (${pkg})`);
      }
    }

    for (const pkg of rule.rubyGems || []) {
      if (rubyDeclared.has(pkg.toLowerCase())) {
        declaredInManifest = true;
        if (!version) version = rubyDeclared.get(pkg.toLowerCase());
        evidence.push(`Gemfile (${pkg})`);
      }
    }

    if (rule.configRegex) {
      for (const f of files) {
        if (rule.configRegex.test(f.baseLower)) {
          configuredInProject = true;
          evidence.push(f.relPath);
        }
      }
    }

    const codeFiles = codeScan.frameworkCodeMatches.get(rule.id);
    if (codeFiles && codeFiles.length > 0) {
      importedInCode = true;
      for (const cf of codeFiles) evidence.push(`código: ${cf}`);
    }

    const htmlFiles = codeScan.htmlMatches.get(rule.id);
    if (htmlFiles && htmlFiles.length > 0) {
      configuredInProject = true;
      for (const hf of htmlFiles) evidence.push(`HTML: ${hf}`);
    }

    if (rule.id === 'vue' && files.some((f) => f.ext === '.vue')) {
      configuredInProject = true;
      evidence.push('archivos .vue');
    }
    if (rule.id === 'svelte' && files.some((f) => f.ext === '.svelte')) {
      configuredInProject = true;
      evidence.push('archivos .svelte');
    }
    if (rule.id === 'astro' && files.some((f) => f.ext === '.astro')) {
      configuredInProject = true;
      evidence.push('archivos .astro');
    }
    if (rule.id === 'tailwind' && hasCssConfig) {
      const hasTailwindFile = files.some((f) => /^tailwind\.config\.(js|cjs|mjs|ts)$/.test(f.baseLower));
      if (hasTailwindFile) configuredInProject = true;
    }
    if (rule.id === 'nodejs') {
      if (declaredNodeEngineVersion) {
        declaredInManifest = true;
        if (!version) version = declaredNodeEngineVersion;
        evidence.push(`package.json (engines.node ${declaredNodeEngineVersion})`);
      }
      const nodeBackendImports = ['express', 'fastify', 'koa', '@nestjs/core', '@hono/node-server'];
      for (const pkg of nodeBackendImports) {
        if (codeScan.npmImports.has(pkg)) {
          importedInCode = true;
          evidence.push(`servidor Node (${pkg})`);
        }
      }
      if (npmManifests.length > 0 && (importedInCode || configuredInProject)) {
        declaredInManifest = true;
        evidence.push('package.json');
      }
    }

    const hasAnyEvidence =
      declaredInManifest || importedInCode || configuredInProject || runtimeVerified;
    if (!hasAnyEvidence) continue;

    // Never mark verified solely because it appeared in package.json/manifest
    const isVerified = importedInCode || configuredInProject || runtimeVerified;

    frameworksAndTechnologies.push({
      id: rule.id,
      name: rule.name,
      category: rule.category,
      categoryLabel: rule.categoryLabel,
      status: isVerified ? 'verified' : 'declared',
      version,
      evidence: Array.from(new Set(evidence)).slice(0, 5),
      evidenceDetails: {
        declaredInManifest,
        importedInCode,
        configuredInProject,
        runtimeVerified,
      },
    });
  }

  frameworksAndTechnologies.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'verified' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  // Sort dependencies: production first, then verified/used, then name
  const depTypeWeight: Record<TechInventoryDependencyType, number> = {
    production: 0,
    runtime: 1,
    peer: 2,
    optional: 3,
    development: 4,
  };
  dependencyItems.sort((a, b) => {
    if (depTypeWeight[a.dependencyType] !== depTypeWeight[b.dependencyType]) {
      return depTypeWeight[a.dependencyType] - depTypeWeight[b.dependencyType];
    }
    if (a.usedInCode !== b.usedInCode) return a.usedInCode ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const installedVerifiedCount = dependencyItems.filter((d) => d.installationStatus === 'installed_verified').length;
  const lockfileResolvedCount = dependencyItems.filter((d) => d.installationStatus === 'lockfile_resolved').length;
  const declaredOnlyCount = dependencyItems.filter((d) => d.installationStatus === 'declared_only').length;
  const unverifiableCount = dependencyItems.filter((d) => d.installationStatus === 'unverifiable_env').length;
  const productionCount = dependencyItems.filter((d) => d.dependencyType === 'production' || d.dependencyType === 'runtime').length;
  const developmentCount = dependencyItems.filter((d) => d.dependencyType === 'development').length;

  let envNote: string | undefined;
  if (npmManifests.length > 0 && !anyNodeModulesPresent) {
    envNote =
      'No existe una carpeta node_modules local en el workspace; las dependencias declaradas no pueden comprobarse como instaladas en este entorno.';
  } else if (pythonDeclared.size > 0 && !pythonVenvPresent) {
    envNote =
      'No se encontró un entorno virtual local (.venv / venv); la instalación real de paquetes Python no es verificable en este directorio.';
  }

  const resourceItems: TechInventoryResourceItem[] = Array.from(resourceMap.values())
    .map((item) => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      kindLabel: item.kindLabel,
      extensions: Array.from(item.extensions).sort(),
      fileCount: item.fileCount,
      totalBytes: item.totalBytes,
      sampleFiles: item.sampleFiles,
    }))
    .sort((a, b) => b.fileCount - a.fileCount || a.name.localeCompare(b.name));

  const detectedExtensions = Array.from(extCountMap.entries())
    .map(([ext, count]) => ({ ext, count }))
    .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext));

  const mainDirectories = Array.from(topDirCountMap.entries())
    .map(([name, fileCount]) => ({ name, fileCount }))
    .sort((a, b) => b.fileCount - a.fileCount || a.name.localeCompare(b.name));

  const summaryTags = Array.from(
    new Set([
      ...frameworksAndTechnologies
        .filter((f) => f.status === 'verified')
        .slice(0, 4)
        .map((f) => f.name),
      ...languagesAndFormats
        .filter((l) => l.kind === 'language' || l.kind === 'markup' || l.kind === 'stylesheet')
        .slice(0, 4)
        .map((l) => l.name),
    ])
  ).slice(0, 6);

  const inventory: ProjectTechInventory = {
    projectId,
    projectPath: resolvedRoot,
    fingerprint: walkResult.fingerprint,
    analyzedAt: new Date().toISOString(),
    incremental: false,
    source: 'filesystem',
    summaryTags,
    languagesAndFormats,
    frameworksAndTechnologies,
    librariesAndDependencies: {
      totalCount: dependencyItems.length,
      installedVerifiedCount,
      lockfileResolvedCount,
      declaredOnlyCount,
      unverifiableCount,
      productionCount,
      developmentCount,
      lockfilesDetected: lockfilesDetected.sort(),
      packageManagers: Array.from(packageManagers).sort(),
      environmentVerification: {
        nodeModulesPresent: anyNodeModulesPresent,
        pythonVenvPresent,
        phpVendorPresent,
        note: envNote,
      },
      items: dependencyItems,
    },
    toolsAndConfig: toolsAndConfig.sort((a, b) => a.path.localeCompare(b.path)),
    documentationAndResources: {
      totalFiles: resourceItems.reduce((acc, r) => acc + r.fileCount, 0),
      totalBytes: resourceItems.reduce((acc, r) => acc + r.totalBytes, 0),
      items: resourceItems,
    },
    structure: {
      totalAnalyzedFiles: files.length,
      totalDirectories: walkResult.totalDirectories,
      totalAnalyzedBytes,
      filesByCategory,
      detectedExtensions,
      configFiles: configFiles.sort(),
      mainDirectories,
      excludedDirectoriesCount: walkResult.excludedDirectories.length,
      excludedDirectories: walkResult.excludedDirectories,
      excludedSensitiveFilesCount: walkResult.excludedSensitiveFilesCount,
    },
  };

  inventoryCache.set(cacheKey, {
    fingerprint: walkResult.fingerprint,
    inventory,
    cachedAtMs: Date.now(),
  });

  // Cap cache size cleanly
  if (inventoryCache.size > 120) {
    const oldestKey = inventoryCache.keys().next().value;
    if (oldestKey) inventoryCache.delete(oldestKey);
  }

  return inventory;
}
