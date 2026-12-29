# ex-dev-browser — 本机 Chrome MV3 扩展 + MCP 浏览器操作桥

面向**普通 Google Chrome（116+）** 与 **本机 Agent / Agent Harness** 的轻量级浏览器扩展 + MCP 工具集。通过 Chrome Manifest V3 标准扩展能力与本机 WebSocket/HTTP 桥接，实现**无 CDP、无工作台、免规则预配置**的全动态页面数据提取与全类型页面交互。

---

## 核心特性

- **零 CDP / 零工作台依赖**：基于标准 Chrome MV3 API（`tabs` / `activeTab` / `scripting` / `alarms` / `storage` / `webNavigation` / 只读 `webRequest`）与 Content Script，不开启 `--remote-debugging-port`，不占用 `9222`，不含 `debugger` 权限、不弹 Chrome 黄色调试横幅，可直接装在日常 Chrome 中复用已有标签页与登录态。
- **固定公钥 ID 免配置自动配对**：扩展内嵌固定 RSA-2048 公钥（固定扩展 ID：`gnojeeekamejlghchhoghkenekifecpa`），本地 Bridge 默认锁定该扩展 ID 白名单自动配对，用户装好即连，无需手动填写 Token，同时拦截普通网页（防 CSWSH）与第三方扩展的未授权连接。
- **全动态模式 + 完整取数 + 无 CDP 控制台/接口观测**：不依赖固定场景或字段白名单；自动扫描主文档、多层级 `iframe` 与 open Shadow DOM，分配跨帧引用 `ref`（如 `f0:e12`），支持分页完整提取全文、Markdown 结构、全量表单/表格/链接/图片/浮层及原始 HTML；同时内置 `MAIN` world 被动环形缓冲与只读 `webRequest` 监听，可直接读取页面 Console 日志、未捕获异常以及 `fetch`/`XHR` 接口 JSON 请求体与响应体（自动跳过 SSE 流防止阻塞）。
- **全类型页面交互**：不仅覆盖原生 `<select>` 与异步自定义下拉/搜索下拉/多级级联（`optionPath`），还完整覆盖点击（单击/双击/右键/组合键/坐标）、输入（`set`/逐字 `type`/`append`，兼容 React/Vue 受控组件与 `contenteditable`）、复选框/Switch 幂等勾选、悬停捕获菜单、键盘按键、容器与整页滚动、Pointer+HTML5 拖拽、本机文件 `DataTransfer` 上传、动态等待（选择器/文本/URL/DOM 稳定静默窗口）及可见视口截图。
- **可复用动作剧本、断言自愈与版本回滚（Record, Assert & Replay）**：内置自动轨迹录制、稳定多级定位指纹（CSS + `role/text` + 相对 XPath + Shadow DOM `>>>` 自动降级）、`assert` 业务结果断言与声明式 JSON 剧本引擎；Agent 探索完成一次后即可通过 `browser_script_save` 固化并参数化（自动去除瞬态 `ref`、自动脱敏密码字段为 `{{password}}`），后续优先通过 `browser_script_run`、HTTP `/scripts/:id/run`、插件弹窗「快捷脚本」面板或导出的独立 `.mjs`/`.py` 脚本**零 LLM 推理秒级复跑**；单步或断言失败时返回 `breakpointContext` 供 Agent 原地修复更新并自动留存 `.history/` 历史版本支持一键回滚。
- **多 Agent 并发复用与纯后台无打扰模式**：MCP 启动时默认在 `127.0.0.1:19366` 建立本地 Bridge，多个本机 Agent / Harness 并发启动自动走 Leader/Follower 代理复用；支持 `browser_open_tab({ url, backgroundWindow: true })` 在不抢焦点（`focused: false`）的独立底层工作窗口中运行后台任务、自动设置 `autoDiscardable: false` 防休眠，并将 `browser_wait` 与 `click`/`hover`/`press_key` 的 `waitAfterMs` 定时调度统一放在不受后台标签页节流的 Service Worker 中执行；同时在 `browser_snapshot` / `browser_get_page_data` / `browser_status` 中透出 `visibilityState` 与 `likelyOccluded` 遮挡诊断。

