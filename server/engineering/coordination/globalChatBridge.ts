import fs from 'node:fs';
import path from 'node:path';
import {
  TechnicalAuthority,
  type ApprovedArchitecturalDecision,
} from './authority.ts';
import type {
  EngineeringExecutionTrace,
  EngineeringLifecycleFlag,
  MandatoryPipelineStage,
  StageOutcomeStatus,
} from './pipeline.ts';

export type GlobalChatIntentKind =
  | 'conversation'
  | 'research'
  | 'programming'
  | 'app_creation'
  | 'project_modification'
  | 'file_analysis'
  | 'ui_design'
  | 'document_creation'
  | 'automation'
  | 'debugging'
  | 'multidisciplinary';

export interface GlobalChatIntentClassification {
  kind: GlobalChatIntentKind;
  uiLabel: string;
  activatesEngineeringPipeline: boolean;
  allowsWorkspaceWriteByDefault: boolean;
  requiresApproval: boolean;
  approvalReason?: string;
  recommendedMode: 'parallel' | 'rounds' | 'review';
  confidence: number;
  rationale: string;
}

export interface CoordinatedTraceSummary {
  runId: string;
  blueprintVersion: number | null;
  finalStatus: 'DELIVERY_APPROVED' | 'BLOCKED' | 'FAILED';
  finalReason: string;
  participatingAgents: string[];
  modifiedFiles: string[];
  conflicts: string[];
  errors: string[];
  decisionStatus: string | null;
  decisionWinnerAgentId: string | null;
  decisionRationale: string | null;
  integrationStatus: string | null;
  lifecycleStates: Record<EngineeringLifecycleFlag, boolean>;
  stages: Array<{
    stage: MandatoryPipelineStage;
    status: StageOutcomeStatus;
    summary: string;
    durationMs: number;
  }>;
}

const PROTECTED_OR_EXTERNAL_ACTION_RX =
  /(?:\b(?:modifica|edita|borra|elimina|sobrescribe|cambia|actualiza|reemplaza|delete|drop|overwrite|modify|update)\b[\s\S]{0,40}(?:\.env\b|firestore\.rules|storage\.rules|credenciales|credentials|api\s*key|secretos|secrets|vault|b[oó]veda|firebase\s+remoto|producci[oó]n\s+remota)|\b(?:deploy|despliega|desplegar|publica(?:r)?\s+en\s+producci[oó]n|rm\s+-rf|drop\s+database|drop\s+table)\b)/i;

