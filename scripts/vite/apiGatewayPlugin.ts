import { Readable } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { loadEnv, type Connect, type Plugin } from 'vite';

type CookieEntry = { value: string; expiresAt?: number };
type CookieJar = Map<string, Map<string, CookieEntry>>;

const PROXY_404_CACHE_MAX = 500;
const PROXY_404_TTL_MS = 5 * 60 * 1000;

/**
 * Unified API Gateway (single same-origin entry): `/api/gw/<service>/<path...>`
 * Supports:
 * - `POST /api/gw/fetch`          — JSON-described CORS fetch escape hatch
 * - `ANY  /api/gw/proxy?url=...`  — streaming tunnel proxy for binary/FormData/media
 */
export function apiGatewayPlugin(mode: string): Plugin {
  const env = loadEnv(mode, process.cwd(), '');

  const cfg = {
    gateway: {
      allowHosts: (env.VITE_GW_ALLOW_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean),
    },
  } as const;

  const isAllowedHost = (host: string) => {
    const allow = cfg.gateway.allowHosts;
    if (!allow.length) return true;
    return allow.includes(host);
  };

  const readJsonBody = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      let data = '';
      req.on('data', (chunk) => {
        data += chunk;
      });
      req.on('end', () => {
        if (!data) return resolve({});
        try {
          resolve(JSON.parse(data) as Record<string, unknown>);
        } catch (e) {
          reject(e);
        }
      });
      req.on('error', reject);
    });

  // Server-side cookie jar & proxy 404 cache (preserved across HMR reloads via globalThis)
  const g = globalThis as Record<string, unknown>;
  const COOKIE_JARS: Map<string, CookieJar> = (g.__GW_COOKIE_JARS__ as Map<string, CookieJar>) || new Map();
  g.__GW_COOKIE_JARS__ = COOKIE_JARS;

  const PROXY_404_CACHE: Map<string, number> = (g.__GW_PROXY_404_CACHE__ as Map<string, number>) || new Map();
  g.__GW_PROXY_404_CACHE__ = PROXY_404_CACHE;

  const proxy404CacheGet = (url: string): boolean => {
    const expiresAt = PROXY_404_CACHE.get(url);
    if (expiresAt == null) return false;
    if (Date.now() > expiresAt) {
      PROXY_404_CACHE.delete(url);
      return false;
    }
    return true;
  };

  const proxy404CacheSet = (url: string) => {
    PROXY_404_CACHE.set(url, Date.now() + PROXY_404_TTL_MS);
    if (PROXY_404_CACHE.size > PROXY_404_CACHE_MAX) {
      const now = Date.now();
      for (const [k, exp] of PROXY_404_CACHE.entries()) {
        if (exp <= now) PROXY_404_CACHE.delete(k);
      }
    }
  };

  const getSessionId = (req: IncomingMessage) => {
    const h = req.headers?.['x-gw-session'];
    if (!h) return 'anon';
    if (Array.isArray(h)) return h[0] || 'anon';
    return String(h);
  };

  const getJar = (sessionId: string): CookieJar => {
    let jar = COOKIE_JARS.get(sessionId);
    if (!jar) {
      jar = new Map();
      COOKIE_JARS.set(sessionId, jar);
    }
    return jar;
  };

  const parseSetCookie = (setCookie: string): { name: string; value: string; expiresAt?: number } | null => {
    const parts = setCookie.split(';').map(s => s.trim());
    const [nv, ...attrs] = parts;
    const eq = nv.indexOf('=');
    if (eq <= 0) return null;
    const name = nv.slice(0, eq);
    const value = nv.slice(eq + 1);
    let expiresAt: number | undefined;
    for (const a of attrs) {
      const [k, v] = a.split('=');
      const key = (k || '').toLowerCase();
      const val = (v || '').trim();
      if (key === 'max-age') {
        const sec = Number(val);
        if (!Number.isNaN(sec)) expiresAt = Date.now() + sec * 1000;
      } else if (key === 'expires') {
        const t = Date.parse(val);
        if (!Number.isNaN(t)) expiresAt = t;
      }
    }
    return { name, value, expiresAt };
  };

  const storeCookies = (sessionId: string, host: string, setCookies: string[]) => {
    if (!setCookies?.length) return;
    const jar = getJar(sessionId);
    let hostMap = jar.get(host);
    if (!hostMap) {
      hostMap = new Map();
      jar.set(host, hostMap);
    }
    for (const sc of setCookies) {
      const parsed = parseSetCookie(sc);
      if (!parsed) continue;
      if (parsed.expiresAt != null && parsed.expiresAt <= Date.now()) {
        hostMap.delete(parsed.name);
        continue;
      }
      hostMap.set(parsed.name, { value: parsed.value, expiresAt: parsed.expiresAt });
    }
  };

  const buildCookieHeader = (sessionId: string, host: string): string | undefined => {
    const jar = getJar(sessionId);
    const hostMap = jar.get(host);
    if (!hostMap) return undefined;
    const now = Date.now();
    const pairs: string[] = [];
    for (const [name, entry] of hostMap.entries()) {
      if (entry.expiresAt != null && entry.expiresAt <= now) {
        hostMap.delete(name);
        continue;
      }
      pairs.push(`${name}=${entry.value}`);
    }
    return pairs.length ? pairs.join('; ') : undefined;
  };

  const forwardHeaders = (upstreamHeaders: Headers, res: ServerResponse, allowList?: string[]) => {
    const allow = allowList ?? [
      'content-type',
      'content-length',
      'content-encoding',
      'cache-control',
      'expires',
      'etag',
      'last-modified',
      'vary',
    ];
    for (const k of allow) {
      const v = upstreamHeaders.get(k);
      if (v) res.setHeader(k, v);
    }
  };

  const handler: Connect.NextHandleFunction = async (req, res) => {
    try {
      const incoming = new URL(req.url || '/', `http://${req.headers.host}`);
      const parts = incoming.pathname.split('/').filter(Boolean);
      const hasFullPrefix = parts[0] === 'api' && parts[1] === 'gw';
      const service = hasFullPrefix ? parts[2] : parts[0];

      if (!service) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Missing service in path: /api/gw/<service>/...' }));
        return;
      }

      // ---- Generic fetch proxy: POST /api/gw/fetch  { url, method, headers, body }
      if (service === 'fetch') {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Method not allowed. Use POST.' }));
          return;
        }
        const payload = await readJsonBody(req);
        const target = payload?.url;
        if (!target || typeof target !== 'string') {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Missing payload.url' }));
          return;
        }
        const u = new URL(target);
        if (!(u.protocol === 'https:' || u.protocol === 'http:')) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Only http/https protocols are allowed' }));
          return;
        }
        if (!isAllowedHost(u.host)) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: `Host not allowed: ${u.host}` }));
          return;
        }

        const sessionId = getSessionId(req);
        const method = String(payload.method || 'GET').toUpperCase();
        const headers = payload.headers && typeof payload.headers === 'object'
          ? (payload.headers as Record<string, string>)
          : undefined;
        const body = typeof payload.body === 'string' ? payload.body : undefined;

        const controller = new AbortController();
        const abortUpstream = () => {
          try {
            controller.abort();
          } catch {
            // ignore
          }
        };
        res.on('close', abortUpstream);
        res.on('error', abortUpstream);

        let upstreamResp: Response;
        try {
          const upstreamHeaders: Record<string, string> = { ...(headers || {}) };
          const lowerKeys = new Set(Object.keys(upstreamHeaders).map(k => k.toLowerCase()));
          if (!lowerKeys.has('accept-encoding')) {
            upstreamHeaders['accept-encoding'] = 'identity';
          }
          if (!lowerKeys.has('cookie')) {
            const cookie = buildCookieHeader(sessionId, u.host);
            if (cookie) upstreamHeaders['cookie'] = cookie;
          }

          upstreamResp = await fetch(u.toString(), {
            method,
            headers: upstreamHeaders,
            body,
            signal: controller.signal,
          });
        } catch (e: unknown) {
          const name = (e as { name?: string })?.name || '';
          if (name === 'AbortError' || controller.signal.aborted) {
            if (!res.writableEnded) res.end();
            return;
          }
          throw e;
        }

        res.statusCode = upstreamResp.status;
        forwardHeaders(upstreamResp.headers, res, [
          'content-type',
          'cache-control',
          'expires',
          'etag',
          'last-modified',
          'vary',
        ]);

        if (!upstreamResp.body) {
          res.end();
          return;
        }

        const getSetCookie = (upstreamResp.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.bind(upstreamResp.headers);
        const setCookies: string[] = typeof getSetCookie === 'function' ? getSetCookie() : [];
        if (setCookies?.length) storeCookies(sessionId, u.host, setCookies);

        const nodeStream = Readable.fromWeb(upstreamResp.body as Parameters<typeof Readable.fromWeb>[0]);
        nodeStream.on('error', (e: Error) => {
          if (e?.name === 'AbortError' || controller.signal.aborted) return;
          console.warn('[gw/fetch] stream error:', e?.message || e);
        });
        res.on('close', () => {
          try {
            nodeStream.destroy();
          } catch {
            // ignore
          }
        });
        nodeStream.pipe(res);
        return;
      }

      // ---- Generic streaming proxy: /api/gw/proxy?url=https://...
      if (service === 'proxy') {
        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

        const sessionId = getSessionId(req);
        const target = incoming.searchParams.get('url');
        if (!target) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Missing query param: url' }));
          return;
        }
        const u = new URL(target);
        if (!(u.protocol === 'https:' || u.protocol === 'http:')) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Only http/https protocols are allowed' }));
          return;
        }
        if (!isAllowedHost(u.host)) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: `Host not allowed: ${u.host}` }));
          return;
        }

        const method = (req.method || 'GET').toUpperCase();
        if (method === 'GET' && proxy404CacheGet(u.toString())) {
          res.statusCode = 404;
          res.end();
          return;
        }

        const controller = new AbortController();
        const abortUpstream = () => {
          try {
            controller.abort();
          } catch {
            // ignore
          }
        };
        res.on('close', abortUpstream);
        res.on('error', abortUpstream);

        const upstreamHeaders: Record<string, string> = {};
        const skipHeaders = new Set([
          'connection',
          'keep-alive',
          'proxy-authenticate',
          'proxy-authorization',
          'te',
          'trailer',
          'transfer-encoding',
          'upgrade',
          'host',
          'origin',
          'referer',
          'sec-fetch-dest',
          'sec-fetch-mode',
          'sec-fetch-site',
          'sec-fetch-user',
          'x-gw-session',
        ]);
        for (const [k, v] of Object.entries(req.headers || {})) {
          const key = k.toLowerCase();
          if (skipHeaders.has(key)) continue;
          if (typeof v === 'string') upstreamHeaders[key] = v;
          else if (Array.isArray(v)) upstreamHeaders[key] = v.join(', ');
        }
        upstreamHeaders['accept-encoding'] = 'identity';
        if (!('cookie' in upstreamHeaders)) {
          const cookie = buildCookieHeader(sessionId, u.host);
          if (cookie) upstreamHeaders['cookie'] = cookie;
        }

        const canHaveBody = method !== 'GET' && method !== 'HEAD';

        let upstreamResp: Response;
        try {
          const readableStatic = Readable as typeof Readable & { toWeb?: (stream: IncomingMessage) => ReadableStream };
          const bodyWeb = canHaveBody && readableStatic.toWeb ? readableStatic.toWeb(req) : undefined;
          const fetchOpts: RequestInit & { duplex?: 'half' } = {
            method,
            headers: upstreamHeaders,
            signal: controller.signal,
          };
          if (bodyWeb) {
            fetchOpts.body = bodyWeb as unknown as BodyInit;
            fetchOpts.duplex = 'half';
          }
          try {
            upstreamResp = await fetch(u.toString(), fetchOpts);
          } catch (e: unknown) {
            const errObj = e as { cause?: { code?: string; message?: string }; code?: string; message?: string };
            const code = errObj?.cause?.code || errObj?.code || '';
            const msg = errObj?.cause?.message || errObj?.message || String(e);
            const canRetry = typeof code === 'string' && (
              code.includes('UND_ERR_CONNECT') ||
              code.includes('UND_ERR_SOCKET') ||
              code.includes('UND_ERR_HEADERS_TIMEOUT') ||
              code.includes('UND_ERR_BODY_TIMEOUT') ||
              code.includes('ECONNRESET') ||
              code.includes('EPIPE') ||
              code.includes('ETIMEDOUT') ||
              code.includes('ENOTFOUND') ||
              code.includes('EAI_AGAIN')
            );

            if (canRetry && !controller.signal.aborted) {
              console.warn('[gw/proxy] upstream fetch failed, retrying once:', {
                url: u.toString(),
                code,
                message: msg,
              });
              await sleep(120);
              upstreamResp = await fetch(u.toString(), fetchOpts);
            } else {
              throw e;
            }
          }
        } catch (e: unknown) {
          const errObj = e as { name?: string; cause?: { code?: string; message?: string }; code?: string; message?: string };
          const name = errObj?.name || '';
          if (name === 'AbortError' || controller.signal.aborted) {
            if (!res.writableEnded) res.end();
            return;
          }
          const code = errObj?.cause?.code || errObj?.code || '';
          const msg = errObj?.cause?.message || errObj?.message || String(e);
          console.warn('[gw/proxy] upstream fetch error:', {
            url: u.toString(),
            method,
            code,
            message: msg,
          });
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: msg, code, url: u.toString() }));
          return;
        }

        res.statusCode = upstreamResp.status;
        if (method === 'GET' && upstreamResp.status === 404) {
          proxy404CacheSet(u.toString());
        }
        const upstreamEncoded = !!upstreamResp.headers.get('content-encoding');
        const proxyAllowHeaders = [
          'content-type',
          ...(upstreamEncoded ? [] : ['content-length']),
          'content-range',
          'accept-ranges',
          'cache-control',
          'expires',
          'etag',
          'last-modified',
          'vary',
          'content-disposition',
          'location',
        ];
        forwardHeaders(upstreamResp.headers, res, proxyAllowHeaders);

        const getSetCookie = (upstreamResp.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.bind(upstreamResp.headers);
        const setCookies: string[] = typeof getSetCookie === 'function' ? getSetCookie() : [];
        if (setCookies?.length) storeCookies(sessionId, u.host, setCookies);

        if (!upstreamResp.body) {
          res.end();
          return;
        }

        let nodeStream: Readable;
        try {
          nodeStream = Readable.fromWeb(upstreamResp.body as Parameters<typeof Readable.fromWeb>[0]);
        } catch (e: unknown) {
          console.warn('[gw/proxy] Readable.fromWeb failed:', (e as Error)?.message || e);
          res.end();
          return;
        }
        nodeStream.on('error', (e: Error) => {
          if (e?.name === 'AbortError' || controller.signal.aborted) return;
          console.warn('[gw/proxy] stream error:', e?.message || e);
        });
        res.on('close', () => {
          try {
            nodeStream.destroy();
          } catch {
            // ignore
          }
        });
        nodeStream.pipe(res);
        return;
      }

      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: `Unknown service: ${service}` }));
    } catch (err: unknown) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  };

  return {
    name: 'api-gateway',
    configureServer(server) {
      server.middlewares.use('/api/gw', handler);
      server.middlewares.use('/api/gw/', handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/gw', handler);
      server.middlewares.use('/api/gw/', handler);
    },
  };
}
