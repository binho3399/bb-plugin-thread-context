# Thread Context

A BB plugin that adds live machine metrics and repository listening port
controls to the thread context card (requires the `threadContextCard`
experiment):

- a donut chart of per-core CPU load, with the overall average in the center;
- progress bars for RAM, swap, and the disk holding the thread's checkout;
- active and open thread counts for the host machine;
- workspace-scoped listening TCP ports (`Workspace ports`) with `orphan`
  detection, per-port force-`Stop`, `Stop all`, expandable overflow
  (`See more`), and an optional view-only `Show internal` toggle for protected
  agent/IDE/app ports.

## How it works

```
app.tsx  --rpc metrics({environmentId})-->  server.ts
server.ts: environments.get -> hostId + path
server.ts  --host call sample({diskPath, repoPath})-->  host.ts on that machine's daemon
app.tsx  --rpc killPort({environmentId, port})-->  server.ts -> host.ts
```

The host entry samples `os.cpus()` deltas (per-core CPU), `/proc/meminfo`
(Linux) or `vm_stat` + `sysctl vm.swapusage` (macOS) for RAM/swap, `fs.statfs`
for disk, and `lsof`/`ss`/`/proc` for all listening TCP ports attributed to the
thread's active workspace. The card polls every 2 s in the foreground, keeps
polling every 5 s in the background, and refreshes immediately on window focus.

## Development

```sh
npm install --include=dev
npm run typecheck && npm test
bb plugin build
bb plugin install .            # from a checkout on the bb server machine
```

Install from git on any host:

```sh
bb plugin install git:https://github.com/binho3399/bb-plugin-thread-context.git@^0.2.0
```
