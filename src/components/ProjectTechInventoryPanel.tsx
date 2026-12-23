import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Boxes,
  Braces,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Cpu,
  ExternalLink,
  File,
  FileCode2,
  FileText,
  FolderTree,
  Info,
  Layers,
  Lock,
  Package,
  Palette,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import type {
  ProjectTechInventory,
  TechInventoryDependencyItem,
  TechInventoryFrameworkItem,
  TechInventoryLanguageKind,
  TechInventoryLanguageOrFormatItem,
} from '../types';

interface ProjectTechInventoryPanelProps {
  inventory: ProjectTechInventory | null;
  loading?: boolean;
  error?: string;
  remoteOnly?: boolean;
  fallbackTechStack?: string[];
  variant?: 'compact' | 'full';
  onRefresh?: () => void;
  onOpenFullView?: () => void;
}

type CategoryKey =
  | 'languages'
  | 'frameworks'
  | 'dependencies'
  | 'tools'
  | 'resources'
  | 'structure';

const ALL_CATEGORY_KEYS: CategoryKey[] = [
  'languages',
  'frameworks',
  'dependencies',
  'tools',
  'resources',
  'structure',
];

interface LanguageGroupSpec {
  id: string;
  title: string;
  kinds: TechInventoryLanguageKind[];
  accentClass: string;
  iconBgClass: string;
  Icon: React.ComponentType<{ size?: number; className?: string }>;
}

const LANGUAGE_GROUP_SPECS: LanguageGroupSpec[] = [
  {
    id: 'programming',
    title: 'Lenguajes de programación',
    kinds: ['language'],
    accentClass: 'text-[#C4B5FD]',
    iconBgClass: 'border-[#A78BFA]/30 bg-[#8B5CF6]/15 text-[#DDD6FE]',
    Icon: Code2,
  },
  {
    id: 'markup',
    title: 'Marcado y plantillas',
    kinds: ['markup'],
    accentClass: 'text-[#7DD3FC]',
    iconBgClass: 'border-[#00BFFF]/28 bg-[#00BFFF]/12 text-[#BAE6FD]',
    Icon: FileCode2,
  },
  {
    id: 'styles',
    title: 'Estilos',
    kinds: ['stylesheet'],
    accentClass: 'text-[#E9D5FF]',
    iconBgClass: 'border-[#C084FC]/30 bg-[#C084FC]/12 text-[#E9D5FF]',
    Icon: Palette,
  },
  {
    id: 'data',
    title: 'Formatos de datos',
    kinds: ['data_format'],
    accentClass: 'text-amber-300',
    iconBgClass: 'border-amber-400/28 bg-amber-500/12 text-amber-200',
    Icon: Braces,
  },
  {
    id: 'documentation',
    title: 'Documentación',
    kinds: ['documentation'],
    accentClass: 'text-slate-300',
    iconBgClass: 'border-slate-400/25 bg-slate-500/12 text-slate-200',
    Icon: FileText,
  },
  {
    id: 'scripts',
    title: 'Scripts y automatización',
    kinds: ['script'],
    accentClass: 'text-emerald-300',
    iconBgClass: 'border-emerald-400/28 bg-emerald-500/12 text-emerald-200',
    Icon: Terminal,
  },
  {
    id: 'other',
    title: 'Otros formatos',
    kinds: ['other'],
    accentClass: 'text-[#98A8CA]',
    iconBgClass: 'border-slate-500/25 bg-slate-700/20 text-slate-300',
    Icon: File,
  },
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function formatAnalyzedAt(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 19);
  return d.toLocaleString('es-ES', {
    dateStyle: 'short',
    timeStyle: 'medium',
  });
}

function getLanguageKindTone(kind: TechInventoryLanguageKind): string {
  switch (kind) {
    case 'language':
      return 'border-[#A78BFA]/30 bg-[#8B5CF6]/12 text-[#DDD6FE]';
    case 'markup':
      return 'border-[#00BFFF]/28 bg-[#00BFFF]/10 text-[#BAE6FD]';
    case 'stylesheet':
      return 'border-[#C084FC]/28 bg-[#C084FC]/10 text-[#E9D5FF]';
    case 'script':
      return 'border-emerald-400/28 bg-emerald-500/10 text-emerald-200';
    case 'data_format':
      return 'border-amber-400/28 bg-amber-500/10 text-amber-200';
    case 'documentation':
      return 'border-slate-500/30 bg-slate-700/20 text-slate-200';
    default:
      return 'border-slate-600/30 bg-slate-800/30 text-slate-300';
  }
}

function getLanguageIconGlyph(item: TechInventoryLanguageOrFormatItem): string {
  const id = item.id.toLowerCase();
  if (id === 'typescript') return 'TS';
  if (id === 'javascript') return 'JS';
  if (id === 'python') return 'PY';
  if (id === 'html') return '<>';
  if (id === 'xml') return 'XML';
  if (id === 'css' || id === 'scss' || id === 'less') return '#';
  if (id === 'json') return '{}';
  if (id === 'yaml' || id === 'toml') return 'CFG';
  if (id === 'markdown') return 'MD';
  if (id === 'sql') return 'SQL';
  if (id === 'java') return 'JV';
  if (id === 'csharp') return 'C#';
  if (id === 'rust') return 'RS';
  if (id === 'go') return 'GO';
  if (id === 'shell') return 'SH';
  if (id === 'vue') return 'VUE';
  if (id === 'svelte') return 'SV';
  if (id === 'astro') return 'AS';
  return '';
}

