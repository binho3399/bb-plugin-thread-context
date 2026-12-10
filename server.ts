// Machine Resources backend: resolves the thread environment's machine and
// samples it through the plugin's host entry running on that machine.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { hostContract, rpcContract } from "./lib/contract";

export default function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });

  bb.rpc.register(rpcContract, {
    metrics: async ({ environmentId }) => {
      const environment = await bb.sdk.environments.get({ environmentId });
      const envPath = environment.path ?? null;
      const [metrics, threads] = await Promise.all([
        host.call(
          "sample",
          { diskPath: envPath, repoPath: envPath },
          { hostId: environment.hostId },
        ),
        bb.sdk.threads.list({ hostId: environment.hostId, limit: 100 }),
      ]);
      const running = threads
        .filter(
          (thread) =>
            thread.status === "active" ||
            thread.status === "starting" ||
            thread.status === "stopping",
        )
        .map((thread) => thread.title ?? thread.titleFallback ?? thread.id);
      return { ...metrics, threads: { running, open: threads.length } };
    },
    killPort: async ({ environmentId, port, hintPids }) => {
      const environment = await bb.sdk.environments.get({ environmentId });
      return host.call(
        "killPort",
        { port, repoPath: environment.path ?? null, hintPids },
        { hostId: environment.hostId },
      );
    },
  });
}
