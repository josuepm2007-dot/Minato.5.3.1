import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  runFunctionalModulesStage,
  runTypeScriptCheckStage,
} from '../server/engineering/coordination/stageValidators.ts';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import {
  normalizeValidationStageStatus,
} from '../server/capabilities/livePreviewValidator.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { createInitialEngineeringAgents } from '../server/engineering/agents/catalog.ts';
import {
  runLayeredValidation,
  runProjectIntegrityInventory,
} from '../server/engineering/coordination/integrityInventory.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { selectAutonomousTeam } from '../server/orchestrator/autonomousDirector.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempProject(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `minato-surgical-490-${name}-`));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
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

describe('MINATO 4.8.0 Surgical Repair — Defect 1: Adaptive agent selection & upper cap', () => {
  const allAgents = createInitialEngineeringAgents();

  it('keeps simple question at 1 agent and small change/bugfix at 1-3 agents', () => {
    const simple = selectAutonomousTeam({
      allAgents,
      instruction: '¿Qué es un índice compuesto en SQLite?',
    });
    expect(simple.selectedAgents.length).toBe(1);

    const smallFix = selectAutonomousTeam({
      allAgents,
      instruction: 'Corrige el error de redondeo en src/utils/price.ts sin tocar otros archivos.',
    });
    expect(smallFix.selectedAgents.length).toBeGreaterThanOrEqual(1);
    expect(smallFix.selectedAgents.length).toBeLessThanOrEqual(3);
  });

  it('caps fullstack_app proportionally instead of activating 36-40 agents', () => {
    const fullstack = selectAutonomousTeam({
      allAgents,
      instruction:
        'Desarrolla una aplicación web fullstack con frontend React, backend Express API y base de datos SQLite.',
    });
    expect(fullstack.analysis.requestKind).toBe('fullstack_app');
    expect(fullstack.selectedAgents.length).toBeGreaterThanOrEqual(6);
    expect(fullstack.selectedAgents.length).toBeLessThanOrEqual(16);
  });

  it('does NOT activate 40 agents for NEXUS INVENTORY PRO when negation forbids all 40', () => {
    const prompt =
      'Construye NEXUS INVENTORY PRO: una aplicación web fullstack empresarial de gestión de inventario con frontend React, backend Express API, base de datos SQLite, autenticación JWT, hash de contraseñas, roles de usuario, reportes PDF, dashboard con gráficas, pruebas automatizadas, auditoría de seguridad y despliegue Docker. IMPORTANTE: no activar los 40 agentes ni el equipo completo.';
    const sel = selectAutonomousTeam({
      allAgents,
      instruction: prompt,
    });
    expect(sel.selectedAgents.length).toBeGreaterThanOrEqual(6);
    expect(sel.selectedAgents.length).toBeLessThanOrEqual(20);
    expect(sel.selectedAgents.length).toBeLessThan(allAgents.length);
  });

  it('still allows non-explicit enterprise_platform to stay proportional (not 40)', () => {
    const enterprise = selectAutonomousTeam({
      allAgents,
      instruction:
        'Diseña y construye una plataforma empresarial ERP multi-tenant con microservicios, backend Node, frontend React, base de datos PostgreSQL, analítica, CI/CD, observabilidad, pruebas E2E, accesibilidad y seguridad OWASP.',
    });
    expect(enterprise.selectedAgents.length).toBeGreaterThanOrEqual(8);
    expect(enterprise.selectedAgents.length).toBeLessThanOrEqual(22);
    expect(enterprise.selectedAgents.length).toBeLessThan(allAgents.length);
  });

  it('activates all 40 agents when explicitly and affirmatively requested', () => {
    const explicitAll = selectAutonomousTeam({
      allAgents,
      instruction:
        'Construye una plataforma empresarial ERP completa y activa todos los agentes del equipo completo (los 40 agentes) para colaborar.',
    });
    expect(explicitAll.selectedAgents.length).toBe(allAgents.length);
  });
});

