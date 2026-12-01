// Pure metric math shared by the host entry and its tests: no IO here.
import type { Usage } from "./contract";

export interface CoreTimes {
  user: number;
  nice: number;
  sys: number;
  idle: number;
  irq: number;
}

const clampPercent = (value: number) => Math.min(100, Math.max(0, value));

/**
 * Per-core busy percent between two os.cpus() snapshots. nice counts as idle;
 * cores only present in one snapshot are dropped.
 */
export function cpuPercents(prev: CoreTimes[], next: CoreTimes[]): number[] {
  const count = Math.min(prev.length, next.length);
  const percents: number[] = [];
  for (let i = 0; i < count; i++) {
    const a = prev[i];
    const b = next[i];
    const idle = b.idle + b.nice - (a.idle + a.nice);
    const total =
      b.user + b.nice + b.sys + b.idle + b.irq -
      (a.user + a.nice + a.sys + a.idle + a.irq);
    percents.push(
      total <= 0 ? 0 : Math.round(clampPercent((1 - idle / total) * 100) * 10) / 10,
    );
  }
  return percents;
}

const meminfoField = (text: string, field: string): number => {
  const match = text.match(new RegExp(`^${field}:\\s+(\\d+) kB$`, "m"));
  if (!match) throw new Error(`/proc/meminfo has no ${field}`);
  return Number(match[1]) * 1024;
};

/** Linux RAM and swap from /proc/meminfo; used RAM counts against MemAvailable. */
export function meminfoUsage(text: string): { ram: Usage; swap: Usage } {
  const total = meminfoField(text, "MemTotal");
  const available = meminfoField(text, "MemAvailable");
  const swapTotal = meminfoField(text, "SwapTotal");
  const swapFree = meminfoField(text, "SwapFree");
  return {
    ram: { used: total - available, total },
    swap: { used: swapTotal - swapFree, total: swapTotal },
  };
}

const vmStatPages = (text: string, field: string): number => {
  const match = text.match(new RegExp(`^${field}:\\s+(\\d+)\\.?$`, "m"));
  return match ? Number(match[1]) : 0;
};

/**
 * macOS used RAM bytes from `vm_stat`, the Activity Monitor definition:
 * active + wired + compressor pages.
 */
export function vmStatUsedBytes(text: string): number {
  const pageSize = Number(text.match(/page size of (\d+) bytes/)?.[1] ?? 0);
  if (!pageSize) throw new Error("vm_stat output has no page size");
  const pages =
    vmStatPages(text, "Pages active") +
    vmStatPages(text, "Pages wired down") +
    vmStatPages(text, "Pages occupied by compressor");
  return pages * pageSize;
}

const sysctlBytes = (text: string, field: string): number => {
  const match = text.match(new RegExp(`${field}\\s*=\\s*([\\d.]+)([KMG])?`));
  if (!match) throw new Error(`vm.swapusage has no ${field}`);
  const scale = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[match[2] ?? ""] ?? 1;
  return Number(match[1]) * scale;
};

/** macOS swap from `sysctl vm.swapusage`. */
export function swapUsage(text: string): Usage {
  const total = sysctlBytes(text, "total");
  return { used: sysctlBytes(text, "used"), total };
}

/** Filesystem bytes from statfs fields. */
export function statfsUsage(fs: { blocks: number; bfree: number; bsize: number }): Usage {
  return {
    used: (fs.blocks - fs.bfree) * fs.bsize,
    total: fs.blocks * fs.bsize,
  };
}
