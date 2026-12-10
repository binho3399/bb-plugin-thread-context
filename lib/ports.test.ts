import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  REPO_ENV_KEYS,
  argsStartsWithAnyRoot,
  attributeListeners,
  buildProtectedPids,
  canRunFuserOnPort,
  cmdlineMatchesAnyRoot,
  discoverRepoPortsWithMeta,
  extractProcessName,
  forceKillRepoPort,
  groupRepoPorts,
  isExcludedFromOpenFileMatch,
  isInteractiveOrSystemProcess,
  isNonInteractiveDashCShell,
  isNonInteractiveRepoWrapperShell,
  isOrphanedProcess,
  isPathInsideRoot,
  isPidAlive,
  isWorkspaceAgentProcess,
  isZombieProcess,
  normalizeListenAddress,
  parseLsofListeners,
  parseLsofPathsByFd,
  parseProcEnviron,
  parseProcNetTcp,
  parsePsCommPaths,
  parsePsEnvOutput,
  parsePsTables,
  parseSsListeners,
  parseSsListenersWithMeta,
  planKillTargets,
  resolveRepoRoots,
  selectPidsForOpenFileScan,
  stripDeletedSuffix,
  type AttributionSignals,
  type ListeningSocket,
  type ProcessInfo,
} from "./ports";

const makeProc = (over: Partial<ProcessInfo> & { pid: number }): ProcessInfo => ({
  ppid: 1,
  pgid: over.pid,
  uid: 501,
  stat: "S",
  comm: "node",
  args: "node server.js",
  ...over,
});

const emptySignals = (
  over: Partial<AttributionSignals> = {},
): AttributionSignals => ({
  cwds: new Map(),
  exes: new Map(),
  envs: new Map(),
  openFiles: new Map(),
  ...over,
});

// ---------------------------------------------------------------------------
// Unit tests: parsers
// ---------------------------------------------------------------------------

describe("normalizeListenAddress", () => {
  it("strips %iface both outside and inside brackets before stripping brackets", () => {
    expect(normalizeListenAddress("[fe80::1]%eth0")).toBe("fe80::1");
    expect(normalizeListenAddress("[fe80::1%en0]")).toBe("fe80::1");
    expect(normalizeListenAddress("fe80::1%lo0")).toBe("fe80::1");
    expect(normalizeListenAddress("[::1]")).toBe("::1");
    expect(normalizeListenAddress("[::ffff:127.0.0.1]")).toBe("127.0.0.1");
    expect(normalizeListenAddress("*")).toBe("*");
  });
});

describe("parseLsofListeners", () => {
  it("parses IPv4, IPv6, zone-qualified IPv6, wildcard, spaces in comm, and multi-PID listeners", () => {
    const stdout = [
      "p646",
      "cGoogle Chrome",
      "f140",
      "PTCP",
      "n127.0.0.1:9222",
      "TST=LISTEN",
      "p2001",
      "cnode",
      "f20",
      "PTCP",
      "n127.0.0.1:3000",
      "TST=LISTEN",
      "f21",
      "PTCP",
      "n[::1]:3000",
      "TST=LISTEN",
      "f22",
      "PTCP",
      "n127.0.0.1:3000->127.0.0.1:54321",
      "TST=ESTABLISHED",
      "p2002",
      "cnode",
      "f20",
      "PTCP",
      "n*:3000",
      "TST=LISTEN",
      "p3000",
      "cpython3",
      "f7",
      "PTCP",
      "n[fe80::1]%en0:8000",
      "TST=LISTEN",
      "f8",
      "PUDP",
      "n*:5353",
    ].join("\n");

    expect(parseLsofListeners(stdout)).toEqual([
      { pid: 646, port: 9222, address: "127.0.0.1", commandName: "Google Chrome" },
      { pid: 2001, port: 3000, address: "127.0.0.1", commandName: "node" },
      { pid: 2001, port: 3000, address: "::1", commandName: "node" },
      { pid: 2002, port: 3000, address: "*", commandName: "node" },
      { pid: 3000, port: 8000, address: "fe80::1", commandName: "python3" },
    ]);
  });
});

describe("parseLsofPathsByFd & stripDeletedSuffix", () => {
  it("separates cwd, first txt executable, and general open files per PID, stripping (deleted)", () => {
    expect(stripDeletedSuffix("/repo/dist/server.js (deleted)")).toBe(
      "/repo/dist/server.js",
    );

    const stdout = [
      "p101",
      "fcwd",
      "n/Users/me/My Repo",
      "ftxt",
      "n/Users/me/My Repo/bin/api (deleted)",
      "ftxt",
      "n/usr/lib/dyld",
      "f12",
      "n/Users/me/My Repo/.next/server.js",
      "p102",
      "fcwd",
      "n/",
      "f8",
      "n/Users/me/My Repo/package.json",
    ].join("\n");

    const parsed = parseLsofPathsByFd(stdout);
    expect(parsed.cwds.get(101)).toBe("/Users/me/My Repo");
    expect(parsed.exes.get(101)).toBe("/Users/me/My Repo/bin/api");
    expect(parsed.openFiles.get(101)).toEqual([
      "/Users/me/My Repo",
      "/Users/me/My Repo/bin/api",
      "/usr/lib/dyld",
      "/Users/me/My Repo/.next/server.js",
    ]);
    expect(parsed.cwds.get(102)).toBe("/");
    expect(parsed.openFiles.get(102)).toContain("/Users/me/My Repo/package.json");
  });
});

describe("parseSsListeners & parseSsListenersWithMeta", () => {
  it("parses IPv4, IPv6, wildcard, and multiple workers sharing a socket", () => {
    const stdout = [
      "State   Recv-Q Send-Q Local Address:Port         Peer Address:Port Process",
      'LISTEN  0      511    127.0.0.1:3000             0.0.0.0:*         users:(("node",pid=1234,fd=21))',
      'LISTEN  0      128    [::]:8080                  [::]:*            users:(("gunicorn",pid=401,fd=5),("gunicorn",pid=402,fd=5))',
      'LISTEN  0      128    *:5173                     *:*               users:(("vite",pid=789,fd=18))',
      'LISTEN  0      128    [::ffff:127.0.0.1]:4000    *:*               users:(("ruby",pid=900,fd=9))',
      'ESTAB   0      0      127.0.0.1:3000             127.0.0.1:50000   users:(("node",pid=1234,fd=22))',
    ].join("\n");

    expect(parseSsListeners(stdout)).toEqual([
      { pid: 1234, port: 3000, address: "127.0.0.1", commandName: "node" },
      { pid: 401, port: 8080, address: "::", commandName: "gunicorn" },
      { pid: 402, port: 8080, address: "::", commandName: "gunicorn" },
      { pid: 789, port: 5173, address: "*", commandName: "vite" },
      { pid: 900, port: 4000, address: "127.0.0.1", commandName: "ruby" },
    ]);
  });

  it("flags unresolved LISTEN sockets when ss omits users: (root/other user)", () => {
    const stdout = [
      "State   Recv-Q Send-Q Local Address:Port         Peer Address:Port Process",
      "LISTEN  0      128    0.0.0.0:80                 0.0.0.0:*",
      'LISTEN  0      511    127.0.0.1:3000             0.0.0.0:*         users:(("node",pid=1234,fd=21))',
    ].join("\n");

    const port80 = parseSsListenersWithMeta(stdout, 80);
    expect(port80.listeners).toEqual([]);
    expect(port80.hasUnresolvedListener).toBe(true);

    const port3000 = parseSsListenersWithMeta(stdout, 3000);
    expect(port3000.listeners).toHaveLength(1);
    expect(port3000.hasUnresolvedListener).toBe(false);
  });
});

describe("parseProcNetTcp", () => {
  it("parses little-endian IPv4 and IPv6 LISTEN entries and ignores non-LISTEN rows", () => {
    const tcp4 = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55501 1 00000000",
      "   1: 00000000:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55502 1 00000000",
      "   2: 0100007F:0BB8 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 55503 1 00000000",
    ].join("\n");

    expect(parseProcNetTcp(tcp4, false, true)).toEqual([
      { inode: "55501", port: 3000, address: "127.0.0.1" },
      { inode: "55502", port: 5173, address: "0.0.0.0" },
    ]);

    const tcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 66601",
      "   1: 00000000000000000000000000000000:1F40 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 66602",
      "   2: 0000000000000000FFFF00000100007F:0FA0 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 66603",
    ].join("\n");

    expect(parseProcNetTcp(tcp6, true, true)).toEqual([
      { inode: "66601", port: 3000, address: "::1" },
      { inode: "66602", port: 8000, address: "::" },
      { inode: "66603", port: 4000, address: "127.0.0.1" },
    ]);
  });
});

