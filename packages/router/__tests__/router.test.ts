import { describe, expect, it } from 'vitest';
import { parse } from 'jsonc-parser';
import router, { type Env } from '../src/index';
// Imported as text so the config-integrity tests run inside workerd without filesystem access.
import wranglerConfigText from '../wrangler.jsonc?raw';

function stubFetcher(label: string): Fetcher {
  return {
    fetch: async () => new Response(label),
  } as unknown as Fetcher;
}

function makeEnv(extra: Record<string, unknown> = {}): Env {
  return {
    WORKSHOP_BACKEND: stubFetcher('backend'),
    ...extra,
  } as Env;
}

async function route(env: Env, path: string): Promise<string> {
  const req = new Request(`https://example.com${path}`);
  const res = await router.fetch!(req, env, {} as ExecutionContext);
  return res.text();
}

describe('router fetch', () => {
  it('routes /api and /blueprint-screenshot prefixes to the backend', async () => {
    const env = makeEnv({ ASSETS: stubFetcher('assets') });
    expect(await route(env, '/api')).toBe('backend');
    expect(await route(env, '/api/workshop')).toBe('backend');
    expect(await route(env, '/blueprint-screenshot')).toBe('backend');
    expect(await route(env, '/blueprint-screenshot/abc')).toBe('backend');
  });

  it('does not treat /api-lookalike paths as backend routes', async () => {
    const env = makeEnv({ ASSETS: stubFetcher('assets') });
    expect(await route(env, '/apiary')).toBe('assets');
    expect(await route(env, '/blueprint-screenshots')).toBe('assets');
  });

  it('routes /gatekeeper/<short> by scanning GATEKEEPER_* bindings', async () => {
    const env = makeEnv({
      ASSETS: stubFetcher('assets'),
      GATEKEEPER_GOOGLE: stubFetcher('google'),
      GATEKEEPER_HOMEASSISTANT: stubFetcher('homeassistant'),
    });
    expect(await route(env, '/gatekeeper/google')).toBe('google');
    expect(await route(env, '/gatekeeper/google/oauth')).toBe('google');
    expect(await route(env, '/gatekeeper/homeassistant/foo')).toBe('homeassistant');
  });

  it('maps underscores in binding names to dashes in the path', async () => {
    const env = makeEnv({
      ASSETS: stubFetcher('assets'),
      GATEKEEPER_MY_SERVICE: stubFetcher('my-service'),
    });
    expect(await route(env, '/gatekeeper/my-service')).toBe('my-service');
    expect(await route(env, '/gatekeeper/my-service/oauth')).toBe('my-service');
  });

  it('does not match gatekeeper prefixes on longer path segments', async () => {
    const env = makeEnv({
      ASSETS: stubFetcher('assets'),
      GATEKEEPER_GOOGLE: stubFetcher('google'),
    });
    expect(await route(env, '/gatekeeper/googles')).toBe('assets');
  });

  it('serves everything else from ASSETS when the binding is present', async () => {
    const env = makeEnv({ ASSETS: stubFetcher('assets') });
    expect(await route(env, '/')).toBe('assets');
    expect(await route(env, '/blueprints/123')).toBe('assets');
    expect(await route(env, '/gatekeeper/not-installed')).toBe('assets');
  });

  // Dev has no ASSETS binding: the backend serves the frontend from its own assets binding in
  // `run-local` mode, and in normal dev mode you open the Vite server on :3000 directly.
  it('falls through to the backend when ASSETS is absent', async () => {
    const env = makeEnv();
    expect(await route(env, '/')).toBe('backend');
    expect(await route(env, '/blueprints/123')).toBe('backend');
  });
});

/** A backend stub that records each request it receives, after reading its body. */
function recordingFetcher(): { fetcher: Fetcher; received: { req: Request; body: string }[] } {
  const received: { req: Request; body: string }[] = [];
  const fetcher = {
    fetch: async (req: Request) => {
      received.push({ req, body: await req.text() });
      return new Response('backend');
    },
  } as unknown as Fetcher;
  return { fetcher, received };
}

