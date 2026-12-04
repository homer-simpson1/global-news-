/**
 * Cloudflare KV 边缘预热缓存安全读取适配器
 * - 在 Cloudflare Pages Edge Runtime 且绑定了 INTEL_KV 时毫秒级直出预热数据
 * - 写入时自动挂载 ctx.waitUntil()，避免响应返回后 Worker 立即取消未完成的 KV put
 * - 在本地 next dev 或未绑定 KV 时自动静默回退为 null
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

interface CfRuntimeContext {
  kv: KvNamespaceLike | null;
  waitUntil?: (promise: Promise<any>) => void;
}

function getCfContext(): CfRuntimeContext {
  try {
    const sym = Symbol.for('__cloudflare-request-context__');
    const cfCtx = (globalThis as any)[sym];
    if (cfCtx?.env?.INTEL_KV && typeof cfCtx.env.INTEL_KV.get === 'function') {
      const waitUntil =
        typeof cfCtx?.ctx?.waitUntil === 'function'
          ? (p: Promise<any>) => cfCtx.ctx.waitUntil(p)
          : undefined;
      return { kv: cfCtx.env.INTEL_KV as KvNamespaceLike, waitUntil };
    }
    const procEnv = typeof process !== 'undefined' ? (process as any).env : null;
    if (procEnv?.INTEL_KV && typeof procEnv.INTEL_KV.get === 'function') {
      return { kv: procEnv.INTEL_KV as KvNamespaceLike };
    }
  } catch {
    // ignore outside Cloudflare Edge runtime
  }
  return { kv: null };
}

export async function readKvEnvelope<T>(key: string, maxAgeMs: number): Promise<KvEnvelope<T> | null> {
  const { kv } = getCfContext();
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

export async function writeKvEnvelope<T>(
  key: string,
  data: T,
  updatedAtBJ: string,
  ttlSeconds = 900
): Promise<void> {
  const { kv, waitUntil } = getCfContext();
  if (!kv) return;
  const payload: KvEnvelope<T> = {
    updatedAtIso: new Date().toISOString(),
    updatedAtMs: Date.now(),
    updatedAtBJ,
    data,
  };
  const putPromise = kv
    .put(key, JSON.stringify(payload), { expirationTtl: ttlSeconds })
    .catch(() => {});

  if (waitUntil) {
    waitUntil(putPromise);
  } else {
    await putPromise;
  }
}
