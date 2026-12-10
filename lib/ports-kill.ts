import type { KillPortResult } from "./contract";
import {
  MAX_KILLED_PIDS,
  MAX_KILL_ANCESTOR_DEPTH,
  MAX_REPORTED_PIDS,
  type AttributedListener,
  type AttributionSignals,
  type KillPortOptions,
  type KillTargetPlan,
  type ListeningScanResult,
  type ListeningSocket,
  type ProcessInfo,
  type RepoPortContext,
} from "./ports-types";
import {
  isInteractiveOrSystemProcess,
  isNonInteractiveDashCShell,
  isNonInteractiveRepoWrapperShell,
  isZombieProcess,
  matchDirectSignal,
  resolveRepoRoots,
} from "./ports-match";
import {
  execCommandAllowExit,
  inspectRepoListeners,
  listListeningSocketsWithMeta,
} from "./ports-os";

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

function isDisallowedKillSeed(
  pid: number,
  ctx: RepoPortContext,
  isRepoScopedPid: (pid: number) => boolean,
  escalateWrapperShells: boolean,
): boolean {
  if (pid <= 1 || ctx.protectedPids.has(pid)) return true;
  const proc = ctx.processes.get(pid);
  if (!proc) return false;
  if (!isInteractiveOrSystemProcess(proc, ctx.repoRoots)) return false;
  if (
    escalateWrapperShells &&
    isNonInteractiveRepoWrapperShell(proc, ctx.repoRoots, isRepoScopedPid(pid))
  ) {
    return false;
  }
  return true;
}

/**
 * Plan the complete set of PIDs and safe PGIDs to terminate for a repo port:
 * - seed listening PIDs (refusing any interactive/agent/IDE/browser/GUI/system
 *   process as defense-in-depth, unless explicitly an escalated non-interactive
 *   repo wrapper shell)
 * - repo-scoped supervisor/reloader ancestors (looking past transient `-c` shells
 *   to reach repo reloaders like `nodemon`/`npm`, while NEVER touching interactive
 *   shells, login shells, `bb-project-actions`, terminals, coding agents, or editors)
 * - all recursive descendants of every target PID
 * - safe process groups (`pgid === targetPid` with no protected PIDs or interactive shells)
 *
 * Returns `targetPids` ordered top-down (supervisors before children) to prevent
 * respawn races when signaling.
 */
