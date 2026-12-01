// Machine Resources backend: resolves the thread environment's machine and
// samples it through the plugin's host entry running on that machine.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { hostContract, rpcContract } from "./lib/contract";

export default function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });

  bb.rpc.register(rpcContract, {
    metrics: async ({ environmentId }) => {
      const environment = await bb.sdk.environments.get({ environmentId });
      return host.call(
        "sample",
        { diskPath: environment.path ?? null },
        { hostId: environment.hostId },
      );
    },
  });
}