function getInstallStatusInfo(dep: TechInventoryDependencyItem): {
  label: string;
  className: string;
  dotClassName: string;
} {
  if (dep.installationStatus === 'installed_verified') {
    return {
      label: 'Instalación comprobada',
      className: 'text-emerald-300',
      dotClassName: 'bg-emerald-400',
    };
  }
  if (dep.installationStatus === 'lockfile_resolved') {
    return {
      label: 'En lockfile',
      className: 'text-[#BAE6FD]',
      dotClassName: 'bg-[#38BDF8]',
    };
  }
  if (dep.installationStatus === 'unverifiable_env') {
    return {
      label: 'No verificable en este entorno',
      className: 'text-slate-300',
      dotClassName: 'bg-slate-400',
    };
  }
  return {
    label: 'Declarada (no instalada)',
    className: 'text-amber-300',
    dotClassName: 'bg-amber-400',
  };
}

function getDepTypeLabel(depType: TechInventoryDependencyItem['dependencyType']): string {
  switch (depType) {
    case 'production':
      return 'Producción';
    case 'development':
      return 'Desarrollo';
    case 'peer':
      return 'Peer';
    case 'optional':
      return 'Opcional';
    case 'runtime':
      return 'Runtime';
    default:
      return depType;
  }
}

function getFrameworkEvidenceTags(fw: TechInventoryFrameworkItem): Array<{
  label: string;
  active: boolean;
}> {
  const details = fw.evidenceDetails;
  if (!details) {
    return [
      { label: 'Manifiesto', active: true },
      { label: 'Uso', active: fw.status === 'verified' },
    ];
  }
  return [
    { label: 'Manifiesto', active: details.declaredInManifest },
    { label: 'Código', active: details.importedInCode },
    { label: 'Config', active: details.configuredInProject },
    { label: 'Ejecución', active: details.runtimeVerified },
  ];
}

