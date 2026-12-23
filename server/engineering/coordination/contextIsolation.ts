import type { MemoryScope } from '../../types.ts';
import type { GlobalChatIntentKind } from './globalChatBridge.ts';

export type ExecutionContextMode =
  | 'PROJECT_CONTEXT'
  | 'GLOBAL_CONTEXT'
  | 'INDEPENDENT_CONTEXT'
  | 'NEW_PROJECT_CONTEXT'
  | 'EXPLICIT_PATH_CONTEXT';

export interface ResolvedExecutionContext {
  mode: ExecutionContextMode;
  ownerUid: string;
  projectPath: string;
  authorizedRead: boolean;
  authorizedWrite: boolean;
  memoryScopes: MemoryScope[];
  requiresProjectClarification: boolean;
  reason: string;
}

const EXPLICIT_ACTIVE_PROJECT_REF_RE =
  /\b(proyecto\s+activo|este\s+proyecto|proyecto\s+actual|mi\s+proyecto\s+actual|workspace\s+actual|en\s+el\s+workspace\s+actual|current\s+project|active\s+project|this\s+project|contin[uú]a\s+(?:trabajando\s+)?en\s+(?:el|este|mi)\s+proyecto|sigue\s+trabajando\s+en\s+(?:el|este|mi)\s+proyecto|trabajar?\s+en\s+(?:el|este)\s+proyecto)\b/i;

const GLOBAL_MINATO_QUERY_RE =
  /\b(sobre\s+minato|c[oó]mo\s+funciona\s+minato|qu[eé]\s+puede\s+hacer\s+minato|agentes?\s+de\s+minato|proveedores?\s+de\s+minato|estado\s+del\s+sistema\s+minato|arquitectura\s+de\s+minato|configuraci[oó]n\s+de\s+minato)\b/i;

export function referencesActiveProjectExplicitly(instruction: string): boolean {
  return EXPLICIT_ACTIVE_PROJECT_REF_RE.test(String(instruction || ''));
}

export function isGlobalMinatoQuery(instruction: string): boolean {
  return GLOBAL_MINATO_QUERY_RE.test(String(instruction || ''));
}

export interface ResolveExecutionContextInput {
  instruction: string;
  ownerUid: string;
  explicitProjectPath?: string;
  explicitProjectId?: string;
  operationIntent?: 'new_project' | 'update_project' | 'unselected';
  intentKind: GlobalChatIntentKind;
  isNewStandaloneCreation: boolean;
  allowWorkspaceWrite: boolean;
  authorizeProject: (candidatePath: string, ownerUid: string) => string;
  getActiveProjectPath: (ownerUid: string) => string;
  requestedMemoryScopes?: MemoryScope[];
}

/**
 * Resolves the exact authorized execution context for Global Chat.
 *
 * Hard isolation invariants:
 * - Absence of `explicitProjectPath` NEVER implicitly grants access to `getActivePath()`.
 * - Active project is ONLY resolved when the user explicitly references it AND operationIntent is not 'unselected'.
 * - Unauthorized `explicitProjectPath` throws immediately (never silently falls back).
 * - Standalone conversations, research, documents, and new projects NEVER inherit
 *   files or project-scoped memory from unrelated projects.
 */