export function classifyGlobalChatIntent(
  instruction: string,
  options?: {
    hasAttachments?: boolean;
    hasDocuments?: boolean;
    hasActiveProject?: boolean;
    explicitAllowWrite?: boolean;
  }
): GlobalChatIntentClassification {
  const clean = String(instruction || '').trim();
  const lower = clean.toLowerCase();
  const wordCount = clean.split(/\s+/).filter(Boolean).length;

  // High-risk / protected / external action check (always requires explicit authorization)
  const requiresApproval = PROTECTED_OR_EXTERNAL_ACTION_RX.test(clean);
  const approvalReason = requiresApproval
    ? 'La solicitud involucra archivos protegidos (.env, firestore.rules, credenciales), acciones destructivas o despliegue externo. Requiere autorización explícita antes de ejecutarse.'
    : undefined;

  const isGreetingOrSimple =
    wordCount <= 18 &&
    !options?.hasAttachments &&
    !options?.hasDocuments &&
    /^(?:hola|buenos?\s+d[ií]as|buenas?\s+tardes|buenas?\s+noches|hey|hi|hello|gracias|ok|vale|qu[eé]\s+tal|c[oó]mo\s+est[aá]s)\b|^(?:qu[eé]\s+es|cu[aá]l\s+es|define|traduce|resume\s+en|explica\s+brevemente|cu[aá]nto\s+es)\b/i.test(
      lower
    );

  const isAppCreation =
    /\b(?:crea|construye|desarrolla|genera|build|create|develop)\b[\s\S]{0,60}\b(?:aplicaci[oó]n|app|plataforma|sistema\s+de|panel\s+administrativo|dashboard|portal|web\s*app|sitio\s+web|landing|juego|videojuego|simulador|crm|erp|ecommerce|tienda)\b/i.test(
      lower
    );

  const isDebugging =
    /\b(?:error|falla|fallo|no\s+compila|no\s+funciona|no\s+responde|no\s+guarda|no\s+elimina|no\s+borra|no\s+carga|no\s+renderiza|no\s+abre|no\s+cierra|se\s+rompe|rot[oa]|bug|crash|excepci[oó]n|stack\s*trace|tsc|typeerror|syntaxerror|arregla|corrige|repara|fix|debug|depura)\b/i.test(
      lower
    );

  const isProjectModification =
    /\b(?:modifica|agrega|a[nñ]ade|actualiza|refactoriza|migra|integra|extiende|mejora|cambia|ajusta|quita|elimina)\b[\s\S]{0,50}\b(?:proyecto|c[oó]digo|m[oó]dulo|archivo|componente|ruta|endpoint|api|base\s+de\s+datos|repo|repositorio|workspace|este\s+proyecto)\b/i.test(
      lower
    ) ||
    (Boolean(options?.hasActiveProject) &&
      !isAppCreation &&
      /\b(?:modifica|agrega|a[nñ]ade|actualiza|refactoriza|integra|extiende|mejora|cambia|ajusta|corrige|arregla|repara)\b[\s\S]{0,50}\b(?:bot[oó]n|sidebar|barra\s+lateral|navbar|header|footer|modal|tabla|lista|formulario|input|filtro|dise[nñ]o|estilo|css|tailwind|layout|handler|evento|funci[oó]n|servicio|hook|tarea|tareas)\b/i.test(
        lower
      ));

  const isResearch =
    /\b(?:investiga|research|compara|comparativa|fuentes|estado\s+del\s+arte|estudia|averigua|benchmark|alternativas\s+a)\b/i.test(
      lower
    );

  const isFileAnalysis =
    Boolean(options?.hasAttachments) ||
    /\b(?:analiza|revisa|inspecciona|lee|audita)\b[\s\S]{0,40}\b(?:archivo|archivos|repositorio|c[oó]digo|log|logs|imagen|captura|pdf|csv|json|carpeta)\b/i.test(
      lower
    );

  const isUiDesign =
    /\b(?:dise[nñ]a|prototipa|maqueta|mockup|ui|ux|interfaz|paleta|tipograf[ií]a|wireframe|layout|pantalla|est[eé]tica|responsive)\b/i.test(
      lower
    ) &&
    !isAppCreation &&
    !isDebugging &&
    !isProjectModification;

  const isDocumentCreation =
    Boolean(options?.hasDocuments && !isAppCreation && !isProjectModification && !isDebugging) ||
    /\b(?:redacta|escribe|genera|crea)\b[\s\S]{0,40}\b(?:documento|informe|reporte|readme|manual|gu[ií]a|especificaci[oó]n|propuesta|plan\s+t[eé]cnico|documentaci[oó]n|contrato|acta)\b/i.test(
      lower
    );

  const isAutomation =
    /\b(?:automatiza|script|cron|workflow|pipeline\s+ci|ci\/cd|bot|etl|worker|tarea\s+programada|batch)\b/i.test(
      lower
    );

  const isProgramming =
    /\b(?:programa|codifica|implementa|escribe\s+(?:un|una|el|la|c[oó]digo)|funci[oó]n|clase|hook|componente|endpoint|api|consulta\s+sql|regex|algoritmo|script|test|prueba\s+unitaria)\b/i.test(
      lower
    );

  // Multidisciplinary detection: 3+ major domains or explicit end-to-end scope
  let domainSignals = 0;
  if (/(autenticaci|auth|roles|rbac|permisos|seguridad)/i.test(lower)) domainSignals += 1;
  if (/(estudiante|profesor|curso|matr[ií]cula|calificaci|usuario|cliente|inventario|factura|pedido|base\s+de\s+datos|sql|postgres|firestore|mongo)/i.test(lower)) domainSignals += 1;
  if (/(reporte|panel|dashboard|ui|ux|interfaz|frontend|react|web)/i.test(lower)) domainSignals += 1;
  if (/(api|backend|servidor|express|node|integraci)/i.test(lower)) domainSignals += 1;
  if (/(prueba|test|qa|validaci|documentaci|deploy|devops)/i.test(lower)) domainSignals += 1;

  const isMultidisciplinary =
    (isAppCreation && domainSignals >= 3) ||
    (domainSignals >= 4 && wordCount >= 18) ||
    /\b(?:ecosistema|plataforma\s+completa|end-to-end|multidisciplinari|enterprise|empresarial|todos\s+los\s+m[oó]dulos)\b/i.test(
      lower
    );

  if (isGreetingOrSimple && !options?.explicitAllowWrite && !requiresApproval) {
    return {
      kind: 'conversation',
      uiLabel: 'Conversación',
      activatesEngineeringPipeline: false,
      allowsWorkspaceWriteByDefault: false,
      requiresApproval: false,
      recommendedMode: 'parallel',
      confidence: 0.94,
      rationale: 'Pregunta o saludo directo: respuesta rápida con 1 especialista sin activar pipeline de ingeniería.',
    };
  }

  if (isMultidisciplinary) {
    return {
      kind: 'multidisciplinary',
      uiLabel: 'Proyecto Multidisciplinario',
      activatesEngineeringPipeline: true,
      allowsWorkspaceWriteByDefault: !requiresApproval,
      requiresApproval,
      approvalReason,
      recommendedMode: 'rounds',
      confidence: 0.92,
      rationale: 'Solicitud compleja multi-dominio: activa selección dinámica de especialistas, Autoridad Técnica Central y pipeline de 14 etapas.',
    };
  }

  if (isAppCreation) {
    return {
      kind: 'app_creation',
      uiLabel: 'Creación de Aplicación',
      activatesEngineeringPipeline: true,
      allowsWorkspaceWriteByDefault: !requiresApproval,
      requiresApproval,
      approvalReason,
      recommendedMode: 'rounds',
      confidence: 0.91,
      rationale: 'Creación de aplicación completa: activa arquitectura, desarrollo, integración, build, pruebas y validación.',
    };
  }

  if (isDebugging) {
    return {
      kind: 'debugging',
      uiLabel: 'Depuración y Reparación',
      activatesEngineeringPipeline: true,
      allowsWorkspaceWriteByDefault: !requiresApproval,
      requiresApproval,
      approvalReason,
      recommendedMode: 'review',
      confidence: 0.89,
      rationale: 'Diagnóstico y reparación técnica: activa pipeline de validación, pruebas y reparación acotada con rollback SHA-256.',
    };
  }

  if (isProjectModification) {
    return {
      kind: 'project_modification',
      uiLabel: 'Modificación de Proyecto',
      activatesEngineeringPipeline: true,
      allowsWorkspaceWriteByDefault: !requiresApproval,
      requiresApproval,
      approvalReason,
      recommendedMode: 'rounds',
      confidence: 0.88,
      rationale: 'Modificación sobre proyecto existente: activa aislamiento de parches, integración obligatoria y pruebas.',
    };
  }

  if (isResearch) {
    return {
      kind: 'research',
      uiLabel: 'Investigación',
      activatesEngineeringPipeline: false,
      allowsWorkspaceWriteByDefault: false,
      requiresApproval,
      approvalReason,
      recommendedMode: 'parallel',
      confidence: 0.87,
      rationale: 'Solicitud de investigación/comparativa: prioriza análisis basado en fuentes sin modificar archivos del proyecto.',
    };
  }

  if (isAutomation) {
    return {
      kind: 'automation',
      uiLabel: 'Automatización',
      activatesEngineeringPipeline: true,
      allowsWorkspaceWriteByDefault: !requiresApproval,
      requiresApproval,
      approvalReason,
      recommendedMode: 'rounds',
      confidence: 0.84,
      rationale: 'Flujo o script de automatización: activa diseño, implementación y verificación.',
    };
  }

  if (isProgramming) {
    return {
      kind: 'programming',
      uiLabel: 'Programación',
      activatesEngineeringPipeline: true,
      allowsWorkspaceWriteByDefault: !requiresApproval,
      requiresApproval,
      approvalReason,
      recommendedMode: 'review',
      confidence: 0.85,
      rationale: 'Tarea de programación focalizada: activa especialistas relevantes y controles de calidad.',
    };
  }

  if (isUiDesign) {
    return {
      kind: 'ui_design',
      uiLabel: 'Diseño de Interfaz',
      activatesEngineeringPipeline: Boolean(options?.explicitAllowWrite),
      allowsWorkspaceWriteByDefault: false,
      requiresApproval,
      approvalReason,
      recommendedMode: 'rounds',
      confidence: 0.82,
      rationale: 'Diseño visual/UX: coordina especialistas de interfaz y accesibilidad.',
    };
  }

  if (isDocumentCreation) {
    return {
      kind: 'document_creation',
      uiLabel: 'Creación de Documentos',
      activatesEngineeringPipeline: false,
      allowsWorkspaceWriteByDefault: false,
      requiresApproval,
      approvalReason,
      recommendedMode: 'parallel',
      confidence: 0.83,
      rationale: 'Redacción técnica o documental: genera contenido estructurado sin forzar build de software.',
    };
  }

  if (isFileAnalysis) {
    return {
      kind: 'file_analysis',
      uiLabel: 'Análisis de Archivos',
      activatesEngineeringPipeline: false,
      allowsWorkspaceWriteByDefault: false,
      requiresApproval,
      approvalReason,
      recommendedMode: 'parallel',
      confidence: 0.84,
      rationale: 'Inspección de archivos o código en modo seguro de lectura.',
    };
  }

  // Fallback: short general prompts stay lightweight conversation; long write-enabled prompts activate engineering
  const fallbackEngineering = Boolean(options?.explicitAllowWrite) || (wordCount >= 35 && domainSignals >= 2);
  return {
    kind: fallbackEngineering ? 'multidisciplinary' : 'conversation',
    uiLabel: fallbackEngineering ? 'Proyecto Multidisciplinario' : 'Conversación',
    activatesEngineeringPipeline: fallbackEngineering,
    allowsWorkspaceWriteByDefault: Boolean(options?.explicitAllowWrite) && !requiresApproval,
    requiresApproval,
    approvalReason,
    recommendedMode: fallbackEngineering ? 'rounds' : 'parallel',
    confidence: 0.68,
    rationale: fallbackEngineering
      ? 'Solicitud extensa con múltiples dominios técnicos: activa coordinación de ingeniería.'
      : 'Consulta general sin intención explícita de escritura: respuesta directa y ligera.',
  };
}

