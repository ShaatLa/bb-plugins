import { vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { profiles, registerProfileTest, setupSim } from "./server-sim-support";

vi.mock("./auth", () => ({ resolveGithubToken: vi.fn() }));
vi.mock("node:timers/promises", async () => ({ setTimeout: (await import("./server-sim-timers")).abortableSetTimeout }));

setupSim();
registerProfileTest(profiles[2]!, () => createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false } }));
