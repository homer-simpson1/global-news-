/**
 * Global Intelligence Terminal · Edge Cron Prewarmer & 08:00 BJ Precision Discord Dispatcher
 *
 * 定时任务 (wrangler.toml [triggers]):
 *   1. "* * * * *"     -> 每 1 分钟预热行情 (quotes_latest_v1)；偶数分钟每 2 分钟预热新闻 (news_latest_v1)
 *   2. "58 23 * * *"   -> 每日北京时间 07:58 精准触发 GitHub Actions workflow_dispatch (08:00 准点推 Discord)
 *   3. "15 0 * * *"    -> 每日北京时间 08:15 幂等兜底巡检（若 08:00 已成功推送则跳过，否则立即补发）
 */

const BJ_OFFSET_MS = 8 * 3600 * 1000;
const NEWS_KV_KEY = 'news_latest_v1';
const QUOTES_KV_KEY = 'quotes_latest_v1';
const TELEMETRY_KV_KEY = 'cron_telemetry_v1';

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
    hm: `${String(bj.getUTCHours()).padStart(2, '0')}:${String(bj.getUTCMinutes()).padStart(2, '0')}`,
    hms: `${String(bj.getUTCHours()).padStart(2, '0')}:${String(bj.getUTCMinutes()).padStart(2, '0')}:${String(bj.getUTCSeconds()).padStart(2, '0')}`,
  };
}

