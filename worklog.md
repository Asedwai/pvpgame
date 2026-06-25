---
Task ID: 1
Agent: Z.ai Code (main)
Task: 全面继承并理解上传的 pvpgame-main.zip 项目，将其移植到当前 Next.js 16 项目并让它在 `/` 路由上跑起来。

Work Log:
- 解压并通读 `/home/z/my-project/upload/pvpgame-main.zip`：React 19 + Vite + TS + Tailwind 4 + peerjs 的多人 PVP 乱斗平台跳跃游戏（2232 行 App.tsx + 可选 lobby-server.mjs）。
- 梳理源项目核心机制：host-authoritative 60Hz 物理模拟、coyote-time/jump-buffer/jump-cut、拳击+钩爪战斗、4 秒击杀归属、3 张预设地图 + base64 自定义地图编辑器、peerjs relay 大厅发现、客户端插值渲染。
- 安装 `peerjs@1.5.5` 到当前 Next.js 项目。
- 将 `src/App.tsx` 整体移植到 `src/app/page.tsx`，加 `'use client'`；UI 表单元素改用 shadcn `Button`/`Input`/`Textarea`，保留原生 `<select>`（带样式），保留原 zinc-950 暗色游戏主题。
- 适配 React 19 / Next.js 16 的严格 lint：
  - `react-hooks/refs`：移除渲染期对 `gameRef.current` 的读取，改用 `game` state（60fps 平滑仍由 rAF `renderFrame` 负责，效果/分数/朝向 20fps 足够）。
  - `react-hooks/set-state-in-effect`：删除挂载期冗余的 `refreshRooms` 调用；menu 视图改为渲染期派生 `visualPlayers`/`viewX`；重生镜头 snap 逻辑移入 rAF tick；menu 的 ref 清理保留为纯 ref 副作用 effect。
  - hydration mismatch（源于 `makeHostGame` 用 `Math.random()` 选出生点）：用 `useSyncExternalStore` 实现 `mounted` 门控，SSR/首帧只渲染暗色骨架，挂载后渲染完整游戏。
- 修复编辑器在小视口下底部固定工具栏遮挡导出按钮的问题：编辑区加 `pb-24`。
- 全局布局改为 `min-h-screen flex flex-col` + footer `mt-auto`，满足 sticky footer 规范。
- `bun run lint` → 0 error / 0 warning。
- Agent Browser 端到端验证：
  - 菜单渲染：标题、昵称、地图选择、创建/加入/刷新房间、地图编辑开关、房间号、地图码框、排行榜、游戏画布（含玩家）、footer 全部正常，无 hydration 警告。
  - 创建房间进入 host 模式：房间号生成、状态提示、冷却/计分/地图信息显示正常。
  - 物理引擎：`window` 派发 KeyA → 玩家从 1679px 左移到 475px；KeyW → y 从 418px 升到 329px（跳跃）。键盘→input ref→host 模拟→renderFrame→DOM 链路完整。
  - 地图编辑器：10 种图块 + 清空模式 + 底部固定工具栏渲染正常；点击画布放置图块（新增 `[8,4,2]` 砖头）；导出地图码 `eyJ2IjoxLCJuYW1lIjoi5oiR55qE5Zyw5Zu-...}` 解码为 `{"v":1,"name":"我的地图","tiles":[...]}`，并自动填入创建房间地图码框。
  - 移动端 390x844：布局自适应，footer 位于文档底部（docHeight=footerBottom=1293），无重叠。
  - 桌面 1280x800：零 console 错误/警告。

Stage Summary:
- 产物：`src/app/page.tsx`（约 2280 行，纯客户端游戏组件），`peerjs` 依赖已安装。
- 弃用：源项目的 `lobby-server.mjs`（App.tsx 实际用 peerjs relay 做房间发现，不需要 HTTP 服务）、`vite.config.ts`、`src/utils/cn.ts`、`src/main.tsx`、`index.html`（Next.js App Router 替代）。
- 关键决策：
  1. 游戏逻辑（类型/物理/战斗/网络/大厅）原样保留，只做框架适配。
  2. 用 `useSyncExternalStore` 门控避免 hydration mismatch，比 `dynamic(ssr:false)` 更轻量。
  3. 渲染期不读 ref，全部用 state；60fps 视觉平滑交给 rAF `renderFrame`。
  4. 保留 peerjs relay 大厅机制（无需自建信令/房间服务），符合"只用 3000 端口"的网关约束。
- 验证状态：lint 干净，dev server 正常，Agent Browser 确认菜单/host/物理/编辑器/响应式全部可用。
