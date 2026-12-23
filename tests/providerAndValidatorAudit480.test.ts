import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clampCompletionTokens,
  compactMessagesForBudget,
  estimateMessagesTokens,
  isContextOverflowError,
} from '../server/contextBudgetManager.ts';
import { SPECIALIZED_AGENT_CATALOG, createInitialEngineeringAgents } from '../server/engineering/agents/catalog.ts';
import {
  validateViteConfigAndScripts,
  verifyCrossModuleCompatibility,
} from '../server/engineering/incrementalBuilder.ts';
import {
  checkAffectedModuleDependencies,
  checkProtectedRepairPath,
  executeVerifiedRollback,
  IncrementalRepairLedger,
} from '../server/engineering/incrementalRepair.ts';
import { ExecutionHistoryStore } from '../server/executionHistory.ts';
import {
  clearLocalProviderProbeCache,
  computeRateLimitWaitMs,
  probeLocalProviderReachable,
  setLocalProviderProbeForTests,
  sortFallbackTargetsForOverflow,
} from '../server/providers.ts';
import {
  classifyDetailedAiError,
  KeyPoolManager,
  parseRetryAfterMs,
} from '../server/resilience/keyEngine.ts';
import { SmartModelRouter } from '../server/router.ts';
import { runLiveStudioWorkspaceValidation } from '../server/capabilities/livePreviewValidator.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import type { ChatMessageInput, ModelCatalogEntry, ProviderConfig } from '../server/types.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  setLocalProviderProbeForTests(null);
  clearLocalProviderProbeCache();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures on temp dirs
    }
  }
});