export function buildBlueprintFromWorkspace(params: {
  projectPath: string;
  instruction: string;
  workspaceFiles?: string[];
}): TechnicalAuthority {
  const rootPath = params.projectPath ? path.resolve(params.projectPath) : process.cwd();
  let authorizedDependencies: Record<string, string> = {};
  let authorizedDevDependencies: Record<string, string> = {};
  const frameworks: Array<{ name: string; version?: string }> = [];
  const technologies: string[] = [];
  let language = 'TypeScript';
  let packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun' = 'npm';
  let lockfile = 'package-lock.json';

  if (fs.existsSync(path.join(rootPath, 'pnpm-lock.yaml'))) {
    packageManager = 'pnpm';
    lockfile = 'pnpm-lock.yaml';
  } else if (fs.existsSync(path.join(rootPath, 'yarn.lock'))) {
    packageManager = 'yarn';
    lockfile = 'yarn.lock';
  } else if (fs.existsSync(path.join(rootPath, 'bun.lock')) || fs.existsSync(path.join(rootPath, 'bun.lockb'))) {
    packageManager = 'bun';
    lockfile = fs.existsSync(path.join(rootPath, 'bun.lock')) ? 'bun.lock' : 'bun.lockb';
  }

  const pkgPath = path.join(rootPath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      authorizedDependencies = { ...(pkg.dependencies || {}) };
      authorizedDevDependencies = { ...(pkg.devDependencies || {}) };
      const allDeps = { ...authorizedDependencies, ...authorizedDevDependencies };
      if (allDeps.react) {
        frameworks.push({ name: 'React', version: allDeps.react });
        technologies.push('React');
      }
      if (allDeps.vite) {
        frameworks.push({ name: 'Vite', version: allDeps.vite });
        technologies.push('Vite');
      }
      if (allDeps.express) {
        frameworks.push({ name: 'Express', version: allDeps.express });
        technologies.push('Express');
      }
      if (allDeps.typescript) {
        language = 'TypeScript';
        technologies.push('TypeScript');
      } else {
        language = 'JavaScript';
        technologies.push('JavaScript');
      }
      if (allDeps.tailwindcss) technologies.push('Tailwind CSS');
      if (allDeps.vitest) technologies.push('Vitest');
      if (allDeps.firebase) technologies.push('Firebase');
      if (allDeps.pg || allDeps['postgres']) technologies.push('PostgreSQL');
      if (allDeps['better-sqlite3'] || allDeps.sqlite3) technologies.push('SQLite');
    } catch {
      // keep defaults on malformed package.json
    }
  } else {
    const files = params.workspaceFiles || [];
    if (files.some((f) => /\.tsx?$/.test(f))) {
      language = 'TypeScript';
      technologies.push('TypeScript');
    } else if (files.some((f) => /\.html?$/.test(f))) {
      language = 'HTML/CSS/JS';
      technologies.push('HTML', 'CSS', 'JavaScript');
    } else {
      language = 'JavaScript';
      technologies.push('JavaScript');
    }
  }

  const dirs = Array.from(
    new Set(
      (params.workspaceFiles || [])
        .map((f) => f.split('/')[0])
        .filter((seg) => seg && !seg.includes('.'))
    )
  ).slice(0, 12);

  const approvedDecisions: ApprovedArchitecturalDecision[] = [];
  if (technologies.includes('PostgreSQL') && !technologies.includes('SQLite')) {
    approvedDecisions.push({
      id: 'ws-db-pg',
      topic: 'database',
      chosenTechnology: 'PostgreSQL',
      forbiddenAlternatives: ['SQLite', 'MongoDB'],
      rationale: 'Detectado en el package.json activo del workspace.',
      approvedBy: 'principal_architect',
      approvedAt: new Date().toISOString(),
      version: 1,
    });
  } else if (technologies.includes('SQLite') && !technologies.includes('PostgreSQL')) {
    approvedDecisions.push({
      id: 'ws-db-sqlite',
      topic: 'database',
      chosenTechnology: 'SQLite',
      forbiddenAlternatives: ['PostgreSQL', 'MongoDB'],
      rationale: 'Detectado en el package.json activo del workspace.',
      approvedBy: 'principal_architect',
      approvedAt: new Date().toISOString(),
      version: 1,
    });
  }
  approvedDecisions.push({
    id: 'ws-pkg-mgr',
    topic: 'package_manager',
    chosenTechnology: packageManager,
    forbiddenAlternatives: ['npm', 'pnpm', 'yarn', 'bun'].filter((m) => m !== packageManager),
    rationale: `Lockfile oficial del proyecto: ${lockfile}.`,
    approvedBy: 'principal_architect',
    approvedAt: new Date().toISOString(),
    version: 1,
  });

  return new TechnicalAuthority({
    rootPath,
    language,
    technologies: Array.from(new Set(technologies)),
    frameworks,
    directoryStructure: dirs.length > 0 ? dirs : ['src/', 'server/', 'tests/'],
    packageManager,
    lockfile,
    authorizedDependencies,
    authorizedDevDependencies,
    moduleContracts: [],
    conventions: ['Mantener arquitectura única y coherente con el proyecto activo', 'Sin stubs ni TODOs'],
    securityConstraints: [
      'Prohibido modificar .env, firestore.rules, storage.rules o almacenes de credenciales',
      'Prohibido exponer claves o secretos en código o respuestas',
    ],
    functionalGoals: [params.instruction.slice(0, 300)],
    acceptanceCriteria: [
      'Integración sin conflictos ni imports rotos',
      'Build y pruebas verificados con evidencia real',
    ],
    approvedDecisions,
  });
}