export function resolveExecutionContext(
  input: ResolveExecutionContextInput
): ResolvedExecutionContext {
  const ownerUid = input.ownerUid.trim() || 'local';
  const explicitPath = (input.explicitProjectPath || '').trim();
  const explicitProjectId = (input.explicitProjectId || '').trim();
  const opIntent = input.operationIntent;

  // 0A. Explicit "Nuevo proyecto" mode without an already-created projectId for this new session:
  // Unconditionally ignore any lingering explicitProjectPath or getActiveProjectPath.
  if (opIntent === 'new_project' && !explicitProjectId) {
    return {
      mode: 'NEW_PROJECT_CONTEXT',
      ownerUid,
      projectPath: '',
      authorizedRead: false,
      authorizedWrite: input.allowWorkspaceWrite,
      memoryScopes: ['global'],
      requiresProjectClarification: false,
      reason: 'Modo explícito Nuevo proyecto: aislado sin heredar ni modificar proyectos existentes.',
    };
  }

  // 0B. Explicit "Actualizar proyecto" mode: MUST specify a target project path/id — fail closed if absent.
  if (opIntent === 'update_project' && !explicitPath) {
    return {
      mode: 'INDEPENDENT_CONTEXT',
      ownerUid,
      projectPath: '',
      authorizedRead: false,
      authorizedWrite: false,
      memoryScopes: ['global', 'conversation'],
      requiresProjectClarification: true,
      reason:
        'Modo Actualizar proyecto requiere seleccionar explícitamente el proyecto objetivo antes de continuar.',
    };
  }

  // 0C. Explicit "Sin proyecto seleccionado" mode: never inherit active project; clarify before build/write/project-ref ops.
  if (opIntent === 'unselected' && !explicitPath) {
    const looksLikeProjectWork =
      input.isNewStandaloneCreation ||
      referencesActiveProjectExplicitly(input.instruction) ||
      (input.allowWorkspaceWrite &&
        (input.intentKind === 'app_creation' ||
          input.intentKind === 'programming' ||
          input.intentKind === 'multidisciplinary' ||
          input.intentKind === 'ui_design' ||
          input.intentKind === 'automation' ||
          input.intentKind === 'project_modification' ||
          input.intentKind === 'debugging'));

    if (looksLikeProjectWork) {
      return {
        mode: 'INDEPENDENT_CONTEXT',
        ownerUid,
        projectPath: '',
        authorizedRead: false,
        authorizedWrite: false,
        memoryScopes: ['global', 'conversation'],
        requiresProjectClarification: true,
        reason:
          'No hay un proyecto seleccionado en Chat Global. Elige crear un «Nuevo proyecto» o seleccionar un proyecto existente mediante «Actualizar proyecto».',
      };
    }

    if (isGlobalMinatoQuery(input.instruction)) {
      return {
        mode: 'GLOBAL_CONTEXT',
        ownerUid,
        projectPath: '',
        authorizedRead: false,
        authorizedWrite: false,
        memoryScopes: ['global'],
        requiresProjectClarification: false,
        reason: 'Consulta general sobre MINATO sin acceso a archivos de proyectos.',
      };
    }

    return {
      mode: 'INDEPENDENT_CONTEXT',
      ownerUid,
      projectPath: '',
      authorizedRead: false,
      authorizedWrite: false,
      memoryScopes: ['global', 'conversation'],
      requiresProjectClarification: false,
      reason:
        'Sesión sin proyecto seleccionado: consulta independiente sin acceso a proyectos previos.',
    };
  }

  // 1. Explicit path supplied by caller/user — authorize strictly, FAIL CLOSED on error.
  if (explicitPath) {
    const authorized = input.authorizeProject(explicitPath, ownerUid);
    return {
      mode: 'EXPLICIT_PATH_CONTEXT',
      ownerUid,
      projectPath: authorized,
      authorizedRead: true,
      authorizedWrite: input.allowWorkspaceWrite,
      memoryScopes:
        input.requestedMemoryScopes && input.requestedMemoryScopes.length > 0
          ? input.requestedMemoryScopes
          : ['global', 'project'],
      requiresProjectClarification: false,
      reason: 'Ruta de proyecto explícita autorizada estrictamente para el propietario.',
    };
  }

  // 2. User explicitly asked to continue working on the currently active project.
  if (referencesActiveProjectExplicitly(input.instruction) && !input.isNewStandaloneCreation) {
    const active = (input.getActiveProjectPath(ownerUid) || '').trim();
    if (!active) {
      return {
        mode: 'INDEPENDENT_CONTEXT',
        ownerUid,
        projectPath: '',
        authorizedRead: false,
        authorizedWrite: false,
        memoryScopes: ['global', 'conversation'],
        requiresProjectClarification: true,
        reason:
          'El usuario hizo referencia al proyecto activo, pero no hay ningún proyecto activo autorizado; se solicita aclaración.',
      };
    }
    const authorized = input.authorizeProject(active, ownerUid);
    return {
      mode: 'PROJECT_CONTEXT',
      ownerUid,
      projectPath: authorized,
      authorizedRead: true,
      authorizedWrite: input.allowWorkspaceWrite,
      memoryScopes:
        input.requestedMemoryScopes && input.requestedMemoryScopes.length > 0
          ? input.requestedMemoryScopes
          : ['global', 'project'],
      requiresProjectClarification: false,
      reason: 'El usuario solicitó explícitamente continuar trabajando en el proyecto activo.',
    };
  }

  // 3. New standalone project/app creation — NEVER inherit prior project files or memory.
  if (
    input.isNewStandaloneCreation ||
    (input.allowWorkspaceWrite &&
      (input.intentKind === 'app_creation' ||
        input.intentKind === 'programming' ||
        input.intentKind === 'multidisciplinary' ||
        input.intentKind === 'ui_design' ||
        input.intentKind === 'automation'))
  ) {
    return {
      mode: 'NEW_PROJECT_CONTEXT',
      ownerUid,
      projectPath: '',
      authorizedRead: false,
      authorizedWrite: input.allowWorkspaceWrite,
      memoryScopes: ['global'],
      requiresProjectClarification: false,
      reason: 'Creación de nuevo proyecto aislado sin heredar contexto de proyectos previos.',
    };
  }

  // 4. General platform query about MINATO itself.
  if (isGlobalMinatoQuery(input.instruction)) {
    return {
      mode: 'GLOBAL_CONTEXT',
      ownerUid,
      projectPath: '',
      authorizedRead: false,
      authorizedWrite: false,
      memoryScopes: ['global'],
      requiresProjectClarification: false,
      reason: 'Consulta general sobre MINATO sin acceso a archivos de proyectos.',
    };
  }

  // 5. Default fail-closed isolated context: conversation, research, documents, standalone queries.
  return {
    mode: 'INDEPENDENT_CONTEXT',
    ownerUid,
    projectPath: '',
    authorizedRead: false,
    authorizedWrite: false,
    memoryScopes: ['global', 'conversation'],
    requiresProjectClarification: false,
    reason:
      'Contexto independiente aislado: no se hereda el proyecto activo ni su memoria privada.',
  };
}