describe('router version header', () => {
  const HEADER = 'Cloudflare-OS-Router-Version';
  const versioned = { CF_VERSION_METADATA: { id: 'v', tag: 'r42:abcd1234', timestamp: '' } };

  it('carries the router tag on every request forwarded to the backend', async () => {
    const withAssets = recordingFetcher();
    const prod = makeEnv({
      ...versioned,
      WORKSHOP_BACKEND: withAssets.fetcher,
      ASSETS: stubFetcher('assets'),
    });
    await route(prod, '/api/workshop');
    await route(prod, '/blueprint-screenshot/abc');
    const dev = recordingFetcher();
    await route(makeEnv({ ...versioned, WORKSHOP_BACKEND: dev.fetcher }), '/blueprints/123');

    const forwarded = [...withAssets.received, ...dev.received];
    expect(forwarded.map(({ req }) => new URL(req.url).pathname))
      .toEqual(['/api/workshop', '/blueprint-screenshot/abc', '/blueprints/123']);
    for (const { req } of forwarded) expect(req.headers.get(HEADER)).toBe('r42:abcd1234');
  });

  it('overwrites a client-supplied value', async () => {
    const backend = recordingFetcher();
    const env = makeEnv({ ...versioned, WORKSHOP_BACKEND: backend.fetcher });
    const req = new Request('https://example.com/api', { headers: { [HEADER]: 'forged' } });
    await router.fetch!(req, env, {} as ExecutionContext);
    expect(backend.received[0].req.headers.get(HEADER)).toBe('r42:abcd1234');
  });

  it('sends an empty value when the router has no tag', async () => {
    for (const extra of [{}, { CF_VERSION_METADATA: { id: 'v', timestamp: '' } }]) {
      const backend = recordingFetcher();
      const env = makeEnv({ ...extra, WORKSHOP_BACKEND: backend.fetcher });
      const req = new Request('https://example.com/api', { headers: { [HEADER]: 'forged' } });
      await router.fetch!(req, env, {} as ExecutionContext);
      expect(backend.received[0].req.headers.get(HEADER)).toBe('');
    }
  });

  it('preserves the method, body and other headers', async () => {
    const backend = recordingFetcher();
    const env = makeEnv({ ...versioned, WORKSHOP_BACKEND: backend.fetcher });
    const req = new Request('https://example.com/api/client-errors?x=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: 'session=s' },
      body: '{"a":1}',
    });
    await router.fetch!(req, env, {} as ExecutionContext);
    const [{ req: forwarded, body }] = backend.received;
    expect(forwarded.method).toBe('POST');
    expect(forwarded.url).toBe('https://example.com/api/client-errors?x=1');
    expect(forwarded.headers.get('Content-Type')).toBe('application/json');
    expect(forwarded.headers.get('Cookie')).toBe('session=s');
    expect(body).toBe('{"a":1}');
  });

  it('passes a WebSocket upgrade through to the backend', async () => {
    let upgrade: string | null = null;
    let tag: string | null = null;
    const backend = {
      fetch: async (req: Request) => {
        upgrade = req.headers.get('Upgrade');
        tag = req.headers.get(HEADER);
        const [client, server] = Object.values(new WebSocketPair());
        server.accept();
        return new Response(null, { status: 101, webSocket: client });
      },
    } as unknown as Fetcher;
    const env = makeEnv({ ...versioned, WORKSHOP_BACKEND: backend });
    const req = new Request('https://example.com/api', { headers: { Upgrade: 'websocket' } });
    const res = await router.fetch!(req, env, {} as ExecutionContext);
    expect(upgrade).toBe('websocket');
    expect(tag).toBe('r42:abcd1234');
    expect(res.status).toBe(101);
    expect(res.webSocket).not.toBeNull();
    res.webSocket!.accept();
    res.webSocket!.close();
  });
});

describe('router version endpoint', () => {
  const backend = {
    fetch: async () => Response.json({ version: 'backend-v' }, { headers: { 'Cache-Control': 'no-store' } }),
  } as unknown as Fetcher;
  /** Assets that hold `files`, answering anything else with their index.html, as the SPA fallback does. */
  const assets = (files: Record<string, string>) => ({
    fetch: async (input: RequestInfo | URL) =>
      new Response(files[new URL(input instanceof Request ? input.url : input).pathname] ?? '<!doctype html>'),
  } as unknown as Fetcher);

  async function version(env: Env): Promise<Response> {
    return router.fetch!(new Request('https://example.com/api/version'), env, {} as ExecutionContext);
  }

  it("adds the build id of the assets it serves to the backend's answer, uncached", async () => {
    const res = await version(makeEnv({ WORKSHOP_BACKEND: backend, ASSETS: assets({ '/assets-build-id': '0123abcd\n' }) }));
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ version: 'backend-v', assets: '0123abcd' });
  });

  it('answers a null build id for assets that name none', async () => {
    const res = await version(makeEnv({ WORKSHOP_BACKEND: backend, ASSETS: assets({}) }));
    expect(await res.json()).toEqual({ version: 'backend-v', assets: null });
  });

  it("answers the backend's alone where it serves no frontend", async () => {
    expect(await (await version(makeEnv({ WORKSHOP_BACKEND: backend }))).json()).toEqual({ version: 'backend-v' });
  });
});

