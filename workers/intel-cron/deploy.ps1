# 一键部署 Global Intelligence Edge Cron Worker + INTEL_KV
# 用法: 在 PowerShell 中执行 .\deploy.ps1
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

Write-Host "=== 1. 检查 Wrangler 登录状态 ===" -ForegroundColor Cyan
$wranglerCmd = "npx"
if (Get-Command wrangler -ErrorAction SilentlyContinue) {
  $wranglerCmd = "wrangler"
}

function Invoke-Wrangler {
  param([string[]]$ArgsList)
  if ($wranglerCmd -eq "wrangler") {
    & wrangler @ArgsList
  } else {
    & node "E:\nvm\v24.20.0\node_modules\npm\bin\npx-cli.js" --yes wrangler @ArgsList
  }
}

try {
  Invoke-Wrangler @("whoami")
} catch {
  Write-Host "未登录 Cloudflare，即将打开浏览器完成 OAuth 授权..." -ForegroundColor Yellow
  Invoke-Wrangler @("login")
}

Write-Host "`n=== 2. 创建或复用 INTEL_KV 命名空间 ===" -ForegroundColor Cyan
$tomlPath = Join-Path $PSScriptRoot "wrangler.toml"
$tomlText = Get-Content $tomlPath -Raw
if ($tomlText -notmatch 'id\s*=\s*"[a-f0-9]{32}"') {
  $kvOut = Invoke-Wrangler @("kv", "namespace", "create", "INTEL_KV") | Out-String
  Write-Host $kvOut
  if ($kvOut -match 'id\s*=\s*"([a-f0-9]{32})"') {
    $kvId = $Matches[1]
    $kvBlock = "`n[[kv_namespaces]]`nbinding = `"INTEL_KV`"`nid = `"$kvId`"`n"
    $tomlText = $tomlText -replace '# \[\[kv_namespaces\]\]\r?\n# binding = "INTEL_KV"\r?\n# id = "<YOUR_KV_NAMESPACE_ID>"', $kvBlock.Trim()
    Set-Content -Path $tomlPath -Value $tomlText -Encoding UTF8
    Write-Host "✅ 已将 INTEL_KV ($kvId) 写入 wrangler.toml" -ForegroundColor Green
  } else {
    Write-Host "⚠️ 未自动提取到 KV ID，请手动将上述 id 填入 wrangler.toml" -ForegroundColor Yellow
  }
}

Write-Host "`n=== 3. 配置 GitHub workflow_dispatch PAT (GH_DISPATCH_TOKEN) ===" -ForegroundColor Cyan
Write-Host "请粘贴具备 homer-simpson1/global-news- 仓库 [Actions: Read and write] 权限的 Fine-Grained GitHub PAT：" -ForegroundColor Yellow
Invoke-Wrangler @("secret", "put", "GH_DISPATCH_TOKEN")

Write-Host "`n=== 4. 部署 Cloudflare Cron Worker ===" -ForegroundColor Cyan
Invoke-Wrangler @("deploy")

Write-Host "`n🎉 Cron Worker 部署完成！" -ForegroundColor Green
Write-Host "最后一步（一次性操作）：打开 Cloudflare Dashboard -> Workers & Pages -> global-news -> Settings -> Bindings -> Add -> KV Namespace -> 变量名填 INTEL_KV -> 选择刚才创建的 INTEL_KV 并保存，即可开启全站 <50ms KV 预热直出！" -ForegroundColor Yellow