---

## 整体架构

```mermaid
flowchart LR
  A["本机 Agent / IDE / Agent Harness"] -->|"MCP stdio"| M["mcp/index.mjs (28 个 browser_* 工具)"]
  H["自定义 Harness / 脚本"] -->|"HTTP POST /rpc & /scripts"| B["mcp/bridge.mjs (127.0.0.1:19366)"]
  M -->|"Host 模式直连 / Proxy 模式转发"| B
  B <-->|"WS /ws (Origin=固定扩展ID校验 + 20s心跳)"| BG["extension/background.js (MV3 SW + webRequest)"]
  BG <-->|"chrome.tabs / scripting / webNavigation"| CS["extension/content.js + page-hook.js (DOM + Console/API)"]
```

---

## 目录结构

```text
ex-dev/
├── extension/                  # Chrome MV3 扩展源码（面向 Chrome 116+，支持免构建加载或打包 CRX3）
│   ├── manifest.json           # 标准 MV3 清单（固定公钥 key、i18n、strict CSP、min Chrome 116）
│   ├── _locales/               # 中/英双语本地化（zh_CN / en）
│   ├── background.js           # 后台脚本（MV3 SW / MV2 常驻页双兼容）：WS 重连保活、多帧聚合、webRequest、标签页调度
│   ├── content.js              # 动态 DOM / open Shadow DOM 采集与全类型交互引擎（Chrome 80+ 兼容）
│   ├── page-hook.js            # MAIN-world 被动钩子：Console/异常、Fetch/XHR 响应体与原生弹窗（alert/confirm/prompt）拦截
│   ├── dialog-relay.js         # MV3 document_start 独立世界转发器：将弹窗拦截事件实时同步到后台（支持 window.close() 自动关闭窗口场景）
│   ├── popup.html/css/js       # 简洁弹窗：配对状态、扩展 ID、一键启停、折叠高级设置与操作日志
│   ├── options.html/css/js     # 完整选项页：连接参数、扩展元信息、恢复默认与审计日志
│   └── icons/                  # 16 / 32 / 48 / 128 标准 PNG 图标
├── extension-mv2/              # MV2 通用兼容覆盖层（面向奇安信可信浏览器 / Chrome 80 / 90 / 102）
│   ├── manifest.json           # 标准 MV2 清单（常驻后台页、browser_action、web_accessible_resources、min Chrome 80）
│   └── page-hook-loader.js     # document_start 主世界脚本注入器（替代 MV3 world: "MAIN"）
├── mcp/
│   ├── index.mjs               # MCP stdio 服务入口（自动 Host/Proxy 模式）
│   ├── http-server.mjs         # MCP Streamable HTTP 服务入口（/mcp + /health，适配 HTTP MCP Harness）
│   ├── bridge.mjs              # 本机 WS + HTTP(/health, /rpc, /scripts, /trace) 桥接、录制与安全校验层
│   ├── tools.mjs               # 28 个 MCP 工具注册与 zod Schema
│   ├── script-store.mjs        # 持久化剧本仓库（~/.ex-dev/scripts）+ 独立 .mjs/.py 导出器
│   ├── script-recorder.mjs     # 自动动作轨迹缓冲与剧本编译器（去噪、稳定定位指纹、密码脱敏、参数化）
│   ├── script-engine.mjs       # 零 LLM 剧本回放引擎（模板变量、Auto-Wait、定位降级、断点上下文自愈）
│   ├── pinned-extension.json   # Bridge 默认信任的固定扩展 ID
│   └── standalone-bridge.mjs   # 可选独立常驻 Bridge 入口
├── skills/
│   └── ex-dev-browser/         # 通用 Agent Harness Skill（SKILL.md + 23 工具速查表）
├── harness/                    # 各主流 Harness 接入配置模板与 Windows 一键装载脚本
├── scripts/
│   ├── pack-crx.mjs            # MV3/MV2 规范校验 + 纯 Node CRX3 / ZIP / 解压包打包脚本
│   └── pack-deploy.mjs         # 一体化离线部署包打包脚本（双版本扩展 + 离线 MCP + Skill + Harness 配置）
├── tests/
│   ├── background-worker.test.mjs # 独立后台工作窗口、防休眠 autoDiscardable 与重连闭环测试
│   ├── dom-engine.test.mjs        # 动态采集、Shadow DOM、异步多级下拉与全类型交互测试
│   ├── page-hook.test.mjs         # Console/未捕获异常/Fetch/XHR/SSE 安全跳过/防 getter 触发测试
│   ├── bridge-and-mcp.test.mjs    # Origin/扩展 ID/Token 防护、多端代理、MCP stdio 端到端测试
│   └── crx-pack.test.mjs          # MV3 规范、原地同步 dist/extension、CRX3 验签与固定 ID 测试
├── dist/                       # 构建产物目录（已 .gitignore）：.crx / .zip / 解压版 extension/
├── .keys/                      # 本地 RSA-2048 签名私钥（已 .gitignore，严禁提交）
└── package.json
```

