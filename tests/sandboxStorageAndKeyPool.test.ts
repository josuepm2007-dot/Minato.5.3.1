import vm from 'node:vm';
import { beforeAll, describe, expect, it } from 'vitest';
import { initializeCredentialService } from '../server/credentialService.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { buildPreviewBridgeScript } from '../server/routes/liveStudio.ts';
import { applyClientProviderConfig, createProvidersRouter } from '../server/routes/providers.ts';
import { MAX_KEYS_PER_PROVIDER } from '../server/validation.ts';

function extractInlineScriptJs(htmlTag: string): string {
  const m = htmlTag.match(/<script[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) throw new Error('No inline <script> found in buildPreviewBridgeScript output.');
  return m[1];
}

function createSandboxedWindowMock(throwOnStorageGetter: boolean) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const win: Record<string, unknown> = {
    parent: { postMessage: () => {} },
    addEventListener: (ev: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(ev) || [];
      list.push(fn);
      listeners.set(ev, list);
    },
    fetch: async () => ({}),
    console,
    document: {
      readyState: 'complete',
      body: { innerText: 'TechNova', appendChild: () => {} },
      documentElement: {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({
        setAttribute: () => {},
        appendChild: () => {},
        addEventListener: () => {},
        remove: () => {},
        firstChild: null,
      }),
      addEventListener: () => {},
    },
  };
  win.window = win;
  win.globalThis = win;

  if (throwOnStorageGetter) {
    for (const prop of ['localStorage', 'sessionStorage']) {
      Object.defineProperty(win, prop, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(
            `SecurityError: Window.${prop} getter: Forbidden in a sandboxed document without the 'allow-same-origin' flag.`
          );
        },
      });
    }
  } else {
    const createNative = () => {
      const m = new Map<string, string>();
      return {
        get length() {
          return m.size;
        },
        getItem: (k: string) => (m.has(String(k)) ? m.get(String(k))! : null),
        setItem: (k: string, v: string) => {
          m.set(String(k), String(v));
        },
        removeItem: (k: string) => {
          m.delete(String(k));
        },
        clear: () => m.clear(),
        key: (i: number) => Array.from(m.keys())[i] ?? null,
        __isNativeMarker: true,
      };
    };
    win.localStorage = createNative();
    win.sessionStorage = createNative();
  }
  return win;
}

describe('Live preview sandbox storage shim (permanent SecurityError fix)', () => {
  it('installs working in-memory localStorage and sessionStorage when native getters throw SecurityError', () => {
    const script = extractInlineScriptJs(buildPreviewBridgeScript('test-nonce', '/live-preview/p/tok/'));
    const win = createSandboxedWindowMock(true);
    Object.assign(win, {
      setTimeout,
      clearTimeout,
      Map,
      Set,
      Proxy,
      Array,
      Object,
      Number,
      String,
      JSON,
      Date,
      Error,
      RegExp,
    });
    const context = vm.createContext(win);
    win.window = win;
    win.globalThis = win;

    vm.runInContext(script, context);

    const cartResult = vm.runInContext(
      `
      const initial = localStorage.getItem('cart');
      localStorage.setItem('cart', JSON.stringify([{ id: 'gpu-1', qty: 2 }]));
      localStorage.theme = 'dark';
      sessionStorage.setItem('step', 'checkout');
      const snap = {
        initial,
        cart: JSON.parse(localStorage.getItem('cart')),
        theme: localStorage.theme,
        len: localStorage.length,
        firstKey: localStorage.key(0),
        keys: Object.keys(localStorage),
        sessionStep: sessionStorage.getItem('step'),
      };
      localStorage.setItem('__proto__', 'safe');
      const protoCheck = localStorage.getItem('__proto__');
      localStorage.removeItem('theme');
      const afterRemove = localStorage.getItem('theme');
      localStorage.clear();
      ({ ...snap, protoCheck, afterRemove, afterClearLen: localStorage.length });
      `,
      context
    );

    expect(cartResult.initial).toBeNull();
    expect(cartResult.cart).toEqual([{ id: 'gpu-1', qty: 2 }]);
    expect(cartResult.theme).toBe('dark');
    expect(cartResult.len).toBe(2);
    expect(cartResult.keys).toEqual(['cart', 'theme']);
    expect(cartResult.sessionStep).toBe('checkout');
    expect(cartResult.protoCheck).toBe('safe');
    expect(cartResult.afterRemove).toBeNull();
    expect(cartResult.afterClearLen).toBe(0);
  });

  it('preserves native localStorage and sessionStorage when not restricted by sandbox', () => {
    const script = extractInlineScriptJs(buildPreviewBridgeScript('test-nonce-2', ''));
    const win = createSandboxedWindowMock(false);
    const context = vm.createContext({
      window: win,
      globalThis: win,
      document: win.document,
      console,
      setTimeout,
      clearTimeout,
      Map,
      Set,
      Proxy,
      Array,
      Object,
      Number,
      String,
      JSON,
      Date,
      Error,
      RegExp,
    });

    vm.runInContext(script, context);
    expect((win.localStorage as { __isNativeMarker?: boolean }).__isNativeMarker).toBe(true);
    expect((win.sessionStorage as { __isNativeMarker?: boolean }).__isNativeMarker).toBe(true);
  });
});