export function planKillTargets(
  params: RepoPortContext & {
    seedPids: number[];
    isRepoScopedPid: (pid: number) => boolean;
    escalateWrapperShells?: boolean;
  },
): KillTargetPlan {
  const {
    seedPids,
    processes,
    protectedPids,
    repoRoots,
    isRepoScopedPid,
    escalateWrapperShells = false,
  } = params;
  const ctx: RepoPortContext = { processes, protectedPids, repoRoots };

  const targets = new Set<number>();
  for (const pid of seedPids) {
    if (!isDisallowedKillSeed(pid, ctx, isRepoScopedPid, escalateWrapperShells)) {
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
// Live kill helpers & relentless force-kill engine
// ---------------------------------------------------------------------------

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
  ctx: RepoPortContext,
  isRepoScopedPid: (pid: number) => boolean,
): number[] {
  const { processes, protectedPids, repoRoots } = ctx;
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

function buildStoppedResult(port: number, killedPids: Set<number>): KillPortResult {
  return {
    port,
    stopped: true,
    killedPids: Array.from(killedPids)
      .sort((a, b) => a - b)
      .slice(0, MAX_KILLED_PIDS),
    remainingPids: [],
    error: null,
  };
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
    return buildStoppedResult(port, new Set());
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

  // Strict ownership guardrail: ONLY repo-attributed non-internal live listeners may be targeted.
  if (initial.attributed.length === 0) {
    const internalSnap = await inspectRepoListeners(repoRoots, port, {
      includeInternal: true,
    });
    const isProtectedInternal = internalSnap.attributed.some((a) => a.internal);
    return {
      port,
      stopped: false,
      killedPids: [],
      remainingPids: livePidsInitial.slice(0, MAX_REPORTED_PIDS),
      error: isProtectedInternal
        ? "Protected internal process (view-only) — cannot be stopped"
        : "Port is not owned by a process in this repository",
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
  // Strict: ONLY attributed non-interactive live listeners.
  const initialSeeds = Array.from(new Set(initial.attributed.map((a) => a.pid))).filter(
    (pid) => !isDisallowedKillSeed(pid, initial, initialIsRepoScoped, false),
  );

  // Note non-interactive wrapper shells only to tune stability-check duration;
  // NEVER block Pass 1/2 completion on them or kill them unless a repo listener
  // actually respawns on `port`.
  const observedWrapperShells = new Set<number>(
    findNonInteractiveWrapperAncestors(initialSeeds, initial, initialIsRepoScoped),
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

  if (pass1Plan.targetPids.length === 0) {
    return {
      port,
      stopped: false,
      killedPids: [],
      remainingPids: livePidsInitial.slice(0, MAX_REPORTED_PIDS),
      error: "Refused to stop protected or system process",
    };
  }

  await signalPlan(pass1Plan, "SIGTERM", false);
  const pass1Tracked = new Set(pass1Plan.targetPids);
  const pass1Check = await pollTargetsAndPortClear(port, pass1Tracked, 250, 50);

  if (!pass1Check.anyTrackedAlive) {
    const confirmWait = observedWrapperShells.size > 0 ? 250 : 60;
    const confirm = await confirmNoRepoRespawn(port, repoRoots, confirmWait);
    if (confirm.clear) {
      return buildStoppedResult(port, allKilledPids);
    }
    if (confirm.respawned) respawnDetected = true;
  }

  // ---------------- Pass 2: Immediate SIGKILL ----------------
  {
    const snap = await inspectRepoListeners(repoRoots, port);
    const snapIsRepoScoped = isRepoScopedFactory(snap.processes, snap.signals);
    // Strict: ONLY repo-attributed non-interactive live listeners!
    const liveSeeds = snap.attributed
      .map((a) => a.pid)
      .filter((pid) => !isDisallowedKillSeed(pid, snap, snapIsRepoScoped, false));
    for (const w of findNonInteractiveWrapperAncestors(
      liveSeeds,
      snap,
      snapIsRepoScoped,
    )) {
      observedWrapperShells.add(w);
    }
    const survivingTargets = Array.from(allKilledPids).filter(
      (pid) =>
        !isDisallowedKillSeed(pid, snap, snapIsRepoScoped, false) &&
        isPidAlive(pid, snap.processes),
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
          return buildStoppedResult(port, allKilledPids);
        }
        if (confirm.respawned) respawnDetected = true;
      }
    } else if (!snap.hasUnresolvedListener) {
      return buildStoppedResult(port, allKilledPids);
    }
  }

  // ---------------- Pass 3: Respawn-buster (up to 3 rounds) ----------------
  for (let round = 0; round < 3; round++) {
    const snap = await inspectRepoListeners(repoRoots, port);
    const snapIsRepoScoped = isRepoScopedFactory(snap.processes, snap.signals);
    // Strict: ONLY repo-attributed non-interactive live listeners!
    const liveSeeds = snap.attributed
      .map((a) => a.pid)
      .filter((pid) => !isDisallowedKillSeed(pid, snap, snapIsRepoScoped, false));
    if (liveSeeds.length > 0) respawnDetected = true;

    for (const w of findNonInteractiveWrapperAncestors(
      liveSeeds,
      snap,
      snapIsRepoScoped,
    )) {
      observedWrapperShells.add(w);
    }

    const survivingTargets = Array.from(allKilledPids).filter(
      (pid) =>
        !isDisallowedKillSeed(pid, snap, snapIsRepoScoped, respawnDetected) &&
        isPidAlive(pid, snap.processes),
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