describe('MINATO 4.8.0 — Audit & Recovery Suite (15 Mandatory Checks)', () => {
  it('1. HTTP 413 CONTEXT_TOO_LARGE compacts history, clamps max_tokens, and does not penalize API keys', () => {
    const bigHistory: ChatMessageInput[] = [
      { role: 'system', content: 'CRITICAL INSTRUCTION: Preserve auth checks and exact file paths.' },
      ...Array.from({ length: 18 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `Mensaje histórico redundante #${i}: ${'detalle repetitivo '.repeat(90)}`,
      })),
      { role: 'user', content: 'Corrige src/auth.ts sin eliminar funcionalidades.' },
    ];
    const beforeTokens = estimateMessagesTokens(bigHistory);
    const compacted = compactMessagesForBudget(
      bigHistory,
      { providerName: 'Groq', modelId: 'llama-3.3-70b-versatile' },
      { level: 'minimal', hardMaxInputTokens: 2500 }
    );

    expect(compacted.estimatedInputTokensAfter).toBeLessThan(beforeTokens);
    expect(compacted.messages[0].content).toContain('CRITICAL INSTRUCTION');
    expect(compacted.messages[compacted.messages.length - 1].content).toContain('src/auth.ts');

    const clampedOut = clampCompletionTokens(
      'Groq',
      'llama-3.3-70b-versatile',
      compacted.estimatedInputTokensAfter,
      4096
    );
    expect(clampedOut).toBeGreaterThanOrEqual(512);
    expect(clampedOut).toBeLessThanOrEqual(4096);

    const overflowErr = new Error('Request too large for model llama-3.3-70b-versatile. Requested 18500, Limit 12000');
    expect(isContextOverflowError(overflowErr, 413)).toBe(true);

    const classified = classifyDetailedAiError(overflowErr, 413);
    expect(classified.detailedCode).toBe('context_too_large');
    expect(classified.keyAction).toBe('none');
  });

  it('2. HTTP 413 uncompactable reorders fallback targets toward larger context window models', () => {
    const targets = [
      { provider: 'SmallModel', modelOverride: 'small-8k' },
      { provider: 'HugeGemini', modelOverride: 'gemini-2.5-flash' },
      { provider: 'MediumGroq', modelOverride: 'llama-3.3-70b-versatile' },
    ];
    const windowMap: Record<string, number> = {
      SmallModel: 8_192,
      HugeGemini: 1_000_000,
      MediumGroq: 128_000,
    };
    const reordered = sortFallbackTargetsForOverflow(targets, (t) => windowMap[t.provider] || 32_000);
    expect(reordered.map((t) => t.provider)).toEqual(['HugeGemini', 'MediumGroq', 'SmallModel']);

    const tracker = new UsageTracker(makeTempDir('minato-ut-413-'));
    tracker.markCooldown('SmallModel', 'small-8k', 'context_too_large', '413 payload too large', 'u1');
    expect(tracker.getCooldown('SmallModel', 'small-8k', 'u1')).toBeNull();
  });

  it('3. HTTP 429 TPM is distinguished from context overflow and marks key rate_limited for rotation', () => {
    const tpmErr = new Error(
      'Rate limit reached for model llama-3.3-70b-versatile in organization org_123 on tokens per minute (TPM): Limit 12000, Used 11200, Requested 800. Please try again in 4.5s.'
    );
    expect(isContextOverflowError(tpmErr, 429)).toBe(false);
    const classified = classifyDetailedAiError(tpmErr, 429);
    expect(classified.category).toBe('rate_limit');
    expect(classified.keyAction).toBe('rate_limited');
    expect(classified.retryAfterMs).toBeGreaterThanOrEqual(4000);
  });

  it('4. HTTP 429 RPM parses Retry-After / reset headers and propagates wait into UsageTracker cooldown', () => {
    const headers = new Headers({ 'Retry-After': '12' });
    const parsedMs = parseRetryAfterMs(headers, 'Too many requests per minute');
    expect(parsedMs).toBe(12_000);

    const waitWithoutBackup = computeRateLimitWaitMs(parsedMs, 1, false);
    expect(waitWithoutBackup).toBe(12_000);

    const waitWithBackup = computeRateLimitWaitMs(parsedMs, 1, true);
    expect(waitWithBackup).toBeLessThanOrEqual(200);

    const tracker = new UsageTracker(makeTempDir('minato-ut-429-'));
    tracker.markCooldown('Groq', 'llama-3.3-70b', 'rate_limit', 'HTTP 429 RPM', 'u1', 12_000);
    const cd = tracker.getCooldown('Groq', 'llama-3.3-70b', 'u1');
    expect(cd).not.toBeNull();
    const remaining = cd!.until - Date.now();
    expect(remaining).toBeGreaterThan(8_000);
    expect(remaining).toBeLessThanOrEqual(12_500);
  });

  it('5. Key rotation selects healthy backup keys and never repeats exhausted keys', () => {
    const pool = new KeyPoolManager(makeTempDir('minato-kp-'));
    const cfg: ProviderConfig = {
      name: 'Groq',
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'llama-3.3-70b-versatile',
      key: 'gsk_primary_1111111111',
      backupKeys: [
        { id: 'bk-1', key: 'gsk_backup_2222222222', label: 'Backup 1', enabled: true },
        { id: 'bk-2', key: 'gsk_backup_3333333333', label: 'Backup 2', enabled: true },
      ],
      enabled: true,
    };

    const tried = new Set<string>();
    const l1 = pool.selectAndAcquireKey('Groq', cfg, { excludeKeyIds: tried });
    expect(l1).not.toBeNull();
    tried.add(l1!.keyId);
    pool.releaseLease('Groq', l1!.keyId, {
      ok: false,
      httpStatus: 429,
      error: new Error('Rate limit reached (TPM). Please try again in 30s.'),
    });

    const l2 = pool.selectAndAcquireKey('Groq', cfg, { excludeKeyIds: tried });
    expect(l2).not.toBeNull();
    expect(l2!.keyId).not.toBe(l1!.keyId);
    tried.add(l2!.keyId);
    pool.releaseLease('Groq', l2!.keyId, {
      ok: false,
      httpStatus: 429,
      error: new Error('Rate limit reached (TPM). Please try again in 30s.'),
    });

    const l3 = pool.selectAndAcquireKey('Groq', cfg, { excludeKeyIds: tried });
    expect(l3).not.toBeNull();
    expect(tried.has(l3!.keyId)).toBe(false);
    tried.add(l3!.keyId);
    pool.releaseLease('Groq', l3!.keyId, {
      ok: false,
      httpStatus: 429,
      error: new Error('Rate limit reached (TPM). Please try again in 30s.'),
    });

    const l4 = pool.selectAndAcquireKey('Groq', cfg, { excludeKeyIds: tried });
    expect(l4).toBeNull();
  });

  it('6. Intelligent model selector ranks candidates by context, tools, streaming, quota, and health', () => {
    const tracker = new UsageTracker(makeTempDir('minato-ut-router-'));
    tracker.recordRateLimitHeaders(
      'ExhaustedProv',
      new Headers({ 'x-ratelimit-limit-tokens': '10000', 'x-ratelimit-remaining-tokens': '50' }),
      'u1'
    );
    const fakeProviders = {
      hasHealthyKey: (name: string) => name !== 'DeadProv',
    } as never;
    const router = new SmartModelRouter(fakeProviders, tracker);
    const candidates: ModelCatalogEntry[] = [
      {
        id: 'tiny-8k',
        providerName: 'ExhaustedProv',
        label: 'Tiny',
        contextWindow: 8_192,
        capabilities: ['chat'],
        freeModeAllowed: true,
        tier: 'free',
        source: 'curated',
      },
      {
        id: 'gemini-2.5-flash',
        providerName: 'Gemini',
        label: 'Gemini Flash',
        contextWindow: 1_000_000,
        capabilities: ['chat', 'code', 'reasoning', 'streaming', 'tools'] as never,
        freeModeAllowed: true,
        tier: 'free',
        source: 'curated',
      },
      {
        id: 'dead-model',
        providerName: 'DeadProv',
        label: 'Dead',
        contextWindow: 128_000,
        capabilities: ['chat', 'code'],
        freeModeAllowed: true,
        tier: 'free',
        source: 'curated',
      },
    ];
    const best = router.selectBestModel({
      candidates,
      role: 'developer',
      requiredCapabilities: ['chat', 'code'],
      estimatedContextChars: 48_000,
      hasTools: true,
      requireStreaming: true,
      ownerUid: 'u1',
    });
    expect(best).not.toBeNull();
    expect(best!.providerName).toBe('Gemini');
    expect(best!.modelId).toBe('gemini-2.5-flash');
  });

  it('7. Timeout errors are classified as recoverable timeouts with controlled non-zero backoff', () => {
    const err = new Error('Tiempo de espera agotado (28s). El proveedor tardó demasiado en responder.');
    const classified = classifyDetailedAiError(err, 408);
    expect(classified.category).toBe('timeout');
    const wait = computeRateLimitWaitMs(null, 2, false);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(2_500);
  });

  it('8. Disconnected local provider (Ollama) is detected before inference and demoted in model selection', async () => {
    setLocalProviderProbeForTests(async () => ({
      reachable: false,
      reason: 'ECONNREFUSED 127.0.0.1:11434',
    }));
    const probe = await probeLocalProviderReachable('http://127.0.0.1:11434/api/chat', 'ollama');
    expect(probe.reachable).toBe(false);
    expect(probe.reason).toContain('11434');

    const tracker = new UsageTracker(makeTempDir('minato-ut-ollama-'));
    const fakeProviders = { hasHealthyKey: () => true } as never;
    const router = new SmartModelRouter(fakeProviders, tracker);
    const ranked = router.rankCandidatesForTask({
      candidates: [
        {
          id: 'llama3.2',
          providerName: 'Ollama',
          label: 'Ollama Local',
          contextWindow: 128_000,
          capabilities: ['chat', 'code'],
          freeModeAllowed: true,
          tier: 'free',
          source: 'curated',
        },
        {
          id: 'llama-3.3-70b-versatile',
          providerName: 'Groq',
          label: 'Groq Remote',
          contextWindow: 128_000,
          capabilities: ['chat', 'code'],
          freeModeAllowed: true,
          tier: 'free',
          source: 'curated',
        },
      ],
      role: 'developer',
      requiredCapabilities: ['chat', 'code'],
      estimatedContextChars: 4000,
      isLocalReachable: () => false,
    });
    expect(ranked[0].providerName).toBe('Groq');
    expect(ranked[1].reasons.some((r) => r.includes('desconectado'))).toBe(true);
  });

  it('9. Live Studio Validator accurately classifies missing deps (react-router-dom, vite, @vitejs/plugin-react, @testing-library/react) and fails closed', async () => {
    const proj = makeTempDir('minato-val-deps-');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(proj, 'package.json'),
      JSON.stringify({
        name: 'demo-app',
        scripts: { dev: 'vite', build: 'vite build' },
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(proj, 'vite.config.ts'),
      `import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nexport default defineConfig({ plugins: [react()] });\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(proj, 'src', 'App.tsx'),
      `import React, { useState } from 'react';\nimport { BrowserRouter } from 'react-router-dom';\nexport default function App() { const [n] = useState(0); return <BrowserRouter>{n}</BrowserRouter>; }\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(proj, 'src', 'App.test.tsx'),
      `import { render } from '@testing-library/react';\nimport App from './App';\nrender(<App />);\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(proj, 'index.html'),
      `<!doctype html><html><body><div id="root"></div><script type="module" src="/src/App.tsx"></script></body></html>`,
      'utf-8'
    );

    const cfgCheck = validateViteConfigAndScripts(proj);
    expect(cfgCheck.viteConfigIssues.some((i) => i.reason.includes('vite'))).toBe(true);
    expect(cfgCheck.viteConfigIssues.some((i) => i.reason.includes('@vitejs/plugin-react'))).toBe(true);
    expect(cfgCheck.scriptIssues.some((i) => i.reason.includes('vite'))).toBe(true);

    const xm = verifyCrossModuleCompatibility(proj, [
      'vite.config.ts',
      'src/App.tsx',
      'src/App.test.tsx',
    ]);
    const rr = xm.classifiedMissingDependencies.find((d) => d.packageName === 'react-router-dom');
    const viteDep = xm.classifiedMissingDependencies.find((d) => d.packageName === 'vite');
    const pluginReact = xm.classifiedMissingDependencies.find((d) => d.packageName === '@vitejs/plugin-react');
    const rtl = xm.classifiedMissingDependencies.find((d) => d.packageName === '@testing-library/react');

    expect(rr?.severity).toBe('critical');
    expect(rr?.category).toBe('runtime');
    expect(viteDep?.severity).toBe('critical');
    expect(pluginReact?.severity).toBe('critical');
    expect(rtl?.severity).toBe('warning');
    expect(rtl?.category).toBe('test_dev');
    expect(xm.ok).toBe(false);

    const ws = new WorkspaceManager(proj);
    const report = await runLiveStudioWorkspaceValidation(ws, proj);
    expect(report.ok).toBe(false);
    expect(report.stages.find((s) => s.stage === 'dependencies')?.status).toBe('FAIL');
  });

  it('10. Validator catches wrong imports/exports (requireApiSession not exported by authGuard.ts, missing dashboardService)', () => {
    const proj = makeTempDir('minato-val-links-');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(proj, 'src', 'authGuard.ts'),
      `export function verifySession() { return true; }\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(proj, 'src', 'routes.ts'),
      `import { requireApiSession } from './authGuard';\nimport { loadMetrics } from './dashboardService';\nexport { requireApiSession, loadMetrics };\n`,
      'utf-8'
    );
    const res = verifyCrossModuleCompatibility(proj, ['src/authGuard.ts', 'src/routes.ts']);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.reason.includes('requireApiSession') && i.reason.includes('authGuard.ts'))).toBe(true);
    expect(res.issues.some((i) => i.reason.includes('dashboardService'))).toBe(true);
  });

  it('11. Successful incremental repair records verifiable ledger and passes dependency check', () => {
    const proj = makeTempDir('minato-rep-ok-');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'src', 'authGuard.ts'), `export function requireApiSession() { return true; }\n`, 'utf-8');
    fs.writeFileSync(path.join(proj, 'src', 'routes.ts'), `import { requireApiSession } from './authGuard';\nexport { requireApiSession };\n`, 'utf-8');

    const depCheck = checkAffectedModuleDependencies(proj, ['src/routes.ts']);
    expect(depCheck.ok).toBe(true);

    const ledger = new IncrementalRepairLedger(makeTempDir('minato-ledger-'));
    const entry = ledger.record({
      ownerUid: 'u1',
      projectPath: proj,
      originalError: 'requireApiSession is not exported by authGuard.ts',
      rootCause: 'Importación nombrada ausente',
      modifiedFiles: ['src/authGuard.ts'],
      blockedFiles: [],
      changesSummary: 'Exportada requireApiSession en authGuard.ts',
      dependenciesChecked: depCheck,
      publicInterfaceChanges: [
        { file: 'src/authGuard.ts', removedExports: [], addedExports: ['requireApiSession'] },
      ],
      errorDiff: {
        preExistingErrors: [{ file: 'src/routes.ts', message: 'requireApiSession missing' }],
        newlyIntroducedErrors: [],
        resolvedErrors: [{ file: 'src/routes.ts', message: 'requireApiSession missing' }],
      },
      testsExecuted: {
        executed: true,
        ok: true,
        summary: 'verifyCrossModuleCompatibility PASS',
      },
      rollbackVerified: false,
      result: 'applied_verified',
      risks: [],
    });
    expect(entry.result).toBe('applied_verified');
    expect(ledger.getById(entry.id, 'u1')?.rootCause).toBe('Importación nombrada ausente');
    expect(ledger.getById(entry.id, 'other-user')).toBeNull();
  });

  it('12. Failed repair triggers verified SHA-256 rollback for modified and created files', () => {
    const proj = makeTempDir('minato-rb-');
    const existingFile = path.join(proj, 'src', 'app.ts');
    const createdFile = path.join(proj, 'src', 'temp.ts');
    fs.mkdirSync(path.dirname(existingFile), { recursive: true });
    const original = 'export const value = 1;\n';
    fs.writeFileSync(existingFile, 'export const value = 999;\n', 'utf-8');
    fs.writeFileSync(createdFile, 'export const tmp = true;\n', 'utf-8');

    const report = executeVerifiedRollback(
      [
        { relPath: 'src/app.ts', existed: true, originalContent: original },
        { relPath: 'src/temp.ts', existed: false, originalContent: '' },
      ],
      {
        exists: (rel) => fs.existsSync(path.join(proj, rel)),
        readFile: (rel) => fs.readFileSync(path.join(proj, rel)),
        restoreFile: (rel, content) => fs.writeFileSync(path.join(proj, rel), content, 'utf-8'),
        deleteFile: (rel) => fs.unlinkSync(path.join(proj, rel)),
      }
    );
    expect(report.allVerified).toBe(true);
    expect(report.verifiedCount).toBe(2);
    expect(fs.readFileSync(existingFile, 'utf-8')).toBe(original);
    expect(fs.existsSync(createdFile)).toBe(false);
  });

  it('13. Credential protection blocks sensitive repair paths and redacts secrets from recovery history', () => {
    expect(checkProtectedRepairPath('.env').blocked).toBe(true);
    expect(checkProtectedRepairPath('firestore.rules').blocked).toBe(true);
    expect(checkProtectedRepairPath('.data/credentials.enc').blocked).toBe(true);
    expect(checkProtectedRepairPath('src/components/Button.tsx').blocked).toBe(false);

    const store = new ExecutionHistoryStore(makeTempDir('minato-hist-sec-'));
    const rawSecret = 'sk-proj-1234567890abcdefghijklmnop';
    const entry = store.record({
      ownerUid: 'u1',
      source: 'chat',
      agentName: 'MINATO ProviderRegistry',
      operation: 'provider_chat',
      providerName: 'OpenAI',
      modelId: 'gpt-4o-mini',
      status: 'recovered',
      retries: 2,
      keyRotations: 1,
      rotatedKeyIds: [`Primary (${rawSecret})`],
      alternativeProvidersTried: ['Gemini/gemini-2.5-flash'],
      contextSentTokens: 4200,
      contextAllowedTokens: 8192,
      originalError: `Auth failed with key ${rawSecret}`,
      repairsPerformed: ['compact_context'],
    });
    expect(JSON.stringify(entry)).not.toContain(rawSecret);
    const md = store.exportMarkdown({ ownerUid: 'u1' }).content;
    expect(md).not.toContain(rawSecret);
    expect(md).toContain('Contexto enviado / permitido (tokens): 4200 / 8192');
    expect(md).toContain('Gemini/gemini-2.5-flash');
  });

  it('14. All 40 unique built-in specialized agents are preserved intact', () => {
    const initial = createInitialEngineeringAgents();
    expect(SPECIALIZED_AGENT_CATALOG.length).toBe(40);
    expect(initial.length).toBe(40);
    const ids = new Set(initial.map((a) => a.id));
    expect(ids.size).toBe(40);
  });

  it('15. ExecutionHistoryStore never confuses failed retries with successful recovery', () => {
    const store = new ExecutionHistoryStore(makeTempDir('minato-hist-fail-'));
    const entry = store.record({
      ownerUid: 'u1',
      source: 'chat',
      agentName: 'Chat Global',
      operation: 'provider_chat',
      providerName: 'Groq',
      modelId: 'llama-3.3-70b-versatile',
      status: 'failed',
      retries: 3,
      keyRotations: 2,
      originalError: 'HTTP 429 TPM exhausted',
      finalError: 'Todos los proveedores fallaron',
    });
    expect(entry.status).toBe('failed');
    expect(entry.recovered).toBe(false);
    expect(entry.outcome).toBe('bad');
    expect(entry.retries).toBe(3);
  });
});
