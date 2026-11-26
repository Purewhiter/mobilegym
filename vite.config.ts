import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

import { accessLogPlugin } from './scripts/vite/accessLogPlugin';
import { apiGatewayPlugin } from './scripts/vite/apiGatewayPlugin';
import { serveAppAssetsPlugin } from './scripts/vite/appAssetsPlugin';
import { serveCdnPlugin } from './scripts/vite/cdnPlugin';
import { listPublicFilesPlugin, runsExplorerPlugin } from './scripts/vite/dataEndpointsPlugin';
import { deviceServerPlugin } from './scripts/vite/deviceServerPlugin';
import { mapServiceWorkerPlugin } from './scripts/vite/mapServiceWorkerPlugin';
import { tailwindCliPlugin } from './scripts/vite/tailwindCliPlugin';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default defineConfig(({ mode }) => ({
  // 默认根路径部署（mobilegym.dev/、本地 dev、bench_env 都用 '/'）。
  // demo 分支的 GitHub Pages 部署把模拟器放在 /sim/ 子路径，通过
  // VITE_BASE=/sim/ 覆盖，使打包出的资源 URL 自动带前缀。
  base: process.env.VITE_BASE || '/',
  server: {
    port: 3000,
    host: '0.0.0.0',
    allowedHosts: true as const,
    watch: {
      ignored: [
        '**/runs/**',
        '**/runs-old/**',
        '**/runs-*/**',
        '**/mobilegym-data/**',
      ],
    },
  },
  plugins: [
    tailwindCliPlugin(__dirname),
    react(),
    accessLogPlugin(),
    serveAppAssetsPlugin(__dirname),
    serveCdnPlugin(__dirname),
    deviceServerPlugin(__dirname, mode),
    mapServiceWorkerPlugin(__dirname),
    listPublicFilesPlugin(__dirname),
    runsExplorerPlugin(__dirname),
    apiGatewayPlugin(mode),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
    dedupe: ['react', 'react-dom', 'lucide-react'],
  },
}));
