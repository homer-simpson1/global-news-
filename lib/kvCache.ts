/**
 * Cloudflare KV 边缘预热缓存安全读取适配器
 * - 在 Cloudflare Pages Edge Runtime 且绑定了 INTEL_KV 时毫秒级直出预热数据
 * - 在本地 next dev 或未绑定 KV 时自动静默回退为 null，不影响实时抓取链路
 */

export interface KvEnvelope<T> {
  updatedAtIso: string;
  updatedAtMs: number;
  updatedAtBJ: string;
  data: T;
}

interface KvNamespaceLike {
  get(key: string, type?: 'text' | 'json'): Promise<any>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

function getIntelKv(): KvNamespaceLike | null {
  try {
    // 1. Cloudflare Pages / next-on-pages context (runtime global symbol)
    const sym = Symbol.for('__cloudflare-request-context__');
    const ctx = (globalThis as any)[sym];
    if (ctx?.env?.INTEL_KV && typeof ctx.env.INTEL_KV.get === 'function') {
      return ctx.env.INTEL_KV as KvNamespaceLike;
    }
    // 2. Direct process.env binding (Pages compatibility mode)
    const procEnv = (typeof process !== 'undefined' ? (process as any).env : null);
    if (procEnv?.INTEL_KV && typeof procEnv.INTEL_KV.get === 'function') {
      return procEnv.INTEL_KV as KvNamespaceLike;
    }
  } catch {
    // ignore in non-Cloudflare runtime
  }
  return null;
}

export async function readKvEnvelope<T>(key: string, maxAgeMs: number): Promise<KvEnvelope<T> | null> {
  const kv = getIntelKv();
  if (!kv) return null;
  try {
    const raw = await kv.get(key, 'json');
    if (!raw || typeof raw !== 'object' || !raw.updatedAtMs || !raw.data) {
      return null;
    }
    if (Date.now() - raw.updatedAtMs > maxAgeMs) {
      return null;
    }
    return raw as KvEnvelope<T>;
  } catch {
    return null;
  }
}

export async function writeKvEnvelope<T>(key: string, data: T, updatedAtBJ: string, ttlSeconds = 900): Promise<void> {
  const kv = getIntelKv();
  if (!kv) return;
  try {
    const payload: KvEnvelope<T> = {
      updatedAtIso: new Date().toISOString(),
      updatedAtMs: Date.now(),
      updatedAtBJ,
      data,
    };
    await kv.put(key, JSON.stringify(payload), { expirationTtl: ttlSeconds });
  } catch {
    // non-fatal background cache write
  }
}
