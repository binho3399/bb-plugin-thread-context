import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { endianness } from "node:os";
import {
  EXEC_MAX_BUFFER,
  EXEC_TIMEOUT_MS,
  MAX_KILL_ANCESTOR_DEPTH,
  MAX_LINUX_PROC_FDS,
  REPO_ENV_KEY_SET,
  type AttributionSignals,
  type CommandExecResult,
  type ListeningScanResult,
  type ListeningSocket,
  type ProcessInfo,
  type RepoInspectionSnapshot,
} from "./ports-types";
import {
  attributeListeners,
  buildProtectedPids,
  isInteractiveOrSystemProcess,
  isNonInteractiveDashCShell,
  isPathInsideAnyRoot,
  isWorkspaceAgentProcess,
  matchDirectSignal,
  normalizePath,
  parseShellInvocation,
  selectPidsForOpenFileScan,
  stripDeletedSuffix,
} from "./ports-match";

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
 * Parse `lsof -nP -a -p <pids> -d cwd -F fn` or `-F fn` output.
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
 * Parse macOS `ps -wwo pid=,comm= -p <pids>` output into executable paths.
 * Only records entries that are absolute paths (starting with `/`).
 */
export function parsePsCommPaths(stdout: string): Map<number, string> {
  const exes = new Map<number, string>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const rawPath = match[2].trim();
    if (!Number.isInteger(pid) || pid <= 0 || !rawPath.startsWith("/")) continue;
    const cleanPath = normalizePath(stripDeletedSuffix(rawPath));
    if (cleanPath) exes.set(pid, cleanPath);
  }
  return exes;
}

/**
 * Parse macOS `ps eww -o pid=,command= -p <pids>` output for repo-relevant
 * environment variables. Preserves spaces inside env values by scanning
 * `KEY=` token boundaries, and avoids mistaking CLI arguments like
 * `PROJECT_ROOT=/repo` before the real environment block when `argsByPid` is
 * supplied or when CLI tokens follow the value.
 */
export function parsePsEnvOutput(
  stdout: string,
  argsByPid?: Map<number, string>,
): Map<number, Record<string, string>> {
  const result = new Map<number, Record<string, string>>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    let text = match[2];
    let strippedArgs = false;

    const knownArgs = argsByPid?.get(pid)?.trim();
    if (knownArgs && text.startsWith(knownArgs)) {
      const boundary = text[knownArgs.length];
      if (boundary === undefined || /\s/.test(boundary)) {
        text = text.slice(knownArgs.length).trimStart();
        strippedArgs = true;
      }
    }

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
      if (!val) continue;

      if (!strippedArgs) {
        // Without an exact args prefix, reject obvious CLI-argument positions:
        // - at index 0 (before any command name)
        // - immediately following a standalone `--` option terminator
        // - followed by CLI flags (` --port ...`, ` -p ...`) or a second absolute path (` /...`)
        if (entry.matchStart === 0) continue;
        const prefix = text.slice(0, entry.matchStart).trimEnd();
        if (prefix === "--" || /\s--$/.test(prefix)) continue;
        if (/\s--?[A-Za-z0-9]/.test(val) || /\s\//.test(val)) continue;
      }

      env[entry.key] = val;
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
// Platform command execution & OS inspection
// ---------------------------------------------------------------------------

export function didExecFail(res: CommandExecResult): boolean {
  return res.timedOut || res.failedToSpawn || res.maxBufferExceeded;
}

export function execCommandAllowExit(
  command: string,
  args: string[],
  timeout = EXEC_TIMEOUT_MS,
): Promise<CommandExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout, maxBuffer: EXEC_MAX_BUFFER, encoding: "utf8" },
      (error, stdout) => {
        const out = typeof stdout === "string" ? stdout : "";
        if (!error) {
          resolve({
            stdout: out,
            code: 0,
            failedToSpawn: false,
            timedOut: false,
            maxBufferExceeded: false,
          });
          return;
        }
        const errCode = (error as NodeJS.ErrnoException).code;
        const failedToSpawn = errCode === "ENOENT" || errCode === "EACCES";
        const maxBufferExceeded = errCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        const timedOut = Boolean(
          error.killed || error.signal === "SIGTERM" || error.signal === "SIGKILL",
        );
        const exitCode = typeof error.code === "number" ? error.code : null;
        resolve({
          stdout: out,
          code: exitCode,
          failedToSpawn,
          timedOut,
          maxBufferExceeded,
        });
      },
    );
  });
}

