import { NextResponse } from 'next/server';
import { fetchAggregatedNewsAndFlash } from '@/lib/rssFetcher';
import { autoCorrectAllNews } from '@/lib/selfHealingEngine';
import { formatBeijingTime } from '@/lib/timeUtils';
import { readKvEnvelope, writeKvEnvelope } from '@/lib/kvCache';
import { FlashBrief, NewsItem } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const runtime = 'edge';

interface CachedNewsPayload {
  news: NewsItem[];
  flashBriefs: FlashBrief[];
}

const NEWS_KV_KEY = 'news_latest_v1';
const NEWS_KV_MAX_AGE_MS = 3 * 60 * 1000; // 接受 3 分钟内 Cron 预热的 KV 快照

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const force = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';

    // 1. 非强制刷新时优先读取 Cloudflare Cron Worker 预热的 KV（<50ms 零超时直出）
    if (!force) {
      const kvHit = await readKvEnvelope<CachedNewsPayload>(NEWS_KV_KEY, NEWS_KV_MAX_AGE_MS);
      if (kvHit?.data?.news?.length) {
        return NextResponse.json(
          {
            success: true,
            data: {
              news: kvHit.data.news,
              flashBriefs: kvHit.data.flashBriefs || [],
              updatedAt: kvHit.updatedAtBJ || formatBeijingTime(new Date(kvHit.updatedAtMs)),
              fetchedAtIso: kvHit.updatedAtIso,
              cacheSource: 'kv',
            },
          },
          {
            headers: {
              'Cache-Control': 'public, max-age=10, s-maxage=20, stale-while-revalidate=40',
              'Content-Type': 'application/json; charset=utf-8',
            },
          }
        );
      }
    }

    // 2. 单次全量聚合（彻底消除原先连续两次抓全网的 Bug）
    const { news: rawNews, flashBriefs: rawFlashBriefs } = await fetchAggregatedNewsAndFlash(force);
    const { news, flashBriefs } = autoCorrectAllNews(rawNews, rawFlashBriefs);
    const updatedAtBJ = formatBeijingTime(new Date());

    // 若绑定了 KV，同步回写最新快照供后续请求秒出（通过 ctx.waitUntil 保障可靠落盘）
    if (news.length > 0) {
      await writeKvEnvelope<CachedNewsPayload>(NEWS_KV_KEY, { news, flashBriefs }, updatedAtBJ, 900);
    }

    const cacheControl = force
      ? 'no-cache, no-store, must-revalidate'
      : 'public, max-age=10, s-maxage=20, stale-while-revalidate=40';

    return NextResponse.json(
      {
        success: true,
        data: {
          news,
          flashBriefs,
          updatedAt: updatedAtBJ,
          fetchedAtIso: new Date().toISOString(),
          cacheSource: 'live',
        },
      },
      {
        headers: {
          'Cache-Control': cacheControl,
          'Content-Type': 'application/json; charset=utf-8',
        },
      }
    );
  } catch (error) {
    console.error('API /api/news error:', error);
    return NextResponse.json(
      { success: false, error: '获取最新实时新闻失败' },
      { status: 500 }
    );
  }
}