export function ProjectTechInventoryPanel({
  inventory,
  loading = false,
  error = '',
  remoteOnly = false,
  fallbackTechStack = [],
  variant = 'full',
  onRefresh,
  onOpenFullView,
}: ProjectTechInventoryPanelProps) {
  const [compactExpanded, setCompactExpanded] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [depFilter, setDepFilter] = useState<
    'all' | 'production' | 'development' | 'installed' | 'unverifiable'
  >('all');
  const [openCategories, setOpenCategories] = useState<Set<CategoryKey>>(
    () =>
      new Set(
        variant === 'full'
          ? ['languages', 'frameworks', 'dependencies', 'tools']
          : ['languages', 'frameworks']
      )
  );

  const toggleCategory = (key: CategoryKey) => {
    setOpenCategories((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const expandAllCategories = () => setOpenCategories(new Set(ALL_CATEGORY_KEYS));
  const collapseAllCategories = () => setOpenCategories(new Set());

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredLanguages = useMemo(() => {
    if (!inventory) return [];
    if (!normalizedQuery) return inventory.languagesAndFormats;
    return inventory.languagesAndFormats.filter(
      (item) =>
        item.name.toLowerCase().includes(normalizedQuery) ||
        item.kindLabel.toLowerCase().includes(normalizedQuery) ||
        item.extensions.some((ext) => ext.toLowerCase().includes(normalizedQuery)) ||
        item.sampleFiles.some((sf) => sf.toLowerCase().includes(normalizedQuery))
    );
  }, [inventory, normalizedQuery]);

  const groupedLanguages = useMemo(() => {
    return LANGUAGE_GROUP_SPECS.map((group) => ({
      ...group,
      items: filteredLanguages.filter((item) => group.kinds.includes(item.kind)),
    })).filter((group) => group.items.length > 0);
  }, [filteredLanguages]);

  const filteredFrameworks = useMemo(() => {
    if (!inventory) return [];
    if (!normalizedQuery) return inventory.frameworksAndTechnologies;
    return inventory.frameworksAndTechnologies.filter(
      (fw) =>
        fw.name.toLowerCase().includes(normalizedQuery) ||
        fw.categoryLabel.toLowerCase().includes(normalizedQuery) ||
        fw.evidence.some((e) => e.toLowerCase().includes(normalizedQuery))
    );
  }, [inventory, normalizedQuery]);

  const filteredDependencies = useMemo(() => {
    if (!inventory) return [];
    return inventory.librariesAndDependencies.items.filter((dep) => {
      if (depFilter === 'production' && dep.dependencyType !== 'production' && dep.dependencyType !== 'runtime') {
        return false;
      }
      if (depFilter === 'development' && dep.dependencyType !== 'development') {
        return false;
      }
      if (depFilter === 'installed' && dep.installationStatus !== 'installed_verified') {
        return false;
      }
      if (depFilter === 'unverifiable' && dep.installationStatus !== 'unverifiable_env') {
        return false;
      }
      if (!normalizedQuery) return true;
      return (
        dep.name.toLowerCase().includes(normalizedQuery) ||
        dep.sourceFile.toLowerCase().includes(normalizedQuery) ||
        (dep.usageLabel || '').toLowerCase().includes(normalizedQuery) ||
        (dep.description || '').toLowerCase().includes(normalizedQuery)
      );
    });
  }, [inventory, depFilter, normalizedQuery]);

  const filteredTools = useMemo(() => {
    if (!inventory) return [];
    if (!normalizedQuery) return inventory.toolsAndConfig;
    return inventory.toolsAndConfig.filter(
      (tool) =>
        tool.name.toLowerCase().includes(normalizedQuery) ||
        tool.path.toLowerCase().includes(normalizedQuery) ||
        tool.role.toLowerCase().includes(normalizedQuery)
    );
  }, [inventory, normalizedQuery]);

  const filteredResources = useMemo(() => {
    if (!inventory) return [];
    if (!normalizedQuery) return inventory.documentationAndResources.items;
    return inventory.documentationAndResources.items.filter(
      (res) =>
        res.name.toLowerCase().includes(normalizedQuery) ||
        res.kindLabel.toLowerCase().includes(normalizedQuery) ||
        res.extensions.some((ext) => ext.toLowerCase().includes(normalizedQuery))
    );
  }, [inventory, normalizedQuery]);

  if (remoteOnly && !inventory) {
    return (
      <div className="rounded-xl border border-[rgba(167,139,250,0.22)] bg-[rgba(10,14,29,0.72)] p-3.5 text-[12px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-medium text-[#DDD6FE]">
            <Layers size={14} className="text-[#A78BFA]" />
            <span>Estado tecnológico</span>
          </div>
          <span className="font-mono text-[10.5px] text-[#98A8CA]">Solo en Firestore</span>
        </div>
        <p className="mt-1.5 text-[11.5px] leading-relaxed text-[#98A8CA]">
          Recupera los archivos locales del proyecto para ejecutar el análisis real de lenguajes, dependencias, configuraciones y recursos en disco.
        </p>
        {fallbackTechStack.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {fallbackTechStack.slice(0, 6).map((tag) => (
              <span
                key={tag}
                className="rounded border border-[var(--border-hairline)] bg-[rgba(19,26,48,0.65)] px-2 py-0.5 font-mono text-[10.5px] text-[#98A8CA]"
              >
                {tag}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (loading && !inventory) {
    return (
      <div
        className="rounded-xl border border-[rgba(167,139,250,0.22)] bg-[rgba(10,14,29,0.72)] p-3.5"
        aria-busy="true"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[12px] font-medium text-[#DDD6FE]">
            <RefreshCw size={13} className="animate-spin text-[#A78BFA]" />
            <span>Analizando estado tecnológico real...</span>
          </div>
          <span className="font-mono text-[10.5px] text-[#64759B]">Escaneando archivos</span>
        </div>
        <div className="mt-2.5 grid grid-cols-3 gap-2">
          <div className="h-7 rounded-md bg-[rgba(167,139,250,0.08)]" />
          <div className="h-7 rounded-md bg-[rgba(167,139,250,0.08)]" />
          <div className="h-7 rounded-md bg-[rgba(167,139,250,0.08)]" />
        </div>
      </div>
    );
  }

  if (error && !inventory) {
    return (
      <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-3.5 text-[12px] text-amber-100">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-medium">
            <AlertCircle size={14} className="shrink-0 text-amber-300" />
            <span>Estado tecnológico no disponible</span>
          </div>
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              className="btn-base px-2.5 py-1 text-[11px] text-amber-100"
            >
              <RefreshCw size={11} />
              Reintentar
            </button>
          )}
        </div>
        <p className="mt-1 text-[11.5px] text-amber-200/85">{error}</p>
      </div>
    );
  }

  if (!inventory) {
    return null;
  }

  const depsSummary = inventory.librariesAndDependencies;
  const unverifiableCount =
    depsSummary.unverifiableCount ??
    depsSummary.items.filter((d) => d.installationStatus === 'unverifiable_env').length;
  const envNote = depsSummary.environmentVerification?.note;

  const programmingLangs = inventory.languagesAndFormats.filter(
    (l) => l.kind === 'language' || l.kind === 'markup' || l.kind === 'stylesheet'
  );
  const dataAndDocFormats = inventory.languagesAndFormats.filter(
    (l) => l.kind === 'data_format' || l.kind === 'documentation' || l.kind === 'script' || l.kind === 'other'
  );

  const renderAccordionSection = (
    key: CategoryKey,
    title: string,
    countLabel: string,
    Icon: React.ComponentType<{ size?: number; className?: string }>,
    content: React.ReactNode
  ) => {
    const isOpen = openCategories.has(key);
    return (
      <section
        key={key}
        className="overflow-hidden rounded-xl border border-[rgba(167,139,250,0.2)] bg-[rgba(11,16,33,0.78)] transition-colors duration-150 hover:border-[rgba(167,139,250,0.34)]"
      >
        <button
          type="button"
          onClick={() => toggleCategory(key)}
          aria-expanded={isOpen}
          className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-[rgba(139,92,246,0.09)]"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[#A78BFA]/25 bg-[#8B5CF6]/15 text-[#C4B5FD]">
              <Icon size={14} />
            </span>
            <div className="min-w-0">
              <h4 className="truncate text-[12.5px] font-semibold text-[#F1F5FF]">
                {title}
              </h4>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            <span className="font-mono text-[11px] tabular-nums text-[#C4B5FD]">
              {countLabel}
            </span>
            {isOpen ? (
              <ChevronDown size={15} className="text-[#A78BFA]" />
            ) : (
              <ChevronRight size={15} className="text-[#98A8CA]" />
            )}
          </div>
        </button>

        <div
          className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none ${
            isOpen ? 'visible grid-rows-[1fr] opacity-100' : 'invisible grid-rows-[0fr] opacity-0'
          }`}
          aria-hidden={!isOpen}
        >
          <div className="min-h-0 overflow-hidden">
            <div className="border-t border-[rgba(148,163,214,0.12)] px-3.5 py-3">
              {content}
            </div>
          </div>
        </div>
      </section>
    );
  };

  const depHeaderSummary =
    unverifiableCount > 0 && depsSummary.installedVerifiedCount === 0
      ? `${depsSummary.totalCount} (${unverifiableCount} no verificables)`
      : `${depsSummary.totalCount} (${depsSummary.installedVerifiedCount} comprobadas)`;

  const fullCategoriesBody = (
    <div className="space-y-2.5">
      {/* A. Lenguajes y formatos — Redesigned clean grouped cards without repetitive borders */}
      {renderAccordionSection(
        'languages',
        'A. Lenguajes y formatos',
        `${filteredLanguages.length} detectado(s)`,
        Code2,
        groupedLanguages.length === 0 ? (
          <p className="text-[12px] text-[#98A8CA]">
            No se detectaron lenguajes o formatos que coincidan con el filtro.
          </p>
        ) : (
          <div className="space-y-4">
            {groupedLanguages.map((group) => {
              const GroupIcon = group.Icon;
              return (
                <div key={group.id} className="space-y-2">
                  <div className="flex items-center justify-between gap-2 border-b border-[rgba(148,163,214,0.1)] pb-1.5">
                    <div className={`flex items-center gap-1.5 text-[11px] font-semibold tracking-wider uppercase ${group.accentClass}`}>
                      <GroupIcon size={12} className="shrink-0" />
                      <span>{group.title}</span>
                    </div>
                    <span className="font-mono text-[10.5px] tabular-nums text-[#64759B]">
                      {group.items.length}
                    </span>
                  </div>

                  <div
                    className={`grid items-stretch gap-2.5 ${
                      variant === 'full'
                        ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3'
                        : 'grid-cols-1 sm:grid-cols-2'
                    }`}
                  >
                    {group.items.map((item) => {
                      const glyph = getLanguageIconGlyph(item);
                      const sampleFile = item.sampleFiles[0] || '';
                      return (
                        <div
                          key={item.id}
                          className="flex h-full flex-col justify-between rounded-xl border border-[rgba(148,163,214,0.16)] bg-[rgba(9,13,27,0.82)] p-3 transition-colors duration-150 hover:border-[rgba(167,139,250,0.34)]"
                        >
                          <div className="flex items-start justify-between gap-2.5">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <span
                                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border font-mono text-[11px] font-bold tracking-tight ${group.iconBgClass}`}
                                aria-hidden="true"
                              >
                                {glyph || <GroupIcon size={15} />}
                              </span>
                              <div className="min-w-0">
                                <div
                                  className="truncate text-[13px] font-semibold text-[#F1F5FF]"
                                  title={item.name}
                                >
                                  {item.name}
                                </div>
                                <div
                                  className="truncate text-[11px] text-[#98A8CA]"
                                  title={item.kindLabel}
                                >
                                  {item.kindLabel}
                                </div>
                              </div>
                            </div>

                            <div className="shrink-0 text-right font-mono tabular-nums">
                              <div className="text-[11.5px] font-semibold text-[#DDD6FE]">
                                {item.fileCount} {item.fileCount === 1 ? 'arch.' : 'archs.'}
                              </div>
                              <div className="text-[10.5px] text-[#98A8CA]">
                                {formatBytes(item.totalBytes)}
                              </div>
                            </div>
                          </div>

                          <div className="mt-3 flex items-center justify-between gap-2 border-t border-[rgba(148,163,214,0.1)] pt-2 font-mono text-[10.5px]">
                            <span
                              className="max-w-[42%] shrink-0 truncate text-[#C4B5FD]"
                              title={item.extensions.join(', ')}
                            >
                              {item.extensions.join(', ')}
                            </span>
                            {sampleFile ? (
                              <span
                                className="min-w-0 truncate text-right text-[#64759B]"
                                title={item.sampleFiles.join(', ')}
                              >
                                {sampleFile}
                              </span>
                            ) : (
                              <span className="text-[#64759B]">—</span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )
      )}

      {/* B. Tecnologías, frameworks y runtime */}
      {renderAccordionSection(
        'frameworks',
        'B. Tecnologías, frameworks y runtime',
        `${filteredFrameworks.length} detectada(s)`,
        Cpu,
        filteredFrameworks.length === 0 ? (
          <p className="text-[12px] text-[#98A8CA]">
            No se detectaron frameworks, bibliotecas base o runtimes específicos en código, configuraciones ni manifiestos.
          </p>
        ) : (
          <div className="grid grid-cols-1 items-stretch gap-2.5 sm:grid-cols-2">
            {filteredFrameworks.map((fw) => {
              const evidenceTags = getFrameworkEvidenceTags(fw);
              return (
                <div
                  key={fw.id}
                  className="flex h-full flex-col justify-between gap-2 rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.78)] p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-1.5">
                        <span className="text-[13px] font-semibold text-[#F1F5FF]">
                          {fw.name}
                        </span>
                        {fw.version && (
                          <span className="font-mono text-[11px] text-[#C4B5FD]">
                            {fw.version}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-[#98A8CA]">{fw.categoryLabel}</div>
                    </div>

                    <div
                      className={`inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium ${
                        fw.status === 'verified' ? 'text-emerald-300' : 'text-amber-300'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          fw.status === 'verified' ? 'bg-emerald-400' : 'bg-amber-400'
                        }`}
                      />
                      <span>{fw.status === 'verified' ? 'Uso comprobado' : 'Solo declarada'}</span>
                    </div>
                  </div>

                  <div className="space-y-1 border-t border-[rgba(148,163,214,0.1)] pt-2">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10.5px]">
                      {evidenceTags.map((tag) => (
                        <span
                          key={tag.label}
                          className={
                            tag.active
                              ? 'font-medium text-[#DDD6FE]'
                              : 'text-[#64759B] line-through decoration-[#64759B]/50'
                          }
                        >
                          {tag.active ? '✓ ' : ''}
                          {tag.label}
                        </span>
                      ))}
                    </div>
                    {fw.evidence.length > 0 && (
                      <div
                        className="truncate font-mono text-[10.5px] text-[#64759B]"
                        title={fw.evidence.join(' · ')}
                      >
                        {fw.evidence.join(' · ')}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )
      )}

      {/* C. Librerías y dependencias */}
      {renderAccordionSection(
        'dependencies',
        'C. Librerías y dependencias',
        depHeaderSummary,
        Package,
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] px-3 py-2 text-[11.5px]">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums text-[#CBD5E1]">
              <span>
                Declaradas: <strong className="font-mono text-[#F1F5FF]">{depsSummary.totalCount}</strong>
              </span>
              <span className="text-emerald-300">
                Instaladas: <strong className="font-mono">{depsSummary.installedVerifiedCount}</strong>
              </span>
              <span className="text-[#BAE6FD]">
                Lockfile: <strong className="font-mono">{depsSummary.lockfileResolvedCount}</strong>
              </span>
              {depsSummary.declaredOnlyCount > 0 && (
                <span className="text-amber-300">
                  No instaladas: <strong className="font-mono">{depsSummary.declaredOnlyCount}</strong>
                </span>
              )}
              {unverifiableCount > 0 && (
                <span className="text-slate-300">
                  No verificables: <strong className="font-mono">{unverifiableCount}</strong>
                </span>
              )}
              {depsSummary.packageManagers.length > 0 && (
                <span className="text-[#C4B5FD]">
                  Gestor: {depsSummary.packageManagers.join(', ')}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  { id: 'all', label: 'Todas' },
                  { id: 'production', label: `Prod (${depsSummary.productionCount})` },
                  { id: 'development', label: `Dev (${depsSummary.developmentCount})` },
                  ...(depsSummary.installedVerifiedCount > 0
                    ? [{ id: 'installed' as const, label: `Instaladas (${depsSummary.installedVerifiedCount})` }]
                    : []),
                  ...(unverifiableCount > 0
                    ? [{ id: 'unverifiable' as const, label: `No verificables (${unverifiableCount})` }]
                    : []),
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setDepFilter(tab.id)}
                  className={`rounded border px-2 py-0.5 text-[10.5px] font-medium tabular-nums transition-colors ${
                    depFilter === tab.id
                      ? 'border-[#A78BFA]/45 bg-[#8B5CF6]/20 text-[#DDD6FE]'
                      : 'border-transparent text-[#98A8CA] hover:bg-slate-800/60 hover:text-[#F1F5FF]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {envNote && (
            <div className="flex items-start gap-2 rounded-lg border border-slate-500/28 bg-slate-800/35 px-3 py-2 text-[11.5px] text-slate-200">
              <Info size={14} className="mt-0.5 shrink-0 text-[#BAE6FD]" />
              <div className="min-w-0">
                <span className="font-medium text-[#F1F5FF]">Verificación de instalación: </span>
                <span className="text-[#CBD5E1]">{envNote}</span>
              </div>
            </div>
          )}

          {depsSummary.lockfilesDetected.length > 0 && (
            <div className="font-mono text-[11px] text-[#98A8CA]">
              Archivos de bloqueo detectados: {depsSummary.lockfilesDetected.join(', ')}
            </div>
          )}

          {filteredDependencies.length === 0 ? (
            <p className="text-[12px] text-[#98A8CA]">
              {depsSummary.totalCount === 0
                ? 'No se detectaron manifiestos de dependencias (package.json, requirements.txt, pyproject.toml, Cargo.toml, go.mod, etc.).'
                : 'Ninguna dependencia coincide con el filtro actual.'}
            </p>
          ) : (
            <div className="tahoe-table-wrap max-h-80 overflow-x-auto overflow-y-auto rounded-lg border border-[var(--border-hairline)]">
              <table className="w-full min-w-[680px] border-collapse text-left text-[11.5px]">
                <thead className="sticky top-0 z-10 bg-[#0d1224] text-[10.5px] tracking-wider text-[#98A8CA] uppercase">
                  <tr className="border-b border-[var(--border-hairline)]">
                    <th className="w-[27%] px-3 py-2 font-semibold">Librería</th>
                    <th className="w-[15%] px-3 py-2 font-semibold">Versión</th>
                    <th className="w-[15%] px-3 py-2 font-semibold">Tipo</th>
                    <th className="w-[22%] px-3 py-2 font-semibold">Instalación</th>
                    <th className="w-[21%] px-3 py-2 font-semibold">Uso</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {filteredDependencies.map((dep) => {
                    const statusInfo = getInstallStatusInfo(dep);
                    const usageText =
                      dep.usageLabel ||
                      (dep.usedInCode ? 'Importada en código' : 'Declarada sin import directo');
                    return (
                      <tr
                        key={`${dep.ecosystem}-${dep.sourceFile}-${dep.dependencyType}-${dep.name}`}
                        className="hover:bg-[rgba(139,92,246,0.06)]"
                      >
                        <td className="px-3 py-2 align-top">
                          <div className="break-words font-mono font-medium text-[#F1F5FF]">
                            {dep.name}
                          </div>
                          {dep.description && (
                            <div className="mt-0.5 text-[10.5px] leading-snug text-[#98A8CA]">
                              {dep.description}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2 align-top font-mono tabular-nums text-[#C4B5FD]">
                          <div className="break-words">{dep.version || 'sin especificar'}</div>
                          {dep.lockfileVersion && dep.lockfileVersion !== dep.version && (
                            <div className="mt-0.5 break-words text-[10px] text-[#64759B]">
                              lock: {dep.lockfileVersion}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2 align-top text-[#CBD5E1]">
                          <div>{getDepTypeLabel(dep.dependencyType)}</div>
                          <div className="font-mono text-[10px] text-[#64759B]">{dep.ecosystem}</div>
                        </td>
                        <td className={`px-3 py-2 align-top font-medium ${statusInfo.className}`}>
                          <div className="inline-flex items-center gap-1.5">
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusInfo.dotClassName}`}
                            />
                            <span>{statusInfo.label}</span>
                          </div>
                        </td>
                        <td className="px-3 py-2 align-top">
                          <div
                            className={`text-[11px] font-medium ${
                              dep.usedInCode ? 'text-emerald-300' : 'text-[#CBD5E1]'
                            }`}
                          >
                            {usageText}
                          </div>
                          <div
                            className="mt-0.5 break-all font-mono text-[10px] text-[#64759B]"
                            title={dep.sourceFile}
                          >
                            {dep.sourceFile}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* D. Herramientas y configuración */}
      {renderAccordionSection(
        'tools',
        'D. Herramientas y configuración',
        `${filteredTools.length} archivo(s)`,
        Settings2,
        filteredTools.length === 0 ? (
          <p className="text-[12px] text-[#98A8CA]">
            No se detectaron archivos de configuración o tooling específicos en el proyecto.
          </p>
        ) : (
          <div className="space-y-2">
            {filteredTools.map((tool) => (
              <div
                key={tool.path}
                className="flex flex-col gap-1 rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.72)] px-3 py-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="break-all font-mono text-[12px] font-semibold text-[#C4B5FD]">
                      {tool.path}
                    </span>
                    <span className="text-[12px] font-medium text-[#F1F5FF]">
                      · {tool.name}
                    </span>
                  </div>
                  <span className="font-mono text-[10.5px] text-[#98A8CA]">
                    {tool.categoryLabel} · {tool.detectedType}
                  </span>
                </div>
                <p className="text-[11.5px] leading-relaxed text-[#CBD5E1]">{tool.role}</p>
              </div>
            ))}
          </div>
        )
      )}

      {/* E. Documentación y recursos */}
      {renderAccordionSection(
        'resources',
        'E. Documentación y recursos',
        `${inventory.documentationAndResources.totalFiles} archivo(s) · ${formatBytes(inventory.documentationAndResources.totalBytes)}`,
        BookOpen,
        filteredResources.length === 0 ? (
          <p className="text-[12px] text-[#98A8CA]">
            No se detectaron archivos de documentación ni recursos multimedia/datos adicionales.
          </p>
        ) : (
          <div className="grid grid-cols-1 items-stretch gap-2.5 sm:grid-cols-2">
            {filteredResources.map((res) => (
              <div
                key={res.id}
                className="flex h-full flex-col justify-between gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.72)] px-3 py-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-[12.5px] font-semibold text-[#F1F5FF]">
                      {res.name}
                    </div>
                    <div className="text-[10.5px] text-[#A78BFA]">{res.kindLabel}</div>
                  </div>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-[#C4B5FD]">
                    {res.fileCount} arch. · {formatBytes(res.totalBytes)}
                  </span>
                </div>
                <div className="font-mono text-[10.5px] text-[#98A8CA]">
                  {res.extensions.join(', ')}
                </div>
                {res.sampleFiles.length > 0 && (
                  <div className="truncate font-mono text-[10.5px] text-[#64759B]" title={res.sampleFiles.join(', ')}>
                    {res.sampleFiles.join(', ')}
                  </div>
                )}
              </div>
            ))}
          </div>
        )
      )}

      {/* F. Estructura del proyecto */}
      {renderAccordionSection(
        'structure',
        'F. Estructura del proyecto',
        `${inventory.structure.totalAnalyzedFiles} arch. · ${inventory.structure.totalDirectories} carpetas`,
        FolderTree,
        <div className="space-y-3 text-[12px]">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {[
              { label: 'Código fuente', value: inventory.structure.filesByCategory.code },
              { label: 'Estilos y HTML', value: inventory.structure.filesByCategory.stylesAndMarkup },
              { label: 'Datos y config', value: inventory.structure.filesByCategory.dataAndConfig },
              { label: 'Documentación', value: inventory.structure.filesByCategory.documentation },
              { label: 'Recursos / media', value: inventory.structure.filesByCategory.assetsAndMedia },
              { label: 'Otros', value: inventory.structure.filesByCategory.other },
            ].map((cell) => (
              <div
                key={cell.label}
                className="rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.72)] px-2.5 py-2"
              >
                <div className="text-[10.5px] text-[#98A8CA]">{cell.label}</div>
                <div className="mt-0.5 font-mono text-[14px] font-semibold tabular-nums text-[#F1F5FF]">
                  {cell.value}
                </div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
              <div className="mb-1.5 text-[11px] font-semibold text-[#C4B5FD]">
                Directorios principales
              </div>
              {inventory.structure.mainDirectories.length === 0 ? (
                <p className="text-[11.5px] text-[#64759B]">Sin archivos detectados.</p>
              ) : (
                <ul className="space-y-1 font-mono text-[11px]">
                  {inventory.structure.mainDirectories.slice(0, 10).map((dir) => (
                    <li key={dir.name} className="flex items-center justify-between text-[#CBD5E1]">
                      <span className="truncate">{dir.name}</span>
                      <span className="shrink-0 tabular-nums text-[#A78BFA]">{dir.fileCount}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
              <div className="mb-1.5 text-[11px] font-semibold text-[#C4B5FD]">
                Extensiones detectadas
              </div>
              {inventory.structure.detectedExtensions.length === 0 ? (
                <p className="text-[11.5px] text-[#64759B]">Sin extensiones detectadas.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                  {inventory.structure.detectedExtensions.slice(0, 18).map((ext) => (
                    <span
                      key={ext.ext}
                      className="rounded border border-[var(--border-hairline)] bg-[rgba(19,26,48,0.75)] px-2 py-0.5 tabular-nums text-[#CBD5E1]"
                    >
                      {ext.ext}: <strong className="text-[#DDD6FE]">{ext.count}</strong>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[rgba(167,139,250,0.2)] bg-[rgba(139,92,246,0.08)] px-3 py-2 text-[11.5px] text-[#DDD6FE]">
            <div className="flex items-center gap-2">
              <Lock size={13} className="shrink-0 text-[#A78BFA]" />
              <span>
                Exclusiones automáticas:{' '}
                <strong className="font-mono tabular-nums">
                  {inventory.structure.excludedDirectoriesCount}
                </strong>{' '}
                carpeta(s) generada(s)/dependencias omitida(s)
                {inventory.structure.excludedDirectories.length > 0
                  ? ` (${inventory.structure.excludedDirectories.slice(0, 5).join(', ')})`
                  : ''}
                {' · '}
                <strong className="font-mono tabular-nums">
                  {inventory.structure.excludedSensitiveFilesCount}
                </strong>{' '}
                archivo(s) sensible(s) protegido(s) sin lectura
              </span>
            </div>
            <span className="font-mono text-[10.5px] text-[#98A8CA]">
              {formatBytes(inventory.structure.totalAnalyzedBytes)} analizados
            </span>
          </div>
        </div>
      )}
    </div>
  );

  // COMPACT MODE (Used inside each project card in Proyectos Hub)
  if (variant === 'compact') {
    const verifiedFrameworks = inventory.frameworksAndTechnologies.filter(
      (f) => f.status === 'verified'
    );
    const displayFrameworks =
      verifiedFrameworks.length > 0 ? verifiedFrameworks : inventory.frameworksAndTechnologies;

    return (
      <div className="rounded-xl border border-[rgba(167,139,250,0.24)] bg-[linear-gradient(155deg,rgba(20,24,48,0.82)_0%,rgba(10,14,29,0.88)_100%)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[#A78BFA]/30 bg-[#8B5CF6]/18 text-[#C4B5FD]">
              <Boxes size={13} />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-[11.5px] font-semibold tracking-wide text-[#E9D5FF] uppercase">
                  Estado tecnológico
                </span>
                <span className="font-mono text-[10.5px] tabular-nums text-[#98A8CA]">
                  {inventory.structure.totalAnalyzedFiles} arch. reales
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {onRefresh && (
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                title={`Actualizar análisis tecnológico (último: ${formatAnalyzedAt(inventory.analyzedAt)})`}
                className="btn-base btn-ghost px-1.5 py-1 text-[11px] text-[#C4B5FD] hover:text-[#F1F5FF]"
              >
                <RefreshCw size={11} className={loading ? 'animate-spin' : ''} />
              </button>
            )}
            <button
              type="button"
              onClick={() => setCompactExpanded((prev) => !prev)}
              aria-expanded={compactExpanded}
              className="btn-base border-[#A78BFA]/30 bg-[#8B5CF6]/14 px-2 py-1 text-[11px] text-[#E9D5FF] hover:border-[#A78BFA]/55 hover:bg-[#8B5CF6]/24"
            >
              {compactExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>{compactExpanded ? 'Ocultar detalle' : 'Explorar inventario'}</span>
            </button>
            {onOpenFullView && (
              <button
                type="button"
                onClick={onOpenFullView}
                title="Abrir ficha tecnológica completa del proyecto"
                className="btn-base px-2 py-1 text-[11px] text-[#BAE6FD]"
              >
                <ExternalLink size={11} />
                <span>Ficha completa</span>
              </button>
            )}
          </div>
        </div>

        {/* Real detected summary strip */}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {displayFrameworks.slice(0, 4).map((fw) => (
            <span
              key={fw.id}
              title={`${fw.categoryLabel} (${fw.status === 'verified' ? 'Uso comprobado' : 'Solo declarada'})`}
              className="inline-flex items-center gap-1 rounded-md border border-[#A78BFA]/35 bg-[#8B5CF6]/16 px-2 py-0.5 font-mono text-[10.5px] font-medium text-[#E9D5FF]"
            >
              <CheckCircle2 size={10} className={fw.status === 'verified' ? 'text-emerald-300' : 'text-amber-300'} />
              {fw.name}
            </span>
          ))}
          {inventory.languagesAndFormats.slice(0, 5).map((lang) => (
            <span
              key={lang.id}
              title={`${lang.kindLabel}: ${lang.fileCount} archivo(s)`}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10.5px] tabular-nums ${getLanguageKindTone(lang.kind)}`}
            >
              <span>{lang.name}</span>
              <span className="opacity-75">{lang.fileCount}</span>
            </span>
          ))}
          {inventory.languagesAndFormats.length === 0 && displayFrameworks.length === 0 && (
            <span className="text-[11px] text-[#98A8CA]">
              Sin archivos de código o formatos detectados aún.
            </span>
          )}
        </div>

        {/* 5-category real metric counters */}
        <div className="mt-2.5 grid grid-cols-5 gap-1.5 border-t border-[rgba(148,163,214,0.12)] pt-2 text-[10.5px] tabular-nums">
          <div className="min-w-0">
            <div className="truncate text-[#64759B]">Leng./Fmt.</div>
            <div className="font-mono font-semibold text-[#F1F5FF]">
              {inventory.languagesAndFormats.length}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate text-[#64759B]">Tecnologías</div>
            <div className="font-mono font-semibold text-[#DDD6FE]">
              {inventory.frameworksAndTechnologies.length}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate text-[#64759B]">Deps.</div>
            <div
              className="font-mono font-semibold text-[#BAE6FD]"
              title={envNote || undefined}
            >
              {depsSummary.totalCount}
              {unverifiableCount > 0 && depsSummary.installedVerifiedCount === 0 ? ' (s/nm)' : ''}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate text-[#64759B]">Configs</div>
            <div className="font-mono font-semibold text-[#F1F5FF]">
              {inventory.toolsAndConfig.length}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate text-[#64759B]">Recursos</div>
            <div className="font-mono font-semibold text-[#F1F5FF]">
              {inventory.documentationAndResources.totalFiles}
            </div>
          </div>
        </div>

        {/* Smooth CSS transition for Explorar inventario / Ocultar detalle */}
        <div
          className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none ${
            compactExpanded
              ? 'visible grid-rows-[1fr] opacity-100'
              : 'invisible grid-rows-[0fr] opacity-0'
          }`}
          aria-hidden={!compactExpanded}
        >
          <div className="min-h-0 overflow-hidden">
            <div className="mt-3 space-y-2.5 border-t border-[rgba(167,139,250,0.18)] pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#98A8CA]">
                <span>
                  Actualizado:{' '}
                  <span className="font-mono text-[#CBD5E1]">{formatAnalyzedAt(inventory.analyzedAt)}</span>
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={expandAllCategories}
                    className="text-[11px] text-[#C4B5FD] hover:underline"
                  >
                    Expandir todo
                  </button>
                  <span aria-hidden="true" className="text-[#64759B]">·</span>
                  <button
                    type="button"
                    onClick={collapseAllCategories}
                    className="text-[11px] text-[#98A8CA] hover:underline"
                  >
                    Contraer
                  </button>
                </div>
              </div>
              {fullCategoriesBody}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // FULL MODE (Used in Administrar y Versiones -> Estado Tecnológico)
  const overviewDepBreakdown =
    unverifiableCount > 0 && depsSummary.installedVerifiedCount === 0
      ? `${unverifiableCount} no verificables en este entorno`
      : `${depsSummary.installedVerifiedCount} comprobadas · ${depsSummary.lockfileResolvedCount} lockfile · ${depsSummary.declaredOnlyCount} no inst.`;

  return (
    <div className="surface-panel space-y-4 rounded-xl border border-[rgba(167,139,250,0.24)] p-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#A78BFA]/35 bg-[#8B5CF6]/18 text-[#C4B5FD]">
              <FileCode2 size={16} />
            </span>
            <div>
              <h3 className="font-display text-[15.5px] font-semibold text-[#F1F5FF]">
                Estado tecnológico del proyecto
              </h3>
              <p className="text-[11.5px] text-[#98A8CA]">
                Inventario real calculado directamente desde los archivos en disco (no depende de metadatos declarativos).
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="text-right font-mono text-[11px] tabular-nums text-[#98A8CA]">
            <div>Última actualización: {formatAnalyzedAt(inventory.analyzedAt)}</div>
            <div className="flex items-center justify-end gap-1 text-[10.5px] text-[#A78BFA]">
              <ShieldCheck size={11} />
              <span>Huella {inventory.fingerprint.slice(0, 10)}</span>
            </div>
          </div>
          {onRefresh && (
            <button
              type="button"
              disabled={loading}
              onClick={onRefresh}
              className="btn-base border-[#A78BFA]/40 bg-[#8B5CF6]/18 py-1.5 text-[12px] text-[#E9D5FF] hover:bg-[#8B5CF6]/28 disabled:opacity-50"
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
              {loading ? 'Analizando...' : 'Actualizar inventario'}
            </button>
          )}
        </div>
      </div>

      {/* Overview Stats Strip */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
        <div className="rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.72)] px-3.5 py-2.5">
          <div className="text-[11px] text-[#98A8CA]">Archivos analizados</div>
          <div className="mt-0.5 font-mono text-[17px] font-bold tabular-nums text-[#F1F5FF]">
            {inventory.structure.totalAnalyzedFiles}
          </div>
          <div className="font-mono text-[10.5px] tabular-nums text-[#64759B]">
            {inventory.structure.totalDirectories} carpeta(s)
          </div>
        </div>

        <div className="rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.72)] px-3.5 py-2.5">
          <div className="text-[11px] text-[#98A8CA]">Lenguajes y formatos</div>
          <div className="mt-0.5 font-mono text-[17px] font-bold tabular-nums text-[#DDD6FE]">
            {inventory.languagesAndFormats.length}
          </div>
          <div className="font-mono text-[10.5px] tabular-nums text-[#64759B]">
            {programmingLangs.length} código/UI · {dataAndDocFormats.length} datos/docs
          </div>
        </div>

        <div className="rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.72)] px-3.5 py-2.5">
          <div className="text-[11px] text-[#98A8CA]">Tecnologías y stack</div>
          <div className="mt-0.5 font-mono text-[17px] font-bold tabular-nums text-[#C4B5FD]">
            {inventory.frameworksAndTechnologies.length}
          </div>
          <div className="font-mono text-[10.5px] tabular-nums text-[#64759B]">
            {inventory.frameworksAndTechnologies.filter((f) => f.status === 'verified').length} comprobada(s)
          </div>
        </div>

        <div className="rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.72)] px-3.5 py-2.5">
          <div className="text-[11px] text-[#98A8CA]">Dependencias</div>
          <div className="mt-0.5 font-mono text-[17px] font-bold tabular-nums text-[#BAE6FD]">
            {depsSummary.totalCount}
          </div>
          <div className="truncate font-mono text-[10.5px] tabular-nums text-[#64759B]" title={overviewDepBreakdown}>
            {overviewDepBreakdown}
          </div>
        </div>

        <div className="rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.72)] px-3.5 py-2.5">
          <div className="text-[11px] text-[#98A8CA]">Herramientas y recursos</div>
          <div className="mt-0.5 font-mono text-[17px] font-bold tabular-nums text-[#F1F5FF]">
            {inventory.toolsAndConfig.length + inventory.documentationAndResources.totalFiles}
          </div>
          <div className="font-mono text-[10.5px] tabular-nums text-[#64759B]">
            {inventory.toolsAndConfig.length} configs · {inventory.documentationAndResources.totalFiles} recursos
          </div>
        </div>
      </div>

      {/* Filter & Expand Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative min-w-0 flex-1 sm:max-w-sm">
          <Search
            size={13}
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[#64759B]"
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filtrar lenguajes, dependencias, configs..."
            className="field-input w-full py-1.5 pl-8 text-[12px]"
          />
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={expandAllCategories}
            className="btn-base px-2.5 py-1 text-[11.5px] text-[#C4B5FD]"
          >
            Expandir todas
          </button>
          <button
            type="button"
            onClick={collapseAllCategories}
            className="btn-base px-2.5 py-1 text-[11.5px] text-[#98A8CA]"
          >
            Contraer todas
          </button>
        </div>
      </div>

      {/* 6 Independent Expandable Category Cards */}
      {fullCategoriesBody}
    </div>
  );
}
