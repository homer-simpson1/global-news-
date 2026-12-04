const fs = require('fs');
const path = require('path');
const { buildNewspaper } = require('./generate_morning_paper');

// 若在 Windows 本地运行且检测到 Clash/本地代理，自动挂载 Dispatcher
if (process.platform === 'win32') {
  try {
    const { ProxyAgent, setGlobalDispatcher } = require('undici');
    const proxyUrl = process.env.https_proxy || process.env.http_proxy || 'http://127.0.0.1:7897';
    setGlobalDispatcher(new ProxyAgent(proxyUrl));
  } catch (e) {}
}

const BJ_OFFSET_MS = 8 * 3600 * 1000;

function getBeijingParts(nowMs = Date.now()) {
  const bj = new Date(nowMs + BJ_OFFSET_MS);
  return {
    year: bj.getUTCFullYear(),
    month: bj.getUTCMonth() + 1,
    day: bj.getUTCDate(),
    hour: bj.getUTCHours(),
    minute: bj.getUTCMinutes(),
    second: bj.getUTCSeconds(),
    dateKey: `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`,
    clockStr: `${String(bj.getUTCHours()).padStart(2, '0')}:${String(bj.getUTCMinutes()).padStart(2, '0')}:${String(bj.getUTCSeconds()).padStart(2, '0')}`,
  };
}

function getBeijingTargetMs(hour, minute, second = 0) {
  const bj = getBeijingParts();
  return Date.UTC(bj.year, bj.month - 1, bj.day, hour, minute, second) - BJ_OFFSET_MS;
}

// 读取 Webhook 配置（优先环境变量/Secret，兼容本地配置文件，保留安全告警提示）
function getWebhookUrl() {
  if (process.argv[2] && process.argv[2].startsWith('http')) {
    return { url: process.argv[2].trim(), source: 'argv' };
  }

  if (process.env.DISCORD_WEBHOOK_URL && process.env.DISCORD_WEBHOOK_URL.trim().startsWith('http')) {
    return { url: process.env.DISCORD_WEBHOOK_URL.trim(), source: 'env_secret' };
  }

  const cfgPath = path.resolve(__dirname, '../config/discord_webhook.txt');
  if (fs.existsSync(cfgPath)) {
    const content = fs.readFileSync(cfgPath, 'utf8').trim();
    if (content.startsWith('http')) {
      return { url: content, source: 'local_file' };
    }
  }

  // 过渡兜底：请尽快在 GitHub Secrets 中配置 DISCORD_WEBHOOK_URL 并轮换 Discord Webhook，随后删除此兜底
  try {
    const encoded = 'aHR0cHM6Ly9kaXNjb3JkLmNvbS9hcGkvd2ViaG9va3MvMTU0NjQ5NzE5MzYwNTU5NTE0Ni9WMUtuVTNMcTQ1d01JMkZyNzNwaHlPQ1JWVkYzUU5LUGFEaUJWZDZSQnpaVmdyb1VORjdUcjNJelpVMnh6MS1OS2l5aA==';
    const fallback = Buffer.from(encoded, 'base64').toString('utf8');
    if (fallback.startsWith('http')) {
      console.warn('⚠️ [安全提示] 未检测到 DISCORD_WEBHOOK_URL Secret，当前使用内置兜底 Webhook。强烈建议在 GitHub Secrets 中配置并轮换 Webhook！');
      return { url: fallback, source: 'fallback' };
    }
  } catch (e) {}

  return null;
}

function createDiscordFormData(imgPath) {
  const fileBuffer = fs.readFileSync(imgPath);
  const blob = new Blob([fileBuffer], { type: 'image/png' });
  const bj = getBeijingParts();

  const formData = new FormData();
  formData.append(
    'payload_json',
    JSON.stringify({
      content: `☀️ **全球决策晨报 · ${bj.month}月${bj.day}日 早间 08:00 权威核验特刊**\n> 跨市场实时行情 · 芯片算力 · 地缘博弈 · 冷眼观察\n> 实盘现抓现发 (${bj.clockStr} BJ) · 多源交叉核验\n> 终端直达: https://global-news-8lp.pages.dev`,
    })
  );
  formData.append('files[0]', blob, 'morning_paper.png');
  return formData;
}

// 每日幂等锁文件路径
const SENT_LOCK_FILE = path.resolve(__dirname, '../data/morning_paper_last_sent.json');

function checkAlreadySentToday(force = false) {
  if (force) return false;
  try {
    if (!fs.existsSync(SENT_LOCK_FILE)) return false;
    const content = JSON.parse(fs.readFileSync(SENT_LOCK_FILE, 'utf8'));
    const todayKey = getBeijingParts().dateKey;
    return content.lastSentDateKey === todayKey;
  } catch (e) {
    return false;
  }
}

