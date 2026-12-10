// Multi-platform repository TCP port discovery and relentless force-kill engine.
// Runs inside the host daemon worker on the sampled machine (macOS / Linux).
import { execFile } from "node:child_process";
import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import { endianness, homedir } from "node:os";
import path from "node:path";
import type { KillPortResult, RepoPort } from "./contract";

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
  /** True when the underlying OS scanner timed out or failed to execute. */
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
  hintPids?: number[];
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

const REPO_ENV_KEY_SET = new Set<string>(REPO_ENV_KEYS);

const SIGNAL_PRIORITY: Record<MatchSignal, number> = {
  cwd: 0,
  exe: 1,
  cmdline: 2,
  env: 3,
  ancestor: 4,
  pgid: 5,
  "open-file": 6,
};

const MAX_ANCESTOR_DEPTH = 8;
const MAX_KILL_ANCESTOR_DEPTH = 10;
const EXEC_MAX_BUFFER = 10 * 1024 * 1024;
const EXEC_TIMEOUT_MS = 5000;

const MAX_REPORTED_PORTS = 200;
const MAX_REPORTED_PIDS = 64;
const MAX_REPORTED_ADDRESSES = 16;
const MAX_KILLED_PIDS = 256;

const BROAD_NON_REPO_ROOTS = new Set([
  "/",
  "/tmp",
  "/private/tmp",
  "/var",
  "/private/var",
  "/Users",
  "/home",
]);

const SHELL_BASE_NAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "csh",
  "tcsh",
  "ksh",
  "dash",
  "ash",
]);

const WORKSPACE_AGENT_NAMES = new Set([
  "claude",
  "claude-code",
  "codex",
  "pi",
  "opencode",
  "aider",
  "gemini-cli",
  "goose",
  "cline",
  "amp",
  "cursor-agent",
  "agy_acp_server",
  "agy_acp_server.par",
  "localharness_external",
]);

const WORKSPACE_AGENT_SUBSTRINGS = [
  "@anthropic-ai/claude-code",
  "claude-code",
  "@earendil-works/pi-coding-agent",
  "pi-antigravity-acp-provider",
  "agy_acp_server",
  "/agy-acp/",
  "localharness_external",
  "@openai/codex",
  "/.pi/agent/",
  "opencode-ai",
  "aider-chat",
];

const CODING_AGENTS_AND_EDITORS = new Set([
  "claude",
  "claude-code",
  "codex",
  "pi",
  "opencode",
  "aider",
  "gemini-cli",
  "goose",
  "cline",
  "amp",
  "cursor-agent",
  "agy_acp_server",
  "agy_acp_server.par",
  "localharness_external",
  "electron",
  "nvim",
  "vim",
  "vi",
  "nano",
  "emacs",
  "zed",
  "windsurf",
  "idea",
  "webstorm",
  "pycharm",
  "goland",
  "rubymine",
  "phpstorm",
  "rider",
  "clion",
  "datagrip",
]);

/**
 * Substrings in `args` that identify coding-agent packages, BB/ACP supervisors,
 * or IDE/Electron helper hosts even when invoked through `node`, `npx`, `python`,
 * or an unquoted macOS helper bundle path.
 */
const PROTECTED_AGENT_AND_IDE_SUBSTRINGS = [
  "@anthropic-ai/claude-code",
  "claude-code",
  "@earendil-works/pi-coding-agent",
  "pi-antigravity-acp-provider",
  "agy_acp_server",
  "/agy-acp/",
  "localharness_external",
  "@openai/codex",
  "@get-bb/",
  "/.bb/runtime/",
  "/.pi/agent/",
  "opencode-ai",
  "aider-chat",
  "/.vscode-server/",
  "/.vscode-server-insiders/",
  "/.cursor-server/",
  "/.windsurf-server/",
  "/.antigravity-server/",
  "bootstrap-fork.js",
  "--type=ptyhost",
  "--type=extensionhost",
  "--type=renderer",
  "--type=gpu-process",
  "--type=utility",
  "code helper",
  "cursor helper",
  "windsurf helper",
  "antigravity helper",
  "electron helper",
];

const INTERACTIVE_OR_SYSTEM_EXACT = new Set([
  ...CODING_AGENTS_AND_EDITORS,
  "launchd",
  "init",
  "systemd",
  "sshd",
  "login",
  "tmux",
  "screen",
  "terminal",
  "iterm2",
  "wezterm",
  "wezterm-gui",
  "ghostty",
  "kitty",
  "alacritty",
  "bb",
  "code",
  "cursor",
  "antigravity",
  "windowserver",
  "controlcenter",
  "rapportd",
  "finder",
  "mds",
  "mds_stores",
  "mdworker",
  "mdworker_shared",
  "dock",
  "loginwindow",
  "spotlight",
  "systemuiserver",
  "cfprefsd",
]);

const OPEN_FILE_EXCLUDED_EXACT = new Set([
  ...INTERACTIVE_OR_SYSTEM_EXACT,
  "google chrome",
  "chrome",
  "chromium",
  "safari",
  "firefox",
  "firefox-bin",
  "electron",
  "arc",
  "brave browser",
  "brave",
  "microsoft edge",
  "msedge",
  "jetbrains",
  "jetbrains-toolbox",
  "watchman",
  "ollama",
]);

const OPEN_FILE_EXCLUDED_PREFIXES = [
  "code ",
  "code-",
  "cursor ",
  "antigravity",
  "google chrome",
  "brave browser",
  "microsoft edge",
  "safari",
  "firefox",
  "electron",
  "jetbrains",
  "windsurf",
  "zed ",
  "mdworker",
  "mds_",
  "com.apple.webkit",
];

const OPEN_FILE_EXCLUDED_BUNDLES = [
  "/visual studio code.app/",
  "/code.app/",
  "/cursor.app/",
  "/antigravity.app/",
  "/google chrome.app/",
  "/arc.app/",
  "/brave browser.app/",
  "/microsoft edge.app/",
  "/safari.app/",
  "/firefox.app/",
  "/electron.app/",
  "/zed.app/",
  "/windsurf.app/",
  "/bb.app/",
  "/finder.app/",
  "/controlcenter.app/",
];

