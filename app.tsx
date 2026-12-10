// Machine Resources frontend: a thread context card section with a per-core
// CPU donut, RAM / swap / disk bars, and repo listening ports for the machine
// the thread runs on.
import { useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_InfoSection as InfoSection,
  experimental_ThreadContextCardRow as Row,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  type ExperimentalThreadContextCardProps,
} from "@get-bb/plugin-sdk/app";
import { rpcContract, type RepoPort } from "./lib/contract";
import {
  PORT_PREVIEW_LIMIT,
  formatKillButtonTitle,
  formatKillException,
  formatKillResultError,
  formatPortTooltip,
  formatStopAllButtonTitle,
  getVisiblePorts,
  hasPendingPortKills,
  isPortKilling,
  partitionPorts,
  summarizeKillFailures,
  type PortKillErrorBanner,
  type PortKillFailure,
} from "./lib/ports-ui";

/** Sorts above bb's own card sections; below the thread status card. */
const GROUP = "0_machineResources";
const POLL_MS = 2000;
const BACKGROUND_POLL_MS = 5000;
const FOCUS_REFRESH_DEBOUNCE_MS = 250;

/** Green at idle, red at full load. */
const loadColor = (percent: number) =>
  `hsl(${Math.round(120 - 1.2 * Math.min(100, Math.max(0, percent)))} 70% 45%)`;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const exp = Math.min(units.length - 1, Math.floor(Math.log2(bytes) / 10));
  const value = bytes / 2 ** (10 * exp);
  return `${value >= 10 || exp === 0 ? Math.round(value) : value.toFixed(1)} ${units[exp]}`;
}

/** One ring split into an arc per core; each arc fills with that core's load. */
function CpuDonut({ cores }: { cores: number[] }) {
  const size = 84;
  const stroke = 9;
  const radius = (size - stroke) / 2;
  const overall = cores.length
    ? cores.reduce((sum, pct) => sum + pct, 0) / cores.length
    : 0;
  const segment = cores.length ? 100 / cores.length : 100;
  const span = segment * 0.82;
  const half = size / 2;
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      className="h-[84px] w-[84px] shrink-0"
      role="img"
      aria-label={`CPU ${Math.round(overall)}% across ${cores.length} cores`}
    >
      <g transform={`rotate(-90 ${half} ${half})`}>
        {cores.map((pct, index) => {
          const offset = -index * segment;
          const fill = (span * Math.min(100, Math.max(0, pct))) / 100;
          return (
            <g key={index}>
              <circle
                cx={half}
                cy={half}
                r={radius}
                fill="none"
                strokeWidth={stroke}
                className="stroke-muted"
                pathLength={100}
                strokeDasharray={`${span} ${100 - span}`}
                strokeDashoffset={offset}
              />
              <circle
                cx={half}
                cy={half}
                r={radius}
                fill="none"
                strokeWidth={stroke}
                stroke={loadColor(pct)}
                pathLength={100}
                strokeDasharray={`${fill} ${100 - fill}`}
                strokeDashoffset={offset}
              >
                <title>{`core ${index}: ${pct.toFixed(0)}%`}</title>
              </circle>
            </g>
          );
        })}
      </g>
      <text
        x={half}
        y={half}
        textAnchor="middle"
        dominantBaseline="central"
        className="fill-foreground text-[15px] font-semibold"
      >
        {Math.round(overall)}%
      </text>
      <text
        x={half}
        y={half + 13}
        textAnchor="middle"
        dominantBaseline="central"
        className="fill-muted-foreground text-[8px]"
      >
        {cores.length} cores
      </text>
    </svg>
  );
}

function Bar({ label, used, total }: { label: string; used: number; total: number }) {
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
  return (
    <div className="grid grid-cols-[2.6rem_1fr_auto] items-center gap-2 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <div
        className="h-2 overflow-hidden rounded-full bg-muted"
        role="meter"
        aria-label={label}
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className="h-full rounded-full transition-[width] duration-500"
          style={{ width: `${pct}%`, backgroundColor: loadColor(pct) }}
        />
      </div>
      <span className="tabular-nums text-muted-foreground">
        {formatBytes(used)} / {total > 0 ? formatBytes(total) : "—"}
      </span>
    </div>
  );
}

