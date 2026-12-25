# AGENTS.md — `antigravity-hakimi` (`哈基米.app`)

面向在本仓库工作的 AI Agent 与开发者的约束与工程指南。

---

## 1. 项目概述

- **运行环境**：macOS Apple Silicon (`arm64`)，Node.js `>=22.4.0`（`agy` CLI 地区解锁同时支持 Linux `x86-64` / `arm64`）。
- **核心机制**：默认从官方更新源拉取/复用单槽位缓存最新 Antigravity（或通过 `--local` / `--from` 读取本地只读 `/Applications/Antigravity.app` / `.orig`），构建独立增强版桌面客户端 `/Applications/哈基米.app`。
- **身份复用**：保留内部 `CFBundleIdentifier` (`com.google.antigravity`) 与主可执行文件名 `Antigravity`，以与官方客户端共享 Google 登录态、历史会话及用户数据目录，同时严格隔离应用二进制本身。

---

## 2. 硬性安全与工程红线（不可违背）

1. **严禁修改官方原版应用**
   - 任何时候都**不得**写入、修补、替换、关闭或重签名 `/Applications/Antigravity.app`、`/Applications/Antigravity.app.orig` 或指向它们的符号链接。
   - 所有写入/删除/签名/冷重启目标路径必须通过 `payload/dist/asar-engine.js` 中的 `assertNotOfficialAntigravityApp()`（以及 `meter-account-cold-helper.js`、`hakimi-upgrade-helper.js` 中的 `isOfficialAntigravityBundle()`）守卫。
2. **禁止在 Agent 会话内自动杀掉或重启运行中的 `哈基米.app`**
   - 若 Agent 正运行在 `/Applications/哈基米.app` 内，**禁止**主动执行裸命令 `bash ./build-hakimi.sh`（默认会覆盖并自动重启运行中的 `哈基米.app`）、`set-hakimi-icon.sh --restart`，或手工 `kill`/`pkill` `哈基米.app` / `language_server`（会导致当前宿主进程与对话直接中断）；仅在用户明确要求立刻重启时例外。
   - 会话内验证优先使用 `npm test`、`npm run doctor`，或 `bash ./build-hakimi.sh --stage-only`（默认同正式版走官方最新且只读复用缓存；离线可加 `--local`，仅在 `/tmp` 构建并校验签名，不动 `/Applications` 与用户配置目录）。
3. **禁止直接手改渲染层编译产物**
   - `payload/dist/meter-renderer.js` 是由 `src/renderer/*` 编译生成的单文件产物。所有 UI / 前端逻辑修改必须改在 `src/renderer/` 下，并运行 `npm run build:renderer`（`npm test` 的 `pretest` 钩子也会自动执行）。
4. **禁止重新引入已裁剪功能符号（`EXCLUDED_SYMBOLS`）**
   - `test/asar-and-pruning.test.js` 会扫描 `payload/dist/*.js` 与 `src/renderer/*` 的全文（包括注释）。**绝对不要**重新引入任何已在 `EXCLUDED_SYMBOLS` 中列出的标识符（范围覆盖：免 TUN 代理、一键开 CLI 按钮、旧版上游 GitHub 更新器符号、提示词精简档位、自动中文会话/章节标题提示词补丁、API 参考计价/汇率/订阅费用统计，以及上下文窗口二进制补丁与外发请求拦截相关符号；哈基米双源自动升级器须统一使用独立的 `hakimi-upgrade` 命名空间）。
5. **严禁修改提示词或注入任何外发请求拦截钩子**
   - 任何与官方默认不一致的 Prompt（主 Agent System Prompt、子代理提示词、工具定义、标题生成提示词）以及对发往后端请求载荷的拦截改写均存在高账号风控风险。
   - **绝对禁止**在 `language_server`、`agy` CLI 二进制、`app.asar` 主进程/预加载脚本或渲染层中修改提示词字符串，或挂接 `fetch` / `WebSocket` / `XMLHttpRequest` / `__JETSKI_LS_CLIENT_DECORATOR__` 外发请求拦截器（`test/asar-and-pruning.test.js` 对此有强制单测校验）。
   - 桌面端官方语言包重定向（`payload/dist/meter-main.js` 中的 `configureOfficialLocaleSession`，仅限本机 `session.defaultSession` 回环 `/i18n/en.json`）与 Markdown `remark-gfm` 单波浪线修复预加载钩子（`buildMarkdownMainWorldPatchScript`）必须严格限定于本地 Electron 界面渲染，不得触碰提示词、Remote SSH 会话或外发网络请求。
6. **自定义网络代理**
   - `hakimi-network.js` 在官方主入口执行前加载已保存的代理配置，设置后台环境变量和本机 Electron session；配置页保存后由用户选择重启。关闭时恢复外部原始环境，Remote SSH 窗口不修改本机配置及独立 SSH session。旧免 TUN 模块及其裁剪符号继续保持移除。
7. **禁止多份复制地区解锁核心与无限堆叠老版本兼容**
   - **单源维护（Single Source of Truth）**：Python 地区解锁核心仅在 `payload/dist/region-unlock-core.py` 维护；`payload/dist/meter-ssh.js` 运行时直接加载该文件（已随 `PAYLOAD_FILES` 打包进 `app.asar`），`unlock/agy-cli/agy-patch.py` 与 `linux/hakimi-linux.py` 中的 `BEGIN/END REGION_UNLOCK_CORE` 区块为独立单文件分发的自动同步产物。**禁止手改同步区块或在 `meter-ssh.js` 重新内联副本**；修改核心后须运行 `npm run sync:py`（`npm test` 的 `pretest` 会自动执行，单测强制校验零漂移）。JS 端 ARM64 / x86-64 匹配器同理须保持单遍扫描与共享辅助函数，不重复复制解析逻辑。
   - **二进制形态滚动兼容窗口（最多保留 2 代）**：地区解锁按二进制控制流「代际形态」而非小版本号演进，仓库内**最多同时保留最近 2 代形态**（最新 1 代 + 上 1 代渠道过渡窗口）。当桌面端、`agy` CLI（含 Homebrew Cask）、Remote SSH 与 VSCode 插件全渠道切至新形态并稳定 2～4 周后，应删除更老代际的兼容分支、候选函数与对应遗留单测（例如全渠道切至 1.5.28+ `selected-tier` 门控并稳定后，淘汰更早的内联 `ValidateAndOnboardAccount` 与旧式后向 `break` 分支），防止历史兼容代码持续膨胀。

