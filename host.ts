// Machine Resources host entry: runs in the daemon worker on the sampled
// machine and reads live CPU / RAM / swap / disk figures there.
import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { homedir, totalmem, freemem, cpus, hostname } from "node:os";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./lib/contract";
import { createPortScanCache } from "./lib/port-cache";
import { discoverRepoPortsWithMeta, forceKillRepoPort } from "./lib/ports";
import {
  cpuPercents,
  meminfoUsage,
  statfsUsage,
  swapUsage,
  vmStatUsedBytes,
  type CoreTimes,
} from "./lib/sample";

/** Short in-call window when there is no usable previous snapshot. */
const BOOTSTRAP_WINDOW_MS = 250;
/** Ignore stale snapshots (worker restarts, long gaps between polls). */
const MIN_WINDOW_MS = 200;

interface CpuSnapshot {
  cores: CoreTimes[];
  at: number;
}

let lastSnapshot: CpuSnapshot | null = null;
const portCache = createPortScanCache(discoverRepoPortsWithMeta);

const snapshotCpus = (): CpuSnapshot => ({
  cores: cpus().map(({ times }) => times),
  at: Date.now(),
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function sampleCpu(): Promise<number[]> {
  const now = snapshotCpus();
  const prev = lastSnapshot;
  lastSnapshot = now;
  if (prev && now.at - prev.at >= MIN_WINDOW_MS) {
    return cpuPercents(prev.cores, now.cores);
  }
  await sleep(BOOTSTRAP_WINDOW_MS);
  const second = snapshotCpus();
  lastSnapshot = second;
  return cpuPercents(now.cores, second.cores);
}

async function sampleMemory(): Promise<{
  ram: { used: number; total: number };
  swap: { used: number; total: number };
}> {
  if (process.platform === "linux") {
    return meminfoUsage(await readFile("/proc/meminfo", "utf8"));
  }
  if (process.platform === "darwin") {
    const [vmStat, swapUsageOut] = await Promise.all([
      run("vm_stat", []),
      run("sysctl", ["vm.swapusage"]),
    ]);
    const total = totalmem();
    return {
      ram: { used: Math.min(total, vmStatUsedBytes(vmStat)), total },
      swap: swapUsage(swapUsageOut),
    };
  }
  // Other platforms: RAM only from os totals, no swap source.
  const total = totalmem();
  return { ram: { used: total - freemem(), total }, swap: { used: 0, total: 0 } };
}

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 5000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    sample: async ({ diskPath, repoPath }) => {
      const [cores, memory, disk, ports] = await Promise.all([
        sampleCpu(),
        sampleMemory(),
        statfs(diskPath ?? homedir()).then((stats) =>
          statfsUsage({
            blocks: Number(stats.blocks),
            bfree: Number(stats.bfree),
            bsize: Number(stats.bsize),
          }),
        ),
        portCache.discover(repoPath ?? diskPath),
      ]);
      return {
        hostname: hostname(),
        platform: process.platform,
        cores,
        ...memory,
        disk,
        ports,
      };
    },
    killPort: async ({ port, repoPath }) => {
      portCache.invalidate(repoPath);
      try {
        return await forceKillRepoPort({ port, repoPath });
      } finally {
        portCache.invalidate(repoPath);
      }
    },
  },
  dispose: async () => {
    lastSnapshot = null;
    portCache.dispose();
  },
});