describe("parsePsTables (two-command unambiguous ps with stat & wide args)", () => {
  it("parses macOS and Linux meta + args including spaces in comm, negative uid, zombies, and >80-col args", () => {
    const longArgs =
      "/opt/homebrew/bin/node /Users/me/My Very Long Workspace Directory Name/packages/frontend-app/node_modules/.bin/vite --port 5173 --host 127.0.0.1";
    const metaStdout = [
      "    1     0     1     0 Ss   launchd",
      "  646     1   646   502 S    Google Chrome",
      "  921   646   646   502 S    Google Chrome Helper (GPU)",
      " 4877     1  4877    -2 Ss   dhcp6d",
      " 9100     1  9100   502 S+   node",
      " 9200  9100  9100   502 Z+   node",
    ].join("\n");

    const argsStdout = [
      "    1 /sbin/launchd",
      "  646 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "  921 /Applications/Google Chrome.app/Contents/Frameworks/Helper --type=gpu",
      " 4877 /usr/libexec/dhcp6d",
      ` 9100 ${longArgs}`,
      " 9200 (node)",
    ].join("\n");

    const map = parsePsTables(metaStdout, argsStdout);
    expect(map.get(646)).toEqual({
      pid: 646,
      ppid: 1,
      pgid: 646,
      uid: 502,
      stat: "S",
      comm: "Google Chrome",
      args: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
    expect(map.get(921)?.comm).toBe("Google Chrome Helper (GPU)");
    expect(map.get(4877)?.uid).toBe(-2);
    expect(map.get(9100)?.args).toBe(longArgs);
    expect(isZombieProcess(map.get(9200))).toBe(true);
    expect(isZombieProcess(map.get(9100))).toBe(false);
  });

  it("treats zombie processes as dead in isPidAlive even when OS still has their PID", () => {
    const processes = new Map<number, ProcessInfo>([
      [process.pid, makeProc({ pid: process.pid, stat: "Z+" })],
    ]);
    expect(isPidAlive(process.pid, processes)).toBe(false);

    processes.set(process.pid, makeProc({ pid: process.pid, stat: "S+" }));
    expect(isPidAlive(process.pid, processes)).toBe(true);
  });
});

describe("parsePsEnvOutput & parseProcEnviron", () => {
  it("extracts repo env vars while excluding OLDPWD and preserving spaces in paths", () => {
    expect(REPO_ENV_KEYS).not.toContain("OLDPWD");

    const psOut = [
      "1234 node /Users/me/My Repo/server.js PWD=/Users/me/My Repo OLDPWD=/Users/me/old-repo INIT_CWD=/Users/me/My Repo/packages/web PATH=/usr/bin:/bin",
      "5678 python3 -m uvicorn app:app VIRTUAL_ENV=/Users/me/repo/.venv HOME=/Users/me",
    ].join("\n");

    const envs = parsePsEnvOutput(psOut);
    expect(envs.get(1234)).toEqual({
      PWD: "/Users/me/My Repo",
      INIT_CWD: "/Users/me/My Repo/packages/web",
    });
    expect(envs.get(1234)?.OLDPWD).toBeUndefined();
    expect(envs.get(5678)).toEqual({
      VIRTUAL_ENV: "/Users/me/repo/.venv",
    });

    const procEnv = parseProcEnviron(
      "HOME=/home/dev\0OLDPWD=/home/dev/other\0PWD=/home/dev/my repo\0PROJECT_ROOT=/home/dev/my repo\0PATH=/usr/bin\0",
    );
    expect(procEnv).toEqual({
      PWD: "/home/dev/my repo",
      PROJECT_ROOT: "/home/dev/my repo",
    });
  });

  it("avoids mistaking CLI arguments like PROJECT_ROOT=/repo for environment entries", () => {
    const psOut = [
      "9001 node /other/server.js PROJECT_ROOT=/repo --port 3000 PWD=/other PATH=/usr/bin",
      "9002 node /other/server.js PROJECT_ROOT=/repo /other/entry.js PWD=/other PATH=/usr/bin",
      "9003 node /other/server.js -- PROJECT_ROOT=/repo PWD=/other PATH=/usr/bin",
    ].join("\n");

    // Without argsByPid heuristic:
    const withoutArgs = parsePsEnvOutput(psOut);
    expect(withoutArgs.get(9001)).toEqual({ PWD: "/other" });
    expect(withoutArgs.get(9002)).toEqual({ PWD: "/other" });
    expect(withoutArgs.get(9003)).toEqual({ PWD: "/other" });

    // With exact argsByPid prefix stripping (even when PROJECT_ROOT=/repo is the final CLI arg):
    const exactPsOut =
      "9004 node /other/server.js PROJECT_ROOT=/repo PWD=/other PATH=/usr/bin";
    const argsByPid = new Map<number, string>([
      [9004, "node /other/server.js PROJECT_ROOT=/repo"],
    ]);
    const withArgs = parsePsEnvOutput(exactPsOut, argsByPid);
    expect(withArgs.get(9004)).toEqual({ PWD: "/other" });
  });

  it("parses macOS ps -wwo pid=,comm= absolute executable paths and ignores rewritten titles", () => {
    const stdout = [
      " 101 /Users/me/repo/target/debug/my-server",
      " 102 next-server (v15.1.0)",
      " 103 /Users/me/My Project/bin/api (deleted)",
    ].join("\n");
    const exes = parsePsCommPaths(stdout);
    expect(exes.get(101)).toBe("/Users/me/repo/target/debug/my-server");
    expect(exes.get(102)).toBeUndefined();
    expect(exes.get(103)).toBe("/Users/me/My Project/bin/api");
  });
});

// ---------------------------------------------------------------------------
// Unit tests: path matching, naming, attribution, orphans, grouping, killing
// ---------------------------------------------------------------------------

describe("path boundary matching & resolveRepoRoots hardening", () => {
  it("enforces exact directory boundaries and rejects root /", () => {
    expect(isPathInsideRoot("/Users/me/repo", "/Users/me/repo")).toBe(true);
    expect(isPathInsideRoot("/Users/me/repo/src/index.ts", "/Users/me/repo/")).toBe(true);
    expect(isPathInsideRoot("/Users/me/repo-2/src", "/Users/me/repo")).toBe(false);
    expect(isPathInsideRoot("/Users/me/repo_bak", "/Users/me/repo")).toBe(false);
    expect(isPathInsideRoot("/Users/me/repo", "/")).toBe(false);
  });

  it("matches cmdline paths with flags, quotes, spaces, and file URLs safely", () => {
    const roots = ["/Users/me/repo", "/Users/me/My Repo"];
    expect(cmdlineMatchesAnyRoot("node /Users/me/repo/server.js", roots)).toBe(true);
    expect(
      cmdlineMatchesAnyRoot("vite --config=/Users/me/repo/vite.config.ts", roots),
    ).toBe(true);
    expect(
      cmdlineMatchesAnyRoot('node "/Users/me/My Repo/dist/index.js"', roots),
    ).toBe(true);
    expect(
      cmdlineMatchesAnyRoot("node file:///Users/me/repo/entry.mjs", roots),
    ).toBe(true);
    expect(cmdlineMatchesAnyRoot("node /Users/me/repo-2/server.js", roots)).toBe(false);
    expect(cmdlineMatchesAnyRoot("node /Users/me/repository/server.js", roots)).toBe(false);
    expect(cmdlineMatchesAnyRoot("node /tmp/Users/me/repo/server.js", roots)).toBe(false);

    expect(argsStartsWithAnyRoot("/Users/me/repo/bin/api --port 8080", roots)).toBe(true);
    expect(argsStartsWithAnyRoot('"/Users/me/My Repo/bin/api" --port 8080', roots)).toBe(true);
    expect(argsStartsWithAnyRoot("/Users/me/repo-2/bin/api", roots)).toBe(false);
    if (process.platform === "darwin") {
      expect(argsStartsWithAnyRoot("/users/me/REPO/bin/api", roots)).toBe(true);
    }
  });

  it("rejects broad non-repo roots and symlinks resolving to / or broad roots", async () => {
    expect(await resolveRepoRoots("/")).toEqual([]);
    expect(await resolveRepoRoots(null)).toEqual([]);
    expect(await resolveRepoRoots(homedir())).toEqual([]);
    expect(await resolveRepoRoots("/tmp")).toEqual([]);
    expect(await resolveRepoRoots("/private/tmp")).toEqual([]);
    expect(await resolveRepoRoots("/var")).toEqual([]);
    expect(await resolveRepoRoots("/private/var")).toEqual([]);
    expect(await resolveRepoRoots("/Users")).toEqual([]);
    expect(await resolveRepoRoots("/home")).toEqual([]);

    const base = await mkdtemp(path.join(tmpdir(), "bb-ports-sym-"));
    try {
      const target = path.join(base, "real-repo");
      const link = path.join(base, "link-repo");
      const rootLink = path.join(base, "root-link");
      const homeLink = path.join(base, "home-link");
      await mkdir(target);
      await symlink(target, link);
      await symlink("/", rootLink);
      await symlink(homedir(), homeLink);

      // Valid symlink returns both raw and realpath
      const roots = await resolveRepoRoots(link);
      expect(roots.length).toBeGreaterThanOrEqual(2);
      expect(roots.some((r) => r.endsWith("/link-repo"))).toBe(true);
      expect(roots.some((r) => r.endsWith("/real-repo"))).toBe(true);

      // Symlink pointing to "/" or homedir MUST return [] completely!
      expect(await resolveRepoRoots(rootLink)).toEqual([]);
      expect(await resolveRepoRoots(homeLink)).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("extractProcessName", () => {
  it("extracts concise tool names from common dev server command lines", () => {
    expect(
      extractProcessName("node /repo/node_modules/.bin/vite --port 5173"),
    ).toBe("vite");
    expect(
      extractProcessName("python3 -m uvicorn app.main:app --reload"),
    ).toBe("uvicorn");
    expect(extractProcessName("next-server (v15.1.0)")).toBe("next-server");
    expect(
      extractProcessName("/repo/.venv/bin/python /repo/.venv/bin/gunicorn -w 4 app:app"),
    ).toBe("gunicorn");
    expect(extractProcessName("/repo/target/debug/my-api --bind 0.0.0.0:8080")).toBe(
      "my-api",
    );
    expect(
      extractProcessName(
        "node /repo/apps/mobile/node_modules/.bin/../expo/bin/cli start --web --port 8082",
      ),
    ).toBe("expo");
    expect(
      extractProcessName(
        "node /repo/node_modules/@acme/dev-proxy/dist/cli.js --port 4000",
      ),
    ).toBe("dev-proxy");
    expect(
      extractProcessName(
        "node /repo/node_modules/@storybook/cli/bin/index.js dev -p 6006",
      ),
    ).toBe("storybook");
    expect(extractProcessName("node /repo/server.js")).toBe("server.js");
    expect(extractProcessName("node /repo/server.ts")).toBe("server.ts");
    expect(
      extractProcessName("node --experimental-strip-types /repo/server.ts --port 3000"),
    ).toBe("server.ts");
    expect(
      extractProcessName('node -e "require(\'http\').createServer().listen(3000)"'),
    ).toBe("node");
    expect(extractProcessName("node")).toBe("node");
    expect(extractProcessName("python3 manage.py runserver 0.0.0.0:8000")).toBe(
      "manage.py",
    );
    expect(extractProcessName('python3 -c "import http.server"')).toBe("python3");
    expect(extractProcessName("php artisan serve --port=8000")).toBe("artisan");
    expect(extractProcessName("php -S 127.0.0.1:8000")).toBe("php");
    expect(extractProcessName("bun run /repo/api.ts")).toBe("api.ts");
    expect(extractProcessName("deno serve --port 8000 /repo/main.ts")).toBe("main.ts");
    expect(extractProcessName("bundle exec rails s")).toBe("rails");
    expect(
      extractProcessName(
        "ruby /Users/me/.rbenv/versions/3.2.0/bin/bundle exec puma -C config/puma.rb",
      ),
    ).toBe("puma");
    expect(
      extractProcessName(
        "/Users/binho/Documents/my project/target/debug/my-server --port 8080",
      ),
    ).toBe("my-server");
    expect(
      extractProcessName(
        "node /Users/binho/Documents/my project/node_modules/.bin/vite --port 5173",
      ),
    ).toBe("vite");
    expect(
      extractProcessName(
        "/Users/binho/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent",
      ),
    ).toBe("figma_agent");
  });
});

describe("attributeListeners (7 signals, stale PWD guard, sh -c traversal, open-file exclusions)", () => {
  const repoRoots = ["/Users/me/repo"];

  it("attributes all 7 signals, traverses sh -c ancestors, ignores stale PWD/INIT_CWD when cwd is external", () => {
    const processes = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, ppid: 0, pgid: 1, comm: "launchd", args: "/sbin/launchd" })],
      // Self chain (must be excluded!)
      [50, makeProc({ pid: 50, ppid: 1, pgid: 50, comm: "bb", args: "/Applications/bb.app/Contents/MacOS/bb" })],
      [51, makeProc({ pid: 51, ppid: 50, pgid: 50, comm: "node", args: "node host-worker.mjs" })],
      // 1. cwd
      [101, makeProc({ pid: 101, ppid: 1, comm: "node", args: "node server.js" })],
      // 2. exe
      [102, makeProc({ pid: 102, ppid: 1, comm: "my-api", args: "/Users/me/repo/bin/my-api" })],
      // 3. cmdline
      [103, makeProc({ pid: 103, ppid: 1, comm: "node", args: "node /Users/me/repo/index.js" })],
      // 4. env (cwd is "/" -> allowed to use INIT_CWD)
      [104, makeProc({ pid: 104, ppid: 1, comm: "python3", args: "python3 -m http.server 8004" })],
      // Stale PWD/INIT_CWD when process has known non-root cwd in Repo B -> MUST NOT match Repo A!
      [114, makeProc({ pid: 114, ppid: 1, comm: "node", args: "node server.js" })],
      // 5. ancestor THROUGH non-interactive `/bin/sh -c "vite"`!
      [200, makeProc({ pid: 200, ppid: 1, pgid: 200, comm: "npm", args: "npm run dev" })],
      [201, makeProc({ pid: 201, ppid: 200, pgid: 200, comm: "sh", args: '/bin/sh -c "vite --port 8005"' })],
      [105, makeProc({ pid: 105, ppid: 201, pgid: 201, comm: "worker", args: "worker --port 8005" })],
      // 6. pgid sibling
      [300, makeProc({ pid: 300, ppid: 1, pgid: 300, comm: "tsx", args: "tsx watch" })],
      [106, makeProc({ pid: 106, ppid: 1, pgid: 300, comm: "node", args: "node dist.js" })],
      // 7. open-file: next-server (cwd=/, rewritten title, open file in repo) -> MATCH
      [107, makeProc({ pid: 107, ppid: 1, pgid: 107, comm: "node", args: "next-server (v15)" })],
      // Excluded from open-file: browsers, IDEs, macOS GUI bundles, watchman, ollama
      [108, makeProc({ pid: 108, ppid: 1, pgid: 108, comm: "Google Chrome", args: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" })],
      [109, makeProc({ pid: 109, ppid: 1, pgid: 109, comm: "Code Helper", args: "/Applications/Visual Studio Code.app/Contents/Code Helper" })],
      [110, makeProc({ pid: 110, ppid: 1, pgid: 110, comm: "Arc", args: "/Applications/Arc.app/Contents/MacOS/Arc" })],
      [111, makeProc({ pid: 111, ppid: 1, pgid: 111, comm: "ollama", args: "/opt/homebrew/bin/ollama serve" })],
      [112, makeProc({ pid: 112, ppid: 1, pgid: 112, comm: "CustomGui", args: "/Applications/MyApp.app/Contents/MacOS/MyApp" })],
    ]);

    const signals = emptySignals({
      cwds: new Map([
        [101, "/Users/me/repo"],
        [104, "/"],
        [114, "/Users/me/other-repo"],
        [200, "/Users/me/repo"],
        [107, "/"],
      ]),
      exes: new Map([[102, "/Users/me/repo/bin/my-api"]]),
      envs: new Map<number, Record<string, string>>([
        [104, { INIT_CWD: "/Users/me/repo" }],
        [114, { PWD: "/Users/me/repo", INIT_CWD: "/Users/me/repo" }],
        [300, { PWD: "/Users/me/repo" }],
      ]),
      openFiles: new Map([
        [107, ["/Users/me/repo/.next/server/app.js"]],
        [108, ["/Users/me/repo/index.html"]],
        [109, ["/Users/me/repo/package.json"]],
        [110, ["/Users/me/repo/index.html"]],
        [111, ["/Users/me/repo/Modelfile"]],
        [112, ["/Users/me/repo/README.md"]],
      ]),
    });

    const listeners: ListeningSocket[] = [
      { pid: 50, port: 7000, address: "127.0.0.1" },
      { pid: 51, port: 7001, address: "127.0.0.1" },
      { pid: 101, port: 8001, address: "127.0.0.1" },
      { pid: 102, port: 8002, address: "127.0.0.1" },
      { pid: 103, port: 8003, address: "127.0.0.1" },
      { pid: 104, port: 8004, address: "127.0.0.1" },
      { pid: 114, port: 8014, address: "127.0.0.1" },
      { pid: 105, port: 8005, address: "127.0.0.1" },
      { pid: 106, port: 8006, address: "127.0.0.1" },
      { pid: 107, port: 8007, address: "127.0.0.1" },
      { pid: 108, port: 9222, address: "127.0.0.1", commandName: "Google Chrome" },
      { pid: 109, port: 9333, address: "127.0.0.1", commandName: "Code Helper" },
      { pid: 110, port: 9444, address: "127.0.0.1", commandName: "Arc" },
      { pid: 111, port: 11434, address: "127.0.0.1", commandName: "ollama" },
      { pid: 112, port: 9555, address: "127.0.0.1", commandName: "CustomGui" },
    ];

    const protectedPids = buildProtectedPids(51, processes, 50);
    const attributed = attributeListeners({
      listeners,
      processes,
      repoRoots,
      protectedPids,
      signals,
    });

    const byPort = new Map(attributed.map((a) => [a.port, a.matchedBy]));
    expect(byPort.get(7000)).toBeUndefined();
    expect(byPort.get(7001)).toBeUndefined();
    expect(byPort.get(8001)).toBe("cwd");
    expect(byPort.get(8002)).toBe("exe");
    expect(byPort.get(8003)).toBe("cmdline");
    expect(byPort.get(8004)).toBe("env");
    expect(byPort.get(8014)).toBeUndefined(); // stale PWD/INIT_CWD ignored!
    expect(byPort.get(8005)).toBe("ancestor"); // traversed sh -c to npm!
    expect(byPort.get(8006)).toBe("pgid");
    expect(byPort.get(8007)).toBe("open-file");
    expect(byPort.get(9222)).toBeUndefined();
    expect(byPort.get(9333)).toBeUndefined();
    expect(byPort.get(9444)).toBeUndefined();
    expect(byPort.get(11434)).toBeUndefined();
    expect(byPort.get(9555)).toBeUndefined();

    // GUI app bundles inside repoRoots are NOT excluded, outside repoRoots ARE excluded.
    expect(isExcludedFromOpenFileMatch(processes.get(112), undefined, repoRoots)).toBe(true);
    expect(
      isExcludedFromOpenFileMatch(
        makeProc({ pid: 113, comm: "MyApp", args: "/Users/me/repo/Applications/MyApp.app/Contents/MacOS/MyApp" }),
        undefined,
        repoRoots,
      ),
    ).toBe(false);
  });

  it("selectPidsForOpenFileScan skips processes with known non-root external cwd", () => {
    const processes = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, comm: "postgres", args: "postgres -D /var/lib/pg" })],
      [2, makeProc({ pid: 2, comm: "node", args: "next-server (v15)" })],
      [3, makeProc({ pid: 3, comm: "daemon", args: "daemon --port 9000" })],
      [4, makeProc({ pid: 4, comm: "watchman", args: "/opt/homebrew/bin/watchman" })],
    ]);
    const listeners: ListeningSocket[] = [
      { pid: 1, port: 5432, address: "127.0.0.1" },
      { pid: 2, port: 3000, address: "127.0.0.1" },
      { pid: 3, port: 9000, address: "127.0.0.1" },
      { pid: 4, port: 9001, address: "127.0.0.1" },
    ];
    const cwds = new Map<number, string>([
      [1, "/var/lib/postgresql/data"],
      [2, "/"],
      // pid 3 has unknown cwd
      [4, "/"],
    ]);

    const selected = selectPidsForOpenFileScan({
      listeners,
      processes,
      cwds,
      repoRoots: ["/Users/me/repo"],
      protectedPids: new Set([0]),
      alreadyMatchedPids: new Set(),
    });

    expect(selected.sort((a, b) => a - b)).toEqual([2, 3]);
  });

  it("excludes coding agents, ACP bridges, IDEs, OrbStack, and FigmaAgent while including real dev servers spawned by agents", () => {
    const processes = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, ppid: 0, pgid: 1, comm: "launchd", args: "/sbin/launchd" })],
      [50, makeProc({ pid: 50, ppid: 1, pgid: 50, comm: "node", args: "pi" })],
      [
        51,
        makeProc({
          pid: 51,
          ppid: 50,
          pgid: 51,
          comm: "agy_acp_server.p",
          args: "/Users/me/.local/opt/agy-acp/current/agy_acp_server.par",
        }),
      ],
      [
        52,
        makeProc({
          pid: 52,
          ppid: 51,
          pgid: 51,
          comm: "localharness_ext",
          args: "/Users/me/.local/opt/agy-acp/current/localharness_external",
        }),
      ],
      [
        53,
        makeProc({
          pid: 53,
          ppid: 50,
          pgid: 53,
          comm: "node",
          args: "node /repo/node_modules/.bin/vite --port 5173",
        }),
      ],
      [
        54,
        makeProc({
          pid: 54,
          ppid: 1,
          pgid: 54,
          comm: "node",
          args: "node /usr/local/bin/claude --continue",
        }),
      ],
      [
        55,
        makeProc({
          pid: 55,
          ppid: 54,
          pgid: 55,
          comm: "node",
          args: "next-server (v15.1.0)",
        }),
      ],
      [
        56,
        makeProc({
          pid: 56,
          ppid: 50,
          pgid: 56,
          comm: "node",
          args: "node server.js",
        }),
      ],
      [
        57,
        makeProc({
          pid: 57,
          ppid: 1,
          pgid: 57,
          comm: "Code Helper (Plugin)",
          args: "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)",
        }),
      ],
      [
        58,
        makeProc({
          pid: 58,
          ppid: 1,
          pgid: 58,
          comm: "OrbStack",
          args: "/Applications/OrbStack.app/Contents/MacOS/OrbStack",
        }),
      ],
      [
        59,
        makeProc({
          pid: 59,
          ppid: 1,
          pgid: 59,
          comm: "figma_agent",
          args: "/Users/binho/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent",
        }),
      ],
      // Truncated OS comm with empty args (macOS 16-char / Linux 15-char)
      [60, makeProc({ pid: 60, ppid: 1, pgid: 60, comm: "agy_acp_server.p", args: "" })],
      [61, makeProc({ pid: 61, ppid: 1, pgid: 61, comm: "localharness_ex", args: "" })],
    ]);

    // Verify OS comm truncation matching even with empty args
    expect(isWorkspaceAgentProcess(processes.get(60))).toBe(true);
    expect(isInteractiveOrSystemProcess(processes.get(60), ["/repo"])).toBe(true);
    expect(isWorkspaceAgentProcess(processes.get(61))).toBe(true);
    expect(isInteractiveOrSystemProcess(processes.get(61), ["/repo"])).toBe(true);
    expect(isInteractiveOrSystemProcess(processes.get(58), ["/repo"])).toBe(true);
    expect(isInteractiveOrSystemProcess(processes.get(59), ["/repo"])).toBe(true);
    // Broadened macOS bundle regex catches /Library/... and /System/Library/CoreServices/...
    expect(
      isInteractiveOrSystemProcess(
        makeProc({
          pid: 62,
          comm: "Helper",
          args: "/Library/Application Support/Vendor/Helper.app/Contents/MacOS/Helper",
        }),
        ["/repo"],
      ),
    ).toBe(true);
    expect(
      isInteractiveOrSystemProcess(
        makeProc({
          pid: 63,
          comm: "CoreHelper",
          args: "/System/Library/CoreServices/CoreHelper.app/Contents/MacOS/CoreHelper",
        }),
        ["/repo"],
      ),
    ).toBe(true);

    const listeners: ListeningSocket[] = [
      { pid: 50, port: 50311, address: "127.0.0.1" },
      { pid: 51, port: 50331, address: "127.0.0.1" },
      { pid: 52, port: 50335, address: "127.0.0.1" },
      { pid: 53, port: 5173, address: "127.0.0.1" },
      { pid: 54, port: 50340, address: "127.0.0.1" },
      { pid: 55, port: 3000, address: "127.0.0.1" },
      { pid: 56, port: 4000, address: "127.0.0.1" },
      { pid: 57, port: 50350, address: "127.0.0.1" },
      { pid: 58, port: 50360, address: "127.0.0.1" },
      { pid: 59, port: 44950, address: "127.0.0.1" },
      { pid: 60, port: 50370, address: "127.0.0.1" },
      { pid: 61, port: 50371, address: "127.0.0.1" },
    ];

    const attributed = attributeListeners({
      listeners,
      processes,
      repoRoots: ["/repo"],
      protectedPids: new Set([0, 1]),
      signals: {
        cwds: new Map([
          [50, "/repo"],
          [51, "/repo"],
          [52, "/repo"],
          [53, "/repo"],
          [54, "/repo"],
          [55, "/tmp"], // spawned by claude (54) -> attributed via ancestor!
          [56, "/tmp"], // spawned by pi (50) -> attributed via ancestor!
          [57, "/repo"],
          [58, "/repo"],
          [59, "/repo"],
          [60, "/repo"],
          [61, "/repo"],
        ]),
        exes: new Map(),
        envs: new Map(),
        openFiles: new Map(),
      },
    });

    expect(attributed.map((a) => [a.port, a.matchedBy])).toEqual([
      [5173, "cwd"],
      [3000, "ancestor"],
      [4000, "ancestor"],
    ]);

    // When includeInternal is true, repo-attributed agents/IDEs/desktop apps are
    // also surfaced as view-only (`internal: true`, `orphaned: false`) while
    // workspace servers remain `internal: false`.
    const withInternal = attributeListeners({
      listeners,
      processes,
      repoRoots: ["/repo"],
      protectedPids: new Set([0, 1]),
      signals: {
        cwds: new Map([
          [50, "/repo"],
          [51, "/repo"],
          [52, "/repo"],
          [53, "/repo"],
          [54, "/repo"],
          [55, "/tmp"],
          [56, "/tmp"],
          [57, "/repo"],
          [58, "/repo"],
          [59, "/repo"],
          [60, "/repo"],
          [61, "/repo"],
        ]),
        exes: new Map(),
        envs: new Map(),
        openFiles: new Map(),
      },
      includeInternal: true,
    });

    const internalPorts = withInternal
      .filter((a) => a.internal)
      .map((a) => a.port)
      .sort((a, b) => a - b);
    const workspacePorts = withInternal
      .filter((a) => !a.internal)
      .map((a) => a.port)
      .sort((a, b) => a - b);

    expect(workspacePorts).toEqual([3000, 4000, 5173]);
    expect(internalPorts).toEqual([
      44950, 50311, 50331, 50335, 50340, 50350, 50360, 50370, 50371,
    ]);
    // Internal processes are never marked orphaned.
    expect(withInternal.filter((a) => a.internal).every((a) => !a.orphaned)).toBe(
      true,
    );
  });

  it("blocks cross-repo env vars (all REPO_ENV_KEYS) and incidental CLI path args when cwd is in another repo, while still allowing exe in repo", () => {
    const processes = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, ppid: 0, pgid: 1, comm: "launchd", args: "/sbin/launchd" })],
      // Other repo server inheriting VIRTUAL_ENV / CARGO_MANIFEST_DIR / PROJECT_ROOT / GOPATH from /repo
      [201, makeProc({ pid: 201, ppid: 1, comm: "python3", args: "python3 -m uvicorn app:app" })],
      // Other repo server with incidental CLI path arg referencing /repo
      [
        202,
        makeProc({
          pid: 202,
          ppid: 1,
          comm: "node",
          args: "node /other-repo/server.js --watch /repo/shared",
        }),
      ],
      // Binary whose exe IS inside /repo even though cwd is external -> STILL allowed
      [203, makeProc({ pid: 203, ppid: 1, comm: "my-api", args: "/repo/bin/my-api --port 8083" })],
    ]);

    const listeners: ListeningSocket[] = [
      { pid: 201, port: 8081, address: "127.0.0.1" },
      { pid: 202, port: 8082, address: "127.0.0.1" },
      { pid: 203, port: 8083, address: "127.0.0.1" },
    ];

    const attributed = attributeListeners({
      listeners,
      processes,
      repoRoots: ["/repo"],
      protectedPids: new Set([0, 1]),
      signals: {
        cwds: new Map([
          [201, "/other-repo"],
          [202, "/other-repo"],
          [203, "/other-repo"],
        ]),
        exes: new Map([[203, "/repo/bin/my-api"]]),
        envs: new Map<number, Record<string, string>>([
          [
            201,
            {
              VIRTUAL_ENV: "/repo/.venv",
              CARGO_MANIFEST_DIR: "/repo",
              PROJECT_ROOT: "/repo",
              GOPATH: "/repo/go",
              npm_config_local_prefix: "/repo",
            },
          ],
        ]),
        openFiles: new Map(),
      },
    });

    expect(attributed.map((a) => [a.port, a.matchedBy])).toEqual([[8083, "exe"]]);
  });

  it("attributes background helper/MCP child of a workspace agent even when child chdirs to /tmp, without leaking another project's server", () => {
    const processes = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, ppid: 0, pgid: 1, comm: "launchd", args: "/sbin/launchd" })],
      [
        50,
        makeProc({
          pid: 50,
          ppid: 1,
          pgid: 50,
          comm: "agy_acp_server.p",
          args: "/Users/me/.local/opt/agy-acp/current/agy_acp_server.par",
        }),
      ],
      [
        51,
        makeProc({
          pid: 51,
          ppid: 50,
          pgid: 51,
          comm: "node",
          args: "node /usr/local/lib/mcp-helper.js --port 50401",
        }),
      ],
      [
        52,
        makeProc({
          pid: 52,
          ppid: 50,
          pgid: 52,
          comm: "node",
          args: "node /other-repo/server.js --port 50402",
        }),
      ],
    ]);

    const listeners: ListeningSocket[] = [
      { pid: 51, port: 50401, address: "127.0.0.1" },
      { pid: 52, port: 50402, address: "127.0.0.1" },
    ];

    const attributed = attributeListeners({
      listeners,
      processes,
      repoRoots: ["/repo"],
      protectedPids: new Set([0, 1]),
      signals: {
        cwds: new Map([
          [50, "/repo"],
          [51, "/tmp"],
          [52, "/other-repo"],
        ]),
        exes: new Map(),
        envs: new Map(),
        openFiles: new Map(),
      },
    });

    expect(attributed.map((a) => [a.port, a.matchedBy])).toEqual([
      [50401, "ancestor"],
    ]);
  });

  it("includes /tmp and homedir() detached daemons in selectPidsForOpenFileScan", () => {
    const processes = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, comm: "worker", args: "worker --daemon" })],
      [2, makeProc({ pid: 2, comm: "postgres", args: "postgres -D /var/lib/pg" })],
      [3, makeProc({ pid: 3, comm: "node", args: "node home-worker.js" })],
    ]);
    const selected = selectPidsForOpenFileScan({
      listeners: [
        { pid: 1, port: 9100, address: "127.0.0.1" },
        { pid: 2, port: 5432, address: "127.0.0.1" },
        { pid: 3, port: 9101, address: "127.0.0.1" },
      ],
      processes,
      cwds: new Map([
        [1, "/tmp"],
        [2, "/var/lib/pg"],
        [3, homedir()],
      ]),
      repoRoots: ["/repo"],
      protectedPids: new Set([0]),
      alreadyMatchedPids: new Set(),
    });
    expect(selected.sort((a, b) => a - b)).toEqual([1, 3]);
  });
});