/** Names of the threads currently running a turn on this machine. */
function ThreadsLine({ threads }: { threads: { running: string[]; open: number } }) {
  const shown = threads.running.slice(0, 3);
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5 text-xs"
      title={threads.running.join("\n")}
    >
      <span className="text-muted-foreground">
        {threads.running.length} running / {threads.open} open
      </span>
      {shown.map((title) => (
        <span key={title} className="truncate pl-2 text-muted-foreground">
          • {title}
        </span>
      ))}
      {threads.running.length > shown.length && (
        <span className="pl-2 text-muted-foreground">
          +{threads.running.length - shown.length} more
        </span>
      )}
    </div>
  );
}

function useMachineMetrics(environmentId: string | null) {
  const query = experimental_useRpcQuery({
    contract: rpcContract,
    method: "metrics",
    input: { environmentId: environmentId ?? "" },
    enabled: environmentId !== null,
  });
  // Keep polling continuously (2s foreground, 5s background) so ports stay live
  // even when BB runs in the background, and refetch immediately on focus/return.
  const refetch = useRef(query.refetch);
  refetch.current = query.refetch;
  const lastImmediateRefreshAtRef = useRef(0);
  useEffect(() => {
    if (!environmentId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    lastImmediateRefreshAtRef.current = 0;

    const scheduleNext = () => {
      if (cancelled) return;
      if (timer) clearTimeout(timer);
      const delay = document.hidden ? BACKGROUND_POLL_MS : POLL_MS;
      timer = setTimeout(() => {
        if (cancelled) return;
        void Promise.resolve(refetch.current())
          .catch(() => {})
          .finally(scheduleNext);
      }, delay);
    };

    const triggerImmediate = () => {
      if (cancelled || document.hidden) return;
      const now = Date.now();
      if (now - lastImmediateRefreshAtRef.current < FOCUS_REFRESH_DEBOUNCE_MS) {
        return;
      }
      lastImmediateRefreshAtRef.current = now;
      if (timer) clearTimeout(timer);
      void Promise.resolve(refetch.current())
        .catch(() => {})
        .finally(scheduleNext);
    };

    scheduleNext();
    document.addEventListener("visibilitychange", triggerImmediate);
    window.addEventListener("focus", triggerImmediate);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", triggerImmediate);
      window.removeEventListener("focus", triggerImmediate);
    };
  }, [environmentId]);
  return query;
}

const KILL_ALL_CONCURRENCY = 4;

