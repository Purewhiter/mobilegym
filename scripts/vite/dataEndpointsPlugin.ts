import fs from 'fs';
import path from 'path';
import type { Plugin } from 'vite';

/**
 * Generate a human-readable label from filename.
 * Format: "appName [Type]" or "appName [Type] (suffix)"
 */
export function generateLabel(filename: string, type: string): string {
  const name = filename.replace(/\.(jsonl?|json)$/, '');

  const typePatterns = [
    /_?action_tasks_?/gi,
    /_?nav_graph_?/gi,
    /_?data_graph_?/gi,
  ];

  let appName = name;
  let suffix = '';

  for (const pattern of typePatterns) {
    const match = name.match(pattern);
    if (match) {
      const idx = name.search(pattern);
      appName = name.slice(0, idx).replace(/_+$/, '');
      suffix = name.slice(idx + match[0].length).replace(/^_+|_+$/g, '');
      break;
    }
  }

  const parts: string[] = [];
  if (appName) parts.push(appName);

  if (type === 'nav_graph') {
    parts.push('[Schema]');
  } else if (type === 'data_graph') {
    parts.push('[Data]');
  } else if (type === 'action_tasks') {
    if (suffix === 'data') {
      parts.push('[Data]');
      suffix = '';
    } else {
      parts.push('[Schema]');
    }
  }

  if (suffix) {
    const cleanSuffix = suffix.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    if (cleanSuffix) parts.push(`(${cleanSuffix})`);
  }

  if (parts.length === 0) {
    parts.push(filename);
  }

  return parts.join(' ');
}

/**
 * Vite plugin to provide `/api/list-public-files` endpoint.
 * Allows HTML viewers to auto-discover data files in the public directory.
 */
export function listPublicFilesPlugin(rootDir: string): Plugin {
  return {
    name: 'list-public-files',
    configureServer(server) {
      server.middlewares.use('/api/list-public-files', (_req, res) => {
        const publicDir = path.resolve(rootDir, 'public');

        try {
          const files = fs.readdirSync(publicDir);

          const actionTasks: { id: string; label: string; file: string }[] = [];
          const navGraphs: { id: string; label: string; file: string }[] = [];

          for (const file of files) {
            const filePath = path.join(publicDir, file);
            const stat = fs.statSync(filePath);
            if (!stat.isFile()) continue;

            const lowerFile = file.toLowerCase();

            if (lowerFile.includes('action_tasks') && (file.endsWith('.json') || file.endsWith('.jsonl'))) {
              actionTasks.push({
                id: file.replace(/\.[^.]+$/, ''),
                label: generateLabel(file, 'action_tasks'),
                file: `/${file}`,
              });
            } else if ((lowerFile.includes('nav_graph') || lowerFile.includes('data_graph')) && file.endsWith('.json')) {
              navGraphs.push({
                id: file.replace(/\.[^.]+$/, ''),
                label: generateLabel(file, lowerFile.includes('data_graph') ? 'data_graph' : 'nav_graph'),
                file: `/${file}`,
              });
            }
          }

          const sortByFile = (a: { file: string }, b: { file: string }) => a.file.localeCompare(b.file);
          actionTasks.sort(sortByFile);
          navGraphs.sort(sortByFile);

          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({
            action_tasks: actionTasks,
            nav_graphs: navGraphs,
          }));
        } catch (err) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      });
    },
  };
}

/**
 * Vite plugin to serve runs directory for `run_explorer.html`.
 * Provides `/api/runs` endpoints to list and read run data.
 */
