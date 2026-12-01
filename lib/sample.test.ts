import { describe, expect, it } from "vitest";
import {
  cpuPercents,
  meminfoUsage,
  statfsUsage,
  swapUsage,
  vmStatUsedBytes,
  type CoreTimes,
} from "./sample";

const times = (over: Partial<CoreTimes> = {}): CoreTimes => ({
  user: 0,
  nice: 0,
  sys: 0,
  idle: 0,
  irq: 0,
  ...over,
});

describe("cpuPercents", () => {
  it("computes busy percent from a delta", () => {
    const prev = [times({ user: 100, idle: 900 })];
    const next = [times({ user: 200, idle: 900 })];
    expect(cpuPercents(prev, next)).toEqual([100]);
  });

  it("counts nice as idle", () => {
    const prev = [times({ user: 0, nice: 0, idle: 0 })];
    const next = [times({ user: 50, nice: 25, idle: 25 })];
    expect(cpuPercents(prev, next)).toEqual([50]);
  });

  it("returns 0 for a non-advancing core and clamps to 100", () => {
    const flat = times({ user: 10, idle: 10 });
    expect(cpuPercents([flat], [flat])).toEqual([0]);
    const prev = [times({ user: 1000, idle: 1000 })];
    const next = [times({ user: 2000, idle: 1000 })];
    expect(cpuPercents(prev, next)).toEqual([100]);
  });

  it("drops cores missing from either snapshot", () => {
    const prev = [times({ idle: 10 }), times({ idle: 10 })];
    const next = [times({ idle: 10 })];
    expect(cpuPercents(prev, next)).toHaveLength(1);
  });
});

describe("meminfoUsage", () => {
  const text = [
    "MemTotal:       32736448 kB",
    "MemFree:         1234567 kB",
    "MemAvailable:   16384000 kB",
    "Buffers:          100000 kB",
    "SwapTotal:       8388608 kB",
    "SwapFree:        4194304 kB",
  ].join("\n");

  it("reads RAM against MemAvailable and swap from totals", () => {
    expect(meminfoUsage(text)).toEqual({
      ram: { used: (32736448 - 16384000) * 1024, total: 32736448 * 1024 },
      swap: { used: (8388608 - 4194304) * 1024, total: 8388608 * 1024 },
    });
  });

  it("throws when a field is missing", () => {
    expect(() => meminfoUsage("MemTotal:       1000 kB\n")).toThrow(/MemAvailable/);
  });
});

describe("vmStatUsedBytes", () => {
  it("sums active, wired and compressor pages", () => {
    const text = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               100000.",
      "Pages active:                             200000.",
      "Pages inactive:                           150000.",
      "Pages speculative:                           500.",
      "Pages wired down:                         100000.",
      "Pages occupied by compressor:              50000.",
    ].join("\n");
    expect(vmStatUsedBytes(text)).toBe((200000 + 100000 + 50000) * 16384);
  });

  it("throws without a page size", () => {
    expect(() => vmStatUsedBytes("Pages active: 1.")).toThrow(/page size/);
  });
});

describe("swapUsage", () => {
  it("parses sysctl vm.swapusage", () => {
    const text = "vm.swapusage: total = 2048.00M  used = 512.50M  free = 1535.50M  (encrypted)";
    expect(swapUsage(text)).toEqual({
      total: 2048 * 1024 ** 2,
      used: 512.5 * 1024 ** 2,
    });
  });
});

describe("statfsUsage", () => {
  it("computes used and total bytes", () => {
    expect(statfsUsage({ blocks: 1000, bfree: 400, bsize: 4096 })).toEqual({
      used: 600 * 4096,
      total: 1000 * 4096,
    });
  });
});
