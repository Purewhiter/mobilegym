import type { IncomingMessage, ServerResponse } from 'http';
import type { Connect, Plugin } from 'vite';

/**
 * Vite plugin to log HTTP access requests.
 * Works for both dev server (`npm run dev`) and preview server (`npm run preview`).
 */
export function accessLogPlugin(): Plugin {
  const logMiddleware: Connect.NextHandleFunction = (
    req: IncomingMessage,
    res: ServerResponse,
    next: Connect.NextFunction,
  ) => {
    const start = Date.now();
    const originalEnd = res.end.bind(res);

    res.end = ((...args: Parameters<ServerResponse['end']>) => {
      const duration = Date.now() - start;
      const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      const status = res.statusCode;
      const method = req.method || 'GET';
      const url = req.url || '/';

      const statusColor = status >= 400 ? '\x1b[31m' : status >= 300 ? '\x1b[33m' : '\x1b[32m';
      console.log(`${time} \x1b[36m${method}\x1b[0m ${url} ${statusColor}${status}\x1b[0m ${duration}ms`);

      return originalEnd(...args);
    }) as ServerResponse['end'];

    next();
  };

  return {
    name: 'access-log',
    configureServer(server) {
      server.middlewares.use(logMiddleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(logMiddleware);
    },
  };
}
