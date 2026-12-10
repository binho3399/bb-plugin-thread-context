// Type-only SDK import: the frontend bundles this file, and a Git install has
// no SDK to resolve a runtime import from.
import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const usageSchema = z.object({
  used: z.number().min(0),
  total: z.number().min(0),
});
export type Usage = z.infer<typeof usageSchema>;

export const repoPortSchema = z.object({
  port: z.number().int().min(1).max(65535),
  /** Primary listening PID on this port. */
  pid: z.number().int().min(1),
  /** All PIDs currently listening on this port for this repo (cluster/workers/dual-stack). */
  pids: z.array(z.number().int().min(1)).min(1).max(64),
  /** Concise display name for the process (e.g. "vite", "next-server", "node"). */
  processName: z.string(),
  /** Full command line for tooltip / inspection. */
  command: z.string(),
  /** Deduplicated bound listen addresses (e.g. ["127.0.0.1", "::1"] or ["*"]). */
  addresses: z.array(z.string()).max(16),
  /** True when the listening process (or its repo root ancestor) lost its parent (reparented to init/launchd/subreaper). */
  orphaned: z.boolean(),
  /** Signal that attributed this listener to the repository. */
  matchedBy: z.enum(["cwd", "cmdline", "exe", "env", "ancestor", "pgid", "open-file"]),
  /** True when owned by a protected internal process (agent, ACP bridge, IDE, browser, desktop/VM app) — view-only. */
  internal: z.boolean().optional(),
});
export type RepoPort = z.infer<typeof repoPortSchema>;

export const killPortResultSchema = z.object({
  port: z.number().int().min(1).max(65535),
  /** True when the port is verified free of listeners. */
  stopped: z.boolean(),
  /** All PIDs signaled during force-kill passes. */
  killedPids: z.array(z.number().int().min(1)).max(256),
  /** Any PIDs still listening on this port after all kill passes (e.g. EPERM). */
  remainingPids: z.array(z.number().int().min(1)).max(64),
  /** Human-readable error if the port could not be stopped. */
  error: z.string().nullable(),
});
export type KillPortResult = z.infer<typeof killPortResultSchema>;

/** What the sampled machine itself reports. */
export const hostMetricsSchema = z.object({
  hostname: z.string(),
  platform: z.string(),
  /** Per-core CPU busy percent, 0–100, in os.cpus() order. */
  cores: z.array(z.number().min(0).max(100)).max(512),
  ram: usageSchema,
  swap: usageSchema,
  /** Filesystem holding the thread's checkout (or the home filesystem). */
  disk: usageSchema,
  /** Listening TCP ports attributed to the thread environment's repo checkout. */
  ports: z.array(repoPortSchema).max(200),
});

/** Host metrics plus the server-side thread summary of that machine. */
export const metricsSchema = hostMetricsSchema.extend({
  threads: z.object({
    /** Titles of the threads currently running a turn. */
    running: z.array(z.string()).max(100),
    open: z.number().int().min(0),
  }),
});
export type Metrics = z.infer<typeof metricsSchema>;

/** Runs on the daemon worker of the machine being sampled. */
export const hostContract = {
  sample: {
    input: z
      .object({
        diskPath: z.string().min(1).nullable(),
        repoPath: z.string().min(1).nullable().optional(),
      })
      .strict(),
    output: hostMetricsSchema,
    experimental_retryable: true,
  },
  killPort: {
    input: z
      .object({
        port: z.number().int().min(1).max(65535),
        repoPath: z.string().min(1).nullable(),
      })
      .strict(),
    output: killPortResultSchema,
  },
} satisfies PluginRpcContract;

/** Frontend queries and mutations for the machine of one thread environment. */
export const rpcContract = {
  metrics: {
    input: z.object({ environmentId: z.string().min(1) }).strict(),
    output: metricsSchema,
  },
  killPort: {
    input: z
      .object({
        environmentId: z.string().min(1),
        port: z.number().int().min(1).max(65535),
      })
      .strict(),
    output: killPortResultSchema,
  },
} satisfies PluginRpcContract;