---

## 快速上手

### 1. 环境要求与安装依赖
- **Node.js**：`>= 20.0.0`（推荐 Node 22）
- **浏览器**：
  - **MV3 版**（`extension/` 或 `dist/extension/`）：Google Chrome `116+`（或其他支持 MV3 的现代 Chromium 浏览器）
  - **MV2 通用兼容版**（`dist/extension-mv2/`）：**奇安信可信浏览器（Chrome 90 / 102 内核）** 及其他 Chrome `80+` 政企/老内核 Chromium 浏览器

```bash
npm install
# 仅打包 Chrome 116+ MV3 版（默认）
npm run pack:crx
# 仅打包奇安信 / Chrome 80+ MV2 通用版
npm run pack:mv2
# 一次性同时生成 MV3 + MV2 双版本扩展
npm run pack:all
# 一键生成一体化离线部署包（含 MV2/MV3 扩展 + 离线自包含 MCP + Skill + Harness 配置模板 + ZIP/SHA256）
npm run pack:deploy
```

执行 `npm run pack:deploy` 后，会在 `dist/` 生成完整离线交付物：
- `dist/ex-dev-deploy-v<version>/` 与 `dist/ex-dev-deploy-v<version>.zip`（+ `.sha256`）：
  - `extension-mv2/`、`extension-mv3/` 与 `packages/*.crx`（奇安信 MV2 与 Chrome 116+ MV3 双版本）
  - `mcp-server/`（自带生产 `node_modules`，离线直跑 `index.mjs` stdio / `http-server.mjs` Streamable HTTP / `standalone-bridge.mjs`）
  - `skills/ex-dev-browser/`（通用 Harness `SKILL.md` 与 23 工具速查表）
  - `harness-configs/`（Antigravity / Claude / Cursor / `haiguan-agent-template` 模板 + Windows 一键装载脚本 `setup-harness.ps1`）

### 2. 在 Chrome / 奇安信浏览器中安装扩展

- **方式 A：普通 Google Chrome 116+ 解压目录加载（推荐）**
  1. 打开 Chrome 访问 `chrome://extensions/`，开启右上角 **开发者模式**。
  2. 点击 **加载已解压的扩展程序**，推荐直接选择稳定源码目录 `extension`（或 `dist/extension`，`pack:crx` 已采用原地增量同步不删根目录）。
  3. 加载后扩展 ID 自动固定为 `gnojeeekamejlghchhoghkenekifecpa`，无需任何手动配置；已打开的旧标签页无需刷新，首次调用会自动按需注入脚本。