export function mapPipelineStageToStatusLabel(
  stage: MandatoryPipelineStage,
  status: StageOutcomeStatus
): string {
  if (status === 'BLOCKED') return 'Bloqueado';
  if (status === 'FAILED') return 'Fallido';
  if (status === 'SKIPPED_UPSTREAM_FAILED' || status === 'SKIPPED') return 'Omitido';
  switch (stage) {
    case 'PLAN':
    case 'ARCHITECTURE':
    case 'DECISION':
    case 'TASK_DISTRIBUTION':
      return 'Completado';
    case 'RESEARCH':
      return 'Investigando';
    case 'IMPLEMENTATION':
      return 'Programando';
    case 'INTEGRATION':
      return 'Integrando';
    case 'BUILD':
    case 'TEST':
      return 'Probando';
    case 'SECURITY_REVIEW':
    case 'INDEPENDENT_VALIDATION':
      return 'Validando';
    default:
      return 'Completado';
  }
}

export function compactTraceForRun(trace: EngineeringExecutionTrace): CoordinatedTraceSummary {
  return {
    runId: trace.runId,
    blueprintVersion: trace.blueprintVersion,
    finalStatus: trace.finalStatus,
    finalReason: trace.finalReason,
    participatingAgents: [...trace.participatingAgents],
    modifiedFiles: [...trace.modifiedFiles],
    conflicts: [...trace.conflicts],
    errors: [...trace.errors].slice(0, 20),
    decisionStatus: trace.decision?.status ?? null,
    decisionWinnerAgentId: trace.decision?.winnerAgentId ?? null,
    decisionRationale: trace.decision?.rationale ?? null,
    integrationStatus: trace.integration?.status ?? null,
    lifecycleStates: { ...trace.lifecycleStates },
    stages: trace.stageResults.map((s) => ({
      stage: s.stage,
      status: s.status,
      summary: s.summary,
      durationMs: s.durationMs,
    })),
  };
}
