import crypto from 'node:crypto';
import { createInitialEngineeringAgents } from '../engineering/agents/catalog.ts';
import type { EngineeringDomain, SpecializedAgentRole } from '../engineering/types.ts';
import type {
  AgentProfile,
  AgentRole,
  AutonomousTeamMemberPlan,
  ExecutionWavePlan,
  GlobalAgentExecution,
  GlobalLiveNote,
  StructuredExecutionPlan,
  TeamAdaptationEvent,
} from '../types.ts';

const STOPWORDS = new Set([
  'para', 'como', 'con', 'sin', 'sobre', 'entre', 'desde', 'hasta', 'hacia',
  'que', 'los', 'las', 'una', 'uno', 'unos', 'unas', 'del', 'por', 'este',
  'esta', 'estos', 'estas', 'ese', 'esa', 'eso', 'cuando', 'donde', 'quien',
  'cual', 'pero', 'porque', 'aunque', 'todo', 'toda', 'todos', 'todas',
  'cada', 'solo', 'mas', 'muy', 'bien', 'mal', 'usar', 'usa', 'usando',
  'actuas', 'eres', 'agente', 'sistema', 'proyecto', 'codigo', 'datos',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'your',
  'you', 'are', 'can', 'not', 'but', 'all', 'any', 'use', 'using',
]);

export type RequestKind =
  | 'simple_question'
  | 'specific_technical'
  | 'focused_analysis'
  | 'web_page'
  | 'app_3d'
  | 'fullstack_app'
  | 'enterprise_platform'
  | 'security_audit'
  | 'bugfix_build'
  | 'research_docs'
  | 'software_tool';

export interface RequestDomainAnalysis {
  complexityLevel: 'simple' | 'moderate' | 'complex';
  requestKind: RequestKind;
  detectedDomains: string[];
  promptTokens: string[];
  wantsVisualAssets: boolean;
  wantsWorkspaceCode: boolean;
  wantsFullEnterpriseTeam: boolean;
  rationale: string;
}

export interface IndexedAgentCapability {
  agent: AgentProfile;
  specializedRole: string;
  domain: EngineeringDomain;
  tokens: Set<string>;
  capabilityTags: Set<string>;
  isCatalogBuiltIn: boolean;
  successRate: number;
}

function tokenizeKeywords(text: string): string[] {
  const normalized = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const parts = normalized.match(/[a-z0-9][a-z0-9._+-]{1,40}/g) || [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of parts) {
    const clean = raw.replace(/^[._-]+|[._-]+$/g, '');
    if (clean.length < 2 || STOPWORDS.has(clean) || seen.has(clean)) continue;
    seen.add(clean);
    unique.push(clean);
  }
  return unique;
}

// Derived directly from the canonical catalog so all 40 built-in agents are classified accurately
// and only truly user-created custom agents (#41+) receive the dynamic custom discovery boost.
const BUILTIN_CATALOG_PREFIXES = new Set<string>(
  createInitialEngineeringAgents().map((agent) => agent.id)
);

export function buildAgentCapabilityIndex(agents: AgentProfile[]): IndexedAgentCapability[] {
  return agents.map((agent) => {
    const specializedRole = String(agent.specializedRole || agent.role || 'custom');
    const domain: EngineeringDomain =
      agent.domain ||
      (agent.role === 'auditor'
        ? 'security'
        : agent.role === 'architect' || agent.role === 'analyst' || agent.role === 'researcher'
          ? 'architecture'
          : agent.role === 'documenter'
            ? 'intelligence'
            : 'development');

    const textCorpus = [
      agent.name,
      agent.description || '',
      agent.specialty,
      agent.systemInstructions,
      agent.role,
      specializedRole,
      domain,
      ...(agent.restrictions || []),
      ...(agent.allowedTools || []),
    ].join(' ');

    const tokens = new Set(tokenizeKeywords(textCorpus));
    const tags = new Set<string>([agent.role, specializedRole, domain]);

    for (const tool of agent.allowedTools || []) {
      tags.add(`tool:${tool}`);
    }
    if (agent.canWriteFiles) tags.add('can_write');

    // Semantic capability tags derived dynamically from agent metadata
    const fullLower = textCorpus.toLowerCase();
    const tagMatchers: Array<[string, RegExp]> = [
      ['architecture', /(arquitect|architect|modular|sistémic|sistem|tradeoff|acoplamiento)/i],
      ['system_architecture', /(distribuido|tolerancia|resiliencia|observabilidad|persistencia|concurrencia)/i],
      ['planning', /(plan|fases|dag|criterios de aceptaci|roadmap|descompone)/i],
      ['requirements', /(requisit|casos l[ií]mite|analisis|análisis|supuestos|cuellos)/i],
      ['research', /(investiga|fuentes|contrasta|comparativ|documental|evidencia)/i],
      ['frontend', /(frontend|react|vue|svelte|html|css|tailwind|dom|ui|ux|3d|three|webgl|canvas|accesibilidad)/i],
      ['ui_ux', /(diseño|diseno|ui|ux|visual|jerarqu[ií]a|tipograf|est[eé]tica|paleta|layout|narrativa|marca)/i],
      ['backend', /(backend|express|node|server|servidor|autenticaci|sesi[oó]n|middleware|negocio|microservicio)/i],
      ['api', /(api|rest|graphql|http|sse|endpoint|contrato|paginaci|idempotencia|webhook)/i],
      ['database', /(database|base de datos|sql|postgres|mysql|sqlite|mongo|drizzle|prisma|migraci|indice|esquema)/i],
      ['devops', /(devops|docker|ci\/cd|despliegue|deploy|build|entorno|puerto|vite|kubernetes|infraestructura)/i],
      ['mobile', /(mobile|m[oó]vil|responsive|pwa|t[aá]ctil|viewport|android|ios|react native)/i],
      ['creative', /(creativ|narrativa|art[ií]stic|multimedia|imagen|hero|concepto|branding|storytelling)/i],
      ['code_review', /(review|revisi[oó]n de diffs|bugs sutiles|legibilidad|deuda t[eé]cnica)/i],
      ['qa', /(qa|end-to-end|e2e|criterios de aceptaci|casos negativos|regresi)/i],
      ['testing', /(test|testing|vitest|jest|pytest|tdd|pruebas unitarias|integraci[oó]n|cobertura)/i],
      ['build_fix', /(build fixer|tsc|typescript|bundler|imports rotos|compilaci[oó]n|error de sintaxis)/i],
      ['refactoring', /(refactor|duplicaci[oó]n|cohesi[oó]n|limpieza estructural)/i],
      ['performance', /(performance|rendimiento|latencia|memoria|bundle|cach[eé]|complejidad|fps|shader|optimi)/i],
      ['security', /(seguridad|security|vulnerabilidad|riesgo|hardening|auditor)/i],
      ['appsec', /(appsec|owasp|xss|ssrf|csrf|traversal|inyecci[oó]n|sanitizaci)/i],
      ['dependencies', /(dependency|dependencias|package\.json|lockfile|cadena de suministro|supply chain)/i],
      ['secrets', /(secrets|secretos|api key|credenciales|tokens|\.env|redacci[oó]n|fuga)/i],
      ['permissions', /(permission|permisos|privilegio m[ií]nimo|rbac|aprobaci|sandbox|worktree|acceso)/i],
      ['documentation', /(document|gu[ií]as|readme|technical writer|manual|informe ejecutivo)/i],
      ['learning', /(learning|aprendizaje|patrones|lecciones|deduplicaci)/i],
      ['evaluation', /(evalua|benchmark|comparaci[oó]n de modelos|precisi[oó]n)/i],
      ['context', /(context|grafo de dependencias|presupuesto de tokens|compactaci)/i],
      ['routing', /(routing|enrutamiento|cuotas|fallback|costos|proveedores)/i],
      ['supervisor', /(supervisor|consenso|bloqueos|arbitraje)/i],
      ['3d', /(\b3d\b|three\.?js|webgl|glsl|shader|raymarch|canvas|escena)/i],
      ['accessibility', /(accesibilidad|a11y|wcag|aria|lectores de pantalla|contraste)/i],
      ['observability', /(observabilidad|m[eé]tricas|trazas|tracing|opentelemetry|logs|alertas|slo)/i],
      ['reliability', /(sre|fiabilidad|resiliencia|failover|circuit breaker|degradaci[oó]n)/i],
      ['data_engineering', /(etl|data engineer|ingesta|warehouse|streaming de datos|lake|parquet)/i],
      ['integration', /(webhook|sdk|oauth2?|sso|integraci[oó]n externa|terceros|erp|crm)/i],
      ['e2e', /(e2e|playwright|cypress|end-to-end|automatizaci[oó]n de navegador)/i],
      ['release', /(release|changelog|semver|versionado|publicaci[oó]n|rollback de release)/i],
    ];
    for (const [tag, rx] of tagMatchers) {
      if (rx.test(fullLower)) tags.add(tag);
    }

    const totalRuns = agent.metrics?.totalRuns || 0;
    const completed = agent.metrics?.completedRuns || 0;
    const successRate = totalRuns > 0 ? completed / totalRuns : 0.85;

    return {
      agent,
      specializedRole,
      domain,
      tokens,
      capabilityTags: tags,
      isCatalogBuiltIn: BUILTIN_CATALOG_PREFIXES.has(agent.id),
      successRate,
    };
  });
}

export function stripCheckpointAndPastedNoise(instruction: string): string {
  let clean = String(instruction || '');
  // Remove appended checkpoint resume payloads so resumed runs never inflate complexity
  const resumeIdx = clean.indexOf('[REANUDACIÓN DESDE CHECKPOINT');
  if (resumeIdx >= 0) {
    clean = clean.slice(0, resumeIdx);
  }
  // Drop verbose stack trace lines & raw fenced code blocks when counting natural-language scope
  clean = clean.replace(/```[\s\S]*?```/g, ' [code] ');
  clean = clean
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:at\s+\S+\s*\(|Trace:|Stack:|Caused by:)/i.test(line))
    .join('\n');
  return clean.trim() || String(instruction || '').trim();
}