const MAC_GUI_APP_BUNDLE_RE =
  /(?:^|[\s"'])((?:\/System|\/Users\/[^/\s"']+)?\/Applications\/[^/\n]+\.app\/Contents\/)/i;

const RUNTIME_INTERPRETERS = new Set([
  "node",
  "nodejs",
  "bun",
  "deno",
  "python",
  "python3",
  "ruby",
  "perl",
  "php",
  "java",
]);

const KNOWN_NODE_TOOLS = new Set([
  "vite",
  "next",
  "nuxt",
  "astro",
  "esbuild",
  "webpack",
  "parcel",
  "remix",
  "turbo",
  "tsx",
  "ts-node",
  "nodemon",
  "storybook",
  "vitest",
  "jest",
  "prisma",
  "drizzle-kit",
  "wrangler",
  "svelte-kit",
  "concurrently",
  "http-server",
  "serve",
]);

// ---------------------------------------------------------------------------
// Path normalization & boundary-safe matching
// ---------------------------------------------------------------------------

export function stripDeletedSuffix(filePath: string): string {
  return filePath.replace(/\s+\(deleted\)$/, "");
}

export function normalizePath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  const collapsed = trimmed.replace(/\/+/g, "/");
  if (collapsed === "/") return "/";
  return collapsed.replace(/\/+$/, "");
}

async function getBlockedNonRepoRoots(): Promise<Set<string>> {
  const blocked = new Set<string>(BROAD_NON_REPO_ROOTS);
  const home = normalizePath(homedir());
  if (home) blocked.add(home);

  const toResolve = [home, "/tmp", "/var"].filter(Boolean);
  await Promise.all(
    toResolve.map(async (p) => {
      try {
        const r = normalizePath(await realpath(p));
        if (r) blocked.add(r);
      } catch {
        // Ignore non-existent paths on platform.
      }
    }),
  );
  return blocked;
}

export async function resolveRepoRoots(
  repoPath: string | null | undefined,
): Promise<string[]> {
  if (!repoPath || !repoPath.trim()) return [];
  const blocked = await getBlockedNonRepoRoots();
  const resolved = normalizePath(path.resolve(repoPath));
  if (!resolved || blocked.has(resolved)) return [];

  const candidates = new Set<string>();
  let real: string | null = null;
  try {
    real = normalizePath(await realpath(repoPath));
  } catch {
    // Path may not exist or be inaccessible; resolved path is still usable.
  }

  // If the symlink / path resolves to "/" or a broad non-repo root, reject completely.
  if (real !== null) {
    if (!real || blocked.has(real)) return [];
    candidates.add(real);
  }
  candidates.add(resolved);
  return Array.from(candidates);
}

export function isPathInsideRoot(candidate: string, root: string): boolean {
  const normRoot = normalizePath(root);
  if (!normRoot || normRoot === "/") return false;
  const normCandidate = normalizePath(candidate);
  if (!normCandidate) return false;
  if (process.platform === "darwin") {
    const lowerCandidate = normCandidate.toLowerCase();
    const lowerRoot = normRoot.toLowerCase();
    return lowerCandidate === lowerRoot || lowerCandidate.startsWith(`${lowerRoot}/`);
  }
  return normCandidate === normRoot || normCandidate.startsWith(`${normRoot}/`);
}

export function isPathInsideAnyRoot(
  candidate: string | null | undefined,
  roots: string[],
): boolean {
  if (!candidate || roots.length === 0) return false;
  for (const root of roots) {
    if (isPathInsideRoot(candidate, root)) return true;
  }
  return false;
}

const LEFT_BOUNDARY_RE = /[\s="':,;(\[{]/;
const RIGHT_BOUNDARY_RE = /[\/\s"':,;)\]}&|><]/;

/**
 * Boundary-safe check whether a process command line references a path inside
 * any repo root. Handles spaces in repoPath, `--flag=/path/repo/...`, quoted
 * arguments, and `file:///path/repo/...`, while preventing `/repo` from
 * matching `/repo-2`, `/repo_bak`, or `/repository`.
 */
export function cmdlineMatchesAnyRoot(cmdline: string, roots: string[]): boolean {
  if (!cmdline || roots.length === 0) return false;
  const caseInsensitive = process.platform === "darwin";
  const haystack = caseInsensitive ? cmdline.toLowerCase() : cmdline;
  for (const rawRoot of roots) {
    const root = normalizePath(rawRoot);
    if (!root || root === "/") continue;
    const needle = caseInsensitive ? root.toLowerCase() : root;
    let searchFrom = 0;
    while (searchFrom <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, searchFrom);
      if (idx === -1) break;
      const end = idx + needle.length;

      const leftOk =
        idx === 0 ||
        LEFT_BOUNDARY_RE.test(haystack[idx - 1]) ||
        (idx >= 7 && haystack.slice(idx - 7, idx) === "file://");

      const rightOk = end === haystack.length || RIGHT_BOUNDARY_RE.test(haystack[end]);

      if (leftOk && rightOk) return true;
      searchFrom = idx + 1;
    }
  }
  return false;
}

function argsStartsWithAnyRoot(args: string, roots: string[]): boolean {
  const trimmed = args.trimStart();
  if (!trimmed || roots.length === 0) return false;
  const unquoted =
    trimmed.startsWith('"') || trimmed.startsWith("'") ? trimmed.slice(1) : trimmed;
  for (const rawRoot of roots) {
    const root = normalizePath(rawRoot);
    if (!root || root === "/") continue;
    if (unquoted.startsWith(`${root}/`)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// OS output parsers (pure, unit-tested)
// ---------------------------------------------------------------------------

/**
 * Normalize a socket host address: strip `%iface` zone suffixes (both inside
 * `[fe80::1%eth0]` and outside `[fe80::1]%eth0`) before stripping IPv6 brackets,
 * and unwrap IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1` -> `127.0.0.1`).
 */
export function normalizeListenAddress(rawHost: string): string {
  let host = rawHost.trim();
  const zoneIdx = host.indexOf("%");
  if (zoneIdx !== -1) {
    const afterZone = host.slice(zoneIdx + 1);
    const closingBracket = afterZone.indexOf("]");
    host =
      closingBracket !== -1
        ? host.slice(0, zoneIdx) + afterZone.slice(closingBracket)
        : host.slice(0, zoneIdx);
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (host.toLowerCase().startsWith("::ffff:")) {
    const mapped = host.slice(7);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) {
      return mapped;
    }
  }
  return host || "*";
}

function parseHostPort(endpoint: string): { address: string; port: number } | null {
  const trimmed = endpoint.trim();
  if (!trimmed || trimmed.includes("->")) return null;
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx === -1) return null;
  const portStr = trimmed.slice(colonIdx + 1);
  if (!/^\d+$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const address = normalizeListenAddress(trimmed.slice(0, colonIdx));
  return { address, port };
}

/**
 * Parse `lsof -nP -iTCP -sTCP:LISTEN -F pcnPT` output into listening sockets.
 */
export function parseLsofListeners(stdout: string): ListeningSocket[] {
  const results: ListeningSocket[] = [];
  const seen = new Set<string>();

  let currentPid = 0;
  let currentComm: string | undefined;
  let hasFd = false;
  let fdProto: string | undefined;
  let fdName: string | undefined;
  let fdState: string | undefined;

  const flushFd = () => {
    if (!hasFd || currentPid <= 0 || !fdName) return;
    if (fdProto && fdProto.toUpperCase() !== "TCP") return;
    if (fdState && fdState.toUpperCase() !== "LISTEN") return;
    const parsed = parseHostPort(fdName);
    if (!parsed) return;
    const key = `${currentPid}|${parsed.port}|${parsed.address}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push({
        pid: currentPid,
        port: parsed.port,
        address: parsed.address,
        commandName: currentComm,
      });
    }
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1);
    switch (tag) {
      case "p": {
        flushFd();
        const pid = Number(value);
        currentPid = Number.isInteger(pid) && pid > 0 ? pid : 0;
        currentComm = undefined;
        hasFd = false;
        fdProto = undefined;
        fdName = undefined;
        fdState = undefined;
        break;
      }
      case "c": {
        currentComm = value;
        break;
      }
      case "f": {
        flushFd();
        hasFd = true;
        fdProto = undefined;
        fdName = undefined;
        fdState = undefined;
        break;
      }
      case "P": {
        fdProto = value;
        break;
      }
      case "n": {
        if (!hasFd) hasFd = true;
        fdName = value;
        break;
      }
      case "T": {
        if (value.startsWith("ST=")) {
          fdState = value.slice(3);
        }
        break;
      }
      default:
        break;
    }
  }
  flushFd();
  return results;
}

/**
 * Parse `lsof -nP -a -p <pids> -d cwd,txt -F fn` or `-F fn` output.
 * Extracts `cwd`, first `txt` (executable), and general open file paths per PID.
 */
export function parseLsofPathsByFd(stdout: string): {
  cwds: Map<number, string>;
  exes: Map<number, string>;
  openFiles: Map<number, string[]>;
} {
  const cwds = new Map<number, string>();
  const exes = new Map<number, string>();
  const openFiles = new Map<number, string[]>();
  const openFileSeen = new Map<number, Set<string>>();

  let currentPid = 0;
  let currentFd = "";

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1);
    if (tag === "p") {
      const pid = Number(value);
      currentPid = Number.isInteger(pid) && pid > 0 ? pid : 0;
      currentFd = "";
    } else if (tag === "f") {
      currentFd = value;
    } else if (tag === "n" && currentPid > 0 && value.startsWith("/")) {
      const cleanPath = normalizePath(stripDeletedSuffix(value));
      if (!cleanPath) continue;
      if (currentFd === "cwd") {
        if (!cwds.has(currentPid)) cwds.set(currentPid, cleanPath);
      } else if (currentFd === "txt") {
        if (!exes.has(currentPid)) exes.set(currentPid, cleanPath);
      }
      let seen = openFileSeen.get(currentPid);
      if (!seen) {
        seen = new Set<string>();
        openFileSeen.set(currentPid, seen);
      }
      if (!seen.has(cleanPath)) {
        seen.add(cleanPath);
        const list = openFiles.get(currentPid);
        if (list) list.push(cleanPath);
        else openFiles.set(currentPid, [cleanPath]);
      }
    }
  }

  return { cwds, exes, openFiles };
}

/**
 * Parse Linux `ss -tlnp` output into listening sockets AND track whether any
 * LISTEN socket omitted `users:` (typically owned by root or another user).
 */
export function parseSsListenersWithMeta(
  stdout: string,
  filterPort?: number,
): ListeningScanResult {
  const listeners: ListeningSocket[] = [];
  const seen = new Set<string>();
  let hasUnresolvedListener = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !/^LISTEN\b/i.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 5) continue;
    const parsed = parseHostPort(cols[3]);
    if (!parsed) continue;
    if (filterPort !== undefined && parsed.port !== filterPort) continue;

    const procCol = cols.slice(5).join(" ");
    const procRe = /\("([^"]*)",pid=(\d+)/g;
    let match: RegExpExecArray | null;
    let matchedAnyPid = false;
    while ((match = procRe.exec(procCol)) !== null) {
      const commandName = match[1];
      const pid = Number(match[2]);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      matchedAnyPid = true;
      const key = `${pid}|${parsed.port}|${parsed.address}`;
      if (!seen.has(key)) {
        seen.add(key);
        listeners.push({
          pid,
          port: parsed.port,
          address: parsed.address,
          commandName: commandName || undefined,
        });
      }
    }

    if (!matchedAnyPid) {
      hasUnresolvedListener = true;
    }
  }

  return { listeners, hasUnresolvedListener };
}

/**
 * Parse Linux `ss -tlnp` output into listening sockets.
 */
export function parseSsListeners(stdout: string): ListeningSocket[] {
  return parseSsListenersWithMeta(stdout).listeners;
}

function parseProcHexIpv4(hex: string, isLittleEndian: boolean): string {
  if (hex.length !== 8) return "*";
  const bytes = [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
    parseInt(hex.slice(6, 8), 16),
  ];
  if (bytes.some(Number.isNaN)) return "*";
  const ordered = isLittleEndian ? bytes.reverse() : bytes;
  return ordered.join(".");
}

function parseProcHexIpv6(hex: string, isLittleEndian: boolean): string {
  if (hex.length !== 32) return "::";
  const bytes: number[] = [];
  for (let w = 0; w < 4; w++) {
    const word = hex.slice(w * 8, (w + 1) * 8);
    const wordBytes = [
      parseInt(word.slice(0, 2), 16),
      parseInt(word.slice(2, 4), 16),
      parseInt(word.slice(4, 6), 16),
      parseInt(word.slice(6, 8), 16),
    ];
    if (wordBytes.some(Number.isNaN)) return "::";
    bytes.push(...(isLittleEndian ? wordBytes.reverse() : wordBytes));
  }

  const allZero = bytes.every((b) => b === 0);
  if (allZero) return "::";

  const isLoopback =
    bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1;
  if (isLoopback) return "::1";

  const isIpv4Mapped =
    bytes.slice(0, 10).every((b) => b === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff;
  if (isIpv4Mapped) {
    return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  }

  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  }
  return groups.join(":");
}

/**
 * Parse Linux `/proc/net/tcp` or `/proc/net/tcp6` for LISTEN sockets (`st === "0A"`).
 */
export function parseProcNetTcp(
  content: string,
  isIpv6: boolean,
  isLittleEndian = endianness() === "LE",
): Array<{ inode: string; port: number; address: string }> {
  const rows: Array<{ inode: string; port: number; address: string }> = [];
  const lines = content.split(/\r?\n/);

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 10) continue;
    const state = cols[3].toUpperCase();
    if (state !== "0A") continue;

    const inode = cols[9];
    if (!inode || inode === "0") continue;

    const [hexIp, hexPort] = cols[1].split(":");
    if (!hexIp || !hexPort) continue;
    const port = parseInt(hexPort, 16);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;

    const address = isIpv6
      ? parseProcHexIpv6(hexIp, isLittleEndian)
      : parseProcHexIpv4(hexIp, isLittleEndian);
    rows.push({ inode, port, address });
  }

  return rows;
}

/**
 * Parse the two unambiguous parallel `ps` outputs:
 * - `metaStdout`: `pid=,ppid=,pgid=,uid=,stat=,ucomm=` (macOS) or `...,comm=` (Linux)
 * - `argsStdout`: `pid=,args=` (with `-ww` so long command lines are never truncated at 80 cols)
 */
export function parsePsTables(
  metaStdout: string,
  argsStdout: string,
): Map<number, ProcessInfo> {
  const argsByPid = new Map<number, string>();
  for (const line of argsStdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    argsByPid.set(pid, match[2].trim());
  }

  const map = new Map<number, ProcessInfo>();
  for (const line of metaStdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // Allow negative uid (macOS `nobody` prints `-2`).
    const match = line.match(
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*)$/,
    );
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    const uid = Number(match[4]);
    const stat = match[5].trim();
    const comm = match[6].trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const args = argsByPid.get(pid) || comm;
    map.set(pid, { pid, ppid, pgid, uid, stat, comm, args });
  }

  return map;
}

/**
 * Parse macOS `ps eww -o pid=,command= -p <pids>` output for repo-relevant
 * environment variables. Preserves spaces inside env values by scanning
 * `KEY=` token boundaries.
 */
export function parsePsEnvOutput(stdout: string): Map<number, Record<string, string>> {
  const result = new Map<number, Record<string, string>>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const text = match[2];

    const keyPositions: Array<{ key: string; matchStart: number; valStart: number }> = [];
    const keyRe = /(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=/g;
    let m: RegExpExecArray | null;
    while ((m = keyRe.exec(text)) !== null) {
      keyPositions.push({
        key: m[1],
        matchStart: m.index,
        valStart: m.index + m[0].length,
      });
    }

    if (keyPositions.length === 0) continue;
    const env: Record<string, string> = {};
    for (let i = 0; i < keyPositions.length; i++) {
      const entry = keyPositions[i];
      if (!REPO_ENV_KEY_SET.has(entry.key)) continue;
      const valEnd =
        i + 1 < keyPositions.length ? keyPositions[i + 1].matchStart : text.length;
      const val = text.slice(entry.valStart, valEnd).trim();
      if (val) env[entry.key] = val;
    }

    if (Object.keys(env).length > 0) {
      result.set(pid, env);
    }
  }

  return result;
}

/**
 * Parse Linux NUL-delimited `/proc/<pid>/environ` content for repo-relevant keys.
 */
export function parseProcEnviron(content: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of content.split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    if (!REPO_ENV_KEY_SET.has(key)) continue;
    const val = entry.slice(eq + 1).trim();
    if (val) env[key] = val;
  }
  return env;
}

// ---------------------------------------------------------------------------
// Process classification, naming, orphan detection & attribution
// ---------------------------------------------------------------------------

export function isZombieProcess(proc: ProcessInfo | undefined): boolean {
  return Boolean(proc && proc.stat.trim().toUpperCase().startsWith("Z"));
}

function normalizeProcessBaseName(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const base = path.basename(trimmed);
  return base.toLowerCase();
}

function stripLeadingLoginDash(name: string): string {
  return name.startsWith("-") ? name.slice(1) : name;
}

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function isRuntimeInterpreter(bin: string): boolean {
  const lower = bin.toLowerCase();
  if (RUNTIME_INTERPRETERS.has(lower)) return true;
  if (/^python3(\.\d+)?$/.test(lower)) return true;
  if (/^ruby\d*(\.\d+)?$/.test(lower)) return true;
  if (/^php\d*(\.\d+)?$/.test(lower)) return true;
  return false;
}

function stripScriptExt(name: string): string {
  return name.replace(/\.(mjs|cjs|js|ts|mts|cts|py|rb|sh)$/i, "");
}

const GENERIC_ENTRY_SCRIPT_NAMES = new Set([
  "cli",
  "index",
  "main",
  "bin",
  "run",
  "start",
  "server",
  "app",
]);

function extractPackageNameFromScriptPath(scriptPath: string): string | null {
  const normalized = path.posix.normalize(scriptPath.replace(/\\/g, "/"));
  const nodeModulesMatch = normalized.match(
    /(?:^|\/)node_modules\/(?:@[^/]+\/)?([^/]+)\//,
  );
  if (nodeModulesMatch && nodeModulesMatch[1] && nodeModulesMatch[1] !== ".bin") {
    return nodeModulesMatch[1];
  }
  const parentBinMatch = normalized.match(/\/([^/]+)\/s?bin\/[^/]+$/);
  if (
    parentBinMatch &&
    parentBinMatch[1] &&
    parentBinMatch[1] !== "usr" &&
    parentBinMatch[1] !== "local" &&
    parentBinMatch[1] !== "opt"
  ) {
    return parentBinMatch[1];
  }
  return null;
}

/**
 * Extract a concise, human-friendly display name from a full command line.
 */
export function extractProcessName(command: string, fallbackComm?: string): string {
  const trimmed = command.trim();
  if (!trimmed) {
    return fallbackComm ? path.basename(fallbackComm.trim()) || "unknown" : "unknown";
  }

  // Handle processes that rewrite process.title (e.g. `next-server (v15.1.0)`).
  if (/^next-server\b/i.test(trimmed)) {
    return "next-server";
  }

  const tokens = tokenizeCommand(trimmed);
  if (tokens.length === 0) {
    return fallbackComm ? path.basename(fallbackComm.trim()) || "unknown" : "unknown";
  }

  const rawBin = stripLeadingLoginDash(path.basename(tokens[0]));
  const binLower = rawBin.toLowerCase();

  if (isRuntimeInterpreter(binLower)) {
    // Python `-m <module>` -> `<module>` (e.g. `python3 -m uvicorn ...` -> `uvicorn`).
    if (binLower.startsWith("python")) {
      for (let i = 1; i < tokens.length - 1; i++) {
        if (tokens[i] === "-m" && tokens[i + 1] && !tokens[i + 1].startsWith("-")) {
          return tokens[i + 1];
        }
        if (!tokens[i].startsWith("-")) break;
      }
    }

    // Java `-jar <archive.jar>` -> `<archive>`.
    if (binLower === "java") {
      for (let i = 1; i < tokens.length - 1; i++) {
        if (tokens[i] === "-jar" && tokens[i + 1]) {
          return path.basename(tokens[i + 1]).replace(/\.jar$/i, "");
        }
      }
    }

    // Inspect first script/binary argument after interpreter flags.
    let i = 1;
    while (i < tokens.length) {
      const tok = tokens[i];
      if (
        tok === "-r" ||
        tok === "--require" ||
        tok === "--import" ||
        tok === "--loader" ||
        tok === "--conditions" ||
        tok === "-C" ||
        tok === "-e" ||
        tok === "--eval" ||
        tok === "-c" ||
        tok === "-cp" ||
        tok === "-classpath"
      ) {
        i += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        i += 1;
        continue;
      }
      const binMatch = tok.match(/(?:node_modules\/\.bin|\/s?bin)\/([^/]+)$/);
      if (binMatch) {
        const toolName = stripScriptExt(binMatch[1]);
        if (toolName) {
          if (GENERIC_ENTRY_SCRIPT_NAMES.has(toolName.toLowerCase())) {
            const pkgName = extractPackageNameFromScriptPath(tok);
            if (pkgName) return pkgName;
          }
          return toolName;
        }
      }
      if (tok.includes("/node_modules/")) {
        const base = stripScriptExt(path.basename(tok));
        if (KNOWN_NODE_TOOLS.has(base.toLowerCase())) {
          return base;
        }
        const pkgName = extractPackageNameFromScriptPath(tok);
        if (pkgName) {
          if (
            KNOWN_NODE_TOOLS.has(pkgName.toLowerCase()) ||
            GENERIC_ENTRY_SCRIPT_NAMES.has(base.toLowerCase())
          ) {
            return pkgName;
          }
        }
      }
      break;
    }

    return rawBin;
  }

  // `npx vite`, `pnpx next`, `bunx tsx`
  if (binLower === "npx" || binLower === "pnpx" || binLower === "bunx") {
    for (let i = 1; i < tokens.length; i++) {
      if (tokens[i].startsWith("-")) continue;
      const tool = path.basename(tokens[i]).replace(/@[^/]+$/, "");
      if (tool) return tool;
    }
  }

  return rawBin.replace(/:$/, "") || fallbackComm || "unknown";
}

function isMacGuiAppBundleOutsideRepo(text: string, repoRoots: string[]): boolean {
  const match = text.match(MAC_GUI_APP_BUNDLE_RE);
  if (!match) return false;
  return !isPathInsideAnyRoot(match[1], repoRoots);
}

/**
 * Returns true if the process is a known desktop app, IDE, browser, macOS GUI
 * app bundle outside `repoRoots`, or OS daemon that must NOT be attributed to a
 * repository purely via `open-file`.
 */
export function isExcludedFromOpenFileMatch(
  proc: ProcessInfo | undefined,
  fallbackComm?: string,
  repoRoots: string[] = [],
): boolean {
  const candidates = [
    normalizeProcessBaseName(proc?.comm),
    normalizeProcessBaseName(fallbackComm),
  ].filter(Boolean);

  for (const name of candidates) {
    if (OPEN_FILE_EXCLUDED_EXACT.has(name)) return true;
    for (const prefix of OPEN_FILE_EXCLUDED_PREFIXES) {
      if (name.startsWith(prefix)) return true;
    }
  }

  const args = proc?.args ?? "";
  if (args) {
    if (isMacGuiAppBundleOutsideRepo(args, repoRoots)) return true;
    const argsLower = args.toLowerCase();
    for (const bundle of OPEN_FILE_EXCLUDED_BUNDLES) {
      if (argsLower.includes(bundle)) return true;
    }
    const firstTokenBase = normalizeProcessBaseName(tokenizeCommand(argsLower)[0]);
    if (OPEN_FILE_EXCLUDED_EXACT.has(firstTokenBase)) return true;
    const extracted = extractProcessName(args, proc?.comm).toLowerCase();
    if (OPEN_FILE_EXCLUDED_EXACT.has(extracted)) return true;
  }

  return false;
}

/**
 * Returns true for coding-agent / ACP supervisor processes (e.g. `pi`, `claude`,
 * `codex`, `agy_acp_server.par`, `localharness_external`) that belong to a
 * specific workspace, as distinct from login shells, terminal emulators, IDEs,
 * or OS daemons.
 */
export function isWorkspaceAgentProcess(proc: ProcessInfo | undefined): boolean {
  if (!proc) return false;
  const commLower = normalizeProcessBaseName(proc.comm);
  if (WORKSPACE_AGENT_NAMES.has(commLower)) return true;

  const args = proc.args ?? "";
  if (!args) return false;
  const argsLower = args.toLowerCase();
  for (const marker of WORKSPACE_AGENT_SUBSTRINGS) {
    if (argsLower.includes(marker)) return true;
  }

  const tokens = tokenizeCommand(args);
  if (tokens.length > 0) {
    const firstBase = normalizeProcessBaseName(tokens[0]);
    if (WORKSPACE_AGENT_NAMES.has(firstBase)) return true;
    const extracted = extractProcessName(args, proc.comm).toLowerCase();
    if (WORKSPACE_AGENT_NAMES.has(extracted)) return true;
  }

  return false;
}

/**
 * Returns true for interactive login/terminal shells, terminal emulators,
 * multiplexers, SSH daemons, BB itself, coding agents, terminal editors,
 * init/launchd/systemd, and IDEs.
 * Used both to stop ancestor walks and to protect shells/agents from kills.
 */
export function isInteractiveOrSystemProcess(
  proc: ProcessInfo | undefined,
  repoRoots: string[] = [],
): boolean {
  if (!proc) return true;
  const commLower = normalizeProcessBaseName(proc.comm);
  const commNoDash = stripLeadingLoginDash(commLower);
  if (
    INTERACTIVE_OR_SYSTEM_EXACT.has(commLower) ||
    INTERACTIVE_OR_SYSTEM_EXACT.has(commNoDash) ||
    SHELL_BASE_NAMES.has(commNoDash)
  ) {
    return true;
  }

  for (const prefix of OPEN_FILE_EXCLUDED_PREFIXES) {
    if (commLower.startsWith(prefix)) return true;
  }

  const args = proc.args ?? "";
  if (args) {
    if (isMacGuiAppBundleOutsideRepo(args, repoRoots)) return true;

    const argsLower = args.toLowerCase();
    for (const bundle of OPEN_FILE_EXCLUDED_BUNDLES) {
      if (argsLower.includes(bundle)) return true;
    }
    for (const marker of PROTECTED_AGENT_AND_IDE_SUBSTRINGS) {
      if (argsLower.includes(marker)) return true;
    }

    const tokens = tokenizeCommand(args);
    if (tokens.length > 0) {
      const firstBase = normalizeProcessBaseName(tokens[0]);
      const firstNoDash = stripLeadingLoginDash(firstBase);
      if (
        INTERACTIVE_OR_SYSTEM_EXACT.has(firstBase) ||
        INTERACTIVE_OR_SYSTEM_EXACT.has(firstNoDash) ||
        SHELL_BASE_NAMES.has(firstNoDash)
      ) {
        return true;
      }

      // Catch coding agents / editors launched via runtime interpreter (e.g. `node .../bin/claude` or `node .../pi`).
      const extracted = extractProcessName(args, proc.comm).toLowerCase();
      if (CODING_AGENTS_AND_EDITORS.has(extracted)) {
        return true;
      }
    }
  }

  return false;
}

interface ParsedShellInvocation {
  isShell: boolean;
  rejected: boolean;
  hasCFlag: boolean;
  hasScriptArg: boolean;
}

function parseShellInvocation(proc: ProcessInfo | undefined): ParsedShellInvocation {
  const notShell: ParsedShellInvocation = {
    isShell: false,
    rejected: false,
    hasCFlag: false,
    hasScriptArg: false,
  };
  if (!proc) return notShell;

  const commTrim = proc.comm.trim();
  const tokens = tokenizeCommand(proc.args);
  if (tokens.length === 0) return notShell;

  const firstBaseRaw = path.basename(tokens[0]);
  const shellName = stripLeadingLoginDash(firstBaseRaw.toLowerCase());
  const commBase = stripLeadingLoginDash(normalizeProcessBaseName(commTrim));
  if (!SHELL_BASE_NAMES.has(shellName) && !SHELL_BASE_NAMES.has(commBase)) {
    return notShell;
  }

  // Reject login shells (leading `-` in argv[0] or comm) and BB project actions.
  if (
    commTrim.startsWith("-") ||
    firstBaseRaw.startsWith("-") ||
    proc.args.toLowerCase().includes("bb-project-actions")
  ) {
    return { isShell: true, rejected: true, hasCFlag: false, hasScriptArg: false };
  }

  if (tokens.length < 2) {
    return { isShell: true, rejected: true, hasCFlag: false, hasScriptArg: false };
  }

  let hasCFlag = false;
  let firstNonOptionIdx = -1;

  // Parse shell option flags ONLY up to the first non-flag argument or `--`.
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") {
      firstNonOptionIdx = i + 1 < tokens.length ? i + 1 : -1;
      break;
    }
    if (tok === "-" || (!tok.startsWith("-") && !tok.startsWith("+"))) {
      firstNonOptionIdx = i;
      break;
    }

    // Long flags (e.g. --interactive, --login, --rcfile, --init-file)
    if (tok.startsWith("--")) {
      const lower = tok.toLowerCase();
      if (
        lower === "--interactive" ||
        lower === "--login" ||
        lower === "--rcfile" ||
        lower.startsWith("--rcfile=") ||
        lower === "--init-file" ||
        lower.startsWith("--init-file=")
      ) {
        return { isShell: true, rejected: true, hasCFlag: false, hasScriptArg: false };
      }
      continue;
    }

    // `-o <opt>` / `+o <opt>` consumes the next token as an option name.
    if (tok === "-o" || tok === "+o") {
      i += 1;
      continue;
    }

    // Short flags (`-e`, `-c`, `-ec`, `-i`, `-l`, `-ic`, `-lc`, etc.)
    if (tok.startsWith("-")) {
      const letters = tok.slice(1);
      if (letters.includes("i") || letters.includes("l")) {
        return { isShell: true, rejected: true, hasCFlag: false, hasScriptArg: false };
      }
      if (letters.includes("c")) {
        hasCFlag = true;
      }
    }
  }

  const hasScriptArg = !hasCFlag && firstNonOptionIdx !== -1;
  return {
    isShell: true,
    rejected: false,
    hasCFlag,
    hasScriptArg,
  };
}

/**
 * Returns true for non-interactive `-c` shells (e.g. `/bin/sh -c "vite"` spawned
 * by `npm run dev` or `nodemon`). Used to allow read-only walks and reloader
 * discovery to look *through* transient command shells while stopping at
 * interactive/login/BB-project-actions shells.
 */
export function isNonInteractiveDashCShell(proc: ProcessInfo | undefined): boolean {
  const parsed = parseShellInvocation(proc);
  return parsed.isShell && !parsed.rejected && parsed.hasCFlag;
}

/**
 * Returns true ONLY for non-interactive repo-scoped wrapper shells running a
 * `-c` command or repo script (e.g. `sh -c "while true; ..."` or `bash /repo/dev.sh`).
 * NEVER returns true for login shells, interactive shells, `--rcfile`/`--init-file`,
 * `bb-project-actions`, or shells without repo attribution.
 */
export function isNonInteractiveRepoWrapperShell(
  proc: ProcessInfo | undefined,
  repoRoots: string[],
  isRepoScoped = false,
): boolean {
  const parsed = parseShellInvocation(proc);
  if (!parsed.isShell || parsed.rejected) return false;
  if (!parsed.hasCFlag && !parsed.hasScriptArg) return false;
  // Require repo scoping even when `-c` is present.
  return isRepoScoped || cmdlineMatchesAnyRoot(proc!.args, repoRoots);
}

/**
 * Build protected PID set: pid <= 1, selfPid, selfPpid, and every ancestor of
 * selfPid in the process table (protecting the BB daemon & host worker).
 */
export function buildProtectedPids(
  selfPid: number,
  processes: Map<number, ProcessInfo>,
  selfPpid?: number,
): Set<number> {
  const protectedSet = new Set<number>([0, 1]);
  if (selfPid > 0) protectedSet.add(selfPid);
  if (selfPpid && selfPpid > 0) protectedSet.add(selfPpid);

  let curr = selfPid;
  const visited = new Set<number>();
  while (curr > 1 && !visited.has(curr)) {
    visited.add(curr);
    protectedSet.add(curr);
    const proc = processes.get(curr);
    if (!proc) break;
    curr = proc.ppid;
  }

  if (selfPpid && selfPpid > 1) {
    let pCurr = selfPpid;
    while (pCurr > 1 && !visited.has(pCurr)) {
      visited.add(pCurr);
      protectedSet.add(pCurr);
      const proc = processes.get(pCurr);
      if (!proc) break;
      pCurr = proc.ppid;
    }
  }

  return protectedSet;
}

function isReparentTarget(ppid: number, processes: Map<number, ProcessInfo>): boolean {
  if (ppid <= 1) return true;
  const parent = processes.get(ppid);
  if (!parent) return true;
  const commLower = normalizeProcessBaseName(parent.comm);
  if (commLower === "launchd" || commLower === "init") return true;
  if (commLower === "systemd" && (parent.pid === 1 || /\s--user\b/.test(parent.args))) {
    return true;
  }
  return false;
}

/**
 * Detect orphaned / reparented processes on both macOS and Linux, including
 * orphaned master + worker groups (even across transient `/bin/sh -c` wrappers)
 * whose repo-scoped ancestor chain terminates at init / launchd / `systemd --user`
 * subreaper or a missing PID.
 */
export function isOrphanedProcess(
  pid: number,
  processes: Map<number, ProcessInfo>,
  directMatchPid: (pid: number) => boolean,
): boolean {
  const proc = processes.get(pid);
  if (!proc) return false;
  if (isReparentTarget(proc.ppid, processes)) return true;

  let curr = proc.ppid;
  const visited = new Set<number>([pid]);

  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    if (isReparentTarget(curr, processes)) return true;
    if (visited.has(curr)) return false;
    visited.add(curr);

    const anc = processes.get(curr);
    if (!anc) return true;

    if (isInteractiveOrSystemProcess(anc)) {
      // Traverse through transient non-interactive `-c` shells (e.g. npm -> sh -c -> vite).
      if (isNonInteractiveDashCShell(anc)) {
        curr = anc.ppid;
        continue;
      }
      // A living terminal / shell / coding agent / daemon outside the repo means not orphaned.
      return false;
    }

    const sameGroup = proc.pgid > 1 && anc.pgid === proc.pgid;
    if (directMatchPid(curr) || sameGroup) {
      curr = anc.ppid;
      continue;
    }

    // Living non-repo parent (e.g. test runner, supervisor outside repo).
    return false;
  }

  return false;
}

function matchDirectSignal(
  pid: number,
  processes: Map<number, ProcessInfo>,
  repoRoots: string[],
  signals: AttributionSignals,
): "cwd" | "exe" | "cmdline" | "env" | null {
  const cwd = signals.cwds.get(pid);
  if (isPathInsideAnyRoot(cwd, repoRoots)) {
    return "cwd";
  }

  const proc = processes.get(pid);
  if (
    isPathInsideAnyRoot(signals.exes.get(pid), repoRoots) ||
    (proc && argsStartsWithAnyRoot(proc.args, repoRoots))
  ) {
    return "exe";
  }

  if (proc && cmdlineMatchesAnyRoot(proc.args, repoRoots)) {
    return "cmdline";
  }

  // If the process has a known, non-root cwd outside `repoRoots`, ignore stale
  // inherited PWD / INIT_CWD so explicit `chdir` into another repo cannot bleed across.
  const hasKnownNonRootExternalCwd = Boolean(cwd && normalizePath(cwd) !== "/");
  const env = signals.envs.get(pid);
  if (env) {
    for (const key of REPO_ENV_KEYS) {
      if (hasKnownNonRootExternalCwd && (key === "PWD" || key === "INIT_CWD")) {
        continue;
      }
      if (isPathInsideAnyRoot(env[key], repoRoots)) {
        return "env";
      }
    }
  }

  return null;
}

/**
 * Attribute listening TCP sockets to `repoRoots` using 7 ordered signals:
 * `cwd` > `exe` > `cmdline` > `env` > `ancestor` > `pgid` > `open-file`.
 */
export function attributeListeners(params: {
  listeners: ListeningSocket[];
  processes: Map<number, ProcessInfo>;
  repoRoots: string[];
  protectedPids: Set<number>;
  signals: AttributionSignals;
}): AttributedListener[] {
  const { listeners, processes, repoRoots, protectedPids, signals } = params;
  if (listeners.length === 0 || repoRoots.length === 0) return [];

  const directCache = new Map<number, "cwd" | "exe" | "cmdline" | "env" | null>();
  const getDirect = (pid: number) => {
    if (!directCache.has(pid)) {
      directCache.set(pid, matchDirectSignal(pid, processes, repoRoots, signals));
    }
    return directCache.get(pid) ?? null;
  };

  // Pre-index processes by PGID for O(1) sibling lookup.
  const byPgid = new Map<number, ProcessInfo[]>();
  for (const proc of processes.values()) {
    if (proc.pgid <= 1) continue;
    const list = byPgid.get(proc.pgid);
    if (list) list.push(proc);
    else byPgid.set(proc.pgid, [proc]);
  }

  const homeNorm = normalizePath(homedir());
  const isNeutralCwd = (cwd: string | undefined): boolean => {
    if (!cwd) return true;
    const norm = normalizePath(cwd);
    return (
      !norm ||
      norm === "/" ||
      norm === "/tmp" ||
      norm === "/private/tmp" ||
      (Boolean(homeNorm) && norm === homeNorm)
    );
  };
  const hasExternalProjectCwd = (pid: number): boolean => {
    const cwd = signals.cwds.get(pid);
    if (!cwd || isNeutralCwd(cwd)) return false;
    return !isPathInsideAnyRoot(cwd, repoRoots);
  };

  const pidSignalCache = new Map<number, MatchSignal | null>();

  const resolvePidSignal = (listener: ListeningSocket): MatchSignal | null => {
    const { pid } = listener;
    if (pidSignalCache.has(pid)) return pidSignalCache.get(pid) ?? null;

    const proc = processes.get(pid);

    // 1–4. Direct signals: cwd, exe, cmdline, env
    const direct = getDirect(pid);
    if (direct) {
      pidSignalCache.set(pid, direct);
      return direct;
    }

    // 5. Ancestor walk up to depth 8 (traversing transient `-c` shells and
    //    workspace coding agents/ACP supervisors, while stopping before
    //    interactive/login shells, terminals, IDEs, and init/launchd)
    if (proc) {
      const childInOtherProject = hasExternalProjectCwd(pid);
      let curr = proc.ppid;
      const visited = new Set<number>([pid]);
      for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
        if (curr <= 1 || visited.has(curr) || protectedPids.has(curr)) break;
        visited.add(curr);
        const anc = processes.get(curr);
        if (!anc) break;
        if (isInteractiveOrSystemProcess(anc, repoRoots)) {
          if (isNonInteractiveDashCShell(anc)) {
            if (getDirect(curr)) {
              pidSignalCache.set(pid, "ancestor");
              return "ancestor";
            }
            curr = anc.ppid;
            continue;
          }
          if (!childInOtherProject && isWorkspaceAgentProcess(anc)) {
            if (getDirect(curr)) {
              pidSignalCache.set(pid, "ancestor");
              return "ancestor";
            }
            curr = anc.ppid;
            continue;
          }
          break;
        }
        if (getDirect(curr)) {
          pidSignalCache.set(pid, "ancestor");
          return "ancestor";
        }
        curr = anc.ppid;
      }

      // 6. Non-system process group sibling check
      if (proc.pgid > 1 && !childInOtherProject) {
        const siblings = byPgid.get(proc.pgid) ?? [];
        const groupHasSystemLeader = siblings.some(
          (s) =>
            s.pid === proc.pgid &&
            (protectedPids.has(s.pid) ||
              (isInteractiveOrSystemProcess(s, repoRoots) &&
                !isWorkspaceAgentProcess(s))),
        );
        if (!groupHasSystemLeader) {
          for (const sibling of siblings) {
            if (sibling.pid === pid || protectedPids.has(sibling.pid)) continue;
            if (
              isInteractiveOrSystemProcess(sibling, repoRoots) &&
              !isWorkspaceAgentProcess(sibling)
            ) {
              continue;
            }
            if (getDirect(sibling.pid)) {
              pidSignalCache.set(pid, "pgid");
              return "pgid";
            }
          }
        }
      }
    }

    // 7. Open-file fallback (excluding known desktop apps / IDEs / browsers / OS daemons)
    if (!isExcludedFromOpenFileMatch(proc, listener.commandName, repoRoots)) {
      const files = signals.openFiles.get(pid);
      if (files && files.some((f) => isPathInsideAnyRoot(f, repoRoots))) {
        pidSignalCache.set(pid, "open-file");
        return "open-file";
      }
    }

    pidSignalCache.set(pid, null);
    return null;
  };

  const attributed: AttributedListener[] = [];
  for (const listener of listeners) {
    if (protectedPids.has(listener.pid)) continue;
    const matchedBy = resolvePidSignal(listener);
    if (!matchedBy) continue;
    const orphaned = isOrphanedProcess(
      listener.pid,
      processes,
      (p) => getDirect(p) !== null,
    );
    attributed.push({ ...listener, matchedBy, orphaned });
  }

  return attributed;
}

/**
 * Determine which unmatched listening PIDs qualify for the open-file fallback scan:
 * only non-excluded listeners whose `cwd` is unknown or `"/"` (avoids scanning
 * Postgres, Redis, Docker, or other-repo processes that have a known non-root cwd).
 */
export function selectPidsForOpenFileScan(params: {
  listeners: ListeningSocket[];
  processes: Map<number, ProcessInfo>;
  cwds: Map<number, string>;
  repoRoots: string[];
  protectedPids: Set<number>;
  alreadyMatchedPids: Set<number>;
}): number[] {
  const {
    listeners,
    processes,
    cwds,
    repoRoots,
    protectedPids,
    alreadyMatchedPids,
  } = params;
  const result = new Set<number>();
  for (const l of listeners) {
    if (protectedPids.has(l.pid) || alreadyMatchedPids.has(l.pid)) continue;
    if (isExcludedFromOpenFileMatch(processes.get(l.pid), l.commandName, repoRoots)) {
      continue;
    }
    const cwd = cwds.get(l.pid);
    const normCwd = cwd ? normalizePath(cwd) : "";
    if (
      normCwd &&
      normCwd !== "/" &&
      normCwd !== "/tmp" &&
      normCwd !== "/private/tmp"
    ) {
      continue;
    }
    result.add(l.pid);
  }
  return Array.from(result);
}

/**
 * Collapse attributed sockets by port (merging dual-stack IPv4/IPv6 & worker
 * pools into one RepoPort per port) and sort ascending by port.
 */
export function groupRepoPorts(
  attributed: AttributedListener[],
  processes: Map<number, ProcessInfo>,
): RepoPort[] {
  const byPort = new Map<number, AttributedListener[]>();
  for (const item of attributed) {
    const list = byPort.get(item.port);
    if (list) list.push(item);
    else byPort.set(item.port, [item]);
  }

  const ports: RepoPort[] = [];

  for (const [port, entries] of byPort.entries()) {
    const pidSet = new Set<number>();
    const addrSet = new Set<string>();
    let bestSignal: MatchSignal = entries[0].matchedBy;
    let anyOrphaned = false;

    for (const entry of entries) {
      pidSet.add(entry.pid);
      addrSet.add(entry.address);
      if (SIGNAL_PRIORITY[entry.matchedBy] < SIGNAL_PRIORITY[bestSignal]) {
        bestSignal = entry.matchedBy;
      }
      if (entry.orphaned) anyOrphaned = true;
    }

    const pids = Array.from(pidSet).sort((a, b) => a - b).slice(0, MAX_REPORTED_PIDS);
    const primaryPid =
      pids.find((p) => {
        const ppid = processes.get(p)?.ppid;
        return !ppid || !pidSet.has(ppid);
      }) ?? pids[0];

    const primaryProc = processes.get(primaryPid);
    const primaryEntry = entries.find((e) => e.pid === primaryPid) ?? entries[0];
    const command = (
      primaryProc?.args ||
      primaryProc?.comm ||
      primaryEntry.commandName ||
      ""
    ).trim();
    const processName = extractProcessName(
      command,
      primaryProc?.comm ?? primaryEntry.commandName,
    );

    const addresses = Array.from(addrSet)
      .sort((a, b) => {
        const rank = (addr: string) =>
          addr === "*" ? 2 : addr.includes(":") ? 1 : 0;
        const rDiff = rank(a) - rank(b);
        if (rDiff !== 0) return rDiff;
        return a < b ? -1 : a > b ? 1 : 0;
      })
      .slice(0, MAX_REPORTED_ADDRESSES);

    ports.push({
      port,
      pid: primaryPid,
      pids,
      processName,
      command: command || processName,
      addresses,
      orphaned: anyOrphaned,
      matchedBy: bestSignal,
    });
  }

  ports.sort((a, b) => a.port - b.port);
  return ports.slice(0, MAX_REPORTED_PORTS);
}

// ---------------------------------------------------------------------------
// Kill target planning & guardrails (pure)
// ---------------------------------------------------------------------------

/**
 * Guardrail for Linux `fuser -k -9 <port>/tcp`: ONLY allowed when EVERY live
 * listener on `port` is verified in `attributed`, none are protected, and no
 * unresolved/root-owned listener exists on `port`.
 */
export function canRunFuserOnPort(params: {
  listeners: ListeningSocket[];
  attributed: AttributedListener[];
  protectedPids: Set<number>;
  hasUnresolvedListener: boolean;
}): boolean {
  const { listeners, attributed, protectedPids, hasUnresolvedListener } = params;
  if (hasUnresolvedListener || listeners.length === 0 || attributed.length === 0) {
    return false;
  }
  const attributedPids = new Set(attributed.map((a) => a.pid));
  return listeners.every(
    (l) => attributedPids.has(l.pid) && !protectedPids.has(l.pid),
  );
}

/**
 * Plan the complete set of PIDs and safe PGIDs to terminate for a repo port:
 * - seed listening PIDs
 * - repo-scoped supervisor/reloader ancestors (looking past transient `-c` shells
 *   to reach repo reloaders like `nodemon`/`npm`, while NEVER touching interactive
 *   shells, login shells, `bb-project-actions`, terminals, coding agents, or editors)
 * - all recursive descendants of every target PID
 * - safe process groups (`pgid === targetPid` with no protected PIDs or interactive shells)
 *
 * Returns `targetPids` ordered top-down (supervisors before children) to prevent
 * respawn races when signaling.
 */
export function planKillTargets(params: {
  seedPids: number[];
  processes: Map<number, ProcessInfo>;
  protectedPids: Set<number>;
  repoRoots: string[];
  isRepoScopedPid: (pid: number) => boolean;
  escalateWrapperShells?: boolean;
}): KillTargetPlan {
  const {
    seedPids,
    processes,
    protectedPids,
    repoRoots,
    isRepoScopedPid,
    escalateWrapperShells = false,
  } = params;

  const targets = new Set<number>();
  for (const pid of seedPids) {
    if (pid > 1 && !protectedPids.has(pid)) {
      targets.add(pid);
    }
  }

  // 1. Walk up ancestors to include repo-scoped supervisors / reloaders.
  for (const seedPid of Array.from(targets)) {
    let curr = processes.get(seedPid)?.ppid ?? 0;
    const visited = new Set<number>([seedPid]);
    for (let depth = 0; depth < MAX_KILL_ANCESTOR_DEPTH; depth++) {
      if (curr <= 1 || visited.has(curr) || protectedPids.has(curr)) break;
      visited.add(curr);
      const anc = processes.get(curr);
      if (!anc) break;

      if (isInteractiveOrSystemProcess(anc, repoRoots)) {
        if (
          escalateWrapperShells &&
          isNonInteractiveRepoWrapperShell(anc, repoRoots, isRepoScopedPid(curr))
        ) {
          targets.add(curr);
          curr = anc.ppid;
          continue;
        }
        // Look *past* a transient non-interactive `-c` shell (e.g. `nodemon -> sh -c -> node`)
        // without adding the shell itself unless a repo reloader sits above it
        // (in which case Step 2 descendants will include it) or Pass 3 escalates.
        if (isNonInteractiveDashCShell(anc)) {
          curr = anc.ppid;
          continue;
        }
        break;
      }

      if (isRepoScopedPid(curr)) {
        targets.add(curr);
        curr = anc.ppid;
        continue;
      }

      break;
    }
  }

  // 2. Collect all recursive descendants of every target PID.
  const childrenByPpid = new Map<number, number[]>();
  for (const proc of processes.values()) {
    if (proc.ppid <= 0) continue;
    const list = childrenByPpid.get(proc.ppid);
    if (list) list.push(proc.pid);
    else childrenByPpid.set(proc.ppid, [proc.pid]);
  }

  const queue = Array.from(targets);
  while (queue.length > 0) {
    const parentPid = queue.shift()!;
    const children = childrenByPpid.get(parentPid);
    if (!children) continue;
    for (const childPid of children) {
      if (childPid <= 1 || protectedPids.has(childPid) || targets.has(childPid)) {
        continue;
      }
      const childProc = processes.get(childPid);
      // Never descend into interactive shells, terminals, coding agents, or editors.
      if (
        childProc &&
        isInteractiveOrSystemProcess(childProc, repoRoots) &&
        !isNonInteractiveDashCShell(childProc) &&
        !(
          escalateWrapperShells &&
          isNonInteractiveRepoWrapperShell(
            childProc,
            repoRoots,
            isRepoScopedPid(childPid),
          )
        )
      ) {
        continue;
      }
      targets.add(childPid);
      queue.push(childPid);
    }
  }

  // 3. Collect safe PGIDs owned by target PIDs (`pid === pgid`).
  const membersByPgid = new Map<number, ProcessInfo[]>();
  for (const proc of processes.values()) {
    if (proc.pgid <= 1) continue;
    const list = membersByPgid.get(proc.pgid);
    if (list) list.push(proc);
    else membersByPgid.set(proc.pgid, [proc]);
  }

  const safePgids = new Set<number>();
  for (const pid of targets) {
    const pgid = processes.get(pid)?.pgid;
    if (!pgid || pgid <= 1 || !targets.has(pgid) || safePgids.has(pgid)) continue;
    const members = membersByPgid.get(pgid) ?? [];
    const unsafe = members.some((member) => {
      if (protectedPids.has(member.pid)) return true;
      if (isInteractiveOrSystemProcess(member, repoRoots)) {
        if (isNonInteractiveDashCShell(member) && targets.has(member.pid)) {
          return false;
        }
        if (
          escalateWrapperShells &&
          isNonInteractiveRepoWrapperShell(
            member,
            repoRoots,
            isRepoScopedPid(member.pid),
          )
        ) {
          return false;
        }
        return true;
      }
      return false;
    });
    if (!unsafe) {
      safePgids.add(pgid);
    }
  }

  // 4. Order target PIDs top-down (supervisors/ancestors first, then descendants).
  const depthInTargets = (pid: number): number => {
    let depth = 0;
    let curr = processes.get(pid)?.ppid ?? 0;
    const seen = new Set<number>([pid]);
    while (curr > 1 && !seen.has(curr)) {
      seen.add(curr);
      if (targets.has(curr)) depth++;
      curr = processes.get(curr)?.ppid ?? 0;
    }
    return depth;
  };

  const targetPids = Array.from(targets).sort((a, b) => {
    const dDiff = depthInTargets(a) - depthInTargets(b);
    return dDiff !== 0 ? dDiff : a - b;
  });

  const targetPgids = Array.from(safePgids).sort((a, b) => a - b);

  return { targetPids, targetPgids };
}

// ---------------------------------------------------------------------------
// Platform command execution & OS inspection
// ---------------------------------------------------------------------------

function execCommandAllowExit(
  command: string,
  args: string[],
  timeout = EXEC_TIMEOUT_MS,
): Promise<{
  stdout: string;
  code: number | null;
  failedToSpawn: boolean;
  timedOut: boolean;
}> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout, maxBuffer: EXEC_MAX_BUFFER, encoding: "utf8" },
      (error, stdout) => {
        const out = typeof stdout === "string" ? stdout : "";
        if (!error) {
          resolve({ stdout: out, code: 0, failedToSpawn: false, timedOut: false });
          return;
        }
        const errCode = (error as NodeJS.ErrnoException).code;
        const failedToSpawn = errCode === "ENOENT" || errCode === "EACCES";
        const timedOut = Boolean(
          error.killed || error.signal === "SIGTERM" || error.signal === "SIGKILL",
        );
        const exitCode = typeof error.code === "number" ? error.code : null;
        resolve({ stdout: out, code: exitCode, failedToSpawn, timedOut });
      },
    );
  });
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function listLinuxProcNetListeners(
  filterPort?: number,
): Promise<ListeningScanResult> {
  const [tcp4, tcp6] = await Promise.all([
    readFile("/proc/net/tcp", "utf8").catch(() => ""),
    readFile("/proc/net/tcp6", "utf8").catch(() => ""),
  ]);

  const rows = [
    ...parseProcNetTcp(tcp4, false),
    ...parseProcNetTcp(tcp6, true),
  ].filter((r) => (filterPort === undefined ? true : r.port === filterPort));

  if (rows.length === 0) {
    return { listeners: [], hasUnresolvedListener: false };
  }

  const rowsByInode = new Map<string, Array<{ port: number; address: string }>>();
  for (const row of rows) {
    const list = rowsByInode.get(row.inode);
    if (list) list.push({ port: row.port, address: row.address });
    else rowsByInode.set(row.inode, [{ port: row.port, address: row.address }]);
  }

  const listeners: ListeningSocket[] = [];
  const seen = new Set<string>();
  const resolvedInodes = new Set<string>();
  const procEntries = await readdir("/proc").catch(() => [] as string[]);
  const pids = procEntries.filter((e) => /^\d+$/.test(e)).map(Number);

  // Inspect /proc/<pid>/fd in bounded chunks so we don't exhaust file descriptors.
  for (const chunk of chunkArray(pids, 32)) {
    await Promise.all(
      chunk.map(async (pid) => {
        const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
        if (fds.length === 0) return;
        fds.sort((a, b) => Number(a) - Number(b));
        const links = await Promise.all(
          fds.slice(0, 512).map((fd) =>
            readlink(`/proc/${pid}/fd/${fd}`).catch(() => ""),
          ),
        );
        for (const target of links) {
          const m = target.match(/^socket:\[(\d+)\]$/);
          if (!m) continue;
          const matches = rowsByInode.get(m[1]);
          if (!matches) continue;
          resolvedInodes.add(m[1]);
          for (const sock of matches) {
            const key = `${pid}|${sock.port}|${sock.address}`;
            if (!seen.has(key)) {
              seen.add(key);
              listeners.push({ pid, port: sock.port, address: sock.address });
            }
          }
        }
      }),
    );
  }

  const hasUnresolvedListener = Array.from(rowsByInode.keys()).some(
    (inode) => !resolvedInodes.has(inode),
  );

  return { listeners, hasUnresolvedListener };
}

async function listListeningSocketsWithMeta(
  filterPort?: number,
): Promise<ListeningScanResult> {
  if (process.platform === "darwin") {
    const tcpSpec = filterPort !== undefined ? `-iTCP:${filterPort}` : "-iTCP";
    const res = await execCommandAllowExit("lsof", [
      "-nP",
      tcpSpec,
      "-sTCP:LISTEN",
      "-F",
      "pcnPT",
    ]);
    if ((res.timedOut || res.failedToSpawn) && !res.stdout.trim()) {
      return { listeners: [], hasUnresolvedListener: false, scanFailed: true };
    }
    const parsed = parseLsofListeners(res.stdout);
    const listeners =
      filterPort !== undefined
        ? parsed.filter((s) => s.port === filterPort)
        : parsed;
    return { listeners, hasUnresolvedListener: false, scanFailed: res.timedOut };
  }

  if (process.platform === "linux") {
    const ssArgs =
      filterPort !== undefined
        ? ["-tlnp", "sport", "=", `:${filterPort}`]
        : ["-tlnp"];
    const ssRes = await execCommandAllowExit("ss", ssArgs);
    let ssUnresolved = false;

    if (!ssRes.failedToSpawn && ssRes.stdout.trim()) {
      const parsed = parseSsListenersWithMeta(ssRes.stdout, filterPort);
      if (!parsed.hasUnresolvedListener) {
        return parsed;
      }
      ssUnresolved = true;
      // Try /proc fallback to resolve current-user PIDs that `ss` omitted,
      // merging any resolved listeners while retaining `hasUnresolvedListener`
      // if root/other-user sockets remain unresolved.
      const procScan = await listLinuxProcNetListeners(filterPort);
      const merged = new Map<string, ListeningSocket>();
      for (const s of [...parsed.listeners, ...procScan.listeners]) {
        merged.set(`${s.pid}|${s.port}|${s.address}`, s);
      }
      return {
        listeners: Array.from(merged.values()),
        hasUnresolvedListener:
          procScan.hasUnresolvedListener || (ssUnresolved && merged.size === 0),
      };
    }

    const tcpSpec = filterPort !== undefined ? `-iTCP:${filterPort}` : "-iTCP";
    const lsofRes = await execCommandAllowExit("lsof", [
      "-nP",
      tcpSpec,
      "-sTCP:LISTEN",
      "-F",
      "pcnPT",
    ]);
    if (!lsofRes.failedToSpawn && lsofRes.stdout.trim()) {
      const parsed = parseLsofListeners(lsofRes.stdout);
      const listeners =
        filterPort !== undefined
          ? parsed.filter((s) => s.port === filterPort)
          : parsed;
      return { listeners, hasUnresolvedListener: false };
    }

    return listLinuxProcNetListeners(filterPort);
  }

  return { listeners: [], hasUnresolvedListener: false };
}

async function snapshotProcessTable(): Promise<Map<number, ProcessInfo>> {
  if (process.platform === "darwin") {
    const [metaRes, argsRes] = await Promise.all([
      execCommandAllowExit("ps", [
        "-axwwo",
        "pid=,ppid=,pgid=,uid=,stat=,ucomm=",
      ]),
      execCommandAllowExit("ps", ["-axwwo", "pid=,args="]),
    ]);
    return parsePsTables(metaRes.stdout, argsRes.stdout);
  }
  if (process.platform === "linux") {
    const [metaRes, argsRes] = await Promise.all([
      execCommandAllowExit("ps", [
        "-eww",
        "-o",
        "pid=,ppid=,pgid=,uid=,stat=,comm=",
      ]),
      execCommandAllowExit("ps", ["-eww", "-o", "pid=,args="]),
    ]);
    return parsePsTables(metaRes.stdout, argsRes.stdout);
  }
  return new Map();
}

function collectCandidateSignalPids(
  seedPids: number[],
  processes: Map<number, ProcessInfo>,
  protectedPids: Set<number>,
): number[] {
  const candidates = new Set<number>();
  const pgids = new Set<number>();

  for (const seedPid of seedPids) {
    if (seedPid <= 1 || protectedPids.has(seedPid)) continue;
    candidates.add(seedPid);
    const proc = processes.get(seedPid);
    if (!proc) continue;

    if (proc.pgid > 1) pgids.add(proc.pgid);

    let curr = proc.ppid;
    const visited = new Set<number>([seedPid]);
    for (let depth = 0; depth < MAX_KILL_ANCESTOR_DEPTH; depth++) {
      if (curr <= 1 || visited.has(curr) || protectedPids.has(curr)) break;
      visited.add(curr);
      const anc = processes.get(curr);
      if (!anc) break;
      if (isInteractiveOrSystemProcess(anc)) {
        // Traverse through non-interactive `-c` shells and workspace coding agents
        // so parents like `npm run dev`, `nodemon`, `pi`, or `agy_acp_server`
        // get their cwd/exe/env fetched for child attribution.
        if (isNonInteractiveDashCShell(anc) || isWorkspaceAgentProcess(anc)) {
          candidates.add(curr);
          curr = anc.ppid;
          continue;
        }
        // Still collect cwd/env for non-interactive script wrapper shells (`sh dev.sh`).
        const parsed = parseShellInvocation(anc);
        if (parsed.isShell && !parsed.rejected && parsed.hasScriptArg) {
          candidates.add(curr);
        }
        break;
      }
      candidates.add(curr);
      curr = anc.ppid;
    }
  }

  // Include non-system PGID siblings (and workspace agents) so detached group attribution checks cwd/exe/env too.
  if (pgids.size > 0) {
    for (const proc of processes.values()) {
      if (proc.pgid <= 1 || !pgids.has(proc.pgid)) continue;
      if (
        protectedPids.has(proc.pid) ||
        (isInteractiveOrSystemProcess(proc) && !isWorkspaceAgentProcess(proc))
      ) {
        continue;
      }
      candidates.add(proc.pid);
    }
  }

  return Array.from(candidates);
}

async function fetchDirectSignals(
  pids: number[],
): Promise<{
  cwds: Map<number, string>;
  exes: Map<number, string>;
  envs: Map<number, Record<string, string>>;
}> {
  const cwds = new Map<number, string>();
  const exes = new Map<number, string>();
  const envs = new Map<number, Record<string, string>>();
  if (pids.length === 0) return { cwds, exes, envs };

  if (process.platform === "darwin") {
    const chunks = chunkArray(pids, 100);
    await Promise.all(
      chunks.map(async (chunk) => {
        const pidArg = chunk.join(",");
        const [lsofRes, envRes] = await Promise.all([
          execCommandAllowExit("lsof", [
            "-nP",
            "-l",
            "-a",
            "-p",
            pidArg,
            "-d",
            "cwd,txt",
            "-F",
            "fn",
          ]),
          execCommandAllowExit("ps", ["eww", "-o", "pid=,command=", "-p", pidArg]),
        ]);

        const parsedPaths = parseLsofPathsByFd(lsofRes.stdout);
        for (const [k, v] of parsedPaths.cwds) cwds.set(k, v);
        for (const [k, v] of parsedPaths.exes) exes.set(k, v);
        const parsedEnvs = parsePsEnvOutput(envRes.stdout);
        for (const [k, v] of parsedEnvs) envs.set(k, v);
      }),
    );
    return { cwds, exes, envs };
  }

  if (process.platform === "linux") {
    for (const chunk of chunkArray(pids, 32)) {
      await Promise.all(
        chunk.map(async (pid) => {
          const [cwdPath, exePath, envRaw] = await Promise.all([
            readlink(`/proc/${pid}/cwd`).catch(() => ""),
            readlink(`/proc/${pid}/exe`).catch(() => ""),
            readFile(`/proc/${pid}/environ`, "utf8").catch(() => ""),
          ]);
          if (cwdPath) cwds.set(pid, normalizePath(stripDeletedSuffix(cwdPath)));
          if (exePath) exes.set(pid, normalizePath(stripDeletedSuffix(exePath)));
          if (envRaw) {
            const parsed = parseProcEnviron(envRaw);
            if (Object.keys(parsed).length > 0) envs.set(pid, parsed);
          }
        }),
      );
    }
  }

  return { cwds, exes, envs };
}

async function fetchOpenFiles(pids: number[]): Promise<Map<number, string[]>> {
  const openFiles = new Map<number, string[]>();
  if (pids.length === 0) return openFiles;

  if (process.platform === "darwin") {
    for (const chunk of chunkArray(pids, 50)) {
      const { stdout } = await execCommandAllowExit(
        "lsof",
        ["-nP", "-l", "-a", "-p", chunk.join(","), "-F", "fn"],
        2500,
      );
      const parsed = parseLsofPathsByFd(stdout);
      for (const [pid, files] of parsed.openFiles) {
        openFiles.set(pid, files);
      }
    }
    return openFiles;
  }

  if (process.platform === "linux") {
    for (const chunk of chunkArray(pids, 16)) {
      await Promise.all(
        chunk.map(async (pid) => {
          const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
          if (fds.length === 0) return;
          fds.sort((a, b) => Number(a) - Number(b));
          const targets = await Promise.all(
            fds.slice(0, 512).map((fd) =>
              readlink(`/proc/${pid}/fd/${fd}`).catch(() => ""),
            ),
          );
          const unique = new Set<string>();
          for (const rawTarget of targets) {
            const t = stripDeletedSuffix(rawTarget);
            if (
              !t.startsWith("/") ||
              t.startsWith("/dev/") ||
              t.startsWith("/proc/") ||
              t.startsWith("/sys/")
            ) {
              continue;
            }
            unique.add(normalizePath(t));
          }
          if (unique.size > 0) openFiles.set(pid, Array.from(unique));
        }),
      );
    }
  }

  return openFiles;
}

async function inspectRepoListeners(
  repoRoots: string[],
  filterPort?: number,
): Promise<{
  listeners: ListeningSocket[];
  hasUnresolvedListener: boolean;
  scanFailed: boolean;
  processes: Map<number, ProcessInfo>;
  protectedPids: Set<number>;
  signals: AttributionSignals;
  attributed: AttributedListener[];
}> {
  const [scan, processes] = await Promise.all([
    listListeningSocketsWithMeta(filterPort),
    snapshotProcessTable(),
  ]);
  const { listeners, hasUnresolvedListener } = scan;
  const scanFailed = Boolean(scan.scanFailed) || processes.size === 0;

  const protectedPids = buildProtectedPids(process.pid, processes, process.ppid);
  const emptySignals: AttributionSignals = {
    cwds: new Map(),
    exes: new Map(),
    envs: new Map(),
    openFiles: new Map(),
  };

  if (listeners.length === 0 || repoRoots.length === 0) {
    return {
      listeners,
      hasUnresolvedListener,
      scanFailed,
      processes,
      protectedPids,
      signals: emptySignals,
      attributed: [],
    };
  }

  const listenerPids = Array.from(
    new Set(listeners.map((l) => l.pid).filter((pid) => !protectedPids.has(pid))),
  );
  const candidatePids = collectCandidateSignalPids(listenerPids, processes, protectedPids);
  const { cwds, exes, envs } = await fetchDirectSignals(candidatePids);
  const signals: AttributionSignals = { cwds, exes, envs, openFiles: new Map() };

  // First attribution pass (without expensive open-file scans).
  let attributed = attributeListeners({
    listeners,
    processes,
    repoRoots,
    protectedPids,
    signals,
  });

  // Only scan open files for non-excluded unmatched listeners whose cwd is "/", "/tmp", or unknown.
  const matchedPidSet = new Set(attributed.map((a) => a.pid));
  const unmatchedForOpenFiles = selectPidsForOpenFileScan({
    listeners,
    processes,
    cwds,
    repoRoots,
    protectedPids,
    alreadyMatchedPids: matchedPidSet,
  });

  if (unmatchedForOpenFiles.length > 0) {
    signals.openFiles = await fetchOpenFiles(unmatchedForOpenFiles);
    attributed = attributeListeners({
      listeners,
      processes,
      repoRoots,
      protectedPids,
      signals,
    });
  }

  return {
    listeners,
    hasUnresolvedListener,
    scanFailed,
    processes,
    protectedPids,
    signals,
    attributed,
  };
}

// ---------------------------------------------------------------------------
// Public API: Discovery & Relentless Force-Kill
// ---------------------------------------------------------------------------

/**
 * Discover all listening TCP ports attributed to `repoPath`, along with a
 * `scanFailed` indicator so callers can distinguish a real 0-port state from a
 * transient OS command timeout/failure.
 */
export async function discoverRepoPortsWithMeta(
  repoPath: string | null | undefined,
): Promise<{ ports: RepoPort[]; scanFailed: boolean }> {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return { ports: [], scanFailed: false };
  }
  try {
    const repoRoots = await resolveRepoRoots(repoPath);
    if (repoRoots.length === 0) return { ports: [], scanFailed: false };
    const { processes, attributed, scanFailed } = await inspectRepoListeners(repoRoots);
    return {
      ports: groupRepoPorts(attributed, processes),
      scanFailed,
    };
  } catch {
    return { ports: [], scanFailed: true };
  }
}

/**
 * Discover all listening TCP ports attributed to `repoPath`.
 * Degrades gracefully to `[]` on unsupported platforms or errors.
 */
export async function discoverRepoPorts(
  repoPath: string | null | undefined,
): Promise<RepoPort[]> {
  const { ports } = await discoverRepoPortsWithMeta(repoPath);
  return ports;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function isPidAlive(
  pid: number,
  processes?: Map<number, ProcessInfo>,
): boolean {
  if (pid <= 1) return false;
  if (processes) {
    const proc = processes.get(pid);
    if (proc && isZombieProcess(proc)) return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Filter a set of PIDs to those genuinely alive (excluding zombies `Z` which
 * still respond to `kill(pid, 0)` until reaped).
 */
async function filterNonZombieAlivePids(pids: Iterable<number>): Promise<number[]> {
  const candidates: number[] = [];
  for (const pid of pids) {
    if (isPidAlive(pid)) candidates.push(pid);
  }
  if (candidates.length === 0) return [];

  if (process.platform === "darwin" || process.platform === "linux") {
    const { stdout } = await execCommandAllowExit(
      "ps",
      ["-o", "pid=,stat=", "-p", candidates.join(",")],
      1500,
    );
    if (stdout.trim()) {
      const statByPid = new Map<number, string>();
      for (const line of stdout.split(/\r?\n/)) {
        const m = line.match(/^\s*(\d+)\s+(\S+)/);
        if (m) statByPid.set(Number(m[1]), m[2]);
      }
      return candidates.filter((pid) => {
        const stat = statByPid.get(pid);
        if (!stat) return false;
        return !stat.toUpperCase().startsWith("Z");
      });
    }
  }

  return candidates;
}

function tryKillSignal(
  target: number,
  signal: "SIGTERM" | "SIGKILL",
): "ok" | "esrch" | "eperm" | "err" {
  try {
    process.kill(target, signal);
    return "ok";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "esrch";
    if (code === "EPERM") return "eperm";
    return "err";
  }
}

function findNonInteractiveWrapperAncestors(
  seedPids: number[],
  processes: Map<number, ProcessInfo>,
  protectedPids: Set<number>,
  repoRoots: string[],
  isRepoScopedPid: (pid: number) => boolean,
): number[] {
  const wrappers = new Set<number>();
  for (const seedPid of seedPids) {
    let curr = processes.get(seedPid)?.ppid ?? 0;
    const visited = new Set<number>([seedPid]);
    for (let depth = 0; depth < MAX_KILL_ANCESTOR_DEPTH; depth++) {
      if (curr <= 1 || visited.has(curr) || protectedPids.has(curr)) break;
      visited.add(curr);
      const anc = processes.get(curr);
      if (!anc) break;
      if (isInteractiveOrSystemProcess(anc, repoRoots)) {
        if (isNonInteractiveRepoWrapperShell(anc, repoRoots, isRepoScopedPid(curr))) {
          wrappers.add(curr);
          curr = anc.ppid;
          continue;
        }
        if (isNonInteractiveDashCShell(anc)) {
          curr = anc.ppid;
          continue;
        }
        break;
      }
      if (isRepoScopedPid(curr)) {
        curr = anc.ppid;
        continue;
      }
      break;
    }
  }
  return Array.from(wrappers);
}

async function pollTargetsAndPortClear(
  port: number,
  trackedTargets: Set<number>,
  maxWaitMs: number,
  intervalMs: number,
): Promise<{ scan: ListeningScanResult; anyTrackedAlive: boolean }> {
  const deadline = Date.now() + maxWaitMs;
  let scan: ListeningScanResult = { listeners: [], hasUnresolvedListener: false };
  let anyTrackedAlive = false;

  while (true) {
    scan = await listListeningSocketsWithMeta(port);
    const alive = await filterNonZombieAlivePids(trackedTargets);
    anyTrackedAlive = alive.length > 0;
    if (
      scan.listeners.length === 0 &&
      !scan.hasUnresolvedListener &&
      !anyTrackedAlive
    ) {
      return { scan, anyTrackedAlive };
    }
    if (Date.now() >= deadline) {
      return { scan, anyTrackedAlive };
    }
    await sleep(intervalMs);
  }
}

/**
 * Confirm that no repo-attributed listener respawns on `port` during `waitMs`.
 * Returns `true` if `port` stays free of repo-attributed (and unresolved) listeners.
 */
async function confirmNoRepoRespawn(
  port: number,
  repoRoots: string[],
  waitMs: number,
): Promise<{ clear: boolean; respawned: boolean }> {
  const deadline = Date.now() + waitMs;
  while (true) {
    const scan = await listListeningSocketsWithMeta(port);
    if (scan.hasUnresolvedListener) {
      return { clear: false, respawned: false };
    }
    if (scan.listeners.length > 0) {
      const snap = await inspectRepoListeners(repoRoots, port);
      if (snap.attributed.length > 0) {
        return { clear: false, respawned: true };
      }
      if (snap.hasUnresolvedListener) {
        return { clear: false, respawned: false };
      }
      // Only foreign (non-repo) listener(s) exist on this port — do NOT touch them.
      return { clear: true, respawned: false };
    }
    if (Date.now() >= deadline) {
      return { clear: true, respawned: false };
    }
    await sleep(Math.min(50, Math.max(10, deadline - Date.now())));
  }
}

/**
 * Relentlessly force-kill all processes (and their repo-scoped supervisors /
 * descendants / process groups) owning `port` inside `repoPath`.
 */
export async function forceKillRepoPort(
  options: KillPortOptions,
): Promise<KillPortResult> {
  const { port, repoPath } = options;

  // Defense-in-depth TCP port validation.
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      port,
      stopped: false,
      killedPids: [],
      remainingPids: [],
      error: `Invalid TCP port: ${port}`,
    };
  }

  if (process.platform !== "darwin" && process.platform !== "linux") {
    return {
      port,
      stopped: false,
      killedPids: [],
      remainingPids: [],
      error: `Force-kill is not supported on platform "${process.platform}"`,
    };
  }

  const repoRoots = await resolveRepoRoots(repoPath);
  const initial = await inspectRepoListeners(repoRoots, port);

  if (initial.listeners.length === 0) {
    if (initial.hasUnresolvedListener) {
      return {
        port,
        stopped: false,
        killedPids: [],
        remainingPids: [],
        error: "Permission denied (process owned by another user or root)",
      };
    }
    return {
      port,
      stopped: true,
      killedPids: [],
      remainingPids: [],
      error: null,
    };
  }

  const livePidsInitial = Array.from(
    new Set(initial.listeners.map((l) => l.pid)),
  ).sort((a, b) => a - b);

  if (repoRoots.length === 0) {
    return {
      port,
      stopped: false,
      killedPids: [],
      remainingPids: livePidsInitial.slice(0, MAX_REPORTED_PIDS),
      error: "Repository path is unavailable to verify port ownership",
    };
  }

  // Strict ownership guardrail: ONLY repo-attributed live listeners may be targeted.
  if (initial.attributed.length === 0) {
    return {
      port,
      stopped: false,
      killedPids: [],
      remainingPids: livePidsInitial.slice(0, MAX_REPORTED_PIDS),
      error: "Port is not owned by a process in this repository",
    };
  }

  const allKilledPids = new Set<number>();
  let sawEperm = false;
  let respawnDetected = false;

  const isRepoScopedFactory = (
    processes: Map<number, ProcessInfo>,
    signals: AttributionSignals,
  ) => {
    const cache = new Map<number, boolean>();
    return (pid: number): boolean => {
      if (cache.has(pid)) return cache.get(pid)!;
      const direct = matchDirectSignal(pid, processes, repoRoots, signals) !== null;
      cache.set(pid, direct);
      return direct;
    };
  };

  const signalPlan = async (
    plan: KillTargetPlan,
    signal: "SIGTERM" | "SIGKILL",
    useKillBinaryFallback: boolean,
  ) => {
    // Signal individual targets top-down FIRST (kills supervisors before children)
    // and safe process groups to eliminate detached siblings.
    for (const pid of plan.targetPids) {
      const res = tryKillSignal(pid, signal);
      if (res === "ok") allKilledPids.add(pid);
      else if (res === "eperm") sawEperm = true;
    }
    for (const pgid of plan.targetPgids) {
      const res = tryKillSignal(-pgid, signal);
      if (res === "eperm") sawEperm = true;
    }

    if (useKillBinaryFallback && signal === "SIGKILL") {
      const survivors = await filterNonZombieAlivePids(plan.targetPids);
      if (survivors.length > 0) {
        await execCommandAllowExit(
          "kill",
          ["-9", ...survivors.map(String)],
          2000,
        );
        for (const pid of survivors) allKilledPids.add(pid);
      }
    }
  };

  const initialIsRepoScoped = isRepoScopedFactory(initial.processes, initial.signals);
  // Strict: ONLY attributed live listeners (never unattributed hintPids).
  const initialSeeds = Array.from(new Set(initial.attributed.map((a) => a.pid)));

  // Note non-interactive wrapper shells only to tune stability-check duration;
  // NEVER block Pass 1/2 completion on them or kill them unless a repo listener
  // actually respawns on `port`.
  const observedWrapperShells = new Set<number>(
    findNonInteractiveWrapperAncestors(
      initialSeeds,
      initial.processes,
      initial.protectedPids,
      repoRoots,
      initialIsRepoScoped,
    ),
  );

  // ---------------- Pass 1: Graceful SIGTERM ----------------
  const pass1Plan = planKillTargets({
    seedPids: initialSeeds,
    processes: initial.processes,
    protectedPids: initial.protectedPids,
    repoRoots,
    isRepoScopedPid: initialIsRepoScoped,
    escalateWrapperShells: false,
  });

  await signalPlan(pass1Plan, "SIGTERM", false);
  const pass1Tracked = new Set(pass1Plan.targetPids);
  const pass1Check = await pollTargetsAndPortClear(port, pass1Tracked, 250, 50);

  if (!pass1Check.anyTrackedAlive) {
    const confirmWait = observedWrapperShells.size > 0 ? 250 : 60;
    const confirm = await confirmNoRepoRespawn(port, repoRoots, confirmWait);
    if (confirm.clear) {
      return {
        port,
        stopped: true,
        killedPids: Array.from(allKilledPids)
          .sort((a, b) => a - b)
          .slice(0, MAX_KILLED_PIDS),
        remainingPids: [],
        error: null,
      };
    }
    if (confirm.respawned) respawnDetected = true;
  }

  // ---------------- Pass 2: Immediate SIGKILL ----------------
  {
    const snap = await inspectRepoListeners(repoRoots, port);
    const snapIsRepoScoped = isRepoScopedFactory(snap.processes, snap.signals);
    // Strict: ONLY repo-attributed live listeners!
    const liveSeeds = snap.attributed.map((a) => a.pid);
    for (const w of findNonInteractiveWrapperAncestors(
      liveSeeds,
      snap.processes,
      snap.protectedPids,
      repoRoots,
      snapIsRepoScoped,
    )) {
      observedWrapperShells.add(w);
    }
    const survivingTargets = Array.from(allKilledPids).filter(
      (pid) => !snap.protectedPids.has(pid) && isPidAlive(pid, snap.processes),
    );
    const seeds = Array.from(new Set([...liveSeeds, ...survivingTargets]));

    if (seeds.length > 0) {
      const pass2Plan = planKillTargets({
        seedPids: seeds,
        processes: snap.processes,
        protectedPids: snap.protectedPids,
        repoRoots,
        isRepoScopedPid: snapIsRepoScoped,
        escalateWrapperShells: false,
      });
      await signalPlan(pass2Plan, "SIGKILL", true);
      const tracked = new Set([...allKilledPids, ...pass2Plan.targetPids]);
      const check = await pollTargetsAndPortClear(port, tracked, 300, 50);
      if (!check.anyTrackedAlive) {
        const confirmWait = observedWrapperShells.size > 0 ? 250 : 80;
        const confirm = await confirmNoRepoRespawn(port, repoRoots, confirmWait);
        if (confirm.clear) {
          return {
            port,
            stopped: true,
            killedPids: Array.from(allKilledPids)
              .sort((a, b) => a - b)
              .slice(0, MAX_KILLED_PIDS),
            remainingPids: [],
            error: null,
          };
        }
        if (confirm.respawned) respawnDetected = true;
      }
    } else if (!snap.hasUnresolvedListener) {
      return {
        port,
        stopped: true,
        killedPids: Array.from(allKilledPids)
          .sort((a, b) => a - b)
          .slice(0, MAX_KILLED_PIDS),
        remainingPids: [],
        error: null,
      };
    }
  }

  // ---------------- Pass 3: Respawn-buster (up to 3 rounds) ----------------
  for (let round = 0; round < 3; round++) {
    const snap = await inspectRepoListeners(repoRoots, port);
    const snapIsRepoScoped = isRepoScopedFactory(snap.processes, snap.signals);
    // Strict: ONLY repo-attributed live listeners!
    const liveSeeds = snap.attributed.map((a) => a.pid);
    if (liveSeeds.length > 0) respawnDetected = true;

    for (const w of findNonInteractiveWrapperAncestors(
      liveSeeds,
      snap.processes,
      snap.protectedPids,
      repoRoots,
      snapIsRepoScoped,
    )) {
      observedWrapperShells.add(w);
    }

    const survivingTargets = Array.from(allKilledPids).filter(
      (pid) => !snap.protectedPids.has(pid) && isPidAlive(pid, snap.processes),
    );
    // Only pull observed wrapper shells into Pass 3 if a repo listener actually respawned.
    const survivingWrappers = respawnDetected
      ? Array.from(observedWrapperShells).filter(
          (pid) =>
            !snap.protectedPids.has(pid) &&
            isPidAlive(pid, snap.processes) &&
            isNonInteractiveRepoWrapperShell(
              snap.processes.get(pid),
              repoRoots,
              snapIsRepoScoped(pid),
            ),
        )
      : [];

    if (
      liveSeeds.length === 0 &&
      survivingTargets.length === 0 &&
      survivingWrappers.length === 0
    ) {
      const confirm = await confirmNoRepoRespawn(port, repoRoots, 80);
      if (confirm.clear) break;
    }

    const seeds = Array.from(
      new Set([...liveSeeds, ...survivingTargets, ...survivingWrappers]),
    );
    if (seeds.length > 0) {
      const pass3Plan = planKillTargets({
        seedPids: seeds,
        processes: snap.processes,
        protectedPids: snap.protectedPids,
        repoRoots,
        isRepoScopedPid: snapIsRepoScoped,
        escalateWrapperShells: respawnDetected,
      });
      await signalPlan(pass3Plan, "SIGKILL", true);
    }

    // Linux fallback: `fuser -k -9 <port>/tcp` ONLY when EVERY live listener on
    // `port` is verified repo-attributed, none are protected, and no unresolved
    // listener exists on `port`.
    if (process.platform === "linux") {
      const fuserSnap = await inspectRepoListeners(repoRoots, port);
      if (canRunFuserOnPort(fuserSnap)) {
        await execCommandAllowExit("fuser", ["-k", "-9", `${port}/tcp`], 2000);
      }
    }

    const tracked = new Set(allKilledPids);
    const check = await pollTargetsAndPortClear(port, tracked, 250, 50);
    if (!check.anyTrackedAlive) {
      const confirm = await confirmNoRepoRespawn(port, repoRoots, 80);
      if (confirm.clear) break;
      if (confirm.respawned) respawnDetected = true;
    }
  }

  // ---------------- Final Verification ----------------
  const finalSnap = await inspectRepoListeners(repoRoots, port);
  const remainingPids = Array.from(
    new Set(finalSnap.attributed.map((a) => a.pid)),
  )
    .sort((a, b) => a - b)
    .slice(0, MAX_REPORTED_PIDS);
  const killedPids = Array.from(allKilledPids)
    .sort((a, b) => a - b)
    .slice(0, MAX_KILLED_PIDS);
  const stopped = remainingPids.length === 0 && !finalSnap.hasUnresolvedListener;

  let error: string | null = null;
  if (!stopped) {
    if (sawEperm || finalSnap.hasUnresolvedListener) {
      error = "Permission denied (process owned by another user or root)";
    } else {
      error = `Port ${port} is still in use by PID ${remainingPids.join(", ")}`;
    }
  }

  return {
    port,
    stopped,
    killedPids,
    remainingPids,
    error,
  };
}
