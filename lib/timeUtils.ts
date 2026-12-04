/**
 * 时间差计算与时效性辅助工具（统一使用 Asia/Shanghai UTC+8 基准，彻底修复 Cloudflare Edge UTC 时区 8 小时错位）
 */

const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;

export function getBeijingNowParts(nowMs = Date.now()): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const bj = new Date(nowMs + BJ_OFFSET_MS);
  return {
    year: bj.getUTCFullYear(),
    month: bj.getUTCMonth() + 1,
    day: bj.getUTCDate(),
    hour: bj.getUTCHours(),
    minute: bj.getUTCMinutes(),
    second: bj.getUTCSeconds(),
  };
}

export function formatBeijingTime(date: Date = new Date(), withSeconds = false): string {
  const p = getBeijingNowParts(date.getTime());
  const hh = String(p.hour).padStart(2, '0');
  const mm = String(p.minute).padStart(2, '0');
  if (!withSeconds) return `${hh}:${mm}`;
  const ss = String(p.second).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function getTimeDiffHours(dateStr: string): number {
  if (!dateStr) return 999;
  const str = dateStr.trim();

  // 1. 相对时间处理
  if (str.includes('刚刚') || str.includes('秒前') || str.includes('分钟前')) {
    return 0.25;
  }
  const hourMatch = str.match(/(\d+)\s*小时前/);
  if (hourMatch) {
    return parseFloat(hourMatch[1]);
  }
  const dayMatch = str.match(/(\d+)\s*天前/);
  if (dayMatch) {
    return parseFloat(dayMatch[1]) * 24;
  }

  const nowMs = Date.now();
  const bjNow = getBeijingNowParts(nowMs);

  // 2. 中文格式解析：例如 "12月4日 10:04" 或 "2026年12月4日 10:04"（一律按北京时间 UTC+8 解析！）
  const cnMatch = str.match(/(?:(\d{4})年)?\s*(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2}):(\d{1,2}))?/);
  if (cnMatch) {
    let year = cnMatch[1] ? parseInt(cnMatch[1], 10) : bjNow.year;
    const month = parseInt(cnMatch[2], 10) - 1;
    const day = parseInt(cnMatch[3], 10);
    const hour = cnMatch[4] !== undefined ? parseInt(cnMatch[4], 10) : 0;
    const minute = cnMatch[5] !== undefined ? parseInt(cnMatch[5], 10) : 0;

    // 跨年兼容：若未标年份且解析出在未来 30 天以上（例如 1 月 1 日读到 12 月 31 日），自动回退一年
    let targetUtcMs = Date.UTC(year, month, day, hour, minute) - BJ_OFFSET_MS;
    if (!cnMatch[1] && targetUtcMs - nowMs > 30 * 24 * 3600 * 1000) {
      year -= 1;
      targetUtcMs = Date.UTC(year, month, day, hour, minute) - BJ_OFFSET_MS;
    }

    const diffHours = (nowMs - targetUtcMs) / (1000 * 60 * 60);
    return isNaN(diffHours) ? 999 : diffHours;
  }

  // 3. 标准 ISO / RFC 字符串解析
  const parsed = Date.parse(str);
  if (!isNaN(parsed)) {
    const diffHours = (nowMs - parsed) / (1000 * 60 * 60);
    return isNaN(diffHours) ? 999 : diffHours;
  }

  return 999;
}

/**
 * 判断事件是否在 24 小时发布窗口内
 */
export function isWithin24Hours(dateStr: string, timeWindow?: string): boolean {
  if (timeWindow === 'HISTORIC') return false;
  const diff = getTimeDiffHours(dateStr);
  if (diff >= 0 && diff <= 24) return true;
  if (diff < 0 && diff > -2) return true; // 轻微时钟漂移视为最新
  return false;
}

/**
 * 动态计算特大灾害持续追踪天数（基于北京时间自然日历差）
 */
export function calculateTrackedDays(startDateStr?: string): number {
  if (!startDateStr) return 1;
  const bjNow = getBeijingNowParts();
  let startYear = bjNow.year;
  let startMonth = 8;
  let startDay = 26;

  const cnMatch = startDateStr.match(/(?:(\d{4})年)?\s*(\d{1,2})月(\d{1,2})日/);
  if (cnMatch) {
    startYear = cnMatch[1] ? parseInt(cnMatch[1], 10) : bjNow.year;
    startMonth = parseInt(cnMatch[2], 10);
    startDay = parseInt(cnMatch[3], 10);
  } else {
    const isoMatch = startDateStr.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (isoMatch) {
      startYear = parseInt(isoMatch[1], 10);
      startMonth = parseInt(isoMatch[2], 10);
      startDay = parseInt(isoMatch[3], 10);
    }
  }

  const startUtc = Date.UTC(startYear, startMonth - 1, startDay);
  const todayUtc = Date.UTC(bjNow.year, bjNow.month - 1, bjNow.day);

  const diffCalendarDays = Math.round((todayUtc - startUtc) / (1000 * 60 * 60 * 24));
  return Math.max(1, diffCalendarDays + 1);
}


