# 侧边对话管理（agy-side-questions）

**Antigravity 官方规范 MCP App 插件**：在独立左侧边栏 / 辅栏工作区中集中查看、按项目分类、只读预览并安全清理被 Antigravity 隐藏的 `/btw` 侧边对话，按需查看列表外子代理与孤儿沉积目录占用。

---

## 背景与摘要

Antigravity 的 `/btw` 侧边对话在本地以独立 `<uuid>` 保存在 `~/.gemini/antigravity/conversations/<uuid>.db*` 与 `~/.gemini/antigravity/brain/<uuid>/` 中，关闭侧边栏后不会自动删除，且宿主 `ConversationService.ListConversations` 不会列出它们，长期使用会产生不可见的本地磁盘沉积。

本插件通过 Antigravity 官方 MCP App（`ui://` 单文件资源 + `global` / `aux_pane` 入口）提供接近原生风格的独立管理工作区，**不修改任何 Antigravity 宿主二进制、`app.asar` 或 `config.json`**。

---

## 核心特性

- **双入口独立工作区 & 原生主题跟随**
  - 同时注册 Antigravity 左侧边栏全页入口（`global`）与右侧辅栏入口（`aux_pane`，隐藏底部悬浮输入框）。
  - 通过 `@modelcontextprotocol/ext-apps` 接入宿主深 / 浅色主题与 `--color-*` / `--font-sans` CSS 变量，支持宽屏双栏与窄窗自适应堆叠。
- **对齐 Antigravity 左侧栏项目分类**
  - 读取 `~/.gemini/config/projects/*.json` 与工作区排序，按「主对话所属项目 → 本地 `.db` 项目 ID → 工作区 URI 匹配」自动将历史与新增 `/btw` 对话归入对应项目分组，支持分组折叠、项目筛选、关键词搜索与多维排序。
- **零干扰只读解析与问答预览**
  - 使用 Node.js 原生 `node:sqlite` 以 `file:...?mode=ro&immutable=1` 只读不可变模式解析本地 `.db`，零 C++ 编译依赖、绝不触发宿主 WAL/SHM 写入。
  - 通过比对 `steps.metadata` 的自有 `trajectory_id`，精准剥离 `/btw` 分叉前拷贝的父对话步骤，仅呈现 `/btw` 自身问答与可折叠思考摘要；遇到未 checkpoint 的活跃 WAL 自动由 `transcript_full.jsonl` 补齐预览。
- **三视图与防误删保护**
  - 默认聚焦 **`/btw 侧边对话`**；次级标签页可按需查看 **`列表外子代理`**（支持解析 `step_type=101` 任务指令，默认只读，需手动勾选「解锁子代理清理」才允许删除）与 **`孤儿沉积目录`**（硬编码排除系统目录 `tempmediaStorage`）。
- **安全清理与离线索引兜底**
  - **三道活锁防线**：删除前实时通过 Windows 独占句柄探针、WAL 非空与近期写入检查拦截活跃会话，禁止删除正在占用的对话。
  - **静默分批回收**：前端每批 5 条顺序提交并实时显示进度，后端通过 Win32 `SHFileOperationW`（静默无弹窗）将 `.db*`、`brain/<uuid>/` 与 `presence/<uuid>.lock` 同步移入 Windows 回收站（可选二次确认彻底删除）。
  - **离线索引清理脚本（`.ps1`）**：运行时绝不直写被宿主锁定的 `conversation_summaries.db`；自动检测已删会话在 `conversation_summaries`、`conversations_fts`、`conversation_parents` 三表中的残留幽灵行，可一键生成 `.ps1` 脚本在退出 Antigravity 后安全清理。

---

## 运行环境

- **操作系统**：Windows 10 / 11
- **Node.js**：`>= 22.5.0`（使用内置 `node:sqlite`，无需额外编译环境）
- **宿主**：Antigravity Desktop（支持 MCP App 规范）

---

## 构建与本地安装

```bash
# 1. 安装构建依赖
npm install

# 2. 构建单文件前端 HTML (dist/app.html) 与服务端产物 (dist/server.mjs)
npm run build

# 3. 运行隔离单元测试
npm test

# 4. 安装到 Antigravity 用户插件目录 (~/.gemini/config/plugins/agy-side-questions)
npm run install:plugin
```

安装完成后，Antigravity 会自动发现并启用插件；如左侧边栏界面缓存未立即刷出「侧边对话管理」入口，刷新界面或重启一次 Antigravity 桌面端即可显示。

---

## 目录结构

```text
agy-side-questions/
├── plugin.json                 # Antigravity 插件清单
├── mcp_config.json             # MCP Server 启动配置（使用 ${PLUGIN_ROOT} / ${PLUGIN_DATA}）
├── assets/logo.svg             # 插件图标
├── skills/side-questions/      # 插件内置技能说明
├── src/
│   ├── server.mjs              # MCP App 服务端与私有 app-only 工具注册
│   ├── scanner.mjs             # 只读 SQLite 扫描、项目归组与预览解析
│   ├── cleaner.mjs             # Windows 句柄锁探针、静默回收站清理与离线 .ps1 生成
│   ├── protobuf.mjs            # 零依赖 Protobuf Wire 解析器
│   └── i18n-zh.mjs             # 全量简体中文界面文案
├── ui/                         # 单页工作区界面（esbuild 内联打包满足默认严格 CSP）
├── scripts/
│   ├── build.mjs               # 打包 dist/app.html 与 dist/server.mjs
│   └── install.mjs             # 部署精简运行产物到用户插件目录
└── test/
    └── scanner-cleaner.test.mjs # 隔离临时目录自动化测试（12 项用例）
```

---

## 许可协议

[MIT](LICENSE)
