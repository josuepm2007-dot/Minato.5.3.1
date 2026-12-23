import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bundlePreviewModuleWithEsbuild,
  hasJsxOrTsSyntaxInJs,
  normalizeValidationStageStatus,
} from '../server/capabilities/livePreviewValidator.ts';
import { validateThreeJsProjectStatic } from '../server/capabilities/toolRegistry.ts';
import { SPECIALIZED_AGENT_CATALOG } from '../server/engineering/agents/catalog.ts';
import {
  checkTypeScriptSyntax,
  countDelimiterBalance,
} from '../server/engineering/incrementalBuilder.ts';
import {
  analyzeAutonomousRequest,
  evaluateMidRunAdaptation,
  hasNonNegatedPattern,
  selectAutonomousTeam,
  stripCheckpointAndPastedNoise,
} from '../server/orchestrator/autonomousDirector.ts';
import type { AgentProfile } from '../server/types.ts';

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

const catalogAgents = SPECIALIZED_AGENT_CATALOG as unknown as AgentProfile[];

describe('MINATO 4.9.0 Integral Repair Audit Regressions', () => {
  describe('Dynamic agent selection & negation awareness', () => {
    it('does NOT trigger all 40 agents when negated ("no actives los 40 agentes")', () => {
      expect(
        hasNonNegatedPattern(
          'no actives innecesariamente los 40 agentes en esta tarea',
          /(todos los agentes|(?:32|40) agentes|equipo completo)/i
        )
      ).toBe(false);
      expect(
        hasNonNegatedPattern(
          'usa los 40 agentes para esta auditoría integral',
          /(todos los agentes|(?:32|40) agentes|equipo completo)/i
        )
      ).toBe(true);

      const sel = selectAutonomousTeam({
        allAgents: catalogAgents,
        instruction: 'Corrige el error en app.js. No actives los 40 agentes ni el equipo completo.',
        allowWorkspaceWrite: true,
        selectionScope: 'catalog',
        coordinationMode: 'auto',
      });
      expect(sel.selectedAgents.length).toBeGreaterThanOrEqual(1);
      expect(sel.selectedAgents.length).toBeLessThanOrEqual(4);
      expect(sel.analysis.requestKind).toBe('bugfix_build');
    });

    it('keeps a small frontend/canvas bugfix in bugfix_build with minimal team (1-2 agents)', () => {
      const sel = selectAutonomousTeam({
        allAgents: catalogAgents,
        instruction: 'Arregla this.canvas is null en game.js',
        allowWorkspaceWrite: true,
        selectionScope: 'catalog',
        coordinationMode: 'auto',
      });
      expect(sel.analysis.requestKind).toBe('bugfix_build');
      expect(sel.analysis.complexityLevel).toBe('simple');
      expect(sel.selectedAgents.length).toBeGreaterThanOrEqual(1);
      expect(sel.selectedAgents.length).toBeLessThanOrEqual(2);
    });

    it('does NOT escalate a long bug report or checkpoint resume to enterprise_platform', () => {
      const longBugReport = [
        'Corrige el error de renderizado en preview.tsx donde el estado inicial queda indefinido después de recargar la vista previa.',
        'Cuando abro el componente principal y hago clic varias veces en el botón de reinicio se produce un fallo intermitente en consola.',
        'Necesito una reparación puntual sobre el archivo existente sin rehacer la aplicación ni cambiar otros módulos que ya funcionan bien.',
        'Verifica únicamente que el archivo quede limpio y sin errores de sintaxis ni referencias nulas al inicializar el elemento canvas.',
        'at mountCanvas (src/preview.tsx:42:13)',
        'at HTMLButtonElement.onClick (src/preview.tsx:88:7)',
        '[REANUDACIÓN DESDE CHECKPOINT chk-abc · RONDA 2]',
        'NO repitas el trabajo ya completado; avanza con enterprise multi-tenant full-stack todos los agentes 40 agentes',
      ].join('\n');

      const stripped = stripCheckpointAndPastedNoise(longBugReport);
      expect(stripped).not.toContain('[REANUDACIÓN DESDE CHECKPOINT');
      expect(stripped).not.toContain('at mountCanvas');

      const analysis = analyzeAutonomousRequest(longBugReport, { allowWorkspaceWrite: true });
      expect(analysis.requestKind).not.toBe('enterprise_platform');
      expect(analysis.wantsFullEnterpriseTeam).toBe(false);
    });

    it('still allows activating all 40 agents when explicitly and affirmatively requested', () => {
      const sel = selectAutonomousTeam({
        allAgents: catalogAgents,
        instruction: 'Audita la plataforma enterprise completa usando todos los agentes disponibles (40 agentes).',
        allowWorkspaceWrite: false,
        selectionScope: 'catalog',
        coordinationMode: 'auto',
      });
      expect(sel.analysis.requestKind).toBe('enterprise_platform');
      expect(sel.selectedAgents.length).toBe(catalogAgents.length);
    });

    it('does NOT recruit build-fixer or appsec-auditor from negated descriptive prose', () => {
      const adaptation = evaluateMidRunAdaptation({
        allAgents: catalogAgents,
        activeAgentIds: new Set(['agent-developer']),
        completedExecutions: [
          {
            agentId: 'agent-developer',
            agentName: 'Developer',
            role: 'developer',
            providerName: 'test',
            modelId: 'test',
            status: 'completed',
            durationMs: 100,
            output:
              'Revisión final: no se encontraron errores de sintaxis, 0 vulnerabilidades detectadas, sin secretos ni api key expuestos y pruebas pasaron limpiamente.',
            touchedFiles: ['src/app.ts'],
            toolLogs: [],
          },
        ],
        pendingAgents: [],
        liveNotes: [],
        roundNumber: 1,
        currentWaveIndex: 0,
        hadAuditorErrors: false,
        contradictions: [],
        allowWorkspaceWrite: true,
      });
      expect(adaptation.recruit.length).toBe(0);
    });
  });

  describe('Live Preview JSX / TS-in-JS bundling & static checks', () => {
    it('bundles JSX inside a .js file without failing with "JSX syntax extension is not currently enabled"', async () => {
      const dir = makeTmpDir('minato-jsx-in-js-');
      const entry = path.join(dir, 'app.js');
      fs.writeFileSync(
        entry,
        `export function Greeting() { return <div>Hola MINATO</div>; }\nconsole.log(Greeting);\n`,
        'utf-8'
      );
      const result = await bundlePreviewModuleWithEsbuild(entry, dir, true, { minify: false });
      expect(result.code).toContain('Hola MINATO');
    });

    it('bundles TypeScript non-null assertion (!) inside a .js file cleanly', async () => {
      const dir = makeTmpDir('minato-ts-in-js-');
      const entry = path.join(dir, 'main.js');
      fs.writeFileSync(
        entry,
        `export function getLen(el) { const safe = el!; return safe.toString().length; }\nconsole.log(getLen('ok'));\n`,
        'utf-8'
      );
      const result = await bundlePreviewModuleWithEsbuild(entry, dir, true, { minify: false });
      expect(result.code).toContain('getLen');
    });

    it('refuses to mask an HTML document accidentally saved as a .js file', async () => {
      const dir = makeTmpDir('minato-html-as-js-');
      const entry = path.join(dir, 'broken.js');
      fs.writeFileSync(entry, `<!DOCTYPE html><html><body>Not JS</body></html>`, 'utf-8');
      await expect(bundlePreviewModuleWithEsbuild(entry, dir, true)).rejects.toThrow();
      expect(hasJsxOrTsSyntaxInJs(`<!DOCTYPE html><html><body>Not JS</body></html>`)).toBe(false);
    });

    it('detects JSX fragments and TS non-null syntax via hasJsxOrTsSyntaxInJs', () => {
      expect(hasJsxOrTsSyntaxInJs('export const x = () => <><span>ok</span></>;')).toBe(true);
      expect(hasJsxOrTsSyntaxInJs('const ctx = canvas!.getContext("2d");')).toBe(true);
      expect(hasJsxOrTsSyntaxInJs('class App { canvas!: HTMLCanvasElement; }')).toBe(true);
      expect(hasJsxOrTsSyntaxInJs('export const add = (a, b) => a + b;')).toBe(false);
    });

    it('flags unguarded canvas dereferences as a warning in validateThreeJsProjectStatic', () => {
      const dir = makeTmpDir('minato-canvas-check-');
      fs.writeFileSync(
        path.join(dir, 'scene.js'),
        `import * as THREE from 'three';\nclass Engine {\n  init() {\n    this.canvas = document.getElementById('gameCanvas');\n    const ctx = this.canvas.getContext('webgl2');\n    return new THREE.Scene();\n  }\n}\n`,
        'utf-8'
      );
      const report = validateThreeJsProjectStatic(dir);
      expect(report.findings.some((f) => /canvas nulo/i.test(f.message))).toBe(true);
    });
  });

  describe('Incremental builder delimiter & syntax checks', () => {
    it('counts regex literals and nested template literal expressions accurately', () => {
      const code = [
        'const rx = /[{(]/g;',
        'const msg = `val=${fn({ a: [1, 2] })}`;',
        'function fn(x) { return x.a.length; }',
      ].join('\n');
      const bal = countDelimiterBalance(code, '.js');
      expect(bal.braces).toBe(0);
      expect(bal.parens).toBe(0);
      expect(bal.brackets).toBe(0);
      expect(bal.unclosedString).toBe(false);
    });

    it('accepts valid JSX in .js files in checkTypeScriptSyntax while still rejecting broken code', () => {
      const validJsx = 'export const View = () => <div className="ok">Hello</div>;\n';
      expect(checkTypeScriptSyntax('src/view.js', validJsx)).toEqual([]);

      const brokenJs = 'export function bad( { return 123;\n';
      expect(checkTypeScriptSyntax('src/bad.js', brokenJs).length).toBeGreaterThan(0);
    });
  });

  describe('Integrity contract (NOT_RUN never maps to PASS)', () => {
    it('normalizes NOT_RUN/SKIPPED/PENDING to NOT_RUN and never PASSED', () => {
      expect(normalizeValidationStageStatus('NOT_RUN')).toBe('NOT_RUN');
      expect(normalizeValidationStageStatus('SKIPPED')).toBe('NOT_RUN');
      expect(normalizeValidationStageStatus('N/A')).toBe('NOT_APPLICABLE');
      expect(normalizeValidationStageStatus('NOT_APPLICABLE')).toBe('NOT_APPLICABLE');
      expect(normalizeValidationStageStatus('PENDING')).toBe('NOT_RUN');
      expect(normalizeValidationStageStatus('PASS')).toBe('PASSED');
    });
  });
});
