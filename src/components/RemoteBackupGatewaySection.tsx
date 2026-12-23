import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  DatabaseBackup,
  FolderGit2,
  Loader2,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { auth } from '../firebase';
import { listUserProjects } from '../services/firestoreStore';
import { apiFetch, exchangeFirebaseIdToken, readJsonResponse } from '../utils/http';

interface GatewayConfigSnapshot {
  configured: boolean;
  gatewayUrl: string;
  repo: string;
  branch: string;
  sharedNamespace: string;
  mode: 'gateway' | 'direct_pat' | 'unconfigured';
  sources: {
    gatewayUrl: 'env' | 'default' | 'unset';
    repo: 'env' | 'default' | 'unset';
    branch: 'env' | 'default';
    sharedNamespace: 'env' | 'default';
  };
  deleteSupportedByGateway: false;
  firebaseSessionActive: boolean;
  firebaseEmailVerified: boolean;
  firebaseTokenCached: boolean;
}

interface PersistenceSummarySnapshot {
  remoteConfigured: boolean;
  remoteStateCode: string;
  pendingBackups: number;
  failedBackups: number;
  ephemeralContainerWarning: boolean;
  lastStoreError: string | null;
}

interface DiagnosticStep {
  id: string;
  label: string;
  status: 'ok' | 'failed' | 'skipped' | 'blocked_by_design';
  httpStatus: number | null;
  detail: string;
  durationMs?: number;
}

interface GatewayDiagnosticResult {
  ok: boolean;
  diagnosticId: string;
  executedAt: string;
  gatewayUrl: string;
  repo: string;
  branch: string;
  sharedNamespace: string;
  diagnosticPath: string | null;
  expectedSha256: string | null;
  actualSha256: string | null;
  sha256Match: boolean | null;
  repoPrivate: boolean | null;
  repoArchived: boolean | null;
  cleanup: {
    attempted: false;
    methodAllowed: false;
    status: 'not_needed' | 'manual_required';
    path: string | null;
    note: string;
  };
  steps: DiagnosticStep[];
}

interface E2EStepResult {
  step: string;
  label: string;
  status: 'ok' | 'failed' | 'skipped' | 'blocked_by_design';
  detail: string;
  durationMs?: number;
}

