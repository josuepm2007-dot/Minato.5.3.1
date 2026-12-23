import React from 'react';
import {
  CheckCircle2,
  Code2,
  FolderGit2,
  Layers,
  Loader2,
  AlertTriangle,
  Sparkles,
  FileCode2,
  Users,
} from 'lucide-react';
import type { ProjectLifecycleSnapshot, ProjectLifecycleStageId } from '../../types';

interface ProjectLifecycleCardProps {
  lifecycle: ProjectLifecycleSnapshot;
  activeAgentsCount?: number;
  filesGeneratedCount?: number;
  onOpenInProjects?: (projectId: string, projectPath: string) => void;
  onOpenLiveStudio?: (projectPath: string) => void;
}

const ORDERED_STAGES: Array<{ id: ProjectLifecycleStageId; label: string }> = [
  { id: 'CREANDO_PROYECTO', label: 'Creando' },
  { id: 'CONFIGURANDO_WORKSPACE', label: 'Workspace' },
  { id: 'PLANIFICANDO', label: 'Planificando' },
  { id: 'DESARROLLANDO', label: 'Desarrollando' },
  { id: 'INTEGRANDO', label: 'Integrando' },
  { id: 'VALIDANDO', label: 'Validando' },
  { id: 'REPARANDO', label: 'Reparando' },
  { id: 'COMPLETADO', label: 'Completado' },
];

export function ProjectLifecycleCard({
  lifecycle,
  activeAgentsCount,
  filesGeneratedCount,
  onOpenInProjects,
  onOpenLiveStudio,
}: ProjectLifecycleCardProps) {
  const effectiveAgents = activeAgentsCount ?? lifecycle.activeAgentsCount ?? 0;
  const effectiveFiles = filesGeneratedCount ?? lifecycle.filesGeneratedCount ?? 0;
  const isError = lifecycle.stage === 'CON_ERRORES';
  const isComplete = lifecycle.stage === 'COMPLETADO';

  const statusTone = isError
    ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
    : isComplete
      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
      : 'border-cyan-500/40 bg-cyan-500/10 text-cyan-200';

  const completedSet = new Set(lifecycle.completedStages || []);

  return (
    <div className="min-w-0 rounded-xl border border-violet-500/35 bg-gradient-to-br from-[#141a33]/95 via-[#0f1429]/95 to-[#0b1022]/95 p-3.5 shadow-[0_12px_36px_-18px_rgba(139,92,246,0.45)]">
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-violet-500/40 bg-violet-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-violet-200">
              <Sparkles size={11} />
              {lifecycle.autoCreated ? 'Proyecto creado automáticamente' : 'Proyecto vinculado'}
            </span>
            <span className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-semibold ${statusTone}`}>
              {!isComplete && !isError && <Loader2 size={11} className="animate-spin" />}
              {isComplete && <CheckCircle2 size={11} />}
              {isError && <AlertTriangle size={11} />}
              {lifecycle.stageLabel}
            </span>
            <span className="font-mono text-[10.5px] text-slate-400">
              {lifecycle.projectId}
            </span>
          </div>

          <div className="flex flex-wrap items-baseline gap-2">
            <h4 className="truncate text-[14.5px] font-semibold text-slate-100">
              {lifecycle.name}
            </h4>
            <span className="text-[11.5px] text-cyan-300">
              {lifecycle.displayType}
            </span>
            <span className="text-[11px] text-slate-400">
              Plantilla: {lifecycle.templateLabel}
            </span>
          </div>

          {lifecycle.description && (
            <p className="text-[12px] leading-relaxed text-slate-300">
              {lifecycle.description}
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {onOpenInProjects && (
            <button
              type="button"
              onClick={() => onOpenInProjects(lifecycle.projectId, lifecycle.path)}
              className="btn-base px-2.5 py-1 text-[11.5px] text-violet-200 border-violet-500/35 hover:border-violet-400/60"
            >
              <FolderGit2 size={12} />
              <span>Ver en Proyectos</span>
            </button>
          )}
          {onOpenLiveStudio && lifecycle.path && (
            <button
              type="button"
              onClick={() => onOpenLiveStudio(lifecycle.path)}
              className="btn-base px-2.5 py-1 text-[11.5px] text-cyan-200 border-cyan-500/35 hover:border-cyan-400/60"
            >
              <Code2 size={12} />
              <span>Live Studio</span>
            </button>
          )}
        </div>
      </div>

      {/* Real-time Lifecycle Stepper */}
      <div className="mt-3 grid grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-8">
        {ORDERED_STAGES.map((step) => {
          const isActive = lifecycle.stage === step.id;
          const isDone = completedSet.has(step.id) || (isComplete && step.id === 'COMPLETADO');
          return (
            <div
              key={step.id}
              className={`min-w-0 rounded-md border px-2 py-1 text-center text-[10px] font-medium transition-colors ${
                isActive
                  ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100'
                  : isDone
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                    : 'border-[var(--border-hairline)] bg-slate-900/50 text-slate-500'
              }`}
              title={step.label}
            >
              <span className="block truncate">{step.label}</span>
            </div>
          );
        })}
      </div>

      {/* Progress & Metadata Grid */}
      <div className="mt-3 grid grid-cols-1 gap-2 border-t border-[var(--border-hairline)] pt-2.5 text-[11.5px] sm:grid-cols-2 lg:grid-cols-4">
        <div className="min-w-0">
          <div className="text-[10.5px] font-medium text-slate-500">Objetivo</div>
          <div className="truncate text-slate-200" title={lifecycle.goal}>
            {lifecycle.goal || 'Definir arquitectura y entregar MVP'}
          </div>
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-1 text-[10.5px] font-medium text-slate-500">
            <Layers size={10} />
            <span>Stack tecnológico</span>
          </div>
          <div className="mt-0.5 flex flex-wrap gap-1">
            {(lifecycle.techStack || []).slice(0, 5).map((tech) => (
              <span
                key={tech}
                className="rounded border border-violet-500/25 bg-violet-500/10 px-1.5 py-0.5 text-[10px] text-violet-200"
              >
                {tech}
              </span>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-3 text-[11.5px]">
          <div className="flex items-center gap-1 text-slate-300">
            <Users size={12} className="text-violet-300" />
            <span className="tabular-nums">{effectiveAgents}</span>
            <span className="text-slate-500">agentes</span>
          </div>
          <div className="flex items-center gap-1 text-slate-300">
            <FileCode2 size={12} className="text-cyan-300" />
            <span className="tabular-nums">{effectiveFiles}</span>
            <span className="text-slate-500">archivos</span>
          </div>
        </div>
        <div className="min-w-0">
          <div className="flex items-center justify-between text-[10.5px] text-slate-400">
            <span>Progreso real</span>
            <span className="tabular-nums font-semibold text-cyan-200">
              {Math.max(0, Math.min(100, Math.round(lifecycle.progressPct || 0)))}%
            </span>
          </div>
          <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                isError
                  ? 'bg-rose-500'
                  : isComplete
                    ? 'bg-emerald-400'
                    : 'bg-gradient-to-r from-violet-500 to-cyan-400'
              }`}
              style={{ width: `${Math.max(2, Math.min(100, Math.round(lifecycle.progressPct || 0)))}%` }}
            />
          </div>
        </div>
      </div>

      {lifecycle.validationSummary && (
        <div className="mt-2 rounded-md border border-[var(--border-hairline)] bg-slate-900/60 px-2.5 py-1.5 text-[11px] text-slate-300">
          <span className="font-semibold text-cyan-300">Validación: </span>
          {lifecycle.validationSummary}
        </div>
      )}
    </div>
  );
}