---

## 3. 常用开发、构建与诊断命令

```bash
# 编译渲染层 src/renderer/* -> payload/dist/meter-renderer.js
npm run build:renderer

# 同步 Python 地区解锁核心 payload/dist/region-unlock-core.py -> agy-patch.py / hakimi-linux.py
npm run sync:py

# 自动重新编译渲染层、同步 Python 补丁并运行全部单元测试
npm test

# 只读健康诊断（官方包隔离、版本同步、ASAR 摘要、codesign、补丁、进程与 agy CLI）
npm run doctor
# 支持参数：node scripts/doctor.js --json --allow-missing

# 安全沙盒构建验证（仅在 /tmp 目录构建并执行 codesign --verify --strict，不改 /Applications 与用户目录）
bash ./build-hakimi.sh --stage-only
bash ./build-hakimi.sh --stage-only --local

# 构建并安装到 /Applications/哈基米.app（由用户在独立终端按需执行）
# 默认一步到位：拉取/复用官方最新 + 覆盖安装 + 解锁本机 agy CLI + 自动打开/重启
bash ./build-hakimi.sh
bash ./build-hakimi.sh --local --no-restart

# 仅对已构建的 哈基米.app 秒级更换图标或还原默认图标
bash ./set-hakimi-icon.sh <img_path|--restore> [--raw-icon] [--restart]

# 单独对本机 agy CLI 执行地区解锁
npm run unlock:cli
```

---

## 4. 仓库结构与核心模块

- `build-hakimi.sh`：主构建脚本（默认拉取/复用官方最新签名版并共享单槽位 `clean-base` 缓存、断网回退本机源、可选图标处理、`language_server` 地区解锁、ASAR 重打包、`Contents/Resources/hakimi-build-meta.json` 写入、`ElectronAsarIntegrity` 同步、inode 刷新、持久化 `codesign` 签名、默认覆盖与自动重启/打开及 best-effort CLI 解锁；支持 `--stage-only` / `--local` / `--no-restart` / `--no-cli` / `--no-overwrite` / `--sign-identity` / `--adhoc` 并兼容旧参数）。
- `set-hakimi-icon.sh`：针对已存在 `/Applications/哈基米.app` 原位替换 `Contents/Resources/icon.icns` 与 `app.asar/icon.png` 并刷新完整性与签名的轻量脚本。
- `scripts/`：
  - `build-renderer.js`：将 `src/renderer/` 各源文件拼装编译为 `payload/dist/meter-renderer.js`。
  - `sync-python-patchers.js`：将单一来源的 `payload/dist/region-unlock-core.py` 同步到独立单文件脚本 `unlock/agy-cli/agy-patch.py` 与 `linux/hakimi-linux.py`（支持 `--check` 漂移检查）。
  - `pack-hakimi-asar.js` / `replace-asar-icon.js`：委托 `payload/dist/hakimi-asar-packer.js` 解包官方 `app.asar`、清理遗留注入、写入 `dist/main.js`（网络代理、深链捕获与本地标签页恢复）、`dist/utils.js`（Context Meter、防休眠与窗口标签页）、`dist/preload.js`（含 Context Meter 与 Markdown `remark-gfm` `singleTilde: false` 修复）、`dist/menu.js`（Edit 角色快捷键保留）、Remote SSH 钩子（`dist/remote/bootstrapScript.js`、`dist/remote/remoteManager.js`）及 `dist/updater.js` 模块边界接管包装，支持替换内置 `icon.png`，并输出 Header SHA-256。
  - `build-macos-icon.js`：本地图片转换为 macOS `.icns` 与 `512x512` Dock PNG（默认按透明边缘自适应裁剪 + 圆角遮罩）。
  - `region-unlock.js` / `cli-unlock.js` / `doctor.js`：账号地区解锁 CLI、`agy` CLI 地区解锁 CLI、只读健康诊断工具（含 `hakimi_updater` 与语义化 `hakimiAhead` 版本同步核查）。
  - `lib/target-app-lifecycle.sh`：`build-hakimi.sh` 与 `set-hakimi-icon.sh` 共用的目标 `.app` 进程探测与零存活退出屏障。
