import { MarketQuote, QuoteVerificationDetail, QuotesVerificationSummary } from './types';
import { SEED_MARKET_QUOTES } from '@/data/seedData';
import { formatBeijingTime } from './timeUtils';

let cachedVerifiedQuotes: MarketQuote[] | null = null;
let cachedSummary: QuotesVerificationSummary | null = null;
let lastFetchTime = 0;
let inFlightQuotes: Promise<{
  quotes: MarketQuote[];
  verificationSummary: QuotesVerificationSummary;
}> | null = null;
const QUOTES_TTL_MS = 15 * 1000; // 15 秒热缓存，0 Token 毫秒级静默刷新

export function getCachedVerifiedQuotesSnapshot(): MarketQuote[] {
  return cachedVerifiedQuotes && cachedVerifiedQuotes.length > 0
    ? cachedVerifiedQuotes
    : SEED_MARKET_QUOTES;
}

interface RawSourceItem {
  price: number;
  changePercent?: number;
  changeVal?: number; // 用于 US10Y 精确基点 (bps) 计算
  timeStr?: string;
}

export async function fetchVerifiedMarketQuotes(force = false): Promise<{
  quotes: MarketQuote[];
  verificationSummary: QuotesVerificationSummary;
}> {
  const now = Date.now();
  if (!force && cachedVerifiedQuotes && cachedSummary && now - lastFetchTime < QUOTES_TTL_MS) {
    return {
      quotes: cachedVerifiedQuotes,
      verificationSummary: cachedSummary,
    };
  }

  if (inFlightQuotes) {
    return inFlightQuotes;
  }

  inFlightQuotes = (async () => {
    try {
      return await fetchVerifiedMarketQuotesInternal();
    } finally {
      inFlightQuotes = null;
    }
  })();

  return inFlightQuotes;
}

