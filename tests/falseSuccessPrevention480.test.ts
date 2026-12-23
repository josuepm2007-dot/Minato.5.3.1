import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectProjectDependencies } from '../server/capabilities/dependencyInspector.ts';
import { ConsensusEngine } from '../server/engineering/consensus/engine.ts';
import { TechnicalAuthority } from '../server/engineering/coordination/authority.ts';
import {
  MandatoryIntegrator,
  verifyAgentTaskDelivery,
} from '../server/engineering/coordination/integration.ts';
import {
  buildRepairPlanFromInventory,
  isNodeBuiltinModule,
  runLayeredValidation,
  runProjectIntegrityInventory,
} from '../server/engineering/coordination/integrityInventory.ts';
import { CoordinatedEngineeringPipeline } from '../server/engineering/coordination/pipeline.ts';
import { verifyCrossModuleCompatibility } from '../server/engineering/incrementalBuilder.ts';
import { QualityGateRunner } from '../server/engineering/quality/gates.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempProject(prefix: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe('MINATO False Success Prevention & Integrity Inventory', () => {
  it('classifies Node.js built-ins (including dns, dns/promises, http2, async_hooks) accurately and never as npm packages', () => {
    expect(isNodeBuiltinModule('dns')).toBe(true);
    expect(isNodeBuiltinModule('node:dns')).toBe(true);
    expect(isNodeBuiltinModule('dns/promises')).toBe(true);
    expect(isNodeBuiltinModule('fs/promises')).toBe(true);
    expect(isNodeBuiltinModule('http2')).toBe(true);
    expect(isNodeBuiltinModule('async_hooks')).toBe(true);
    expect(isNodeBuiltinModule('zod')).toBe(false);
    expect(isNodeBuiltinModule('async-mutex')).toBe(false);
    expect(isNodeBuiltinModule('@/lib/db')).toBe(false);
  });

  it('NexusInventory regression: catches undeclared deps (zod, async-mutex, node-cache), missing internal modules, conflicting servers, and spares dns', async () => {
    const projectDir = makeTempProject('minato-nexus-', {
      'package.json': JSON.stringify(
        {
          name: 'nexus-inventory',
          version: '1.0.0',
          dependencies: {
            express: '^4.19.2',
          },
        },
        null,
        2
      ),
      'backend/server.js': `
const express = require('express');
const dns = require('dns');
const { z } = require('zod');
const { Mutex } = require('async-mutex');
const NodeCache = require('node-cache');
const { validateOrder } = require('./utils/validation.js');
const { orderSchema } = require('./schemas/order.js');
const { createOrder } = require('./services/orderService.js');

const app = express();
const mutex = new Mutex();
const cache = new NodeCache();
dns.resolve('localhost', () => {});
app.post('/api/orders', async (req, res) => {
  validateOrder(req.body);
  orderSchema.parse(req.body);
  const result = await mutex.runExclusive(() => createOrder(req.body, cache, z));
  res.json(result);
});
app.listen(4000);
`,
      'app.js': `
const fastify = require('fastify');
const server = fastify();
server.get('/health', async () => ({ ok: true }));
server.listen({ port: 4001 });
`,
      'frontend/App.tsx': `
import React from 'react';
export function App() {
  return <button onClick={() => fetch('/api/inventory/items')}>Load</button>;
}
`,
    });

    // 1. Dependency inspector
    const depReport = inspectProjectDependencies(projectDir);
    expect(depReport.builtinModules).toContain('dns');
    expect(depReport.undeclaredPackages).not.toContain('dns');
    expect(depReport.undeclaredPackages).toContain('zod');
    expect(depReport.undeclaredPackages).toContain('async-mutex');
    expect(depReport.undeclaredPackages).toContain('node-cache');
    expect(depReport.undeclaredPackages).toContain('fastify');
    expect(depReport.requiresInstallApproval).toBe(true);

    // 2. Full integrity inventory
    const inv = runProjectIntegrityInventory(projectDir);
    expect(inv.ok).toBe(false);
    expect(inv.builtinModulesUsed).toContain('dns');
    expect(inv.undeclaredDependencies).toEqual(
      expect.arrayContaining(['zod', 'async-mutex', 'node-cache', 'fastify'])
    );
    expect(inv.undeclaredDependencies).not.toContain('dns');

    const missingSpecs = inv.brokenInternalImports.map((i) => i.specifier);
    expect(missingSpecs).toEqual(
      expect.arrayContaining([
        './utils/validation.js',
        './schemas/order.js',
        './services/orderService.js',
      ])
    );

    // Single-architecture conflict detection (Express + Fastify AND two .listen() entrypoints)
    expect(inv.architecture.ok).toBe(false);
    expect(inv.architecture.serverFrameworks).toEqual(expect.arrayContaining(['express', 'fastify']));
    expect(inv.architecture.serverEntryFiles.length).toBeGreaterThanOrEqual(2);

    // 3. Agent CANNOT mark task as COMPLETED when delivered file has broken imports / missing deps
    const delivery = verifyAgentTaskDelivery({
      agentId: 'agent-backend-developer',
      taskId: 'nexus-backend-1',
      expectsCodeArtifacts: true,
      agentReportedComplete: true,
      stagedPatches: [],
      deliveredFiles: ['backend/server.js'],
      projectPath: projectDir,
    });
    expect(delivery.status).toBe('FAILED');
    expect(delivery.taskCompleted).toBe(false);

    // 4. MandatoryIntegrator blocks integration
    const integrator = new MandatoryIntegrator();
    const intRes = integrator.integrate({
      projectPath: projectDir,
      patches: [],
      applyToDisk: false,
    });
    expect(intRes.integrated).toBe(false);
    expect(intRes.status).toBe('FAILED');
    expect(intRes.architectureConflicts.length).toBeGreaterThan(0);

    // 5. Layered validation A..K marks unexecuted stages as NOT_RUN and blocks completion
    const layered = runLayeredValidation({
      projectPath: projectDir,
      inventory: inv,
    });
    expect(layered.canDeclareCompleted).toBe(false);
    expect(layered.overallStatus).toBe('FAILED');
    expect(layered.stages.find((s) => s.id === 'A_STRUCTURAL')?.status).toBe('FAIL');
    expect(layered.stages.find((s) => s.id === 'B_IMPORTS')?.status).toBe('FAIL');
    expect(layered.stages.find((s) => s.id === 'C_DEPENDENCIES')?.status).toBe('FAIL');
    expect(layered.stages.find((s) => s.id === 'E_TYPESCRIPT')?.status).toBe('NOT_RUN');
    expect(layered.stages.find((s) => s.id === 'F_BUILD')?.status).toBe('NOT_APPLICABLE');
    expect(layered.stages.find((s) => s.id === 'G_UNIT_TESTS')?.status).toBe('NOT_APPLICABLE');
    expect(layered.stages.find((s) => s.id === 'I_HTTP_TESTS')?.status).toBe('NOT_RUN');
    expect(layered.stages.find((s) => s.id === 'J_LIVE_PREVIEW')?.status).toBe('NOT_RUN');
    expect(layered.stages.find((s) => s.id === 'K_FUNCTIONAL_MODULES')?.status).toBe('NOT_RUN');

    // 6. Repair plan routes each error to the right specialist
    const plan = buildRepairPlanFromInventory(inv);
    expect(plan.some((p) => p.assignedRole === 'dependency_auditor')).toBe(true);
    expect(plan.some((p) => p.assignedRole === 'backend_developer')).toBe(true);
    expect(plan.some((p) => p.assignedRole === 'software_architect')).toBe(true);

    // 7. QualityGateRunner reports FAIL (never PASS!)
    const ws = new WorkspaceManager();
    const qgRunner = new QualityGateRunner();
    const qg = await qgRunner.runAll({ workspace: ws, projectPath: projectDir, runSubprocessChecks: false });
    expect(qg.overallStatus).toBe('FAIL');
    expect(qg.checks.find((c) => c.key === 'dependency_audit')?.status).toBe('FAIL');

    // 8. CoordinatedEngineeringPipeline refuses DELIVERY_APPROVED even if agent reported complete and patches=[]
    const pipeline = new CoordinatedEngineeringPipeline({ consensus: new ConsensusEngine() });
    const trace = await pipeline.run({
      projectPath: projectDir,
      goal: 'Construir NexusInventory',
      tasks: [
        {
          taskId: 'nexus-1',
          agentId: 'agent-backend-developer',
          agentRole: 'backend_developer',
          authorizedPaths: ['backend/server.js'],
          expectsCodeArtifacts: true,
          agentReportedComplete: true,
          deliveredFiles: ['backend/server.js'],
          rootPath: projectDir,
        },
      ],
      stagedPatches: [],
      layeredValidation: layered,
      buildCheck: () => ({ ok: true, summary: 'stub' }),
      testCheck: () => ({ ok: true, summary: 'stub' }),
    });
    expect(trace.finalStatus).toBe('FAILED');
    expect(trace.lifecycleStates.DELIVERY_APPROVED).toBe(false);
    expect(trace.lifecycleStates.TASK_COMPLETED).toBe(false);
  });

  it('EduCore regression: catches undeclared runtime deps, misplaced devDependencies, alias @/lib resolution, jest in test vs runtime, and ESM/CJS mismatch', () => {
    const projectDir = makeTempProject('minato-educore-', {
      'package.json': JSON.stringify(
        {
          name: 'educore',
          version: '1.0.0',
          type: 'module',
          scripts: {
            test: 'jest',
          },
          dependencies: {
            express: '^4.19.2',
          },
          devDependencies: {
            cors: '^2.8.5', // misplaced: used in runtime server
          },
        },
        null,
        2
      ),
      'tsconfig.json': JSON.stringify(
        {
          compilerOptions: {
            baseUrl: '.',
            paths: {
              '@/*': ['src/*'],
            },
          },
        },
        null,
        2
      ),
      'src/lib/db.ts': `export function connectDb() { return { connected: true }; }\n`,
      'src/server.ts': `
import express from 'express';
import bcrypt from 'bcrypt';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import session from 'express-session';
import axios from 'axios';
import axiosRetry from 'axios-retry';
import { connectDb } from '@/lib/db';
import { missingHelper } from '@/lib/missing';

const app = express();
app.use(helmet());
app.use(cors());
app.use(morgan('dev'));
app.use(session({ secret: 'placeholder-not-real', resave: false, saveUninitialized: false }));
axiosRetry(axios, { retries: 2 });
app.get('/api/courses', async (_req, res) => {
  await bcrypt.hash('x', 4);
  res.json({ db: connectDb(), helper: missingHelper() });
});
export default app;
`,
      'src/legacyHelper.js': `const path = require('path');\nmodule.exports = { join: path.join };\n`,
      'tests/courses.test.ts': `import { describe, expect, it } from 'jest';\ndescribe('courses', () => { it('ok', () => expect(1).toBe(1)); });\n`,
    });

    const inv = runProjectIntegrityInventory(projectDir);
    expect(inv.ok).toBe(false);

    // @/lib/db resolved as internal alias (NEVER as npm package!)
    expect(inv.internalAliasesUsed).toContain('@/lib/db');
    expect(inv.undeclaredDependencies).not.toContain('@');
    expect(inv.undeclaredDependencies).not.toContain('@/lib');
    expect(inv.undeclaredDependencies).not.toContain('@/lib/db');

    // @/lib/missing caught as MISSING_INTERNAL_MODULE
    const missingAliasIssue = inv.brokenInternalImports.find((i) => i.specifier === '@/lib/missing');
    expect(missingAliasIssue).toBeDefined();
    expect(missingAliasIssue?.code).toBe('MISSING_INTERNAL_MODULE');

    // Undeclared EduCore dependencies caught accurately
    expect(inv.undeclaredDependencies).toEqual(
      expect.arrayContaining(['bcrypt', 'helmet', 'morgan', 'express-session', 'axios', 'axios-retry', 'jest'])
    );

    // jest is expected in devDependencies, runtime pkgs in dependencies
    const jestEntry = inv.dependencies.find((d) => d.packageName === 'jest');
    expect(jestEntry?.expectedSection).toBe('devDependencies');
    const bcryptEntry = inv.dependencies.find((d) => d.packageName === 'bcrypt');
    expect(bcryptEntry?.expectedSection).toBe('dependencies');

    // cors is misplaced in devDependencies
    expect(inv.wrongSectionDependencies).toContain('cors');

    // ESM vs CommonJS mismatch caught in src/legacyHelper.js under "type": "module"
    expect(inv.issues.some((i) => i.code === 'MODULE_SYSTEM_MISMATCH' && i.file === 'src/legacyHelper.js')).toBe(true);

    // verifyCrossModuleCompatibility also resolves aliases instead of silently ignoring @/lib/*
    const cross = verifyCrossModuleCompatibility(projectDir, ['src/server.ts']);
    expect(cross.ok).toBe(false);
    expect(cross.issues.some((i) => i.importSpecifier === '@/lib/missing')).toBe(true);
    expect(cross.issues.some((i) => i.importSpecifier === '@/lib/db')).toBe(false);
  });

  it('flags unconfigured @/lib alias as ALIAS_UNCONFIGURED instead of treating it as an npm package', () => {
    const projectDir = makeTempProject('minato-alias-unconf-', {
      'package.json': JSON.stringify({ name: 'no-alias-cfg', dependencies: {} }, null, 2),
      'src/index.ts': `import { helper } from '@/lib/helper';\nexport const out = helper();\n`,
    });

    const inv = runProjectIntegrityInventory(projectDir);
    expect(inv.ok).toBe(false);
    expect(inv.issues.some((i) => i.code === 'ALIAS_UNCONFIGURED' && i.specifier === '@/lib/helper')).toBe(true);
    expect(inv.undeclaredDependencies).not.toContain('@/lib');
    expect(inv.undeclaredDependencies).not.toContain('@');
  });

  it('completes the full repair cycle: after fixing missing deps, broken imports, and ESM mismatch, layered validation passes honestly with NOT_RUN for unexecuted runtime checks', async () => {
    const projectDir = makeTempProject('minato-repaired-', {
      'package.json': JSON.stringify(
        {
          name: 'educore-fixed',
          version: '1.0.0',
          type: 'module',
          dependencies: {
            express: '^4.19.2',
            cors: '^2.8.5',
            zod: '^3.23.0',
          },
          devDependencies: {
            vitest: '^2.0.0',
          },
        },
        null,
        2
      ),
      'tsconfig.json': JSON.stringify(
        {
          compilerOptions: {
            baseUrl: '.',
            paths: { '@/*': ['src/*'] },
          },
        },
        null,
        2
      ),
      'src/lib/validation.ts': `import { z } from 'zod';\nexport const CourseSchema = z.object({ title: z.string().min(1) });\n`,
      'src/server.ts': `
import dns from 'node:dns';
import express from 'express';
import cors from 'cors';
import { CourseSchema } from '@/lib/validation';

const app = express();
app.use(cors());
app.post('/api/courses', (req, res) => {
  const parsed = CourseSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error);
  res.json({ ok: true, dns: typeof dns.lookup });
});
export default app;
`,
    });

    const inv = runProjectIntegrityInventory(projectDir);
    expect(inv.ok).toBe(true);
    expect(inv.criticalCount).toBe(0);
    expect(inv.undeclaredDependencies).toEqual([]);
    expect(inv.wrongSectionDependencies).toEqual([]);
    expect(inv.builtinModulesUsed).toContain('node:dns');
    expect(inv.internalAliasesUsed).toContain('@/lib/validation');

    // Strict integrity contract: with only build & unitTests run, unexecuted required stages
    // (E_TYPESCRIPT, I_HTTP_TESTS, K_FUNCTIONAL_MODULES) MUST block completion honestly.
    const layeredIncomplete = runLayeredValidation({
      projectPath: projectDir,
      inventory: inv,
      build: { executed: true, ok: true, summary: 'Build verificado' },
      unitTests: { executed: true, ok: true, summary: 'Tests unitarios aprobados' },
    });
    expect(layeredIncomplete.canDeclareCompleted).toBe(false);
    expect(layeredIncomplete.overallStatus).toBe('INCOMPLETE');
    expect(layeredIncomplete.missingRequiredStages).toEqual(
      expect.arrayContaining(['E_TYPESCRIPT', 'I_HTTP_TESTS', 'K_FUNCTIONAL_MODULES'])
    );
    expect(layeredIncomplete.stages.find((s) => s.id === 'I_HTTP_TESTS')?.status).toBe('NOT_RUN');

    // Once all required stages are actually verified and passing, completion is approved.
    const layered = runLayeredValidation({
      projectPath: projectDir,
      inventory: inv,
      typecheck: { executed: true, ok: true, summary: 'TypeScript verificado sin errores' },
      build: { executed: true, ok: true, summary: 'Build verificado' },
      unitTests: { executed: true, ok: true, summary: 'Tests unitarios aprobados' },
      httpTests: { executed: true, ok: true, summary: 'Endpoint POST /api/courses verificado' },
      functionalModules: { executed: true, ok: true, summary: 'Módulos backend verificados' },
    });
    expect(layered.canDeclareCompleted).toBe(true);
    expect(layered.overallStatus).toBe('PASSED');
    expect(layered.stages.find((s) => s.id === 'A_STRUCTURAL')?.status).toBe('PASS');
    expect(layered.stages.find((s) => s.id === 'B_IMPORTS')?.status).toBe('PASS');
    expect(layered.stages.find((s) => s.id === 'C_DEPENDENCIES')?.status).toBe('PASS');
    expect(layered.stages.find((s) => s.id === 'D_SYNTAX')?.status).toBe('PASS');
    expect(layered.stages.find((s) => s.id === 'E_TYPESCRIPT')?.status).toBe('PASS');
    expect(layered.stages.find((s) => s.id === 'I_HTTP_TESTS')?.status).toBe('PASS');
    expect(layered.stages.find((s) => s.id === 'K_FUNCTIONAL_MODULES')?.status).toBe('PASS');

    const authority = new TechnicalAuthority({
      rootPath: projectDir,
      language: 'TypeScript',
      technologies: ['TypeScript', 'Express', 'Zod'],
      frameworks: [{ name: 'Express', version: '^4.19.2' }],
      directoryStructure: ['src/'],
      entryPoint: 'src/server.ts',
      backendStructure: 'src/',
      persistence: 'none',
      apiContracts: ['POST /api/courses'],
      packageManager: 'npm',
      lockfile: 'package-lock.json',
      authorizedDependencies: { express: '^4.19.2', cors: '^2.8.5', zod: '^3.23.0' },
      authorizedDevDependencies: { vitest: '^2.0.0' },
      moduleContracts: [{ modulePath: 'src/lib/validation.ts', exports: ['CourseSchema'] }],
      conventions: [],
      securityConstraints: [],
      functionalGoals: ['EduCore API'],
      acceptanceCriteria: ['All critical stages PASS'],
      approvedDecisions: [],
    });

    const pipeline = new CoordinatedEngineeringPipeline({ consensus: new ConsensusEngine() });
    const trace = await pipeline.run({
      projectPath: projectDir,
      goal: 'Entregar EduCore corregido',
      authority,
      layeredValidation: layered,
      tasks: [
        {
          taskId: 'educore-fix-1',
          agentId: 'agent-backend-developer',
          agentRole: 'backend_developer',
          authorizedPaths: ['src/server.ts', 'src/lib/validation.ts'],
          expectsCodeArtifacts: true,
          agentReportedComplete: true,
          deliveredFiles: ['src/server.ts', 'src/lib/validation.ts'],
          rootPath: projectDir,
        },
      ],
      stagedPatches: [],
      buildCheck: () => ({ ok: true, summary: 'Build verificado' }),
      testCheck: () => ({ ok: true, summary: 'Tests aprobados' }),
    });

    expect(trace.finalStatus).toBe('DELIVERY_APPROVED');
    expect(trace.lifecycleStates.INTEGRATION_COMPLETED).toBe(true);
    expect(trace.lifecycleStates.DELIVERY_APPROVED).toBe(true);
  });
});