- `payload/dist/`：
  - `asar-engine.js`：纯 Node ASAR 读写引擎、`computeAsarHeaderSha256()`、`getHakimiAppPath()`、`assertNotOfficialAntigravityApp()`。
  - `hakimi-asar-packer.js`：自包含 ASAR 打包器（以 Buffer 读写内置载荷以兼容 Electron 虚拟 `app.asar` 自举、注入 Markdown `singleTilde` 修复并校验 `markdownFixReady`、包装接管 `dist/updater.js` 并保留 `dist/updater.orig.js`）。
  - `hakimi-builder.js`：官方 `app-update.yml`/`latest-arm64-mac.yml` 解析与白名单 HTTPS 拉取（兼容仅含 `version` 的极简清单及去 `x-app-version` 重拉）、`SHA-512` 与 Google Developer ID 代码签名校验、基于公开 `github.com` Web 端点（`commits/main.atom` + Git Smart HTTP `info/refs` 兜底、Atom 快路径与 `maxBytes` 受限 `compare/*.patch` 双向祖先探测，零 `api.github.com` 调用）的 `main` 提交对比与 tarball 拉取、`hakimi-build-meta.json` 读写、APFS 沙盒试构建（`ELECTRON_RUN_AS_NODE=1`）及启动 Orphan GC。
  - `hakimi-codesign.js`：共享 macOS 持久化代码签名身份管理器，负责签名元数据解析、按优先级解析签名身份（`--adhoc` / 显式身份 / 继承现有非 Google 持久证书 / 本机默认证书 `Hakimi Local Codesign` / 首次交互式自动建证与优雅回退）、防静默降级保护以及统一签名校验（打包进 `app.asar` 供 CLI 与应用内自更新/换图标共用）。
  - `hakimi-deep-link.js`：会话与 Side Question 深链主进程捕获与调度器（早于官方入口监听 `open-url`、`second-instance` 与冷启动 `process.argv`，支持 `antigravity://c/<uuid>`、`conversation(s)/<uuid>` 及显式 `?sideQuestion=<sqUuid>` / `?tab=side_question__<sqUuid>`，维护带序号与 60s TTL 的非破坏性 `pending` 队列，多窗口优先聚焦已打开目标 Side Question/会话的本地窗口，严格隔离 Remote SSH 窗口）。
  - `hakimi-icon-manager.js`：自包含 macOS 图标转换、实时预览渲染（支持圆角遮罩切换）、ASAR `icon.png` 替换、默认图标自动快照与多源还原（只读官方包 → 单槽 `clean-base` 缓存 → 本地快照）、APFS CoW 沙盒校验及复用的脱离式冷替换编排（`scripts/build-macos-icon.js` 与 `scripts/replace-asar-icon.js` 均委托于本模块）。
  - `hakimi-local-window-restore.js`：macOS `windowTabs.mode === 'all'` 本地标签页重启/热升级恢复器，原子写入 `userData/hakimi_local_windows.json`（`0600`），仅白名单持久化 `/`、`/c/<uuid>` 及安全参数（`tab=side_question__<uuid>` / `project` / `workspaceUri`，绝不落盘端口与 `#t=` token），通过 `tracked + pending` 双列表、确认退出 `freeze()` 与热升级 `freezeForUpdate()` / `unfreeze()` 在启动时受控串行还原各本地标签与激活焦点（兼容同会话多标签与 `pendingDeepLink`）。
  - `hakimi-native-edit.js`：macOS Remote SSH 窗口输入框原生右键编辑菜单桥接（搭配 `hakimi-asar-packer.js` 对 `dist/menu.js` Edit 角色快捷键保留补丁），仅在用户主动触发右键时通过 `webContents` 执行剪切/复制/粘贴/全选，Remote SSH 页面仍不获得 `clipboard-read` 权限。
  - `hakimi-window-tabs.js`：macOS 原生窗口标签页管理器（支持 `off` / `ssh-only` / `all`、`alwaysShowTabBar` 与 `restoreLocalTabs`），包含桌面与全屏延迟合并竞态保护、`preferredAnchor` 固定锚点、多标签原生标题 KVO 刷新以及关闭标签后的单窗标签栏与标题校准。
  - `hakimi-updater.js`：双源静默检测与沙盒试构建状态机、不兼容版本跳过与仅哈基米升级回退（缺少官方底包 URL 时去 `x-app-version` 重拉完整清单）、`dist/updater.js` 接管桥接及 macOS 菜单栏更新项同步。
  - `hakimi-upgrade-helper.js`：零外部依赖的脱离式冷替换工作进程（仅用 Node 内置模块），负责官方包守卫、零存活退出屏障、`SingletonLock` 清理、同盘 APFS 原子替换（`.prev` 失败自动回滚）、单槽位 `clean-base` 缓存晋升与干净环境 `open -n` 拉起（同时服务于双源自更新与应用内换图标，通过 `job.resultPath` 隔离结果回执）。
  - `binary-utils.js`：公共 Go `.gopclntab` 符号定位与单遍自适应 ARM64 地区解锁分析工具（兼容旧式后向循环与 1.5.28+ `checkFreeTierEligibility` `selected-tier` 门控）。
  - `region-unlock-core.py`：Python 版地区解锁单一源码核心（ELF64 / `.gopclntab` PIE 解析 + 单遍自适应 x86-64 / ARM64 分析），随 `app.asar` 打包供 `meter-ssh.js` 直接加载，并由 `scripts/sync-python-patchers.js` 同步到 `agy-patch.py` 与 `hakimi-linux.py`。
  - `modular-installer.js` / `modules-config.js`：`app.asar` 注入代码生成（含 Markdown `remark-gfm` `singleTilde: false` 预加载钩子 `generateMarkdownPreloadCode`）与状态目录持久化工具（含 `cleanupStaleSingletonLock()`、`inspectDiskModules().markdownFixReady` 与语义化 `checkAppVersionSync()`）。
  - `meter-region-unlock.js`：自适应 Mach-O `__TEXT` + Go `.gopclntab`（`0xFFFFFFF1` / `0xFFFFFFF0`）符号解析器，定位 `authclient.ValidateAndOnboardAccount` 并修补 `"free-tier"` 分支。
  - `meter-cli-unlock.js`（与 `unlock/agy-cli/agy-patch.py`）：macOS ARM64 Mach-O 与 Linux ELF64（`x86-64` PIE & `arm64`）`agy` CLI 自适应地区解锁。
  - `meter-enhance.js`：仅限 `哈基米.app` 副本的后台 `language_server` 进程检测与重启辅助模块。
  - `meter-ssh.js`：Remote SSH 远端 Linux ELF64（`x86-64` & `arm64`，含 PIE `.rela.dyn` `firstmoduledata` 解析）自适应地区解锁、macOS (`Darwin arm64 / x86-64`) 目标主机支持（优先无损附着远端运行中的桌面 `哈基米.app` `hub_*.json`、防误替换/防强切号保护及无桌面时的 Mach-O 兜底拉起）、`bootstrapScript.js` POSIX `sh` 装饰器、远端会话内存注册表、Electron `session.fetch` 代理通道，以及基于非交互 `ssh -o BatchMode=yes` 的只读远端 `transcript.jsonl` 按天 Token 聚合同步（`syncRemoteHostTokenUsage` / `markRemoteHostTokenDirty`，客户端时区分桶、15 秒完成防抖、180 秒空闲节流与失败退避）。
  - `meter-account-cold-helper.js`：零外部依赖的脱离式冷切账号工作进程与公共钥匙串原语（仅用 Node 内置模块），负责零存活退出屏障、`SingletonLock` 清理、钥匙串原子换盘、账号局部残留清理、已保存账号引导状态还原、钥匙串身份/档位解析（区分 `Google AI Ultra 5x` / `20x`，以凭据内嵌身份为准防跨号覆盖）与干净环境 `open -n` 拉起。
  - `meter-account-switcher.js`：macOS 钥匙串多账号冷切换编排器（仅元数据探测 Vault 存在性、`keychainLiveMismatch` 错配检测与活动账号档位同步、`agy` CLI 并发拦截、释放并拉起独立 helper、账号快照保存/改名/删除）。
  - `meter-main.js` / `meter-shell-runner.js` / `meter-file-actions.js` / `local-api.js` / `meter-collector.js` / `meter-core.js` / `meter-storage.js`：主进程 IPC（严格区分本机与 SSH 窗口，含 `context-meter:session-metadata` 本机/SSH 统一会话元数据轮询路由、`context-meter:deep-link-pending` / `deep-link-ack` 本地深链握手路由、本机 Shell 代码块流式执行/会话工作区 `cwd` 解析与独立终端脱离启动、本地文件路径解析/Finder 定位/macOS 应用探测与行号跳转打开/文件剪贴板复制，以及 `context-meter:quota-cycle-*` 按本机/已识别远端账号作用域隔离的周期配置/重置/校准路由）、本地 API、Token 历史（`TOKEN_HISTORY_CACHE_TTL_MS = 60000`、归档 `size+mtime` 缓存、自动纳入本机 `agy` CLI / T3 Code `antigravity-acp` / Orca `agy-sessions` 会话、远端实时调用补位合并与 `quotaCycleSummary` 聚合）与模型额度采集、套餐解析（按 `userTier.id` 区分 `Google AI Ultra 5x` / `20x`）、纯 Token 统计分析与历史存储。
  - `meter-quota-cycle.js`：拼车本机主周期重置追踪与占比归因引擎，筛选 `weekly` 等非 `5h` 主配额窗口，识别自然到期、`resetTime` 跳变（`> 10 min`）与官方突发回满（`remainingFraction` 上升 `>= 0.10` 或自 `<= 0.95` 回升至 `>= 0.995`）重置，按本机待结算加权 Token 归因官方降幅，持久化 `~/.gemini/antigravity/quota_cycles_v1.json`（保留近 5 轮归档），并提供百分比校准、预警评估与极简复制格式化。
