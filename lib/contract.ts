// Type-only SDK import: the frontend bundles this file, and a Git install has
// no SDK to resolve a runtime import from.
import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const usageSchema = z.object({
  used: z.number().min(0),
  total: z.number().min(0),
});
export type Usage = z.infer<typeof usageSchema>;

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
    input: z.object({ diskPath: z.string().min(1).nullable() }).strict(),
    output: hostMetricsSchema,
    experimental_retryable: true,
  },
} satisfies PluginRpcContract;

/** Frontend query: metrics for the machine of one thread environment. */
export const rpcContract = {
  metrics: {
    input: z.object({ environmentId: z.string().min(1) }).strict(),
    output: metricsSchema,
  },
} satisfies PluginRpcContract;
