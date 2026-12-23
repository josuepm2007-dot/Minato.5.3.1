import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { redactSecrets } from '../cryptoVault.ts';
import {
  resolveBackupGatewayConfig,
  type BackupGatewayConfig,
} from './gatewayConfig.ts';
import {
  GitHubArtifactStore,
  LocalCasArtifactStore,
  buildProjectManifestSync,
  verifyDirectoryAgainstManifest,
} from './projectArtifactStore.ts';

const execFileAsync = promisify(execFile);

// Minimal valid 1x1 PNG (67 bytes) to verify binary asset backup & SHA-256 recovery
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

export interface E2EStepResult {
  step: string;
  label: string;
  status: 'ok' | 'failed' | 'skipped' | 'blocked_by_design';
  detail: string;
  durationMs?: number;
}

export interface BackupE2ETestResult {
  ok: boolean;
  testProjectId: string;
  executedAt: string;
  remoteBasePath: string;
  v1: {
    versionId: string;
    fileCount: number;
    treeHash: string;
  } | null;
  v2: {
    versionId: string;
    fileCount: number;
    treeHash: string;
  } | null;
  restoredV2Match: boolean;
  restoredV1Match: boolean;
  restoredExecutionOutput: string | null;
  restoredExecutionOk: boolean;
  localWipedSimulated: boolean;
  cleanup: {
    localTempCleaned: boolean;
    remoteCleanupStatus: 'manual_required' | 'not_needed';
    remotePath: string;
    note: string;
  };
  steps: E2EStepResult[];
}

function safeErr(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 320);
}

/**
 * Executes a REAL end-to-end backup and disaster-recovery test against the
 * configured Cloudflare Backup Gateway and private GitHub repository using an
 * isolated temporary project directory and temporary LocalCasArtifactStore.
 *
 * Guarantees:
 * - Never reads, modifies, overwrites, or deletes any real MINATO project.
 * - Never exposes, logs, or stores any token or credential.
 * - Verifies nested folders, text source files, JSON config, binary PNG asset,
 *   multi-version history (v1 and v2), complete local loss simulation, restore of
 *   v2 and rollback restore of v1, full SHA-256 + treeHash match, and actual
 *   execution of the restored project code via Node.js.
 */
