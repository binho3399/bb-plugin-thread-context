## What you get

A Machine section in every thread's context card with live host load and the
listening TCP ports belonging to that thread's repository:

- A donut chart with one arc per CPU core; each arc fills with that core's
  busy percent, and the center shows the average across all cores.
- Progress bars for RAM, swap, and the disk holding the thread's checkout,
  each labeled with used and total bytes.
- A summary line showing how many threads are actively running a turn on that
  machine alongside the total open thread count.
- A Workspace ports list scoped to the thread's active workspace, showing up to
  three listening ports with a `See more` toggle to reveal the rest, an `orphan`
  badge when a server's parent process has exited, a `Stop` action per port, a
  `Stop all` action when multiple ports are listening, and an optional
  view-only `Show internal` toggle to inspect protected agent, IDE, or desktop
  app ports without exposing stop controls.

Metrics and listening ports refresh every two seconds while visible (and keep
polling at a slower cadence in the background, refreshing immediately on focus).
Arcs and bars shift from green to red as load grows.

## How it works

The card queries the BB server for the thread's environment, resolves its host
and checkout path, and invokes the plugin's host entry inside that machine's BB
daemon worker. The host entry diffs CPU time snapshots for per-core load, reads
`/proc/meminfo` on Linux or `vm_stat` and `sysctl vm.swapusage` on macOS for
RAM and swap, stats the checkout filesystem for disk usage, and scans all
listening TCP sockets attributed to the active workspace. Stopping a port
escalates from `SIGTERM` to `SIGKILL` across the server's process tree until
the port closes.

## Requirements

- BB 0.50 or newer with the thread context card experiment enabled; narrow
  panes show the banner context row instead of the card.
- A connected BB host daemon on the machine the thread runs on. Sampling and
  port management support Linux and macOS hosts.