- `src/renderer/`：Context Meter 悬浮胶囊、顶栏布局与 `/compact` / `#btn-topbar-upgrade` 按钮、会话与 Side Question 无刷新深链导航（`deep-link.js`）、macOS Remote SSH 输入框原生右键编辑桥接（`native-edit.js`）、Side Question 完成未读提示与只读 Redux 映射（`side-question-unread.js`）、Shell 代码块一键 `▶ 运行` 按钮与内嵌输出抽屉（`code-block-runner.js`）、本地文件路径右键定位与「打开方式 ▸」菜单（`file-context-menu.js`）、原生模型下拉显示/隐藏管理（`model-visibility.js`）、侧边栏会话快捷按钮（归档 / 置顶）纯 CSS 显示控制（`conversation-actions.js`）、拼车本机周期占比卡片与默认关闭开关（`quota-cycle.js`）、左下角模型额度/Effort/快捷键卡片、多账号冷切换浮层与未登录兜底胶囊、速率对比、纯 Token 热力图与设置面板源码（`template.html`、`styles.css`、`i18n.js`、`colors.js`、`topbar-layout.js`、`dropdown.js`、`model-switcher.js`、`model-quota.js`、`quota-cycle.js`、`account-switcher.js`、`code-block-runner.js`、`file-context-menu.js`、`native-edit.js`、`model-visibility.js`、`conversation-actions.js`、`side-question-unread.js`、`deep-link.js`、`speed-panel.js`、`settings-panel.js`、`heatmap.js`、`main.js`）。
- `test/`：
  - `code-block-runner.test.js`：会话工作区 `cwd` 解析、重启宿主命令独立终端分流、相对路径脚本流式执行与进程组终止、`meter-main` 本地/SSH 窗口守卫，以及宿主 `div.code-block` 与 `<pre>` 渲染层挂载、幂等无 DOM 抖动和 `dispose` 清理测试。
  - `file-context-menu.test.js`：`file://`/相对路径/`#L:C` 解析与协议白名单、Finder 定位与删除回退父目录、macOS 编辑器/终端探测与行号跳转参数、默认打开可执行文件拦截、`osascript` 环境变量安全复制、`meter-main` 本地/SSH IPC 守卫及渲染层右键菜单与 `dispose` 清理测试。
  - `codesign.test.js`：持久化代码签名身份解析优先级、自动建证与取消清理、`--timestamp=none` 与外层无 `--options runtime`/`--deep` 红线、防静默降级保护、官方路径守卫与脚本参数校验测试。
  - `hakimi-updater.test.js`：脱离式冷替换 helper 零依赖与 `.prev` 自动回滚、单槽位缓存/Orphan GC、官方极简/完整 YAML 清单与去头重拉、`SHA-512`/Google 验签、零 `api.github.com` 的 GitHub Web 端点祖先判定（Atom / `info/refs` / `compare/*.patch`）、双源状态机与回退、`dist/updater.js` 接管、`checkAppVersionSync()` 三态语义化比较与渲染层 VM DOM 测试。
  - `icon-manager.test.js`：应用内换图标预览（圆角遮罩/原图直出/透明轮廓/`.icns`）、官方路径守卫、APFS 沙盒 `codesign --verify --strict`、多源恢复默认图标（官方包/自动快照/单槽 zip）、冷替换结果隔离与渲染层配置卡片/SSH 隐藏测试。
  - `account-switcher.test.js`：macOS 钥匙串冷切引擎、零 `-w` 元数据探测、`Google AI Ultra 5x`/`20x` 档位识别、跨账号身份错配防护（`keychainLiveMismatch` / Vault 防覆盖）、`agy` CLI 拦截、账号局部残留清理与引导状态还原、退出屏障、独立 helper 零依赖运行与官方包守卫测试。
  - `arm64-patches.test.js`：Mach-O / `.gopclntab` / ARM64 地区解锁与官方路径守卫测试。
  - `asar-and-pruning.test.js`：语法校验、裁剪符号与零外发请求拦截扫描、DOM 结构与顶栏不变量、Markdown `remark-gfm` 单波浪线修复、热力图惰性渲染与隐藏标签页暂停轮询校验、ASAR 打包/图标替换、官方路径守卫、`doctor` 与重启退出屏障测试。
  - `native-edit.test.js`：macOS Remote SSH 输入框原生右键编辑菜单、焦点/主框架/平台约束与 `clipboard-read` 权限边界测试（零全局按键拦截）。
  - `deep-link.test.js`：`antigravity://c/<uuid>` / `conversation(s)/<uuid>` 与显式/自动 Side Question 深链解析、冷热启动 `peek+ack` 与 `#t=` 等待、TanStack Router `__TSR_index` 无刷新跳转、多窗口匹配、SSH 隔离与 `dist/main.js` 幂等注入测试。
  - `local-window-restore.test.js`：macOS `mode: all` 本地标签页白名单路由过滤（剥离端口与 `#t=`）、`tracked + pending` 双列表、同会话多标签、确认退出冻结、热升级冻结/解冻、受控串行恢复及 `dist/main.js` 往返注入测试。
  - `window-tabs.test.js`：macOS 原生窗口标签页模式持久化（含 `alwaysShowTabBar` 与 `restoreLocalTabs`）、桌面/全屏延迟合并与 `preferredAnchor`、多标签原生标题 KVO 刷新、单窗跳过刷新与关闭去重测试。
  - `t3-usage.test.js` / `orca-usage.test.js`：T3 Code（`antigravity-acp`）与 Orca（`agy-sessions`）跨平台目录发现与本地 CLI 用量统计/额度归因测试。
  - `side-question-unread.test.js`：Side Question 运行/完成未读追踪、归档/子代理归属解析、AuxPane Tab 同步与已读清除测试。
  - `cli-linux-elf.test.js` / `cli-region-unlock.test.js`：Linux ELF64（`x86-64` PIE & `arm64`）与 Python3 `agy-patch.py` 一致性及 CLI 地区解锁契约测试。
  - `model-quota.test.js`：模型额度分桶解析、左下角侧栏停靠/折叠记忆、Effort 速切、快捷键持久化与轮次后 10 分钟冷却刷新测试。
  - `model-visibility.test.js`：原生模型下拉框 Show/Hide 编辑态、当前模型锁定、悬停/点击捕获拦截、空分组与重复分隔线折叠、自定义模型与 Best-of-N 边界、`modelNext`/`modelPrev` 过滤、隐藏模型直达预设保留及 `uiPreferences.hiddenModels` 全局跨重启持久化测试。
  - `conversation-actions.test.js`：侧边栏会话快捷按钮（归档 / 置顶）纯 CSS 显示控制（`<html>` 属性 + 精确 `data-testid` 规则、零全局 `MutationObserver`/Fiber）、配置页独立开关与三语徽章联动、`uiPreferences` 持久化恢复及 `dispose` 清理测试。
  - `quota-cycle.test.js`：主配额窗口筛选（`weekly`/非 `5h`）、自然到期/`resetTime` 跳变/突发回满重置与时钟抖动抑制、本机活跃降幅自动归因并排除其他设备消耗、从本机发起的同账号 SSH 调用计入 `bySource.ssh` 与 `ssh localhost` 共享 `$HOME` 去重、未识别/跨账号 SSH 严格隔离、百分比校准与预警阈值、`meter-main` 本地/SSH 作用域 IPC 守卫，以及渲染层默认关闭开关、左下角原生扁平占比行与极简复制测试。
  - `ssh-remote.test.js`：Linux ELF64 Node + Python3 自适应地区解锁一致性、macOS (`Darwin`) 优先附着桌面 hub / `lspPort` 规范化 / 防替换与防切号 / Mach-O 兜底实跑、POSIX `sh -n` 校验、ASAR 往返注入、`handleSessionMetadata` 无 `localStorage` CSRF 轮询、`markRemoteHostTokenDirty` 15 秒防抖与未同步/新回复实时调用零双算补位测试。