describe("isOrphanedProcess", () => {
  it("detects ppid=1, missing parent, Linux systemd --user, orphaned master->sh -c->worker, and non-orphans under zsh", () => {
    const processes = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, ppid: 0, pgid: 1, comm: "launchd", args: "/sbin/launchd" })],
      [1050, makeProc({ pid: 1050, ppid: 1, pgid: 1050, comm: "systemd", args: "/lib/systemd/systemd --user" })],
      [500, makeProc({ pid: 500, ppid: 1, pgid: 500, comm: "-zsh", args: "-zsh" })],
      // Direct orphan (ppid=1)
      [1001, makeProc({ pid: 1001, ppid: 1, pgid: 1001 })],
      // Missing parent (ppid=9999 not in table)
      [1002, makeProc({ pid: 1002, ppid: 9999, pgid: 1002 })],
      // Linux systemd --user subreaper
      [1003, makeProc({ pid: 1003, ppid: 1050, pgid: 1003 })],
      // Orphaned master (ppid=1) -> sh -c -> worker
      [2000, makeProc({ pid: 2000, ppid: 1, pgid: 2000, comm: "npm", args: "npm run dev" })],
      [2001, makeProc({ pid: 2001, ppid: 2000, pgid: 2000, comm: "sh", args: '/bin/sh -c "vite"' })],
      [2002, makeProc({ pid: 2002, ppid: 2001, pgid: 2000, comm: "node", args: "node vite" })],
      // Normal tree under living shell (-zsh) -> sh -c -> node
      [3000, makeProc({ pid: 3000, ppid: 500, pgid: 3000, comm: "sh", args: '/bin/sh -c "node server.js"' })],
      [3001, makeProc({ pid: 3001, ppid: 3000, pgid: 3000, comm: "node", args: "node server.js" })],
    ]);

    const repoPids = new Set([1001, 1002, 1003, 2000, 2002, 3001]);
    const isDirect = (pid: number) => repoPids.has(pid);

    expect(isOrphanedProcess(1001, processes, isDirect)).toBe(true);
    expect(isOrphanedProcess(1002, processes, isDirect)).toBe(true);
    expect(isOrphanedProcess(1003, processes, isDirect)).toBe(true);
    expect(isOrphanedProcess(2002, processes, isDirect)).toBe(true);
    expect(isOrphanedProcess(3001, processes, isDirect)).toBe(false);
  });

  it("traverses neutral wrappers (/usr/bin/env), respects repoRoots, and does not flag managed brew/system daemons as orphans", () => {
    const processes = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, ppid: 0, pgid: 1, comm: "launchd", args: "/sbin/launchd" })],
      [500, makeProc({ pid: 500, ppid: 1, pgid: 500, comm: "-zsh", args: "-zsh" })],
      // Orphaned via /usr/bin/env -> node
      [4000, makeProc({ pid: 4000, ppid: 1, pgid: 4000, comm: "env", args: "/usr/bin/env PORT=3000 node server.js" })],
      [4001, makeProc({ pid: 4001, ppid: 4000, pgid: 4001, comm: "node", args: "node /repo/server.js" })],
      // Non-orphaned via -zsh -> /usr/bin/env -> node
      [4100, makeProc({ pid: 4100, ppid: 500, pgid: 4100, comm: "env", args: "/usr/bin/env PORT=3001 node server.js" })],
      [4101, makeProc({ pid: 4101, ppid: 4100, pgid: 4101, comm: "node", args: "node /repo/server.js" })],
      // Managed brew services / launchd daemon (PPID=1) -> NOT orphaned
      [
        4200,
        makeProc({
          pid: 4200,
          ppid: 1,
          pgid: 4200,
          comm: "postgres",
          args: "/opt/homebrew/opt/postgresql@16/bin/postgres -D /opt/homebrew/var/postgresql@16",
        }),
      ],
      // External GUI app parent -> NOT orphaned; repo-internal app parent (ppid=1) -> orphaned
      [4300, makeProc({ pid: 4300, ppid: 1, pgid: 4300, comm: "MyApp", args: "/repo/Applications/MyApp.app/Contents/MacOS/MyApp" })],
      [4301, makeProc({ pid: 4301, ppid: 4300, pgid: 4301, comm: "node", args: "node /repo/server.js" })],
    ]);

    const repoPids = new Set([4001, 4101, 4300, 4301]);
    const isDirect = (pid: number) => repoPids.has(pid);

    expect(isOrphanedProcess(4001, processes, isDirect, ["/repo"])).toBe(true);
    expect(isOrphanedProcess(4101, processes, isDirect, ["/repo"])).toBe(false);
    expect(isOrphanedProcess(4200, processes, isDirect, ["/repo"])).toBe(false);
    expect(isOrphanedProcess(4301, processes, isDirect, ["/repo"])).toBe(true);
  });
});

