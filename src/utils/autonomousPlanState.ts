/**
 * Deterministic lifecycle controller for Global Chat autonomous plans.
 *
 * Guarantees:
 * - Every committed plan is bound to an exact instruction snapshot and monotonic planId.
 * - Any instruction edit immediately invalidates the active plan and clears any pending approvalId.
 * - Re-typing the exact previous instruction NEVER resurrects an invalidated plan.
 * - Out-of-order async responses from earlier requests are deterministically discarded.
 * - Executing an outdated or mismatched plan is rejected before calling the backend.
 */
export interface BoundAutonomousPlan<TPlan> {
  planId: string;
  instructionSnapshot: string;
  createdAtSeq: number;
  analysis: TPlan;
  approvalId?: string;
}

export type PlanExecutionValidation<TPlan> =
  | { ok: true; plan: BoundAutonomousPlan<TPlan> }
  | { ok: false; reason: 'no_plan' | 'stale_plan' | 'instruction_mismatch' | 'plan_id_mismatch'; message: string };

export class AutonomousPlanLifecycleController<TPlan> {
  private latestSeq = 0;
  private invalidatedAtSeq = 0;
  private planCounter = 0;
  private activePlan: BoundAutonomousPlan<TPlan> | null = null;
  private activeAbortController: AbortController | null = null;
  private currentInstructionSnapshot = '';

  /**
   * Synchronizes the current instruction. Any real change immediately invalidates
   * the active plan, clears pending approval references, and aborts in-flight plan requests.
   * Returns true if an active plan or in-flight request was invalidated.
   */
  onInstructionChange(nextInstruction: string): boolean {
    const normalized = String(nextInstruction || '').trim();
    if (normalized === this.currentInstructionSnapshot) {
      return false;
    }
    this.currentInstructionSnapshot = normalized;
    const hadState = this.activePlan !== null || this.activeAbortController !== null;
    this.invalidate();
    return hadState;
  }

  /**
   * Starts a new planning request for the given instruction snapshot,
   * aborting any previous in-flight request.
   */
  beginRequest(instruction: string): { seq: number; instructionSnapshot: string; signal: AbortSignal } {
    const snapshot = String(instruction || '').trim();
    this.currentInstructionSnapshot = snapshot;
    this.abortInFlight();
    const seq = ++this.latestSeq;
    const controller = new AbortController();
    this.activeAbortController = controller;
    return { seq, instructionSnapshot: snapshot, signal: controller.signal };
  }

  /**
   * Commits a server response ONLY if it matches the latest request sequence,
   * was not invalidated while in flight, and still matches the current instruction.
   * Otherwise discards it deterministically and returns null.
   */
  commitResponse(
    seq: number,
    instructionSnapshot: string,
    currentInstruction: string,
    analysis: TPlan,
    approvalId?: string
  ): BoundAutonomousPlan<TPlan> | null {
    const currentNorm = String(currentInstruction || '').trim();
    if (seq !== this.latestSeq || seq <= this.invalidatedAtSeq) {
      return null;
    }
    if (instructionSnapshot !== currentNorm) {
      return null;
    }
    this.activeAbortController = null;
    this.planCounter += 1;
    const bound: BoundAutonomousPlan<TPlan> = {
      planId: `plan-${this.planCounter}-${seq}`,
      instructionSnapshot,
      createdAtSeq: seq,
      analysis,
      ...(approvalId ? { approvalId } : {}),
    };
    this.activePlan = bound;
    return bound;
  }

  /**
   * Marks the current plan/request as invalidated so even re-typing the same
   * instruction later cannot reuse the old plan or approvalId.
   */
  invalidate(): void {
    this.invalidatedAtSeq = this.latestSeq;
    this.activePlan = null;
    this.abortInFlight();
  }

  clearApproval(): void {
    if (this.activePlan && this.activePlan.approvalId) {
      this.activePlan = { ...this.activePlan, approvalId: undefined };
    }
  }

  getActivePlan(): BoundAutonomousPlan<TPlan> | null {
    return this.activePlan;
  }

  getLatestSeq(): number {
    return this.latestSeq;
  }

  /**
   * Validates that an active, non-invalidated plan matches the exact instruction
   * (and optional expectedPlanId) before allowing execution.
   */
  validateForExecution(
    currentInstruction: string,
    expectedPlanId?: string
  ): PlanExecutionValidation<TPlan> {
    const plan = this.activePlan;
    if (!plan) {
      return {
        ok: false,
        reason: 'no_plan',
        message: 'No hay un plan vigente para esta solicitud. Pulsa "Planificar" primero.',
      };
    }
    if (plan.createdAtSeq <= this.invalidatedAtSeq) {
      return {
        ok: false,
        reason: 'stale_plan',
        message: 'El plan anterior fue invalidado y no puede ejecutarse. Genera un nuevo plan.',
      };
    }
    if (expectedPlanId && plan.planId !== expectedPlanId) {
      return {
        ok: false,
        reason: 'plan_id_mismatch',
        message: 'El identificador del plan no coincide con el plan vigente. Genera un nuevo plan.',
      };
    }
    if (plan.instructionSnapshot !== String(currentInstruction || '').trim()) {
      return {
        ok: false,
        reason: 'instruction_mismatch',
        message: 'La solicitud cambió después de planificar. Pulsa "Planificar" para generar un plan actualizado.',
      };
    }
    return { ok: true, plan };
  }

  private abortInFlight(): void {
    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort();
      } catch {
        // ignore abort errors
      }
      this.activeAbortController = null;
    }
  }
}
