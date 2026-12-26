import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { head, reviewer, reviewHost } from "./test-host";

/** Prints the review measurement numbers. It also runs on the base commit, where there is no tool and the first call fails. */
it("measures recording your own review with a 2,048-byte body", async () => {
  const f = await reviewHost();
  try {
    await f.attach(reviewer, "review");
    const body = "x".repeat(2048);
    const argv = ["comment", "EXA-1", "--kind", "review", "--head", head, "--verdict", "changes", "--body", body, "--json"];
    const bytes = (text: string) => Buffer.byteLength(text);
    let calls = 1;
    let result = await f.harness.runCli(argv, { threadId: reviewer });
    const numbers: Record<string, unknown> = {};
    if (result.exitCode !== 0) {
      numbers.firstCallError = result.stderr!.trim();
      numbers.firstCallErrorBytes = bytes(result.stderr!);
      calls += 1;
      result = await f.harness.runCli([...argv, "--thread", reviewer], { threadId: reviewer });
    }
    expect(result.exitCode).toBe(0);
    numbers.cliCallsWithoutThread = calls;
    numbers.cliJsonBytes = bytes(result.stdout!);
    const explicit = await f.harness.runCli([...argv, "--thread", reviewer], { threadId: reviewer });
    numbers.cliJsonBytesWithThread = bytes(explicit.stdout!);
    const tool = f.harness.registrations.agentTools.find((entry) => entry.name === "work_board_review");
    if (tool) {
      const answer = await tool.execute({ key: "EXA-1", head, verdict: "changes", body }, { threadId: reviewer, projectId: "proj_example", signal: new AbortController().signal } as never);
      numbers.toolCalls = 1;
      numbers.toolResultBytes = bytes(answer as string);
      const context = makePluginAgentConfigurationContext();
      context.thread.id = reviewer;
      context.project.id = "proj_example";
      const listed = (await f.harness.resolveAgentConfiguration(context)).tools.find((entry) => entry.name === tool.name)!;
      numbers.toolSchemaBytes = bytes(JSON.stringify({ name: listed.name, description: listed.description, inputSchema: listed.inputSchema }));
    }
    expect(f.recorded()).toHaveLength(tool ? 3 : 2);
    console.log("review measurement", JSON.stringify(numbers));
  } finally { await f.harness.dispose(); }
});
