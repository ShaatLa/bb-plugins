import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { activeCardGateMethods } from "../shared/active-gate";
import { gateService, requireGateCaller } from "./gate";

/** Registers the three versioned peer methods Spawn Gate calls to reserve and settle active-card slots. Every one refuses a caller that is not the Spawn Gate plugin. */
export function registerActiveCardGate(bb: BbPluginApi, store: TasksApiStore): void {
  const service = gateService(bb, store);
  bb.rpc.register(defineRpcContract(activeCardGateMethods), {
    "activeCards.inspect.v1": (input, context) => { requireGateCaller(context.experimental_caller); return service.inspect(input); },
    "activeCards.reserve.v1": (input, context) => { requireGateCaller(context.experimental_caller); return service.reserve(input); },
    "activeCards.settle.v1": (input, context) => { requireGateCaller(context.experimental_caller); return service.settle(input); },
  });
}
