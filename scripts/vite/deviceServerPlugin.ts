import path from 'path';
import { pathToFileURL } from 'url';
import type { IncomingMessage, ServerResponse } from 'http';
import { loadEnv, type Connect, type Plugin } from 'vite';

type DeviceHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  next: (err?: unknown) => void,
) => Promise<void>;

/**
 * Device server（`device/`）挂到 `/__device`：页面和 Python bench 访问同一个进程。
 * - dev：`ssrLoadModule` 直接加载 TS，首个请求时初始化
 * - preview：启动时用 esbuild 把 `device/server.ts` 打成单个 ESM 再 import
 * 两种模式下所有 session 共享同一份 App catalog（只解析一次）。
 */
export function deviceServerPlugin(rootDir: string, mode: string): Plugin {
  const cdnBase = (loadEnv(mode, rootDir, '').VITE_CDN_BASE?.trim() || '/cdn').replace(/\/+$/, '');

  // Plugin middleware runs before Vite strips `base`, so mount under it too (VITE_BASE=/sim/).
  const base = (process.env.VITE_BASE || '/').replace(/\/+$/, '');
  const mountPaths = base ? ['/__device', `${base}/__device`] : ['/__device'];
  const options = { root: rootDir, cdnBase, appAssetsBase: `${base}/@app-assets/` };

  const mount = (middlewares: Connect.Server, load: () => Promise<DeviceHandler>) => {
    let handler: Promise<DeviceHandler> | null = null;
    const serve: Connect.NextHandleFunction = (req, res, next) => {
      handler ??= load().catch((err) => {
        handler = null;
        throw err;
      });
      handler.then((h) => h(req, res, next)).catch(next);
    };
    for (const mountPath of mountPaths) middlewares.use(mountPath, serve);
  };

  return {
    name: 'device-server',
    configureServer(server) {
      mount(server.middlewares, async () => {
        const mod = await server.ssrLoadModule('/device/server.ts');
        return mod.createDeviceServer(options).handler;
      });
    },
    configurePreviewServer(server) {
      mount(server.middlewares, async () => {
        const { build } = await import('esbuild');
        const outfile = path.join(rootDir, 'node_modules', '.cache', 'mobilegym-device', 'server.mjs');
        await build({
          entryPoints: [path.join(rootDir, 'device', 'server.ts')],
          outfile,
          bundle: true,
          platform: 'node',
          format: 'esm',
          target: 'node20',
          logLevel: 'warning',
        });
        const mod = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
        return mod.createDeviceServer(options).handler;
      });
    },
  };
}
