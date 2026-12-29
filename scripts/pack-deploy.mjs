#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packAllExtensions, createZipBuffer } from './pack-crx.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const MCP_SRC_DIR = path.join(ROOT_DIR, 'mcp');
const SKILLS_SRC_DIR = path.join(ROOT_DIR, 'skills');
const HARNESS_SRC_DIR = path.join(ROOT_DIR, 'harness');
const LOCK_PATH = path.join(ROOT_DIR, 'package-lock.json');
const PKG_PATH = path.join(ROOT_DIR, 'package.json');

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function copyDirRecursive(srcDir, dstDir, options = {}) {
  const skipDirNames = new Set(options.skipDirNames || []);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === 'Thumbs.db' || entry.name === '.DS_Store') continue;
    if (entry.isDirectory() && skipDirNames.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath, options);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function copyProductionNodeModules(rootDir, lockPath, dstMcpDir) {
  if (!fs.existsSync(lockPath)) {
    throw new Error(`Missing package-lock.json at ${lockPath}`);
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const prodKeys = Object.entries(lock.packages || {})
    .filter(([k, meta]) => k.startsWith('node_modules/') && !meta.dev && !meta.extraneous)
    .map(([k]) => k)
    .sort();

  if (prodKeys.length === 0) {
    throw new Error('No production dependencies found in package-lock.json');
  }

  let copiedPackages = 0;
  for (const relPkg of prodKeys) {
    const srcPkgDir = path.join(rootDir, relPkg);
    if (!fs.existsSync(srcPkgDir)) {
      throw new Error(`Missing installed production package: ${srcPkgDir}. Run "npm install" first.`);
    }
    const dstPkgDir = path.join(dstMcpDir, relPkg);
    // Copy package files excluding nested node_modules (nested prod packages have their own entries in prodKeys)
    copyDirRecursive(srcPkgDir, dstPkgDir, {
      skipDirNames: ['node_modules', '.github', '.git']
    });
    copiedPackages += 1;
  }
  return { copiedPackages, prodKeys };
}

function buildDeployReadme({ version, extensionId }) {
  return `# Ex-Dev Bridge 一体化离线部署包（v${version}）

本部署包整合了 **双版本浏览器扩展（奇安信可信浏览器 Chrome 80/90/102 MV2 + Google Chrome 116+ MV3）**、**离线自包含 MCP Server（27 个 \`browser_*\` 工具，含可复用动作脚本录制与快跑引擎，内置全部生产依赖无需联网 \`npm install\`）**、**通用 Agent Harness Skill** 以及 **主流 Harness 配置模板**。

- **固定配对扩展 ID**：\`${extensionId}\`（MV2 与 MV3 共享同一公钥 ID，免配置自动配对）
- **运行环境要求**：Node.js \`>= 20.0.0\`；浏览器为 **奇安信可信浏览器（Chrome 80/90/102 内核）** 或 **Google Chrome 116+**
- **安全说明**：本包不含任何签名私钥（\`*.pem\`）或测试依赖；本地 Bridge 默认仅监听 \`127.0.0.1:19366\` 并校验扩展 Origin。

---

## 目录结构

\`\`\`text
ex-dev-deploy-v${version}/
├── DEPLOY_README.md                            # 本部署手册
├── SHA256SUMS.txt                              # 全量关键产物 SHA-256 校验和
├── extension-mv2/                              # 奇安信可信浏览器 / Chrome 80/90/102 MV2 解压即用目录
├── extension-mv3/                              # Google Chrome 116+ MV3 解压即用目录
├── packages/
│   ├── ex-dev-extension-mv2-v${version}.crx    # 奇安信 / 政企离线 CRX3 安装包
│   ├── ex-dev-extension-mv2-v${version}.zip
│   ├── ex-dev-extension-v${version}.crx        # Chrome 116+ CRX3 安装包
│   └── ex-dev-extension-v${version}.zip
├── mcp-server/                                 # 离线自包含 MCP + Bridge 运行时（已内置生产 node_modules）
│   ├── index.mjs                               # MCP stdio 入口（Antigravity / Claude / Codex / Cursor）
│   ├── http-server.mjs                         # MCP Streamable HTTP 入口（haiguan-agent-template 等 HTTP Harness）
│   ├── standalone-bridge.mjs                   # 独立 HTTP /rpc 桥接入口（自定义脚本 / 非 MCP Harness）
│   ├── bridge.mjs / tools.mjs / script-*.mjs / pinned-extension.json
│   └── node_modules/                           # 离线生产依赖（零 dev 依赖）
├── skills/
│   └── ex-dev-browser/
│       ├── SKILL.md                            # 通用 Agent Harness Skill（AGY / Claude / Codex / Pi 通用）
│       └── references/tools-quickref.md        # 28 个工具与 HTTP /rpc /scripts 速查表
└── harness-configs/
    ├── mcp_config.antigravity.example.json     # Antigravity (AGY) 配置模板
    ├── mcp_config.generic-stdio.example.json   # Claude Code / Cursor / Codex 配置模板
    ├── agent-template-mcp.example.yaml         # haiguan-agent-template (Pi SDK) HTTP MCP 配置模板
    ├── harness-http-rpc.md                     # HTTP /rpc 与 Streamable HTTP 接入指南
    └── setup-harness.ps1                       # Windows 一键打印配置 / 自动装载到 Antigravity 脚本
\`\`\`

---

## 四步离线部署流程

### 第 1 步：安装浏览器插件

- **奇安信可信浏览器（Chrome 90 / 102 等 MV2 内核）**：
  1. 地址栏打开 \`se://extensions/\`，开启右上角 **开发者模式**。
  2. 点击 **加载已解压的扩展程序**，选择本包内的 \`extension-mv2\` 目录（或直接拖入 \`packages/ex-dev-extension-mv2-v${version}.crx\`）。
  3. 确认扩展 ID 为 \`${extensionId}\` 且处于启用状态。
- **Google Chrome 116+（最新谷歌浏览器）**：
  1. 地址栏打开 \`chrome://extensions/\`，开启右上角 **开发者模式**。
  2. 点击 **加载已解压的扩展程序**，选择本包内的 \`extension-mv3\` 目录。

> **双浏览器共存提示**：若同一台机器同时打开 Chrome 和奇安信浏览器且都启用了扩展，默认端口 \`19366\` 仅保持一条活跃连接。暂停暂不使用的浏览器扩展弹窗开关，或在扩展选项页修改为独立端口即可避免互踢。

### 第 2 步：装载 MCP 工具与 Skill 到 Agent Harness

#### 方式 A：Antigravity (AGY) Windows 一键装载（推荐）

先查看配置预览（只读不改文件）：
\`\`\`powershell
powershell -ExecutionPolicy Bypass -File .\\harness-configs\\setup-harness.ps1
\`\`\`

确认无误后一键自动备份并写入 \`%USERPROFILE%\\.gemini\\config\\mcp_config.json\`，同时安装 Skill 到 \`%USERPROFILE%\\.gemini\\config\\skills\\ex-dev-browser\`：
\`\`\`powershell
powershell -ExecutionPolicy Bypass -File .\\harness-configs\\setup-harness.ps1 -InstallAntigravity
\`\`\`

#### 方式 B：手动接入任意 MCP stdio Harness（Antigravity / Claude Code / Codex / Cursor）

1. 在 Harness 的 MCP 配置文件中加入（将 \`<DEPLOY_DIR>\` 替换为本包解压后的绝对路径）：
   \`\`\`json
   {
     "mcpServers": {
       "ex-dev-browser": {
         "command": "node",
         "args": [
           "<DEPLOY_DIR>/mcp-server/index.mjs",
           "--port",
           "19366"
         ]
       }
     }
   }
   \`\`\`
2. 将 \`skills/ex-dev-browser/\` 整个目录复制到对应 Harness 的 Skills 目录：
   - Antigravity：\`~/.gemini/config/skills/ex-dev-browser/\`
   - Claude Code：\`~/.claude/skills/ex-dev-browser/\` 或项目 \`.claude/skills/ex-dev-browser/\`
   - 通用项目工作区：\`.agents/skills/ex-dev-browser/\`

#### 方式 C：接入 \`haiguan-agent-template\`（Streamable HTTP MCP）或自定义 HTTP Harness

- **Streamable HTTP MCP**：启动 \`node ./mcp-server/http-server.mjs --port 19366 --mcp-port 19367\`，在 BUNDLE 的 \`mcp/servers.yaml\` 中参考 \`harness-configs/agent-template-mcp.example.yaml\` 接入 \`http://127.0.0.1:19367/mcp\`，并将 \`skills/ex-dev-browser/\` 放入 BUNDLE \`skills/\` 目录即可被 \`skill_discovery\` 自动发现。
- **直接 HTTP \`/rpc\`**：参考 \`harness-configs/harness-http-rpc.md\`。

### 第 3 步：连通性验收

1. 重启或重载你的 Agent Harness，观察浏览器右上角 Ex-Dev 图标变为绿色 **\`ON\`**。
2. 在对话中调用 \`browser_status\`，确认返回：
   - \`bridge.extensionConnected: true\`
   - \`extension.extensionId: "${extensionId}"\`
   - \`extension.manifestVersion\`: 奇安信浏览器为 \`2\`，Chrome 116+ 为 \`3\`。
3. 打开任意内网或业务页，调用 \`browser_snapshot\` 与 \`browser_screenshot\` 确认可正常感知与截图。

### 第 4 步：完整性校验（可选）

\`\`\`powershell
# 核对离线 zip 包哈希
Get-FileHash .\\ex-dev-deploy-v${version}.zip -Algorithm SHA256
\`\`\`
`;
}

function assertCleanDeployTree(deployDir) {
  const violations = [];
  function scan(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(deployDir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === '.keys' || entry.name === 'jsdom') {
          violations.push(`Forbidden directory in deploy bundle: ${rel}`);
          continue;
        }
        scan(full);
      } else if (entry.isFile()) {
        if (/\.(pem|key)$/i.test(entry.name)) {
          violations.push(`Forbidden secret key file in deploy bundle: ${rel}`);
        }
      }
    }
  }
  scan(deployDir);
  if (violations.length > 0) {
    throw new Error(`Deploy security audit failed:\n- ${violations.join('\n- ')}`);
  }
}

