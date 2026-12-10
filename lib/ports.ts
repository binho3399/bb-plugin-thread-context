// Multi-platform repository TCP port discovery and relentless force-kill engine.
// Runs inside the host daemon worker on the sampled machine (macOS / Linux).
import type { RepoPort } from "./contract";
import { groupRepoPorts, resolveRepoRoots } from "./ports-match";
import { inspectRepoListeners } from "./ports-os";

export {
  REPO_ENV_KEYS,
  type AttributedListener,
  type AttributionSignals,
  type KillPortOptions,
  type KillTargetPlan,
  type ListeningScanResult,
  type ListeningSocket,
  type MatchSignal,
  type ProcessInfo,
  type RepoPortContext,
} from "./ports-types";

export {
  argsStartsWithAnyRoot,
  attributeListeners,
  buildProtectedPids,
  cmdlineMatchesAnyRoot,
  extractProcessName,
  groupRepoPorts,
  isExcludedFromOpenFileMatch,
  isInteractiveOrSystemProcess,
  isNeutralCwd,
  isNonInteractiveDashCShell,
  isNonInteractiveRepoWrapperShell,
  isOrphanedProcess,
  isPathInsideAnyRoot,
  isPathInsideRoot,
  isWorkspaceAgentProcess,
  isZombieProcess,
  normalizePath,
  resolveRepoRoots,
  selectPidsForOpenFileScan,
  stripDeletedSuffix,
} from "./ports-match";

export {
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
} from "./ports-os";

export {
  canRunFuserOnPort,
  forceKillRepoPort,
  isPidAlive,
  planKillTargets,
} from "./ports-kill";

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
    const { processes, attributed, scanFailed } = await inspectRepoListeners(
      repoRoots,
      undefined,
      { includeInternal: true },
    );
    return {
      ports: groupRepoPorts(attributed, processes),
      scanFailed,
    };
  } catch {
    return { ports: [], scanFailed: true };
  }
}
