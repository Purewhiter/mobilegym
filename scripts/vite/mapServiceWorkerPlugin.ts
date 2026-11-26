import fs from 'fs';
import path from 'path';
import type { ServerResponse } from 'http';
import type { Connect, Plugin } from 'vite';

const MIME: Record<string, string> = {
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.css': 'text/css',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.bin': 'application/octet-stream',
};

/**
 * 把 `apps/Map/sw/` 暴露到根路径：
 *   `/map-sw.js`               → `apps/Map/sw/map-sw.js`
 *   `/map-cache/<file>`        → `apps/Map/sw/<file>` 或 `mobilegym-data/map/cache/<file>`（legacy dev fallback）
 *   `/map-vector-cache/<file>` → `apps/Map/sw/vector/<file>` 或 `mobilegym-data/map/vector/<file>`
 *
 * 生产 build 只把 SW 文件和小 bootstrap manifest 复制到 dist；地图缓存由 CDN 提供。
 */
export function mapServiceWorkerPlugin(rootDir: string): Plugin {
  const SW_ROOT = path.resolve(rootDir, 'apps/Map/sw');
  const CDN_MAP_ROOT = path.resolve(rootDir, 'mobilegym-data/map');

  const sendFile = (res: ServerResponse, filePath: string) => {
    const ext = path.extname(filePath).toLowerCase();
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Service-Worker-Allowed', '/');
    fs.createReadStream(filePath).pipe(res);
  };

  const swMiddleware: Connect.NextHandleFunction = (req, res, next) => {
    if (req.url && req.url.split('?')[0] === '/map-sw.js') {
      const filePath = path.join(SW_ROOT, 'map-sw.js');
      if (fs.existsSync(filePath)) {
        sendFile(res, filePath);
        return;
      }
    }
    next();
  };

  const makeCacheMiddleware = (prefix: string, roots: string[]): Connect.NextHandleFunction => (req, res, next) => {
    const url = req.url || '/';
    const rel = decodeURIComponent(url.split('?')[0]).replace(new RegExp(`^${prefix}`), '').replace(/^\/+/, '');
    if (!rel || rel.includes('..')) return next();
    for (const root of roots) {
      const filePath = path.join(root, rel);
      if (filePath.startsWith(root + path.sep) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        sendFile(res, filePath);
        return;
      }
    }
    // 显式 404，避免落到 Vite 的 SPA fallback 把 index.html 当成缓存文件返回
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain');
    res.end('not found');
  };

  const rasterCacheMiddleware = makeCacheMiddleware('/map-cache/', [SW_ROOT, path.join(CDN_MAP_ROOT, 'cache')]);
  const vectorCacheMiddleware = makeCacheMiddleware('/map-vector-cache/', [
    path.join(SW_ROOT, 'vector'),
    path.join(CDN_MAP_ROOT, 'vector'),
  ]);

  return {
    name: 'map-service-worker',
    configureServer(server) {
      server.middlewares.use(swMiddleware);
      server.middlewares.use('/map-cache/', rasterCacheMiddleware);
      server.middlewares.use('/map-vector-cache/', vectorCacheMiddleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(swMiddleware);
      server.middlewares.use('/map-cache/', rasterCacheMiddleware);
      server.middlewares.use('/map-vector-cache/', vectorCacheMiddleware);
    },
    closeBundle() {
      const outDir = path.resolve(rootDir, 'dist');
      if (!fs.existsSync(outDir)) return;
      const swSrc = path.join(SW_ROOT, 'map-sw.js');
      if (fs.existsSync(swSrc)) fs.copyFileSync(swSrc, path.join(outDir, 'map-sw.js'));
      const bootstrapSrc = path.join(SW_ROOT, 'vector', 'bootstrap-manifest.json');
      if (fs.existsSync(bootstrapSrc)) {
        const bootstrapOutDir = path.join(outDir, 'map-vector-cache');
        fs.mkdirSync(bootstrapOutDir, { recursive: true });
        fs.copyFileSync(bootstrapSrc, path.join(bootstrapOutDir, 'bootstrap-manifest.json'));
      }
    },
  };
}
