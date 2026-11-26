# scripts

脚本按用途分组，根目录只保留项目常用入口。

## 根目录

- `lint_store_getters.mjs`：检测 Zustand store actions 中的查询式 getter 及其消费订阅（见 `docs/platform/state/model.md`）
- `explore_nav_graph.py`：在运行中的模拟器上逐个点击带标签的元素，记录点击和随后返回各落到哪个 URL；`--diff` 比较两个构建的导航图（配合 `explore_config/<appId>.json` 限定探索范围，见 `docs/platform/navigation/routes.md`）
- `explore_apps.sh OUT_DIR app...`：先 build，再用 nginx 网关起服务，并行探索多个 App 的导航图（多个 App 一起探索时不要用 vite dev，它扛不住每次点击后的整页重载）
- `explore_config/`：各 App 导航图探索边界配置（`*.json`）

这些是导航图探索、状态 store 检查等正式开发入口。

## bench

Benchmark 运行与任务索引维护工具。

- `bench_real_device.sh`：真机 / ADB sim2real 评测入口，读取 `bench_env/splits/sim2real_instructions.json`
- `examples.sh`：常用 `bench_env.run` 命令示例，默认不执行
- `audit/update_task_index.py`：从 `TaskRegistry` 读取元数据，自动更新各 suite `tasks.py` 顶部的任务索引注释（支持 `--check` 仅检查不改写）

## ime

- `build_pinyin_dict.mjs`：从 Rime 词库生成输入法拼音词典（`mobilegym-data/ime/pinyin_dict.json` 与 `os/keyboard/pinyinData.ts`）

## dev

开发与发布辅助脚本。

- `dump_app_state_schema.py`：从运行中的开发服务器抓取 `__SIM__.getState()` 结构并生成 `docs/api/app-state-schema.md`
- `nav_graph_viewer.html`：离线导航图 JSON 可视化页面（已从 `public/` 移出，不再打进 `dist/`）
- `package_data.sh`：将 `mobilegym-data/` 按白名单打包为 GitHub Release 双分包（`core` 与 `social`）
- `prepare-themes.py`：从 `./themes/` 提取并生成 `mobilegym-data/themes/` 静态主题资源

## vite

从 `vite.config.ts` 拆分的 Vite 插件模块：

- `accessLogPlugin.ts`：dev / preview 请求访问日志
- `apiGatewayPlugin.ts`：`/api/gw/*` 同源代理网关
- `appAssetsPlugin.ts`：`/@app-assets/<AppName>/*` 资源服务与构建发射
- `cdnPlugin.ts`：`/cdn/*` 映射到本地 `mobilegym-data/`（支持 HTTP Range）
- `dataEndpointsPlugin.ts`：本地 `/api/list-public-files` 与 `/api/runs` 辅助接口
- `deviceServerPlugin.ts`：挂载 `/__device/*` 设备服务端
- `mapServiceWorkerPlugin.ts`：`/map-sw.js` 与离线矢量缓存清单处理
- `tailwindCliPlugin.ts`：Tailwind CSS v4 CLI 编译与监听

## server

Nginx + API gateway + Device Server 生产服务入口。

- `start_nginx_gateway.sh`：一键启动静态文件服务（Nginx）、`/api/gw/*` 后端网关和 `/__device/*` 多分片设备服务端（默认 HTTPS `:4180` + 本机明文 HTTP `127.0.0.1:4182`）
- `build_device_server.mjs`：使用 esbuild 将独立设备服务端（`device/main.ts`）打包为单文件 ESM（默认输出 `.nginx/device-server.mjs`，供 `start_nginx_gateway.sh` 使用）
- `api_gateway.py`：Nginx 配套的 Starlette `/api/gw/*` 转发网关服务