export function hasNonNegatedPattern(text: string, pattern: RegExp): boolean {
  const source = String(text || '');
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const rx = new RegExp(pattern.source, flags);
  const negationRx =
    /\b(?:no|sin|ni|nor|evita|evitar|nunca|jam[aá]s|tampoco|ning[uú]n|ninguna|prohibido|not|don'?t|do\s+not|never|without|avoid|stop|skip)\b(?:\s+\w+){0,6}\s*$/i;
  let match: RegExpExecArray | null;
  while ((match = rx.exec(source)) !== null) {
    const start = match.index;
    const windowStart = Math.max(0, start - 70);
    // Stop prefix window at sentence/clause boundary so an earlier sentence's negation doesn't leak
    const rawPrefix = source.slice(windowStart, start);
    const clauseParts = rawPrefix.split(/[.!?;:\n]+/);
    const localClause = clauseParts[clauseParts.length - 1] || '';
    if (!negationRx.test(localClause)) {
      return true;
    }
    if (match[0].length === 0) rx.lastIndex += 1;
  }
  return false;
}

function hasRealErrorEvidence(text: string, pattern: RegExp): boolean {
  const source = String(text || '');
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const rx = new RegExp(pattern.source, flags);
  const negationRx =
    /\b(?:no\s+se\s+(?:encontr|detect|hall|registr|produc)\w*|sin\s+(?:errores?|fallos?|vulnerabilidades?|secretos?|fugas?|problemas?|riesgos?)|0\s+(?:errores?|fallos?|vulnerabilidades?|secretos?)|ning[uú]n\s+(?:error|fallo|secreto|riesgo)|ninguna\s+vulnerabilidad|libre\s+de|no\s+(?:hay|existen?)|clean|passed|zero\s+issues|no\s+issues|no\s+errors|no\s+vulnerabilities)\b/i;
  let match: RegExpExecArray | null;
  while ((match = rx.exec(source)) !== null) {
    const start = match.index;
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const lineEndIdx = source.indexOf('\n', start);
    const line = source.slice(lineStart, lineEndIdx >= 0 ? lineEndIdx : source.length);
    if (!negationRx.test(line)) {
      return true;
    }
    if (match[0].length === 0) rx.lastIndex += 1;
  }
  return false;
}

export function analyzeAutonomousRequest(
  instruction: string,
  options: {
    workspaceFiles?: string[];
    allowWorkspaceWrite?: boolean;
    hasAttachments?: boolean;
    hasDocuments?: boolean;
    incrementalMode?: boolean;
    incrementalScope?: 'single_file' | 'multi_file' | 'architectural';
    affectedFiles?: string[];
    hasExistingProject?: boolean;
  } = {}
): RequestDomainAnalysis {
  const clean = stripCheckpointAndPastedNoise(instruction);
  const lower = clean.toLowerCase();
  const promptTokens = tokenizeKeywords(clean);
  const wordCount = clean.split(/\s+/).filter(Boolean).length;

  const detectedDomains = new Set<string>();
  const domainPatterns: Array<[string, RegExp]> = [
    ['frontend', /(frontend|react|vue|svelte|angular|html|css|tailwind|dom|interfaz|landing|p[aá]gina web|sitio web|aplicaci[oó]n\s+web|web\s*app|spa|3d|three\.?js|webgl|canvas|shader|glsl|panel\s+administrativo|dashboard|portal|reportes|jsx|tsx)/i],
    ['ui_ux', /(\bui\b|\bux\b|dise[nñ]o|visual|est[eé]tic|paleta|tipograf|layout|accesibilidad|animaci|interactivo|responsiv|panel\s+administrativo|dashboard|portal)/i],
    ['backend', /(backend|servidor|server|express|node\.?js|python|fastapi|django|autenticaci|auth|jwt|oauth|sesion|sesi[oó]n|rbac|cola|worker|microservicio|full-?stack|cli\b|procesamiento de datos|pipeline|parser|etl|herramienta de software)/i],
    ['api', /(api|rest|graphql|endpoint|webhook|sse|streaming|websocket|contrato|http|ruta|reportes|panel\s+administrativo)/i],
    ['database', /(base de datos|database|db|sql|postgres|postgresql|mysql|sqlite|mariadb|mongodb|prisma|drizzle|migraci|tabla|esquema|modelo de datos|full-?stack|administrar|estudiantes|profesores|cursos|matr[ií]culas|calificaciones|inventario|facturaci[oó]n|\bcrud\b)/i],
    ['architecture', /(arquitectura|dise[nñ]o de sistema|sistema|modular|escalab|enterprise|empresarial|plataforma|saas|multi-?tenant|full-?stack|motor|pipeline|herramienta)/i],
    ['system_architecture', /(distribuido|resiliencia|tolerancia|observabilidad|alta disponibilidad|enterprise|empresarial|multi-?tenant|escalab)/i],
    ['planning', /(plan|hoja de ruta|fases|roadmap|estructura|plataforma|aplicaci[oó]n completa|enterprise|full-?stack)/i],
    ['requirements', /(requisito|analiza|an[aá]lisis|compara|ventajas|desventajas|diferencia|caso|criterio)/i],
    ['research', /(investiga|compara|fuentes|estado del arte|documentaci[oó]n|referencia|benchmark)/i],
    ['devops', /(devops|docker|ci\/cd|pipeline|deploy|despliegue|producci[oó]n|vite|build|env|infraestructura|monorepo|enterprise)/i],
    ['mobile', /(m[oó]vil|mobile|responsive|pwa|ios|android|t[aá]ctil|viewport)/i],
    ['creative', /(creativ|marca|branding|narrativa|concepto|hero|3d|estudio creativo|portafolio|banner|ilustraci|imagen)/i],
    ['code_review', /(revisa|review|audita|calidad|refactor|mantenibilidad|producci[oó]n|full-?stack|enterprise)/i],
    ['qa', /(qa|calidad|end-to-end|e2e|regresi[oó]n|validaci[oó]n|criterio|producci[oó]n|full-?stack|enterprise)/i],
    ['testing', /(test|tests|prueba|pruebas|vitest|jest|pytest|tdd|unitari|integraci[oó]n|cobertura|full-?stack|enterprise)/i],
    ['build_fix', /(error de compilaci|\btsc\b|typescript\s+(?:error|fail)|error\s+ts\d{4}|error\s+de\s+typescript|falla el build|no compila|arregla|corrige|repara|fix|bug|rot[oa]|is null|undefined|syntax error|unexpected|cannot read|no carga|no funciona|no renderiza|live preview)/i],
    ['refactoring', /(refactor|reestructura|simplifica|duplicad|limpia el c[oó]digo|deuda t[eé]cnica)/i],
    ['performance', /(rendimiento|performance|optimiza|latencia|velocidad|fps|memoria|bundle|shader|carga|webgl|three\.?js|3d)/i],
    ['security', /(seguridad|security|auditor|vulnerabilidad|owasp|hardening|cifrado|protecci[oó]n|auth|enterprise|full-?stack)/i],
    ['appsec', /(xss|ssrf|csrf|sql injection|inyecci[oó]n|owasp|sanitiz|traversal|autenticaci|segura|appsec|seguridad)/i],
    ['dependencies', /(dependencias|package\.json|npm|paquetes|librer[ií]as|vulnerabilidades de paquetes|enterprise)/i],
    ['secrets', /(secretos|secrets|api key|token|credencial|\.env|contrase[nñ]a|password|fuga)/i],
    ['permissions', /(permisos|rbac|roles|privilegio|autorizaci[oó]n|acceso|admin|tenant|enterprise)/i],
    ['documentation', /(documenta|documentaci[oó]n|readme|gu[ií]a|manual|openapi|swagger|arquitectura|full-?stack|enterprise)/i],
    ['learning', /(aprendizaje|patrones|lecciones|mejora continua|retrospectiva|enterprise)/i],
    ['evaluation', /(evalua|evaluaci[oó]n|m[eé]tricas|benchmark|comparativa|precision|calidad|enterprise)/i],
    ['context', /(contexto|dependencias del repo|grafo|repositorio completo|archivos del proyecto|enterprise)/i],
    ['routing', /(routing|proveedores|modelos|costos|cuotas|multi-modelo|enterprise)/i],
    ['supervisor', /(coordina|supervisa|consenso|enterprise)/i],
    ['3d', /(\b3d\b|three\.?js|webgl|glsl|shader|raymarch|escena 3d|modelo 3d|babylon)/i],
    ['accessibility', /(accesibilidad|a11y|wcag|aria|contraste|lector de pantalla)/i],
    ['observability', /(observabilidad|trazas|tracing|opentelemetry|alertas|slo|monitoreo)/i],
    ['reliability', /(\bsre\b|alta disponibilidad|failover|recuperaci[oó]n ante fallos)/i],
    ['data_engineering', /(\betl\b|ingesta de datos|data pipeline|warehouse|streaming de datos)/i],
    ['integration', /(integraci[oó]n externa|webhook|terceros|erp|crm|pasarela de pago|stripe)/i],
    ['e2e', /(\be2e\b|playwright|cypress|pruebas de navegador)/i],
    ['release', /(release|versionado|semver|publicaci[oó]n|changelog)/i],
  ];

  for (const [domainName, rx] of domainPatterns) {
    if (hasNonNegatedPattern(lower, rx)) detectedDomains.add(domainName);
  }
  if (hasNonNegatedPattern(lower, /(todos los agentes|equipo completo|(?:32|40) agentes)/i)) {
    detectedDomains.add('supervisor');
  }

  // Augment detected domains from active workspace file types or localized affected files
  const wsFiles = options.workspaceFiles || [];
  const affectedFiles = options.affectedFiles || [];
  const domainCheckFiles = affectedFiles.length > 0 ? affectedFiles : wsFiles;
  if (domainCheckFiles.some((f) => /\.(tsx|jsx|html|css|scss)$/i.test(f))) {
    if (affectedFiles.length > 0 || /proyecto|archivo|workspace|c[oó]digo|bot[oó]n|sidebar|dise[nñ]o|interfaz/i.test(lower)) {
      detectedDomains.add('frontend');
    }
  }
  if (domainCheckFiles.some((f) => /(?:^|\/)(?:server|routes|api|controller|prisma|schema|sql)/i.test(f))) {
    if (affectedFiles.length > 0 || /proyecto|archivo|workspace|c[oó]digo|audita|api|endpoint|servidor/i.test(lower)) {
      detectedDomains.add('backend');
    }
  }

  const isFromScratchBuild =
    /(?:crea|construye|desarrolla|genera|build|create|develop)\s+(?:desde\s+cero|from\s+scratch|una?\s+(?:nueva?|nuev[oa])\s+(?:app|aplicaci[oó]n|plataforma|sistema|p[aá]gina|sitio|dashboard|portal|juego))/i.test(
      lower
    );
  const isRepairRequest =
    !isFromScratchBuild &&
    (detectedDomains.has('build_fix') || Boolean(options.incrementalMode)) &&
    /(arregla|corrige|repara|fix|bug|error|falla|no\s+compila|no\s+carga|no\s+funciona|no\s+responde|no\s+guarda|no\s+elimina|no\s+borra|is\s+null|syntax|unexpected|undefined|broken|rot[oa]|sidebar|bot[oó]n)/i.test(
      lower
    );
  const mentionsSpecificFile =
    /\b[\w./-]+\.(?:tsx?|jsx?|mjs|cjs|css|scss|html?|json|py|rs|go)\b/i.test(clean);

  const buildIntent =
    /(crea|construye|desarrolla|dise[nñ]a|implementa|programa|genera|refactor|arregla|corrige|repara|migra|integra|modifica|actualiza|cambia|ajusta)/i.test(
      lower
    ) || Boolean(options.allowWorkspaceWrite);
  const fullstackSignals =
    detectedDomains.has('backend') &&
    (detectedDomains.has('frontend') || detectedDomains.has('database') || detectedDomains.has('api'));
  const explicitAllAgents = hasNonNegatedPattern(
    lower,
    /(todos los agentes|(?:32|40) agentes|equipo completo|all agents|every agent)/i
  );
  const explicitEnterpriseSignals =
    explicitAllAgents ||
    hasNonNegatedPattern(
      lower,
      /(enterprise|empresarial|plataforma completa|multi-?tenant|ecosistema|auditor[ií]a integral|arquitectura completa)/i
    );
  const app3dSignals =
    buildIntent &&
    !isRepairRequest &&
    !options.incrementalMode &&
    !explicitEnterpriseSignals &&
    detectedDomains.has('3d') &&
    /(app|aplicaci[oó]n|escena|juego|experiencia|viewer|visor|editor|mundo|simulador|estudio|sitio|web)/i.test(lower);
  const softwareToolSignals =
    buildIntent &&
    !isRepairRequest &&
    !options.incrementalMode &&
    !explicitEnterpriseSignals &&
    !app3dSignals &&
    !detectedDomains.has('frontend') &&
    !fullstackSignals &&
    (/(herramienta|cli\b|librer[ií]a|biblioteca|motor|engine|pipeline|procesamiento|procesador|parser|algoritmo|transformaci[oó]n|agregaci[oó]n|automatiz|script|utilidad|sdk)/i.test(lower) ||
      detectedDomains.has('testing') ||
      detectedDomains.has('backend'));
  // Long prompts alone (e.g., detailed bug reports or specs) must NOT escalate to enterprise_platform
  const enterpriseSignals =
    explicitEnterpriseSignals ||
    (!isRepairRequest &&
      !options.incrementalMode &&
      !softwareToolSignals &&
      !app3dSignals &&
      !fullstackSignals &&
      (detectedDomains.size >= 8 || (detectedDomains.size >= 6 && wordCount >= 110)));

  const isSimpleQuestion =
    !buildIntent &&
    !options.hasAttachments &&
    !options.hasDocuments &&
    wordCount <= 22 &&
    detectedDomains.size <= 2 &&
    /(\?|qu[eé]\s+es|cu[aá]l\s+es|diferencia\s+entre|explica|por\s+qu[eé]|c[oó]mo\s+funciona|resume|traduce|define|hola|buenos\s+d[ií]as|qu[eé]\s+tal)/i.test(
      lower
    );

  const isSpecificTechnical =
    !isSimpleQuestion &&
    !options.incrementalMode &&
    !explicitEnterpriseSignals &&
    !app3dSignals &&
    !fullstackSignals &&
    !options.hasAttachments &&
    !options.hasDocuments &&
    wordCount <= 24 &&
    detectedDomains.size >= 1 &&
    detectedDomains.size <= 2 &&
    !/(completa|completo|full-?stack|plataforma|auditor[ií]a|desde cero|m[oó]dulo|sistema de|moderna|avanzad[oa]|gesti[oó]n|dashboard|tailwind|\bvite\b)/i.test(lower) &&
    /(c[oó]mo|optimiza|consulta|regex|funci[oó]n|hook|endpoint|error|corrige|repara|arregla|explica|ejemplo|diferencia|snippet|tipado|type)/i.test(lower);

  const isSmallSingleFileRepair =
    isRepairRequest &&
    !explicitEnterpriseSignals &&
    options.incrementalScope !== 'multi_file' &&
    options.incrementalScope !== 'architectural' &&
    (!fullstackSignals || options.incrementalScope === 'single_file') &&
    wordCount <= 35 &&
    (options.incrementalScope === 'single_file' || mentionsSpecificFile || detectedDomains.size <= 3);

  let requestKind: RequestKind = 'focused_analysis';
  let complexityLevel: 'simple' | 'moderate' | 'complex' = 'moderate';

  if (options.incrementalMode && !isSimpleQuestion && !explicitEnterpriseSignals) {
    requestKind = 'bugfix_build';
    complexityLevel =
      options.incrementalScope === 'architectural'
        ? 'complex'
        : options.incrementalScope === 'multi_file'
          ? 'moderate'
          : 'simple';
  } else if (isSimpleQuestion) {
    requestKind = 'simple_question';
    complexityLevel = 'simple';
  } else if (isSmallSingleFileRepair) {
    requestKind = 'bugfix_build';
    complexityLevel = 'simple';
  } else if (isSpecificTechnical) {
    requestKind = 'specific_technical';
    complexityLevel = 'simple';
  } else if (enterpriseSignals) {
    requestKind = 'enterprise_platform';
    complexityLevel = 'complex';
  } else if (
    (detectedDomains.has('security') || detectedDomains.has('appsec') || detectedDomains.has('secrets')) &&
    /(audita|auditor[ií]a|vulnerabilidad|seguridad|pentest|revisa seguridad)/i.test(lower) &&
    !fullstackSignals
  ) {
    requestKind = 'security_audit';
    complexityLevel = 'complex';
  } else if (app3dSignals) {
    requestKind = 'app_3d';
    complexityLevel = 'complex';
  } else if (detectedDomains.has('build_fix') && isRepairRequest && !fullstackSignals) {
    requestKind = 'bugfix_build';
    complexityLevel = detectedDomains.size >= 4 && wordCount >= 40 ? 'complex' : 'moderate';
  } else if (fullstackSignals || /full-?stack/i.test(lower)) {
    requestKind = 'fullstack_app';
    complexityLevel = 'complex';
  } else if (
    buildIntent &&
    (detectedDomains.has('frontend') || detectedDomains.has('ui_ux') || detectedDomains.has('creative'))
  ) {
    requestKind = 'web_page';
    complexityLevel = wordCount >= 24 || detectedDomains.size >= 3 ? 'complex' : 'moderate';
  } else if (softwareToolSignals) {
    requestKind = 'software_tool';
    complexityLevel = wordCount >= 20 || detectedDomains.size >= 3 ? 'complex' : 'moderate';
  } else if (
    !buildIntent &&
    (detectedDomains.has('research') || options.hasAttachments || options.hasDocuments)
  ) {
    requestKind = 'research_docs';
    complexityLevel = wordCount >= 25 ? 'complex' : 'moderate';
  } else if (wordCount >= 45 && detectedDomains.size >= 4) {
    complexityLevel = 'complex';
  }

  const wantsVisualAssets =
    /(imagen|ilustraci[oó]n|logo|banner|mockup|hero|portada|icono|asset visual)/i.test(lower);

  const rationale =
    requestKind === 'simple_question'
      ? 'Consulta directa y acotada: se selecciona el único especialista más adecuado sin activar agentes innecesarios.'
      : requestKind === 'specific_technical'
        ? `Consulta o ajuste técnico específico (${Array.from(detectedDomains).join(', ') || 'técnico'}): se asignan 1–2 especialistas focalizados sin sobrecargar el equipo.`
        : requestKind === 'app_3d'
          ? `Aplicación 3D/WebGL detectada (${Array.from(detectedDomains).join(', ')}): se coordina arquitectura, frontend/3D, diseño visual, rendimiento, QA/testing y documentación según el alcance.`
          : requestKind === 'web_page'
            ? `Proyecto web/visual detectado (${Array.from(detectedDomains).join(', ') || 'UI/Frontend'}): se coordina equipo especializado en arquitectura, frontend, diseño UX/UI, calidad y verificación.`
            : requestKind === 'software_tool'
              ? `Herramienta de software / lógica y procesamiento detectada (${Array.from(detectedDomains).join(', ') || 'lógica/tests'}): se coordina equipo de arquitectura, implementación, testing automatizado y revisión.`
              : requestKind === 'fullstack_app'
                ? `Aplicación full-stack detectada (${Array.from(detectedDomains).join(', ')}): se reclutan especialistas de arquitectura, backend, API, base de datos, frontend, seguridad, testing y documentación.`
                : requestKind === 'enterprise_platform'
                  ? `Proyecto complejo/empresarial multi-dominio (${detectedDomains.size} dominios): se organiza un equipo amplio multi-ola con cobertura de arquitectura, implementación, QA, AppSec, infraestructura e inteligencia.`
                  : requestKind === 'security_audit'
                    ? 'Auditoría técnica y de seguridad: se movilizan los auditores especializados (AppSec, secretos, dependencias, permisos y revisión de código) con límite acotado.'
                    : requestKind === 'bugfix_build'
                      ? 'Diagnóstico y reparación técnica: se seleccionan especialistas del dominio afectado, revisión de código, seguridad si corresponde y testing focalizado.'
                      : 'Análisis multi-especialidad adaptado dinámicamente a los dominios de la solicitud.';

  return {
    complexityLevel,
    requestKind,
    detectedDomains: Array.from(detectedDomains),
    promptTokens,
    wantsVisualAssets,
    wantsWorkspaceCode: buildIntent,
    wantsFullEnterpriseTeam: requestKind === 'enterprise_platform',
    rationale,
  };
}

function getBaseWaveTier(agent: AgentProfile): number {
  const spec = String(agent.specializedRole || agent.role || '').toLowerCase();
  if (
    spec === 'context_manager' ||
    spec === 'research_agent' ||
    spec === 'requirements_analyst' ||
    spec === 'technical_planner' ||
    spec === 'software_architect' ||
    spec === 'system_architect' ||
    spec === 'principal_engineer' ||
    spec === 'model_routing_specialist' ||
    agent.role === 'architect' ||
    agent.role === 'researcher' ||
    agent.role === 'analyst' ||
    agent.role === 'creative'
  ) {
    if (spec === 'performance_analyst' || spec === 'evaluation_agent') return 2;
    return 0;
  }
  if (
    spec === 'build_fixer' ||
    spec === 'code_reviewer' ||
    spec === 'qa_engineer' ||
    spec === 'testing_specialist' ||
    spec === 'performance_analyst'
  ) {
    return 2;
  }
  // Parallel Implementation Lane: Backend, DB, API, DevOps, Frontend, UI/UX & Mobile execute concurrently
  if (
    spec === 'database_engineer' ||
    spec === 'backend_developer' ||
    spec === 'api_developer' ||
    spec === 'devops_engineer' ||
    spec === 'frontend_developer' ||
    spec === 'mobile_developer' ||
    spec === 'fullstack_developer' ||
    spec === 'refactoring_specialist' ||
    agent.role === 'developer' ||
    agent.role === 'designer'
  ) {
    return 1;
  }
  if (
    spec === 'security_engineer' ||
    spec === 'appsec_auditor' ||
    spec === 'secrets_auditor' ||
    spec === 'dependency_auditor' ||
    spec === 'permission_auditor' ||
    agent.role === 'auditor'
  ) {
    if (spec === 'agent_supervisor') return 4;
    return 3;
  }
  if (
    spec === 'documentation_agent' ||
    spec === 'learning_agent' ||
    spec === 'evaluation_agent' ||
    spec === 'agent_supervisor' ||
    agent.role === 'documenter'
  ) {
    return 4;
  }
  return 1;
}

const WAVE_FOCUS_LABELS: Record<number, string> = {
  0: 'Contexto, Requisitos, Investigación y Arquitectura',
  1: 'Implementación Paralela (Backend/API/DB + Frontend/UI/UX)',
  2: 'Revisión de Código, QA, Testing y Rendimiento',
  3: 'Auditoría Integral de Seguridad, Secretos, Dependencias y Permisos',
  4: 'Documentación, Evaluación, Aprendizaje y Supervisión Final',
};

const NON_BLOCKING_SPECIALIZED_ROLES = new Set<string>([
  'performance_analyst',
  'evaluation_agent',
  'learning_agent',
  'documentation_agent',
  'model_routing_specialist',
  'research_agent',
  'creative',
]);

export function validateDagAcyclic(
  dependencies: Record<string, string[]>
): { valid: boolean; cycleNodes: string[] } {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const cycleNodes = new Set<string>();

  const dfs = (node: string) => {
    if (visited.has(node)) return;
    if (visiting.has(node)) {
      cycleNodes.add(node);
      return;
    }
    visiting.add(node);
    for (const dep of dependencies[node] || []) {
      dfs(dep);
    }
    visiting.delete(node);
    visited.add(node);
  };

  for (const node of Object.keys(dependencies)) {
    dfs(node);
  }
  return { valid: cycleNodes.size === 0, cycleNodes: Array.from(cycleNodes) };
}

export interface TopologicalWavesResult {
  waves: ExecutionWavePlan[];
  waveByAgentId: Map<string, number>;
  dependencies: Record<string, string[]>;
  criticalDependencies: Record<string, string[]>;
  optionalDependencies: Record<string, string[]>;
  dagValidated: boolean;
  dagCycleWarnings: string[];
}

export function buildMultiWaveExecutionDag(
  agents: AgentProfile[],
  explicitDependencies: Record<string, string[]> = {},
  options: { parallelMode?: boolean; allowWorkspaceWrite?: boolean } = {}
): TopologicalWavesResult {
  const selectedIds = new Set(agents.map((a) => a.id));
  const byId = new Map(agents.map((a) => [a.id, a]));
  const rawTier = new Map<string, number>();

  for (const agent of agents) {
    if (options.parallelMode) {
      // In pure parallel mode, only delay agents that have explicit dependencies or write/audit safety ordering
      const hasExplicitDeps = (explicitDependencies[agent.id] || []).some(
        (d) => d !== agent.id && selectedIds.has(d)
      );
      if (hasExplicitDeps) {
        rawTier.set(agent.id, 1);
      } else if (
        options.allowWorkspaceWrite &&
        agent.role === 'auditor' &&
        agents.some((other) => other.role === 'developer' || other.role === 'designer')
      ) {
        rawTier.set(agent.id, 1);
      } else {
        rawTier.set(agent.id, 0);
      }
    } else {
      rawTier.set(agent.id, getBaseWaveTier(agent));
    }
  }

  // Respect explicit dependencies without creating cycles
  const dependencies: Record<string, string[]> = {};
  for (const agent of agents) {
    const cleanExplicit = (explicitDependencies[agent.id] || []).filter(
      (depId) => depId !== agent.id && selectedIds.has(depId)
    );
    dependencies[agent.id] = Array.from(new Set(cleanExplicit));
  }

  // Iterative relaxation so dependent agents sit strictly in a later wave than their prerequisites
  const maxIterations = Math.min(agents.length + 2, 12);
  for (let iter = 0; iter < maxIterations; iter++) {
    let changed = false;
    for (const agent of agents) {
      const myTier = rawTier.get(agent.id) || 0;
      for (const depId of dependencies[agent.id] || []) {
        const depTier = rawTier.get(depId) || 0;
        if (myTier <= depTier) {
          rawTier.set(agent.id, Math.min(8, depTier + 1));
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // Compact sparse tiers into sequential waves 0..K
  const distinctTiers = Array.from(new Set(rawTier.values())).sort((a, b) => a - b);
  const compactIndexByTier = new Map<number, number>();
  distinctTiers.forEach((tier, idx) => compactIndexByTier.set(tier, idx));

  const waveBuckets = new Map<number, string[]>();
  const waveByAgentId = new Map<string, number>();

  for (const agent of agents) {
    const raw = rawTier.get(agent.id) || 0;
    const waveIdx = compactIndexByTier.get(raw) ?? 0;
    waveByAgentId.set(agent.id, waveIdx);
    const list = waveBuckets.get(waveIdx) || [];
    list.push(agent.id);
    waveBuckets.set(waveIdx, list);
  }

  // Populate lean topological dependencies strictly to direct prior wave(s) so agents are never stalled by unrelated peers
  if (!options.parallelMode) {
    for (const agent of agents) {
      const myWave = waveByAgentId.get(agent.id) ?? 0;
      if (myWave === 0 || (dependencies[agent.id] || []).length > 0) continue;
      const directUpstream: string[] = [];
      for (const prevAgent of agents) {
        const prevWave = waveByAgentId.get(prevAgent.id) ?? 0;
        if (prevWave === myWave - 1) {
          directUpstream.push(prevAgent.id);
        }
      }
      if (directUpstream.length === 0) {
        for (const prevAgent of agents) {
          if ((waveByAgentId.get(prevAgent.id) ?? 0) < myWave) {
            directUpstream.push(prevAgent.id);
          }
        }
      }
      // Semantic domain-affinity upstream selection so agents depend only on relevant prior-wave specialists
      const mySpec = String(agent.specializedRole || agent.role || '').toLowerCase();
      const myDomain = agent.domain || 'development';
      const maxDeps = myWave === 1 ? 2 : 4;
      const rankedUpstream = directUpstream
        .map((upId) => {
          const up = byId.get(upId);
          if (!up) return { id: upId, weight: 0 };
          const upSpec = String(up.specializedRole || up.role || '').toLowerCase();
          const upDomain = up.domain || 'development';
          let weight = 0;
          if (upDomain === myDomain) weight += 4;
          if (
            myWave === 1 &&
            (upSpec === 'software_architect' ||
              upSpec === 'system_architect' ||
              upSpec === 'technical_planner' ||
              upSpec === 'principal_engineer')
          ) {
            weight += 5;
          }
          if (mySpec === 'appsec_auditor' || mySpec === 'security_engineer' || mySpec === 'permission_auditor') {
            if (['backend_developer', 'api_developer', 'fullstack_developer', 'database_engineer', 'integration_specialist'].includes(upSpec)) {
              weight += 4;
            }
          }
          if (mySpec === 'qa_engineer' || mySpec === 'accessibility_auditor' || mySpec === 'e2e_automation_engineer') {
            if (['frontend_developer', 'fullstack_developer', 'mobile_developer'].includes(upSpec) || up.role === 'designer') {
              weight += 4;
            }
          }
          if (mySpec === 'build_fixer') {
            if (['frontend_developer', 'backend_developer', 'api_developer', 'fullstack_developer', 'devops_engineer', 'database_engineer'].includes(upSpec)) {
              weight += 5;
            }
          }
          if (mySpec === 'testing_specialist' || mySpec === 'code_reviewer') {
            if (['backend_developer', 'frontend_developer', 'api_developer', 'fullstack_developer', 'build_fixer', 'refactoring_specialist'].includes(upSpec)) {
              weight += 3;
            }
          }
          if (mySpec === 'documentation_agent') {
            if (['software_architect', 'system_architect', 'code_reviewer', 'qa_engineer', 'appsec_auditor'].includes(upSpec)) {
              weight += 3;
            }
          }
          if (mySpec === 'agent_supervisor') weight += 2;
          return { id: upId, weight };
        })
        .sort((a, b) => b.weight - a.weight);

      const meaningful = rankedUpstream.filter((item) => item.weight > 0);
      dependencies[agent.id] = (meaningful.length > 0 ? meaningful : rankedUpstream)
        .slice(0, maxDeps)
        .map((item) => item.id);
    }
  } else if (options.allowWorkspaceWrite) {
    const builders = agents
      .filter((a) => a.role === 'developer' || a.role === 'designer')
      .map((a) => a.id);
    for (const agent of agents) {
      if (agent.role === 'auditor' && builders.length > 0 && dependencies[agent.id].length === 0) {
        dependencies[agent.id] = builders.filter((id) => id !== agent.id);
      }
    }
  }

  // Break any accidental mutual cycle cleanly using wave order
  for (const agent of agents) {
    const myWave = waveByAgentId.get(agent.id) ?? 0;
    dependencies[agent.id] = (dependencies[agent.id] || []).filter((depId) => {
      const depAgent = byId.get(depId);
      if (!depAgent) return false;
      return (waveByAgentId.get(depId) ?? 0) < myWave;
    });
  }

  // Classify critical vs optional/informative dependencies so non-critical failures never block independent tasks
  const criticalDependencies: Record<string, string[]> = {};
  const optionalDependencies: Record<string, string[]> = {};
  for (const agent of agents) {
    const allDeps = dependencies[agent.id] || [];
    const critical: string[] = [];
    const optional: string[] = [];
    const explicitSet = new Set(explicitDependencies[agent.id] || []);
    for (const depId of allDeps) {
      const depAgent = byId.get(depId);
      const depSpec = String(depAgent?.specializedRole || depAgent?.role || '').toLowerCase();
      // Informative/advisory roles are optional unless explicitly forced by caller in a custom non-wave context
      const isOptionalRole = NON_BLOCKING_SPECIALIZED_ROLES.has(depSpec) && !explicitSet.has(depId);
      // Documenter/reviewer/learning agents degrade gracefully if an upstream auditor/analyst fails
      const mySpec = String(agent.specializedRole || agent.role || '').toLowerCase();
      const myRoleCanProceedPartially =
        mySpec === 'documentation_agent' ||
        mySpec === 'learning_agent' ||
        mySpec === 'evaluation_agent' ||
        mySpec === 'performance_analyst';
      if (isOptionalRole || (myRoleCanProceedPartially && depSpec !== 'software_architect' && depSpec !== 'system_architect')) {
        optional.push(depId);
      } else {
        critical.push(depId);
      }
    }
    criticalDependencies[agent.id] = critical;
    optionalDependencies[agent.id] = optional;
  }

  const acyclicCheck = validateDagAcyclic(dependencies);
  const dagCycleWarnings = acyclicCheck.valid
    ? []
    : [`Ciclo residual detectado y saneado en: ${acyclicCheck.cycleNodes.join(', ')}`];

  const waves: ExecutionWavePlan[] = Array.from(waveBuckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([waveIndex, agentIds]) => {
      const sampleTiers = agentIds.map((id) => getBaseWaveTier(byId.get(id)!));
      const dominantTier = sampleTiers[0] ?? waveIndex;
      return {
        waveIndex,
        focus: WAVE_FOCUS_LABELS[dominantTier] || `Ola de ejecución #${waveIndex + 1}`,
        agentIds,
      };
    });

  return {
    waves,
    waveByAgentId,
    dependencies,
    criticalDependencies,
    optionalDependencies,
    dagValidated: acyclicCheck.valid,
    dagCycleWarnings,
  };
}

export interface AutonomousSelectionResult {
  analysis: RequestDomainAnalysis;
  selectedAgents: AgentProfile[];
  memberPlans: AutonomousTeamMemberPlan[];
  dag: TopologicalWavesResult;
  totalCatalogAgents: number;
}

export function selectAutonomousTeam(options: {
  allAgents: AgentProfile[];
  instruction: string;
  workspaceFiles?: string[];
  allowWorkspaceWrite?: boolean;
  hasAttachments?: boolean;
  hasDocuments?: boolean;
  explicitPool?: AgentProfile[];
  selectionScope?: 'catalog' | 'selected';
  coordinationMode?: 'auto' | 'manual';
  incrementalMode?: boolean;
  incrementalScope?: 'single_file' | 'multi_file' | 'architectural';
  affectedFiles?: string[];
  hasExistingProject?: boolean;
}): AutonomousSelectionResult {
  const catalogEnabled = options.allAgents.filter((a) => a.enabled);
  const fullPool =
    options.selectionScope === 'selected' && options.explicitPool && options.explicitPool.length > 0
      ? options.explicitPool
      : catalogEnabled.length > 0
        ? catalogEnabled
        : options.allAgents;

  const analysis = analyzeAutonomousRequest(options.instruction, {
    workspaceFiles: options.workspaceFiles,
    allowWorkspaceWrite: options.allowWorkspaceWrite,
    hasAttachments: options.hasAttachments,
    hasDocuments: options.hasDocuments,
    incrementalMode: options.incrementalMode,
    incrementalScope: options.incrementalScope,
    affectedFiles: options.affectedFiles,
    hasExistingProject: options.hasExistingProject,
  });

  // Manual mode or explicit narrow scope: keep requested pool directly without dropping agents
  if (
    options.coordinationMode === 'manual' ||
    (options.selectionScope === 'selected' && options.explicitPool && options.explicitPool.length > 0)
  ) {
    const chosen = options.explicitPool && options.explicitPool.length > 0 ? options.explicitPool : fullPool;
    const dag = buildMultiWaveExecutionDag(chosen, {}, {
      parallelMode: false,
      allowWorkspaceWrite: options.allowWorkspaceWrite,
    });
    const indexed = buildAgentCapabilityIndex(chosen);
    const memberPlansRaw: AutonomousTeamMemberPlan[] = indexed.map((entry) => {
      const waveIndex = dag.waveByAgentId.get(entry.agent.id) ?? 0;
      return {
        agentId: entry.agent.id,
        agentName: entry.agent.name,
        role: entry.agent.role,
        specializedRole: entry.specializedRole,
        domain: entry.domain,
        specialty: entry.agent.specialty,
        score: 80,
        matchedCapabilities: Array.from(entry.capabilityTags).slice(0, 6),
        reason:
          options.coordinationMode === 'manual'
            ? 'Seleccionado manualmente por el operador.'
            : 'Incluido en el alcance explícito de la sesión.',
        waveIndex,
        dependsOnAgentIds: dag.dependencies[entry.agent.id] || [],
        responsibility: `Desde tu especialidad (${entry.agent.specialty}), resuelve: ${options.instruction.slice(0, 200)}`,
      };
    });
    const memberPlans = assignCentralizedFileOwnership(memberPlansRaw, chosen, {
      allowWorkspaceWrite: options.allowWorkspaceWrite,
      incrementalMode: options.incrementalMode,
      affectedFiles: options.affectedFiles,
    });
    return {
      analysis,
      selectedAgents: chosen,
      memberPlans,
      dag,
      totalCatalogAgents: options.allAgents.length,
    };
  }

  const indexed = buildAgentCapabilityIndex(fullPool);
  const domainSet = new Set(analysis.detectedDomains);

  interface ScoredCandidate {
    entry: IndexedAgentCapability;
    score: number;
    matchedTags: string[];
    matchedKeywords: string[];
    reason: string;
  }

  const scored: ScoredCandidate[] = indexed.map((entry) => {
    let score = 0;
    const matchedTags: string[] = [];
    const matchedKeywords: string[] = [];

    // 1. Domain & specialty tag matches
    for (const d of domainSet) {
      if (entry.capabilityTags.has(d) || entry.specializedRole === d) {
        score += entry.specializedRole === d ? 32 : 20;
        matchedTags.push(d);
      }
    }

    // 2. Direct lexical affinity between user prompt and agent's live name/specialty/instructions
    for (const tok of analysis.promptTokens) {
      if (entry.tokens.has(tok)) {
        score += entry.isCatalogBuiltIn ? 9 : 16;
        matchedKeywords.push(tok);
      }
    }

    // 3. Tool & permission fit
    if (analysis.wantsVisualAssets && entry.agent.allowedTools.includes('image_gen')) {
      score += 24;
      matchedTags.push('tool:image_gen');
    }
    if (analysis.wantsWorkspaceCode && entry.agent.canWriteFiles) {
      score += 14;
    }
    if ((options.hasAttachments || options.hasDocuments) && entry.agent.allowedTools.includes('doc_search')) {
      score += 12;
    }

    // 4. Special request-kind structural fit
    const lowerInstruction = options.instruction.toLowerCase();
    const isAuthFocused = /(autenticaci|auth|login|sesi[oó]n|jwt|oauth|rbac|permisos|contrase[nñ]a)/i.test(lowerInstruction);
    const isBuildErrorFocused =
      /(?:error|fall[oóa]|roto|failed|broken).*(?:build|compil|tsc|syntax|import)|(?:build|compil|tsc|typescript)\s+(?:error|fail|roto|fall[oóa]|broken)|error\s+ts\d{4}|\btsc\b|no\s+compila|sintaxis|syntax\s+error/i.test(
        lowerInstruction
      );
    const isDbFocused = /(sql|postgres|mysql|sqlite|mongo|database|base de datos|prisma|drizzle|firestore|esquema|migraci)/i.test(lowerInstruction);
    const isJsOrWebQuestion = /(javascript|typescript|react|css|html|promesa|async|await|dom|vue|svelte|frontend)/i.test(lowerInstruction);
    const isApiFocused = /(\bapi\b|rest|graphql|endpoint|http|webhook|sse|websocket)/i.test(lowerInstruction);

    if (analysis.requestKind === 'simple_question' || analysis.requestKind === 'specific_technical') {
      if (isApiFocused && ['api_developer', 'backend_developer', 'software_architect'].includes(entry.specializedRole)) {
        score += 36;
      } else if (isJsOrWebQuestion && ['frontend_developer', 'fullstack_developer'].includes(entry.specializedRole)) {
        score += 36;
      } else if (isDbFocused && entry.specializedRole === 'database_engineer') {
        score += 38;
      } else if (isAuthFocused && ['backend_developer', 'appsec_auditor', 'permission_auditor'].includes(entry.specializedRole)) {
        score += 36;
      } else if (matchedKeywords.length > 0 || matchedTags.length > 0) {
        score += 12;
      } else if (entry.specializedRole === 'requirements_analyst' || entry.specializedRole === 'research_agent') {
        score += 14;
      }
      // Prevent unrelated ops/reliability/observability agents from hijacking simple educational questions
      if (
        ['observability_engineer', 'reliability_engineer', 'release_manager', 'e2e_automation_engineer', 'data_engineer', 'performance_optimizer'].includes(entry.specializedRole) &&
        !analysis.detectedDomains.includes(entry.specializedRole.replace('_engineer', '')) &&
        matchedKeywords.length < 2
      ) {
        score -= 22;
      }
      // Avoid bloated specialists for tiny questions unless custom keyword match is high
      if (!entry.isCatalogBuiltIn && matchedKeywords.length >= 2) {
        score += 24;
      }
      if (entry.specializedRole === 'build_fixer' && !isBuildErrorFocused) {
        score -= 22;
      }
    } else if (analysis.requestKind === 'app_3d') {
      if (
        ['software_architect', 'frontend_developer', 'creative', 'performance_optimizer', 'testing_specialist', 'qa_engineer'].includes(
          entry.specializedRole
        ) ||
        entry.agent.role === 'designer'
      ) {
        score += 32;
      } else if (entry.specializedRole === 'performance_analyst') {
        score += 6;
      }
      if (/completa|completo|producci[oó]n/i.test(lowerInstruction)) {
        if (['documentation_agent', 'appsec_auditor'].includes(entry.specializedRole)) score += 30;
      }
      if (
        ['mobile_developer', 'build_fixer', 'database_engineer', 'release_manager', 'data_engineer', 'e2e_automation_engineer', 'devops_engineer', 'refactoring_specialist'].includes(entry.specializedRole) &&
        !analysis.detectedDomains.includes(entry.specializedRole.replace('_engineer', ''))
      ) {
        score -= 22;
      }
    } else if (analysis.requestKind === 'web_page') {
      if (
        ['software_architect', 'technical_planner', 'frontend_developer', 'fullstack_developer', 'creative', 'qa_engineer', 'code_reviewer', 'performance_analyst'].includes(
          entry.specializedRole
        ) ||
        entry.agent.role === 'designer'
      ) {
        score += 24;
      }
      // Avoid recruiting heavy backend/meta/build-fixer overhead on focused web pages unless prompt matched directly
      if (
        ['learning_agent', 'evaluation_agent', 'model_routing_specialist', 'agent_supervisor', 'database_engineer', 'devops_engineer'].includes(
          entry.specializedRole
        ) &&
        matchedTags.length === 0
      ) {
        score -= 12;
      }
      if (entry.specializedRole === 'build_fixer' && !isBuildErrorFocused) {
        score -= 26;
      }
    } else if (analysis.requestKind === 'software_tool') {
      if (
        ['software_architect', 'technical_planner', 'backend_developer', 'fullstack_developer', 'testing_specialist', 'qa_engineer', 'code_reviewer', 'performance_analyst', 'documentation_agent'].includes(
          entry.specializedRole
        )
      ) {
        score += 26;
      }
      if (
        ['mobile_developer', 'creative'].includes(entry.specializedRole) &&
        matchedTags.length === 0
      ) {
        score -= 10;
      }
    } else if (analysis.requestKind === 'fullstack_app') {
      if (
        [
          'software_architect',
          'system_architect',
          'technical_planner',
          'requirements_analyst',
          'backend_developer',
          'frontend_developer',
          'api_developer',
          'database_engineer',
          'fullstack_developer',
          'qa_engineer',
          'testing_specialist',
          'code_reviewer',
          'appsec_auditor',
          'security_engineer',
          'documentation_agent',
          'devops_engineer',
        ].includes(entry.specializedRole) ||
        entry.agent.role === 'designer'
      ) {
        score += 42;
      } else if (
        ['data_engineer', 'release_manager', 'integration_specialist', 'e2e_automation_engineer', 'observability_engineer', 'reliability_engineer', 'performance_optimizer'].includes(entry.specializedRole)
      ) {
        const domainMap: Record<string, string> = {
          data_engineer: 'data_engineering',
          release_manager: 'release',
          integration_specialist: 'integration',
          e2e_automation_engineer: 'e2e',
          observability_engineer: 'observability',
          reliability_engineer: 'reliability',
          performance_optimizer: 'performance',
        };
        if (!analysis.detectedDomains.includes(domainMap[entry.specializedRole] || '')) {
          score -= 22;
        }
      }
      if (
        (analysis.detectedDomains.includes('security') || analysis.detectedDomains.includes('appsec') || isAuthFocused) &&
        ['appsec_auditor', 'security_engineer', 'permission_auditor'].includes(entry.specializedRole)
      ) {
        score += 36;
      }
      if (entry.specializedRole === 'build_fixer' && !isBuildErrorFocused) {
        score -= 26;
      }
    } else if (analysis.requestKind === 'security_audit') {
      if (
        ['appsec_auditor', 'security_engineer', 'secrets_auditor', 'dependency_auditor', 'permission_auditor', 'code_reviewer'].includes(
          entry.specializedRole
        )
      ) {
        score += 48;
      } else if (['backend_developer', 'system_architect', 'qa_engineer'].includes(entry.specializedRole) && (isAuthFocused || isApiFocused)) {
        score += 22;
      } else if (entry.domain === 'security') {
        score += 18;
      } else {
        score -= 28;
      }
    } else if (analysis.requestKind === 'bugfix_build') {
      const affected = options.affectedFiles || [];
      const hasUiAffected =
        affected.some((f) => /\.(?:tsx|jsx|css|scss|html)$/i.test(f)) ||
        /(bot[oó]n|sidebar|navbar|header|modal|ui|ux|dise[nñ]o|css|tailwind|layout|componente|render)/i.test(
          lowerInstruction
        );
      const hasBackendAffected =
        affected.some((f) => /(?:^|\/)(?:server|api|routes|controllers?|backend)/i.test(f)) ||
        /(backend|servidor|express|ruta|endpoint)/i.test(lowerInstruction);
      const isSimpleIncremental =
        analysis.complexityLevel === 'simple' || Boolean(options.incrementalMode);

      if (!options.incrementalMode && analysis.complexityLevel !== 'simple') {
        if (['code_reviewer', 'testing_specialist', 'qa_engineer'].includes(entry.specializedRole)) {
          score += 20;
        }
      } else {
        // In incremental / simple repair mode, prefer direct write-capable implementation specialists over pure reviewers/documenters
        if (
          ['documentation_agent', 'learning_agent', 'evaluation_agent', 'agent_supervisor', 'context_manager', 'model_routing_specialist', 'research_agent', 'requirements_analyst', 'code_reviewer', 'qa_engineer'].includes(
            entry.specializedRole
          )
        ) {
          score -= 40;
        }
        if (options.allowWorkspaceWrite && !entry.agent.canWriteFiles) {
          score -= 60;
        }
        if (options.allowWorkspaceWrite && entry.agent.canWriteFiles) {
          score += 28;
        }
      }

      if (hasUiAffected && ['frontend_developer', 'fullstack_developer'].includes(entry.specializedRole)) {
        score += 42;
      }
      if (hasBackendAffected && ['backend_developer', 'api_developer', 'fullstack_developer'].includes(entry.specializedRole)) {
        score += 42;
      }
      if (options.incrementalScope === 'architectural' && entry.specializedRole === 'software_architect') {
        score += 44;
      }

      if (isBuildErrorFocused && entry.specializedRole === 'build_fixer') {
        score += 40;
      } else if (!isBuildErrorFocused && entry.specializedRole === 'build_fixer') {
        score -= isSimpleIncremental ? 20 : 12;
      }
      if (isAuthFocused) {
        if (['backend_developer', 'appsec_auditor', 'permission_auditor', 'testing_specialist'].includes(entry.specializedRole)) {
          score += 46;
        }
        if (['frontend_developer', 'data_engineer', 'release_manager', 'sre_reliability', 'reliability_engineer', 'integration_specialist', 'mobile_developer', 'designer', 'devops_engineer'].includes(entry.specializedRole)) {
          score -= 26;
        }
      } else if (isDbFocused && entry.specializedRole === 'database_engineer') {
        score += 40;
      } else if (isApiFocused && ['api_developer', 'backend_developer'].includes(entry.specializedRole)) {
        score += 36;
      } else {
        if (['fullstack_developer', 'build_fixer', 'backend_developer', 'frontend_developer'].includes(entry.specializedRole)) {
          score += 24;
        }
      }
    } else if (analysis.requestKind === 'enterprise_platform') {
      // Broad cross-domain eligibility: every domain specialist starts with positive relevance,
      // while core delivery roles receive priority so adaptive caps never drop frontend/backend/architect
      score += 18;
      if (
        (entry.specializedRole === 'frontend_developer' && domainSet.has('frontend')) ||
        (entry.specializedRole === 'backend_developer' && domainSet.has('backend')) ||
        (entry.specializedRole === 'database_engineer' && domainSet.has('database')) ||
        ['software_architect', 'fullstack_developer', 'testing_specialist', 'qa_engineer'].includes(
          entry.specializedRole
        )
      ) {
        score += 30;
      }
    }

    // 5. Custom agent dynamic discovery boost (ONLY truly user-created custom agents #41+)
    if (!entry.isCatalogBuiltIn && matchedKeywords.length >= 1) {
      score += 18 + Math.min(24, matchedKeywords.length * 6);
    }

    // 6. Historical reliability factor
    score += Math.round((entry.successRate - 0.5) * 10);

    const uniqueReasons: string[] = [];
    if (matchedTags.length > 0) uniqueReasons.push(`dominios: ${Array.from(new Set(matchedTags)).slice(0, 4).join(', ')}`);
    if (matchedKeywords.length > 0) uniqueReasons.push(`afinidad: ${matchedKeywords.slice(0, 4).join(', ')}`);
    if (!entry.isCatalogBuiltIn) uniqueReasons.push('agente personalizado descubierto dinámicamente');

    return {
      entry,
      score,
      matchedTags: Array.from(new Set(matchedTags)),
      matchedKeywords,
      reason:
        uniqueReasons.length > 0
          ? uniqueReasons.join(' · ')
          : `Aporte especializado (${entry.agent.specialty})`,
    };
  });

  scored.sort((a, b) => b.score - a.score);

  let selectedScored: ScoredCandidate[] = [];

  const topScore = scored[0]?.score ?? 0;

  if (analysis.requestKind === 'simple_question') {
    // Simple question -> strictly 1 best optimal agent (no bloat)
    selectedScored = scored.slice(0, 1);
  } else if (analysis.requestKind === 'specific_technical') {
    // Specific technical question/fix -> 1 to 2 tightly focused specialists
    const strong = scored.filter((s) => s.score >= Math.max(28, topScore * 0.55));
    selectedScored = strong.length >= 2 ? strong.slice(0, 2) : scored.slice(0, Math.min(2, Math.max(1, strong.length)));
  } else if (analysis.requestKind === 'focused_analysis' || analysis.requestKind === 'research_docs') {
    const minRel = Math.max(32, Math.round(topScore * 0.55));
    const maxCap = Math.min(5, Math.max(3, analysis.detectedDomains.length + 1));
    const positive = scored.filter((s) => s.score >= minRel);
    selectedScored = (positive.length >= 2 ? positive : scored.slice(0, Math.min(3, scored.length))).slice(0, maxCap);
  } else if (analysis.requestKind === 'app_3d') {
    const minRel = Math.max(58, Math.round(topScore * 0.6));
    const maxCap = Math.min(10, Math.max(6, analysis.detectedDomains.length + 3));
    const matched = scored.filter((s) => s.score >= minRel);
    selectedScored = (matched.length >= 5 ? matched : scored.slice(0, Math.min(6, scored.length))).slice(0, maxCap);
  } else if (analysis.requestKind === 'web_page') {
    const minRel = Math.max(46, Math.round(topScore * 0.52));
    const maxCap = Math.min(9, Math.max(5, analysis.detectedDomains.length + 3));
    const matched = scored.filter((s) => s.score >= minRel);
    selectedScored = (matched.length >= 5 ? matched : scored.slice(0, Math.min(6, scored.length))).slice(0, maxCap);
  } else if (analysis.requestKind === 'software_tool') {
    const minRel = Math.max(42, Math.round(topScore * 0.5));
    const maxCap = Math.min(10, Math.max(5, analysis.detectedDomains.length + 3));
    const matched = scored.filter((s) => s.score >= minRel);
    selectedScored = (matched.length >= 5 ? matched : scored.slice(0, Math.min(6, scored.length))).slice(0, maxCap);
  } else if (analysis.requestKind === 'bugfix_build') {
    if (analysis.complexityLevel === 'simple') {
      // Strictly 1 specialized agent for simple single-file repairs (zero bloat)
      const writeFirst = options.allowWorkspaceWrite
        ? scored.filter((s) => s.entry.agent.canWriteFiles)
        : scored;
      selectedScored = (writeFirst.length > 0 ? writeFirst : scored).slice(0, 1);
    } else if (options.incrementalMode) {
      // Incremental multi-file or architectural repair: minimal necessary specialists only
      const writeEligible = options.allowWorkspaceWrite
        ? scored.filter((s) => s.entry.agent.canWriteFiles || (options.incrementalScope === 'architectural' && s.entry.specializedRole === 'software_architect'))
        : scored;
      const pool = writeEligible.length > 0 ? writeEligible : scored;
      const maxInc = options.incrementalScope === 'architectural' ? 4 : 3;
      const minRel = Math.max(30, Math.round((pool[0]?.score ?? topScore) * 0.48));
      const matched = pool.filter((s) => s.score >= minRel);
      selectedScored = (matched.length >= 2 ? matched : pool.slice(0, Math.min(2, pool.length))).slice(0, maxInc);
    } else {
      const minRel = Math.max(45, Math.round(topScore * 0.5));
      const matched = scored.filter((s) => s.score >= minRel);
      selectedScored = matched.length >= 3 ? matched.slice(0, Math.min(6, matched.length)) : scored.slice(0, Math.min(4, scored.length));
    }
  } else if (analysis.requestKind === 'security_audit') {
    const minRel = Math.max(48, Math.round(topScore * 0.55));
    const maxCap = Math.min(8, Math.max(5, analysis.detectedDomains.length + 2));
    const matched = scored.filter((s) => s.score >= minRel);
    selectedScored = (matched.length >= 4 ? matched : scored.slice(0, Math.min(6, scored.length))).slice(0, maxCap);
  } else if (analysis.requestKind === 'fullstack_app') {
    // Adaptive upper cap proportional to detected domains — prevents dumping all 36-40 agents on a normal full-stack app
    const maxFullstack = Math.min(14, Math.max(8, analysis.detectedDomains.length + 4));
    const matched = scored.filter((s) => s.score >= 30);
    selectedScored = (matched.length >= 8 ? matched : scored.slice(0, Math.min(maxFullstack, scored.length))).slice(0, maxFullstack);
  } else {
    // enterprise_platform -> recruit all 40 ONLY on affirmative explicit request; otherwise cap adaptively
    const cleanForAllCheck = stripCheckpointAndPastedNoise(options.instruction);
    const wantsAllExplicit = hasNonNegatedPattern(
      cleanForAllCheck,
      /(todos los agentes|(?:32|40) agentes|equipo completo|all agents|every agent)/i
    );
    if (wantsAllExplicit) {
      selectedScored = scored;
    } else {
      const maxEnterprise = Math.min(20, Math.max(12, analysis.detectedDomains.length + 6));
      const matched = scored.filter((s) => s.score >= 22);
      selectedScored = (matched.length >= 10 ? matched : scored.slice(0, Math.min(maxEnterprise, scored.length))).slice(0, maxEnterprise);
    }
  }

  // Ensure any truly custom user-created agent (#41+) with strong keyword match (>=2) is never dropped
  const selectedIdSet = new Set(selectedScored.map((s) => s.entry.agent.id));
  const skipBloatForSimpleOrIncremental =
    analysis.requestKind === 'simple_question' ||
    analysis.requestKind === 'specific_technical' ||
    (analysis.requestKind === 'bugfix_build' && (analysis.complexityLevel === 'simple' || Boolean(options.incrementalMode)));
  if (!skipBloatForSimpleOrIncremental) {
    // Guarantee core frontend/backend/fullstack/architect specialists are never bumped out by adaptive caps
    const mustHaveIds: string[] = [];
    if (analysis.requestKind === 'fullstack_app' || analysis.requestKind === 'enterprise_platform') {
      mustHaveIds.push('agent-architect', 'agent-backend-dev', 'agent-developer');
      if (domainSet.has('frontend')) mustHaveIds.push('agent-frontend-dev');
      if (domainSet.has('database')) mustHaveIds.push('agent-database-eng');
      if (domainSet.has('testing') || domainSet.has('qa')) mustHaveIds.push('agent-testing-specialist');
    }
    if (/\b(?:trunc\w*|incomplet[oa]s?|anti[\s-]?trunc)\b/i.test(options.instruction)) {
      mustHaveIds.push('agent-context-manager', 'agent-build-fixer');
    }
    if (/\b(?:memoria|memory|continuidad\s+de\s+contexto)\b/i.test(options.instruction)) {
      mustHaveIds.push('agent-researcher', 'agent-context-manager');
    }
    if (
      /\b(?:todas\s+las\s+skills|las\s+(?:14|25)\s+skills|(?:14|25)\s+skills|cat[aá]logo\s+de\s+skills|all\s+skills|every\s+skill)\b/i.test(
        options.instruction
      )
    ) {
      mustHaveIds.push('agent-context-manager', 'agent-researcher');
    }
    for (const id of mustHaveIds) {
      if (selectedIdSet.has(id)) continue;
      const found = scored.find((s) => s.entry.agent.id === id);
      if (found) {
        if (
          (analysis.requestKind === 'fullstack_app' || analysis.requestKind === 'enterprise_platform') &&
          selectedScored.length >= (analysis.requestKind === 'fullstack_app' ? 14 : 20)
        ) {
          // Swap out the lowest-scoring non-mandatory candidate so we stay strictly within the adaptive cap
          const swapIdx = [...selectedScored]
            .map((s, idx) => ({ id: s.entry.agent.id, idx }))
            .reverse()
            .find((x) => !mustHaveIds.includes(x.id))?.idx;
          if (swapIdx !== undefined) {
            selectedIdSet.delete(selectedScored[swapIdx].entry.agent.id);
            selectedScored[swapIdx] = found;
            selectedIdSet.add(id);
            continue;
          }
        }
        selectedScored.push(found);
        selectedIdSet.add(id);
      }
    }

    for (const cand of scored) {
      if (!cand.entry.isCatalogBuiltIn && cand.matchedKeywords.length >= 2 && !selectedIdSet.has(cand.entry.agent.id)) {
        selectedScored.push(cand);
        selectedIdSet.add(cand.entry.agent.id);
      }
    }
  }

  const selectedAgents = selectedScored.map((s) => s.entry.agent);
  const dag = buildMultiWaveExecutionDag(selectedAgents, {}, {
    parallelMode: false,
    allowWorkspaceWrite: options.allowWorkspaceWrite,
  });

  // Assign disjoint authorizedPaths in incremental mode AND centralized domain ownership in multi-writer greenfield runs
  const scoreById = new Map(selectedScored.map((s) => [s.entry.agent.id, s]));
  const rawMemberPlans: AutonomousTeamMemberPlan[] = selectedAgents.map((ag) => {
    const sc = scoreById.get(ag.id)!;
    const waveIndex = dag.waveByAgentId.get(ag.id) ?? 0;
    return {
      agentId: ag.id,
      agentName: ag.name,
      role: ag.role,
      specializedRole: sc.entry.specializedRole,
      domain: sc.entry.domain,
      specialty: ag.specialty,
      score: sc.score,
      matchedCapabilities: sc.matchedTags,
      reason: sc.reason,
      waveIndex,
      dependsOnAgentIds: dag.dependencies[ag.id] || [],
      criticalDependencies: dag.criticalDependencies[ag.id] || [],
      optionalDependencies: dag.optionalDependencies[ag.id] || [],
      deliverable: ag.deliverable,
      incrementalMode: Boolean(options.incrementalMode),
      responsibility: buildTailoredResponsibility(ag, sc.entry.specializedRole, analysis, options.instruction),
    };
  });

  const memberPlans = assignCentralizedFileOwnership(rawMemberPlans, selectedAgents, {
    allowWorkspaceWrite: options.allowWorkspaceWrite,
    incrementalMode: options.incrementalMode,
    affectedFiles: options.affectedFiles,
  });

  return {
    analysis,
    selectedAgents,
    memberPlans,
    dag,
    totalCatalogAgents: options.allAgents.length,
  };
}

export function matchesDomainPathPattern(relPath: string, pattern: string): boolean {
  const normPath = relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
  const normPat = pattern.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
  if (!normPath || !normPat) return false;
  if (normPat.endsWith('/**')) {
    const prefix = normPat.slice(0, -3);
    return normPath === prefix || normPath.startsWith(`${prefix}/`);
  }
  if (normPat.includes('*')) {
    const escaped = normPat
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '[^/]*');
    return new RegExp(`^${escaped}$`, 'i').test(normPath);
  }
  return normPath === normPat || normPath.startsWith(`${normPat}/`);
}

export function assignCentralizedFileOwnership(
  memberPlans: AutonomousTeamMemberPlan[],
  selectedAgents: AgentProfile[],
  options: {
    allowWorkspaceWrite?: boolean;
    incrementalMode?: boolean;
    affectedFiles?: string[];
  }
): AutonomousTeamMemberPlan[] {
  const agentById = new Map(selectedAgents.map((a) => [a.id, a]));
  const affectedList = (options.affectedFiles || []).filter(Boolean);

  if (options.incrementalMode && affectedList.length > 0) {
    const authorizedByAgentId = new Map<string, string[]>();
    const writers = memberPlans.filter((m) => agentById.get(m.agentId)?.canWriteFiles);
    if (writers.length <= 1) {
      const single = writers[0] || memberPlans[0];
      if (single) authorizedByAgentId.set(single.agentId, [...affectedList]);
    } else {
      for (const w of writers) authorizedByAgentId.set(w.agentId, []);
      for (const filePath of affectedList) {
        const lowerFile = filePath.toLowerCase();
        let owner = writers[0];
        if (/\.(tsx|jsx|css|scss|html)$/i.test(lowerFile) || /(components?|pages?|views?|styles?)\//.test(lowerFile)) {
          owner =
            writers.find((w) => ['frontend_developer', 'fullstack_developer'].includes(w.specializedRole || '')) ||
            owner;
        } else if (/(^|\/)(server|api|routes?|controllers?|middleware|services?)\//.test(lowerFile)) {
          owner =
            writers.find((w) => ['backend_developer', 'api_developer', 'fullstack_developer'].includes(w.specializedRole || '')) ||
            owner;
        } else if (/(schema|prisma|drizzle|migration|database|db\/|\.sql$)/.test(lowerFile)) {
          owner =
            writers.find((w) => ['database_engineer', 'backend_developer', 'fullstack_developer'].includes(w.specializedRole || '')) ||
            owner;
        }
        authorizedByAgentId.get(owner.agentId)!.push(filePath);
      }
    }
    return memberPlans.map((m) => {
      const auth = authorizedByAgentId.get(m.agentId);
      return auth ? { ...m, authorizedPaths: auth, ownedPathPatterns: [...auth] } : m;
    });
  }

  const writerPlans = memberPlans.filter((m) => {
    const ag = agentById.get(m.agentId);
    return Boolean(ag && (ag.canWriteFiles || ag.role === 'developer' || ag.role === 'designer'));
  });
  if (!options.allowWorkspaceWrite || writerPlans.length <= 1) {
    return memberPlans;
  }

  const hasToolingOwner = writerPlans.some((w) =>
    w.specializedRole === 'devops_engineer' || w.specializedRole === 'build_fixer'
  );
  const hasDesignerWriter = writerPlans.some((w) => w.role === 'designer' && agentById.get(w.agentId)?.canWriteFiles);
  const hasBackendWriter = writerPlans.some((w) =>
    ['backend_developer', 'api_developer', 'database_engineer'].includes(w.specializedRole || '')
  );
  const hasFrontendWriter = writerPlans.some((w) => w.specializedRole === 'frontend_developer');

  const SHARED_FILES = ['package.json', 'tsconfig.json', 'index.html', 'src/types/index.ts'];
  const TOOLING_PATTERNS = [
    'package.json',
    'tsconfig.json',
    'tsconfig.*.json',
    'vite.config.*',
    'tailwind.config.*',
    'postcss.config.*',
  ];

  return memberPlans.map((m) => {
    const ag = agentById.get(m.agentId);
    if (!ag || (!ag.canWriteFiles && ag.role !== 'developer' && ag.role !== 'designer')) {
      return m;
    }
    const spec = String(m.specializedRole || m.role || '').toLowerCase();
    let ownedPathPatterns: string[] = [];
    let proposalOnlyPaths: string[] = [];

    if (spec === 'devops_engineer' || spec === 'build_fixer') {
      ownedPathPatterns = [...TOOLING_PATTERNS];
      proposalOnlyPaths = ['index.html', 'src/**'];
    } else if (spec === 'database_engineer') {
      ownedPathPatterns = ['db/**', 'prisma/**', 'drizzle/**', 'migrations/**', '*.sql'];
      proposalOnlyPaths = ['package.json', 'server/**', 'src/types/index.ts'];
    } else if (spec === 'backend_developer' || spec === 'api_developer') {
      ownedPathPatterns = ['server/**', 'api/**', 'routes/**', 'controllers/**', 'middleware/**'];
      proposalOnlyPaths = ['package.json', 'tsconfig.json', 'src/types/index.ts'];
    } else if (ag.role === 'designer' && hasFrontendWriter) {
      ownedPathPatterns = ['src/styles/**', 'src/index.css', 'src/App.css', 'public/assets/**'];
      proposalOnlyPaths = ['index.html', 'src/components/**', 'tailwind.config.*'];
    } else if (spec === 'frontend_developer') {
      ownedPathPatterns = [
        'index.html',
        'src/main.*',
        'src/App.*',
        'src/types/**',
        'src/components/**',
        'src/pages/**',
        'src/hooks/**',
        'src/utils/**',
        'src/context/**',
        ...(hasDesignerWriter ? [] : ['src/styles/**', 'src/index.css', 'src/App.css']),
        ...(hasToolingOwner ? [] : TOOLING_PATTERNS),
      ];
      proposalOnlyPaths = hasToolingOwner ? ['package.json', 'tsconfig.json', 'vite.config.*', 'tailwind.config.*'] : ['package.json'];
    } else if (spec === 'fullstack_developer') {
      ownedPathPatterns = hasFrontendWriter && hasBackendWriter
        ? ['src/services/**', 'src/lib/**', 'shared/**']
        : hasFrontendWriter
          ? ['server/**', 'api/**', 'src/services/**']
          : ['src/**', 'index.html'];
      proposalOnlyPaths = SHARED_FILES;
    } else if (spec === 'testing_specialist' || spec === 'e2e_automation_engineer') {
      ownedPathPatterns = ['tests/**', 'test/**', '*.test.*', '*.spec.*'];
      proposalOnlyPaths = ['package.json', 'vite.config.*'];
    } else {
      ownedPathPatterns = ['src/modules/**'];
      proposalOnlyPaths = SHARED_FILES;
    }

    return {
      ...m,
      ownedPathPatterns: Array.from(new Set(ownedPathPatterns)),
      proposalOnlyPaths: Array.from(new Set(proposalOnlyPaths)),
    };
  });
}

function buildTailoredResponsibility(
  agent: AgentProfile,
  specializedRole: string,
  analysis: RequestDomainAnalysis,
  instruction: string
): string {
  const shortObj = instruction.trim().slice(0, 180);
  switch (specializedRole) {
    case 'principal_engineer':
      return `Definir decisiones técnicas transversales, tradeoffs y estándares de calidad para: ${shortObj}`;
    case 'software_architect':
      return `Diseñar la arquitectura modular, límites de módulos y contratos de datos para: ${shortObj}`;
    case 'system_architect':
      return `Diseñar persistencia, resiliencia, concurrencia y observabilidad del sistema para: ${shortObj}`;
    case 'technical_planner':
      return `Descomponer entregables, archivos objetivo, dependencias y criterios de aceptación para: ${shortObj}`;
    case 'requirements_analyst':
      return `Extraer requisitos funcionales/no funcionales, supuestos y casos límite de: ${shortObj}`;
    case 'research_agent':
      return `Contrastar fuentes, referencias técnicas y evidencia disponible sobre: ${shortObj}`;
    case 'backend_developer':
      return `Implementar servicios backend, lógica de negocio, validación y control de acceso para: ${shortObj}`;
    case 'frontend_developer':
      return `Construir interfaz React/HTML/TypeScript moderna, tipada y con estados completos para: ${shortObj}`;
    case 'api_developer':
      return `Definir e implementar contratos HTTP/REST/SSE, esquemas y códigos de error para: ${shortObj}`;
    case 'database_engineer':
      return `Modelar esquema de base de datos, relaciones, índices y migraciones seguras para: ${shortObj}`;
    case 'devops_engineer':
      return `Configurar build, scripts, variables de entorno y reproducibilidad de despliegue para: ${shortObj}`;
    case 'mobile_developer':
      return `Garantizar adaptabilidad móvil, viewport responsive y experiencia táctil para: ${shortObj}`;
    case 'fullstack_developer':
      return `Integrar código funcional de extremo a extremo respetando la arquitectura definida para: ${shortObj}`;
    case 'code_reviewer':
      return `Revisar diffs, contratos tipados, casos límite y regresiones sobre los artefactos generados.`;
    case 'qa_engineer':
      return `Validar criterios de aceptación, flujos negativos y escenarios end-to-end reales.`;
    case 'testing_specialist':
      return `Diseñar y verificar pruebas unitarias/integración reproducibles sin mocks frágiles.`;
    case 'build_fixer':
      return `Diagnosticar y corregir errores de compilación, sintaxis o bundling detectados en la ejecución.`;
    case 'refactoring_specialist':
      return `Reducir duplicación y mejorar cohesión estructural preservando contratos públicos.`;
    case 'performance_analyst':
      return `Detectar cuellos de botella de renderizado, latencia, memoria o I/O y proponer mejoras.`;
    case 'security_engineer':
    case 'appsec_auditor':
      return `Auditar seguridad OWASP, sanitización, traversal, autenticación y superficies de ataque.`;
    case 'dependency_auditor':
      return `Inspeccionar dependencias declaradas, versiones y riesgos de cadena de suministro.`;
    case 'secrets_auditor':
      return `Escanear credenciales hardcodeadas, tokens o fugas de secretos en código y configuración.`;
    case 'permission_auditor':
      return `Verificar privilegio mínimo, RBAC, tokens de aprobación y separación de roles.`;
    case 'documentation_agent':
      return `Redactar documentación técnica, arquitectura, guías de uso e informe consolidado verificable.`;
    case 'learning_agent':
      return `Extraer patrones reutilizables y aprendizajes verificados de la ejecución.`;
    case 'evaluation_agent':
      return `Evaluar coherencia técnica, cobertura de requisitos y calidad de las salidas del equipo.`;
    case 'context_manager':
      return `Mapear el grafo de archivos y contratos críticos del proyecto para el equipo.`;
    case 'model_routing_specialist':
      return `Optimizar asignación de proveedores/modelos según capacidad, latencia y disponibilidad.`;
    case 'agent_supervisor':
      return `Supervisar avances inter-ola, arbitrar contradicciones y verificar evidencias antes del cierre.`;
    case 'creative':
      return `Aportar dirección artística, narrativa visual y experiencia conceptual diferenciadora para: ${shortObj}`;
    default:
      return analysis.requestKind === 'simple_question'
        ? `Responder de forma clara, precisa y directa desde tu especialidad (${agent.specialty}): ${shortObj}`
        : `Aplicar tu especialidad (${agent.specialty}) para resolver e integrar: ${shortObj}`;
  }
}

export function buildStructuredExecutionPlan(options: {
  instruction: string;
  selection: AutonomousSelectionResult;
  planSummary?: string;
  taskOverrides?: Record<string, string>;
  dependencyOverrides?: Record<string, string[]>;
}): StructuredExecutionPlan {
  const { analysis, memberPlans, dag, totalCatalogAgents } = options.selection;
  const responsibilities: Record<string, string> = {};
  const updatedMembers = memberPlans.map((m) => {
    const task = options.taskOverrides?.[m.agentId] || m.responsibility;
    const deps = options.dependencyOverrides?.[m.agentId] || m.dependsOnAgentIds;
    responsibilities[m.agentId] = task;
    return {
      ...m,
      responsibility: task,
      dependsOnAgentIds: deps,
    };
  });

  const functionalRequirements: string[] = [
    `Resolver el objetivo solicitado: ${options.instruction.trim().slice(0, 220)}`,
  ];
  if (analysis.detectedDomains.includes('frontend') || analysis.detectedDomains.includes('ui_ux')) {
    functionalRequirements.push('Entregar interfaz interactiva, estados claros y diseño responsive.');
  }
  if (analysis.detectedDomains.includes('backend') || analysis.detectedDomains.includes('api')) {
    functionalRequirements.push('Exponer endpoints/servicios validados con manejo estructurado de errores.');
  }
  if (analysis.detectedDomains.includes('database')) {
    functionalRequirements.push('Modelar persistencia consistente, índices y esquema migrable.');
  }

  const technicalRequirements: string[] = [
    'Tipado estricto y contratos consistentes entre módulos.',
    'Uso de herramientas reales sobre workspace, documentos o diagnósticos cuando existan.',
  ];
  if (analysis.detectedDomains.includes('security') || analysis.detectedDomains.includes('appsec')) {
    technicalRequirements.push('Validación de entradas, cero secretos expuestos y control de permisos.');
  }
  if (analysis.detectedDomains.includes('testing') || analysis.detectedDomains.includes('qa')) {
    technicalRequirements.push('Verificación mediante diagnósticos estáticos, pruebas y build checks.');
  }

  const validations = [
    'Comprobación de coherencia entre olas y detección automática de contradicciones.',
    'Diagnóstico estático de código y auditoría de seguridad cuando hay artefactos de código.',
    'Síntesis central unificada verificando qué agentes completaron y qué archivos se tocaron.',
  ];

  const architecture =
    options.planSummary?.trim() ||
    `${analysis.rationale} Ejecución organizada en ${dag.waves.length} ola(s) topológica(s) con bus inter-agente y consenso.`;

  const coordinator =
    updatedMembers.find((m) => m.specializedRole === 'agent_supervisor') ||
    updatedMembers.find((m) =>
      ['principal_engineer', 'software_architect', 'system_architect', 'technical_planner'].includes(
        m.specializedRole || ''
      )
    ) ||
    updatedMembers[0];

  const scopeBoundaries = [
    'Cada agente ejecuta exclusivamente su responsabilidad asignada y no modifica áreas ajenas sin autorización del coordinador.',
    'Las dependencias entre olas respetan el orden topológico semántico (DAG acíclico).',
    'No se permiten operaciones destructivas ni cambios en archivos protegidos (.env, reglas de seguridad, credenciales).',
  ];

  const conflictZoneSet = new Set<string>();
  const writerMembers = updatedMembers.filter((m) => (m.ownedPathPatterns && m.ownedPathPatterns.length > 0) || (m.proposalOnlyPaths && m.proposalOnlyPaths.length > 0));
  if (writerMembers.length > 1) {
    for (const shared of ['package.json', 'tsconfig.json', 'vite.config.ts', 'tailwind.config.cjs', 'index.html', 'src/types/index.ts']) {
      conflictZoneSet.add(shared);
    }
  }

  return {
    objective: options.instruction.trim(),
    functionalRequirements,
    technicalRequirements,
    architecture,
    participatingAgents: updatedMembers,
    responsibilities,
    dependencies: dag.dependencies,
    criticalDependencies: dag.criticalDependencies,
    optionalDependencies: dag.optionalDependencies,
    dagValidated: dag.dagValidated,
    dagCycleWarnings: dag.dagCycleWarnings,
    fileConflictZones: Array.from(conflictZoneSet),
    waves: dag.waves,
    validations,
    expectedOutcome:
      analysis.requestKind === 'simple_question'
        ? 'Respuesta directa, precisa y sin sobrecarga innecesaria de agentes.'
        : 'Entregable técnico unificado, verificado por herramientas reales y libre de contradicciones críticas.',
    requestKind: analysis.requestKind,
    complexityLevel: analysis.complexityLevel,
    detectedDomains: analysis.detectedDomains,
    totalCatalogAgents,
    selectionRationale: analysis.rationale,
    coordinatorAgentId: coordinator?.agentId,
    coordinatorAgentName: coordinator?.agentName,
    scopeBoundaries,
  };
}

export function formatStructuredPlanSummary(plan: StructuredExecutionPlan): string {
  const wavesDesc = plan.waves
    .map((w) => `Ola ${w.waveIndex + 1} (${w.focus}): ${w.agentIds.length} agente(s)`)
    .join(' → ');
  return [
    `1. Objetivo: ${plan.objective.slice(0, 260)}`,
    `2. Selección autónoma: ${plan.participatingAgents.length}/${plan.totalCatalogAgents} agentes (${plan.complexityLevel}) — ${plan.selectionRationale}`,
    `3. Dominios detectados: ${plan.detectedDomains.length > 0 ? plan.detectedDomains.join(', ') : 'consulta general'}`,
    `4. Orden de ejecución por olas: ${wavesDesc}`,
    `5. Arquitectura y validación: ${plan.architecture}`,
  ].join('\n');
}

export function evaluateMidRunAdaptation(options: {
  allAgents: AgentProfile[];
  activeAgentIds: Set<string>;
  completedExecutions: GlobalAgentExecution[];
  pendingAgents: AgentProfile[];
  liveNotes: GlobalLiveNote[];
  roundNumber: number;
  currentWaveIndex: number;
  hadAuditorErrors: boolean;
  contradictions: string[];
  allowWorkspaceWrite: boolean;
  incrementalMode?: boolean;
}): {
  recruit: Array<{ agent: AgentProfile; reason: string }>;
  retireAgentIds: Array<{ agentId: string; reason: string }>;
  events: TeamAdaptationEvent[];
} {
  const recruit: Array<{ agent: AgentProfile; reason: string }> = [];
  const retireAgentIds: Array<{ agentId: string; reason: string }> = [];
  const events: TeamAdaptationEvent[] = [];

  if (
    options.incrementalMode &&
    !options.hadAuditorErrors &&
    options.contradictions.length === 0 &&
    options.liveNotes.length === 0 &&
    options.completedExecutions.every(
      (e) => e.status === 'completed' && !(e.toolLogs || []).some((tl) => tl.status === 'error')
    )
  ) {
    return { recruit, retireAgentIds, events };
  }

  const canRecruit = (id: string): AgentProfile | undefined => {
    if (options.activeAgentIds.has(id)) return undefined;
    return options.allAgents.find((a) => a.id === id && a.enabled);
  };

  const combinedOutputs = options.completedExecutions.map((e) => e.output).join('\n');
  const hasToolErrors =
    options.hadAuditorErrors ||
    options.completedExecutions.some(
      (e) =>
        e.status === 'error' ||
        (e.toolLogs || []).some((tl) => tl.status === 'error')
    );
  const hasBuildOrSyntaxSignal =
    hasToolErrors ||
    hasRealErrorEvidence(
      combinedOutputs,
      /(syntax error|typescript error|no compila|fall[oó]\s+(?:el\s+)?build|error de sintaxis|referencia rota|tsc\s+error|error\s+ts\d{4})/i
    );
  const hasSecuritySignal =
    hasRealErrorEvidence(
      combinedOutputs,
      /(vulnerabilidad|xss|ssrf|sql injection|secret[oa]?|api key|credencial|hardcode|traversal|riesgo cr[ií]tico)/i
    ) || options.contradictions.some((c) => /auditor|riesgo|seguridad/i.test(c));
  const hasTestFailureSignal =
    options.completedExecutions.some((e) =>
      (e.toolLogs || []).some((tl) => tl.tool === 'run_tests' && tl.status === 'error')
    ) ||
    hasRealErrorEvidence(
      combinedOutputs,
      /(pruebas?\s+fall(?:aron|an|o)|test(?:s)?\s+failed|regresi[oó]n detectada)/i
    );

  if (hasBuildOrSyntaxSignal) {
    const fixer = canRecruit('agent-build-fixer');
    if (fixer) {
      const reason = 'Se detectaron errores técnicos/build/sintaxis durante la ejecución; reclutado para reparación quirúrgica.';
      recruit.push({ agent: fixer, reason });
      events.push({
        id: `adapt-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        action: 'recruited',
        agentId: fixer.id,
        agentName: fixer.name,
        role: fixer.role,
        specializedRole: fixer.specializedRole,
        reason,
        waveIndex: options.currentWaveIndex + 1,
        roundNumber: options.roundNumber,
      });
    }
  }

  if (hasSecuritySignal) {
    const appsec = canRecruit('agent-appsec-auditor');
    if (appsec) {
      const reason = 'Hallazgos o señales de riesgo de seguridad detectados; reclutado para auditoría OWASP focalizada.';
      recruit.push({ agent: appsec, reason });
      events.push({
        id: `adapt-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        action: 'recruited',
        agentId: appsec.id,
        agentName: appsec.name,
        role: appsec.role,
        specializedRole: appsec.specializedRole,
        reason,
        waveIndex: options.currentWaveIndex + 1,
        roundNumber: options.roundNumber,
      });
    }
    if (/(secret|api key|token|credencial|\.env)/i.test(combinedOutputs)) {
      const secretsAud = canRecruit('agent-secrets-auditor');
      if (secretsAud) {
        const reason = 'Posible exposición de credenciales/claves detectada; reclutado Secrets Auditor.';
        recruit.push({ agent: secretsAud, reason });
        events.push({
          id: `adapt-${crypto.randomUUID().slice(0, 8)}`,
          timestamp: new Date().toISOString(),
          action: 'recruited',
          agentId: secretsAud.id,
          agentName: secretsAud.name,
          role: secretsAud.role,
          specializedRole: secretsAud.specializedRole,
          reason,
          waveIndex: options.currentWaveIndex + 1,
          roundNumber: options.roundNumber,
        });
      }
    }
  }

  if (hasTestFailureSignal) {
    const tester = canRecruit('agent-testing-specialist');
    if (tester) {
      const reason = 'Fallos o huecos en pruebas detectados; reclutado Testing Specialist para validación de regresión.';
      recruit.push({ agent: tester, reason });
      events.push({
        id: `adapt-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        action: 'recruited',
        agentId: tester.id,
        agentName: tester.name,
        role: tester.role,
        specializedRole: tester.specializedRole,
        reason,
        waveIndex: options.currentWaveIndex + 1,
        roundNumber: options.roundNumber,
      });
    }
  }

  // Emergent keyword matching from user live notes against any unrecruited agent (including custom #33+)
  if (options.liveNotes.length > 0) {
    const noteText = options.liveNotes.map((n) => n.content).join(' ');
    const noteTokens = new Set(tokenizeKeywords(noteText));
    const unrecruited = options.allAgents.filter(
      (a) => a.enabled && !options.activeAgentIds.has(a.id) && !recruit.some((r) => r.agent.id === a.id)
    );
    const indexed = buildAgentCapabilityIndex(unrecruited);
    const rankedMatches: Array<{ cand: (typeof indexed)[number]; hits: number; matched: string[] }> = [];
    for (const cand of indexed) {
      let hits = 0;
      const matched: string[] = [];
      for (const tok of noteTokens) {
        if (cand.tokens.has(tok)) {
          hits += 1;
          matched.push(tok);
        }
      }
      if (hits >= 2) {
        rankedMatches.push({ cand, hits, matched });
      }
    }
    rankedMatches.sort((a, b) => b.hits - a.hits);
    for (const { cand, matched } of rankedMatches.slice(0, 3)) {
      const reason = `Nota en vivo del usuario introdujo nuevos requisitos (${matched.slice(0, 3).join(', ')}); especialista añadido dinámicamente.`;
      recruit.push({ agent: cand.agent, reason });
      events.push({
        id: `adapt-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        action: 'recruited',
        agentId: cand.agent.id,
        agentName: cand.agent.name,
        role: cand.agent.role,
        specializedRole: cand.specializedRole,
        reason,
        waveIndex: options.currentWaveIndex + 1,
        roundNumber: options.roundNumber,
      });
    }
  }

  // Retire redundant pending agents ONLY if code was NOT touched and no issues exist and an earlier specialist already provided a complete direct answer
  const anyTouched = options.completedExecutions.some((e) => (e.touchedFiles || []).length > 0);
  if (
    !options.allowWorkspaceWrite &&
    !anyTouched &&
    !hasToolErrors &&
    !hasSecuritySignal &&
    options.contradictions.length === 0 &&
    options.completedExecutions.length > 0 &&
    options.pendingAgents.length > 0 &&
    options.completedExecutions.every((e) => e.output.length > 250 && e.output.length < 1800) &&
    options.liveNotes.length === 0
  ) {
    for (const pending of options.pendingAgents) {
      if (pending.specializedRole === 'build_fixer' || pending.specializedRole === 'agent_supervisor') {
        const reason = 'Sin errores ni bloqueos detectados en olas previas; retirado para optimizar latencia y tokens.';
        retireAgentIds.push({ agentId: pending.id, reason });
        events.push({
          id: `adapt-${crypto.randomUUID().slice(0, 8)}`,
          timestamp: new Date().toISOString(),
          action: 'retired',
          agentId: pending.id,
          agentName: pending.name,
          role: pending.role,
          specializedRole: pending.specializedRole,
          reason,
          waveIndex: options.currentWaveIndex + 1,
          roundNumber: options.roundNumber,
        });
      }
    }
  }

  return { recruit, retireAgentIds, events };
}
