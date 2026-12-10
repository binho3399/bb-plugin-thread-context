import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { RepoPort } from "./contract";
import {
  MAX_ANCESTOR_DEPTH,
  MAX_REPORTED_ADDRESSES,
  MAX_REPORTED_PIDS,
  MAX_REPORTED_PORTS,
  REPO_ENV_KEYS,
  SIGNAL_PRIORITY,
  type AttributedListener,
  type AttributionSignals,
  type ListeningSocket,
  type MatchSignal,
  type ProcessInfo,
  type RepoPortContext,
} from "./ports-types";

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

const NEUTRAL_WRAPPER_NAMES = new Set([
  "env",
  "nohup",
  "nice",
  "timeout",
  "stdbuf",
  "setsid",
  "caffeinate",
  "arch",
]);

/**
 * Expand a set of process names with OS `comm`/`ucomm` truncated forms
 * (15 chars on Linux `TASK_COMM_LEN - 1`, 16 chars on macOS `MAXCOMLEN`)
 * so exclusion holds even when `args` is empty or unavailable.
 */
function withOsCommTruncations(names: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const name of names) {
    out.add(name);
    if (name.length > 15) out.add(name.slice(0, 15));
    if (name.length > 16) out.add(name.slice(0, 16));
  }
  return out;
}

const RAW_WORKSPACE_AGENT_NAMES = [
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
] as const;

const WORKSPACE_AGENT_NAMES = withOsCommTruncations(RAW_WORKSPACE_AGENT_NAMES);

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
] as const;

const RAW_CODING_AGENTS_AND_EDITORS = [
  ...RAW_WORKSPACE_AGENT_NAMES,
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
] as const;

const CODING_AGENTS_AND_EDITORS = withOsCommTruncations(
  RAW_CODING_AGENTS_AND_EDITORS,
);

/**
 * Substrings in `args` that identify coding-agent packages, BB/ACP supervisors,
 * or IDE/Electron helper hosts even when invoked through `node`, `npx`, `python`,
 * or an unquoted macOS helper bundle path.
 */
