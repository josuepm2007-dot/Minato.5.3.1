import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  classifyProjectCreationMode,
  inferProjectBlueprint,
  PROJECT_LIFECYCLE_LABELS,
} from '../server/orchestrator/projectBlueprint.ts';
import {
  classifyDetailedAiError,
  computeKeyId,
  EXHAUSTED_FULL_BANNER,
  getKeyStatusLabelEs,
  KeyPoolManager,
  NO_KEYS_FOR_MODEL_MESSAGE,
} from '../server/resilience/keyEngine.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import type { ProviderConfig } from '../server/types.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('MINATO v5.1.0 — Blueprint e inferencia automática de proyectos', () => {
  it('infiere TechNova / E-commerce / Tienda virtual para prompt de tienda de tecnología', () => {
    const bp = inferProjectBlueprint('Crea una tienda virtual de tecnología con carrito de compras');
    expect(bp.name).toBe('TechNova');
    expect(bp.displayType).toBe('E-commerce');
    expect(bp.templateLabel).toBe('Tienda virtual');
    expect(bp.projectType).toBe('web');
    expect(bp.creationMode).toBe('new_project');
    expect(bp.techStack.length).toBeGreaterThan(0);
    expect(bp.customInstructions).toContain('tienda virtual de tecnología');
    expect(bp.initialStatus).toBe('Nuevo');
  });

  it('evita colisión de nombres cuando ya existe TechNova en Proyectos', () => {
    const bp = inferProjectBlueprint('Crea una tienda virtual de tecnología con carrito de compras', {
      existingProjectNames: ['TechNova'],
    });
    expect(bp.name).not.toBe('TechNova');
    expect(bp.slug.length).toBeGreaterThan(0);
  });

  it('clasifica correctamente API REST, Videojuego y Full Stack', () => {
    const apiBp = inferProjectBlueprint('Desarrolla una API REST de inventario con Node.js y Express');
    expect(apiBp.displayType).toBe('API REST');
    expect(apiBp.projectType).toBe('api');

    const gameBp = inferProjectBlueprint('Crea un videojuego arcade espacial con Three.js');
    expect(gameBp.displayType).toBe('Videojuego');
    expect(gameBp.projectType).toBe('web');
    expect(gameBp.techStack).toContain('Three.js');

    const fsBp = inferProjectBlueprint('Construye un sistema empresarial Full Stack con PostgreSQL y React');
    expect(fsBp.displayType).toBe('Full Stack');
    expect(fsBp.projectType).toBe('fullstack');
    expect(fsBp.techStack).toContain('PostgreSQL');
    expect(fsBp.techStack).toContain('React');
  });

  it('diferencia crear nuevo proyecto vs continuar, modificar y reparar', () => {
    expect(
      classifyProjectCreationMode('Crea una tienda virtual de ropa', {
        isNewStandaloneCreation: true,
      })
    ).toBe('new_project');
    expect(
      classifyProjectCreationMode('Continúa trabajando en este proyecto y añade pagos', {
        hasExplicitProjectPath: true,
      })
    ).toBe('continue_project');
    expect(
      classifyProjectCreationMode('Modifica el encabezado del proyecto actual', {
        hasExplicitProjectPath: true,
      })
    ).toBe('modify_project');
    expect(
      classifyProjectCreationMode('Repara el error de compilación en Login.tsx', {
        isRepairInstruction: true,
      })
    ).toBe('repair_project');
  });

  it('registra proyectos creados desde blueprint en WorkspaceManager sin pisar proyectos existentes', () => {
    const root = makeTempDir('minato-v510-ws-');
    const ws = new WorkspaceManager(root);
    const existing = ws.createStructuredProject(
      { name: 'ProyectoExistente', projectType: 'web', description: 'No tocar' },
      'user-1'
    );

    const bp = inferProjectBlueprint('Crea una tienda virtual de tecnología con carrito de compras', {
      existingProjectNames: ws.listProjectRecords('user-1').map((p) => p.name),
    });
    const created = ws.createStructuredProject(
      {
        name: bp.name,
        description: bp.description,
        goal: bp.goal,
        projectType: bp.projectType,
        techStack: bp.techStack,
        customInstructions: bp.customInstructions,
      },
      'user-1'
    );

    const list = ws.listProjectRecords('user-1');
    expect(list.some((p) => p.projectId === existing.projectId)).toBe(true);
    expect(list.some((p) => p.projectId === created.projectId)).toBe(true);
    expect(created.path).not.toBe(existing.path);
    expect(created.name).toBe('TechNova');
    expect(PROJECT_LIFECYCLE_LABELS.CREANDO_PROYECTO).toBe('CREANDO PROYECTO');
    expect(PROJECT_LIFECYCLE_LABELS.COMPLETADO).toBe('COMPLETADO');
  });
});