export function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function readProcFdTargets(pid: number): Promise<string[]> {
  const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
  if (fds.length === 0) return [];
  fds.sort((a, b) => Number(a) - Number(b));
  const capped = fds.slice(0, MAX_LINUX_PROC_FDS);
  const targets: string[] = [];
  for (const fdChunk of chunkArray(capped, 128)) {
    const batch = await Promise.all(
      fdChunk.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")),
    );
    for (const target of batch) {
      if (target) targets.push(target);
    }
  }
  return targets;
}

async function listLinuxProcNetListeners(
  filterPort?: number,
): Promise<ListeningScanResult> {
  const [tcp4Res, tcp6Res] = await Promise.all([
    readFile("/proc/net/tcp", "utf8")
      .then((content) => ({ content, ok: true }))
      .catch(() => ({ content: "", ok: false })),
    readFile("/proc/net/tcp6", "utf8")
      .then((content) => ({ content, ok: true }))
      .catch(() => ({ content: "", ok: false })),
  ]);

  if (!tcp4Res.ok && !tcp6Res.ok) {
    return { listeners: [], hasUnresolvedListener: false, scanFailed: true };
  }

  const rows = [
    ...parseProcNetTcp(tcp4Res.content, false),
    ...parseProcNetTcp(tcp6Res.content, true),
  ].filter((r) => (filterPort === undefined ? true : r.port === filterPort));

  if (rows.length === 0) {
    return { listeners: [], hasUnresolvedListener: false, scanFailed: false };
  }

  const rowsByInode = new Map<string, Array<{ port: number; address: string }>>();
  for (const row of rows) {
    const list = rowsByInode.get(row.inode);
    if (list) list.push({ port: row.port, address: row.address });
    else rowsByInode.set(row.inode, [{ port: row.port, address: row.address }]);
  }

  let procEntries: string[];
  try {
    procEntries = await readdir("/proc");
  } catch {
    return { listeners: [], hasUnresolvedListener: true, scanFailed: true };
  }

  const listeners: ListeningSocket[] = [];
  const seen = new Set<string>();
  const resolvedInodes = new Set<string>();
  const pids = procEntries.filter((e) => /^\d+$/.test(e)).map(Number);

  // Inspect /proc/<pid>/fd in bounded chunks without silently truncating at 512 FDs.
  for (const chunk of chunkArray(pids, 32)) {
    await Promise.all(
      chunk.map(async (pid) => {
        const links = await readProcFdTargets(pid);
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

  return { listeners, hasUnresolvedListener, scanFailed: false };
}

export async function listListeningSocketsWithMeta(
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
    if (didExecFail(res) && !res.stdout.trim()) {
      return { listeners: [], hasUnresolvedListener: false, scanFailed: true };
    }
    const parsed = parseLsofListeners(res.stdout);
    const listeners =
      filterPort !== undefined
        ? parsed.filter((s) => s.port === filterPort)
        : parsed;
    return {
      listeners,
      hasUnresolvedListener: false,
      scanFailed: didExecFail(res),
    };
  }

  if (process.platform === "linux") {
    const ssArgs =
      filterPort !== undefined
        ? ["-tlnp", "sport", "=", `:${filterPort}`]
        : ["-tlnp"];
    const ssRes = await execCommandAllowExit("ss", ssArgs);

    if (!didExecFail(ssRes) && (ssRes.stdout.trim() || ssRes.code === 0)) {
      const parsed = parseSsListenersWithMeta(ssRes.stdout, filterPort);
      if (!parsed.hasUnresolvedListener) {
        return { ...parsed, scanFailed: false };
      }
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
          procScan.hasUnresolvedListener ||
          Boolean(procScan.scanFailed) ||
          merged.size === 0,
        scanFailed: Boolean(procScan.scanFailed && merged.size === 0),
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
    if (!didExecFail(lsofRes) && lsofRes.stdout.trim()) {
      const parsed = parseLsofListeners(lsofRes.stdout);
      const listeners =
        filterPort !== undefined
          ? parsed.filter((s) => s.port === filterPort)
          : parsed;
      // Non-root Linux `lsof` silently omits root/other-user sockets, so mark
      // `hasUnresolvedListener: true` to preserve `canRunFuserOnPort` safety.
      const isNonRoot =
        typeof process.geteuid === "function" && process.geteuid() !== 0;
      return {
        listeners,
        hasUnresolvedListener: isNonRoot,
        scanFailed: false,
      };
    }

    const procScan = await listLinuxProcNetListeners(filterPort);
    const allFailed =
      didExecFail(ssRes) && didExecFail(lsofRes) && Boolean(procScan.scanFailed);
    return {
      ...procScan,
      scanFailed: Boolean(procScan.scanFailed) || allFailed,
    };
  }

  return { listeners: [], hasUnresolvedListener: false, scanFailed: false };
}

export async function snapshotProcessTable(): Promise<{
  processes: Map<number, ProcessInfo>;
  scanFailed: boolean;
}> {
  if (process.platform === "darwin") {
    const [metaRes, argsRes] = await Promise.all([
      execCommandAllowExit("ps", [
        "-axwwo",
        "pid=,ppid=,pgid=,uid=,stat=,ucomm=",
      ]),
      execCommandAllowExit("ps", ["-axwwo", "pid=,args="]),
    ]);
    const processes = parsePsTables(metaRes.stdout, argsRes.stdout);
    const scanFailed =
      didExecFail(metaRes) || didExecFail(argsRes) || processes.size === 0;
    return { processes, scanFailed };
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
    const processes = parsePsTables(metaRes.stdout, argsRes.stdout);
    const scanFailed =
      didExecFail(metaRes) || didExecFail(argsRes) || processes.size === 0;
    return { processes, scanFailed };
  }
  return { processes: new Map(), scanFailed: false };
}

function collectCandidateSignalPids(
  seedPids: number[],
  processes: Map<number, ProcessInfo>,
  protectedPids: Set<number>,
  repoRoots: string[],
  includeInternal = false,
): number[] {
  const candidates = new Set<number>();
  const pgids = new Set<number>();

  for (const seedPid of seedPids) {
    if (seedPid <= 1 || protectedPids.has(seedPid)) continue;
    const proc = processes.get(seedPid);
    const seedIsInternal = Boolean(
      proc && isInteractiveOrSystemProcess(proc, repoRoots),
    );
    if (seedIsInternal && !includeInternal) continue;
    candidates.add(seedPid);
    if (!proc) continue;

    // For non-agent internal processes (e.g. OrbStack, Code, Chrome), only
    // fetch direct signals for the listener itself — no ancestor or PGID walk.
    if (seedIsInternal && !isWorkspaceAgentProcess(proc)) continue;

    if (!seedIsInternal && proc.pgid > 1) pgids.add(proc.pgid);

    let curr = proc.ppid;
    const visited = new Set<number>([seedPid]);
    for (let depth = 0; depth < MAX_KILL_ANCESTOR_DEPTH; depth++) {
      if (curr <= 1 || visited.has(curr) || protectedPids.has(curr)) break;
      visited.add(curr);
      const anc = processes.get(curr);
      if (!anc) break;
      if (isInteractiveOrSystemProcess(anc, repoRoots)) {
        // Traverse through non-interactive `-c` shells and workspace coding agents
        // so parents like `npm run dev`, `nodemon`, `pi`, or `agy_acp_server`
        // get their cwd/exe/env fetched for child attribution.
        if (
          (!seedIsInternal && isNonInteractiveDashCShell(anc)) ||
          isWorkspaceAgentProcess(anc)
        ) {
          candidates.add(curr);
          curr = anc.ppid;
          continue;
        }
        // Still collect cwd/env for non-interactive script wrapper shells (`sh dev.sh`).
        if (!seedIsInternal) {
          const parsed = parseShellInvocation(anc);
          if (parsed.isShell && !parsed.rejected && parsed.hasScriptArg) {
            candidates.add(curr);
          }
        }
        break;
      }
      if (!seedIsInternal) {
        candidates.add(curr);
      }
      curr = anc.ppid;
    }
  }

  // Include non-system PGID siblings (and workspace agents) so detached group attribution checks cwd/exe/env too.
  if (pgids.size > 0) {
    for (const proc of processes.values()) {
      if (proc.pgid <= 1 || !pgids.has(proc.pgid)) continue;
      if (
        protectedPids.has(proc.pid) ||
        (isInteractiveOrSystemProcess(proc, repoRoots) &&
          !isWorkspaceAgentProcess(proc))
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
  processes: Map<number, ProcessInfo>,
): Promise<{
  cwds: Map<number, string>;
  exes: Map<number, string>;
  envs: Map<number, Record<string, string>>;
  scanFailed: boolean;
}> {
  const cwds = new Map<number, string>();
  const exes = new Map<number, string>();
  const envs = new Map<number, Record<string, string>>();
  let scanFailed = false;
  if (pids.length === 0) return { cwds, exes, envs, scanFailed };

  if (process.platform === "darwin") {
    const argsByPid = new Map<number, string>();
    for (const pid of pids) {
      const args = processes.get(pid)?.args;
      if (args) argsByPid.set(pid, args);
    }

    const chunks = chunkArray(pids, 100);
    await Promise.all(
      chunks.map(async (chunk) => {
        const pidArg = chunk.join(",");
        // Fast path: query ONLY `-d cwd` (never `-d cwd,txt`, which dumps
        // thousands of mmap'd library/Turbopack lines per PID!).
        const [lsofRes, envRes] = await Promise.all([
          execCommandAllowExit("lsof", [
            "-nP",
            "-l",
            "-a",
            "-p",
            pidArg,
            "-d",
            "cwd",
            "-F",
            "fn",
          ]),
          execCommandAllowExit("ps", ["eww", "-o", "pid=,command=", "-p", pidArg]),
        ]);

        if (didExecFail(lsofRes) || didExecFail(envRes)) {
          scanFailed = true;
        }

        const parsedPaths = parseLsofPathsByFd(lsofRes.stdout);
        for (const [k, v] of parsedPaths.cwds) cwds.set(k, v);
        const parsedEnvs = parsePsEnvOutput(envRes.stdout, argsByPid);
        for (const [k, v] of parsedEnvs) envs.set(k, v);
      }),
    );
    return { cwds, exes, envs, scanFailed };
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

  return { cwds, exes, envs, scanFailed };
}

/**
 * Targeted macOS executable-path lookup using `ps -wwo pid=,comm=` (1 line per
 * PID, zero mmap bloat) ONLY for candidate PIDs that did not already match via
 * `cwd`, `cmdline`, or `env`.
 */
async function fetchTargetedMacExes(
  pids: number[],
): Promise<{ exes: Map<number, string>; scanFailed: boolean }> {
  const exes = new Map<number, string>();
  let scanFailed = false;
  if (process.platform !== "darwin" || pids.length === 0) {
    return { exes, scanFailed };
  }

  const chunks = chunkArray(pids, 100);
  await Promise.all(
    chunks.map(async (chunk) => {
      const res = await execCommandAllowExit("ps", [
        "-wwo",
        "pid=,comm=",
        "-p",
        chunk.join(","),
      ]);
      if (didExecFail(res)) {
        scanFailed = true;
      }
      for (const [pid, exePath] of parsePsCommPaths(res.stdout)) {
        exes.set(pid, exePath);
      }
    }),
  );

  return { exes, scanFailed };
}

async function fetchOpenFiles(
  pids: number[],
): Promise<{ openFiles: Map<number, string[]>; scanFailed: boolean }> {
  const openFiles = new Map<number, string[]>();
  let scanFailed = false;
  if (pids.length === 0) return { openFiles, scanFailed };

  if (process.platform === "darwin") {
    for (const chunk of chunkArray(pids, 50)) {
      const res = await execCommandAllowExit(
        "lsof",
        ["-nP", "-l", "-a", "-p", chunk.join(","), "-F", "fn"],
        2500,
      );
      if (didExecFail(res)) scanFailed = true;
      const parsed = parseLsofPathsByFd(res.stdout);
      for (const [pid, files] of parsed.openFiles) {
        openFiles.set(pid, files);
      }
    }
    return { openFiles, scanFailed };
  }

  if (process.platform === "linux") {
    for (const chunk of chunkArray(pids, 16)) {
      await Promise.all(
        chunk.map(async (pid) => {
          const targets = await readProcFdTargets(pid);
          if (targets.length === 0) return;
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

  return { openFiles, scanFailed };
}

export async function inspectRepoListeners(
  repoRoots: string[],
  filterPort?: number,
  options?: { includeInternal?: boolean },
): Promise<RepoInspectionSnapshot> {
  const includeInternal = Boolean(options?.includeInternal);
  const [scan, procSnap] = await Promise.all([
    listListeningSocketsWithMeta(filterPort),
    snapshotProcessTable(),
  ]);
  const { listeners, hasUnresolvedListener } = scan;
  const { processes } = procSnap;
  let scanFailed = Boolean(scan.scanFailed) || procSnap.scanFailed;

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
      repoRoots,
      signals: emptySignals,
      attributed: [],
    };
  }

  const listenerPids = Array.from(
    new Set(listeners.map((l) => l.pid).filter((pid) => !protectedPids.has(pid))),
  );
  const candidatePids = collectCandidateSignalPids(
    listenerPids,
    processes,
    protectedPids,
    repoRoots,
    includeInternal,
  );
  const directRes = await fetchDirectSignals(candidatePids, processes);
  if (directRes.scanFailed) scanFailed = true;

  const signals: AttributionSignals = {
    cwds: directRes.cwds,
    exes: directRes.exes,
    envs: directRes.envs,
    openFiles: new Map(),
  };

  // First attribution pass (fast path without exe fallback or open-file scans).
  let attributed = attributeListeners({
    listeners,
    processes,
    repoRoots,
    protectedPids,
    signals,
    includeInternal,
  });

  // On macOS, fetch targeted executable paths (`ps -wwo pid=,comm=`, 1 line/PID)
  // ONLY for candidate PIDs that did not already match via cwd/cmdline/env.
  if (process.platform === "darwin" && candidatePids.length > 0) {
    const unmatchedCandidates = candidatePids.filter(
      (pid) => matchDirectSignal(pid, processes, repoRoots, signals) === null,
    );
    if (unmatchedCandidates.length > 0) {
      const exeRes = await fetchTargetedMacExes(unmatchedCandidates);
      if (exeRes.scanFailed) scanFailed = true;
      let addedRepoExe = false;
      for (const [pid, exePath] of exeRes.exes) {
        signals.exes.set(pid, exePath);
        if (isPathInsideAnyRoot(exePath, repoRoots)) {
          addedRepoExe = true;
        }
      }
      if (addedRepoExe) {
        attributed = attributeListeners({
          listeners,
          processes,
          repoRoots,
          protectedPids,
          signals,
          includeInternal,
        });
      }
    }
  }

  // Only scan open files for non-excluded unmatched listeners with a neutral cwd.
  const matchedPidSet = new Set(attributed.map((a) => a.pid));
  const unmatchedForOpenFiles = selectPidsForOpenFileScan({
    listeners,
    processes,
    cwds: signals.cwds,
    repoRoots,
    protectedPids,
    alreadyMatchedPids: matchedPidSet,
  });

  if (unmatchedForOpenFiles.length > 0) {
    const openRes = await fetchOpenFiles(unmatchedForOpenFiles);
    if (openRes.scanFailed) scanFailed = true;
    signals.openFiles = openRes.openFiles;
    attributed = attributeListeners({
      listeners,
      processes,
      repoRoots,
      protectedPids,
      signals,
      includeInternal,
    });
  }

  return {
    listeners,
    hasUnresolvedListener,
    scanFailed,
    processes,
    protectedPids,
    repoRoots,
    signals,
    attributed,
  };
}
