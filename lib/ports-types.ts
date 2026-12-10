import type { RepoPort } from "./contract";

export type MatchSignal = RepoPort["matchedBy"];

export interface ListeningSocket {
  pid: number;
  port: number;
  address: string;
  commandName?: string;
}

export interface ListeningScanResult {
  listeners: ListeningSocket[];
  /** True when the OS reported a LISTEN socket whose owning PID could not be resolved (e.g. root-owned on Linux). */
  hasUnresolvedListener: boolean;
  /** True when the underlying OS scanner timed out, exceeded maxBuffer, or failed to execute. */
  scanFailed?: boolean;
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  stat: string;
  comm: string;
  args: string;
}

export interface AttributionSignals {
  cwds: Map<number, string>;
  exes: Map<number, string>;
  envs: Map<number, Record<string, string>>;
  openFiles: Map<number, string[]>;
}

export interface AttributedListener extends ListeningSocket {
  matchedBy: MatchSignal;
  orphaned: boolean;
  /** True when owned by an internal coding agent, ACP bridge, IDE, browser, or desktop/VM process (view-only). */
  internal?: boolean;
}

export interface KillTargetPlan {
  /** Target PIDs ordered top-down (supervisors/ancestors before descendants/listeners). */
  targetPids: number[];
  /** Safe process group IDs owned by targets (no protected PIDs or interactive shells). */
  targetPgids: number[];
}

export interface KillPortOptions {
  port: number;
  repoPath: string | null | undefined;
}

/** Shared discovery/kill context bundle to avoid repeating process-table parameters. */
export interface RepoPortContext {
  processes: Map<number, ProcessInfo>;
  protectedPids: Set<number>;
  repoRoots: string[];
}

export interface RepoInspectionSnapshot extends RepoPortContext {
  listeners: ListeningSocket[];
  hasUnresolvedListener: boolean;
  scanFailed: boolean;
  signals: AttributionSignals;
  attributed: AttributedListener[];
}

export interface CommandExecResult {
  stdout: string;
  code: number | null;
  failedToSpawn: boolean;
  timedOut: boolean;
  maxBufferExceeded: boolean;
}

export const REPO_ENV_KEYS = [
  "PWD",
  "INIT_CWD",
  "npm_config_local_prefix",
  "VIRTUAL_ENV",
  "CARGO_MANIFEST_DIR",
  "PROJECT_ROOT",
  "GOPATH",
] as const;

export const REPO_ENV_KEY_SET = new Set<string>(REPO_ENV_KEYS);

export const SIGNAL_PRIORITY: Record<MatchSignal, number> = {
  cwd: 0,
  exe: 1,
  cmdline: 2,
  env: 3,
  ancestor: 4,
  pgid: 5,
  "open-file": 6,
};

export const MAX_ANCESTOR_DEPTH = 8;
export const MAX_KILL_ANCESTOR_DEPTH = 10;
export const EXEC_MAX_BUFFER = 10 * 1024 * 1024;
export const EXEC_TIMEOUT_MS = 5000;

export const MAX_REPORTED_PORTS = 200;
export const MAX_REPORTED_PIDS = 64;
export const MAX_REPORTED_ADDRESSES = 16;
export const MAX_KILLED_PIDS = 256;
export const MAX_LINUX_PROC_FDS = 16384;
