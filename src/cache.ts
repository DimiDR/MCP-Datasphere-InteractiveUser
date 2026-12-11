import type { CacheScope } from "./context.js";

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

export type CacheLayerStats = {
  enabled: boolean;
  ttl_ms: number;
  size: number;
  hits: number;
  misses: number;
  keys: string[];
};

export type CacheStats = {
  metadata: CacheLayerStats;
  query: CacheLayerStats;
  cli: CacheLayerStats;
};

export class TtlCache {
  private store = new Map<string, CacheEntry<unknown>>();
  private inflight = new Map<string, Promise<unknown>>();
  private hits = 0;
  private misses = 0;
  /** Bumped on clear() so a fetch started before a mutation never repopulates the cache afterwards. */
  private generation = 0;

  constructor(
    private enabled: boolean,
    private ttlMs: number,
    private maxEntries = 500,
  ) {}

  isEnabled(): boolean {
    return this.enabled;
  }

  getTtlMs(): number {
    return this.ttlMs;
  }

  async getOrFetch<T>(
    key: string,
    fetcher: () => Promise<T>,
    shouldCache: (value: T) => boolean = () => true,
  ): Promise<{ value: T; cache_hit: boolean }> {
    if (!this.enabled) {
      this.misses++;
      return { value: await fetcher(), cache_hit: false };
    }

    const existing = this.store.get(key);
    if (existing && Date.now() < existing.expiresAt) {
      this.hits++;
      return { value: existing.value as T, cache_hit: true };
    }
    if (existing) {
      this.store.delete(key);
    }

    let pending = this.inflight.get(key) as Promise<T> | undefined;
    if (!pending) {
      this.misses++;
      const generation = this.generation;
      pending = fetcher()
        .then((value) => {
          if (generation === this.generation) {
            this.inflight.delete(key);
            if (shouldCache(value)) {
              this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs });
              this.evict();
            }
          }
          return value;
        })
        .catch((err) => {
          if (generation === this.generation) this.inflight.delete(key);
          throw err;
        });
      this.inflight.set(key, pending);
    }

    const value = await pending;
    return { value, cache_hit: false };
  }

  /** Bound memory: drop expired entries, then the oldest ones beyond maxEntries. */
  private evict(): void {
    if (this.store.size <= this.maxEntries) return;
    const now = Date.now();
    for (const [key, entry] of this.store) if (now >= entry.expiresAt) this.store.delete(key);
    for (const key of this.store.keys()) {
      if (this.store.size <= this.maxEntries) break;
      this.store.delete(key);
    }
  }

  /** Drop all entries (and in-flight fetches) whose key starts with `prefix`. */
  clearPrefix(prefix: string): void {
    for (const key of [...this.store.keys()]) if (key.startsWith(prefix)) this.store.delete(key);
    for (const key of [...this.inflight.keys()]) if (key.startsWith(prefix)) this.inflight.delete(key);
  }

  clear(): void {
    this.generation++;
    this.store.clear();
    this.inflight.clear();
    this.hits = 0;
    this.misses = 0;
  }

  stats(): CacheLayerStats {
    const now = Date.now();
    for (const [key, entry] of this.store) {
      if (now >= entry.expiresAt) {
        this.store.delete(key);
      }
    }
    return {
      enabled: this.enabled,
      ttl_ms: this.ttlMs,
      size: this.store.size,
      hits: this.hits,
      misses: this.misses,
      keys: [...this.store.keys()],
    };
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw == null || raw.trim() === "") return fallback;
  return !["0", "false", "no", "off"].includes(raw.trim().toLowerCase());
}

/** Metadata, service documents, catalog lists — longer TTL. */
export const metadataCache = new TtlCache(
  parseBool(process.env.DSP_CACHE_ENABLED, true),
  parsePositiveInt(process.env.DSP_CACHE_TTL_MS, 15 * 60 * 1000),
);

/** OData query responses — shorter TTL (identical queries only). */
export const queryCache = new TtlCache(
  parseBool(process.env.DSP_QUERY_CACHE_ENABLED, true),
  parsePositiveInt(process.env.DSP_QUERY_CACHE_TTL_MS, 2 * 60 * 1000),
);

/** Successful read-only datasphere CLI results (objects list/read, spaces list/read). Cleared on every mutation. */
export const cliCache = new TtlCache(
  parseBool(process.env.DSP_CLI_CACHE_ENABLED, true),
  parsePositiveInt(process.env.DSP_CLI_CACHE_TTL_MS, 5 * 60 * 1000),
  100,
);

/** @deprecated use metadataCache */
export const cache = metadataCache;

/**
 * Without a scope: clear everything (used after mutations, which may change what any user sees).
 * With a scope: clear only that tenant/principal partition (logout, clear_cache of one user).
 */
export function clearCache(scope?: CacheScope): void {
  if (!scope) {
    metadataCache.clear();
    queryCache.clear();
    cliCache.clear();
    return;
  }
  const prefix = `${scopePrefix(scope)}:`;
  metadataCache.clearPrefix(prefix);
  queryCache.clearPrefix(prefix);
  cliCache.clearPrefix(prefix);
}

export function getCacheStats(): CacheStats {
  return {
    metadata: metadataCache.stats(),
    query: queryCache.stats(),
    cli: cliCache.stats(),
  };
}

function scopePrefix(scope: CacheScope): string {
  if (!scope?.tenantId || !scope?.principalHash) throw new Error("cacheKey requires a tenant and principal scope.");
  return `${scope.tenantId}:${scope.principalHash}`;
}

/**
 * Cache keys always start with tenant and principal (type-enforced): Datasphere filters results by the
 * caller's Data Access Controls, so an entry must never be shared across users or tenants.
 */
export function cacheKey(scope: CacheScope, parts: string[]): string {
  return [scopePrefix(scope), ...parts].join(":");
}