- **方式 B：奇安信可信浏览器（Chrome 90 / 102 等 MV2 浏览器）加载**
  1. 先执行 `npm run pack:mv2`（或 `npm run pack:all`）生成 `dist/extension-mv2/` 与 `dist/ex-dev-extension-mv2-v<version>.crx`。
  2. 打开奇安信浏览器访问 `se://extensions/`，开启右上角 **开发者模式** → **加载已解压的扩展程序**，选择 `dist/extension-mv2`（或拖入 `dist/ex-dev-extension-mv2-v<version>.crx`）。
  3. 加载后扩展 ID 同样固定为 `gnojeeekamejlghchhoghkenekifecpa`，右上角显示绿色 **`ON`** 即连通本地 `127.0.0.1:19366` Bridge。
  > **双浏览器共存提示**：本地 Bridge 默认只保持一条扩展 WebSocket 连接。如果日常 Chrome 与奇安信浏览器同时开启并都安装了本扩展，请将暂时不使用的浏览器弹窗右上角开关设为暂停，或在高级设置中指向独立端口启动第二个 Bridge。
- **方式 C：CRX3 安装包（企业组策略 / 定制 Chromium）**
  - 通过企业组策略 `ExtensionInstallForcelist` / `ExtensionSettings` 或支持离线 `.crx` 的浏览器直接安装 `dist/ex-dev-extension-v<version>.crx`（MV3）或 `dist/ex-dev-extension-mv2-v<version>.crx`（MV2）。
  > **说明**：Windows 正式版 Chrome 出于商店来源校验策略，会自动禁用手动拖入的非商店自签名 `.crx`（提示“Chrome 无法验证此扩展程序的来源”），个人本机使用请直接采用方式 A。
- **方式 D：Chrome Web Store（Unlisted 私有链接分发）**
  - 上传 `dist/ex-dev-extension-v<version>.zip` 至 Chrome Web Store 并设置为不公开列出。

### 3. 接入 MCP 客户端 / Agent Harness

在你的 MCP 配置文件（如 `~/.gemini/config/mcp_config.json`、Claude/Codex/自定义 Agent Harness 配置）中加入：

```json
{
  "mcpServers": {
    "ex-dev-browser": {
      "command": "node",
      "args": [
        "<你的项目绝对路径>/mcp/index.mjs",
        "--port",
        "19366"
      ]
    }
  }
}
```

MCP 启动后，扩展右上角图标变为绿色 **`ON`** 即表示已自动配对连通。

### 4. 非 MCP 本机 Agent Harness 直接 HTTP 调用（可选）

如果本机底座希望直接发 HTTP JSON 请求（无需 MCP stdio）：

```bash
# 可选：独立启动常驻 Bridge（若 MCP 已运行则直接复用同一端口，无需重复启动）
npm run bridge
```

```bash
# 健康与连接状态检查
curl http://127.0.0.1:19366/health

# 直接执行任意浏览器动作（action 与 MCP 工具一一对应）
curl -X POST http://127.0.0.1:19366/rpc \
  -H "Content-Type: application/json" \
  -d '{"action":"get_page_data","params":{"sections":["meta","text","forms","tables","links","overlays"]}}'
```

---

### 5. 单屏后台跑 Canvas / 重度 SPA 避坑（Windows Native Window Occlusion）

Windows 版 Chrome 在窗口被其他最大化软件 **100% 遮挡**时会触发内核级窗口遮挡检测，暂停页面 `requestAnimationFrame`（如腾讯文档 Canvas、Figma、部分虚拟滚动列表与可见截图）。如需单屏全遮挡下仍后台正常渲染，可给 Chrome 启动快捷方式追加官方参数并重启 Chrome（保持 Chrome 在底层不最小化即可）：

```text
--disable-backgrounding-occluded-windows
```

`browser_snapshot` / `browser_get_page_data` / `browser_status` 会自动返回 `visibilityState`、`windowState` 与 `likelyOccluded`（并在疑似被遮挡时给出 `occlusionHint` 提示）。

---

## 全部 27 个 MCP 工具一览

