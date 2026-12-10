import type { RepoPort } from "./contract";

export const PORT_PREVIEW_LIMIT = 3;

export interface VisiblePortsResult<T> {
  visible: T[];
  hiddenCount: number;
  hasToggle: boolean;
}

/**
 * Slices listening ports to `PORT_PREVIEW_LIMIT` when collapsed and reports
 * whether the See more / Show less toggle should be rendered.
 */
export function getVisiblePorts<T>(
  ports: readonly T[],
  expanded: boolean,
): VisiblePortsResult<T> {
  const hasToggle = ports.length > PORT_PREVIEW_LIMIT;
  if (!hasToggle || expanded) {
    return {
      visible: [...ports],
      hiddenCount: 0,
      hasToggle,
    };
  }
  return {
    visible: ports.slice(0, PORT_PREVIEW_LIMIT),
    hiddenCount: ports.length - PORT_PREVIEW_LIMIT,
    hasToggle: true,
  };
}

/**
 * Formats a multi-line hover tooltip with full process and attribution details.
 */
export function formatPortTooltip(port: RepoPort): string {
  const pids = port.pids.length > 0 ? port.pids : [port.pid];
  const processLabel = port.processName.trim();
  const lines: string[] = [
    processLabel ? `:${port.port} · ${processLabel}` : `:${port.port}`,
    pids.length > 1 ? `PIDs: ${pids.join(", ")}` : `PID: ${pids[0]}`,
  ];

  if (port.addresses.length > 0) {
    lines.push(`Addresses: ${port.addresses.join(", ")}`);
  }

  lines.push(`Matched by: ${port.matchedBy}`);

  if (port.orphaned) {
    lines.push("Status: orphaned (parent process exited — running detached)");
  }

  const command = port.command.trim();
  if (command) {
    lines.push(`Command: ${command}`);
  }

  return lines.join("\n");
}

/**
 * Formats the accessible tooltip for a port's Force-kill / Stop button.
 */
export function formatKillButtonTitle(port: RepoPort): string {
  const pids = port.pids.length > 0 ? port.pids : [port.pid];
  const pidPart =
    pids.length > 1 ? `PIDs ${pids.join(", ")}` : `PID ${pids[0]}`;
  return `Force kill port :${port.port} (${pidPart})`;
}

/**
 * Formats the accessible tooltip for the header "Stop all" button.
 */
export function formatStopAllButtonTitle(ports: readonly RepoPort[]): string {
  if (ports.length === 0) return "No listening ports to stop";
  const preview = ports.slice(0, 6).map((p) => `:${p.port}`);
  const suffix =
    ports.length > preview.length ? `, +${ports.length - preview.length} more` : "";
  return `Force kill all ${ports.length} listening ports (${preview.join(", ")}${suffix})`;
}

export interface PortKillFailure {
  port: number;
  message: string;
}

export interface PortKillErrorBanner {
  ports: number[];
  message: string;
}

/**
 * Summarizes one or more failed port kill attempts into a compact banner model.
 */
export function summarizeKillFailures(
  failures: readonly PortKillFailure[],
): PortKillErrorBanner | null {
  if (failures.length === 0) return null;
  if (failures.length === 1) {
    return {
      ports: [failures[0].port],
      message: failures[0].message,
    };
  }
  const uniqueMessages = Array.from(
    new Set(failures.map((f) => f.message.trim()).filter(Boolean)),
  );
  return {
    ports: failures.map((f) => f.port),
    message:
      uniqueMessages.length === 1
        ? uniqueMessages[0]
        : `${failures.length} ports could not be stopped (${uniqueMessages[0] ?? "kill failed"})`,
  };
}

/**
 * Returns true if `port` currently has an in-flight killPort mutation input.
 * When `environmentId` is provided, only matches pending inputs for that environment.
 */
export function isPortKilling(
  pendingInputs: readonly { port: number; environmentId?: string }[],
  port: number,
  environmentId?: string,
): boolean {
  return pendingInputs.some(
    (input) =>
      input.port === port &&
      (environmentId === undefined ||
        input.environmentId === undefined ||
        input.environmentId === environmentId),
  );
}