interface BackupE2ETestResult {
  ok: boolean;
  testProjectId: string;
  executedAt: string;
  remoteBasePath: string;
  v1: { versionId: string; fileCount: number; treeHash: string } | null;
  v2: { versionId: string; fileCount: number; treeHash: string } | null;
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

interface InitialRemoteSyncReport {
  ok: boolean;
  executedAt: string;
  ownerUid: string;
  dataRoot: string;
  remoteConfigured: boolean;
  dryRun: boolean;
  localProjectsFound: number;
  realProjectsFound: number;
  projectsBackedUp: number;
  projectsAlreadySynced: number;
  filesSynced: number;
  versionsBackedUp: string[];
  versionsAlreadyVerified: string[];
  skippedProjects: Array<{ projectId: string; name?: string; reason: string; detail: string }>;
  errors: Array<{ projectId: string; versionId?: string; message: string }>;
  remoteVerification: Array<{
    projectId: string;
    versionId: string;
    ok: boolean;
    status: string;
    checkedFiles: number;
    treeHash: string;
    detail: string;
  }>;
  systemStatus?: PersistenceSummarySnapshot;
}

interface LocatedProjectItem {
  projectId: string;
  name: string;
  ownerUid: string;
  recordedPath: string | null;
  firestoreVersionCount: number;
  realLocation: string;
  fileCount: number;
  hasSourceCode: boolean;
  classification: 'recoverable' | 'metadata_only';
  recommendedSource: string;
  localDirPath: string | null;
  localIsStubOnly: boolean;
  casVersionCount: number;
  legacyVersionCount: number;
  backupFileCount: number;
  zipCandidateCount: number;
  remoteVersionCount: number;
  remoteVersions: string[];
  availableVersionIds: string[];
}

interface ProjectLocateReport {
  ok: boolean;
  auditedAt: string;
  ownerUid: string;
  firestoreProjectsCount: number;
  recoverableCount: number;
  metadataOnlyCount: number;
  backedUpInGitHubCount: number;
  remoteQueried: boolean;
  remoteListError: string | null;
  projects: LocatedProjectItem[];
}

interface RemoteBackupGatewaySectionProps {
  cloudUserEmail: string | null;
}

export function RemoteBackupGatewaySection({
  cloudUserEmail,
}: RemoteBackupGatewaySectionProps) {
  const [config, setConfig] = useState<GatewayConfigSnapshot | null>(null);
  const [summary, setSummary] = useState<PersistenceSummarySnapshot | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [running, setRunning] = useState(false);
  const [runningE2E, setRunningE2E] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [syncingExisting, setSyncingExisting] = useState(false);
  const [locatingProjects, setLocatingProjects] = useState(false);
  const [recoveringId, setRecoveringId] = useState<string | null>(null);
  const [loadingRemoteList, setLoadingRemoteList] = useState(false);
  const [remoteProjects, setRemoteProjects] = useState<string[] | null>(null);
  const [flushNotice, setFlushNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<GatewayDiagnosticResult | null>(null);
  const [e2eResult, setE2eResult] = useState<BackupE2ETestResult | null>(null);
  const [syncReport, setSyncReport] = useState<InitialRemoteSyncReport | null>(null);
  const [locateReport, setLocateReport] = useState<ProjectLocateReport | null>(null);

  const ensureBackendFirebaseToken = useCallback(async () => {
    if (!auth.currentUser) return false;
    const token = await auth.currentUser.getIdToken(false);
    await exchangeFirebaseIdToken(token);
    return true;
  }, []);

  const loadConfig = useCallback(async () => {
    setLoadingConfig(true);
    setError(null);
    try {
      const [cfgRes, sumRes] = await Promise.all([
        apiFetch('/api/workspace/persistence/gateway/config', { method: 'GET' }),
        apiFetch('/api/workspace/persistence/status', { method: 'GET' }),
      ]);
      if (cfgRes.ok) {
        setConfig(await readJsonResponse<GatewayConfigSnapshot>(cfgRes));
      } else {
        const errData = await readJsonResponse<{ error?: string }>(cfgRes).catch(() => ({
          error: undefined,
        }));
        setError(errData?.error || `No se pudo leer la configuración del gateway (HTTP ${cfgRes.status}).`);
      }
      if (sumRes.ok) {
        setSummary(await readJsonResponse<PersistenceSummarySnapshot>(sumRes));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingConfig(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig, cloudUserEmail]);

  const handleRunDiagnostic = async () => {
    setRunning(true);
    setError(null);
    try {
      const execute = () =>
        apiFetch('/api/workspace/persistence/gateway/diagnostic', { method: 'POST' });

      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      if (!res.ok) {
        const errData = await readJsonResponse<{ error?: string }>(res).catch(() => ({
          error: undefined,
        }));
        setError(errData?.error || `No se pudo ejecutar la prueba del gateway (HTTP ${res.status}).`);
        return;
      }

      let data = await readJsonResponse<GatewayDiagnosticResult>(res);
      const tokenUnavailable = data.steps.some(
        (s) =>
          s.id === 'firebase_auth' &&
          s.status === 'failed' &&
          s.detail.includes('FIREBASE_TOKEN_UNAVAILABLE')
      );
      if (tokenUnavailable && (await ensureBackendFirebaseToken())) {
        const retryRes = await execute();
        if (retryRes.ok) data = await readJsonResponse<GatewayDiagnosticResult>(retryRes);
      }

      setResult(data);
      void loadConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleRunE2ETest = async () => {
    setRunningE2E(true);
    setError(null);
    try {
      const execute = () =>
        apiFetch('/api/workspace/persistence/gateway/e2e-test', { method: 'POST' });
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      if (!res.ok) {
        const errData = await readJsonResponse<{ error?: string }>(res).catch(() => ({
          error: undefined,
        }));
        setError(errData?.error || `No se pudo ejecutar la prueba E2E (HTTP ${res.status}).`);
        return;
      }
      let data = await readJsonResponse<BackupE2ETestResult>(res);
      const tokenUnavailable = data.steps.some(
        (s) => s.step === 'auth' && s.detail.includes('FIREBASE_TOKEN_UNAVAILABLE')
      );
      if (tokenUnavailable && (await ensureBackendFirebaseToken())) {
        const retryRes = await execute();
        if (retryRes.ok) data = await readJsonResponse<BackupE2ETestResult>(retryRes);
      }
      setE2eResult(data);
      void loadConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningE2E(false);
    }
  };

  const handleFlushPending = async () => {
    setFlushing(true);
    setFlushNotice(null);
    setError(null);
    try {
      const execute = () =>
        apiFetch('/api/workspace/persistence/flush', { method: 'POST' });
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      const data = await readJsonResponse<{
        result?: { processed: number; succeeded: number; failed: number };
        systemStatus?: PersistenceSummarySnapshot;
        error?: string;
      }>(res);
      if (!res.ok) {
        setError(data?.error || `No se pudo sincronizar pendientes (HTTP ${res.status}).`);
        return;
      }
      if (data.systemStatus) setSummary(data.systemStatus);
      const r = data.result;
      setFlushNotice(
        r
          ? `Sincronización: ${r.processed} procesado(s), ${r.succeeded} verificado(s), ${r.failed} con error.`
          : 'Sincronización completada.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFlushing(false);
    }
  };

  const handleSyncExistingProjects = async (dryRun = false) => {
    setSyncingExisting(true);
    setError(null);
    try {
      const execute = () =>
        apiFetch('/api/workspace/persistence/sync-existing', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dryRun }),
        });
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      const data = await readJsonResponse<InitialRemoteSyncReport & { error?: string }>(res);
      if (!res.ok) {
        setError(data?.error || `No se pudo sincronizar proyectos existentes (HTTP ${res.status}).`);
        return;
      }
      const tokenUnavailable = data.errors?.some((e) =>
        /AUTH_REQUIRED|FIREBASE_TOKEN_UNAVAILABLE/i.test(e.message)
      );
      if (tokenUnavailable && (await ensureBackendFirebaseToken())) {
        const retryRes = await execute();
        if (retryRes.ok) {
          const retryData = await readJsonResponse<InitialRemoteSyncReport>(retryRes);
          setSyncReport(retryData);
          if (retryData.systemStatus) setSummary(retryData.systemStatus);
          void loadConfig();
          if (!dryRun) void handleLoadRemoteProjects();
          return;
        }
      }
      setSyncReport(data);
      if (data.systemStatus) setSummary(data.systemStatus);
      void loadConfig();
      if (!dryRun) void handleLoadRemoteProjects();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingExisting(false);
    }
  };

  const handleLocateFirestoreProjects = async () => {
    setLocatingProjects(true);
    setError(null);
    setFlushNotice(null);
    try {
      const uid = auth.currentUser?.uid;
      if (!uid) {
        setError('Inicia sesión con tu cuenta de Google para auditar tus proyectos en Firestore.');
        return;
      }
      const fsProjects = await listUserProjects(uid);
      const execute = () =>
        apiFetch('/api/workspace/persistence/locate-projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projects: fsProjects.map((p) => ({
              projectId: p.projectId,
              name: p.name,
              path: p.path,
              versionCount: p.versionCount || 0,
            })),
          }),
        });
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      const data = await readJsonResponse<ProjectLocateReport & { error?: string }>(res);
      if (!res.ok) {
        setError(data?.error || `No se pudo auditar la ubicación de proyectos (HTTP ${res.status}).`);
        return;
      }
      setLocateReport(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLocatingProjects(false);
    }
  };