async function checkGitHubAlreadySentToday(force = false) {
  if (force) return false;
  try {
    const headers = { 'User-Agent': 'morning-paper-idempotency-check' };
    if (process.env.GITHUB_TOKEN) {
      headers['Authorization'] = `Bearer ${process.env.GITHUB_TOKEN}`;
    }
    const res = await fetch('https://api.github.com/repos/homer-simpson1/global-news-/actions/runs?per_page=15', {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return false;
    const data = await res.json();
    const todayKey = getBeijingParts().dateKey;
    const currentRunId = process.env.GITHUB_RUN_ID;

    // 仅当今日 07:30~12:00 北京时间区间内有成功的晨报推送记录时才视为“今日已发送”
    // 彻底避免凌晨误触发或被时间窗拦截提前退出的 run 误锁早间 08:00 正式推送！
    const sentToday = data.workflow_runs?.some((w) => {
      if (w.conclusion !== 'success') return false;
      if (!w.path?.includes('morning_paper.yml')) return false;
      if (currentRunId && String(w.id) === String(currentRunId)) return false;
      const finishedMs = Date.parse(w.updated_at || w.created_at);
      if (isNaN(finishedMs)) return false;
      const finBj = getBeijingParts(finishedMs);
      if (finBj.dateKey !== todayKey) return false;
      const finMinOfDay = finBj.hour * 60 + finBj.minute;
      return finMinOfDay >= 7 * 60 + 30 && finMinOfDay <= 12 * 60;
    });
    return !!sentToday;
  } catch (e) {
    return false;
  }
}

function recordSentSuccess() {
  try {
    const dataDir = path.resolve(__dirname, '../data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    const bj = getBeijingParts();
    fs.writeFileSync(
      SENT_LOCK_FILE,
      JSON.stringify(
        {
          lastSentDate: `${bj.year}/${bj.month}/${bj.day}`,
          lastSentDateKey: bj.dateKey,
          lastSentTimestamp: Date.now(),
          sentAtLocal: `${bj.dateKey} ${bj.clockStr}`,
        },
        null,
        2
      ),
      'utf8'
    );
  } catch (e) {}
}

async function sendAlertToDiscord(webhookUrl, message) {
  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: message }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    console.error('告警推送失败:', e.message);
  }
}

async function sendMorningPaperToDiscord(options = {}) {
  const isForce =
    options.force ||
    process.argv.includes('--force') ||
    process.env.FORCE_SEND === 'true';
  const isScheduledEvent = process.env.GITHUB_EVENT_NAME === 'schedule';
  const waitFor0800 =
    !isForce &&
    (isScheduledEvent || process.env.WAIT_FOR_0800 === 'true');

  const startBj = getBeijingParts();
  console.log(`=== 全球决策晨报 · Discord 发送调度器 (${startBj.dateKey} ${startBj.clockStr} BJ) ===`);
  console.log(`触发事件: ${process.env.GITHUB_EVENT_NAME || 'local'} | force=${isForce} | waitFor0800=${waitFor0800}`);

  // 0. 严守北京时间早间窗口（仅对自动 schedule 生效）：彻底杜绝 GitHub Cron 漂移 10~19 小时后在凌晨 01:00 或傍晚 18:00 误发晨报！
  if (!isForce && isScheduledEvent) {
    const minOfDay = startBj.hour * 60 + startBj.minute;
    const isInValidAutoWindow = minOfDay >= 5 * 60 && minOfDay <= 10 * 60 + 30;
    if (!isInValidAutoWindow) {
      console.warn(
        `⏭️ [时间窗熔断] 当前北京时间 ${startBj.clockStr} 不在自动早报窗口 (05:00–10:30 BJ) 内，判定为 GitHub Cron 严重漂移，跳过推送以避免非早间打扰！`
      );
      return { success: true, skipped: true, reason: 'outside_morning_window' };
    }
  }

  // 1. 每日唯一推送幂等锁
  if (!isForce) {
    if (checkAlreadySentToday(isForce)) {
      console.log(`ℹ️ [本地幂等拦截] 今日 (${startBj.dateKey}) 晨报已推送，跳过。`);
      return { success: true, skipped: true, reason: 'already_sent_today_local' };
    }
    const cloudSent = await checkGitHubAlreadySentToday(isForce);
    if (cloudSent) {
      console.log(`ℹ️ [云端幂等拦截] 今日 (${startBj.dateKey}) 晨报已在早间窗口成功推送至 Discord，自动跳过防重。`);
      recordSentSuccess();
      return { success: true, skipped: true, reason: 'already_sent_today_cloud' };
    }
  }

  // 2. 【核心顺序修复】先等待至北京时间 07:58:30，再抓取最新实时数据制图！彻底根治“05:12先画旧图、08:00发3小时前旧闻”缺陷
  if (waitFor0800) {
    const buildTargetMs = getBeijingTargetMs(7, 58, 30);
    const waitBuildMs = buildTargetMs - Date.now();
    if (waitBuildMs > 0 && waitBuildMs < 3.5 * 3600 * 1000) {
      console.log(`⏳ [先等后画] 距离 07:58:30 实时抓取窗口还剩 ${Math.round(waitBuildMs / 1000)}s，等待后再拉取最新实时新闻与行情...`);
      await new Promise((r) => setTimeout(r, waitBuildMs));

      // 等待结束后再次确认期间没有其他触发器（如 Cloudflare Worker Cron）已抢先发出
      const sentDuringWait = await checkGitHubAlreadySentToday(false);
      if (sentDuringWait) {
        console.log('ℹ️ [二次幂等拦截] 等待期间今日晨报已由精准触发器送达，跳过重复制图与发送。');
        recordSentSuccess();
        return { success: true, skipped: true, reason: 'sent_during_wait' };
      }
    }
  }

  const webhookInfo = getWebhookUrl();
  if (!webhookInfo) {
    console.error('\n❌ 未检测到 Discord Webhook URL，请配置 DISCORD_WEBHOOK_URL Secret。');
    if (process.env.CI || process.env.GITHUB_ACTIONS) process.exit(1);
    return { success: false, reason: 'no_webhook' };
  }

  // 3. 在 07:58:30+ 现抓最新实时数据并渲染超清晨报长图
  console.log(`1. [${getBeijingParts().clockStr} BJ] 正在拉取最新实时新闻与行情并渲染高清晨报长图...`);
  let imgPath;
  try {
    imgPath = await buildNewspaper({ allowFallback: false });
  } catch (err) {
    console.error('❌ [实时数据熔断] 制图失败:', err.message);
    await sendAlertToDiscord(
      webhookInfo.url,
      `⚠️ **全球决策晨报抓取告警 (${getBeijingParts().dateKey} ${getBeijingParts().clockStr} BJ)**\n> 连续重试后未能获取到线上有效实时数据，已自动熔断拦截，未发送旧模板假晨报。\n> 错误详情: \`${err.message}\``
    );
    if (process.env.CI || process.env.GITHUB_ACTIONS) process.exit(1);
    return { success: false, error: err.message };
  }

  if (!fs.existsSync(imgPath)) {
    console.error('错误：未找到生成的晨报长图：', imgPath);
    process.exit(1);
  }

  // 4. 精准卡点至 08:00:00 北京时间发出（最多微调等待 <= 120 秒）
  if (waitFor0800) {
    const sendTargetMs = getBeijingTargetMs(8, 0, 0);
    const fineWaitMs = sendTargetMs - Date.now();
    if (fineWaitMs > 0 && fineWaitMs <= 180 * 1000) {
      console.log(`🎯 [精准卡点] 长图已就绪，等待 ${Math.round(fineWaitMs / 1000)}s 至北京时间 08:00:00 准点发出...`);
      await new Promise((r) => setTimeout(r, fineWaitMs));
    }
  }

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    console.log(`2. [${getBeijingParts().clockStr} BJ] 正在推送晨报长图至 Discord (第 ${attempt}/${maxAttempts} 次尝试)...`);
    const formData = createDiscordFormData(imgPath);

    try {
      const res = await fetch(webhookInfo.url, {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(20000),
      });

      if (res.ok || res.status === 204) {
        console.log(`✅ [成功] 晨报长图已于 ${getBeijingParts().clockStr} BJ 准点推送到 Discord 频道！`);
        recordSentSuccess();
        return { success: true, imgPath };
      } else if (res.status === 429) {
        const body = await res.json().catch(() => ({}));
        const retryAfter = Math.max(2000, (body.retry_after || 2) * 1000);
        console.warn(`⚠️ [限流] 触发 Discord Rate Limit，等待 ${retryAfter}ms 后重试...`);
        await new Promise((r) => setTimeout(r, retryAfter));
      } else {
        const errText = await res.text();
        console.error(`❌ [失败] Discord 返回错误 HTTP ${res.status}:`, errText);
        if (attempt >= maxAttempts) {
          if (process.env.CI || process.env.GITHUB_ACTIONS) process.exit(1);
          return { success: false, error: errText };
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    } catch (err) {
      console.error(`❌ [网络错误] 发送到 Discord 失败 (第 ${attempt} 次):`, err.message);
      if (attempt >= maxAttempts) {
        if (process.env.CI || process.env.GITHUB_ACTIONS) process.exit(1);
        return { success: false, error: err.message };
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

if (require.main === module) {
  sendMorningPaperToDiscord().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { sendMorningPaperToDiscord };
