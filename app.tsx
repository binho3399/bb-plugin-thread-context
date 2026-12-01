// Machine Resources frontend: a thread context card section with a per-core
// CPU donut and RAM / swap / disk bars for the machine the thread runs on.
import { useEffect, useRef } from "react";
import {
  definePluginApp,
  experimental_InfoSection as InfoSection,
  experimental_ThreadContextCardRow as Row,
  experimental_useRpcQuery,
  type ExperimentalThreadContextCardProps,
} from "@get-bb/plugin-sdk/app";
import { rpcContract } from "./lib/contract";

/** Sorts above bb's own card sections; below the thread status card. */
const GROUP = "0_machineResources";
const POLL_MS = 2000;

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
  // Keep polling while the section is mounted (it stays mounted when folded),
  // but not in a hidden tab.
  const refetch = useRef(query.refetch);
  refetch.current = query.refetch;
  useEffect(() => {
    if (!environmentId) return;
    const timer = setInterval(() => {
      if (!document.hidden) void refetch.current();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [environmentId]);
  return query;
}

function MachineSection({ environment }: ExperimentalThreadContextCardProps) {
  const { data, error } = useMachineMetrics(environment?.id ?? null);
  if (!environment) return null;
  if (!data) {
    return error ? (
      <InfoSection label="Machine">
        <Row icon="AlertTriangle" label="Couldn't load" title={error.message} />
      </InfoSection>
    ) : null;
  }
  return (
    <InfoSection
      label="Machine"
      accessory={
        <span className="ml-2 truncate text-xs font-normal text-muted-foreground">
          {data.hostname}
        </span>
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