describe("groupRepoPorts", () => {
  it("merges dual-stack sockets & multi-worker PIDs and sorts ascending by port", () => {
    const processes = new Map<number, ProcessInfo>([
      [400, makeProc({ pid: 400, ppid: 1, pgid: 400, comm: "python3", args: "python3 -m uvicorn app:app --workers 2" })],
      [401, makeProc({ pid: 401, ppid: 400, pgid: 400, comm: "python3", args: "python3 worker 1" })],
      [402, makeProc({ pid: 402, ppid: 400, pgid: 400, comm: "python3", args: "python3 worker 2" })],
      [500, makeProc({ pid: 500, ppid: 1, pgid: 500, comm: "node", args: "node /repo/node_modules/.bin/vite --port 3000" })],
    ]);

    const ports = groupRepoPorts(
      [
        { pid: 402, port: 8000, address: "127.0.0.1", matchedBy: "ancestor", orphaned: true },
        { pid: 401, port: 8000, address: "127.0.0.1", matchedBy: "cwd", orphaned: true },
        { pid: 400, port: 8000, address: "::1", matchedBy: "cwd", orphaned: true },
        { pid: 500, port: 3000, address: "::1", matchedBy: "cwd", orphaned: false },
        { pid: 500, port: 3000, address: "127.0.0.1", matchedBy: "cwd", orphaned: false },
      ],
      processes,
    );

    expect(ports).toEqual([
      {
        port: 3000,
        pid: 500,
        pids: [500],
        processName: "vite",
        command: "node /repo/node_modules/.bin/vite --port 3000",
        addresses: ["127.0.0.1", "::1"],
        orphaned: false,
        matchedBy: "cwd",
        internal: false,
      },
      {
        port: 8000,
        pid: 400,
        pids: [400, 401, 402],
        processName: "uvicorn",
        command: "python3 -m uvicorn app:app --workers 2",
        addresses: ["127.0.0.1", "::1"],
        orphaned: true,
        matchedBy: "cwd",
        internal: false,
      },
    ]);
  });

  it("preserves view-only internal flag and prioritizes workspace ports before internal ports", () => {
    const processes = new Map<number, ProcessInfo>([
      [10, makeProc({ pid: 10, ppid: 1, pgid: 10, comm: "pi", args: "pi" })],
      [20, makeProc({ pid: 20, ppid: 1, pgid: 20, comm: "node", args: "node /repo/node_modules/.bin/vite" })],
    ]);

    const ports = groupRepoPorts(
      [
        { pid: 10, port: 50583, address: "127.0.0.1", matchedBy: "cwd", orphaned: true, internal: true },
        { pid: 20, port: 5173, address: "127.0.0.1", matchedBy: "cwd", orphaned: false, internal: false },
      ],
      processes,
    );

    expect(ports).toEqual([
      {
        port: 5173,
        pid: 20,
        pids: [20],
        processName: "vite",
        command: "node /repo/node_modules/.bin/vite",
        addresses: ["127.0.0.1"],
        orphaned: false,
        matchedBy: "cwd",
        internal: false,
      },
      {
        port: 50583,
        pid: 10,
        pids: [10],
        processName: "pi",
        command: "pi",
        addresses: ["127.0.0.1"],
        orphaned: false,
        matchedBy: "cwd",
        internal: true,
      },
    ]);
  });
});

