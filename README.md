# Machine Resources

A BB plugin that shows live machine resources for the host a thread runs on,
in the thread context card (requires the `threadContextCard` experiment):

- a donut chart of per-core CPU load, with the overall average in the center;
- progress bars for RAM, swap and the disk holding the thread's checkout.

## How it works

```
app.tsx  --rpc metrics({environmentId})-->  server.ts
server.ts: environments.get -> hostId + path
server.ts  --host call sample({diskPath})-->  host.ts on that machine's daemon
```

The host entry samples `os.cpus()` deltas (per-core CPU), `/proc/meminfo`
(Linux) or `vm_stat` + `sysctl vm.swapusage` (macOS) for RAM/swap, and
`fs.statfs` of the environment path for disk. The card polls every 2 s while
its tab is visible.

## Development

```
npm install --include=dev
npm run typecheck && npm test
bb plugin build
bb plugin install .            # from a checkout on the bb server machine
```

Install from git on any host:

```
bb plugin install git:https://github.com/romandots/bb-plugin-machine-resources.git@^0.1.0
```
