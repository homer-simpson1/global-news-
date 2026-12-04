# Global Intelligence Edge Cron Worker (`global-news-intel-cron`)

负责解决三大线上瓶颈：
1. **行情零延迟预热**：每 1 分钟抓取 `/api/ticker?force=true` 写入 Cloudflare KV (`quotes_latest_v1`)。
2. **新闻高时效预热**：每 2 分钟抓取 `/api/news?force=true` 写入 Cloudflare KV (`news_latest_v1`)，前端访问 `<50ms` 秒出。
3. **Discord 08:00 精准推送**：每日北京时间 `07:58` (`58 23 * * *` UTC) 准点调用 GitHub REST API 触发 `morning_paper.yml` 的 `workflow_dispatch`，彻底绕开 GitHub Actions 免费 `schedule` 3–19 小时的队列延迟；并于 `08:15` (`15 0 * * *` UTC) 做幂等巡检兜底。

## 一键部署步骤

1. 在 GitHub 生成一个 Fine-Grained PAT（仅授予 `homer-simpson1/global-news-` 的 `Actions: Read and write` 权限）。
2. 在 PowerShell 运行：
   ```powershell
   cd D:\GEMINI\global-intelligence-terminal\workers\intel-cron
   .\deploy.ps1
   ```
3. 在 Cloudflare Dashboard -> **Workers & Pages** -> **global-news** -> **Settings** -> **Bindings** 中绑定同名 KV 命名空间 `INTEL_KV`（`/api/news` 与 `/api/ticker` 已内置自动识别，无需改代码）。
4. 访问 `https://global-news-intel-cron.<your-subdomain>.workers.dev/health` 验证预热状态与 KV 刷新秒数。