export function runsExplorerPlugin(rootDir: string): Plugin {
  const RUNS_DIR = path.resolve(rootDir, 'runs');

  return {
    name: 'runs-explorer-api',

    configureServer(server) {
      server.middlewares.use('/api/runs', (req, res) => {
        const url = new URL(req.url || '/', `http://${req.headers.host}`);
        const pathParts = url.pathname.split('/').filter(Boolean);

        const isRunDir = (dir: string) =>
          fs.existsSync(path.join(dir, 'meta.json'))
          || fs.existsSync(path.join(dir, 'results.jsonl'))
          || fs.existsSync(path.join(dir, 'trajectory'));

        const isDirEntry = (e: fs.Dirent) => e.isDirectory() || e.isSymbolicLink();
        const isResolvedDir = (parent: string, e: fs.Dirent) => {
          if (e.isDirectory()) return true;
          if (!e.isSymbolicLink()) return false;
          try {
            return fs.statSync(path.join(parent, e.name)).isDirectory();
          } catch {
            return false;
          }
        };

        // /api/runs - list runs (supports nested dirs like agent/timestamp)
        if (pathParts.length === 0) {
          try {
            if (!fs.existsSync(RUNS_DIR)) {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ runs: [] }));
              return;
            }

            const runs: string[] = [];
            const topEntries = fs.readdirSync(RUNS_DIR, { withFileTypes: true });
            for (const e of topEntries) {
              if (!isDirEntry(e)) continue;
              const topDir = path.join(RUNS_DIR, e.name);
              if (isRunDir(topDir)) {
                runs.push(e.name);
              } else {
                const subEntries = fs.readdirSync(topDir, { withFileTypes: true });
                for (const sub of subEntries) {
                  if (!isDirEntry(sub)) continue;
                  if (isRunDir(path.join(topDir, sub.name))) {
                    runs.push(`${e.name}/${sub.name}`);
                  }
                }
              }
            }
            runs.sort((a, b) => b.localeCompare(a));

            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ runs }));
          } catch (err) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
          }
          return;
        }

        // /api/runs/:runName/... - access run files
        let runDepth = 1;
        let runDir = path.join(RUNS_DIR, pathParts[0]);

        if (pathParts.length >= 2 && !isRunDir(runDir)) {
          const nested = path.join(RUNS_DIR, pathParts[0], pathParts[1]);
          if (fs.existsSync(nested) && fs.statSync(nested).isDirectory()) {
            runDir = nested;
            runDepth = 2;
          }
        }

        const runName = pathParts.slice(0, runDepth).join('/');

        // Security: prevent path traversal
        if (!runDir.startsWith(RUNS_DIR) || runName.includes('..')) {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: 'Forbidden' }));
          return;
        }

        if (!fs.existsSync(runDir)) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'Run not found' }));
          return;
        }

        const subPath = pathParts.slice(runDepth).join('/');

        // /api/runs/:runName - list run contents
        if (!subPath) {
          try {
            const entries = fs.readdirSync(runDir, { withFileTypes: true });
            const files = entries.filter(e => e.isFile()).map(e => e.name);
            const dirs = entries.filter(e => isResolvedDir(runDir, e)).map(e => e.name);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ files, directories: dirs }));
          } catch (err) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
          }
          return;
        }

        // /api/runs/:runName/trajectory - list task directories
        if (subPath === 'trajectory') {
          const trajDir = path.join(runDir, 'trajectory');
          if (!fs.existsSync(trajDir)) {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ tasks: [] }));
            return;
          }

          try {
            const entries = fs.readdirSync(trajDir, { withFileTypes: true });
            const tasks = entries.filter(e => isResolvedDir(trajDir, e)).map(e => e.name);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ tasks }));
          } catch (err) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
          }
          return;
        }

        // /api/runs/:runName/trajectory/:taskDir - list task contents
        const subParts = subPath.split('/');
        if (subParts[0] === 'trajectory' && subParts.length === 2) {
          const taskDir = path.join(runDir, subPath);
          if (!taskDir.startsWith(runDir)) {
            res.statusCode = 403;
            res.end(JSON.stringify({ error: 'Forbidden' }));
            return;
          }

          if (!fs.existsSync(taskDir)) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'Task not found' }));
            return;
          }

          try {
            const entries = fs.readdirSync(taskDir);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ files: entries }));
          } catch (err) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
          }
          return;
        }

        // /api/runs/:runName/* - serve file
        const filePath = path.join(runDir, subPath);

        if (!filePath.startsWith(runDir)) {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: 'Forbidden' }));
          return;
        }

        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'File not found' }));
          return;
        }

        const ext = path.extname(filePath).toLowerCase();
        const mimeTypes: Record<string, string> = {
          '.json': 'application/json',
          '.jsonl': 'application/x-ndjson',
          '.txt': 'text/plain; charset=utf-8',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
        };

        res.setHeader('Content-Type', mimeTypes[ext] || 'application/octet-stream');
        res.end(fs.readFileSync(filePath));
      });
    },
  };
}
