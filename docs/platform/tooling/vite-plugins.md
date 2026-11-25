# Vite Plugins

Vite plugin behavior is documented in full in [build.md](build.md). This page is the quick lookup for plugin-related platform work.

## Areas

| Area | Purpose |
|---|---|
| App discovery | `import.meta.glob` discovers manifests, app entry components, and `state.ts` stores. |
| Asset handling | App-owned assets are imported through Vite (or served via `serveAppAssetsPlugin` at `/@app-assets/<AppName>/...`), not hard-coded from `public/<app>/...`. |
| CDN / media | `serveCdnPlugin` serves repo-local `mobilegym-data/` at `/cdn/` (with HTTP Range support); see [`../app/media-assets.md`](../app/media-assets.md). |
| Device server | `deviceServerPlugin` mounts `/__device/*` (`device/server.ts`) in dev and preview for per-session state, providers, virtual FS, and shared catalogs; see [`../state/device-server.md`](../state/device-server.md). |
| Map Service Worker | `mapServiceWorkerPlugin` serves `/map-sw.js` and emits `map-sw.js` + `map-vector-cache/bootstrap-manifest.json` into `dist/`. |
| API gateway | `apiGatewayPlugin` provides `/api/gw/fetch` and `/api/gw/proxy` for `NetworkService`. |
| Navigation exploration | There are no generated static navigation artifacts; explore a running app with `scripts/explore_nav_graph.py` (see [`../navigation/routes.md`](../navigation/routes.md)). |

New app files may require restarting `npm run dev`; Vite HMR handles edits but not always new glob entries.

## Related Docs

- Build tooling overview → [build.md](build.md)
- App contract → [../app/module-contract.md](../app/module-contract.md)
