import fs from 'fs';
import path from 'path';
import type { Connect, Plugin } from 'vite';

const MIME: Record<string, string> = {
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.json': 'application/json',
};

/**
 * Dev 环境下把 `/cdn/` 映射到仓库根的 `mobilegym-data/`（gitignored），
 * 与生产 nginx 的 alias 行为一致；生产 nginx.source.conf 里的 `location /cdn/` 等价。
 */
export function serveCdnPlugin(rootDir: string): Plugin {
  const CDN_ROOT = path.resolve(rootDir, 'mobilegym-data');

  const serveCdnMiddleware: Connect.NextHandleFunction = (req, res, next) => {
    const url = req.url || '/';
    const rel = decodeURIComponent(url.split('?')[0]).replace(/^\/+/, '');
    if (!rel || rel.includes('..')) return next();

    const filePath = path.join(CDN_ROOT, rel);
    if (!filePath.startsWith(CDN_ROOT) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return next();
    }

    const ext = path.extname(filePath).toLowerCase();
    const size = fs.statSync(filePath).size;
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
    res.setHeader('Accept-Ranges', 'bytes');

    // <video> 拖动进度、Safari 播放都要 Range（nginx 默认支持，这里对齐）
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${size}`);
        res.end();
        return;
      }
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      res.setHeader('Content-Length', end - start + 1);
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
    res.setHeader('Content-Length', size);
    fs.createReadStream(filePath).pipe(res);
  };

  return {
    name: 'serve-cdn',
    configureServer(server) {
      server.middlewares.use('/cdn/', serveCdnMiddleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use('/cdn/', serveCdnMiddleware);
    },
  };
}