---

## 5. 关键不变量与常见踩坑

1. **macOS 多账号冷切换安全与防串号约束**
   - `payload/dist/meter-account-cold-helper.js` 必须保持**零外部相对依赖**（仅 `require` Node 内置模块），确保从 `app.asar` 释放到 `runtime/cold-switch-helper.js` 后，无论由本机 `node` 还是 `ELECTRON_RUN_AS_NODE=1` 拉起均可独立执行。
   - **零明文落盘与防跨号覆盖**：钥匙串写入必须走 `/usr/bin/security -i` stdin 管道并经 `shellEscapeForSecurity()` 拦截控制字符；传给 helper 的任务 JSON、日志与 `account-profiles-v1.json` 严禁写入任何 OAuth Token；状态刷新（`getAccountsStatus`）使用不带 `-w` 的 `find-generic-password` 探测 Vault 存在性。身份归属与 Vault 写入以钥匙串凭据内嵌邮箱为准，检测到 `keychainLiveMismatch` 时不得将陈旧 UI/归档元数据写入他人档位或覆盖 Vault。
   - **严格冷切与局部清理边界**：切号前拦截运行中的 `agy` CLI（含 `--app_data_dir antigravity-cli` 的 `language_server`）；必须在 `哈基米.app` 与子进程全部零存活后再换盘，清理 `~/.gemini/jetski-standalone-oauth-token`、`~/.gemini/cache/antigravity-keyring-unavailable`、`credential-user-scope` 与 3 个缓存 Mendel 开关，并在切向已保存账号时同步写回目标账号的 `agy.onboarding.lastLoginUsername` / `lastLoginIsGcpTos`（避免重复弹出「开始前的最后一步...」引导窗）；**严禁**改动 `installation_id`、`antigravity_state.pbtxt`、共享对话库或 `Antigravity Safe Storage`。
   - **Remote SSH 远端只读 Vault 切号约束**：macOS 上 Remote SSH 窗口仅允许选择本机钥匙串 Vault 中已保存的账号（隐藏且 IPC 拒绝保存/新增/改名/删除等 Vault 变更操作），通过一次性内存凭据经 SSH stdin 在 `agy_stop` 后原子（`0600`）写入远端 `~/.gemini/jetski-standalone-oauth-token`、清理远端 `credential-user-scope` / `antigravity-keyring-unavailable`、注入 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`、同步本机 `app_storage.ssh-<hostId>.json` 引导键并自动重启远端服务原地重连；严禁触碰本机活动凭据槽、严禁在远端 `agy` CLI 运行时停服，且绝不把本机账号回退泄露给 SSH 窗口。
2. **双源静默升级、原生更新器接管与磁盘防囤积约束**
   - `payload/dist/hakimi-upgrade-helper.js` 必须保持**零外部相对依赖**（仅 `require` Node 内置模块），释放到运行时目录后可脱离即将被替换的 `app.asar` 独立完成零存活退出屏障、`SingletonLock` 清理、同盘 APFS 原子替换（`.prev` 自动回滚）与干净环境 `open -n` 拉起；全程经 `isOfficialAntigravityBundle()` 守卫。
   - **仅成功才提示、零 `api.github.com` 限流与不降级开发版**：后台沙盒构建全套校验通过后才进入 `ready` 并点亮顶栏 `#btn-topbar-upgrade`；失败时顶栏保持安静，仅在设置面板写入失败诊断并记住不兼容版本直到 `main` 有新提交。判断哈基米更新须基于 `hakimi-build-meta.json` 与公开 `github.com` Web 端点（`commits/main.atom` + Git Smart HTTP `info/refs` 兜底、Atom 快路径及 `maxBytes` 受限 `compare/*.patch` 双向祖先探测，**严禁调用 `api.github.com`**），仅在 `ahead` 时触发；同时兼容官方仅含 `version` 的极简清单，在仅哈基米升级需要底包时自动去 `x-app-version` 重拉完整清单。
   - **磁盘防囤积与 Orphan GC**：官方干净 `Antigravity.zip` 严格保持单槽位缓存（仅保留与当前已安装版本匹配的一份，并避免与 `~/Library/Caches/com.google.antigravity/` 重复留存）；哈基米源码 tarball 与失败 staging 立即 `rm -rf`，原子替换成功后立刻删除 `.prev`；每次启动执行 Orphan GC 清扫残留。
   - **原生更新器接管与版本同步**：`dist/updater.js` 模块边界包装接管后保持原生 `updater:state-changed` 为 `idle`（彻底禁用 Squirrel.Mac 验签冲突）；Remote SSH 窗口必须隐藏入口并拒绝所有升级与换图标 IPC；`checkAppVersionSync()` 采用语义化版本比较，当 `hakimiVersion > officialVersion` 时返回 `outdated: false, hakimiAhead: true`。