const PROTECTED_AGENT_AND_IDE_SUBSTRINGS = [
  ...WORKSPACE_AGENT_SUBSTRINGS,
  "@get-bb/",
  "/.bb/runtime/",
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

const RAW_BROWSER_AND_DESKTOP_EXACT = [
  "google chrome",
  "chrome",
  "chromium",
  "safari",
  "firefox",
  "firefox-bin",
  "arc",
  "brave browser",
  "brave",
  "microsoft edge",
  "msedge",
  "jetbrains",
  "jetbrains-toolbox",
  "orbstack",
  "figma_agent",
  "figmaagent",
  "watchman",
  "ollama",
] as const;

const INTERACTIVE_OR_SYSTEM_EXACT = withOsCommTruncations([
  ...RAW_CODING_AGENTS_AND_EDITORS,
  ...RAW_BROWSER_AND_DESKTOP_EXACT,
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

const OPEN_FILE_EXCLUDED_EXACT = INTERACTIVE_OR_SYSTEM_EXACT;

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
  "orbstack",
  "figma",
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
  "/orbstack.app/",
  "/figmaagent.app/",
];

/**
 * Matches any macOS `.app/Contents/` bundle path at the executable position
 * (including `/Applications`, `~/Library/Application Support/...`, `/Library/...`,
 * `/System/Library/CoreServices/...`, etc.), without crossing into CLI flags or
 * subsequent absolute-path arguments.
 */
const MAC_GUI_APP_BUNDLE_RE =
  /^["']?(\/(?:(?!\s--?\S)(?!\s\/)[^"'\n])*?\.app\/Contents\/)/i;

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

const SCRIPT_LABEL_RUNTIMES = new Set([
  "node",
  "nodejs",
  "bun",
  "deno",
  "python",
  "python3",
  "php",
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

const GENERIC_SCOPED_PACKAGE_NAMES = new Set([
  "cli",
  "core",
  "server",
  "dev",
  "app",
  "bin",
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

export function isNeutralCwd(cwd: string | undefined): boolean {
  if (!cwd) return true;
  const norm = normalizePath(cwd);
  if (!norm || norm === "/" || norm === "/tmp" || norm === "/private/tmp") {
    return true;
  }
  const homeNorm = normalizePath(homedir());
  return Boolean(homeNorm && norm === homeNorm);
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

export function argsStartsWithAnyRoot(args: string, roots: string[]): boolean {
  const trimmed = args.trimStart();
  if (!trimmed || roots.length === 0) return false;
  const unquoted =
    trimmed.startsWith('"') || trimmed.startsWith("'") ? trimmed.slice(1) : trimmed;
  const caseInsensitive = process.platform === "darwin";
  const haystack = caseInsensitive ? unquoted.toLowerCase() : unquoted;
  for (const rawRoot of roots) {
    const root = normalizePath(rawRoot);
    if (!root || root === "/") continue;
    const needle = caseInsensitive ? `${root.toLowerCase()}/` : `${root}/`;
    if (haystack.startsWith(needle)) return true;
  }
  return false;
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

interface CommandToken {
  text: string;
  quoted: boolean;
}

function tokenizeCommandWithMeta(command: string): CommandToken[] {
  const tokens: CommandToken[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let sawQuote = false;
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
      sawQuote = true;
    } else if (/\s/.test(ch)) {
      if (current || sawQuote) {
        tokens.push({ text: current, quoted: sawQuote });
        current = "";
        sawQuote = false;
      }
    } else {
      current += ch;
    }
  }
  if (current || sawQuote) tokens.push({ text: current, quoted: sawQuote });
  return tokens;
}

function tokenizeCommand(command: string): string[] {
  return tokenizeCommandWithMeta(command).map((t) => t.text);
}

function isRuntimeInterpreter(bin: string): boolean {
  const lower = bin.toLowerCase();
  if (RUNTIME_INTERPRETERS.has(lower)) return true;
  if (/^python3(\.\d+)?$/.test(lower)) return true;
  if (/^ruby\d*(\.\d+)?$/.test(lower)) return true;
  if (/^php\d*(\.\d+)?$/.test(lower)) return true;
  return false;
}

function isScriptLabelRuntime(bin: string): boolean {
  const lower = bin.toLowerCase();
  if (SCRIPT_LABEL_RUNTIMES.has(lower)) return true;
  if (/^python3(\.\d+)?$/.test(lower)) return true;
  if (/^php\d*(\.\d+)?$/.test(lower)) return true;
  return false;
}

const COMPLETE_EXECUTABLE_SUFFIX_RE =
  /\/(?:s?bin|MacOS|debug|release|libexec|node_modules\/\.bin)\/[^/]+$/i;
const SCRIPT_EXT_SUFFIX_RE = /\.(?:m?js|c?js|m?ts|c?ts|py|rb|php|sh|jar)$/i;
const UNQUOTED_PATH_STOP_BINS = new Set([
  "npx",
  "pnpx",
  "bunx",
  "bundle",
  "bundler",
  ...NEUTRAL_WRAPPER_NAMES,
  ...SHELL_BASE_NAMES,
]);

/**
 * Reconstruct an unquoted absolute path that may contain spaces (as printed by
 * `ps -o args=`), e.g. `/Users/me/my project/target/debug/my-server --port 8080`.
 */
function readPathToken(
  tokens: CommandToken[],
  startIdx: number,
): { value: string; nextIdx: number } {
  const first = tokens[startIdx];
  if (!first || first.quoted || !first.text.startsWith("/")) {
    return { value: first?.text ?? "", nextIdx: startIdx + 1 };
  }

  const firstBase = stripLeadingLoginDash(path.basename(first.text)).toLowerCase();
  if (
    isRuntimeInterpreter(firstBase) ||
    UNQUOTED_PATH_STOP_BINS.has(firstBase) ||
    COMPLETE_EXECUTABLE_SUFFIX_RE.test(first.text) ||
    SCRIPT_EXT_SUFFIX_RE.test(first.text)
  ) {
    return { value: first.text, nextIdx: startIdx + 1 };
  }

  let lastSlashIdx = -1;
  let candidate = first.text;
  for (let j = startIdx + 1; j < tokens.length; j++) {
    const next = tokens[j];
    if (
      next.quoted ||
      next.text.startsWith("-") ||
      next.text.startsWith("/") ||
      next.text.includes("=")
    ) {
      break;
    }
    candidate = `${candidate} ${next.text}`;
    if (next.text.includes("/")) {
      lastSlashIdx = j;
      if (
        COMPLETE_EXECUTABLE_SUFFIX_RE.test(candidate) ||
        SCRIPT_EXT_SUFFIX_RE.test(candidate)
      ) {
        break;
      }
    }
  }

  if (lastSlashIdx !== -1) {
    return {
      value: tokens
        .slice(startIdx, lastSlashIdx + 1)
        .map((t) => t.text)
        .join(" "),
      nextIdx: lastSlashIdx + 1,
    };
  }
  return { value: first.text, nextIdx: startIdx + 1 };
}

function stripScriptExt(name: string): string {
  return name.replace(/\.(mjs|cjs|js|ts|mts|cts|py|rb|sh)$/i, "");
}

function extractPackageNameFromScriptPath(scriptPath: string): string | null {
  const normalized = path.posix.normalize(scriptPath.replace(/\\/g, "/"));
  const nodeModulesMatch = normalized.match(
    /(?:^|\/)node_modules\/(?:@([^/]+)\/)?([^/]+)\//,
  );
  if (nodeModulesMatch && nodeModulesMatch[2] && nodeModulesMatch[2] !== ".bin") {
    const scope = nodeModulesMatch[1];
    const pkg = nodeModulesMatch[2];
    if (scope && GENERIC_SCOPED_PACKAGE_NAMES.has(pkg.toLowerCase())) {
      return scope;
    }
    return pkg;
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

function extractBundleExecTool(
  tokens: CommandToken[],
  startIdx: number,
): string | null {
  let i = startIdx;
  while (i < tokens.length && tokens[i].text.startsWith("-")) i += 1;
  if (i >= tokens.length || tokens[i].text !== "exec") return null;
  i += 1;
  while (i < tokens.length && tokens[i].text.startsWith("-")) i += 1;
  if (i >= tokens.length) return null;
  const { value } = readPathToken(tokens, i);
  const tool = stripScriptExt(path.basename(value));
  return tool || null;
}

/**
 * Find the first non-flag script/subcommand argument of a runtime invocation,
 * returning `null` for inline evaluation (`-e`, `python -c`, `php -r`, `deno eval`).
 */
function findRuntimeScriptArg(
  binLower: string,
  tokens: CommandToken[],
  startIdx: number,
): { script: string; nextIdx: number } | null {
  const isPython = binLower.startsWith("python");
  const isPhp = binLower.startsWith("php");
  const isDeno = binLower === "deno";
  const isBun = binLower === "bun";

  let i = startIdx;
  let skippedSubcommand = false;

  while (i < tokens.length) {
    const tok = tokens[i].text;
    if (!tok) {
      i += 1;
      continue;
    }
    if (tok === "--") {
      i += 1;
      if (i < tokens.length) {
        const read = readPathToken(tokens, i);
        return { script: read.value, nextIdx: read.nextIdx };
      }
      return null;
    }

    // Inline code evaluation: no script filename follows (remaining args are script argv).
    if (
      tok === "-e" ||
      tok === "--eval" ||
      tok === "-p" ||
      tok === "--print" ||
      (isPython && tok === "-c") ||
      (isPhp && tok === "-r")
    ) {
      return null;
    }

    // Flags that consume the next token as a value.
    if (
      tok === "-r" ||
      tok === "--require" ||
      tok === "--import" ||
      tok === "--loader" ||
      tok === "--conditions" ||
      tok === "--env-file" ||
      tok === "--inspect-port" ||
      tok === "--config" ||
      tok === "--port" ||
      tok === "--host" ||
      tok === "-C" ||
      tok === "-cp" ||
      tok === "-classpath" ||
      (isPython && (tok === "-W" || tok === "-X")) ||
      (isPhp && (tok === "-S" || tok === "-t" || tok === "-d" || tok === "-c"))
    ) {
      i += 2;
      continue;
    }

    if (tok.startsWith("-")) {
      i += 1;
      continue;
    }

    // Unwrap `deno run` / `deno serve` / `deno task` and `bun run`.
    if (!skippedSubcommand && isDeno) {
      if (tok === "eval") return null;
      if (tok === "run" || tok === "serve" || tok === "task") {
        skippedSubcommand = true;
        i += 1;
        continue;
      }
    }
    if (!skippedSubcommand && isBun && tok === "run") {
      skippedSubcommand = true;
      i += 1;
      continue;
    }

    const read = readPathToken(tokens, i);
    return { script: read.value, nextIdx: read.nextIdx };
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

  const tokens = tokenizeCommandWithMeta(trimmed);
  if (tokens.length === 0) {
    return fallbackComm ? path.basename(fallbackComm.trim()) || "unknown" : "unknown";
  }

  const execRead = readPathToken(tokens, 0);
  const rawBin = stripLeadingLoginDash(path.basename(execRead.value));
  const binLower = rawBin.toLowerCase();

  // `bundle exec <tool>` -> `<tool>`
  if (binLower === "bundle" || binLower === "bundler") {
    const tool = extractBundleExecTool(tokens, execRead.nextIdx);
    if (tool) return tool;
  }

  if (isRuntimeInterpreter(binLower)) {
    // Python `-m <module>` -> `<module>` (e.g. `python3 -m uvicorn ...` -> `uvicorn`).
    if (binLower.startsWith("python")) {
      for (let i = execRead.nextIdx; i < tokens.length - 1; i++) {
        const tok = tokens[i].text;
        if (tok === "-m" && tokens[i + 1].text && !tokens[i + 1].text.startsWith("-")) {
          return tokens[i + 1].text;
        }
        if (tok === "-c") return rawBin;
        if (tok === "-W" || tok === "-X") {
          i += 1;
          continue;
        }
        if (!tok.startsWith("-")) break;
      }
    }

    // Java `-jar <archive.jar>` -> `<archive>`.
    if (binLower === "java") {
      for (let i = execRead.nextIdx; i < tokens.length - 1; i++) {
        if (tokens[i].text === "-jar" && tokens[i + 1].text) {
          const jarRead = readPathToken(tokens, i + 1);
          return path.basename(jarRead.value).replace(/\.jar$/i, "");
        }
      }
    }

    const found = findRuntimeScriptArg(binLower, tokens, execRead.nextIdx);
    if (found) {
      const tok = found.script;
      const binMatch = tok.match(/(?:node_modules\/\.bin|\/s?bin)\/([^/]+)$/);
      if (binMatch) {
        const toolName = stripScriptExt(binMatch[1]);
        if (toolName) {
          if (toolName.toLowerCase() === "bundle" || toolName.toLowerCase() === "bundler") {
            const execTool = extractBundleExecTool(tokens, found.nextIdx);
            if (execTool) return execTool;
          }
          if (GENERIC_ENTRY_SCRIPT_NAMES.has(toolName.toLowerCase())) {
            const pkgName = extractPackageNameFromScriptPath(tok);
            if (pkgName) return pkgName;
          }
          return toolName;
        }
      }

      if (tok.includes("/node_modules/") || tok.startsWith("node_modules/")) {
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

      // For generic runtimes (node, python/python3, bun, deno, php), extract a
      // meaningful script/subcommand label (e.g. `server.ts`, `manage.py`, `artisan`).
      if (isScriptLabelRuntime(binLower)) {
        const label = path.basename(tok);
        if (label && label !== "-" && !label.startsWith("-") && !/^\d+$/.test(label)) {
          return label;
        }
      }
    }

    return rawBin;
  }

  // `npx vite`, `pnpx next`, `bunx tsx`
  if (binLower === "npx" || binLower === "pnpx" || binLower === "bunx") {
    for (let i = execRead.nextIdx; i < tokens.length; i++) {
      if (tokens[i].text.startsWith("-")) continue;
      const tool = path.basename(tokens[i].text).replace(/@[^/]+$/, "");
      if (tool) return tool;
    }
  }

  return rawBin.replace(/:$/, "") || fallbackComm || "unknown";
}

function extractMacGuiAppBundlePath(args: string): string | null {
  const trimmed = args.trimStart();
  if (!trimmed) return null;

  const direct = trimmed.match(MAC_GUI_APP_BUNDLE_RE);
  if (direct) return direct[1];

  // Also check if a runtime interpreter is executing a script inside a `.app/Contents/` bundle.
  const tokens = tokenizeCommandWithMeta(trimmed);
  if (tokens.length >= 2) {
    const execRead = readPathToken(tokens, 0);
    const binLower = stripLeadingLoginDash(path.basename(execRead.value)).toLowerCase();
    if (isRuntimeInterpreter(binLower)) {
      const script = findRuntimeScriptArg(binLower, tokens, execRead.nextIdx);
      if (script) {
        const scriptMatch = script.script.match(/^(\/[^"'\n]*?\.app\/Contents\/)/i);
        if (scriptMatch) return scriptMatch[1];
      }
    }
  }

  return null;
}

function isMacGuiAppBundleOutsideRepo(text: string, repoRoots: string[]): boolean {
  const bundlePath = extractMacGuiAppBundlePath(text);
  if (!bundlePath) return false;
  return !isPathInsideAnyRoot(bundlePath, repoRoots);
}

function matchesExcludedBundlePath(args: string): boolean {
  const trimmed = args.trimStart();
  if (!trimmed) return false;
  const tokens = tokenizeCommandWithMeta(trimmed);
  if (tokens.length === 0) return false;

  const execRead = readPathToken(tokens, 0);
  const execLower = execRead.value.toLowerCase();
  for (const bundle of OPEN_FILE_EXCLUDED_BUNDLES) {
    if (execLower.includes(bundle)) return true;
  }

  const binLower = stripLeadingLoginDash(path.basename(execRead.value)).toLowerCase();
  if (isRuntimeInterpreter(binLower)) {
    const script = findRuntimeScriptArg(binLower, tokens, execRead.nextIdx);
    if (script) {
      const scriptLower = script.script.toLowerCase();
      for (const bundle of OPEN_FILE_EXCLUDED_BUNDLES) {
        if (scriptLower.includes(bundle)) return true;
      }
    }
  }

  return false;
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
    if (matchesExcludedBundlePath(args)) return true;
    const tokens = tokenizeCommandWithMeta(args);
    if (tokens.length > 0) {
      const execRead = readPathToken(tokens, 0);
      const firstTokenBase = normalizeProcessBaseName(execRead.value);
      if (OPEN_FILE_EXCLUDED_EXACT.has(firstTokenBase)) return true;
    }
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

  const tokens = tokenizeCommandWithMeta(args);
  if (tokens.length > 0) {
    const execRead = readPathToken(tokens, 0);
    const firstBase = normalizeProcessBaseName(execRead.value);
    if (WORKSPACE_AGENT_NAMES.has(firstBase)) return true;
    const extracted = extractProcessName(args, proc.comm).toLowerCase();
    if (WORKSPACE_AGENT_NAMES.has(extracted)) return true;
  }

  return false;
}

function isInteractiveOrSystemComm(rawComm: string | undefined): boolean {
  const commLower = normalizeProcessBaseName(rawComm);
  if (!commLower) return false;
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
  return false;
}

/**
 * Returns true for interactive login/terminal shells, terminal emulators,
 * multiplexers, SSH daemons, BB itself, coding agents, ACP/MCP bridges,
 * browsers, macOS GUI/VM apps outside `repoRoots`, terminal editors,
 * init/launchd/systemd, and IDEs.
 * Used to filter listed ports, stop ancestor walks, and protect processes from kills.
 */
export function isInteractiveOrSystemProcess(
  proc: ProcessInfo | undefined,
  repoRoots: string[] = [],
): boolean {
  if (!proc) return true;
  if (isInteractiveOrSystemComm(proc.comm)) return true;

  const args = proc.args ?? "";
  if (args) {
    if (isMacGuiAppBundleOutsideRepo(args, repoRoots)) return true;
    if (matchesExcludedBundlePath(args)) return true;

    const argsLower = args.toLowerCase();
    for (const marker of PROTECTED_AGENT_AND_IDE_SUBSTRINGS) {
      if (argsLower.includes(marker)) return true;
    }

    const tokens = tokenizeCommandWithMeta(args);
    if (tokens.length > 0) {
      const execRead = readPathToken(tokens, 0);
      const firstBase = normalizeProcessBaseName(execRead.value);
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

export interface ParsedShellInvocation {
  isShell: boolean;
  rejected: boolean;
  hasCFlag: boolean;
  hasScriptArg: boolean;
}

export function parseShellInvocation(
  proc: ProcessInfo | undefined,
): ParsedShellInvocation {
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

function isNeutralWrapperProcess(proc: ProcessInfo): boolean {
  const commBase = normalizeProcessBaseName(proc.comm);
  if (NEUTRAL_WRAPPER_NAMES.has(commBase)) return true;
  const tokens = tokenizeCommandWithMeta(proc.args);
  if (tokens.length > 0) {
    const firstBase = normalizeProcessBaseName(readPathToken(tokens, 0).value);
    if (NEUTRAL_WRAPPER_NAMES.has(firstBase)) return true;
  }
  return false;
}

const SYSTEM_DAEMON_PREFIXES = [
  "/usr/libexec/",
  "/system/library/",
  "/library/privilegedhelpertools/",
  "/library/launchdaemons/",
  "/library/launchagents/",
  "/sbin/",
  "/usr/sbin/",
  "/opt/homebrew/sbin/",
  "/usr/local/sbin/",
];

const BREW_SERVICE_PATH_MARKERS = [
  "/opt/homebrew/opt/",
  "/usr/local/opt/",
  "/opt/homebrew/var/",
  "/usr/local/var/",
  "/opt/homebrew/etc/",
  "/usr/local/etc/",
  "homebrew.mxcl.",
];

/**
 * Returns true for managed `launchd` / `brew services` / system daemon paths
 * that naturally run with `PPID=1` and should not be flagged as orphaned dev
 * servers. Generic runtime interpreters (e.g. `node`, `python`, `bun`) running
 * user scripts are never treated as managed system daemons.
 */
function isManagedSystemOrServiceDaemon(proc: ProcessInfo): boolean {
  const args = proc.args.trim();
  if (!args) return false;
  const tokens = tokenizeCommandWithMeta(args);
  if (tokens.length === 0) return false;

  const execRead = readPathToken(tokens, 0);
  const execLower = execRead.value.toLowerCase();
  const firstBin = stripLeadingLoginDash(path.basename(execLower));

  for (const prefix of SYSTEM_DAEMON_PREFIXES) {
    if (execLower.startsWith(prefix)) return true;
  }

  if (!isRuntimeInterpreter(firstBin)) {
    const argsLower = args.toLowerCase();
    for (const marker of BREW_SERVICE_PATH_MARKERS) {
      if (argsLower.includes(marker)) return true;
    }
  }

  return false;
}

/**
 * Detect orphaned / reparented processes on both macOS and Linux, including
 * orphaned master + worker groups (even across transient `/bin/sh -c` or
 * neutral wrappers like `/usr/bin/env`) whose repo-scoped ancestor chain
 * terminates at init / launchd / `systemd --user` subreaper or a missing PID.
 */
export function isOrphanedProcess(
  pid: number,
  processes: Map<number, ProcessInfo>,
  directMatchPid: (pid: number) => boolean,
  repoRoots: string[] = [],
): boolean {
  const proc = processes.get(pid);
  if (!proc) return false;
  if (isManagedSystemOrServiceDaemon(proc)) return false;
  if (isReparentTarget(proc.ppid, processes)) return true;

  let curr = proc.ppid;
  const visited = new Set<number>([pid]);

  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    if (isReparentTarget(curr, processes)) return true;
    if (visited.has(curr)) return false;
    visited.add(curr);

    const anc = processes.get(curr);
    if (!anc) return true;
    if (isManagedSystemOrServiceDaemon(anc)) return false;

    if (isInteractiveOrSystemProcess(anc, repoRoots)) {
      // Traverse through transient non-interactive `-c` shells (e.g. npm -> sh -c -> vite).
      if (isNonInteractiveDashCShell(anc)) {
        curr = anc.ppid;
        continue;
      }
      // A living terminal / shell / coding agent / daemon outside the repo means not orphaned.
      return false;
    }

    const sameGroup = proc.pgid > 1 && anc.pgid === proc.pgid;
    if (directMatchPid(curr) || sameGroup || isNeutralWrapperProcess(anc)) {
      curr = anc.ppid;
      continue;
    }

    // Living non-repo parent (e.g. test runner, supervisor outside repo).
    return false;
  }

  return false;
}

export function matchDirectSignal(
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

  // If the process has a known non-neutral external CWD (clearly inside another
  // project/directory), do NOT allow incidental CLI path arguments or ANY
  // inherited REPO_ENV_KEYS to cross-attribute it to this repo.
  const hasExternalProjectCwd = Boolean(
    cwd && !isNeutralCwd(cwd) && !isPathInsideAnyRoot(cwd, repoRoots),
  );
  if (hasExternalProjectCwd) {
    return null;
  }

  if (proc && cmdlineMatchesAnyRoot(proc.args, repoRoots)) {
    return "cmdline";
  }

  const env = signals.envs.get(pid);
  if (env) {
    for (const key of REPO_ENV_KEYS) {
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
export function attributeListeners(
  params: RepoPortContext & {
    listeners: ListeningSocket[];
    signals: AttributionSignals;
    /** When true, also include protected internal listeners (agents/IDEs/apps) flagged `internal: true` (view-only). */
    includeInternal?: boolean;
  },
): AttributedListener[] {
  const {
    listeners,
    processes,
    repoRoots,
    protectedPids,
    signals,
    includeInternal = false,
  } = params;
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

  const hasExternalProjectCwd = (pid: number): boolean => {
    const cwd = signals.cwds.get(pid);
    if (!cwd || isNeutralCwd(cwd)) return false;
    return !isPathInsideAnyRoot(cwd, repoRoots);
  };

  const pidSignalCache = new Map<number, MatchSignal | null>();

  const resolvePidSignal = (
    listener: ListeningSocket,
    isInternal: boolean,
  ): MatchSignal | null => {
    const { pid } = listener;
    if (pidSignalCache.has(pid)) return pidSignalCache.get(pid) ?? null;

    const proc = processes.get(pid);

    // 1–4. Direct signals: cwd, exe, cmdline, env
    const direct = getDirect(pid);
    if (direct) {
      pidSignalCache.set(pid, direct);
      return direct;
    }

    const childInOtherProject = hasExternalProjectCwd(pid);

    // 5. Ancestor walk up to depth 8:
    //    - For workspace processes: traverse transient `-c` shells and workspace
    //      coding agents/ACP supervisors so real dev servers spawned BY agents
    //      are discovered, stopping before interactive shells/terminals/IDEs.
    //    - For internal processes (when `includeInternal: true`): ONLY walk
    //      ancestors for workspace coding agents/ACP helpers (e.g. a helper
    //      binary spawned by `pi`/`agy_acp_server`), never for generic desktop
    //      or GUI apps like OrbStack/Chrome/Code.
    if (proc && (!isInternal || isWorkspaceAgentProcess(proc))) {
      let curr = proc.ppid;
      const visited = new Set<number>([pid]);
      for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
        if (curr <= 1 || visited.has(curr) || protectedPids.has(curr)) break;
        visited.add(curr);
        const anc = processes.get(curr);
        if (!anc) break;
        if (isInteractiveOrSystemProcess(anc, repoRoots)) {
          if (!isInternal && isNonInteractiveDashCShell(anc)) {
            if (!childInOtherProject && getDirect(curr)) {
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
        if (!isInternal && !childInOtherProject && getDirect(curr)) {
          pidSignalCache.set(pid, "ancestor");
          return "ancestor";
        }
        curr = anc.ppid;
      }

      // 6. Non-system process group sibling check (workspace processes only)
      if (!isInternal && proc.pgid > 1 && !childInOtherProject) {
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

    // 7. Open-file fallback (workspace processes only; never for internal/desktop apps/IDEs/browsers)
    if (
      !isInternal &&
      !childInOtherProject &&
      !isExcludedFromOpenFileMatch(proc, listener.commandName, repoRoots)
    ) {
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
    const proc = processes.get(listener.pid);
    const isInternal = proc
      ? isInteractiveOrSystemProcess(proc, repoRoots)
      : isInteractiveOrSystemComm(listener.commandName);
    if (isInternal && !includeInternal) {
      continue;
    }
    const matchedBy = resolvePidSignal(listener, isInternal);
    if (!matchedBy) continue;
    const orphaned = isInternal
      ? false
      : isOrphanedProcess(
          listener.pid,
          processes,
          (p) => getDirect(p) !== null,
          repoRoots,
        );
    attributed.push({ ...listener, matchedBy, orphaned, internal: isInternal });
  }

  return attributed;
}

/**
 * Determine which unmatched listening PIDs qualify for the open-file fallback scan:
 * only non-excluded listeners whose `cwd` is neutral (`""`, `"/"`, `"/tmp"`,
 * `"/private/tmp"`, or `homedir()`) — avoids scanning Postgres, Redis, Docker,
 * or other-repo processes that have a known non-neutral cwd.
 */
export function selectPidsForOpenFileScan(
  params: RepoPortContext & {
    listeners: ListeningSocket[];
    cwds: Map<number, string>;
    alreadyMatchedPids: Set<number>;
  },
): number[] {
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
    const proc = processes.get(l.pid);
    if (
      proc
        ? isInteractiveOrSystemProcess(proc, repoRoots)
        : isInteractiveOrSystemComm(l.commandName)
    ) {
      continue;
    }
    if (isExcludedFromOpenFileMatch(proc, l.commandName, repoRoots)) {
      continue;
    }
    if (!isNeutralCwd(cwds.get(l.pid))) {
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
    const allInternal = entries.every((e) => Boolean(e.internal));
    const effectiveEntries = allInternal
      ? entries
      : entries.filter((e) => !e.internal);

    const pidSet = new Set<number>();
    const addrSet = new Set<string>();
    let bestSignal: MatchSignal = effectiveEntries[0].matchedBy;
    let anyOrphaned = false;

    for (const entry of effectiveEntries) {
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
    const primaryEntry =
      effectiveEntries.find((e) => e.pid === primaryPid) ?? effectiveEntries[0];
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
      orphaned: allInternal ? false : anyOrphaned,
      matchedBy: bestSignal,
      internal: allInternal,
    });
  }

  // Always reserve capacity for real workspace ports before internal ports.
  const workspacePorts = ports
    .filter((p) => !p.internal)
    .sort((a, b) => a.port - b.port);
  const internalPorts = ports
    .filter((p) => p.internal)
    .sort((a, b) => a.port - b.port);
  const remainingSlots = Math.max(0, MAX_REPORTED_PORTS - workspacePorts.length);
  const combined = [
    ...workspacePorts.slice(0, MAX_REPORTED_PORTS),
    ...internalPorts.slice(0, remainingSlots),
  ];
  combined.sort((a, b) => a.port - b.port);
  return combined;
}