function collectChecksumTargets(deployDir) {
  const list = [];
  function walk(relSub) {
    const abs = path.join(deployDir, relSub);
    if (!fs.existsSync(abs)) return;
    const stat = fs.statSync(abs);
    if (stat.isFile()) {
      list.push(relSub.split(path.sep).join('/'));
      return;
    }
    for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = path.join(relSub, entry.name);
      if (entry.name === 'node_modules') continue;
      walk(childRel);
    }
  }
  walk('DEPLOY_README.md');
  walk('extension-mv2');
  walk('extension-mv3');
  walk('packages');
  walk('mcp-server');
  walk('skills');
  walk('harness-configs');
  return list.sort();
}

export function packDeployBundle(options = {}) {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const version = pkg.version || '1.0.0';
  const outDir = options.outDir || DIST_DIR;
  const keyPath = options.keyPath;
  const syncPinned = options.syncPinned;

  // 1. Build fresh MV3 & MV2 extensions + CRX3 + ZIP
  const { mv3, mv2 } = packAllExtensions({ outDir, keyPath, syncPinned });

  const bundleName = `ex-dev-deploy-v${version}`;
  const deployDir = path.join(outDir, bundleName);
  if (fs.existsSync(deployDir)) {
    fs.rmSync(deployDir, { recursive: true, force: true });
  }
  fs.mkdirSync(deployDir, { recursive: true });

  // 2. Copy MV2 & MV3 unpacked extension directories + CRX3/ZIP archives
  copyDirRecursive(mv2.unpackedDir, path.join(deployDir, 'extension-mv2'));
  copyDirRecursive(mv3.unpackedDir, path.join(deployDir, 'extension-mv3'));

  const packagesDir = path.join(deployDir, 'packages');
  fs.mkdirSync(packagesDir, { recursive: true });
  for (const artifactPath of [mv2.crxPath, mv2.zipPath, mv3.crxPath, mv3.zipPath]) {
    fs.copyFileSync(artifactPath, path.join(packagesDir, path.basename(artifactPath)));
  }

  // 3. Assemble offline self-contained mcp-server (MCP stdio + Streamable HTTP + standalone bridge + prod node_modules)
  const mcpDstDir = path.join(deployDir, 'mcp-server');
  fs.mkdirSync(mcpDstDir, { recursive: true });
  const runtimePkg = {
    name: 'ex-dev-mcp-server',
    version,
    description: 'Offline self-contained MCP stdio / Streamable HTTP / local bridge runtime for Ex-Dev Bridge',
    private: true,
    type: 'module',
    engines: pkg.engines || { node: '>=20.0.0' },
    dependencies: pkg.dependencies || {}
  };
  fs.writeFileSync(path.join(mcpDstDir, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n', 'utf8');

  for (const entry of fs.readdirSync(MCP_SRC_DIR, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.mjs') || entry.name === 'pinned-extension.json') {
      fs.copyFileSync(path.join(MCP_SRC_DIR, entry.name), path.join(mcpDstDir, entry.name));
    }
  }
  // Ensure pinned-extension.json in deploy bundle matches the signing key used for this build
  fs.writeFileSync(
    path.join(mcpDstDir, 'pinned-extension.json'),
    JSON.stringify({ extensionId: mv2.extensionId }, null, 2) + '\n',
    'utf8'
  );

  const { copiedPackages } = copyProductionNodeModules(ROOT_DIR, LOCK_PATH, mcpDstDir);

  // 4. Copy universal Harness Skill(s) & Harness config templates
  if (!fs.existsSync(SKILLS_SRC_DIR)) {
    throw new Error(`Missing skills directory at ${SKILLS_SRC_DIR}`);
  }
  copyDirRecursive(SKILLS_SRC_DIR, path.join(deployDir, 'skills'));

  if (!fs.existsSync(HARNESS_SRC_DIR)) {
    throw new Error(`Missing harness directory at ${HARNESS_SRC_DIR}`);
  }
  copyDirRecursive(HARNESS_SRC_DIR, path.join(deployDir, 'harness-configs'));

  // 5. Write DEPLOY_README.md & SHA256SUMS.txt
  fs.writeFileSync(
    path.join(deployDir, 'DEPLOY_README.md'),
    buildDeployReadme({ version, extensionId: mv2.extensionId }),
    'utf8'
  );

  assertCleanDeployTree(deployDir);

  const checksumFiles = collectChecksumTargets(deployDir);
  const checksumLines = checksumFiles.map((rel) => `${sha256File(path.join(deployDir, rel))}  ${rel}`);
  fs.writeFileSync(path.join(deployDir, 'SHA256SUMS.txt'), checksumLines.join('\n') + '\n', 'utf8');

  // 6. Archive into ex-dev-deploy-v<version>.zip + .sha256
  const { zipBuffer, files } = createZipBuffer(deployDir, { prefix: `${bundleName}/` });
  const deployZipPath = path.join(outDir, `${bundleName}.zip`);
  fs.writeFileSync(deployZipPath, zipBuffer);

  const deployZipSha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');
  const deployShaPath = `${deployZipPath}.sha256`;
  fs.writeFileSync(deployShaPath, `${deployZipSha256}  ${path.basename(deployZipPath)}\n`, 'utf8');

  return {
    ok: true,
    version,
    extensionId: mv2.extensionId,
    bundleName,
    deployDir,
    deployZipPath,
    deployShaPath,
    deployZipBytes: zipBuffer.length,
    deployZipSha256,
    totalFiles: files.length,
    prodPackages: copiedPackages,
    mv3,
    mv2
  };
}

// CLI entry
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let keyPath;
  let outDir = DIST_DIR;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--key' && process.argv[i + 1]) keyPath = path.resolve(process.argv[++i]);
    else if (process.argv[i].startsWith('--key=')) keyPath = path.resolve(process.argv[i].slice('--key='.length));
    else if (process.argv[i] === '--out-dir' && process.argv[i + 1]) outDir = path.resolve(process.argv[++i]);
    else if (process.argv[i].startsWith('--out-dir=')) outDir = path.resolve(process.argv[i].slice('--out-dir='.length));
  }

  const res = packDeployBundle({ outDir, keyPath });
  console.log(JSON.stringify({
    ok: res.ok,
    version: res.version,
    extensionId: res.extensionId,
    deployDir: res.deployDir,
    deployZipPath: res.deployZipPath,
    deployShaPath: res.deployShaPath,
    deployZipBytes: res.deployZipBytes,
    deployZipSha256: res.deployZipSha256,
    totalFiles: res.totalFiles,
    prodPackages: res.prodPackages
  }, null, 2));
}
