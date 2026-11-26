import fs from 'fs';
import path from 'path';
import type { Plugin } from 'vite';

const MIME: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.json': 'application/json',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};

const PREFIX = '/@app-assets/';
const NON_STATIC_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.md']);

function isStaticAssetFile(fileName: string): boolean {
  if (fileName.startsWith('.')) return false;
  return !NON_STATIC_EXTS.has(path.extname(fileName).toLowerCase());
}

function walkDir(dir: string, base: string, cb: (filePath: string, relPath: string) => void) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walkDir(full, rel, cb);
    else if (entry.isFile() && isStaticAssetFile(entry.name)) cb(full, rel);
  }
}

function scanAppAssetsRefs(text: string, assetApps: Set<string>, wmrApps: Set<string>) {
  const re = /\/@app-assets\/([^/'"`\\\s]+)\/(wmr\/)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[2]) wmrApps.add(m[1]);
    else assetApps.add(m[1]);
  }
}

function deviceDirUsesAppAssets(deviceDir: string, appName: string): { assets: boolean; wmr: boolean } {
  const found = { assets: false, wmr: false };
  if (!fs.existsSync(deviceDir)) return found;
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && /\.(?:ts|tsx|mts|js|mjs)$/.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes(`/@app-assets/${appName}/wmr/`)) found.wmr = true;
        if (text.includes('appAssetsBase') || new RegExp(`/@app-assets/${appName}/(?!wmr/)`).test(text)) {
          found.assets = true;
        }
      }
    }
  };
  visit(deviceDir);
  return found;
}

/**
 * 让 app 自带的静态资源在 dev/build 下都能通过稳定 URL 访问。
 *
 * URL:
 * - `/@app-assets/<AppName>/<path>`     → `apps/<AppName>/assets/<path>`
 * - `/@app-assets/<AppName>/wmr/<path>` → `apps/<AppName>/wmr/<path>`
 *
 * Dev: 中间件直接伺服文件
 * Build: `generateBundle` 把文件拷贝到 `dist/@app-assets/`
 */
export function serveAppAssetsPlugin(rootDir: string): Plugin {
  let resolvedBase = '/';

  function resolveAppStaticFile(appName: string, relPath: string): string | null {
    for (const base of ['apps', 'system']) {
      const appRoot = path.join(rootDir, base, appName);
      const target = relPath.startsWith('wmr/')
        ? path.join(appRoot, 'wmr', relPath.slice('wmr/'.length))
        : path.join(appRoot, 'assets', relPath);
      if (target.startsWith(appRoot + path.sep) && isStaticAssetFile(path.basename(target)) && fs.existsSync(target)) {
        return target;
      }
    }
    return null;
  }

  return {
    name: 'serve-app-assets',

    configResolved(config) {
      resolvedBase = config.base || '/';
    },

    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url;
        if (!url || !url.startsWith(PREFIX)) return next();

        const relPath = decodeURIComponent(url.slice(PREFIX.length).split('?')[0]);
        if (relPath.includes('..') || relPath.startsWith('/')) {
          res.statusCode = 403;
          res.end('Forbidden');
          return;
        }

        const slashIdx = relPath.indexOf('/');
        if (slashIdx <= 0) return next();
        const appName = relPath.slice(0, slashIdx);
        const assetRel = relPath.slice(slashIdx + 1);

        const filePath = resolveAppStaticFile(appName, assetRel);
        if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return next();

        const ext = path.extname(filePath).toLowerCase();
        res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
        res.setHeader('Cache-Control', 'max-age=31536000, immutable');
        fs.createReadStream(filePath).pipe(res);
      });
    },

    generateBundle(_options, bundle) {
      const bundledFiles = new Set<string>();
      for (const rawId of this.getModuleIds()) {
        if (!rawId || rawId.startsWith('\0')) continue;
        const cleanId = rawId.split('?', 1)[0];
        if (cleanId) bundledFiles.add(path.resolve(cleanId));
      }

      const referencedAssetApps = new Set<string>();
      const referencedWmrApps = new Set<string>();
      for (const file of Object.values(bundle)) {
        if (file.type === 'chunk' && typeof file.code === 'string') {
          scanAppAssetsRefs(file.code, referencedAssetApps, referencedWmrApps);
        } else if (file.type === 'asset') {
          if (typeof file.source === 'string') {
            scanAppAssetsRefs(file.source, referencedAssetApps, referencedWmrApps);
          }
          if (Array.isArray(file.originalFileNames)) {
            for (const orig of file.originalFileNames) {
              bundledFiles.add(path.resolve(rootDir, orig));
            }
          }
        }
      }

      if (resolvedBase !== '/') {
        const want = `${resolvedBase}@app-assets/`;
        for (const file of Object.values(bundle)) {
          if (file.type === 'chunk' && typeof file.code === 'string') {
            file.code = file.code.split(PREFIX).join(want);
          } else if (file.type === 'asset' && typeof file.source === 'string') {
            file.source = file.source.split(PREFIX).join(want);
          }
        }
      }

      for (const base of ['apps', 'system']) {
        const baseDir = path.join(rootDir, base);
        if (!fs.existsSync(baseDir)) continue;
        for (const app of fs.readdirSync(baseDir, { withFileTypes: true })) {
          if (!app.isDirectory()) continue;
          const deviceUsage = deviceDirUsesAppAssets(path.join(baseDir, app.name, 'device'), app.name);
          const emitAssets = referencedAssetApps.has(app.name) || deviceUsage.assets;
          const emitWmr = referencedWmrApps.has(app.name) || deviceUsage.wmr;

          const assetsDir = path.join(baseDir, app.name, 'assets');
          if (emitAssets && fs.existsSync(assetsDir)) {
            walkDir(assetsDir, '', (filePath, relPath) => {
              if (bundledFiles.has(path.resolve(filePath))) return;
              this.emitFile({
                type: 'asset',
                fileName: `@app-assets/${app.name}/${relPath}`,
                source: fs.readFileSync(filePath),
              });
            });
          }

          const wmrDir = path.join(baseDir, app.name, 'wmr');
          if (emitWmr && fs.existsSync(wmrDir)) {
            walkDir(wmrDir, '', (filePath, relPath) => {
              if (bundledFiles.has(path.resolve(filePath))) return;
              this.emitFile({
                type: 'asset',
                fileName: `@app-assets/${app.name}/wmr/${relPath}`,
                source: fs.readFileSync(filePath),
              });
            });
          }
        }
      }
    },
  };
}