describe("shell classification, coding-agent protection, planKillTargets & fuser guardrail", () => {
  it("strictly guards isNonInteractiveRepoWrapperShell against interactive/login/rcfile/bb-project-actions/unscoped shells", () => {
    const roots = ["/repo"];

    // Allowed non-interactive repo wrappers:
    expect(
      isNonInteractiveRepoWrapperShell(
        makeProc({ pid: 10, comm: "sh", args: 'sh -c "while true; do node /repo/server.js; done"' }),
        roots,
      ),
    ).toBe(true);
    expect(
      isNonInteractiveRepoWrapperShell(
        makeProc({ pid: 11, comm: "bash", args: "bash /repo/dev.sh" }),
        roots,
      ),
    ).toBe(true);
    expect(
      isNonInteractiveRepoWrapperShell(
        makeProc({ pid: 12, comm: "sh", args: 'sh -ec "npm run dev"' }),
        roots,
        true,
      ),
    ).toBe(true);

    // MUST be rejected:
    const rejected: Array<[string, string, boolean]> = [
      ["-zsh", "-zsh", true],
      ["zsh", "zsh -i -c 'node /repo/server.js'", true],
      ["bash", "bash --interactive -c 'node /repo/server.js'", true],
      ["bash", "bash -l -c 'node /repo/server.js'", true],
      ["bash", "bash -lc 'node /repo/server.js'", true],
      ["bash", "bash --login -c 'node /repo/server.js'", true],
      ["bash", "bash --rcfile /repo/.bashrc", true],
      ["bash", "bash --init-file /repo/init.sh", true],
      ["sh", "sh -c '/tmp/bb-project-actions-123.sh && node /repo/server.js'", true],
      // `-c` without repo scoping (neither isRepoScoped nor cmdlineMatchesAnyRoot)
      ["sh", 'sh -c "node /other/server.js"', false],
      // `-c` after first non-flag argument (belongs to nested script, not shell!)
      ["sh", "sh /other/script.sh -c foo", false],
    ];

    for (const [comm, args, isScoped] of rejected) {
      expect(
        isNonInteractiveRepoWrapperShell(
          makeProc({ pid: 20, comm, args }),
          roots,
          isScoped,
        ),
        `expected false for ${args}`,
      ).toBe(false);
    }

    expect(
      isNonInteractiveDashCShell(
        makeProc({ pid: 21, comm: "sh", args: "sh /other/script.sh -c foo" }),
      ),
    ).toBe(false);
    expect(
      isNonInteractiveDashCShell(
        makeProc({ pid: 22, comm: "bash", args: "bash -lc 'vite'" }),
      ),
    ).toBe(false);
    expect(
      isNonInteractiveDashCShell(
        makeProc({ pid: 23, comm: "sh", args: "/bin/sh -c 'vite'" }),
      ),
    ).toBe(true);
  });

  it("protects sibling coding agents and terminal editors from kill walks", () => {
    const protectedAgents = [
      makeProc({ pid: 100, comm: "node", args: "pi" }),
      makeProc({ pid: 101, comm: "node", args: "node /usr/local/bin/claude --continue" }),
      makeProc({ pid: 102, comm: "codex", args: "/opt/homebrew/bin/codex" }),
      makeProc({ pid: 103, comm: "nvim", args: "nvim /repo/index.ts" }),
      makeProc({ pid: 104, comm: "zed", args: "/Applications/Zed.app/Contents/MacOS/zed /repo" }),
      makeProc({ pid: 105, comm: "aider", args: "python3 /usr/local/bin/aider" }),
      makeProc({
        pid: 106,
        comm: "node",
        args: "node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
      makeProc({
        pid: 107,
        comm: "node",
        args: "npx @anthropic-ai/claude-code",
      }),
      makeProc({
        pid: 108,
        comm: "node",
        args: "node /Users/me/.pi/agent/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
      }),
      makeProc({
        pid: 109,
        comm: "node",
        args: "node /Users/me/.pi/agent/node_modules/pi-antigravity-acp-provider/src/acp/supervisor.mjs --command /tmp/agy_acp_server.par",
      }),
      makeProc({
        pid: 110,
        comm: "Code Helper (Plugin)",
        args: "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --type=extensionHost",
      }),
      makeProc({
        pid: 111,
        comm: "node",
        args: "node /home/me/.vscode-server/bin/abc123/out/bootstrap-fork.js --type=ptyHost",
      }),
    ];

    for (const proc of protectedAgents) {
      expect(isInteractiveOrSystemProcess(proc, ["/repo"]), `expected protected: ${proc.args}`).toBe(true);
    }

    // Sibling ACP supervisor & IDE helper -> sh -c "npm run dev" -> node /repo/server.js
    const acpTree = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, ppid: 0, pgid: 1, comm: "launchd", args: "/sbin/launchd" })],
      [
        250,
        makeProc({
          pid: 250,
          ppid: 1,
          pgid: 250,
          comm: "node",
          args: "node /Users/me/.pi/agent/node_modules/pi-antigravity-acp-provider/src/acp/supervisor.mjs",
        }),
      ],
      [251, makeProc({ pid: 251, ppid: 250, pgid: 251, comm: "sh", args: '/bin/sh -c "node /repo/server.js"' })],
      [252, makeProc({ pid: 252, ppid: 251, pgid: 251, comm: "node", args: "node /repo/server.js" })],
      [
        260,
        makeProc({
          pid: 260,
          ppid: 1,
          pgid: 260,
          comm: "Code Helper (Plugin)",
          args: "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)",
        }),
      ],
      [261, makeProc({ pid: 261, ppid: 260, pgid: 261, comm: "sh", args: '/bin/sh -c "node /repo/server.js"' })],
      [262, makeProc({ pid: 262, ppid: 261, pgid: 261, comm: "node", args: "node /repo/server.js" })],
    ]);

    const acpPass1 = planKillTargets({
      seedPids: [252, 262],
      processes: acpTree,
      protectedPids: new Set([0, 1]),
      repoRoots: ["/repo"],
      isRepoScopedPid: () => true,
      escalateWrapperShells: false,
    });
    expect(acpPass1.targetPids).toEqual([252, 262]);
    expect(acpPass1.targetPids).not.toContain(250);
    expect(acpPass1.targetPids).not.toContain(260);

    const acpPass3 = planKillTargets({
      seedPids: [252, 262],
      processes: acpTree,
      protectedPids: new Set([0, 1]),
      repoRoots: ["/repo"],
      isRepoScopedPid: () => true,
      escalateWrapperShells: true,
    });
    expect(acpPass3.targetPids).toEqual([251, 261, 252, 262]);
    expect(acpPass3.targetPids).not.toContain(250);
    expect(acpPass3.targetPids).not.toContain(260);

    // Coding agent (claude) -> sh -c "node /repo/server.js" -> node /repo/server.js
    const processes = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, ppid: 0, pgid: 1, comm: "launchd", args: "/sbin/launchd" })],
      [200, makeProc({ pid: 200, ppid: 1, pgid: 200, comm: "node", args: "node /usr/local/bin/claude" })],
      [201, makeProc({ pid: 201, ppid: 200, pgid: 201, comm: "sh", args: 'sh -c "node /repo/server.js"' })],
      [202, makeProc({ pid: 202, ppid: 201, pgid: 201, comm: "node", args: "node /repo/server.js" })],
    ]);

    const pass1 = planKillTargets({
      seedPids: [202],
      processes,
      protectedPids: new Set([0, 1]),
      repoRoots: ["/repo"],
      isRepoScopedPid: (pid) => pid === 200 || pid === 201 || pid === 202,
      escalateWrapperShells: false,
    });
    expect(pass1.targetPids).toEqual([202]);
    expect(pass1.targetPids).not.toContain(200);

    const pass3 = planKillTargets({
      seedPids: [202],
      processes,
      protectedPids: new Set([0, 1]),
      repoRoots: ["/repo"],
      isRepoScopedPid: (pid) => pid === 200 || pid === 201 || pid === 202,
      escalateWrapperShells: true,
    });
    expect(pass3.targetPids).toEqual([201, 202]);
    expect(pass3.targetPids).not.toContain(200);
  });

  it("refuses to target interactive/agent/IDE/GUI processes even if passed directly as seedPids", () => {
    const processes = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, ppid: 0, pgid: 1, comm: "launchd", args: "/sbin/launchd" })],
      [100, makeProc({ pid: 100, ppid: 1, pgid: 100, comm: "node", args: "pi" })],
      [101, makeProc({ pid: 101, ppid: 1, pgid: 101, comm: "node", args: "node /usr/local/bin/claude" })],
      [
        102,
        makeProc({
          pid: 102,
          ppid: 1,
          pgid: 102,
          comm: "agy_acp_server.p",
          args: "/Users/me/.local/opt/agy-acp/current/agy_acp_server.par",
        }),
      ],
      [
        103,
        makeProc({
          pid: 103,
          ppid: 1,
          pgid: 103,
          comm: "localharness_ext",
          args: "/Users/me/.local/opt/agy-acp/current/localharness_external",
        }),
      ],
      [104, makeProc({ pid: 104, ppid: 1, pgid: 104, comm: "OrbStack", args: "/Applications/OrbStack.app/Contents/MacOS/OrbStack" })],
      [
        105,
        makeProc({
          pid: 105,
          ppid: 1,
          pgid: 105,
          comm: "figma_agent",
          args: "/Users/binho/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent",
        }),
      ],
      [106, makeProc({ pid: 106, ppid: 1, pgid: 106, comm: "-zsh", args: "-zsh" })],
      [107, makeProc({ pid: 107, ppid: 1, pgid: 107, comm: "node", args: "node /repo/server.js" })],
    ]);

    const plan = planKillTargets({
      seedPids: [100, 101, 102, 103, 104, 105, 106, 107],
      processes,
      protectedPids: new Set([0, 1]),
      repoRoots: ["/repo"],
      isRepoScopedPid: () => true,
      escalateWrapperShells: true,
    });

    expect(plan.targetPids).toEqual([107]);
    expect(plan.targetPgids).toEqual([107]);
  });

  it("looks past transient sh -c to kill repo reloader (nodemon -> sh -c -> node) while protecting -zsh", () => {
    const processes = new Map<number, ProcessInfo>([
      [1, makeProc({ pid: 1, ppid: 0, pgid: 1, comm: "launchd", args: "/sbin/launchd" })],
      [200, makeProc({ pid: 200, ppid: 1, pgid: 200, comm: "-zsh", args: "-zsh" })],
      [300, makeProc({ pid: 300, ppid: 200, pgid: 300, comm: "node", args: "node /repo/node_modules/.bin/nodemon server.js" })],
      [301, makeProc({ pid: 301, ppid: 300, pgid: 300, comm: "sh", args: '/bin/sh -c "node server.js"' })],
      [302, makeProc({ pid: 302, ppid: 301, pgid: 300, comm: "node", args: "node /repo/server.js" })],
      [303, makeProc({ pid: 303, ppid: 302, pgid: 300, comm: "node", args: "node /repo/worker.js" })],
    ]);

    const repoPids = new Set([300, 302, 303]);
    const plan = planKillTargets({
      seedPids: [302],
      processes,
      protectedPids: new Set([0, 1, 999]),
      repoRoots: ["/repo"],
      isRepoScopedPid: (pid) => repoPids.has(pid),
      escalateWrapperShells: false,
    });

    // Top-down order: nodemon (300) -> sh -c (301) -> server (302) -> worker (303)
    expect(plan.targetPids).toEqual([300, 301, 302, 303]);
    expect(plan.targetPgids).toEqual([300]);
    expect(plan.targetPids).not.toContain(200);
  });

  it("enforces strict fuser guardrail via canRunFuserOnPort", () => {
    const listenerA: ListeningSocket = { pid: 100, port: 3000, address: "127.0.0.1" };
    const listenerB: ListeningSocket = { pid: 200, port: 3000, address: "192.168.1.5" };
    const attrA = { ...listenerA, matchedBy: "cwd" as const, orphaned: false };

    // All live listeners owned & unprotected -> allowed
    expect(
      canRunFuserOnPort({
        listeners: [listenerA],
        attributed: [attrA],
        protectedPids: new Set([0, 1]),
        hasUnresolvedListener: false,
      }),
    ).toBe(true);

    // Mixed with foreign listener on another IP -> FORBIDDEN
    expect(
      canRunFuserOnPort({
        listeners: [listenerA, listenerB],
        attributed: [attrA],
        protectedPids: new Set([0, 1]),
        hasUnresolvedListener: false,
      }),
    ).toBe(false);

    // Any protected PID on port -> FORBIDDEN
    expect(
      canRunFuserOnPort({
        listeners: [listenerA],
        attributed: [attrA],
        protectedPids: new Set([0, 1, 100]),
        hasUnresolvedListener: false,
      }),
    ).toBe(false);

    // Unresolved/root listener present -> FORBIDDEN
    expect(
      canRunFuserOnPort({
        listeners: [listenerA],
        attributed: [attrA],
        protectedPids: new Set([0, 1]),
        hasUnresolvedListener: true,
      }),
    ).toBe(false);
  });

  it("validates port range at entry of forceKillRepoPort", async () => {
    for (const badPort of [0, -1, 65536, 3000.5, Number.NaN]) {
      const res = await forceKillRepoPort({ port: badPort, repoPath: "/tmp/nonexistent" });
      expect(res.stopped).toBe(false);
      expect(res.error).toMatch(/invalid tcp port/i);
    }
  });
});

