// Single-flight port scan cache with generation-epoch invalidation,
// stale-grace fallback, and bounded eviction. Pure/testable: no OS IO here.
import type { RepoPort } from "./contract";

/** Grace window to retain last-known-good ports if an OS scan fails transiently. */
export const STALE_PORTS_GRACE_MS = 15_000;

/** Maximum number of repos retained in the last-known-good cache. */
export const MAX_CACHED_REPOS = 64;

export interface PortScanResult {
  ports: RepoPort[];
  scanFailed: boolean;
}

export type RepoPortScanner = (repoPath: string) => Promise<PortScanResult>;

export interface PortScanCacheOptions {
  staleGraceMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export interface PortScanCache {
  discover(repoPath: string | null | undefined): Promise<RepoPort[]>;
  readFreshCachedPorts(repoPath: string, timestamp?: number): RepoPort[] | null;
  invalidate(repoPath?: string | null): void;
  invalidateAll(): void;
  dispose(): void;
  getEpoch(repoPath: string): number;
  getCachedRepoCount(): number;
}

interface CachedPortsEntry {
  ports: RepoPort[];
  at: number;
}

export function createPortScanCache(
  scanRepoPorts: RepoPortScanner,
  options: PortScanCacheOptions = {},
): PortScanCache {
  const staleGraceMs = Math.max(0, options.staleGraceMs ?? STALE_PORTS_GRACE_MS);
  const maxEntries = Math.max(0, options.maxEntries ?? MAX_CACHED_REPOS);
  const now = options.now ?? Date.now;

  const inFlightPortScans = new Map<string, Promise<RepoPort[]>>();
  const lastGoodPortsByRepo = new Map<string, CachedPortsEntry>();
  const repoEpochs = new Map<string, number>();
  const activeScans = new Map<string, number>();
  let globalEpoch = 0;

  function getEpoch(repoPath: string): number {
    return repoEpochs.get(repoPath) ?? 0;
  }

  function readFreshCachedPorts(
    repoPath: string,
    timestamp = now(),
  ): RepoPort[] | null {
    const cached = lastGoodPortsByRepo.get(repoPath);
    if (!cached) return null;
    if (timestamp - cached.at > staleGraceMs) {
      lastGoodPortsByRepo.delete(repoPath);
      return null;
    }
    return cached.ports;
  }

  function pruneExpiredCachedPorts(timestamp: number): void {
    for (const [key, entry] of lastGoodPortsByRepo) {
      if (timestamp - entry.at > staleGraceMs) {
        lastGoodPortsByRepo.delete(key);
      }
    }
  }

  function writeCachedPorts(
    repoPath: string,
    ports: RepoPort[],
    timestamp: number,
  ): void {
    pruneExpiredCachedPorts(timestamp);
    lastGoodPortsByRepo.delete(repoPath);
    if (maxEntries === 0) return;
    lastGoodPortsByRepo.set(repoPath, { ports, at: timestamp });
    while (lastGoodPortsByRepo.size > maxEntries) {
      const oldestKey = lastGoodPortsByRepo.keys().next().value;
      if (oldestKey === undefined) break;
      lastGoodPortsByRepo.delete(oldestKey);
    }
  }

  function pruneIdleEpochs(): void {
    if (repoEpochs.size <= maxEntries) return;
    for (const key of repoEpochs.keys()) {
      if (repoEpochs.size <= maxEntries) break;
      if (!activeScans.has(key)) {
        repoEpochs.delete(key);
      }
    }
  }

  function invalidateAll(): void {
    globalEpoch += 1;
    inFlightPortScans.clear();
    lastGoodPortsByRepo.clear();
    repoEpochs.clear();
  }

  function normalizeCacheKey(repoPath: string | null | undefined): string | null {
    if (!repoPath) return null;
    const trimmed = repoPath.trim();
    if (!trimmed) return null;
    const stripped = trimmed.replace(/[\\/]+$/, "");
    return stripped || "/";
  }

  function invalidate(repoPath?: string | null): void {
    const key = normalizeCacheKey(repoPath);
    if (!key) {
      invalidateAll();
      return;
    }
    const nextEpoch = getEpoch(key) + 1;
    repoEpochs.delete(key);
    repoEpochs.set(key, nextEpoch);
    inFlightPortScans.delete(key);
    lastGoodPortsByRepo.delete(key);
    pruneIdleEpochs();
  }

  function dispose(): void {
    globalEpoch += 1;
    inFlightPortScans.clear();
    lastGoodPortsByRepo.clear();
    repoEpochs.clear();
    activeScans.clear();
  }

  function discover(repoPath: string | null | undefined): Promise<RepoPort[]> {
    const key = normalizeCacheKey(repoPath);
    if (!key) return Promise.resolve([]);
    const existing = inFlightPortScans.get(key);
    if (existing) return existing;

    const startGlobalEpoch = globalEpoch;
    const startRepoEpoch = getEpoch(key);
    const isCurrent = () =>
      globalEpoch === startGlobalEpoch && getEpoch(key) === startRepoEpoch;

    activeScans.set(key, (activeScans.get(key) ?? 0) + 1);

    let scanPromise: Promise<PortScanResult>;
    try {
      scanPromise = scanRepoPorts(key);
    } catch (error) {
      scanPromise = Promise.reject(error);
    }

    const scan = scanPromise
      .then(({ ports, scanFailed }) => {
        const timestamp = now();
        if (!scanFailed) {
          if (isCurrent()) {
            writeCachedPorts(key, ports, timestamp);
          }
          return ports;
        }
        return readFreshCachedPorts(key, timestamp) ?? ports;
      })
      .catch(() => readFreshCachedPorts(key, now()) ?? [])
      .finally(() => {
        const remaining = (activeScans.get(key) ?? 1) - 1;
        if (remaining <= 0) {
          activeScans.delete(key);
        } else {
          activeScans.set(key, remaining);
        }
        if (inFlightPortScans.get(key) === scan) {
          inFlightPortScans.delete(key);
        }
        pruneIdleEpochs();
      });

    inFlightPortScans.set(key, scan);
    return scan;
  }

  return {
    discover,
    readFreshCachedPorts,
    invalidate,
    invalidateAll,
    dispose,
    getEpoch,
    getCachedRepoCount: () => lastGoodPortsByRepo.size,
  };
}