3. **渲染层模板、性能与交互约束（均受自动化单测强制校验）**
   - `src/renderer/template.html` 中 `<div` 与 `</div>` 数量必须**严格相等**。
   - 一级顶栏快捷按钮（`#btn-topbar-compact`）必须保持**纯图标（仅含 `<svg>`），可见文本必须为空**，说明文案仅通过 `aria-label` / `data-tip` 悬停展示；`src/renderer/topbar-layout.js` 的 `ResizeObserver` / `MutationObserver` 须持续观测 `rightGroup`（`pane-titlebar-toolbar`）并计入 `#btn-topbar-upgrade` 宽度。
   - `#ag-model-quota-host` 与 `#ag-accounts-host` 均为独立 Shadow DOM 宿主，不得嵌套在顶栏 `#ag-context-meter` 内部；左下角额度卡片停靠在左侧栏导航内「设置」页脚正上方。
   - **轻量采集与纯 Token 统计**：本项目只统计**纯 Token 用量**，不新增任何金额/计价估算逻辑；历史看板 52 周热力图保持惰性渲染（`#panel-tokens` 隐藏时仅置脏标记不构建 DOM），`restoreSettingsFromHost()` 仅在启动时调用一次，空闲同步保持 120s 节流且在 `document.hidden === true` 时暂停，采集端保持 `TOKEN_HISTORY_CACHE_TTL_MS = 60000` 与归档 `size+mtime` 缓存。
   - **Shell 代码块一键运行与 Markdown 修复边界**：`src/renderer/code-block-runner.js` 仅在聊天区 Shell 代码块（宿主 `div.code-block` 卡片或 `<pre>`，标记 `translate="no"` 且严格跳过终端卡片、编辑器与非 Shell 块）挂载 `▶ 运行` 按钮，通过 `updateCodeRunButtonVisual` 脏检查与自变更过滤防止 `MutationObserver` 自激吞点击，单击直接经 `payload/dist/meter-shell-runner.js` 在解析出的会话工作区 `cwd` 下流式执行（重启宿主类命令或 `Shift+点击`/右键自动转独立 `.command` 终端启动），Remote SSH 窗口自动隐藏并在主进程 IPC 拒绝；Markdown `remark-gfm` `singleTilde: false` 预加载钩子仅作用于本地回环主框架（`top === self`），打包后由 `inspectDiskModules().markdownFixReady` 校验。
   - **原生模型显示/隐藏与快捷键联动边界**：`src/renderer/model-visibility.js` 仅在非 Best-of-N 的 `[data-testid="model-selector-panel"]` 注入控件且全部标记 `translate="no"`（保留原生标题文本节点，不触碰 `View Usage`、套餐锁定区与底部栏）；编辑态在捕获阶段拦截行点击与悬停事件以防误选或弹出 Thinking Effort 子菜单，当前激活模型始终展示且不可隐藏；`uiPreferences.hiddenModels` 全局共享，仅过滤下拉列表与 `switchHostModelStep`（`modelNext`/`modelPrev`）循环，`switchHostModelPreset` 直达预设保持可用。
   - **侧边栏会话快捷按钮显隐边界**：`src/renderer/conversation-actions.js` 仅采用纯 CSS 方案（在 `<html>` 切换 `data-hakimi-hide-archive-btn` / `data-hakimi-hide-pin-btn` 属性并精确匹配 `[data-testid="conversation-archive-button"]` / `[data-testid="conversation-pin-button"]`，排除 `[role="menuitem"]`），不挂接全局 `MutationObserver`、不调用 `getComputedStyle`、不遍历 React Fiber；配置状态通过 `uiPreferences.showArchiveButton` / `uiPreferences.showPinButton` 与 `localStorage` 持久化，卸载时由 `disposeConversationActions()` 清理样式表与根属性。
   - **拼车本机周期占比边界**：`src/renderer/quota-cycle.js` 与左下角 `#model-quota-local-share` 默认关闭，由配置页 `#quota-share-settings-card` 通过 `uiPreferences.quotaLocalShareEnabled`（默认 `false`）与 `localStorage`（`ag_quota_local_share_enabled_v1`）持久化并实时生效；`payload/dist/meter-quota-cycle.js` 仅追踪 `weekly` 等非 `5h` 主窗口并按 `(accountEmail, groupKey)` 隔离持久化于 `quota_cycles_v1.json`，`recordModelCalls` 为本机调用写入本机 `accountEmail`、为 SSH 调用标记 `remoteHostId`/`source: 'ssh'` 并严格绑定远端已识别邮箱（绝不回退本机邮箱）；同账号 SSH 调用计入 `bySource.ssh` 并参与本机活跃降幅归因（且经 `deduplicateCycleCalls` 对 `ssh localhost`/共享 `$HOME` 与本机 transcript 1 对 1 去重），未绑定邮箱或跨账号的 SSH 调用严格排除；`context-meter:quota-cycle-save-config` / `reset` / `calibrate` 在 SSH 窗口仅允许基于已识别远端账号执行（强制 `isRemoteScope: true` 并钉死远端 `accountEmail`、未识别时拒绝）；仅做纯百分比与加权 Token 计算，不引入金额计价或外发拦截。