describe('router email', () => {
  it('forwards to GATEKEEPER_EMAIL when bound', async () => {
    const received: unknown[] = [];
    const env = makeEnv({
      GATEKEEPER_EMAIL: { email: async (m: unknown) => { received.push(m); } },
    });
    const message = {} as ForwardableEmailMessage;
    await router.email!(message, env, {} as ExecutionContext);
    expect(received).toEqual([message]);
  });

  it('rejects mail when no email gatekeeper is installed', async () => {
    const rejections: string[] = [];
    const env = makeEnv();
    const message = {
      setReject: (reason: string) => { rejections.push(reason); },
    } as unknown as ForwardableEmailMessage;
    await router.email!(message, env, {} as ExecutionContext);
    expect(rejections).toHaveLength(1);
  });
});

// The deploy service renders customer instances from this config (via the release manifest), so
// the asset-routing contract must hold: worker-first prefixes cover every dynamic route, or asset
// 404 handling would swallow API and gatekeeper traffic.
describe('wrangler.jsonc contract', () => {
  const config = parse(wranglerConfigText);

  it('runs the worker first for API, screenshot, and gatekeeper prefixes', () => {
    const first: string[] = config.assets.run_worker_first;
    expect(first).toContain('/api');
    expect(first).toContain('/api/*');
    expect(first).toContain('/blueprint-screenshot');
    expect(first).toContain('/blueprint-screenshot/*');
    expect(first).toContain('/gatekeeper/*');
  });

  it('serves the frontend as a single-page application', () => {
    expect(config.assets.not_found_handling).toBe('single-page-application');
    expect(config.assets.directory).toBe('../workshop-frontend/dist');
    expect(config.assets.binding).toBe('ASSETS');
  });

  it('binds the workshop backend', () => {
    expect(config.services).toContainEqual({
      binding: 'WORKSHOP_BACKEND',
      service: 'workshop-backend',
    });
  });
});

describe('router page by UI cookie', () => {
  const NEXT_COOKIE = 'cfos-ui=next';
  const HTML = 'text/html,application/xhtml+xml,*/*;q=0.8';

  // Assets that answer each request with the path and method it was asked for.
  const pathAssets = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      return new Response(`${req.method} ${new URL(req.url).pathname}`);
    },
  } as unknown as Fetcher;

  async function page(path: string, init: { method?: string; accept?: string; cookie?: string } = {}) {
    const headers = new Headers();
    if (init.accept !== undefined) headers.set('Accept', init.accept);
    if (init.cookie !== undefined) headers.set('Cookie', init.cookie);
    const res = await router.fetch!(new Request(`https://example.com${path}`, { method: init.method ?? 'GET', headers }),
        makeEnv({ ASSETS: pathAssets }), {} as ExecutionContext);
    return { body: await res.text(), vary: res.headers.get('Vary') };
  }

  it('serves the old UI without the cookie, and the new one with it among other cookies', async () => {
    expect(await page('/workspace/abc', { accept: HTML })).toEqual({ body: 'GET /workspace/abc', vary: 'Cookie' });
    expect(await page('/workspace/abc', { accept: HTML, cookie: `a=b; ${NEXT_COOKIE}; c=d` }))
      .toEqual({ body: 'GET /next', vary: 'Cookie' });
    expect((await page('/', { accept: HTML, cookie: NEXT_COOKIE })).body).toBe('GET /next');
    expect((await page('/', { method: 'HEAD', accept: HTML, cookie: NEXT_COOKIE })).vary).toBe('Cookie');
  });

  it('ignores another value of the cookie', async () => {
    expect((await page('/', { accept: HTML, cookie: 'cfos-ui=classic' })).body).toBe('GET /');
  });

  it('passes files, non-HTML requests and POSTs through untouched', async () => {
    expect(await page('/favicon.svg', { accept: HTML, cookie: NEXT_COOKIE })).toEqual({ body: 'GET /favicon.svg', vary: null });
    expect(await page('/workspace/abc', { accept: '*/*', cookie: NEXT_COOKIE })).toEqual({ body: 'GET /workspace/abc', vary: null });
    expect((await page('/workspace/abc', { method: 'POST', accept: HTML, cookie: NEXT_COOKIE })).body).toBe('POST /workspace/abc');
  });
});