describe('Newly added provider multi-key pool & stale sync preservation', () => {
  beforeAll(async () => {
    process.env.MINATO_CREDENTIAL_MASTER_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    await initializeCredentialService();
  });

  it('adds well beyond 2 keys (up to 100) on a brand new provider and preserves backups on stale empty sync', () => {
    const registry = new ProviderRegistry();
    const uid = 'uid-test-agnes';
    registry.upsert(
      'Agnes AI',
      {
        type: 'openai_compatible',
        url: 'https://api.agnesai.example/v1/chat/completions',
        model: 'agnes-chat-1',
        key: 'sk-agnes-fake-key-0001',
        enabled: true,
        priority: 100,
      },
      uid
    );

    // Add keys 2..10
    for (let i = 2; i <= 10; i++) {
      // Simulate a stale client sync sending backupKeys: [] with the same domain
      applyClientProviderConfig(
        registry,
        {
          name: 'Agnes AI',
          type: 'openai_compatible',
          url: 'https://api.agnesai.example/v1/chat/completions',
          model: 'agnes-chat-1',
          key: 'sk-agnes-fake-key-0001',
          backupKeys: [],
          enabled: true,
          priority: 100,
        },
        uid
      );
      registry.addProviderKeys(
        'Agnes AI',
        [
          {
            label: `Key ${i}`,
            key: `sk-agnes-fake-key-${String(i).padStart(4, '0')}`,
            enabled: true,
            priority: i,
            weight: 1,
          },
        ],
        uid
      );
    }

    const pub = registry.listPublic(uid).find((p) => p.name === 'Agnes AI')!;
    expect(pub.hasKey).toBe(true);
    expect(pub.backupKeys?.length).toBe(9); // 1 primary + 9 backups = 10 total

    // Add remaining 90 keys to hit exact limit of 100
    const batch = Array.from({ length: MAX_KEYS_PER_PROVIDER - 10 }, (_, idx) => {
      const n = idx + 11;
      return {
        label: `Key ${n}`,
        key: `sk-agnes-fake-key-${String(n).padStart(4, '0')}`,
        enabled: true,
        priority: n,
        weight: 1,
      };
    });
    const full = registry.addProviderKeys('Agnes AI', batch, uid);
    expect((full.hasKey ? 1 : 0) + (full.backupKeys?.length || 0)).toBe(MAX_KEYS_PER_PROVIDER);

    // 101st key must throw without altering existing 100
    expect(() =>
      registry.addProviderKeys(
        'Agnes AI',
        [{ label: 'Overflow', key: 'sk-agnes-fake-key-0101', enabled: true, priority: 101, weight: 1 }],
        uid
      )
    ).toThrow(/100/);

    // Domain change must clear backups
    applyClientProviderConfig(
      registry,
      {
        name: 'Agnes AI',
        type: 'openai_compatible',
        url: 'https://api.other-domain.example/v1/chat/completions',
        model: 'other-model',
        key: 'sk-other-fake-key-0001',
        backupKeys: [],
        enabled: true,
        priority: 100,
      },
      uid
    );
    const changed = registry.listPublic(uid).find((p) => p.name === 'Agnes AI')!;
    expect(changed.backupKeys?.length).toBe(0);
  });

  it('POST /:name/keys returns accurate addedCount and skippedCount for duplicates', () => {
    const registry = new ProviderRegistry();
    const router = createProvidersRouter(registry);
    const layer = router.stack.find(
      (s: { route?: { path?: string; methods?: Record<string, boolean> } }) =>
        s.route?.path === '/:name/keys' && s.route?.methods?.post
    );
    expect(layer).toBeTruthy();

    registry.upsert(
      'NewTestProv',
      {
        type: 'openai_compatible',
        url: 'https://api.newtest.example/v1/chat/completions',
        model: 'model-x',
        key: 'sk-newtest-0001',
        enabled: true,
        priority: 50,
      },
      'local'
    );

    const invoke = (keys: Array<{ label?: string; key: string }>) => {
      let payload: Record<string, unknown> = {};
      let statusCode = 200;
      const req = {
        params: { name: 'NewTestProv' },
        body: { keys },
        headers: {},
      };
      const res = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: Record<string, unknown>) {
          payload = body;
          return this;
        },
      };
      layer.route.stack[0].handle(req, res, () => {});
      return { statusCode, payload };
    };

    const r1 = invoke([
      { label: 'Key 2', key: 'sk-newtest-0002' },
      { label: 'Key 3', key: 'sk-newtest-0003' },
    ]);
    expect(r1.statusCode).toBe(200);
    expect(r1.payload.addedCount).toBe(2);
    expect(r1.payload.skippedCount).toBe(0);

    const r2 = invoke([
      { label: 'Dup 2', key: 'sk-newtest-0002' },
      { label: 'Key 4', key: 'sk-newtest-0004' },
    ]);
    expect(r2.statusCode).toBe(200);
    expect(r2.payload.addedCount).toBe(1);
    expect(r2.payload.skippedCount).toBe(1);
  });
});
