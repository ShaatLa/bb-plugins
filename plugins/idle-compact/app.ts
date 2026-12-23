// The Compact button in the open thread's header compacts that thread through the server, which logs it as "manual".
// The settings section holds the limit before a thread's next message, common and per project.
import { useState } from "react";
import { definePluginApp, experimental_THREAD_ACTION_GROUPS as GROUPS, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { ActiveThreads } from "./settings";

type State = "busy" | "failed";

export default definePluginApp(app => {
  app.slots.settingsSection({ id: "projects", title: "Active threads", description: "Compacted before the next message once the context is over the limit. With a limit in tokens, 85% of the window also compacts it. Idle threads also compact at 85%. Off: nothing compacts before a message.", component: ActiveThreads });
  app.slots.experimental_threadAction({
    id: "compact",
    title: "Compact",
    icon: "Minimize2",
    group: GROUPS.state,
    placement: "header",
    useData() {
      const rpc = useRpc<typeof rpcContract>();
      const [states, setStates] = useState<Record<string, State>>({});
      return { rpc, states, setStates };
    },
    item({ thread, data }) {
      if (thread.archivedAt) return null;
      const state = data.states[thread.id];
      const set = (value?: State) => data.setStates(({ [thread.id]: _, ...rest }) => value ? { ...rest, [thread.id]: value } : rest);
      return {
        label: state === "busy" ? "Compacting…" : state === "failed" ? "Compact failed" : "Compact",
        icon: "Minimize2",
        // bb compacts only a thread that is idle or errored.
        disabled: state === "busy" || (thread.status !== "idle" && thread.status !== "error"),
        async run() {
          set("busy");
          try { await data.rpc.call("compact", { threadId: thread.id }); set(); } catch (error) { set("failed"); throw error; }
        },
      };
    },
  });
});
