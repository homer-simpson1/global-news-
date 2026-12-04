import { NextRequest, NextResponse } from 'next/server';
import { fetchVerifiedMarketQuotes } from '@/lib/quotesVerifier';
import { formatBeijingTime } from '@/lib/timeUtils';
import { readKvEnvelope, writeKvEnvelope } from '@/lib/kvCache';
import { MarketQuote, QuotesVerificationSummary } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const runtime = 'edge';

interface CachedQuotesPayload {
  quotes: MarketQuote[];
  verificationSummary: QuotesVerificationSummary;
}

const QUOTES_KV_KEY = 'quotes_latest_v1';
const QUOTES_KV_MAX_AGE_MS = 90 * 1000; // 接受 90 秒内 Cron 预热的 KV 行情快照

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const force = searchParams.get('force') === 'true';

    if (!force) {
      const kvHit = await readKvEnvelope<CachedQuotesPayload>(QUOTES_KV_KEY, QUOTES_KV_MAX_AGE_MS);
      if (kvHit?.data?.quotes?.length) {
        return NextResponse.json(
          {
            success: true,
            data: {
              quotes: kvHit.data.quotes,
              verificationSummary: kvHit.data.verificationSummary,
              updatedAt: kvHit.updatedAtBJ || formatBeijingTime(new Date(kvHit.updatedAtMs)),
              fetchedAtIso: kvHit.updatedAtIso,
              cacheSource: 'kv',
            },
          },
          {
            headers: {
              'Cache-Control': 'public, max-age=5, s-maxage=10, stale-while-revalidate=20',
              'Content-Type': 'application/json; charset=utf-8',
            },
          }
        );
      }
    }

    const { quotes, verificationSummary } = await fetchVerifiedMarketQuotes(force);
    const updatedAtBJ = formatBeijingTime(new Date());

    if (quotes.length > 0 && verificationSummary.passedCount >= 6) {
      await writeKvEnvelope<CachedQuotesPayload>(
        QUOTES_KV_KEY,
        { quotes, verificationSummary },
        updatedAtBJ,
        300
      );
    }

    const cacheControl = force
      ? 'no-cache, no-store, must-revalidate'
      : 'public, max-age=5, s-maxage=10, stale-while-revalidate=20';

    return NextResponse.json(
      {
        success: true,
        data: {
          quotes,
          verificationSummary,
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
    console.error('API /api/ticker error:', error);
    return NextResponse.json(
      { success: false, error: '获取行情失败' },
      { status: 500 }
    );
  }
}