async function fetchVerifiedMarketQuotesInternal(): Promise<{
  quotes: MarketQuote[];
  verificationSummary: QuotesVerificationSummary;
}> {
  const now = Date.now();
  const defaultHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    Accept: '*/*',
  };

  // 通道 A: 新浪全球金融（剔除停更 int_nikkei，期货 hf_NK 仅作极端兜底）
  const sinaSymbols = [
    'gb_inx',
    'gb_ndx',
    'gb_ixic',
    'gb_sox',
    'gb_dji',
    'int_hangseng',
    'hf_NK',
    'hf_CL',
    'hf_OIL',
    'hf_GC',
    'fx_susdjpy',
    'fx_susdcnh',
  ];

  // 通道 B: 腾讯财经（仅保留美股独立交叉源与日元；彻底剔除 15 分钟延迟 hkHSI、在岸 whUSDCNY 及与新浪同源的 hf_* 镜像）
  const tencentSymbols = ['usINX', 'usNDX', 'usIXIC', 'usDJI', 'whUSDJPY'];

  // 通道 C: 东方财富国际行情中心（全 13 标的现货/主力连续直连，含 251.SOX / 100.NDX100 / 100.NDX / 101.GC00Y / 112.B00Y）
  const eastSecids =
    '100.SPX,100.NDX100,100.NDX,251.SOX,100.DJIA,171.US10Y,100.N225,100.HSI,102.CL00Y,112.B00Y,101.GC00Y,119.USDJPY,133.USDCNH';

  // 通道 D: CNBC 全球官方直连（单请求 13 标的海外权威基准，Cloudflare Edge 海外节点毫秒直达）
  const cnbcSymbols =
    'US10Y|.SPX|.NDX|.IXIC|.SOX|.DJI|.N225|.HSI|@CL.1|@LCO.1|@GC.1|JPY=|CNH=';

  const [cnbcRes, eastRes, sinaRes, tencentRes] = await Promise.allSettled([
    fetch(
      `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${encodeURIComponent(cnbcSymbols)}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json`,
      {
        headers: defaultHeaders,
        signal: AbortSignal.timeout(3500),
      }
    )
      .then(async (r) => (r.ok ? await r.json() : null))
      .catch(() => null),

    fetch(
      `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=${eastSecids}&fields=f1,f2,f3,f4,f12,f13,f14`,
      {
        headers: { ...defaultHeaders, Referer: 'https://quote.eastmoney.com/' },
        signal: AbortSignal.timeout(4500),
      }
    )
      .then(async (r) => (r.ok ? await r.json() : null))
      .catch(() => null),

    fetch(`https://hq.sinajs.cn/list=${sinaSymbols.join(',')}`, {
      headers: { ...defaultHeaders, Referer: 'https://finance.sina.com.cn' },
      signal: AbortSignal.timeout(3500),
    })
      .then(async (r) => (r.ok ? await r.text() : ''))
      .catch(() => ''),

    fetch(`https://qt.gtimg.cn/q=${tencentSymbols.join(',')}`, {
      headers: { ...defaultHeaders, Referer: 'https://finance.qq.com' },
      signal: AbortSignal.timeout(3500),
    })
      .then(async (r) => (r.ok ? await r.text() : ''))
      .catch(() => ''),
  ]);

  const cnbcData = cnbcRes.status === 'fulfilled' ? cnbcRes.value : null;
  const eastData = eastRes.status === 'fulfilled' ? eastRes.value : null;
  const sinaText = sinaRes.status === 'fulfilled' ? sinaRes.value : '';
  const tencentText = tencentRes.status === 'fulfilled' ? tencentRes.value : '';

  // 0. 解析通道 D：CNBC 全球金融终端（全 13 标的海外权威源）
  const cnbc: Record<string, RawSourceItem> = {};
  const cnbcMap: Record<string, string> = {
    US10Y: 'US10Y',
    '.SPX': 'SPX',
    '.NDX': 'NDX',
    '.IXIC': 'IXIC',
    '.SOX': 'SOX',
    '.DJI': 'DJI',
    '.N225': 'N225',
    '.HSI': 'HSI',
    '@CL.1': 'CL',
    '@LCO.1': 'BRENT',
    '@GC.1': 'GC',
    'JPY=': 'USDJPY',
    'CNH=': 'USDCNH',
  };
  const cnbcList = cnbcData?.FormattedQuoteResult?.FormattedQuote;
  if (Array.isArray(cnbcList)) {
    for (const q of cnbcList) {
      const targetKey = cnbcMap[q?.symbol];
      if (!targetKey) continue;
      const lastNum = parseFloat(String(q.last || '').replace(/[^0-9.-]/g, ''));
      const chgPctNum = parseFloat(String(q.change_pct || '').replace(/[^0-9.-]/g, ''));
      const chgValNum = parseFloat(String(q.change || '').replace(/[^0-9.-]/g, ''));
      if (!isNaN(lastNum) && lastNum > 0) {
        cnbc[targetKey] = {
          price: lastNum,
          changePercent: isNaN(chgPctNum) ? 0 : chgPctNum,
          changeVal: isNaN(chgValNum) ? undefined : chgValNum,
          timeStr: q.last_time || undefined,
        };
      }
    }
  }

  // 1. 解析通道 C：东方财富（全 13 标的实时现货/交易所主连）
  const east: Record<string, RawSourceItem> = {};
  if (eastData?.data?.diff && Array.isArray(eastData.data.diff)) {
    eastData.data.diff.forEach((i: any) => {
      if (typeof i.f2 !== 'number' || i.f2 <= 0) return;
      const item: RawSourceItem = {
        price: i.f2,
        changePercent: typeof i.f3 === 'number' ? i.f3 : 0,
        changeVal: typeof i.f4 === 'number' ? i.f4 : undefined,
      };
      if (i.f12 === 'SPX') east['SPX'] = item;
      if (i.f12 === 'NDX100') east['NDX'] = item;
      if (i.f12 === 'NDX') east['IXIC'] = item; // 东财 100.NDX 实为纳斯达克综合指数
      if (i.f12 === 'SOX') east['SOX'] = item;
      if (i.f12 === 'DJIA') east['DJI'] = item;
      if (i.f12 === 'US10Y') east['US10Y'] = item;
      if (i.f12 === 'N225') east['N225'] = item;
      if (i.f12 === 'HSI') east['HSI'] = item;
      if (i.f12 === 'CL00Y') east['CL'] = item;
      if (i.f12 === 'B00Y') east['BRENT'] = item;
      if (i.f12 === 'GC00Y') east['GC'] = item;
      if (i.f12 === 'USDJPY') east['USDJPY'] = item;
      if (i.f12 === 'USDCNH') east['USDCNH'] = item;
    });
  }

  // 2. 解析通道 A：新浪财经
  const sina: Record<string, RawSourceItem> = {};
  let sinaNikkeiFutures: RawSourceItem | null = null;
  if (sinaText) {
    const parseSina = (sym: string): string[] | null => {
      const m = sinaText.match(new RegExp(`hq_str_${sym}="([^"]+)"`));
      return m ? m[1].split(',') : null;
    };

    const inx = parseSina('gb_inx');
    if (inx && parseFloat(inx[1]) > 0) sina['SPX'] = { price: parseFloat(inx[1]), changePercent: parseFloat(inx[2]) };

    const ndx = parseSina('gb_ndx');
    if (ndx && parseFloat(ndx[1]) > 0) sina['NDX'] = { price: parseFloat(ndx[1]), changePercent: parseFloat(ndx[2]) };

    const ixic = parseSina('gb_ixic');
    if (ixic && parseFloat(ixic[1]) > 0) sina['IXIC'] = { price: parseFloat(ixic[1]), changePercent: parseFloat(ixic[2]) };

    const sox = parseSina('gb_sox');
    if (sox && parseFloat(sox[1]) > 0) sina['SOX'] = { price: parseFloat(sox[1]), changePercent: parseFloat(sox[2]) };

    const dji = parseSina('gb_dji');
    if (dji && parseFloat(dji[1]) > 0) sina['DJI'] = { price: parseFloat(dji[1]), changePercent: parseFloat(dji[2]) };

    // 恒生指数：拦截新浪 int_hangseng 盘中偶发返回昨收且涨跌归零 (0.00 / 0.00) 的脏包
    const hsi = parseSina('int_hangseng');
    if (hsi && parseFloat(hsi[1]) > 0) {
      const p = parseFloat(hsi[1]);
      const chgVal = parseFloat(hsi[2] || '0');
      const chgPct = parseFloat(hsi[3] || '0');
      const eastHasActiveHsiMove = east['HSI'] && Math.abs(east['HSI'].changePercent || 0) >= 0.03;
      const isStaleZeroGlitch = chgVal === 0 && chgPct === 0 && eastHasActiveHsiMove;
      if (!isStaleZeroGlitch) {
        sina['HSI'] = { price: p, changePercent: isNaN(chgPct) ? 0 : chgPct };
      }
    }

    // 日经225主力期货仅作两现货源均不可用时的应急备份，杜绝常规期现混用与硬编码 -1.70
    const nikkei = parseSina('hf_NK');
    if (nikkei && parseFloat(nikkei[0]) > 0) {
      const p = parseFloat(nikkei[0]);
      const lastClose = parseFloat(nikkei[7]);
      const chg = lastClose > 0 ? ((p - lastClose) / lastClose) * 100 : 0;
      sinaNikkeiFutures = { price: p, changePercent: parseFloat(chg.toFixed(2)) };
    }

    const cl = parseSina('hf_CL');
    if (cl && parseFloat(cl[0]) > 0) {
      const p = parseFloat(cl[0]);
      const lastClose = parseFloat(cl[7]);
      const chg = lastClose > 0 ? ((p - lastClose) / lastClose) * 100 : 0;
      sina['CL'] = { price: p, changePercent: parseFloat(chg.toFixed(2)) };
    }

    const brent = parseSina('hf_OIL');
    if (brent && parseFloat(brent[0]) > 0) {
      const p = parseFloat(brent[0]);
      const lastClose = parseFloat(brent[7]);
      const chg = lastClose > 0 ? ((p - lastClose) / lastClose) * 100 : 0;
      sina['BRENT'] = { price: p, changePercent: parseFloat(chg.toFixed(2)) };
    }

    const gc = parseSina('hf_GC');
    if (gc && parseFloat(gc[0]) > 0) {
      const p = parseFloat(gc[0]);
      const lastClose = parseFloat(gc[7]);
      const chg = lastClose > 0 ? ((p - lastClose) / lastClose) * 100 : 0;
      sina['GC'] = { price: p, changePercent: parseFloat(chg.toFixed(2)) };
    }

    const jpy = parseSina('fx_susdjpy');
    if (jpy) {
      const p = parseFloat(jpy[8]) > 0 ? parseFloat(jpy[8]) : parseFloat(jpy[1]);
      if (p > 0) sina['USDJPY'] = { price: p, changePercent: parseFloat(jpy[10] || '0') };
    }

    const cnh = parseSina('fx_susdcnh');
    if (cnh) {
      let p = parseFloat(cnh[8]);
      if (isNaN(p) || p <= 0) {
        const bid = parseFloat(cnh[1]);
        const ask = parseFloat(cnh[2]);
        p = bid > 0 && ask > 0 ? (bid + ask) / 2 : bid;
      }
      if (p > 0) {
        sina['USDCNH'] = { price: p, changePercent: parseFloat(cnh[10] || '0') };
      }
    }
  }

  // 3. 解析通道 B：腾讯财经（纯美股独立源 + 日元）
  const tencent: Record<string, RawSourceItem> = {};
  if (tencentText) {
    tencentText.split(';\n').forEach((l) => {
      const parts = l.split('="');
      if (parts.length < 2) return;
      const key = parts[0].trim();
      const content = parts[1].replace(/"$/, '');
      const fields = content.split('~');
      if (key === 'v_usINX' && parseFloat(fields[3]) > 0) tencent['SPX'] = { price: parseFloat(fields[3]), changePercent: parseFloat(fields[32]) };
      if (key === 'v_usNDX' && parseFloat(fields[3]) > 0) tencent['NDX'] = { price: parseFloat(fields[3]), changePercent: parseFloat(fields[32]) };
      if (key === 'v_usIXIC' && parseFloat(fields[3]) > 0) tencent['IXIC'] = { price: parseFloat(fields[3]), changePercent: parseFloat(fields[32]) };
      if (key === 'v_usDJI' && parseFloat(fields[3]) > 0) tencent['DJI'] = { price: parseFloat(fields[3]), changePercent: parseFloat(fields[32]) };
      if (key === 'v_whUSDJPY' && parseFloat(fields[3]) > 0) tencent['USDJPY'] = { price: parseFloat(fields[3]), changePercent: parseFloat(fields[13]) };
    });
  }

  // 4. 定义 13 大全球核心行情标的结构
  const TARGET_SPECS: {
    key: string;
    symbol: string;
    name: string;
    category: 'US' | 'ASIA' | 'BOND_FX';
    prefix?: string;
    suffix?: string;
    decimals?: number;
    specialNote?: string;
    preferredOrder: ('CNBC' | 'EastMoney' | 'Sina' | 'Tencent')[];
  }[] = [
    {
      key: 'SPX',
      symbol: '标普500',
      name: '美股标普500',
      category: 'US',
      decimals: 2,
      specialNote: '标普500主板指数（CNBC / 东财 / 新浪 / 腾讯异构互验）',
      preferredOrder: ['CNBC', 'Sina', 'EastMoney', 'Tencent'],
    },
    {
      key: 'NDX',
      symbol: '纳斯达克100',
      name: '纳斯达克100指数',
      category: 'US',
      decimals: 2,
      specialNote: '严格区分纳斯达克100 (NDX) 与纳斯达克综合指数 (IXIC)',
      preferredOrder: ['CNBC', 'Sina', 'EastMoney', 'Tencent'],
    },
    {
      key: 'IXIC',
      symbol: '纳斯达克综合',
      name: '纳斯达克综合指数',
      category: 'US',
      decimals: 2,
      specialNote: '纳斯达克全市场综合指数 (IXIC)',
      preferredOrder: ['CNBC', 'Sina', 'EastMoney', 'Tencent'],
    },
    {
      key: 'SOX',
      symbol: '费城半导体',
      name: '费城半导体指数',
      category: 'US',
      decimals: 2,
      specialNote: '全球算力与半导体风向标（CNBC .SOX + 东财 251.SOX + 新浪）',
      preferredOrder: ['CNBC', 'EastMoney', 'Sina'],
    },
    {
      key: 'DJI',
      symbol: '道琼斯',
      name: '道琼斯工业指数',
      category: 'US',
      decimals: 2,
      specialNote: '美国蓝筹30工业指数',
      preferredOrder: ['CNBC', 'Sina', 'EastMoney', 'Tencent'],
    },
    {
      key: 'US10Y',
      symbol: '美债10年期',
      name: '美国10年期国债收益率',
      category: 'BOND_FX',
      suffix: '%',
      decimals: 3,
      specialNote: '以 CNBC Tradeweb 纽约官方昨收为基准，涨跌以基点 (bps) 计量',
      preferredOrder: ['CNBC', 'EastMoney'],
    },
    {
      key: 'N225',
      symbol: '日经225',
      name: '日本日经225指数',
      category: 'ASIA',
      decimals: 2,
      specialNote: '现货对现货交叉核验（东财 100.N225 + CNBC .N225），消除期现基差偏差',
      preferredOrder: ['EastMoney', 'CNBC'],
    },
    {
      key: 'HSI',
      symbol: '恒生指数',
      name: '香港恒生指数',
      category: 'ASIA',
      decimals: 2,
      specialNote: '东财 100.HSI 实时现货主源 + 新浪/CNBC 交叉核验（剔除15分钟延迟源）',
      preferredOrder: ['EastMoney', 'Sina', 'CNBC'],
    },
    {
      key: 'CL',
      symbol: 'WTI美油',
      name: 'WTI原油连续',
      category: 'BOND_FX',
      prefix: '$',
      suffix: '/桶',
      decimals: 2,
      specialNote: 'NYMEX 轻质低硫原油主力连续 (@CL.1 / 102.CL00Y)',
      preferredOrder: ['CNBC', 'EastMoney', 'Sina'],
    },
    {
      key: 'BRENT',
      symbol: '布伦特原油',
      name: '布伦特原油连续',
      category: 'BOND_FX',
      prefix: '$',
      suffix: '/桶',
      decimals: 2,
      specialNote: 'ICE 布伦特原油主力连续 (@LCO.1 / 112.B00Y)',
      preferredOrder: ['CNBC', 'EastMoney', 'Sina'],
    },
    {
      key: 'GC',
      symbol: '国际黄金',
      name: 'COMEX期金',
      category: 'BOND_FX',
      prefix: '$',
      suffix: '/盎司',
      decimals: 2,
      specialNote: 'COMEX 黄金主力连续合约 (@GC.1 / 101.GC00Y)',
      preferredOrder: ['CNBC', 'EastMoney', 'Sina'],
    },
    {
      key: 'USDJPY',
      symbol: '美元兑日元',
      name: '美元 / 日元',
      category: 'BOND_FX',
      decimals: 2,
      specialNote: 'CNBC / 东财 / 新浪 / 腾讯 全球外汇实时撮合',
      preferredOrder: ['CNBC', 'EastMoney', 'Sina', 'Tencent'],
    },
    {
      key: 'USDCNH',
      symbol: '离岸人民币',
      name: '美元 / 离岸人民币',
      category: 'BOND_FX',
      decimals: 4,
      specialNote: '纯离岸 CNH 三源核验（CNBC CNH= / 东财 133.USDCNH / 新浪 fx_susdcnh，已剥离在岸 CNY）',
      preferredOrder: ['CNBC', 'EastMoney', 'Sina'],
    },
  ];

  const ASSET_PLAUSIBILITY_BOUNDS: Record<string, [number, number]> = {
    SPX: [4000, 15000],
    NDX: [15000, 50000],
    IXIC: [12000, 45000],
    SOX: [5000, 25000],
    DJI: [30000, 85000],
    US10Y: [1.5, 8.0],
    N225: [30000, 100000],
    HSI: [12000, 45000],
    CL: [25, 250],
    BRENT: [25, 260],
    GC: [2000, 7000],
    USDJPY: [80, 250],
    USDCNH: [5.0, 9.5],
  };

  interface ChannelCandidate {
    tag: 'CNBC' | 'EastMoney' | 'Sina' | 'Tencent';
    name: string;
    price: number;
    change: number;
    changeVal?: number;
  }

  const assembledQuotes: MarketQuote[] = [];
  const verificationDetails: QuoteVerificationDetail[] = [];
  let maxDiff = 0;
  let passedCount = 0;

  for (const spec of TARGET_SPECS) {
    const cItem = cnbc[spec.key];
    const eItem = east[spec.key];
    const sItem = sina[spec.key];
    const tItem = tencent[spec.key];

    const cachedItem = cachedVerifiedQuotes?.find((m) => m.symbol === spec.symbol);
    const seed = SEED_MARKET_QUOTES.find((m) => m.symbol === spec.symbol);
    const benchmarkPrice = cachedItem
      ? parseFloat(cachedItem.price.replace(/[^0-9.]/g, ''))
      : seed
        ? parseFloat(seed.price.replace(/[^0-9.]/g, ''))
        : 100;
    const benchmarkChange = cachedItem
      ? parseFloat(cachedItem.change.replace(/[^0-9.-]/g, ''))
      : seed
        ? parseFloat(seed.change.replace(/[^0-9.-]/g, ''))
        : 0;

    const candidates: ChannelCandidate[] = [];
    if (cItem?.price && cItem.price > 0) {
      candidates.push({
        tag: 'CNBC',
        name: 'CNBC 全球官方通道',
        price: cItem.price,
        change: cItem.changePercent ?? 0,
        changeVal: cItem.changeVal,
      });
    }
    if (eItem?.price && eItem.price > 0) {
      candidates.push({
        tag: 'EastMoney',
        name: '东方财富 (EastMoney)',
        price: eItem.price,
        change: eItem.changePercent ?? 0,
        changeVal: eItem.changeVal,
      });
    }
    if (sItem?.price && sItem.price > 0) {
      candidates.push({
        tag: 'Sina',
        name: '新浪全球金融 (Sina)',
        price: sItem.price,
        change: sItem.changePercent ?? 0,
      });
    }
    if (tItem?.price && tItem.price > 0) {
      candidates.push({
        tag: 'Tencent',
        name: '腾讯财经全球 (Tencent)',
        price: tItem.price,
        change: tItem.changePercent ?? 0,
      });
    }

    // 日经225仅在现货源全挂时应急使用期货，避免常规期现混用
    if (spec.key === 'N225' && candidates.length === 0 && sinaNikkeiFutures) {
      candidates.push({
        tag: 'Sina',
        name: '新浪日经主力期货 (应急备份)',
        price: sinaNikkeiFutures.price,
        change: sinaNikkeiFutures.changePercent ?? 0,
      });
    }

    const bounds = ASSET_PLAUSIBILITY_BOUNDS[spec.key] || [0.01, 1000000];
    const boundedCandidates = candidates.filter((c) => {
      if (c.price < bounds[0] || c.price > bounds[1]) {
        console.warn(`[QuotesVerifier] 熔断越界野值: ${c.name} ${spec.symbol}=${c.price}`);
        return false;
      }
      return true;
    });

    // 多源共识池仲裁
    let validCandidates: ChannelCandidate[] = [];
    if (boundedCandidates.length >= 2) {
      const consensusPool: ChannelCandidate[] = [];
      for (let i = 0; i < boundedCandidates.length; i++) {
        for (let j = i + 1; j < boundedCandidates.length; j++) {
          const c1 = boundedCandidates[i];
          const c2 = boundedCandidates[j];
          const absDiff = Math.abs(c1.price - c2.price);
          const maxP = Math.max(c1.price, c2.price);
          const diffPct = maxP > 0 ? (absDiff / maxP) * 100 : 0;
          const isAgreed = spec.key === 'US10Y' ? absDiff <= 0.15 : diffPct <= 2.5;
          if (isAgreed) {
            if (!consensusPool.includes(c1)) consensusPool.push(c1);
            if (!consensusPool.includes(c2)) consensusPool.push(c2);
          }
        }
      }
      validCandidates = consensusPool.length >= 2 ? consensusPool : boundedCandidates;
    } else {
      validCandidates = boundedCandidates;
    }

    // 按标的专属优先级选定主源与真正独立的交叉源
    let primary: ChannelCandidate | null = null;
    let secondary: ChannelCandidate | null = null;
    let isSingleSourceFallback = false;
    let isAllSourcesOffline = false;

    if (validCandidates.length === 0) {
      isAllSourcesOffline = true;
      isSingleSourceFallback = true;
      primary = {
        tag: 'EastMoney',
        name: '离线基准回退 (全部实时源不可达)',
        price: benchmarkPrice,
        change: benchmarkChange,
      };
    } else {
      for (const pref of spec.preferredOrder) {
        const hit = validCandidates.find((c) => c.tag === pref);
        if (hit) {
          primary = hit;
          break;
        }
      }
      if (!primary) primary = validCandidates[0];
      secondary = validCandidates.find((c) => c.tag !== primary!.tag) || null;
      isSingleSourceFallback = !secondary;
    }

    const primaryName = primary.name;
    const primaryPriceNum = primary.price;
    const changeVal = primary.change;

    // 彻底消除“自证其真”：单源降级时严禁用本机缓存自己对比自己伪造 0.000% PASS
    const crossName = secondary ? secondary.name : isAllSourcesOffline ? '上游离线' : '单源实时直连 (次源暂缺)';
    const crossPriceNum = secondary ? secondary.price : null;

    const absDiff = crossPriceNum !== null ? Math.abs(primaryPriceNum - crossPriceNum) : 0;
    const diffRatio =
      crossPriceNum !== null && primaryPriceNum > 0
        ? (absDiff / primaryPriceNum) * 100
        : benchmarkPrice > 0
          ? (Math.abs(primaryPriceNum - benchmarkPrice) / benchmarkPrice) * 100
          : 0;

    let tolerance = 0.25;
    let isPass = false;

    if (isAllSourcesOffline) {
      isPass = false;
    } else if (spec.key === 'US10Y') {
      tolerance = 1.5;
      isPass = isSingleSourceFallback ? true : absDiff <= 0.08 || diffRatio <= tolerance;
    } else if (isSingleSourceFallback) {
      tolerance = 5.0; // 单源日内正常波动容差保护（冷启动无热缓存时信任物理区间内的实时主源）
      isPass = cachedItem ? diffRatio <= tolerance : true;
    } else if (spec.key === 'N225') {
      tolerance = 0.85; // 现货/海外15分钟微差容差
      isPass = diffRatio <= tolerance;
    } else if (spec.category === 'BOND_FX') {
      tolerance = 0.50;
      isPass = diffRatio <= tolerance;
    } else {
      isPass = diffRatio <= tolerance;
    }

    if (isPass) {
      passedCount++;
    }
    if (secondary && diffRatio > maxDiff) {
      maxDiff = diffRatio;
    }

    const decimals = spec.decimals ?? 2;
    const formatNum = (num: number) =>
      (spec.prefix || '') +
      num.toLocaleString('en-US', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      }) +
      (spec.suffix || '');

    const formattedPrice = formatNum(primaryPriceNum);

    // 美债 10 年期以国际标准基点 (bps) 展示涨跌，避免“5.101% (+0.49%)”的百分比歧义
    let formattedChange: string;
    let isUp: boolean;
    if (spec.key === 'US10Y' && typeof primary.changeVal === 'number' && !isNaN(primary.changeVal)) {
      const bps = primary.changeVal * 100;
      isUp = bps >= 0;
      formattedChange = `${isUp ? '+' : ''}${bps.toFixed(1)} bps`;
    } else {
      const chgNum = changeVal ?? 0;
      isUp = chgNum >= 0;
      formattedChange = `${isUp ? '+' : ''}${chgNum.toFixed(2)}%`;
    }

    const status: 'PASS' | 'TOLERANCE' | 'WARN' = isAllSourcesOffline
      ? 'WARN'
      : isSingleSourceFallback
        ? 'TOLERANCE'
        : isPass
          ? diffRatio < 0.05
            ? 'PASS'
            : 'TOLERANCE'
          : 'WARN';

    const verifyDetail: QuoteVerificationDetail = {
      symbol: spec.symbol,
      name: spec.name,
      primarySource: primaryName,
      primaryPrice: formattedPrice,
      crossSource: crossName,
      crossPrice: crossPriceNum !== null ? formatNum(crossPriceNum) : '单源直连',
      diffPercent: crossPriceNum !== null ? `${diffRatio.toFixed(3)}%` : '单源',
      diffAbsolute: crossPriceNum !== null ? absDiff.toFixed(decimals) : '—',
      isConsistent: isPass,
      status,
      note: isAllSourcesOffline
        ? '⚠️ 全部上游通道暂不可达，已降级基准展示'
        : isSingleSourceFallback
          ? `${spec.specialNote ? spec.specialNote + ' · ' : ''}当前仅单源实时响应（未伪造交叉一致）`
          : spec.specialNote,
    };

    verificationDetails.push(verifyDetail);

    assembledQuotes.push({
      symbol: spec.symbol,
      name: spec.name,
      price: formattedPrice,
      change: formattedChange,
      isUp,
      category: spec.category,
      verification: verifyDetail,
    });
  }

  const passRate = `${((passedCount / TARGET_SPECS.length) * 100).toFixed(0)}%`;
  const timeStr = formatBeijingTime(new Date(), true);

  const summary: QuotesVerificationSummary = {
    totalCount: TARGET_SPECS.length,
    passedCount,
    passRate,
    maxDiffPercent: `${maxDiff.toFixed(3)}%`,
    channels: [
      'CNBC 全球官方通道',
      '东方财富国际 (EastMoney)',
      '新浪全球金融 (Sina)',
      '腾讯财经 (Tencent)',
    ],
    verifiedAt: timeStr,
    tokenCost: 0,
    items: verificationDetails,
  };

  // 仅当至少有一半以上标的在线成功抓取时写入内存热缓存，防止离线脏快照污染后续请求
  if (passedCount >= Math.ceil(TARGET_SPECS.length / 2)) {
    cachedVerifiedQuotes = assembledQuotes;
    cachedSummary = summary;
    lastFetchTime = now;
  }

  return {
    quotes: assembledQuotes,
    verificationSummary: summary,
  };
}
