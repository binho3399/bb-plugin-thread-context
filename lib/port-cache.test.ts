import { describe, expect, it, vi } from "vitest";
import type { RepoPort } from "./contract";
import {
  createPortScanCache,
  STALE_PORTS_GRACE_MS,
  type PortScanResult,
} from "./port-cache";

function makePort(port: number, pid = 1000 + port): RepoPort {
  return {
    port,
    pid,
    pids: [pid],
    processName: "vite",
    command: `node vite --port ${port}`,
    addresses: ["127.0.0.1"],
    orphaned: false,
    matchedBy: "cwd",
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createPortScanCache", () => {
  it("returns empty immediately for null, undefined, or empty repoPath", async () => {
    const scanner = vi.fn(async () => ({ ports: [makePort(3000)], scanFailed: false }));
    const cache = createPortScanCache(scanner);

    await expect(cache.discover(null)).resolves.toEqual([]);
    await expect(cache.discover(undefined)).resolves.toEqual([]);
    await expect(cache.discover("")).resolves.toEqual([]);
    expect(scanner).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent in-flight scans for the same repo while keeping other repos independent", async () => {
    const scanA = deferred<PortScanResult>();
    const scanB = deferred<PortScanResult>();
    const scanner = vi.fn((repoPath: string) =>
      repoPath === "/repo/a" ? scanA.promise : scanB.promise,
    );
    const cache = createPortScanCache(scanner);

    const pA1 = cache.discover("/repo/a");
    const pA2 = cache.discover("/repo/a");
    const pB1 = cache.discover("/repo/b");

    expect(pA1).toBe(pA2);
    expect(pA1).not.toBe(pB1);
    expect(scanner).toHaveBeenCalledTimes(2);

    const portA = makePort(3000);
    const portB = makePort(5173);
    scanA.resolve({ ports: [portA], scanFailed: false });
    scanB.resolve({ ports: [portB], scanFailed: false });

    await expect(pA1).resolves.toEqual([portA]);
    await expect(pA2).resolves.toEqual([portA]);
    await expect(pB1).resolves.toEqual([portB]);

    // Once settled, a subsequent discover starts a fresh scan.
    const nextScan = deferred<PortScanResult>();
    scanner.mockReturnValueOnce(nextScan.promise);
    const pA3 = cache.discover("/repo/a");
    expect(scanner).toHaveBeenCalledTimes(3);
    nextScan.resolve({ ports: [], scanFailed: false });
    await expect(pA3).resolves.toEqual([]);
  });

  it("falls back to last-known-good ports within STALE_PORTS_GRACE_MS on scanFailed or rejection, and expires after grace", async () => {
    let clock = 10_000;
    const port3000 = makePort(3000);
    const scanner = vi
      .fn<(repoPath: string) => Promise<PortScanResult>>()
      .mockResolvedValueOnce({ ports: [port3000], scanFailed: false })
      .mockResolvedValueOnce({ ports: [], scanFailed: true })
      .mockRejectedValueOnce(new Error("lsof timed out"))
      .mockResolvedValueOnce({ ports: [], scanFailed: true })
      .mockRejectedValueOnce(new Error("still timing out"));

    const cache = createPortScanCache(scanner, { now: () => clock });

    // Initial good scan caches port 3000 at t=10_000.
    await expect(cache.discover("/repo/a")).resolves.toEqual([port3000]);
    expect(cache.readFreshCachedPorts("/repo/a", clock)).toEqual([port3000]);

    // Within grace window: scanFailed returns cached port.
    clock += STALE_PORTS_GRACE_MS - 1_000;
    await expect(cache.discover("/repo/a")).resolves.toEqual([port3000]);

    // At exact boundary of grace window: rejection still returns cached port.
    clock = 10_000 + STALE_PORTS_GRACE_MS;
    await expect(cache.discover("/repo/a")).resolves.toEqual([port3000]);

    // Past grace window: scanFailed expires cache and returns scan result ([]).
    clock = 10_000 + STALE_PORTS_GRACE_MS + 1;
    await expect(cache.discover("/repo/a")).resolves.toEqual([]);
    expect(cache.getCachedRepoCount()).toBe(0);

    // Past grace window: rejection returns [].
    await expect(cache.discover("/repo/a")).resolves.toEqual([]);
  });

  it("prevents pre-kill in-flight scan from repopulating cache or blocking post-kill scan after invalidate(repoPath)", async () => {
    let clock = 1_000;
    const preKillScan = deferred<PortScanResult>();
    const postKillScan = deferred<PortScanResult>();
    const scanner = vi
      .fn<(repoPath: string) => Promise<PortScanResult>>()
      .mockReturnValueOnce(preKillScan.promise)
      .mockReturnValueOnce(postKillScan.promise);

    const cache = createPortScanCache(scanner, { now: () => clock });

    // 1. Pre-kill scan starts.
    const preKillPromise = cache.discover("/repo/a");
    expect(scanner).toHaveBeenCalledTimes(1);
    expect(cache.getEpoch("/repo/a")).toBe(0);

    // 2. killPort invalidates /repo/a while pre-kill scan is still in flight.
    cache.invalidate("/repo/a");
    expect(cache.getEpoch("/repo/a")).toBe(1);

    // 3. Post-kill scan starts immediately — must NOT join stale pre-kill promise.
    const postKillPromise = cache.discover("/repo/a");
    expect(postKillPromise).not.toBe(preKillPromise);
    expect(scanner).toHaveBeenCalledTimes(2);

    // 4. Post-kill scan resolves with empty ports and updates cache.
    clock += 50;
    postKillScan.resolve({ ports: [], scanFailed: false });
    await expect(postKillPromise).resolves.toEqual([]);
    expect(cache.readFreshCachedPorts("/repo/a", clock)).toEqual([]);

    // 5. Late pre-kill scan resolves with stale port 3000 — MUST NOT overwrite cache.
    clock += 50;
    const stalePort = makePort(3000);
    preKillScan.resolve({ ports: [stalePort], scanFailed: false });
    await expect(preKillPromise).resolves.toEqual([stalePort]);

    // Cache still reflects the post-kill empty state, not stale port 3000.
    expect(cache.readFreshCachedPorts("/repo/a", clock)).toEqual([]);

    // A transient scan failure after this falls back to [] (never stale port 3000).
    scanner.mockResolvedValueOnce({ ports: [], scanFailed: true });
    await expect(cache.discover("/repo/a")).resolves.toEqual([]);
  });

  it("does not clear post-kill in-flight entry when an invalidated pre-kill scan settles first", async () => {
    const preKillScan = deferred<PortScanResult>();
    const postKillScan = deferred<PortScanResult>();
    const scanner = vi
      .fn<(repoPath: string) => Promise<PortScanResult>>()
      .mockReturnValueOnce(preKillScan.promise)
      .mockReturnValueOnce(postKillScan.promise);

    const cache = createPortScanCache(scanner);

    const preKillPromise = cache.discover("/repo/a");
    cache.invalidate("/repo/a");
    const postKillPromise = cache.discover("/repo/a");

    // Pre-kill settles FIRST (before post-kill settles).
    preKillScan.resolve({ ports: [makePort(3000)], scanFailed: false });
    await preKillPromise;

    // Stale pre-kill scan must NOT have written to cache.
    expect(cache.readFreshCachedPorts("/repo/a")).toBeNull();

    // Another caller during post-kill scan still joins postKillPromise (single-flight intact).
    const joinedPostKill = cache.discover("/repo/a");
    expect(joinedPostKill).toBe(postKillPromise);
    expect(scanner).toHaveBeenCalledTimes(2);

    const freshPort = makePort(4000);
    postKillScan.resolve({ ports: [freshPort], scanFailed: false });
    await expect(joinedPostKill).resolves.toEqual([freshPort]);
    expect(cache.readFreshCachedPorts("/repo/a")).toEqual([freshPort]);
  });

  it("invalidates all repos safely when invalidate(null) is called", async () => {
    const scanA = deferred<PortScanResult>();
    const scanB = deferred<PortScanResult>();
    const scanner = vi.fn((repoPath: string) =>
      repoPath === "/repo/a" ? scanA.promise : scanB.promise,
    );
    const cache = createPortScanCache(scanner);

    // Seed /repo/b in cache first.
    const pB = cache.discover("/repo/b");
    scanB.resolve({ ports: [makePort(5173)], scanFailed: false });
    await pB;
    expect(cache.getCachedRepoCount()).toBe(1);

    // Start in-flight scan on /repo/a, then invalidate(null).
    const pA = cache.discover("/repo/a");
    cache.invalidate(null);

    // Cached /repo/b is gone immediately.
    expect(cache.getCachedRepoCount()).toBe(0);
    expect(cache.readFreshCachedPorts("/repo/b")).toBeNull();

    // New scan on /repo/a does not join pre-invalidation promise.
    const postScanA = deferred<PortScanResult>();
    scanner.mockReturnValueOnce(postScanA.promise);
    const pA2 = cache.discover("/repo/a");
    expect(pA2).not.toBe(pA);

    // Late pre-invalidation scan on /repo/a must not repopulate cache.
    scanA.resolve({ ports: [makePort(3000)], scanFailed: false });
    await pA;
    expect(cache.readFreshCachedPorts("/repo/a")).toBeNull();

    // Post-invalidation scan populates cache normally.
    postScanA.resolve({ ports: [], scanFailed: false });
    await pA2;
    expect(cache.readFreshCachedPorts("/repo/a")).toEqual([]);
  });

  it("enforces bounded eviction and prunes expired entries in lastGoodPortsByRepo", async () => {
    let clock = 1_000;
    const scanner = vi.fn(async (repoPath: string) => ({
      ports: [makePort(3000 + Number(repoPath.split("/").pop()))],
      scanFailed: false,
    }));

    const cache = createPortScanCache(scanner, {
      maxEntries: 3,
      staleGraceMs: 5_000,
      now: () => clock,
    });

    await cache.discover("/repo/1");
    clock += 100;
    await cache.discover("/repo/2");
    clock += 100;
    await cache.discover("/repo/3");
    expect(cache.getCachedRepoCount()).toBe(3);

    // Refresh /repo/1 so /repo/2 becomes the oldest entry.
    clock += 100;
    await cache.discover("/repo/1");
    expect(cache.getCachedRepoCount()).toBe(3);

    // Inserting /repo/4 evicts /repo/2 (oldest).
    clock += 100;
    await cache.discover("/repo/4");
    expect(cache.getCachedRepoCount()).toBe(3);
    expect(cache.readFreshCachedPorts("/repo/2", clock)).toBeNull();
    expect(cache.readFreshCachedPorts("/repo/3", clock)).toHaveLength(1);
    expect(cache.readFreshCachedPorts("/repo/1", clock)).toHaveLength(1);
    expect(cache.readFreshCachedPorts("/repo/4", clock)).toHaveLength(1);

    // Advance past staleGraceMs and insert /repo/5: expired entries are pruned too.
    clock += 6_000;
    await cache.discover("/repo/5");
    expect(cache.getCachedRepoCount()).toBe(1);
    expect(cache.readFreshCachedPorts("/repo/5", clock)).toHaveLength(1);
  });

  it("clears all state on dispose and ignores late-settling pre-dispose scans", async () => {
    const scanA = deferred<PortScanResult>();
    const scanner = vi.fn(() => scanA.promise);
    const cache = createPortScanCache(scanner);

    const pending = cache.discover("/repo/a");
    cache.invalidate("/repo/b");
    expect(cache.getEpoch("/repo/b")).toBe(1);

    cache.dispose();
    expect(cache.getEpoch("/repo/b")).toBe(0);
    expect(cache.getCachedRepoCount()).toBe(0);

    scanA.resolve({ ports: [makePort(3000)], scanFailed: false });
    await pending;
    expect(cache.getCachedRepoCount()).toBe(0);
    expect(cache.readFreshCachedPorts("/repo/a")).toBeNull();
  });
});
