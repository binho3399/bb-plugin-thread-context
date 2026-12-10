import { describe, expect, it } from "vitest";
import type { RepoPort } from "./contract";
import {
  PORT_PREVIEW_LIMIT,
  formatKillButtonTitle,
  formatPortTooltip,
  formatStopAllButtonTitle,
  getVisiblePorts,
  isPortKilling,
  summarizeKillFailures,
} from "./ports-ui";

const makePort = (over: Partial<RepoPort> = {}): RepoPort => ({
  port: 3000,
  pid: 1234,
  pids: [1234],
  processName: "vite",
  command: "node /repo/node_modules/.bin/vite --port 3000",
  addresses: ["127.0.0.1"],
  orphaned: false,
  matchedBy: "cwd",
  ...over,
});

describe("PORT_PREVIEW_LIMIT", () => {
  it("defaults to 3 ports before collapsing", () => {
    expect(PORT_PREVIEW_LIMIT).toBe(3);
  });
});

describe("getVisiblePorts", () => {
  it("returns empty list without toggle for 0 ports", () => {
    expect(getVisiblePorts([], false)).toEqual({
      visible: [],
      hiddenCount: 0,
      hasToggle: false,
    });
    expect(getVisiblePorts([], true)).toEqual({
      visible: [],
      hiddenCount: 0,
      hasToggle: false,
    });
  });

  it("shows all ports without toggle for 1, 2, and 3 ports", () => {
    for (const count of [1, 2, 3]) {
      const ports = Array.from({ length: count }, (_, i) =>
        makePort({ port: 3000 + i }),
      );
      expect(getVisiblePorts(ports, false)).toEqual({
        visible: ports,
        hiddenCount: 0,
        hasToggle: false,
      });
      expect(getVisiblePorts(ports, true)).toEqual({
        visible: ports,
        hiddenCount: 0,
        hasToggle: false,
      });
    }
  });

  it("collapses to 3 ports with hiddenCount=1 for 4 ports when collapsed", () => {
    const ports = [3000, 3001, 3002, 3003].map((port) => makePort({ port }));
    const res = getVisiblePorts(ports, false);
    expect(res.hasToggle).toBe(true);
    expect(res.hiddenCount).toBe(1);
    expect(res.visible.map((p) => p.port)).toEqual([3000, 3001, 3002]);
  });

  it("shows all ports with hiddenCount=0 for 4+ ports when expanded", () => {
    const ports = [3000, 3001, 3002, 3003, 5173, 8080].map((port) =>
      makePort({ port }),
    );
    const collapsed = getVisiblePorts(ports, false);
    expect(collapsed.hasToggle).toBe(true);
    expect(collapsed.hiddenCount).toBe(3);
    expect(collapsed.visible.map((p) => p.port)).toEqual([3000, 3001, 3002]);

    const expanded = getVisiblePorts(ports, true);
    expect(expanded.hasToggle).toBe(true);
    expect(expanded.hiddenCount).toBe(0);
    expect(expanded.visible.map((p) => p.port)).toEqual([
      3000, 3001, 3002, 3003, 5173, 8080,
    ]);
  });

  it("returns a shallow copy without mutating input", () => {
    const ports = [makePort({ port: 3000 })];
    const res = getVisiblePorts(ports, false);
    expect(res.visible).not.toBe(ports);
  });
});