function StopActionButton({
  label,
  busyLabel = "Stopping...",
  busy,
  disabled,
  ariaLabel,
  title,
  onClick,
}: {
  label: string;
  busyLabel?: string;
  busy: boolean;
  disabled: boolean;
  ariaLabel: string;
  title: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-busy={busy}
      aria-label={ariaLabel}
      title={title}
      onClick={onClick}
      className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none ${
        busy
          ? "animate-pulse bg-destructive/10 text-destructive opacity-80"
          : "text-muted-foreground hover:bg-destructive/15 hover:text-destructive disabled:opacity-50"
      }`}
    >
      {!busy && (
        <svg
          viewBox="0 0 10 10"
          className="h-2.5 w-2.5 shrink-0 fill-current"
          aria-hidden="true"
        >
          <rect x="1.5" y="1.5" width="7" height="7" rx="1" />
        </svg>
      )}
      <span>{busy ? busyLabel : label}</span>
    </button>
  );
}

function PortsSection({
  environmentId,
  ports,
  onPortKilled,
}: {
  environmentId: string;
  ports: RepoPort[];
  onPortKilled: () => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showInternal, setShowInternal] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);
  const [killError, setKillError] = useState<PortKillErrorBanner | null>(null);
  const [refreshingPorts, setRefreshingPorts] = useState<Set<number>>(
    () => new Set(),
  );
  const envIdRef = useRef(environmentId);
  envIdRef.current = environmentId;

  const { workspace: workspacePorts, internal: internalPorts } =
    partitionPorts(ports);

  const killMutation = experimental_useRpcMutation({
    contract: rpcContract,
    method: "killPort",
  });

  useEffect(() => {
    setExpanded(false);
    setShowInternal(false);
    setStoppingAll(false);
    setKillError(null);
    setRefreshingPorts(new Set());
  }, [environmentId]);

  useEffect(() => {
    if (workspacePorts.length <= PORT_PREVIEW_LIMIT && expanded) {
      setExpanded(false);
    }
  }, [workspacePorts.length, expanded]);

  useEffect(() => {
    if (internalPorts.length === 0 && showInternal) {
      setShowInternal(false);
    }
  }, [internalPorts.length, showInternal]);

  useEffect(() => {
    if (
      killError &&
      !killError.ports.some((failedPort) =>
        workspacePorts.some((p) => p.port === failedPort),
      )
    ) {
      setKillError(null);
    }
  }, [workspacePorts, killError]);

  const { visible, hiddenCount, hasToggle } = getVisiblePorts(
    workspacePorts,
    expanded,
  );
  const hasPendingSingleKill = hasPendingPortKills(
    killMutation.pendingInputs,
    environmentId,
  );

  const refreshAfterStop = async (
    requestEnvId: string,
    stoppedPorts: number[],
  ) => {
    if (stoppedPorts.length === 0) return;
    setRefreshingPorts((prev) => {
      const next = new Set(prev);
      for (const p of stoppedPorts) next.add(p);
      return next;
    });
    try {
      await onPortKilled();
    } catch {
      // Port(s) already stopped; let the 2s polling loop reconcile UI state.
    } finally {
      if (envIdRef.current === requestEnvId) {
        setRefreshingPorts((prev) => {
          let changed = false;
          for (const p of stoppedPorts) {
            if (prev.has(p)) {
              changed = true;
              break;
            }
          }
          if (!changed) return prev;
          const next = new Set(prev);
          for (const p of stoppedPorts) next.delete(p);
          return next;
        });
      }
    }
  };

  const handleKill = async (port: RepoPort) => {
    if (stoppingAll || port.internal) return;
    const requestEnvId = environmentId;
    setKillError((prev) =>
      prev && prev.ports.includes(port.port) ? null : prev,
    );
    try {
      const result = await killMutation.mutate({
        environmentId: requestEnvId,
        port: port.port,
      });
      if (envIdRef.current !== requestEnvId) return;
      if (result.stopped) {
        setKillError((prev) =>
          prev && prev.ports.includes(port.port) ? null : prev,
        );
        await refreshAfterStop(requestEnvId, [port.port]);
      } else {
        setKillError({
          ports: [port.port],
          message: formatKillResultError(result),
        });
        if (result.killedPids.length > 0) {
          await refreshAfterStop(requestEnvId, [port.port]);
        }
      }
    } catch (err) {
      if (envIdRef.current !== requestEnvId) return;
      setKillError({
        ports: [port.port],
        message: formatKillException(err),
      });
    }
  };

  const handleKillAll = async () => {
    if (stoppingAll || hasPendingSingleKill || workspacePorts.length === 0) return;
    const requestEnvId = environmentId;
    const targets = [...workspacePorts];
    setStoppingAll(true);
    setKillError(null);

    const portsToRefresh: number[] = [];
    const failures: PortKillFailure[] = [];

    try {
      for (let i = 0; i < targets.length; i += KILL_ALL_CONCURRENCY) {
        if (envIdRef.current !== requestEnvId) return;
        const batch = targets.slice(i, i + KILL_ALL_CONCURRENCY);
        const settled = await Promise.allSettled(
          batch.map((target) =>
            killMutation.mutate({
              environmentId: requestEnvId,
              port: target.port,
            }),
          ),
        );
        if (envIdRef.current !== requestEnvId) return;

        settled.forEach((outcome, index) => {
          const target = batch[index];
          if (outcome.status === "fulfilled") {
            const result = outcome.value;
            if (result.stopped) {
              portsToRefresh.push(target.port);
            } else {
              if (result.killedPids.length > 0) {
                portsToRefresh.push(target.port);
              }
              failures.push({
                port: target.port,
                message: formatKillResultError(result),
              });
            }
          } else {
            failures.push({
              port: target.port,
              message: formatKillException(outcome.reason),
            });
          }
        });
      }

      if (envIdRef.current !== requestEnvId) return;
      if (portsToRefresh.length > 0) {
        await refreshAfterStop(requestEnvId, portsToRefresh);
      }
      if (envIdRef.current !== requestEnvId) return;
      setKillError(summarizeKillFailures(failures));
    } finally {
      if (envIdRef.current === requestEnvId) {
        setStoppingAll(false);
      }
    }
  };

  const showInternalToggleInFooter = internalPorts.length > 0 && !showInternal;

  return (
    <div className="flex flex-col gap-1.5 border-t border-border/50 pt-2 pb-1">
      {workspacePorts.length === 0 ? (
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="font-medium text-muted-foreground">Workspace ports</span>
          <span className="text-muted-foreground/70">0 listening</span>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="font-medium text-muted-foreground">Workspace ports</span>
              <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1.5 text-[10px] font-medium tabular-nums text-muted-foreground">
                {workspacePorts.length}
              </span>
            </div>
            {(workspacePorts.length >= 2 || stoppingAll) && (
              <StopActionButton
                label="Stop all"
                busy={stoppingAll}
                disabled={stoppingAll || hasPendingSingleKill}
                ariaLabel={
                  stoppingAll
                    ? "Stopping all listening ports"
                    : `Stop all ${workspacePorts.length} listening ports`
                }
                title={formatStopAllButtonTitle(workspacePorts)}
                onClick={() => void handleKillAll()}
              />
            )}
          </div>

          <ul
            className="flex flex-col gap-1"
            aria-label="Listening workspace ports"
          >
            {visible.map((port) => {
              const killing =
                isPortKilling(
                  killMutation.pendingInputs,
                  port.port,
                  environmentId,
                ) || refreshingPorts.has(port.port);
              return (
                <li
                  key={port.port}
                  className="flex min-w-0 items-center justify-between gap-2 rounded px-1 py-0.5 text-xs hover:bg-muted/50"
                >
                  <div
                    className="flex min-w-0 flex-1 items-center gap-1.5"
                    title={formatPortTooltip(port)}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        port.orphaned ? "bg-amber-500" : "bg-emerald-500"
                      }`}
                    />
                    <span className="shrink-0 font-mono font-medium tabular-nums text-foreground">
                      :{port.port}
                    </span>
                    <span className="min-w-0 truncate text-muted-foreground">
                      {port.processName || "unknown"}
                    </span>
                    {port.orphaned && (
                      <span
                        className="shrink-0 rounded bg-amber-500/15 px-1 py-0.5 text-[10px] font-medium leading-none text-amber-600 dark:text-amber-400"
                        title="Parent process exited — running detached"
                      >
                        orphan
                      </span>
                    )}
                  </div>
                  <StopActionButton
                    label="Stop"
                    busy={killing}
                    disabled={killing || stoppingAll}
                    ariaLabel={
                      killing
                        ? `Stopping port :${port.port}`
                        : `Stop port :${port.port}`
                    }
                    title={formatKillButtonTitle(port)}
                    onClick={() => void handleKill(port)}
                  />
                </li>
              );
            })}
          </ul>
        </>
      )}

      {(hasToggle || showInternalToggleInFooter) && (
        <div className="flex items-center justify-between gap-2">
          {hasToggle ? (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
              className="rounded px-1 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {expanded ? "Show less" : `See more (+${hiddenCount})`}
            </button>
          ) : (
            <span />
          )}
          {showInternalToggleInFooter && (
            <button
              type="button"
              onClick={() => setShowInternal(true)}
              aria-expanded={false}
              title="Show protected agent, IDE, and desktop app ports (view-only)"
              className="rounded px-1 py-0.5 text-[11px] font-medium text-muted-foreground/80 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {`Show internal (${internalPorts.length})`}
            </button>
          )}
        </div>
      )}

      {showInternal && internalPorts.length > 0 && (
        <div className="flex flex-col gap-1 border-t border-border/40 pt-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-muted-foreground">
              Internal ({internalPorts.length}) · view-only
            </span>
            <button
              type="button"
              onClick={() => setShowInternal(false)}
              aria-expanded={true}
              className="rounded px-1 py-0.5 font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              Hide
            </button>
          </div>
          <ul
            className="flex max-h-44 flex-col gap-0.5 overflow-y-auto"
            aria-label="Internal view-only ports"
          >
            {internalPorts.map((port) => (
              <li
                key={port.port}
                className="flex min-w-0 items-center justify-between gap-2 rounded px-1 py-0.5 text-xs hover:bg-muted/40"
              >
                <div
                  className="flex min-w-0 flex-1 items-center gap-1.5"
                  title={formatPortTooltip(port)}
                >
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/45"
                  />
                  <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                    :{port.port}
                  </span>
                  <span className="min-w-0 truncate text-muted-foreground/80">
                    {port.processName || "unknown"}
                  </span>
                </div>
                <span
                  className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
                  title="Protected internal process (agent/IDE/app) — view-only"
                >
                  internal
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {killError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive"
        >
          <span className="min-w-0 break-words">
            <span className="font-mono font-medium">
              {killError.ports.map((p) => `:${p}`).join(", ")}
            </span>{" "}
            {killError.message}
          </span>
          <button
            type="button"
            onClick={() => setKillError(null)}
            className="shrink-0 rounded px-1 leading-none text-destructive/80 hover:bg-destructive/15 hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            aria-label="Dismiss error"
            title="Dismiss"
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
}

function MachineSection({ environment }: ExperimentalThreadContextCardProps) {
  const { data, error, refetch } = useMachineMetrics(environment?.id ?? null);
  if (!environment) return null;
  if (!data) {
    return (
      <InfoSection label="Machine">
        {error ? (
          <Row icon="AlertTriangle" label="Couldn't load" title={error.message} />
        ) : (
          <div className="flex flex-col gap-1.5 py-2 text-xs text-muted-foreground">
            <span>Loading machine metrics…</span>
            <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2">
              <span className="font-medium text-muted-foreground">Workspace ports</span>
              <span className="text-muted-foreground/70">Scanning…</span>
            </div>
          </div>
        )}
      </InfoSection>
    );
  }
  return (
    <InfoSection
      label="Machine"
      accessory={
        <div className="ml-2 flex min-w-0 items-center gap-1.5 text-xs font-normal">
          {error && (
            <span
              role="status"
              title={
                error.message
                  ? `Refresh failed: ${error.message}`
                  : "Refresh failed"
              }
              aria-label={
                error.message
                  ? `Refresh failed: ${error.message}`
                  : "Refresh failed"
              }
              className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-600 dark:text-amber-400"
            >
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 rounded-full bg-amber-500"
              />
              Stale
            </span>
          )}
          <span className="truncate text-muted-foreground">
            {data.hostname}
          </span>
        </div>
      }
    >
      <div className="flex items-center gap-3 py-2">
        <CpuDonut cores={data.cores} />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Bar label="RAM" used={data.ram.used} total={data.ram.total} />
          <Bar label="Swap" used={data.swap.used} total={data.swap.total} />
          <Bar label="Disk" used={data.disk.used} total={data.disk.total} />
          <ThreadsLine threads={data.threads} />
        </div>
      </div>
      <PortsSection
        environmentId={environment.id}
        ports={data.ports}
        onPortKilled={refetch}
      />
    </InfoSection>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadContextCardSection({
    id: "machine",
    group: GROUP,
    order: 0,
    component: MachineSection,
  });
});
