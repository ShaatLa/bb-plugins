import { cliCommand, type BbPluginApi, type PluginCliResult } from "@get-bb/plugin-sdk";
import { describeGrant, grantView } from "./install";

/** Helpers owned by cli/index.ts, injected so this module never imports the big CLI file. */
export interface OperatorCloseCliHost {
  bb: BbPluginApi;
  group(name: string, summary: string, subcommands: readonly (readonly [string, string])[]): ReturnType<typeof cliCommand>;
  guard(action: () => Promise<string | PluginCliResult>): Promise<PluginCliResult>;
}

/**
 * `bb work-board operator-close show KEY [--json]` reads back the installed owner-approved grant. It never writes one: a CLI's thread id is supplied by the caller, so the grant is
 * installed only by the agent tool `work_board_register_close_grant`, whose caller the host attests.
 */
export function operatorCloseCliCommands(host: OperatorCloseCliHost) {
  return {
    "operator-close": host.group("operator-close", "Read back the owner-approved one-time close of exact Spawn Gate attempts (installed by the manager's work_board_register_close_grant tool, closed by work_board_close_approved_attempt)", [
      ["show", "Read back the installed grant: decision, the three pairs with their children, the hash and each row's state"],
    ]),
    "operator-close show": cliCommand({
      summary: "Read back the installed owner-approved grant, its verified hash and each row's state (unspent, claimed, spent)",
      positionals: [{ name: "key", description: "The card that carries the owner's decision question, e.g. EXA-12", required: true }],
      options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
      run: (input) => host.guard(async () => input.options.json ? JSON.stringify(grantView(host.bb)) : describeGrant(host.bb)),
    }),
  };
}