4. **macOS Apple Silicon 签名、Inode 缓存与重启黑屏陷阱**
   - 替换/重打包 `app.asar` 后必须同步更新 `Info.plist` 中 `ElectronAsarIntegrity['Resources/app.asar'].hash`（由 `computeAsarHeaderSha256()` 计算），否则 Electron 启动会校验崩溃。
   - 签名参数不可混用：`Contents/Resources/bin/language_server` 需加 `--options runtime --entitlements`；外层 `/Applications/哈基米.app` **绝对不能**加 `--options runtime` 或 `--deep`（否则 Library Validation 会拒绝加载 Google 签名的 `Electron Framework`）；使用非 ad-hoc 固定证书签名时必须加 `--timestamp=none` 避免 Apple TSA 拒绝或离线失败。
   - **持久化代码签名一致性与防静默降级**：所有 4 处签名入口（`build-hakimi.sh`、`hakimi-builder.js`、`set-hakimi-icon.sh`、`hakimi-icon-manager.js`）均须通过 `payload/dist/hakimi-codesign.js` 解析身份；仅 `build-hakimi.sh` 正式交互构建允许自动创建 `Hakimi Local Codesign`（`--stage-only`、应用内自更新与换图标只读探测），且当现有 `哈基米.app` 已使用固定证书但本机缺失该有效身份时，应用内自更新与换图标必须中止操作，禁止静默降级为 ad-hoc 导致 TCC 权限失效。
   - 修改 `Contents/MacOS/Antigravity` 或重签名前需先 `cp -p` + `mv -f` 刷新主可执行文件 inode，避免 Apple Silicon 内核 `cs_blob` 缓存旧签名引发 `SIGKILL`。
   - 自动重启已运行 `.app` 时必须经过零存活退出屏障（主进程先行优雅 `SIGTERM` -> 全进程 `SIGTERM` -> 强制 `SIGKILL` + `cleanupStaleSingletonLock()`）后再用清理过环境变量的 `open -n "$APP"` 拉起，否则 `open` 会向濒死的旧 Electron 主进程发送 `activate` 导致空白黑屏窗口。