// ---------------------------------------------------------------------------
// Live OS integration tests (macOS & Linux)
// ---------------------------------------------------------------------------

const isSupportedPlatform =
  process.platform === "darwin" || process.platform === "linux";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(300, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

async function waitForFileJson<T>(filePath: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await readFile(filePath, "utf8");
      if (raw.trim()) return JSON.parse(raw) as T;
    } catch {
      // File not written yet.
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function reserveEphemeralPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const addr = probe.address() as net.AddressInfo;
      const p = addr.port;
      probe.close(() => resolve(p));
    });
  });
}

describe.runIf(isSupportedPlatform)("live OS integration tests", () => {
  const cleanupPids = new Set<number>();
  const cleanupDirs = new Set<string>();

  afterEach(async () => {
    for (const pid of cleanupPids) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Ignore if not a group leader or already gone.
      }
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
    cleanupPids.clear();

    for (const dir of cleanupDirs) {
      await rm(dir, { recursive: true, force: true });
    }
    cleanupDirs.clear();
  });

  it("discovers a detached/orphaned TCP server (PPID=1) and force-kills it cleanly", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "bb-ports-orphan-"));
    cleanupDirs.add(tempDir);

    const readyFile = path.join(tempDir, "ready.json");
    const serverScript = path.join(tempDir, "server.mjs");
    const launcherScript = path.join(tempDir, "launcher.mjs");

    await writeFile(
      serverScript,
      `
import net from "node:net";
import { writeFileSync } from "node:fs";
const server = net.createServer((s) => s.end("ok"));
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, port: addr.port }));
});
setInterval(() => {}, 60000);
`,
    );

    await writeFile(
      launcherScript,
      `
import { spawn } from "node:child_process";
const child = spawn(process.execPath, [${JSON.stringify(serverScript)}], {
  cwd: ${JSON.stringify(tempDir)},
  detached: true,
  stdio: "ignore",
});
child.unref();
process.exit(0);
`,
    );

    await new Promise<void>((resolve, reject) => {
      const p = spawn(process.execPath, [launcherScript], { cwd: tempDir });
      p.once("error", reject);
      p.once("exit", () => resolve());
    });

    const { pid, port } = await waitForFileJson<{ pid: number; port: number }>(readyFile);
    cleanupPids.add(pid);

    await sleep(100);

    const { ports: discovered, scanFailed } = await discoverRepoPortsWithMeta(tempDir);
    expect(scanFailed).toBe(false);
    const match = discovered.find((p) => p.port === port);
    expect(match).toBeDefined();
    expect(match!.pids).toContain(pid);
    expect(match!.orphaned).toBe(true);

    const killRes = await forceKillRepoPort({ port, repoPath: tempDir });
    expect(killRes.stopped).toBe(true);
    expect(killRes.error).toBeNull();
    expect(killRes.remainingPids).toEqual([]);
    expect(killRes.killedPids).toContain(pid);

    expect(isAlive(pid)).toBe(false);
    expect(await canConnect(port)).toBe(false);
  }, 15000);

  it("kills an auto-respawning supervisor (even ignoring SIGTERM) AND its child permanently", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "bb-ports-respawn-"));
    cleanupDirs.add(tempDir);

    const readyFile = path.join(tempDir, "ready.json");
    const serverScript = path.join(tempDir, "child-server.mjs");
    const supervisorScript = path.join(tempDir, "supervisor.mjs");
    const freePort = await reserveEphemeralPort();

    await writeFile(
      serverScript,
      `
import net from "node:net";
import { writeFileSync } from "node:fs";
const port = Number(process.argv[2]);
const server = net.createServer((s) => s.end("ok"));
server.listen(port, "127.0.0.1", () => {
  writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({
    supervisorPid: Number(process.env.SUPERVISOR_PID),
    childPid: process.pid,
    port,
  }));
});
setInterval(() => {}, 60000);
`,
    );

    await writeFile(
      supervisorScript,
      `
import { spawn } from "node:child_process";
process.on("SIGTERM", () => { /* intentionally ignore SIGTERM */ });
const port = process.argv[2];
let child = null;
function start() {
  child = spawn(process.execPath, [${JSON.stringify(serverScript)}, port], {
    cwd: ${JSON.stringify(tempDir)},
    env: { ...process.env, SUPERVISOR_PID: String(process.pid) },
    stdio: "ignore",
  });
  child.once("exit", () => {
    setTimeout(start, 20);
  });
}
start();
setInterval(() => {}, 60000);
`,
    );

    const sup = spawn(process.execPath, [supervisorScript, String(freePort)], {
      cwd: tempDir,
      detached: true,
      stdio: "ignore",
    });
    sup.unref();
    if (sup.pid) cleanupPids.add(sup.pid);

    const ready = await waitForFileJson<{
      supervisorPid: number;
      childPid: number;
      port: number;
    }>(readyFile);
    cleanupPids.add(ready.supervisorPid);
    cleanupPids.add(ready.childPid);

    const killRes = await forceKillRepoPort({ port: freePort, repoPath: tempDir });
    expect(killRes.stopped).toBe(true);
    expect(killRes.error).toBeNull();
    expect(killRes.remainingPids).toEqual([]);
    expect(killRes.killedPids).toContain(ready.supervisorPid);

    await sleep(300);
    expect(isAlive(ready.supervisorPid)).toBe(false);
    expect(isAlive(ready.childPid)).toBe(false);
    expect(await canConnect(freePort)).toBe(false);
  }, 15000);

  it("refuses to kill a port owned by a server running in a different directory", async () => {
    const repoA = await mkdtemp(path.join(tmpdir(), "bb-ports-repo-a-"));
    const repoB = await mkdtemp(path.join(tmpdir(), "bb-ports-repo-b-"));
    cleanupDirs.add(repoA);
    cleanupDirs.add(repoB);

    const readyFile = path.join(repoB, "ready.json");
    const serverScript = path.join(repoB, "server.mjs");

    await writeFile(
      serverScript,
      `
import net from "node:net";
import { writeFileSync } from "node:fs";
const server = net.createServer((s) => s.end("ok"));
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, port: addr.port }));
});
setInterval(() => {}, 60000);
`,
    );

    const child = spawn(process.execPath, [serverScript], {
      cwd: repoB,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    if (child.pid) cleanupPids.add(child.pid);

    const { pid, port } = await waitForFileJson<{ pid: number; port: number }>(readyFile);
    cleanupPids.add(pid);

    const killRes = await forceKillRepoPort({
      port,
      repoPath: repoA,
    });
    expect(killRes.stopped).toBe(false);
    expect(killRes.error).toMatch(/not owned/i);
    expect(killRes.remainingPids).toContain(pid);
    expect(isAlive(pid)).toBe(true);
    expect(await canConnect(port)).toBe(true);
  }, 15000);

  it("does NOT kill a non-respawning sh -c wrapper when its server stops cleanly on Pass 1", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "bb-ports-shonce-"));
    cleanupDirs.add(tempDir);

    const readyFile = path.join(tempDir, "ready.json");
    const serverScript = path.join(tempDir, "server.mjs");
    const freePort = await reserveEphemeralPort();

    await writeFile(
      serverScript,
      `
import net from "node:net";
import { writeFileSync } from "node:fs";
const port = Number(process.argv[2]);
const server = net.createServer((s) => s.end("ok"));
server.listen(port, "127.0.0.1", () => {
  writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, port }));
});
setInterval(() => {}, 60000);
`,
    );

    // Non-respawning wrapper shell: runs server once, then stays alive sleeping
    // (simulates an interactive/one-shot shell wrapper that does NOT respawn).
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(serverScript)} ${freePort}; sleep 10`;
    const wrapper = spawn("/bin/sh", ["-c", cmd], {
      cwd: tempDir,
      detached: true,
      stdio: "ignore",
    });
    wrapper.unref();
    const wrapperPid = wrapper.pid!;
    cleanupPids.add(wrapperPid);

    const { pid: childPid } = await waitForFileJson<{ pid: number; port: number }>(readyFile);
    cleanupPids.add(childPid);

    const killRes = await forceKillRepoPort({ port: freePort, repoPath: tempDir });
    expect(killRes.stopped).toBe(true);
    expect(killRes.error).toBeNull();
    expect(killRes.killedPids).toContain(childPid);
    expect(killRes.killedPids).not.toContain(wrapperPid);
    expect(isAlive(childPid)).toBe(false);
    // Wrapper shell must remain alive because nothing respawned!
    expect(isAlive(wrapperPid)).toBe(true);
  }, 15000);

  it("escalates to kill a respawning `sh -c` loop permanently when a listener actually respawns", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "bb-ports-shloop-"));
    cleanupDirs.add(tempDir);

    const readyFile = path.join(tempDir, "ready.json");
    const serverScript = path.join(tempDir, "server.mjs");
    const freePort = await reserveEphemeralPort();

    await writeFile(
      serverScript,
      `
import net from "node:net";
import { writeFileSync } from "node:fs";
const port = Number(process.argv[2]);
const server = net.createServer((s) => s.end("ok"));
server.listen(port, "127.0.0.1", () => {
  writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, port }));
});
setInterval(() => {}, 60000);
`,
    );

    const loopCmd = `while true; do ${JSON.stringify(process.execPath)} ${JSON.stringify(serverScript)} ${freePort}; sleep 0.05; done`;
    const wrapper = spawn("/bin/sh", ["-c", loopCmd], {
      cwd: tempDir,
      detached: true,
      stdio: "ignore",
    });
    wrapper.unref();
    const wrapperPid = wrapper.pid!;
    cleanupPids.add(wrapperPid);

    const { pid: childPid } = await waitForFileJson<{ pid: number; port: number }>(readyFile);
    cleanupPids.add(childPid);

    const killRes = await forceKillRepoPort({ port: freePort, repoPath: tempDir });
    expect(killRes.stopped).toBe(true);
    expect(killRes.error).toBeNull();
    expect(killRes.remainingPids).toEqual([]);

    await sleep(300);
    expect(isAlive(wrapperPid)).toBe(false);
    expect(await canConnect(freePort)).toBe(false);
  }, 15000);
});
