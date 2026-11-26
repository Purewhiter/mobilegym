import path from 'path';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import type { Plugin } from 'vite';

/**
 * 用 Tailwind CLI (Rust 原生) 代替 JS 插件生成 CSS。
 * JS 插件需 ~40 秒，CLI 只需 ~1 秒。
 *
 * Dev: 先同步 build 一次确保 `index.css` 存在，再后台 `--watch`
 * Build: 同步 build 一次即可
 */
export function tailwindCliPlugin(rootDir: string): Plugin {
  const bin = path.join(rootDir, 'node_modules', '.bin', 'tailwindcss');
  const input = path.join(rootDir, 'app.css');
  const output = path.join(rootDir, 'index.css');
  const isWin = process.platform === 'win32';
  let child: ChildProcess | null = null;
  let stopping = false;
  let restartCount = 0;
  let lastStartTime = 0;

  const MAX_FAST_RESTARTS = 5;
  const FAST_EXIT_THRESHOLD_MS = 3000;

  function buildSync() {
    execFileSync(bin, ['-i', input, '-o', output], {
      cwd: rootDir,
      stdio: 'pipe',
      shell: isWin,
    });
  }

  function startWatch() {
    if (stopping) return;

    const now = Date.now();
    if (now - lastStartTime < FAST_EXIT_THRESHOLD_MS) {
      restartCount++;
    } else {
      restartCount = 0;
    }

    if (restartCount >= MAX_FAST_RESTARTS) {
      console.error(
        `\x1b[31m[tailwind] ✗ watcher crashed ${MAX_FAST_RESTARTS} times in a row, giving up.\x1b[0m\n` +
        `  CSS will NOT auto-update. Restart the dev server to retry.`,
      );
      return;
    }

    lastStartTime = now;
    child = spawn(bin, ['-i', input, '-o', output, '--watch=always'], {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: isWin,
    });

    const pid = child.pid;
    console.log(`\x1b[36m[tailwind]\x1b[0m watcher started (pid ${pid})`);

    child.stderr?.on('data', (d: Buffer) => {
      const msg = d.toString().trim();
      if (msg && !msg.includes('Done in')) console.log(`\x1b[36m[tailwind]\x1b[0m ${msg}`);
    });

    child.on('exit', (code, signal) => {
      child = null;
      if (stopping) return;
      const delay = Math.min(1000 * 2 ** restartCount, 10000);
      console.warn(
        `\x1b[33m[tailwind] ⚠ watcher exited unexpectedly\x1b[0m (code=${code}, signal=${signal}), restarting in ${delay}ms...`,
      );
      setTimeout(startWatch, delay);
    });

    child.on('error', (err) => {
      console.error(`\x1b[31m[tailwind] ✗ watcher error:\x1b[0m`, err.message);
    });
  }

  function stopWatch() {
    stopping = true;
    if (!child) return;
    child.kill();
    child = null;
  }

  return {
    name: 'tailwind-cli',

    buildStart() {
      buildSync();
    },

    configureServer(server) {
      buildSync();
      startWatch();
      server.httpServer?.on('close', stopWatch);
    },
  };
}