  const handleRecoverAndBackupProject = async (item: LocatedProjectItem) => {
    setRecoveringId(item.projectId);
    setError(null);
    setFlushNotice(null);
    try {
      const recRes = await apiFetch('/api/workspace/projects/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: item.projectId,
          name: item.name,
          preferredSource: item.recommendedSource,
        }),
      });
      if (!recRes.ok) {
        const errData = await readJsonResponse<{ error?: string }>(recRes).catch(() => ({
          error: undefined,
        }));
        setError(errData?.error || `No se pudo recuperar ${item.name} (HTTP ${recRes.status}).`);
        return;
      }
      const bakRes = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(item.projectId)}/backup`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            label: 'Respaldo tras recuperación',
            summary: `Transferencia verificada desde ${item.recommendedSource} hacia CAS y GitHub privado.`,
          }),
        }
      );
      if (!bakRes.ok) {
        const errData = await readJsonResponse<{ error?: string }>(bakRes).catch(() => ({
          error: undefined,
        }));
        setError(
          errData?.error || `Recuperado localmente, pero falló el respaldo remoto de ${item.name}.`
        );
      } else {
        setFlushNotice(`Proyecto "${item.name}" recuperado y transferido a CAS/GitHub.`);
      }
      void handleLocateFirestoreProjects();
      void loadConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRecoveringId(null);
    }
  };

  const handleLoadRemoteProjects = async () => {
    setLoadingRemoteList(true);
    setError(null);
    try {
      const execute = () =>
        apiFetch('/api/workspace/persistence/remote-projects', { method: 'GET' });
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      const data = await readJsonResponse<{ projects?: string[]; error?: string }>(res);
      if (!res.ok) {
        setError(data?.error || `No se pudieron listar proyectos remotos (HTTP ${res.status}).`);
        return;
      }
      setRemoteProjects(data.projects || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingRemoteList(false);
    }
  };

  const renderStatusBadge = (status: DiagnosticStep['status']) => {
    if (status === 'ok') {
      return (
        <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
          <CheckCircle2 className="h-3 w-3" />
          OK
        </span>
      );
    }
    if (status === 'failed') {
      return (
        <span className="inline-flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-300">
          <XCircle className="h-3 w-3" />
          Falló
        </span>
      );
    }
    if (status === 'blocked_by_design') {
      return (
        <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-200">
          <ShieldAlert className="h-3 w-3" />
          Manual
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded border border-slate-600/50 bg-slate-700/30 px-2 py-0.5 text-[11px] font-medium text-slate-300">
        Omitida
      </span>
    );
  };

  return (
    <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]/60 p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Cloud className="h-4 w-4 text-sky-300" />
          <div>
            <h3 className="text-[14px] font-semibold text-slate-100">
              Respaldo remoto (Cloudflare Gateway → GitHub privado)
            </h3>
            <p className="text-[12px] text-slate-400">
              Usa el Firebase ID Token en memoria del backend sin exponer ni almacenar tokens en el navegador.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadConfig()}
            disabled={loadingConfig}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-slate-200 transition hover:border-sky-400/50 hover:text-sky-200 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingConfig ? 'animate-spin' : ''}`} />
            Estado
          </button>
          <button
            type="button"
            onClick={() => void handleFlushPending()}
            disabled={flushing || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-slate-200 transition hover:border-emerald-400/50 hover:text-emerald-200 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <DatabaseBackup className={`h-3.5 w-3.5 ${flushing ? 'animate-spin' : ''}`} />
            {flushing ? 'Sincronizando…' : 'Sincronizar pendientes'}
          </button>
          <button
            type="button"
            onClick={() => void handleSyncExistingProjects(false)}
            disabled={syncingExisting || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-[12px] font-medium text-sky-200 transition hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {syncingExisting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FolderGit2 className="h-3.5 w-3.5" />
            )}
            {syncingExisting ? 'Sincronizando proyectos…' : 'Sincronizar proyectos existentes'}
          </button>
          <button
            type="button"
            onClick={() => void handleLocateFirestoreProjects()}
            disabled={locatingProjects || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[12px] font-medium text-amber-200 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {locatingProjects ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Search className="h-3.5 w-3.5" />
            )}
            {locatingProjects ? 'Auditando fuentes…' : 'Localizar proyectos (Firestore)'}
          </button>
          <button
            type="button"
            onClick={() => void handleLoadRemoteProjects()}
            disabled={loadingRemoteList || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-slate-200 transition hover:border-sky-400/50 hover:text-sky-200 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <FolderGit2 className="h-3.5 w-3.5" />
            {loadingRemoteList ? 'Consultando…' : 'Proyectos en GitHub'}
          </button>
          <button
            type="button"
            onClick={() => void handleRunDiagnostic()}
            disabled={running || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-[12px] font-medium text-sky-200 transition hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
            {running ? 'Probando…' : 'Probar conexión'}
          </button>
          <button
            type="button"
            onClick={() => void handleRunE2ETest()}
            disabled={runningE2E || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-[12px] font-medium text-emerald-200 transition hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {runningE2E ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <DatabaseBackup className="h-3.5 w-3.5" />}
            {runningE2E ? 'Ejecutando E2E…' : 'Prueba E2E backup + restauración'}
          </button>
        </div>
      </div>

      {config && (
        <dl className="grid grid-cols-1 gap-2 text-[12px] sm:grid-cols-2 lg:grid-cols-3">
          <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
            <dt className="text-slate-400">Gateway ({config.sources.gatewayUrl})</dt>
            <dd className="mt-0.5 truncate font-mono text-slate-100">{config.gatewayUrl || 'Sin configurar'}</dd>
          </div>
          <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
            <dt className="text-slate-400">Repositorio ({config.sources.repo})</dt>
            <dd className="mt-0.5 truncate font-mono text-slate-100">
              {config.repo || 'Sin configurar'}@{config.branch}
            </dd>
          </div>
          <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
            <dt className="text-slate-400">Cola de sincronización</dt>
            <dd className="mt-0.5 font-mono tabular-nums text-slate-100">
              {summary ? `${summary.pendingBackups} pendiente(s) · ${summary.failedBackups} fallido(s)` : 'Cargando…'}
            </dd>
          </div>
          <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
            <dt className="text-slate-400">Namespace compartido</dt>
            <dd className="mt-0.5 font-mono text-slate-100">minato-backups/{config.sharedNamespace}/</dd>
          </div>
          <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2 sm:col-span-2">
            <dt className="text-slate-400">Sesión Firebase en backend</dt>
            <dd className="mt-0.5 text-slate-100">
              {config.firebaseSessionActive && config.firebaseTokenCached
                ? 'Activa (token en memoria)'
                : config.firebaseSessionActive
                  ? 'Activa (token pendiente de refresco)'
                  : 'Inactiva — inicia sesión con Google'}
            </dd>
          </div>
        </dl>
      )}

      {flushNotice && (
        <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-200">
          {flushNotice}
        </p>
      )}

      {remoteProjects && (
        <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]">
          <div className="font-medium text-slate-200">
            Proyectos reales detectados en GitHub ({remoteProjects.length}):
          </div>
          {remoteProjects.length === 0 ? (
            <p className="mt-1 text-slate-400">
              Aún no hay proyectos reales respaldados fuera de _diagnostics/ o _e2e_backup_test_*.
            </p>
          ) : (
            <div className="mt-2 flex flex-wrap gap-2">
              {remoteProjects.map((id) => (
                <span
                  key={id}
                  className="rounded border border-[var(--border-hairline)] px-2 py-0.5 font-mono text-[11px] text-sky-200"
                >
                  {id}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {!cloudUserEmail && (
        <p className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          Inicia sesión con tu cuenta de Google autorizada en MINATO para sincronizar respaldos y ejecutar la prueba E2E real.
        </p>
      )}

      {error && (
        <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">
          {error}
        </p>
      )}

      {result && (
        <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-slate-100">
              Diagnóstico conexión: {result.ok ? 'Escritura, lectura y SHA-256 verificados' : 'Prueba incompleta o con error'}
            </div>
            <div className="font-mono text-[11px] text-slate-400">
              {new Date(result.executedAt).toLocaleString('es-ES')}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[12px]">
              <thead>
                <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                  <th className="py-1.5 pr-3 font-medium">Prueba</th>
                  <th className="py-1.5 pr-3 font-medium">Estado</th>
                  <th className="py-1.5 pr-3 font-medium">HTTP</th>
                  <th className="py-1.5 font-medium">Detalle</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
                {result.steps.map((step) => (
                  <tr key={step.id}>
                    <td className="py-2 pr-3 font-medium text-slate-200 whitespace-nowrap">{step.label}</td>
                    <td className="py-2 pr-3">{renderStatusBadge(step.status)}</td>
                    <td className="py-2 pr-3 font-mono tabular-nums text-slate-300">{step.httpStatus ?? '—'}</td>
                    <td className="py-2 text-slate-300">{step.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.cleanup.status === 'manual_required' && result.cleanup.path && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-200">
              <div>{result.cleanup.note}</div>
              <div className="mt-1 font-mono text-amber-100 break-all">{result.cleanup.path}</div>
            </div>
          )}
        </div>
      )}

      {e2eResult && (
        <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-slate-100">
              Prueba E2E backup + recuperación:{' '}
              {e2eResult.ok
                ? 'APROBADA (v1, v2, SHA-256 y ejecución restaurada OK)'
                : 'FALLIDA O INCOMPLETA'}
            </div>
            <div className="font-mono text-[11px] text-slate-400">{e2eResult.testProjectId}</div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[12px]">
              <thead>
                <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                  <th className="py-1.5 pr-3 font-medium">Paso</th>
                  <th className="py-1.5 pr-3 font-medium">Estado</th>
                  <th className="py-1.5 font-medium">Detalle</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
                {e2eResult.steps.map((s) => (
                  <tr key={s.step}>
                    <td className="py-2 pr-3 font-medium text-slate-200 whitespace-nowrap">{s.label}</td>
                    <td className="py-2 pr-3">{renderStatusBadge(s.status)}</td>
                    <td className="py-2 text-slate-300">{s.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {e2eResult.v1 && e2eResult.v2 && (
            <div className="space-y-1 border-t border-[var(--border-hairline)] pt-2 font-mono text-[11px] text-slate-300">
              <div className="truncate">
                <span className="text-slate-400">v1 treeHash:</span> {e2eResult.v1.treeHash}
              </div>
              <div className="truncate">
                <span className="text-slate-400">v2 treeHash:</span> {e2eResult.v2.treeHash}
              </div>
              {e2eResult.restoredExecutionOutput && (
                <div className="truncate">
                  <span className="text-slate-400">Ejecución restaurada:</span>{' '}
                  {e2eResult.restoredExecutionOutput}
                </div>
              )}
            </div>
          )}

          {e2eResult.cleanup.remoteCleanupStatus === 'manual_required' && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-200">
              <div>{e2eResult.cleanup.note}</div>
              <div className="mt-1 font-mono text-amber-100 break-all">
                Carpeta temporal remota: {e2eResult.cleanup.remotePath}
              </div>
            </div>
          )}
        </div>
      )}

      {syncReport && (
        <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-slate-100">
              Sincronización inicial de proyectos existentes:{' '}
              {syncReport.ok ? 'Completada sin errores' : 'Completada con observaciones/errores'}
            </div>
            <div className="font-mono text-[11px] text-slate-400">
              {new Date(syncReport.executedAt).toLocaleString('es-ES')}
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Locales / CAS</dt>
              <dd className="font-mono tabular-nums text-slate-100">{syncReport.localProjectsFound}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Reales</dt>
              <dd className="font-mono tabular-nums text-slate-100">{syncReport.realProjectsFound}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Respaldados</dt>
              <dd className="font-mono tabular-nums text-emerald-300">{syncReport.projectsBackedUp}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Ya en GitHub</dt>
              <dd className="font-mono tabular-nums text-sky-300">{syncReport.projectsAlreadySynced}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Archivos synced</dt>
              <dd className="font-mono tabular-nums text-slate-100">{syncReport.filesSynced}</dd>
            </div>
          </dl>

          {(syncReport.versionsBackedUp.length > 0 || syncReport.versionsAlreadyVerified.length > 0) && (
            <div className="text-[11.5px] text-slate-300 space-y-1">
              {syncReport.versionsBackedUp.length > 0 && (
                <div>
                  <span className="text-slate-400">Versiones respaldadas:</span>{' '}
                  <span className="font-mono text-emerald-200">
                    {syncReport.versionsBackedUp.join(', ')}
                  </span>
                </div>
              )}
              {syncReport.versionsAlreadyVerified.length > 0 && (
                <div>
                  <span className="text-slate-400">Ya verificadas remotamente:</span>{' '}
                  <span className="font-mono text-sky-200">
                    {syncReport.versionsAlreadyVerified.join(', ')}
                  </span>
                </div>
              )}
            </div>
          )}

          {syncReport.realProjectsFound === 0 && (
            <p className="rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11.5px] text-amber-200">
              No se encontraron proyectos reales locales ni en CAS en{' '}
              <span className="font-mono">{syncReport.dataRoot}</span>. Si tus proyectos anteriores solo existen como metadatos en la nube o en otra instancia, importa sus archivos o créalos/edítalos aquí para respaldarlos automáticamente.
            </p>
          )}

          {syncReport.skippedProjects.length > 0 && (
            <div className="space-y-1">
              <div className="text-[11.5px] font-medium text-slate-300">
                Proyectos omitidos ({syncReport.skippedProjects.length}):
              </div>
              <ul className="space-y-1 text-[11.5px] text-slate-400">
                {syncReport.skippedProjects.map((s) => (
                  <li key={s.projectId} className="font-mono">
                    {s.projectId} — <span className="text-amber-200">{s.reason}</span>: {s.detail}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {syncReport.errors.length > 0 && (
            <div className="space-y-1 rounded border border-rose-500/30 bg-rose-500/10 p-2 text-[11.5px] text-rose-200">
              <div className="font-medium">Errores ({syncReport.errors.length}):</div>
              <ul className="space-y-1">
                {syncReport.errors.map((e, idx) => (
                  <li key={`${e.projectId}-${e.versionId || idx}`}>
                    <span className="font-mono">
                      {e.projectId}
                      {e.versionId ? `@${e.versionId}` : ''}:
                    </span>{' '}
                    {e.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {syncReport.remoteVerification.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[11.5px]">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                    <th className="py-1 pr-3 font-medium">Proyecto / Versión</th>
                    <th className="py-1 pr-3 font-medium">Verificación</th>
                    <th className="py-1 pr-3 font-medium">Archivos</th>
                    <th className="py-1 font-medium">treeHash</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {syncReport.remoteVerification.map((v) => (
                    <tr key={`${v.projectId}@${v.versionId}`}>
                      <td className="py-1.5 pr-3 font-mono text-slate-200 whitespace-nowrap">
                        {v.projectId}@{v.versionId}
                      </td>
                      <td className="py-1.5 pr-3">
                        {renderStatusBadge(v.ok ? 'ok' : 'failed')}
                      </td>
                      <td className="py-1.5 pr-3 font-mono tabular-nums text-slate-300">
                        {v.checkedFiles}
                      </td>
                      <td className="py-1.5 font-mono text-slate-400 truncate max-w-[200px]">
                        {v.treeHash}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {locateReport && (
        <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-slate-100">
              Auditoría de localización (Firestore vs almacenamiento real)
            </div>
            <div className="font-mono text-[11px] text-slate-400">
              {new Date(locateReport.auditedAt).toLocaleString('es-ES')}
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">En Firestore</dt>
              <dd className="font-mono tabular-nums text-slate-100">{locateReport.firestoreProjectsCount}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Con código recuperable</dt>
              <dd className="font-mono tabular-nums text-emerald-300">{locateReport.recoverableCount}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Solo metadatos</dt>
              <dd className="font-mono tabular-nums text-amber-300">{locateReport.metadataOnlyCount}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">En GitHub privado</dt>
              <dd className="font-mono tabular-nums text-sky-300">{locateReport.backedUpInGitHubCount}</dd>
            </div>
          </dl>

          {locateReport.remoteListError && (
            <p className="rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11.5px] text-rose-200">
              Error consultando GitHub: {locateReport.remoteListError}
            </p>
          )}

          {locateReport.projects.length === 0 ? (
            <p className="text-slate-400">No se encontraron documentos en users/{'{uid}'}/projects.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[11.5px]">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                    <th className="py-1.5 pr-3 font-medium">Proyecto / ID</th>
                    <th className="py-1.5 pr-3 font-medium">Ubicación real</th>
                    <th className="py-1.5 pr-3 font-medium">Archivos</th>
                    <th className="py-1.5 pr-3 font-medium">Versiones</th>
                    <th className="py-1.5 pr-3 font-medium">Estado</th>
                    <th className="py-1.5 font-medium">Acción</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {locateReport.projects.map((p) => (
                    <tr key={p.projectId}>
                      <td className="py-2 pr-3">
                        <div className="font-medium text-slate-100">{p.name}</div>
                        <div className="font-mono text-[10.5px] text-slate-400">{p.projectId}</div>
                      </td>
                      <td className="py-2 pr-3 font-mono text-[11px] text-slate-300">
                        {p.realLocation}
                      </td>
                      <td className="py-2 pr-3 font-mono tabular-nums text-slate-300">
                        {p.fileCount}
                      </td>
                      <td className="py-2 pr-3 font-mono tabular-nums text-slate-300">
                        FS:{p.firestoreVersionCount} · CAS:{p.casVersionCount} · GH:{p.remoteVersionCount}
                      </td>
                      <td className="py-2 pr-3">
                        {p.hasSourceCode
                          ? renderStatusBadge('ok')
                          : renderStatusBadge('blocked_by_design')}
                      </td>
                      <td className="py-2">
                        {p.hasSourceCode ? (
                          <button
                            type="button"
                            onClick={() => void handleRecoverAndBackupProject(p)}
                            disabled={recoveringId === p.projectId}
                            className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                          >
                            {recoveringId === p.projectId ? 'Procesando…' : 'Recuperar y respaldar'}
                          </button>
                        ) : (
                          <span className="text-[11px] text-slate-500">Sin archivos fuente</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