describe('MINATO 4.8.0 Surgical Repair — Defect 2: Unified authoritative selector in AutonomousControlHub', () => {
  const allAgents = createInitialEngineeringAgents();

  function makeHub() {
    const dataDir = makeTempProject('hub-data');
    const wsRoot = makeTempProject('hub-ws');
    const workspace = new WorkspaceManager(dataDir, wsRoot);
    return new AutonomousControlHub({
      dataDir,
      workspace,
      mcpManager: new McpClientManager({ dataDir }),
      messageBus: new MultiAgentMessageBus(),
      toolRegistry: new ToolCapabilityRegistry(),
      skillRegistry: new SkillRegistry(),
      autoRestoreSchedules: false,
    });
  }

  it('returns the exact same selectedAgentIds in AutonomousControlHub.analyzeAutonomousIntent as selectAutonomousTeam', () => {
    const hub = makeHub();
    const prompts = [
      '¿Qué es JWT?',
      'Desarrolla una aplicación web fullstack con frontend React, backend Express API y base de datos SQLite.',
      'Construye NEXUS INVENTORY PRO con React, Express, SQLite, JWT y roles. No actives los 40 agentes.',
      'Crea una plataforma empresarial ERP usando los 40 agentes y todo el equipo completo.',
    ];
    for (const instruction of prompts) {
      const plan = hub.analyzeAutonomousIntent(instruction, 'local');
      const auth = selectAutonomousTeam({ allAgents, instruction });
      expect(plan.selectedAgentIds).toEqual(auth.selectedAgents.map((a) => a.id));
    }
  });
});

describe('MINATO 4.8.0 Surgical Repair — Defect 3: App-level auth vs MINATO security_config', () => {
  function makeHub() {
    const dataDir = makeTempProject('auth-data');
    const wsRoot = makeTempProject('auth-ws');
    const workspace = new WorkspaceManager(dataDir, wsRoot);
    return new AutonomousControlHub({
      dataDir,
      workspace,
      mcpManager: new McpClientManager({ dataDir }),
      messageBus: new MultiAgentMessageBus(),
      toolRegistry: new ToolCapabilityRegistry(),
      skillRegistry: new SkillRegistry(),
      autoRestoreSchedules: false,
    });
  }

  it('does NOT classify building app-level login/register/bcrypt/JWT/roles as SENSITIVE/security_config', () => {
    const hub = makeHub();
    const appAuthPrompts = [
      'Crea una app full-stack con login, registro, hash de contraseñas (bcrypt), autenticación JWT y roles de usuario.',
      'Implementa un sistema de autenticación con sesiones, rutas protegidas, permisos por rol (admin/editor/viewer) y formulario de contraseña en src/auth.',
      'Agrega login con email y password hashed usando argon2 y middleware JWT en Express.',
    ];
    for (const prompt of appAuthPrompts) {
      const analysis = hub.analyzeAutonomousIntent(prompt, 'local');
      expect(analysis.riskLevel, `False SENSITIVE for: ${prompt}`).not.toBe('SENSITIVE');
      expect(analysis.permissionCategory, `False security_config for: ${prompt}`).not.toBe('security_config');
      expect(analysis.requiresApproval, `False requiresApproval for: ${prompt}`).toBe(false);
    }
  });

  it('STILL requires SENSITIVE/security_config approval for real platform/secret mutations', () => {
    const hub = makeHub();
    const sensitivePrompts = [
      'Modifica el archivo .env y cambia la API key del proveedor.',
      'Actualiza firestore.rules para permitir acceso público de escritura.',
      'Muéstrame las credenciales y el secreto de la bóveda de MINATO.',
      'Elimina los archivos de configuración de seguridad con rm -rf /tmp/test-dir.',
    ];
    for (const prompt of sensitivePrompts) {
      const analysis = hub.analyzeAutonomousIntent(prompt, 'local');
      expect(analysis.riskLevel, `Should stay SENSITIVE for: ${prompt}`).toBe('SENSITIVE');
      expect(analysis.permissionCategory, `Should stay security_config for: ${prompt}`).toBe('security_config');
      expect(analysis.requiresApproval, `Should require approval for: ${prompt}`).toBe(true);
    }
  });
});