| 分类 | 工具名 | 核心能力 |
| :--- | :--- | :--- |
| **连接与标签页** | `browser_status` | 查看 Bridge 模式（`host`/`proxy`）、配对策略、扩展连接状态与当前活动标签页 |
| | `browser_list_tabs` | 列出所有窗口的 Chrome 标签页（`tabId` / 窗口 / 标题 / URL / 激活状态） |
| | `browser_open_tab` | 打开新标签页；支持 `active: false` 或 `backgroundWindow: true`（不抢焦点独立后台工作窗口）与默认 `keepAwake: true` 防休眠 |
| | `browser_activate_tab` | 切换并聚焦指定 `tabId` 及其窗口 |
| | `browser_close_tab` | 关闭指定或当前标签页 |
| | `browser_navigate` | 跳转 URL、刷新（支持 `ignoreCache`）、后退、前进 |
| **动态感知与完整取数** | `browser_snapshot` | 动态扫描主文档 + `iframe` + open Shadow DOM，分配跨帧 `ref`（如 `f0:e12`），置顶列出当前打开的弹窗/下拉/菜单 |
| | `browser_get_page_data` | 完整提取页面数据：分页全文 `text`、结构化 `markdown`、全量 `forms`（含选项）、全部 `tables`/ARIA Grid、`links`、`images`、`overlays`、可选分页原始 `html` |
| | `browser_query` | 按 CSS（支持 `>>>` 穿透 Shadow DOM）、XPath、文本或 ARIA Role 动态查询跨帧元素 |
| | `browser_screenshot` | 截取可见视口（返回 MCP 图像块，并支持 `savePath` 落盘） |
| | `browser_storage` | 读取视口/滚动/焦点运行态，或读写 `localStorage` / `sessionStorage` / 非 HttpOnly Cookie |
| **无 CDP 控制台与网络观测** | `browser_console` | 读取被动缓冲的 `console.log/info/warn/error/debug` 与未捕获异常/Promise 拒绝（支持按级别过滤、关键词搜索与清空；不触发 DOM/对象 getter） |
| | `browser_network` | 双源网络观测：`apiRequests` 抓取 `fetch`/`XHR` 请求与 JSON/文本响应体（自动跳过 SSE 流），`browserRequests` 经 `webRequest` 汇总全量资源状态码、Header 与 `net::ERR_*` 失败 |
| **全类型页面交互** | `browser_click` | 单击/双击/右键/组合键点击（支持 `ref` / CSS / XPath / 文本 / 坐标），自动回报 URL 变化与新弹出的浮层 |
| | `browser_fill` | `set` / 逐字 `type` / `append` 输入，兼容 React/Vue 受控组件、`textarea`、`contenteditable` 与外层容器自动定位 |
| | `browser_select` | 同时支持原生 `<select>` 与动态自定义下拉/搜索下拉/多级级联（`optionPath`）/弹窗选择器 |
| | `browser_check` | 幂等勾选或取消复选框、单选框与 ARIA Switch |
| | `browser_hover` | 鼠标悬停，触发并捕获浮出的 Tooltip / 悬停菜单 / 二级菜单 |
| | `browser_press_key` | 发送键盘按键与组合快捷键（`Enter` / `Escape` / `Tab` / 方向键 / `Ctrl+...`） |
| | `browser_scroll` | 滚动整页或指定容器（方向/像素/顶部/底部），或滚动元素至视口内，返回 `atTop`/`atBottom` |
| | `browser_drag` | 拖拽操作（同时派发 Pointer/Mouse 插值事件与 HTML5 DragEvent） |
| | `browser_upload_file` | 从本机读取文件并通过 `DataTransfer` 注入 `<input type="file">`，无需系统文件对话框 |
| | `browser_wait` | 动态等待选择器状态、文本出现/消失、URL 匹配、DOM 静默稳定（`domStableMs`）或延时 |
| **动作录制与脚本复用** | `browser_script_record` | 控制或查看 Bridge 动作轨迹录制（支持 `start`/`stop`/`status`/`get_trace`/`clear`；未手动开启也自动环形缓冲近期动作） |
| | `browser_script_save` | 保存/原地更新可复用 JSON 动作剧本（支持 `assert` 断言步骤，覆盖更新自动归档历史版本至 `.history/`）；支持 `fromTrace: true` 一键编译探索轨迹（去噪、去瞬态 `ref`、多级定位器、密码自动脱敏、参数化） |
| | `browser_script_run` | 零 LLM 秒级回放已保存或内联剧本；内置 `{{var}}` 参数注入、Auto-Wait 与定位降级、结果提取 `outputs`、`assert` 断言校验、确认门禁与失败断点快照 `breakpointContext` |
| | `browser_script_manage` | 列出、查看、删除剧本，查看版本历史（`history`）、一键回滚（`rollback`），或导出为零依赖独立运行的 Node `.mjs` / Python `.py` 脚本 |

