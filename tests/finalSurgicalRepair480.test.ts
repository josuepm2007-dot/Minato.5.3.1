import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  runLayeredValidation,
} from '../server/engineering/coordination/integrityInventory.ts';
import {
  AutonomousPlanLifecycleController,
} from '../src/utils/autonomousPlanState.ts';

const tempDirs: string[] = [];

function makeTempProject(name: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `minato-final-repair-${name}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe('MINATO 4.8.0 Final Surgical Repair — Defect 1: Mandatory layered validation per project type', () => {
  const frontendFiles = {
    'package.json': JSON.stringify({
      name: 'web-fe',
      type: 'module',
      scripts: { build: 'vite build', test: 'vitest run' },
      dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      devDependencies: { vite: '^7.0.0', vitest: '^3.0.0', typescript: '^5.7.0' },
    }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, jsx: 'react-jsx' } }),
    'index.html': '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    'src/main.tsx': 'import React from "react"; export const App = () => React.createElement("div", null, "ok");\n',
    'tests/app.test.ts': 'export const spec = true;\n',
  };

  const backendFiles = {
    'package.json': JSON.stringify({
      name: 'api-be',
      type: 'module',
      scripts: { build: 'tsc', test: 'vitest run' },
      dependencies: { express: '^4.21.0' },
      devDependencies: { vitest: '^3.0.0', typescript: '^5.7.0' },
    }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
    'src/server.ts': 'import express from "express"; const app = express(); app.get("/api/health", (_q, s) => s.json({ ok: true })); export default app;\n',
    'tests/api.test.ts': 'export const spec = true;\n',
  };

  const fullstackFiles = {
    'package.json': JSON.stringify({
      name: 'fs-app',
      type: 'module',
      scripts: { build: 'vite build', test: 'vitest run' },
      dependencies: { express: '^4.21.0', react: '^19.0.0' },
      devDependencies: { vite: '^7.0.0', vitest: '^3.0.0', typescript: '^5.7.0' },
    }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
    'index.html': '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    'src/server.ts': 'import express from "express"; const app = express(); app.get("/api/items", (_q, s) => s.json([])); export default app;\n',
    'src/main.tsx': 'import React from "react"; export const load = () => fetch("/api/items"); export const App = () => React.createElement("div");\n',
    'tests/app.test.ts': 'export const spec = true;\n',
  };

  it('Frontend con Live Preview aprobado y todas las obligatorias PASS -> PASSED (HTTP/Integración NOT_APPLICABLE)', () => {
    const dir = makeTempProject('fe-pass', frontendFiles);
    const report = runLayeredValidation({
      projectPath: dir,
      typecheck: { executed: true, ok: true, summary: 'tsc ok' },
      build: { executed: true, ok: true, summary: 'build ok' },
      unitTests: { executed: true, ok: true, summary: 'tests ok' },
      livePreview: { executed: true, ok: true, summary: 'preview ok' },
      functionalModules: { executed: true, ok: true, summary: 'modules ok' },
    });

    expect(report.stages.find((s) => s.id === 'J_LIVE_PREVIEW')?.status).toBe('PASS');
    expect(report.stages.find((s) => s.id === 'I_HTTP_TESTS')?.status).toBe('NOT_APPLICABLE');
    expect(report.stages.find((s) => s.id === 'H_INTEGRATION_TESTS')?.status).toBe('NOT_APPLICABLE');
    expect(report.canDeclareCompleted).toBe(true);
    expect(report.overallStatus).toBe('PASSED');
  });

  it('Frontend sin Live Preview ejecutado -> INCOMPLETE y canDeclareCompleted false', () => {
    const dir = makeTempProject('fe-no-preview', frontendFiles);
    const report = runLayeredValidation({
      projectPath: dir,
      typecheck: { executed: true, ok: true, summary: 'tsc ok' },
      build: { executed: true, ok: true, summary: 'build ok' },
      unitTests: { executed: true, ok: true, summary: 'tests ok' },
      functionalModules: { executed: true, ok: true, summary: 'modules ok' },
    });

    expect(report.stages.find((s) => s.id === 'J_LIVE_PREVIEW')?.status).toBe('NOT_RUN');
    expect(report.canDeclareCompleted).toBe(false);
    expect(report.overallStatus).toBe('INCOMPLETE');
  });

  it('Frontend con TypeScript NOT_RUN -> INCOMPLETE y canDeclareCompleted false', () => {
    const dir = makeTempProject('fe-no-ts', frontendFiles);
    const report = runLayeredValidation({
      projectPath: dir,
      build: { executed: true, ok: true, summary: 'build ok' },
      unitTests: { executed: true, ok: true, summary: 'tests ok' },
      livePreview: { executed: true, ok: true, summary: 'preview ok' },
      functionalModules: { executed: true, ok: true, summary: 'modules ok' },
    });

    expect(report.stages.find((s) => s.id === 'E_TYPESCRIPT')?.status).toBe('NOT_RUN');
    expect(report.canDeclareCompleted).toBe(false);
    expect(report.overallStatus).toBe('INCOMPLETE');
  });

  it('Backend sin Live Preview aplicable -> J_LIVE_PREVIEW NOT_APPLICABLE y PASSED cuando las obligatorias backend aprueban', () => {
    const dir = makeTempProject('be-pass', backendFiles);
    const report = runLayeredValidation({
      projectPath: dir,
      typecheck: { executed: true, ok: true, summary: 'tsc ok' },
      build: { executed: true, ok: true, summary: 'build ok' },
      unitTests: { executed: true, ok: true, summary: 'tests ok' },
      httpTests: { executed: true, ok: true, summary: 'http ok' },
      functionalModules: { executed: true, ok: true, summary: 'modules ok' },
    });

    expect(report.stages.find((s) => s.id === 'J_LIVE_PREVIEW')?.status).toBe('NOT_APPLICABLE');
    expect(report.stages.find((s) => s.id === 'I_HTTP_TESTS')?.status).toBe('PASS');
    expect(report.canDeclareCompleted).toBe(true);
    expect(report.overallStatus).toBe('PASSED');
  });

  it('Proyecto fullstack con integración NOT_RUN -> INCOMPLETE y canDeclareCompleted false', () => {
    const dir = makeTempProject('fs-no-int', fullstackFiles);
    const report = runLayeredValidation({
      projectPath: dir,
      typecheck: { executed: true, ok: true, summary: 'tsc ok' },
      build: { executed: true, ok: true, summary: 'build ok' },
      unitTests: { executed: true, ok: true, summary: 'tests ok' },
      httpTests: { executed: true, ok: true, summary: 'http ok' },
      livePreview: { executed: true, ok: true, summary: 'preview ok' },
      functionalModules: { executed: true, ok: true, summary: 'modules ok' },
    });

    expect(report.stages.find((s) => s.id === 'H_INTEGRATION_TESTS')?.status).toBe('NOT_RUN');
    expect(report.canDeclareCompleted).toBe(false);
    expect(report.overallStatus).toBe('INCOMPLETE');
  });

  it('Proyecto con pruebas obligatorias pendientes -> INCOMPLETE y canDeclareCompleted false', () => {
    const dir = makeTempProject('be-no-tests', backendFiles);
    const report = runLayeredValidation({
      projectPath: dir,
      typecheck: { executed: true, ok: true, summary: 'tsc ok' },
      build: { executed: true, ok: true, summary: 'build ok' },
      httpTests: { executed: true, ok: true, summary: 'http ok' },
      functionalModules: { executed: true, ok: true, summary: 'modules ok' },
    });

    expect(report.stages.find((s) => s.id === 'G_UNIT_TESTS')?.status).toBe('NOT_RUN');
    expect(report.canDeclareCompleted).toBe(false);
    expect(report.overallStatus).toBe('INCOMPLETE');
  });

  it('Proyecto fullstack con todas las validaciones aprobadas -> PASSED', () => {
    const dir = makeTempProject('fs-all-pass', fullstackFiles);
    const report = runLayeredValidation({
      projectPath: dir,
      typecheck: { executed: true, ok: true, summary: 'tsc ok' },
      build: { executed: true, ok: true, summary: 'build ok' },
      unitTests: { executed: true, ok: true, summary: 'tests ok' },
      integrationTests: { executed: true, ok: true, summary: 'integration ok' },
      httpTests: { executed: true, ok: true, summary: 'http ok' },
      livePreview: { executed: true, ok: true, summary: 'preview ok' },
      functionalModules: { executed: true, ok: true, summary: 'modules ok' },
    });

    expect(report.canDeclareCompleted).toBe(true);
    expect(report.overallStatus).toBe('PASSED');
  });

  it('Un fallo real produce FAILED aunque existan etapas pendientes en NOT_RUN', () => {
    const dir = makeTempProject('fs-fail', fullstackFiles);
    const report = runLayeredValidation({
      projectPath: dir,
      typecheck: { executed: true, ok: false, summary: 'tsc error', issues: ['TS2322'] },
      build: { executed: true, ok: true, summary: 'build ok' },
    });

    expect(report.canDeclareCompleted).toBe(false);
    expect(report.overallStatus).toBe('FAILED');
  });
});

interface MockPlan {
  agentIds: string[];
  skillIds: string[];
  summary: string;
}

describe('MINATO 4.8.0 Final Surgical Repair — Defect 2: GlobalChatTab stale plan invalidation', () => {
  const globalChatSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/GlobalChatTab.tsx'),
    'utf-8'
  );

  it('GlobalChatTab integra el controlador de ciclo de vida, secuencia monótona, abort e invalidación en edición', () => {
    expect(globalChatSource).toContain('autonomousPlanState');
    expect(globalChatSource).toContain('planRequestSeqRef');
    expect(globalChatSource).toContain('planAbortRef');
    expect(globalChatSource).toContain('handleInstructionChange');
    expect(globalChatSource).toContain('validateForExecution');
  });

  it('1. Crea un plan vinculado a la solicitud y lo deja vigente para ejecución', () => {
    const ctrl = new AutonomousPlanLifecycleController<MockPlan>();
    const req = ctrl.beginRequest('Arreglar botón de login');
    const bound = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      'Arreglar botón de login',
      { agentIds: ['frontend-specialist'], skillIds: ['ui-fix'], summary: 'Plan A' },
      'approval-1'
    );

    expect(bound).not.toBeNull();
    expect(ctrl.getActivePlan()?.planId).toBe(bound!.planId);
    expect(ctrl.getActivePlan()?.approvalId).toBe('approval-1');
    const validation = ctrl.validateForExecution('Arreglar botón de login', bound!.planId);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.plan.analysis.agentIds).toEqual(['frontend-specialist']);
    }
  });

  it('2 y 3. Modificar la instrucción invalida inmediatamente el plan y limpia la aprobación pendiente', () => {
    const ctrl = new AutonomousPlanLifecycleController<MockPlan>();
    const req = ctrl.beginRequest('Arreglar botón de login');
    const bound = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      'Arreglar botón de login',
      { agentIds: ['frontend-specialist'], skillIds: ['ui-fix'], summary: 'Plan A' },
      'approval-1'
    );

    expect(bound).not.toBeNull();
    const invalidated = ctrl.onInstructionChange('Crear API REST de facturación');
    expect(invalidated).toBe(true);
    expect(ctrl.getActivePlan()).toBeNull();
    expect(ctrl.getActivePlan()?.approvalId).toBeUndefined();
  });

  it('4. Intentar ejecutar el plan anterior tras modificar la solicitud es rechazado', () => {
    const ctrl = new AutonomousPlanLifecycleController<MockPlan>();
    const req = ctrl.beginRequest('Corregir CSS');
    const oldPlan = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      'Corregir CSS',
      { agentIds: ['css-agent'], skillIds: ['styles'], summary: 'Plan CSS' },
      'approval-css'
    )!;

    ctrl.onInstructionChange('Construir dashboard con gráficos');
    const resNew = ctrl.validateForExecution('Construir dashboard con gráficos', oldPlan.planId);
    const resOld = ctrl.validateForExecution('Corregir CSS', oldPlan.planId);

    expect(resNew.ok).toBe(false);
    expect(resOld.ok).toBe(false);
  });

  it('5. Volver a escribir exactamente la misma instrucción NO reutiliza un plan invalidado', () => {
    const ctrl = new AutonomousPlanLifecycleController<MockPlan>();
    const original = 'Corregir validación de formulario';
    const req = ctrl.beginRequest(original);
    const oldPlan = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      original,
      { agentIds: ['qa-agent'], skillIds: ['forms'], summary: 'Plan original' },
      'approval-orig'
    )!;

    ctrl.onInstructionChange('Otra tarea completamente diferente');
    expect(ctrl.getActivePlan()).toBeNull();

    // User re-types the exact same original instruction
    ctrl.onInstructionChange(original);
    expect(ctrl.getActivePlan()).toBeNull();
    const res = ctrl.validateForExecution(original, oldPlan.planId);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('no_plan');
    }
  });

  it('6. Crear un nuevo plan tras la invalidación permite ejecutar exactamente el plan nuevo', () => {
    const ctrl = new AutonomousPlanLifecycleController<MockPlan>();
    const req1 = ctrl.beginRequest('Tarea 1');
    const plan1 = ctrl.commitResponse(
      req1.seq,
      req1.instructionSnapshot,
      'Tarea 1',
      { agentIds: ['agent-1'], skillIds: ['skill-1'], summary: 'Plan 1' }
    )!;

    ctrl.onInstructionChange('Tarea 2');
    const req2 = ctrl.beginRequest('Tarea 2');
    const plan2 = ctrl.commitResponse(
      req2.seq,
      req2.instructionSnapshot,
      'Tarea 2',
      { agentIds: ['agent-2', 'agent-3'], skillIds: ['skill-2'], summary: 'Plan 2' },
      'approval-2'
    )!;

    expect(plan2.planId).not.toBe(plan1.planId);
    expect(ctrl.validateForExecution('Tarea 2', plan1.planId).ok).toBe(false);
    const valid2 = ctrl.validateForExecution('Tarea 2', plan2.planId);
    expect(valid2.ok).toBe(true);
    if (valid2.ok) {
      expect(valid2.plan.analysis.agentIds).toEqual(['agent-2', 'agent-3']);
      expect(valid2.plan.approvalId).toBe('approval-2');
    }
  });

  it('7. Respuestas asíncronas fuera de orden NO sustituyen un plan más reciente', () => {
    const ctrl = new AutonomousPlanLifecycleController<MockPlan>();
    const req1 = ctrl.beginRequest('Solicitud vieja');
    expect(req1.signal.aborted).toBe(false);

    const req2 = ctrl.beginRequest('Solicitud nueva');
    // Starting req2 immediately aborts req1
    expect(req1.signal.aborted).toBe(true);
    expect(req2.signal.aborted).toBe(false);

    // req2 resolves first
    const plan2 = ctrl.commitResponse(
      req2.seq,
      req2.instructionSnapshot,
      'Solicitud nueva',
      { agentIds: ['new-agent'], skillIds: ['new-skill'], summary: 'Plan nuevo' }
    );
    expect(plan2).not.toBeNull();

    // req1 arrives late out of order — must be discarded
    const latePlan1 = ctrl.commitResponse(
      req1.seq,
      req1.instructionSnapshot,
      'Solicitud nueva',
      { agentIds: ['old-agent'], skillIds: ['old-skill'], summary: 'Plan viejo' }
    );
    expect(latePlan1).toBeNull();
    expect(ctrl.getActivePlan()?.planId).toBe(plan2!.planId);
    expect(ctrl.getActivePlan()?.analysis.agentIds).toEqual(['new-agent']);
  });

  it('Editar la solicitud mientras una petición está en vuelo impide que la respuesta resucite el plan incluso volviendo al mismo texto', () => {
    const ctrl = new AutonomousPlanLifecycleController<MockPlan>();
    const textA = 'Construir módulo A';
    const reqA = ctrl.beginRequest(textA);

    // User edits while reqA is in flight, then reverts to textA
    ctrl.onInstructionChange('Construir módulo B');
    expect(reqA.signal.aborted).toBe(true);
    ctrl.onInstructionChange(textA);

    // reqA finally returns — must be rejected because seq <= invalidatedAtSeq
    const committed = ctrl.commitResponse(
      reqA.seq,
      reqA.instructionSnapshot,
      textA,
      { agentIds: ['stale-agent'], skillIds: ['stale-skill'], summary: 'Stale' }
    );
    expect(committed).toBeNull();
    expect(ctrl.getActivePlan()).toBeNull();
  });

  it('clearApproval limpia únicamente el approvalId sin destruir el plan vigente', () => {
    const ctrl = new AutonomousPlanLifecycleController<MockPlan>();
    const req = ctrl.beginRequest('Tarea con aprobación');
    const bound = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      'Tarea con aprobación',
      { agentIds: ['sec-agent'], skillIds: ['audit'], summary: 'Plan con aprobación' },
      'approval-xyz'
    )!;

    expect(ctrl.getActivePlan()?.approvalId).toBe('approval-xyz');
    ctrl.clearApproval();
    expect(ctrl.getActivePlan()?.planId).toBe(bound.planId);
    expect(ctrl.getActivePlan()?.approvalId).toBeUndefined();
  });
});