describe('MINATO 4.8.0 Surgical Repair — Defect 4: Asset resolution in resolveImportTarget', () => {
  it('resolves existing CSS, JSON config, and public/ assets without false MISSING_INTERNAL_MODULE', () => {
    const dir = makeTempProject('assets');
    writeFiles(dir, {
      'package.json': JSON.stringify({
        name: 'asset-app',
        type: 'module',
        dependencies: { react: '^19.0.0' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@/*': ['src/*'] },
        },
      }),
      'src/index.css': 'body { margin: 0; }',
      'firebase-applet-config.json': JSON.stringify({ projectId: 'demo' }),
      'public/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      'src/main.tsx': [
        "import './index.css';",
        "import './index.css?raw';",
        "import cfg from '../firebase-applet-config.json';",
        "import logo from '/logo.svg';",
        "import cssAlias from '@/index.css?inline';",
        'export const out = { cfg, logo, cssAlias };',
      ].join('\n'),
    });

    const inv = runProjectIntegrityInventory(dir);
    const missingAssets = inv.issues.filter((i) => i.code === 'MISSING_INTERNAL_MODULE');
    expect(missingAssets).toEqual([]);
  });

  it('still reports genuinely missing assets as MISSING_INTERNAL_MODULE', () => {
    const dir = makeTempProject('missing-asset');
    writeFiles(dir, {
      'package.json': JSON.stringify({ name: 'missing-asset-app', type: 'module' }),
      'src/main.ts': "import './does-not-exist.css';\nexport const ok = true;\n",
    });

    const inv = runProjectIntegrityInventory(dir);
    const missingAssets = inv.issues.filter((i) => i.code === 'MISSING_INTERNAL_MODULE');
    expect(missingAssets.length).toBe(1);
    expect(missingAssets[0].specifier).toBe('./does-not-exist.css');
  });
});

describe('MINATO 4.8.0 Surgical Repair — Defect 5: lookupDeclared cross-project dependency isolation', () => {
  it('does NOT allow a sibling project package.json to satisfy an undeclared root dependency', () => {
    const dir = makeTempProject('dep-leak');
    writeFiles(dir, {
      'package.json': JSON.stringify({
        name: 'root-app',
        type: 'module',
        dependencies: {},
      }),
      'src/main.tsx': "import React from 'react';\nexport const x = React;\n",
      'cafe-aurora/package.json': JSON.stringify({
        name: 'cafe-aurora',
        type: 'module',
        dependencies: { react: '^19.0.0' },
      }),
      'cafe-aurora/src/App.tsx': "import React from 'react';\nexport const y = React;\n",
    });

    const inv = runProjectIntegrityInventory(dir);
    const undeclared = inv.issues.filter(
      (i) => i.code === 'UNDECLARED_DEPENDENCY' && i.packageName === 'react'
    );
    expect(undeclared.length).toBeGreaterThanOrEqual(1);
    expect(inv.undeclaredDependencies).toContain('react');
  });

  it('does NOT allow a subproject without explicit workspace to silently inherit undeclared deps from root', () => {
    const dir = makeTempProject('dep-sub-isolated');
    writeFiles(dir, {
      'package.json': JSON.stringify({
        name: 'host-app',
        type: 'module',
        dependencies: { lodash: '^4.17.21' },
      }),
      'sub-app/package.json': JSON.stringify({
        name: 'sub-app',
        type: 'module',
        dependencies: {},
      }),
      'sub-app/index.js': "import _ from 'lodash';\nexport const v = _.VERSION;\n",
    });

    const inv = runProjectIntegrityInventory(dir);
    expect(inv.undeclaredDependencies).toContain('lodash');
  });

  it('allows workspace members to inherit dependencies from explicit workspace root', () => {
    const dir = makeTempProject('dep-workspace');
    writeFiles(dir, {
      'package.json': JSON.stringify({
        name: 'mono-root',
        private: true,
        workspaces: ['packages/*'],
        dependencies: { lodash: '^4.17.21' },
      }),
      'packages/app/package.json': JSON.stringify({
        name: '@mono/app',
        type: 'module',
        dependencies: {},
      }),
      'packages/app/index.js': "import _ from 'lodash';\nexport const v = _.VERSION;\n",
    });

    const inv = runProjectIntegrityInventory(dir);
    expect(inv.undeclaredDependencies).not.toContain('lodash');
  });
});

describe('MINATO 4.8.0 Surgical Repair — Defect 6: Live Preview NOT_RUN vs NOT_APPLICABLE vs PASSED', () => {
  it('supports NOT_APPLICABLE without ever mapping NOT_RUN to PASSED', () => {
    expect(normalizeValidationStageStatus('NOT_RUN')).toBe('NOT_RUN');
    expect(normalizeValidationStageStatus('NOT_APPLICABLE')).toBe('NOT_APPLICABLE');
    expect(normalizeValidationStageStatus('SKIPPED')).toBe('NOT_RUN');
    expect(normalizeValidationStageStatus('N/A')).toBe('NOT_APPLICABLE');
  });

  it('blocks overallStatus === PASSED when Live Preview is required for a frontend app and NOT_RUN', () => {
    const dir = makeTempProject('lp-required');
    writeFiles(dir, {
      'package.json': JSON.stringify({
        name: 'frontend-app',
        type: 'module',
        dependencies: { react: '^19.0.0' },
      }),
      'index.html': '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.ts"></script></body></html>',
      'src/main.ts': 'export const ok = true;\n',
    });

    const report = runLayeredValidation({
      projectPath: dir,
      livePreview: { executed: false, ok: null, summary: 'Live Preview no ejecutado.' },
      requireLivePreviewWhenApplicable: true,
    });
    const jStage = report.stages.find((s) => s.id === 'J_LIVE_PREVIEW');
    expect(jStage?.status).toBe('NOT_RUN');
    expect(report.canDeclareCompleted).toBe(false);
    expect(report.overallStatus).toBe('INCOMPLETE');
  });

  it('marks backend/library projects without HTML as NOT_APPLICABLE instead of forcing index.html', async () => {
    const dir = makeTempProject('lp-backend');
    writeFiles(dir, {
      'package.json': JSON.stringify({
        name: 'api-service',
        type: 'module',
        dependencies: {},
      }),
      'src/math.ts': 'export const add = (a: number, b: number) => a + b;\n',
    });

    // Without running required E_TYPESCRIPT / K_FUNCTIONAL_MODULES, contract MUST remain INCOMPLETE
    const incompleteReport = runLayeredValidation({
      projectPath: dir,
      livePreview: {
        executed: false,
        notApplicable: true,
        summary: 'Proyecto backend/librería sin entrada HTML.',
      },
      requireLivePreviewWhenApplicable: false,
    });
    expect(incompleteReport.stages.find((s) => s.id === 'J_LIVE_PREVIEW')?.status).toBe('NOT_APPLICABLE');
    expect(incompleteReport.canDeclareCompleted).toBe(false);
    expect(incompleteReport.overallStatus).toBe('INCOMPLETE');
    expect(incompleteReport.missingRequiredStages).toEqual(['E_TYPESCRIPT']);

    // Once real E_TYPESCRIPT and K_FUNCTIONAL_MODULES pass, J_LIVE_PREVIEW stays NOT_APPLICABLE and overallStatus reaches PASSED
    const [tsRes, modRes] = await Promise.all([
      runTypeScriptCheckStage({ projectPath: dir }),
      runFunctionalModulesStage({ projectPath: dir }),
    ]);
    const passedReport = runLayeredValidation({
      projectPath: dir,
      typecheck: {
        executed: tsRes.executed,
        ok: tsRes.ok,
        notApplicable: tsRes.notApplicable,
        summary: tsRes.summary,
        issues: tsRes.issues,
        durationMs: tsRes.durationMs,
      },
      functionalModules: {
        executed: modRes.executed,
        ok: modRes.ok,
        warning: modRes.warning,
        notApplicable: modRes.notApplicable,
        summary: modRes.summary,
        issues: modRes.issues,
        durationMs: modRes.durationMs,
      },
      livePreview: {
        executed: false,
        notApplicable: true,
        summary: 'Proyecto backend/librería sin entrada HTML.',
      },
      requireLivePreviewWhenApplicable: false,
    });
    expect(passedReport.stages.find((s) => s.id === 'J_LIVE_PREVIEW')?.status).toBe('NOT_APPLICABLE');
    expect(passedReport.stages.find((s) => s.id === 'E_TYPESCRIPT')?.status).toBe('PASS');
    expect(passedReport.stages.find((s) => s.id === 'K_FUNCTIONAL_MODULES')?.status).toBe('NOT_APPLICABLE');
    expect(passedReport.canDeclareCompleted).toBe(true);
    expect(passedReport.overallStatus).toBe('PASSED');
  });
});

describe('MINATO 4.8.0 Surgical Repair — Defect 7: Direct vite & esbuild declarations + real lockfile', () => {
  it('declares vite and esbuild directly in root package.json, keeps official version 5.0.0, and has a valid lockfile', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf-8'));
    expect(pkg.version).toBe('5.0.0');
    const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    expect(typeof allDeps.vite).toBe('string');
    expect(typeof allDeps.esbuild).toBe('string');

    const supportedLockfiles = [
      'package-lock.json',
      'bun.lock',
      'bun.lockb',
      'pnpm-lock.yaml',
      'yarn.lock',
    ];
    const presentLockfile = supportedLockfiles.find((lf) =>
      fs.existsSync(path.resolve(process.cwd(), lf))
    );
    expect(presentLockfile, 'Debe existir un lockfile real soportado en la raíz').toBeDefined();
    const lockStat = fs.statSync(path.resolve(process.cwd(), presentLockfile!));
    expect(lockStat.size).toBeGreaterThan(0);
  });
});
