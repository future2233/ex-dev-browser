param(
  [switch]$InstallAntigravity,
  [int]$Port = 19366,
  [string]$AntigravityConfigDir = "$env:USERPROFILE\.gemini\config"
)

$ErrorActionPreference = "Stop"

$DeployRoot = Split-Path -Parent $PSScriptRoot
$McpEntry = Join-Path $DeployRoot "mcp-server\index.mjs"
$SkillSrc = Join-Path $DeployRoot "skills\ex-dev-browser"
$ExtMv2Dir = Join-Path $DeployRoot "extension-mv2"
$ExtMv3Dir = Join-Path $DeployRoot "extension-mv3"

if (-not (Test-Path $McpEntry)) {
  throw "未找到 MCP 入口文件: $McpEntry（请在解压后的部署包目录内执行本脚本）"
}
if (-not (Test-Path (Join-Path $SkillSrc "SKILL.md"))) {
  throw "未找到 Skill 文件: $SkillSrc\SKILL.md"
}

# 1. 检查 Node.js 版本 (>= 20)
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "未检测到 Node.js，请先安装 Node.js >= 20.0.0"
}
$nodeVerRaw = (& node -v).Trim()
$nodeMajor = [int]($nodeVerRaw.TrimStart('v').Split('.')[0])
if ($nodeMajor -lt 20) {
  throw "当前 Node.js 版本为 $nodeVerRaw，需要 >= v20.0.0"
}

Write-Host "[OK] Node.js: $nodeVerRaw" -ForegroundColor Green
Write-Host "[OK] 部署包目录: $DeployRoot" -ForegroundColor Green
Write-Host "[OK] 奇安信/Chrome 80+ MV2 扩展目录: $ExtMv2Dir" -ForegroundColor Cyan
Write-Host "[OK] Chrome 116+ MV3 扩展目录:       $ExtMv3Dir" -ForegroundColor Cyan

# 2. 离线校验 mcp-server 语法与依赖
& node --check $McpEntry
if ($LASTEXITCODE -ne 0) {
  throw "MCP 入口语法检查失败"
}

$mcpSnippet = @{
  mcpServers = @{
    "ex-dev-browser" = @{
      command = "node"
      args = @($McpEntry, "--port", [string]$Port)
    }
  }
} | ConvertTo-Json -Depth 6

if (-not $InstallAntigravity) {
  Write-Host ""
  Write-Host "=== 1. 复制以下 MCP 配置到你的 Agent Harness（如 Antigravity / Claude / Cursor） ===" -ForegroundColor Yellow
  Write-Host $mcpSnippet
  Write-Host ""
  Write-Host "=== 2. 复制 Skill 目录到 Harness Skills 目录 ===" -ForegroundColor Yellow
  Write-Host "源目录: $SkillSrc"
  Write-Host "Antigravity 目标示例: $AntigravityConfigDir\skills\ex-dev-browser"
  Write-Host ""
  Write-Host "提示：如需一键自动写入 Antigravity 配置并安装 Skill（自动备份原配置），请运行：" -ForegroundColor Cyan
  Write-Host "  powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -InstallAntigravity -Port $Port"
  exit 0
}

# 3. 安全安装到 Antigravity (~/.gemini/config)
New-Item -ItemType Directory -Force -Path $AntigravityConfigDir | Out-Null
$mcpConfigPath = Join-Path $AntigravityConfigDir "mcp_config.json"
$skillsDest = Join-Path $AntigravityConfigDir "skills\ex-dev-browser"

if (Test-Path $mcpConfigPath) {
  $ts = Get-Date -Format "yyyyMMdd-HHmmss"
  $backupPath = "$mcpConfigPath.bak-$ts"
  Copy-Item -Path $mcpConfigPath -Destination $backupPath -Force
  Write-Host "[OK] 已备份原 mcp_config.json -> $backupPath" -ForegroundColor Green
  $cfg = Get-Content -Path $mcpConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
} else {
  $cfg = [PSCustomObject]@{}
}

if (-not $cfg.PSObject.Properties["mcpServers"]) {
  $cfg | Add-Member -MemberType NoteProperty -Name "mcpServers" -Value ([PSCustomObject]@{})
}

$entryObj = [PSCustomObject]@{
  command = "node"
  args = @($McpEntry, "--port", [string]$Port)
}

if ($cfg.mcpServers.PSObject.Properties["ex-dev-browser"]) {
  $cfg.mcpServers."ex-dev-browser" = $entryObj
} else {
  $cfg.mcpServers | Add-Member -MemberType NoteProperty -Name "ex-dev-browser" -Value $entryObj
}

$jsonOut = $cfg | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText($mcpConfigPath, $jsonOut + "`n", (New-Object System.Text.UTF8Encoding($false)))
Write-Host "[OK] 已写入 MCP 配置: $mcpConfigPath" -ForegroundColor Green

if (Test-Path $skillsDest) {
  Remove-Item -Path $skillsDest -Recurse -Force
}
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $skillsDest) | Out-Null
Copy-Item -Path $SkillSrc -Destination $skillsDest -Recurse -Force
Write-Host "[OK] 已安装 Skill: $skillsDest" -ForegroundColor Green

Write-Host ""
Write-Host "安装完成！下一步：" -ForegroundColor Yellow
Write-Host "  1. 在奇安信浏览器打开 se://extensions/（或 Chrome 打开 chrome://extensions/），开启开发者模式并加载:"
Write-Host "     - 奇安信 (MV2): $ExtMv2Dir"
Write-Host "     - Chrome (MV3): $ExtMv3Dir"
Write-Host "  2. 重启/重载 Antigravity，确认扩展角标变为绿色 ON 即可使用全部 23 个 browser_* 工具与 ex-dev-browser Skill。"