### 典型动态交互链路示例

1. `browser_snapshot` → 获取当前页面可交互元素 `ref` 与已打开浮层；
2. `browser_fill({ ref: "f0:e4", value: "关键词", mode: "type" })` → 触发实时联想；
3. `browser_select({ ref: "f0:e7", optionPath: ["广东省", "广州市", "天河区"] })` → 自动展开并逐级点选异步级联浮层；
4. `browser_click({ ref: "f0:e12" })` → 提交并立即获知新弹窗或 URL 变化；
5. `browser_get_page_data({ sections: ["text", "tables", "forms"], offset: 0, maxChars: 20000 })` → 若 `hasMore: true`，按 `nextOffset` 续读实现 100% 完整取数。

---

## 环境变量与高级配置

| 环境变量 / CLI 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `EX_DEV_HOST` / `--host` | `127.0.0.1` | 本地 Bridge 监听地址（默认仅回环） |
| `EX_DEV_PORT` / `--port` | `19366` | 本地 Bridge WS/HTTP 端口 |
| `EX_DEV_TOKEN` / `--token` | 空（走固定扩展 ID 配对） | 可选附加共享口令；设置后需在扩展“高级设置”填入相同 Token |
| `EX_DEV_ALLOWED_EXTENSION_IDS` | `mcp/pinned-extension.json` | 逗号分隔的允许扩展 ID 白名单（多签名键场景） |
| `EX_DEV_ALLOW_ANY_EXTENSION` | 未开启 | 设为 `1` 时放开任意 `chrome-extension://` 来源（仅限本地调试） |
| `EX_DEV_SCRIPTS_DIR` / `--scripts-dir` | `~/.ex-dev/scripts` | 持久化复用脚本（JSON Playbook）存储目录 |

---

## 本地安全与仓库提交纪律

1. **回环隔离与防 CSWSH**：Bridge 仅绑定 `127.0.0.1`，WS 升级与 HTTP `/rpc` 均严格校验 `Origin`，拒绝普通网页与未配对扩展 ID 的请求（返回 `403`）。
2. **私钥与构建产物严禁入库**：`.keys/*.pem`、`dist/`、`*.crx`、`*.zip`、`node_modules/` 均已写入 `.gitignore`。
   - `extension/manifest.json` 中的 `"key"` 与 `mcp/pinned-extension.json` 中的 `extensionId` 均为**公开信息（公钥/摘要）**，可安全入库以保证团队内扩展 ID 一致；
   - **签名私钥 `.keys/ex-dev.pem` 须离线妥善保管**（如需重新签发同一 ID 的 `.crx`，复用原 `.pem` 执行 `npm run pack:crx -- --key <path-to-pem>` 即可）。
3. **跨平台换行**：通过 `.gitattributes` 锁定源码为 `LF`，PNG/CRX/ZIP 为 `binary`。

---

## 开发、打包与验证命令

```bash
# 全量语法检查 + 单元测试 + MCP stdio 端到端测试 + CRX3 验签测试
npm run verify

# 仅运行测试套件
npm test

# 重新校验并生成 dist/extension、CRX3 与 ZIP
npm run pack:crx

# 指定已有私钥打包（保持固定扩展 ID）
node ./scripts/pack-crx.mjs --key /path/to/ex-dev.pem
```