describe("formatPortTooltip", () => {
  it("formats a single-PID non-orphaned port", () => {
    const tooltip = formatPortTooltip(
      makePort({
        port: 5173,
        pid: 4201,
        pids: [4201],
        processName: "vite",
        addresses: ["127.0.0.1"],
        matchedBy: "cwd",
        orphaned: false,
        command: "node ./node_modules/.bin/vite",
      }),
    );

    expect(tooltip).toBe(
      [
        ":5173 · vite",
        "PID: 4201",
        "Addresses: 127.0.0.1",
        "Matched by: cwd",
        "Command: node ./node_modules/.bin/vite",
      ].join("\n"),
    );
  });

  it("formats multiple PIDs, multiple addresses, and orphan status", () => {
    const tooltip = formatPortTooltip(
      makePort({
        port: 3000,
        pid: 1001,
        pids: [1001, 1002, 1003],
        processName: "next-server",
        addresses: ["127.0.0.1", "::1"],
        matchedBy: "ancestor",
        orphaned: true,
        command: "next-server (v15)",
      }),
    );

    expect(tooltip).toBe(
      [
        ":3000 · next-server",
        "PIDs: 1001, 1002, 1003",
        "Addresses: 127.0.0.1, ::1",
        "Matched by: ancestor",
        "Status: orphaned (parent process exited — running detached)",
        "Command: next-server (v15)",
      ].join("\n"),
    );
  });

  it("omits empty optional fields cleanly", () => {
    const tooltip = formatPortTooltip(
      makePort({
        port: 8080,
        pid: 99,
        pids: [99],
        processName: "   ",
        addresses: [],
        matchedBy: "cmdline",
        orphaned: false,
        command: "   ",
      }),
    );

    expect(tooltip).toBe(
      [":8080", "PID: 99", "Matched by: cmdline"].join("\n"),
    );
  });
});

describe("formatKillButtonTitle", () => {
  it("uses singular PID for one listener", () => {
    expect(formatKillButtonTitle(makePort({ port: 3000, pids: [555] }))).toBe(
      "Force kill port :3000 (PID 555)",
    );
  });

  it("uses plural PIDs for multiple listeners", () => {
    expect(
      formatKillButtonTitle(makePort({ port: 3000, pids: [555, 556] })),
    ).toBe("Force kill port :3000 (PIDs 555, 556)");
  });
});

describe("isPortKilling", () => {
  it("returns false when no mutations are pending", () => {
    expect(isPortKilling([], 3000)).toBe(false);
  });

  it("matches pending ports independently", () => {
    const pending = [
      { environmentId: "env_1", port: 3000 },
      { environmentId: "env_1", port: 5173 },
    ];
    expect(isPortKilling(pending, 3000)).toBe(true);
    expect(isPortKilling(pending, 5173)).toBe(true);
    expect(isPortKilling(pending, 8080)).toBe(false);
  });

  it("scopes matching to environmentId when provided", () => {
    const pending = [
      { environmentId: "env_1", port: 3000 },
      { port: 4000 },
    ];
    expect(isPortKilling(pending, 3000, "env_1")).toBe(true);
    expect(isPortKilling(pending, 3000, "env_2")).toBe(false);
    expect(isPortKilling(pending, 4000, "env_2")).toBe(true);
  });
});

describe("formatStopAllButtonTitle", () => {
  it("lists all ports when 6 or fewer", () => {
    const ports = [3000, 5173, 8080].map((port) => makePort({ port }));
    expect(formatStopAllButtonTitle(ports)).toBe(
      "Force kill all 3 listening ports (:3000, :5173, :8080)",
    );
  });

  it("truncates long port lists cleanly after 6 ports", () => {
    const ports = [3000, 3001, 3002, 3003, 3004, 3005, 3006, 3007].map((port) =>
      makePort({ port }),
    );
    expect(formatStopAllButtonTitle(ports)).toBe(
      "Force kill all 8 listening ports (:3000, :3001, :3002, :3003, :3004, :3005, +2 more)",
    );
  });
});

describe("summarizeKillFailures", () => {
  it("returns null for empty failures", () => {
    expect(summarizeKillFailures([])).toBeNull();
  });

  it("preserves single failure details", () => {
    expect(
      summarizeKillFailures([{ port: 3000, message: "Permission denied" }]),
    ).toEqual({
      ports: [3000],
      message: "Permission denied",
    });
  });

  it("deduplicates identical error messages across multiple ports", () => {
    expect(
      summarizeKillFailures([
        { port: 3000, message: "Permission denied" },
        { port: 5432, message: "Permission denied" },
      ]),
    ).toEqual({
      ports: [3000, 5432],
      message: "Permission denied",
    });
  });

  it("summarizes mixed error messages across multiple ports", () => {
    expect(
      summarizeKillFailures([
        { port: 3000, message: "Permission denied" },
        { port: 8080, message: "Still listening (PID 99)" },
      ]),
    ).toEqual({
      ports: [3000, 8080],
      message: "2 ports could not be stopped (Permission denied)",
    });
  });
});
