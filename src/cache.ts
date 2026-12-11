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
  /**
   * Running fetches. `cancelled` is set by clear()/clearPrefix(), so a fetch started before a mutation never
   * repopulates the cache afterwards (also when only one tenant's partition was cleared).
   */
  private inflight = new Map<string, { promise: Promise<unknown>; cancelled: boolean }>();
  private hits = 0;
  private misses = 0;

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

    let pending = this.inflight.get(key)?.promise as Promise<T> | undefined;
    if (!pending) {
      this.misses++;
      const flight = { promise: undefined as unknown as Promise<unknown>, cancelled: false };
      pending = fetcher()
        .then((value) => {
          if (!flight.cancelled) {
            this.inflight.delete(key);
            if (shouldCache(value)) {
              this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs });
              this.evict();
            }
          }
          return value;
        })
        .catch((err) => {
          if (!flight.cancelled) this.inflight.delete(key);
          throw err;
        });
      flight.promise = pending;
      this.inflight.set(key, flight);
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
    for (const [key, flight] of [...this.inflight]) {
      if (key.startsWith(prefix)) {
        flight.cancelled = true;
        this.inflight.delete(key);
      }
    }
  }

  clear(): void {
    for (const flight of this.inflight.values()) flight.cancelled = true;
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

/**
 * Clear every partition (all principals) of one tenant. Used after repository mutations in HTTP or
 * multi-tenant mode: the change is visible to every user of that tenant, but not to other tenants.
 */
export function clearTenantCache(tenantId: string): void {
  if (!tenantId || tenantId.includes(":")) throw new Error("clearTenantCache requires a tenant id.");
  const prefix = `${tenantId}:`;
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