async function prewarmQuotes(env) {
  const baseUrl = (env.SITE_BASE_URL || 'https://global-news-8lp.pages.dev').replace(/\/$/, '');
  const t0 = Date.now();
  const res = await fetch(`${baseUrl}/api/ticker?force=true&_cron=${t0}`, {
    headers: { 'User-Agent': 'GlobalNews-CronWorker/2.0', 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`ticker HTTP ${res.status}`);
  const json = await res.json();
  const quotes = json?.data?.quotes;
  const verificationSummary = json?.data?.verificationSummary;
  if (!Array.isArray(quotes) || quotes.length === 0) {
    throw new Error('ticker returned empty quotes');
  }
  const bj = getBeijingParts();
  if (env.INTEL_KV) {
    await env.INTEL_KV.put(
      QUOTES_KV_KEY,
      JSON.stringify({
        updatedAtIso: new Date().toISOString(),
        updatedAtMs: Date.now(),
        updatedAtBJ: bj.hm,
        data: { quotes, verificationSummary },
      }),
      { expirationTtl: 300 }
    );
  }
  return { ok: true, count: quotes.length, passRate: verificationSummary?.passRate, ms: Date.now() - t0 };
}

async function prewarmNews(env) {
  const baseUrl = (env.SITE_BASE_URL || 'https://global-news-8lp.pages.dev').replace(/\/$/, '');
  const t0 = Date.now();
  const res = await fetch(`${baseUrl}/api/news?force=true&_cron=${t0}`, {
    headers: { 'User-Agent': 'GlobalNews-CronWorker/2.0', 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error(`news HTTP ${res.status}`);
  const json = await res.json();
  const news = json?.data?.news;
  const flashBriefs = json?.data?.flashBriefs || [];
  if (!Array.isArray(news) || news.length === 0) {
    throw new Error('news returned empty list');
  }
  const bj = getBeijingParts();
  if (env.INTEL_KV) {
    await env.INTEL_KV.put(
      NEWS_KV_KEY,
      JSON.stringify({
        updatedAtIso: new Date().toISOString(),
        updatedAtMs: Date.now(),
        updatedAtBJ: bj.hm,
        data: { news, flashBriefs },
      }),
      { expirationTtl: 900 }
    );
  }
  return { ok: true, newsCount: news.length, flashCount: flashBriefs.length, ms: Date.now() - t0 };
}

async function hasMorningPaperSentToday(env) {
  const repo = env.GITHUB_REPO || 'homer-simpson1/global-news-';
  const headers = {
    'User-Agent': 'GlobalNews-CronWorker/2.0',
    Accept: 'application/vnd.github+json',
  };
  if (env.GH_DISPATCH_TOKEN) {
    headers.Authorization = `Bearer ${env.GH_DISPATCH_TOKEN}`;
  }
  const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/morning_paper.yml/runs?per_page=10`, {
    headers,
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return false;
  const data = await res.json();
  const todayKey = getBeijingParts().dateKey;
  return Boolean(
    data?.workflow_runs?.some((w) => {
      if (w.conclusion !== 'success') return false;
      const finMs = Date.parse(w.updated_at || w.created_at);
      if (isNaN(finMs)) return false;
      const finBj = getBeijingParts(finMs);
      const minOfDay = finBj.hour * 60 + finBj.minute;
      return finBj.dateKey === todayKey && minOfDay >= 7 * 60 + 30 && minOfDay <= 12 * 60;
    })
  );
}

async function dispatchMorningPaperWorkflow(env, { waitFor0800 = true, isBackupCheck = false } = {}) {
  const repo = env.GITHUB_REPO || 'homer-simpson1/global-news-';
  const token = env.GH_DISPATCH_TOKEN;
  if (!token) {
    throw new Error('GH_DISPATCH_TOKEN secret is not configured on Worker');
  }

  if (isBackupCheck) {
    const alreadySent = await hasMorningPaperSentToday(env);
    if (alreadySent) {
      return { dispatched: false, skipped: true, reason: 'already_sent_today' };
    }
  }

  // 发送前先强制刷一遍最新行情与新闻到 KV，确保 07:59 渲染拿到最新数据
  await Promise.allSettled([prewarmQuotes(env), prewarmNews(env)]);

  const res = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/morning_paper.yml/dispatches`,
    {
      method: 'POST',
      headers: {
        'User-Agent': 'GlobalNews-CronWorker/2.0',
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ref: env.GITHUB_BRANCH || 'main',
        inputs: {
          force: 'false',
          wait_for_0800: waitFor0800 ? 'true' : 'false',
        },
      }),
      signal: AbortSignal.timeout(10000),
    }
  );

  if (res.status !== 204 && !res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`GitHub workflow_dispatch HTTP ${res.status}: ${body}`);
  }

  return { dispatched: true, atBJ: getBeijingParts().hms, waitFor0800, isBackupCheck };
}

async function saveTelemetry(env, record) {
  if (!env.INTEL_KV) return;
  try {
    const existing = (await env.INTEL_KV.get(TELEMETRY_KV_KEY, 'json')) || {};
    const merged = {
      ...existing,
      ...record,
      lastCronAtBJ: `${getBeijingParts().dateKey} ${getBeijingParts().hms}`,
      lastCronAtIso: new Date().toISOString(),
    };
    await env.INTEL_KV.put(TELEMETRY_KV_KEY, JSON.stringify(merged), { expirationTtl: 86400 * 7 });
  } catch {}
}

export default {
  async scheduled(event, env, ctx) {
    const cron = event.cron || '';
    const bj = getBeijingParts(event.scheduledTime || Date.now());
    const report = { cron, bjTime: `${bj.dateKey} ${bj.hms}` };

    const work = (async () => {
      try {
        if (cron === '58 23 * * *') {
          report.morningPaperPrimary = await dispatchMorningPaperWorkflow(env, {
            waitFor0800: true,
            isBackupCheck: false,
          });
        } else if (cron === '15 0 * * *') {
          report.morningPaperBackup = await dispatchMorningPaperWorkflow(env, {
            waitFor0800: false,
            isBackupCheck: true,
          });
        } else {
          // 每分钟刷行情；每 2 分钟刷新闻
          const tasks = [
            prewarmQuotes(env)
              .then((r) => {
                report.quotes = r;
                report.quotesError = null;
              })
              .catch((e) => {
                report.quotesError = e.message;
              }),
          ];
          if (bj.minute % 2 === 0) {
            tasks.push(
              prewarmNews(env)
                .then((r) => {
                  report.news = r;
                  report.newsError = null;
                })
                .catch((e) => {
                  report.newsError = e.message;
                })
            );
          }
          await Promise.allSettled(tasks);
        }
      } catch (err) {
        report.error = err.message;
      }
      await saveTelemetry(env, report);
    })();

    ctx.waitUntil(work);
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health' || url.pathname === '/') {
      const telemetry = env.INTEL_KV ? await env.INTEL_KV.get(TELEMETRY_KV_KEY, 'json') : null;
      const quotesEnv = env.INTEL_KV ? await env.INTEL_KV.get(QUOTES_KV_KEY, 'json') : null;
      const newsEnv = env.INTEL_KV ? await env.INTEL_KV.get(NEWS_KV_KEY, 'json') : null;
      const now = Date.now();
      return Response.json({
        service: 'global-news-intel-cron',
        status: 'ok',
        nowBJ: `${getBeijingParts(now).dateKey} ${getBeijingParts(now).hms}`,
        kvBound: Boolean(env.INTEL_KV),
        quotesAgeSec: quotesEnv?.updatedAtMs ? Math.round((now - quotesEnv.updatedAtMs) / 1000) : null,
        newsAgeSec: newsEnv?.updatedAtMs ? Math.round((now - newsEnv.updatedAtMs) / 1000) : null,
        telemetry,
      });
    }

    // 鉴权手动调试接口（需匹配 ADMIN_TOKEN）
    const authToken = url.searchParams.get('token') || request.headers.get('x-admin-token');
    if (!env.ADMIN_TOKEN || authToken !== env.ADMIN_TOKEN) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (url.pathname === '/prewarm') {
      const [q, n] = await Promise.allSettled([prewarmQuotes(env), prewarmNews(env)]);
      return Response.json({
        quotes: q.status === 'fulfilled' ? q.value : { error: q.reason?.message },
        news: n.status === 'fulfilled' ? n.value : { error: n.reason?.message },
      });
    }

    if (url.pathname === '/dispatch-morning-paper') {
      const result = await dispatchMorningPaperWorkflow(env, {
        waitFor0800: url.searchParams.get('wait') === 'true',
        isBackupCheck: false,
      });
      return Response.json({ ok: true, result });
    }

    return Response.json({ error: 'Not Found' }, { status: 404 });
  },
};