describe('MINATO v5.1.0 — Inteligencia real de claves, modelos y agotamiento', () => {
  const sampleCfg: ProviderConfig = {
    type: 'openai_compatible',
    url: 'https://api.example.com/v1',
    model: 'model-a',
    key: 'sk-test-alpha-111111111111',
    backupKeys: [
      {
        label: 'Respaldo B',
        key: 'sk-test-beta-222222222222',
        enabled: true,
        priority: 2,
        weight: 1,
      },
    ],
    enabled: true,
    priority: 1,
  };

  it('mapea etiquetas en español exactas y banner de 100% agotada', () => {
    expect(getKeyStatusLabelEs('available')).toBe('DISPONIBLE');
    expect(getKeyStatusLabelEs('in_use')).toBe('EN USO');
    expect(getKeyStatusLabelEs('rate_limited')).toBe('LIMITADA');
    expect(getKeyStatusLabelEs('quota_exhausted')).toBe('CUOTA AGOTADA');
    expect(getKeyStatusLabelEs('invalid_key')).toBe('CLAVE INVÁLIDA');
    expect(getKeyStatusLabelEs('service_unavailable')).toBe('NO DISPONIBLE');
    expect(getKeyStatusLabelEs('unknown')).toBe('DESCONOCIDA');
    expect(EXHAUSTED_FULL_BANNER).toBe('100% AGOTADA — NO DISPONIBLE PARA USO');
    expect(NO_KEYS_FOR_MODEL_MESSAGE).toBe('No hay claves disponibles para este modelo actualmente.');
  });

  it('distingue 401, 403 permisos vs facturación, 404/410 modelo, 429 rate limit vs cuota por modelo y 503', () => {
    expect(classifyDetailedAiError('Unauthorized', 401).scope).toBe('global_key');
    expect(classifyDetailedAiError('Unauthorized', 401).keyAction).toBe('invalid_key');

    const billing403 = classifyDetailedAiError('insufficient_quota billing page', 403);
    expect(billing403.keyAction).toBe('quota_exhausted');
    expect(billing403.scope).toBe('global_key');

    const model403 = classifyDetailedAiError('You are not allowed to use model gpt-secret', 403);
    expect(model403.keyAction).toBe('model_only');
    expect(model403.scope).toBe('model_only');

    const gone410 = classifyDetailedAiError('endpoint retired', 410);
    expect(gone410.keyAction).toBe('model_only');
    expect(gone410.scope).toBe('model_only');

    const dailyModel429 = classifyDetailedAiError(
      'Rate limit reached for model llama-3 on tokens per day (TPD)',
      429
    );
    expect(dailyModel429.keyAction).toBe('quota_exhausted');
    expect(dailyModel429.scope).toBe('model_only');

    const temp429 = classifyDetailedAiError('Too many requests', 429, { 'retry-after': '5' });
    expect(temp429.keyAction).toBe('rate_limited');
  });

  it('aisla agotamiento por modelo sin envenenar la clave para otros modelos', () => {
    const dir = makeTempDir('minato-v510-pool-model-');
    const pool = new KeyPoolManager(dir);
    pool.syncProviderKeys('TestProv', sampleCfg);
    const k1 = computeKeyId(sampleCfg.key);

    pool.releaseLease('TestProv', k1, {
      ok: false,
      latencyMs: 120,
      httpStatus: 429,
      modelId: 'model-a',
      error: new Error('Daily limit reached for model model-a tokens per day (TPD)'),
    });

    // Global key stays usable; model-a is blocked on k1; model-b remains available on k1!
    expect(pool.getKeyHealth('TestProv', k1)?.status).toBe('available');
    const leaseModelA = pool.selectAndAcquireKey('TestProv', sampleCfg, { modelId: 'model-a' });
    expect(leaseModelA?.keyId).not.toBe(k1); // rotates cleanly to backup key B!
    if (leaseModelA) pool.releaseLease('TestProv', leaseModelA.keyId, { ok: true, latencyMs: 50, modelId: 'model-a' });

    const leaseModelB = pool.selectAndAcquireKey('TestProv', sampleCfg, {
      preferKeyId: k1,
      modelId: 'model-b',
    });
    expect(leaseModelB?.keyId).toBe(k1);
    if (leaseModelB) pool.releaseLease('TestProv', k1, { ok: true, latencyMs: 45, modelId: 'model-b' });

    const states = pool.getKeyModelStates('TestProv', k1);
    expect(states.find((s) => s.modelId === 'model-a')?.status).toBe('quota_exhausted');
    expect(states.find((s) => s.modelId === 'model-b')?.status).toBe('available');
  });

  it('404/410 de modelo nunca invalida la clave global', () => {
    const dir = makeTempDir('minato-v510-pool-404-');
    const pool = new KeyPoolManager(dir);
    pool.syncProviderKeys('TestProv', sampleCfg);
    const k1 = computeKeyId(sampleCfg.key);

    pool.releaseLease('TestProv', k1, {
      ok: false,
      latencyMs: 80,
      httpStatus: 404,
      modelId: 'dead-model',
      error: new Error('model_not_found'),
    });

    expect(pool.getKeyHealth('TestProv', k1)?.status).toBe('available');
    expect(pool.hasHealthyKeyForModel('TestProv', sampleCfg, 'dead-model')).toBe(true); // backup key still untouched
    expect(pool.hasHealthyKeyForModel('TestProv', sampleCfg, 'live-model')).toBe(true);
    const k1States = pool.getKeyModelStates('TestProv', k1);
    expect(k1States.find((s) => s.modelId === 'dead-model')?.scope).toBe('model_only');
  });

  it('marca cuota dura global como 100% agotada, NO la reactiva solo por tiempo, y persiste sin exponer la clave raw', () => {
    const dir = makeTempDir('minato-v510-pool-hard-');
    const pool = new KeyPoolManager(dir);
    pool.syncProviderKeys('TestProv', sampleCfg);
    const k1 = computeKeyId(sampleCfg.key);
    const k2 = computeKeyId(sampleCfg.backupKeys![0].key);

    pool.releaseLease('TestProv', k1, {
      ok: false,
      latencyMs: 90,
      httpStatus: 402,
      error: new Error('insufficient_quota balance is insufficient'),
    });
    pool.releaseLease('TestProv', k2, {
      ok: false,
      latencyMs: 90,
      httpStatus: 401,
      error: new Error('invalid_api_key'),
    });

    // Even far in the future, hard quota_exhausted and invalid_key MUST NOT auto-recover solely from time!
    pool.reconcileRecoveredKeys(Date.now() + 365 * 24 * 3_600_000);
    expect(pool.getKeyHealth('TestProv', k1)?.status).toBe('quota_exhausted');
    expect(pool.getKeyHealth('TestProv', k2)?.status).toBe('invalid_key');
    expect(pool.selectAndAcquireKey('TestProv', sampleCfg, { modelId: 'model-a' })).toBeNull();

    const overview = pool.buildOverviewSnapshot([{ name: 'TestProv', cfg: sampleCfg }]);
    const provSnap = overview.providers[0];
    expect(provSnap.allKeysExhausted).toBe(true);
    const k1Snap = provSnap.keys.find((k) => k.keyId === k1);
    expect(k1Snap?.isFullyExhausted).toBe(true);
    expect(k1Snap?.exhaustedBanner).toBe(EXHAUSTED_FULL_BANNER);
    expect(k1Snap?.statusLabelEs).toBe('CUOTA AGOTADA');

    // Persistence reload check + zero raw secret leakage
    const rawJson = fs.readFileSync(path.join(dir, 'key-pool-state.json'), 'utf-8');
    expect(rawJson).not.toContain('sk-test-alpha-111111111111');
    expect(rawJson).not.toContain('sk-test-beta-222222222222');

    const reloaded = new KeyPoolManager(dir);
    expect(reloaded.getKeyHealth('TestProv', k1)?.status).toBe('quota_exhausted');
    expect(reloaded.getKeyHealth('TestProv', k1)?.requiresManualReset).toBe(true);
    expect(reloaded.getKeyHealth('TestProv', k2)?.status).toBe('invalid_key');

    // Controlled manual reset restores availability
    reloaded.resetKeyVerification('TestProv', k1);
    expect(reloaded.getKeyHealth('TestProv', k1)?.status).toBe('available');
    expect(reloaded.getKeyHealth('TestProv', k1)?.isFullyExhausted).toBe(false);
  });
});