5. **Remote SSH 远端引导与窗口隔离约束**
   - `meter-ssh.js` 注入 `dist/remote/bootstrapScript.js` 的 POSIX `sh` 代码必须在 `set -u` 下安全运行，且**严禁向 stdout 打印任何内容**（否则会破坏 Antigravity 的 `parseBootstrapLine` 通信协议）；远端补丁日志统一写入 `$agy_datadir/hakimi-patch.log`，失败必须 fail-open 并写 `.hakimi_skip` 防止无限重启循环。
   - `meter-main.js` 与 `local-api.js` 必须通过 `windowBackends.remoteBackendOf` 严格区分本机窗口与 SSH 窗口：**禁止**让 SSH 窗口的 `127.0.0.1:<remotePort>` 写入 `local-api.setLastKnownOrigin()` 或被 `findOriginFromElectronWebContents()` 误选；`shouldInterceptWindowClose()` 必须对 SSH 窗口直接返回 `false`，避免关闭 SSH 窗口时被隐藏而无法触发 `disposeHost`；`hakimi-network.configureProxySession()` 与 `meter-main.js` 绑定阶段必须额外以 `isRemoteSession(ses)` / `isLocalAppWindow(win)` / `ses !== defaultSession` 守卫（因为 `installContextMeter` 在 `remoteManager` 调用 `registerRemoteWindow` 之前执行），严禁自定义代理覆盖 SSH 分区会话的 SOCKS5 通道。
6. **会话深链、本地标签页恢复与 macOS Remote SSH 编辑菜单边界**
   - **深链冷热启动与 Side Question 路由**：`hakimi-deep-link.js` 通过 `dist/main.js` 顶部独立钩子捕获 `open-url`/`second-instance`/`argv` 并采用非破坏性 `peek + ack(seq)` 握手（防止官方前端抢先清空 `deep-link:get-stored` 以及 `dom-ready`→`did-finish-load` 重注入丢单）；渲染层 `src/renderer/deep-link.js` 必须等待 `#t=` 认证片断清除且不在 `/onboarding` 后再写入含 `__TSR_index`/`key`/`__TSR_key` 的 `history.pushState`；裸 Side Question UUID 复用 `side-question-unread.js` 的只读 Redux 映射（含归档父会话与冷启动 `hasLoadedInitialSummaries` 等待）展开右侧 AuxPane Tab，严禁触碰 Remote SSH 窗口。
   - **本地标签页重启恢复边界**：`hakimi-local-window-restore.js` 仅在 macOS `windowTabs.mode === 'all'` 且 `restoreLocalTabs !== false` 时生效，持久化路径严格白名单限制为 `/`、`/c/<uuid>` 及安全参数，**严禁**写入旧端口、来源或 `#t=<bootstrapToken>`；恢复期通过 `tracked + pending` 双列表保护未恢复标签，仅在确认退出（`sshWindows?.freeze()` 处）与热升级前冻结快照。
   - **原生编辑右键菜单隔离**：`hakimi-native-edit.js` 与 `src/renderer/native-edit.js` 仅对 macOS Remote SSH 窗口的 Lexical 输入框接管原生右键菜单（通过 `webContents` 执行剪切/复制/粘贴/全选，保持 `clipboard-read` 拒绝），不挂接全局 `before-input-event` 按键拦截，不影响本机 macOS 窗口与 Windows/Linux；`dist/menu.js` 的 Edit 角色快捷键由 `hakimi-asar-packer.js` 的 `patchEditMenuShortcuts` 静态保留。

---

## 6. 临时上游补丁：官方 SSD 写入放大缓解（上游修复后整体删除）

本节记录一项**临时性、best-effort、可整体移除**的二进制缓解模块，用于缓解 Google 官方 Antigravity Go 二进制（`language_server` 与 `agy` CLI，macOS ARM64 Mach-O）中的 3 处高频写盘放大问题：

- `dbtrajectory.setPageSizeAndWAL`：`"PRAGMA page_size = 32768"` → `"PRAGMA page_size =  4096"`（等长 24 字节，新建对话库 WAL 写放大降 8×）。
- `tools.(*RunCommandTool).Execute`：`commandOutputStreamer` 流式落库间隔 `150ms` → `2s`。
- `tools.(*runningCommand).waitInBackground`：后台任务 `task-*.log` 覆写 ticker `1s` → `~10s`。

### 运行与判定规则
- 该逻辑严格隔离在独立文件 `payload/dist/hakimi-ssd-mitigation.js` 中，所有接入点均为 best-effort（任一位点在上游修复或重构后自动跳过，**不得阻断构建、自更新或地区解锁**）。
- 可通过 `node payload/dist/hakimi-ssd-mitigation.js --analyze <官方 language_server 或 agy 路径>` 检查上游是否已修复：当桌面端与 `agy` CLI 渠道均已稳定切至官方修复版本（3 处位点全部返回 `skipped` / `upstream_changed_or_fixed`，或实测上游已改为 4 KB 页与增量/低频写盘）后，应直接整体删除本补丁，**不要为其堆叠历史兼容分支**。

### 上游修复后的完整清理清单
确认官方已修复并全渠道稳定后，按以下清单一次性彻底移除：
1. 删除独立模块：`payload/dist/hakimi-ssd-mitigation.js`。
2. 删除对应单测：`test/ssd-mitigation.test.js`。
3. 移除以下 4 处最小接入点：
   - `payload/dist/hakimi-asar-packer.js`：`PAYLOAD_FILES` 中的 `'hakimi-ssd-mitigation.js'`。
   - `build-hakimi.sh`：紧跟 `region-unlock.js` 之后的 `hakimi-ssd-mitigation.js` 调用块。
   - `payload/dist/hakimi-builder.js`：Stage 3 `region-unlock` 复检后的可选 `hakimi-ssd-mitigation.js` 调用块。
   - `payload/dist/meter-cli-unlock.js`：`analyzeAgyCli` 与 `applyAgyCliUnlock` 中的可选 `hakimi-ssd-mitigation` 调用块及 `ssdPatchedSites` 文案分支。
4. **清理完上述文件与接入点后，同步将 `AGENTS.md` 中的整个第 6 节一并删除**，不留废弃说明。