export async function runRealBackupRecoveryE2ETest(params: {
  ownerUid: string;
  getToken: (uid: string) => string | undefined | Promise<string | undefined>;
  config?: BackupGatewayConfig;
  fetchFn?: typeof fetch;
}): Promise<BackupE2ETestResult> {
  const config = params.config || resolveBackupGatewayConfig();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = crypto.randomBytes(4).toString('hex');
  const testProjectId = `_e2e_backup_test_${stamp}_${rand}`;
  const executedAt = new Date().toISOString();
  const remoteBasePath = `minato-backups/${config.sharedNamespace}/${testProjectId}`;
  const steps: E2EStepResult[] = [];

  const result: BackupE2ETestResult = {
    ok: false,
    testProjectId,
    executedAt,
    remoteBasePath,
    v1: null,
    v2: null,
    restoredV2Match: false,
    restoredV1Match: false,
    restoredExecutionOutput: null,
    restoredExecutionOk: false,
    localWipedSimulated: false,
    cleanup: {
      localTempCleaned: false,
      remoteCleanupStatus: 'not_needed',
      remotePath: remoteBasePath,
      note: 'No se subieron archivos remotos.',
    },
    steps,
  };

  if (config.mode !== 'gateway' || !config.gatewayUrl) {
    steps.push({
      step: 'config',
      label: 'Configuración del gateway',
      status: 'failed',
      detail: 'El backend no está configurado en modo Cloudflare Backup Gateway.',
    });
    return result;
  }

  const activeToken = (await params.getToken(params.ownerUid))?.trim();
  if (!activeToken) {
    steps.push({
      step: 'auth',
      label: 'Firebase ID Token activo',
      status: 'failed',
      detail: 'FIREBASE_TOKEN_UNAVAILABLE: No hay Firebase ID Token vigente en memoria para este usuario.',
    });
    return result;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-backup-e2e-'));
  const sourceDir = path.join(tempRoot, 'source-project');
  const casRoot = path.join(tempRoot, 'cas-data');
  const restoreV2Dir = path.join(tempRoot, 'restored-v2');
  const restoreV1Dir = path.join(tempRoot, 'restored-v1');

  const localCas = new LocalCasArtifactStore(casRoot, { isEphemeral: true });
  const remoteStore = new GitHubArtifactStore({
    repo: config.repo,
    branch: config.branch,
    gatewayUrl: config.gatewayUrl,
    sharedNamespace: config.sharedNamespace,
    authTokenProvider: () => activeToken,
    fetchFn: params.fetchFn,
  });

  try {
    // 1. Create isolated test project with nested folders, config, README, and binary PNG asset
    const t1 = Date.now();
    fs.mkdirSync(path.join(sourceDir, 'src', 'utils'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'config'), { recursive: true });

    fs.writeFileSync(
      path.join(sourceDir, 'package.json'),
      JSON.stringify({ name: 'minato-e2e-probe', version: '1.0.0', type: 'module' }, null, 2),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(sourceDir, 'README.md'),
      `# MINATO Backup E2E Test\nProject ID: ${testProjectId}\nCreated: ${executedAt}\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(sourceDir, 'config', 'settings.json'),
      JSON.stringify({ mode: 'v1', checksumEnabled: true }, null, 2),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(sourceDir, 'src', 'utils', 'math.mjs'),
      `export function compute(a, b) {\n  return a + b;\n}\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(sourceDir, 'src', 'index.mjs'),
      `import { compute } from './utils/math.mjs';\nconsole.log(JSON.stringify({ version: 'v1', result: compute(20, 22) }));\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(sourceDir, 'assets', 'pixel.png'),
      Buffer.from(SAMPLE_PNG_BASE64, 'base64')
    );

    const v1Manifest = buildProjectManifestSync(sourceDir, {
      projectId: testProjectId,
      ownerUid: params.ownerUid,
      versionId: 'v1-e2e',
      versionNumber: 1,
      label: 'E2E v1 inicial',
      summary: 'Proyecto de prueba con subcarpetas, código, JSON y binario PNG',
      actorName: 'E2E Verifier',
      trigger: 'manual',
    });
    const casV1 = localCas.putManifestAndFilesSync(params.ownerUid, v1Manifest, sourceDir);
    if (!casV1.ok || !casV1.verified) {
      throw new Error(`LocalCAS v1 falló: ${casV1.error || 'verificación fallida'}`);
    }
    result.v1 = {
      versionId: v1Manifest.versionId,
      fileCount: v1Manifest.fileCount,
      treeHash: v1Manifest.treeHash,
    };
    steps.push({
      step: 'create_v1',
      label: 'Crear proyecto temporal y snapshot v1',
      status: 'ok',
      detail: `${v1Manifest.fileCount} archivos (${v1Manifest.totalBytes} bytes, incluye PNG binario y subcarpetas).`,
      durationMs: Date.now() - t1,
    });

    // 2. Upload v1 to GitHub private repo via Cloudflare Gateway
    const t2 = Date.now();
    const putV1 = await remoteStore.putManifestAndFiles(params.ownerUid, v1Manifest, sourceDir);
    if (!putV1.ok || !putV1.verified) {
      steps.push({
        step: 'backup_v1',
        label: 'Respaldar v1 en GitHub privado',
        status: 'failed',
        detail: putV1.error || 'Falló la subida/verificación de v1.',
        durationMs: Date.now() - t2,
      });
      return result;
    }
    result.cleanup = {
      localTempCleaned: false,
      remoteCleanupStatus: 'manual_required',
      remotePath: remoteBasePath,
      note: 'El gateway bloquea DELETE (HTTP 405). Elimina manualmente esta carpeta temporal en GitHub si deseas limpiar _e2e_backup_test_*.',
    };
    steps.push({
      step: 'backup_v1',
      label: 'Respaldar v1 en GitHub privado',
      status: 'ok',
      detail: `Subido y verificado (${putV1.storedBlobs} archivos, treeHash ${v1Manifest.treeHash.slice(0, 12)}…).`,
      durationMs: Date.now() - t2,
    });

    // 3. Modify files & add new subfolder file -> create & backup v2
    const t3 = Date.now();
    fs.mkdirSync(path.join(sourceDir, 'src', 'features'), { recursive: true });
    fs.writeFileSync(
      path.join(sourceDir, 'src', 'utils', 'math.mjs'),
      `export function compute(a, b) {\n  return (a + b) * 2;\n}\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(sourceDir, 'src', 'features', 'tag.mjs'),
      `export const TAG = 'recovered-v2-verified';\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(sourceDir, 'src', 'index.mjs'),
      `import { compute } from './utils/math.mjs';\nimport { TAG } from './features/tag.mjs';\nconsole.log(JSON.stringify({ version: 'v2', tag: TAG, result: compute(20, 22) }));\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(sourceDir, 'config', 'settings.json'),
      JSON.stringify({ mode: 'v2', checksumEnabled: true, modified: true }, null, 2),
      'utf-8'
    );

    const v2Manifest = buildProjectManifestSync(sourceDir, {
      projectId: testProjectId,
      ownerUid: params.ownerUid,
      versionId: 'v2-e2e',
      versionNumber: 2,
      label: 'E2E v2 modificado',
      summary: 'Actualización con archivos modificados y nueva subcarpeta src/features/',
      actorName: 'E2E Verifier',
      trigger: 'file_edit',
    });
    localCas.putManifestAndFilesSync(params.ownerUid, v2Manifest, sourceDir);
    const putV2 = await remoteStore.putManifestAndFiles(params.ownerUid, v2Manifest, sourceDir);
    if (!putV2.ok || !putV2.verified) {
      steps.push({
        step: 'backup_v2',
        label: 'Modificar archivos y respaldar v2',
        status: 'failed',
        detail: putV2.error || 'Falló la subida/verificación de v2.',
        durationMs: Date.now() - t3,
      });
      return result;
    }
    result.v2 = {
      versionId: v2Manifest.versionId,
      fileCount: v2Manifest.fileCount,
      treeHash: v2Manifest.treeHash,
    };
    steps.push({
      step: 'backup_v2',
      label: 'Modificar archivos y respaldar v2',
      status: 'ok',
      detail: `Subido y verificado (${v2Manifest.fileCount} archivos, treeHash ${v2Manifest.treeHash.slice(0, 12)}…).`,
      durationMs: Date.now() - t3,
    });

    // 4. Verify remote listing contains BOTH v1 and v2
    const t4 = Date.now();
    const remoteVersions = await remoteStore.listProjectVersions(params.ownerUid, testProjectId);
    const foundIds = remoteVersions.map((m) => m.versionId);
    if (!foundIds.includes('v1-e2e') || !foundIds.includes('v2-e2e')) {
      steps.push({
        step: 'verify_remote_list',
        label: 'Comprobar versiones en GitHub privado',
        status: 'failed',
        detail: `Versiones esperadas [v1-e2e, v2-e2e], encontradas [${foundIds.join(', ')}].`,
        durationMs: Date.now() - t4,
      });
      return result;
    }
    steps.push({
      step: 'verify_remote_list',
      label: 'Comprobar versiones en GitHub privado',
      status: 'ok',
      detail: `Versiones remotas confirmadas: ${foundIds.join(', ')}.`,
      durationMs: Date.now() - t4,
    });

    // 5. Simulate TOTAL loss of local source AND local CAS cache (only inside os.tmpdir()!)
    const t5 = Date.now();
    fs.rmSync(sourceDir, { recursive: true, force: true });
    fs.rmSync(casRoot, { recursive: true, force: true });
    if (fs.existsSync(sourceDir) || fs.existsSync(casRoot)) {
      throw new Error('No se pudo simular la pérdida de las carpetas temporales locales.');
    }
    result.localWipedSimulated = true;
    steps.push({
      step: 'simulate_loss',
      label: 'Simular pérdida total local (fuente + CAS)',
      status: 'ok',
      detail: 'Carpetas temporales de código fuente y CAS eliminadas por completo.',
      durationMs: Date.now() - t5,
    });

    // 6. Restore v2 directly from GitHub into brand-new empty directory and verify SHA-256 + treeHash
    const t6 = Date.now();
    const resV2 = await remoteStore.restoreVersionToDir(
      params.ownerUid,
      testProjectId,
      'v2-e2e',
      restoreV2Dir,
      { allowOverwriteNewer: true }
    );
    const checkV2 = verifyDirectoryAgainstManifest(restoreV2Dir, v2Manifest);
    result.restoredV2Match = Boolean(resV2.ok && checkV2.ok);
    if (!result.restoredV2Match) {
      steps.push({
        step: 'restore_v2',
        label: 'Restaurar v2 desde GitHub y verificar SHA-256',
        status: 'failed',
        detail: `${resV2.detail} | ${checkV2.detail}`,
        durationMs: Date.now() - t6,
      });
      return result;
    }
    steps.push({
      step: 'restore_v2',
      label: 'Restaurar v2 desde GitHub y verificar SHA-256',
      status: 'ok',
      detail: `${checkV2.checkedFiles} archivos restaurados, PNG intacto y treeHash coincidente (${checkV2.actualTreeHash.slice(0, 12)}…).`,
      durationMs: Date.now() - t6,
    });

    // 7. Restore PREVIOUS version v1 into a separate empty directory to prove rollback recovery
    const t7 = Date.now();
    const resV1 = await remoteStore.restoreVersionToDir(
      params.ownerUid,
      testProjectId,
      'v1-e2e',
      restoreV1Dir,
      { allowOverwriteNewer: true }
    );
    const checkV1 = verifyDirectoryAgainstManifest(restoreV1Dir, v1Manifest);
    result.restoredV1Match = Boolean(resV1.ok && checkV1.ok);
    if (!result.restoredV1Match) {
      steps.push({
        step: 'restore_v1',
        label: 'Restaurar versión anterior (v1) y verificar SHA-256',
        status: 'failed',
        detail: `${resV1.detail} | ${checkV1.detail}`,
        durationMs: Date.now() - t7,
      });
      return result;
    }
    steps.push({
      step: 'restore_v1',
      label: 'Restaurar versión anterior (v1) y verificar SHA-256',
      status: 'ok',
      detail: `${checkV1.checkedFiles} archivos restaurados a v1 y treeHash coincidente (${checkV1.actualTreeHash.slice(0, 12)}…).`,
      durationMs: Date.now() - t7,
    });

    // 8. Actually execute the restored v2 project code with Node.js
    const t8 = Date.now();
    try {
      const { stdout } = await execFileAsync(process.execPath, [path.join(restoreV2Dir, 'src', 'index.mjs')], {
        timeout: 5_000,
      });
      const trimmed = stdout.trim();
      const parsed = JSON.parse(trimmed) as { version?: string; tag?: string; result?: number };
      result.restoredExecutionOutput = trimmed;
      result.restoredExecutionOk =
        parsed.version === 'v2' &&
        parsed.tag === 'recovered-v2-verified' &&
        parsed.result === 84;
      steps.push({
        step: 'execute_restored',
        label: 'Ejecutar proyecto restaurado (Node.js)',
        status: result.restoredExecutionOk ? 'ok' : 'failed',
        detail: `Salida real: ${trimmed}`,
        durationMs: Date.now() - t8,
      });
    } catch (err) {
      steps.push({
        step: 'execute_restored',
        label: 'Ejecutar proyecto restaurado (Node.js)',
        status: 'failed',
        detail: `Falló la ejecución del proyecto restaurado: ${safeErr(err)}`,
        durationMs: Date.now() - t8,
      });
      return result;
    }

    // 9. Document manual cleanup (DELETE forbidden by gateway)
    steps.push({
      step: 'cleanup_remote',
      label: 'Limpieza remota (DELETE)',
      status: 'blocked_by_design',
      detail: `No intentada: el gateway bloquea DELETE (HTTP 405). Carpeta temporal en GitHub: ${remoteBasePath}`,
    });

    result.ok = result.restoredV2Match && result.restoredV1Match && result.restoredExecutionOk;
    return result;
  } catch (err) {
    steps.push({
      step: 'unexpected',
      label: 'Error durante la prueba E2E',
      status: 'failed',
      detail: safeErr(err),
    });
    return result;
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      result.cleanup.localTempCleaned = !fs.existsSync(tempRoot);
    } catch {
      result.cleanup.localTempCleaned = false;
    }
  }
}
