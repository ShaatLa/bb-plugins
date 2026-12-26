// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScheduleBlock } from "./schedule-block";

const calls: [string, unknown][] = [];
let handlers: Record<string, (input: any) => unknown> = {};
const rpc = { call: async (method: string, input: unknown) => { calls.push([method, input]); const handler = handlers[method]; if (!handler) throw new Error(`no handler ${method}`); return handler(input); } };
const opened: string[] = [];
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@get-bb/plugin-sdk/app")>()),
  experimental_Icon: () => null,
  experimental_useProviders: () => ({ status: "ready", providers: [{ id: "codex", logoUrl: "/logo/codex" }] }),
  experimental_ProviderIcon: ({ provider }: { provider: { id: string; logoUrl?: string } }) => <span data-testid="provider-icon" data-provider={provider.id} data-logo={provider.logoUrl ?? ""} />,
  experimental_ProviderModelPicker: ({ value, onChange, className }: { value: { providerId: string; model: string; reasoningLevel: string }; onChange: (value: unknown) => void; className?: string }) => (
    <div data-testid="picker" className={className}>
      <button type="button" onClick={() => onChange({ ...value, providerId: "codex", model: "gpt-5", reasoningLevel: "high" })}>Pick codex gpt-5</button>
      <span>{value.providerId}/{value.model}</span>
    </div>
  ),
}));
vi.mock("../../components/open-thread", () => ({ useOpenThread: () => (id: string) => { opened.push(id); } }));
vi.mock("../../components/queue-chip", () => ({ useThreadName: (id: string) => `Name of ${id}` }));
vi.mock("../../shell/data", async () => {
  const React = await import("react");
  return {
    useTasksRpc: () => rpc,
    useTasksQuery: (fetcher: (client: typeof rpc) => Promise<unknown>, _channels: unknown, deps: unknown[] = []) => {
      const [state, setState] = React.useState<{ data?: unknown; error: string | null }>({ error: null });
      const run = React.useCallback(async () => { try { setState({ data: await fetcher(rpc), error: null }); } catch (cause) { setState({ error: String(cause) }); } }, deps);
      React.useEffect(() => { void run(); }, [run]);
      return { data: state.data, isLoading: state.data === undefined && !state.error, isFetching: false, error: state.error, refresh: run };
    },
  };
});

const AT = new Date(Date.now() - 3_600_000).toISOString();
const info = (extra: Record<string, unknown> = {}) => ({ id: "s1", taskId: "t1", at: AT, mode: "spawn_gate", state: "launching", setter: "thr_setter", builderArgs: ["--card", "EXA-1", "--role", "impl"], ...extra });
beforeEach(() => {
  calls.length = 0;
  handlers = {
    getScheduledStart: () => ({ scheduledStart: null }),
    scheduleOptions: () => ({ mode: "spawn_gate", defaultArgs: "--card {key} --role impl" }),
  };
});
afterEach(cleanup);
const block = (props: { queuedForExecutor?: boolean } = {}) => render(<ScheduleBlock taskId="t1" projectId="proj_t" taskKey="EXA-1" {...props} />);

/** The form's submit button: it stays disabled until the launch options have loaded, so a click waits for it to be enabled. */
const enabled = (name: string) => waitFor(() => {
  const button = screen.getAllByRole("button", { name }).at(-1) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  return button;
});
/** Opens the form from the section's Start now icon and waits for the launch options. */
const openForm = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Start now" }));
  return waitFor(() => { const form = document.querySelector<HTMLElement>("[data-start-later]"); expect(form).toBeTruthy(); return form!; });
};
const startedWith = () => calls.find(([method]) => method === "startNow")?.[1];

it("offers only Start now: no schedule, change or cancel icons and no time field", async () => {
  block();
  const section = await screen.findByRole("region", { name: "Start" });
  expect(within(section).getByText("None")).toBeTruthy();
  expect(within(section).getAllByRole("button").map((button) => button.title)).toEqual(["Start now"]);
  const form = await openForm();
  expect(screen.queryByLabelText("Start time")).toBeNull();
  expect(form.querySelector("label")).toBeNull();
  expect(screen.getByLabelText("Launch arguments").title).toMatch(/\{key\}/);
  expect((screen.getByLabelText("Launch arguments") as HTMLInputElement).placeholder).toBe("--card {key} --role impl");
  expect(screen.getByRole("button", { name: "Check" })).toBeTruthy();
});

it("has no Start now of its own for a card queued for a lead", async () => {
  block({ queuedForExecutor: true });
  const section = await screen.findByRole("region", { name: "Start" });
  expect(within(section).queryByRole("button")).toBeNull();
});

it("starts with the edited arguments, keeping quoted arguments whole, and shows who started it", async () => {
  handlers.startNow = () => ({ scheduledStart: info({ state: "launched", threadId: "thr_new", manual: true }) });
  block();
  await openForm();
  fireEvent.change(screen.getByLabelText("Launch arguments"), { target: { value: "--reason 'night run' --card EXA-1" } });
  handlers.getScheduledStart = () => ({ scheduledStart: info({ state: "launched", threadId: "thr_new", manual: true, setter: "owner" }) });
  fireEvent.click(await enabled("Start now"));
  await waitFor(() => expect(startedWith()).toEqual({ taskId: "t1", actor: "owner", launch: { kind: "gate", args: ["--reason", "night run", "--card", "EXA-1"] } }));
  await waitFor(() => expect(screen.getByRole("region", { name: "Start" }).textContent).toMatch(/owner.*Name of thr_new/i));
});

it("checks the builder's arguments and shows its refusal inline", async () => {
  block();
  await openForm();
  handlers.checkScheduledStart = () => ({ ok: false, error: "no scope section", reasonCode: "missing_required_sections" });
  fireEvent.click(screen.getByRole("button", { name: "Check" }));
  expect((await screen.findByRole("alert")).textContent).toContain("missing_required_sections: no scope section");
});

it("cannot start when the launch policy could not be read", async () => {
  handlers.scheduleOptions = () => ({ mode: null, error: "could not read the Spawn Gate launch policy (timeout); try again", defaultArgs: "" });
  block();
  await openForm();
  expect((await screen.findByRole("alert")).textContent).toMatch(/launch policy.*Nothing can be started/i);
  expect((screen.getAllByRole("button", { name: "Start now" }).at(-1) as HTMLButtonElement).disabled).toBe(true);
});

it("needs a provider and model in a project without Spawn Gate, and sends the agent with the permissions and brief", async () => {
  handlers.scheduleOptions = () => ({ mode: "preset", defaultArgs: "" });
  handlers.startNow = () => ({ scheduledStart: info({ mode: "preset", state: "launched", threadId: "thr_new", agent: { providerId: "codex", model: "gpt-5" } }) });
  block();
  const form = await openForm();
  expect(within(form).getByTestId("picker")).toBeTruthy();
  expect(screen.queryByLabelText("Launch arguments")).toBeNull();
  expect((screen.getAllByRole("button", { name: "Start now" }).at(-1) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Pick codex gpt-5" }));
  fireEvent.change(screen.getByLabelText("Permission mode"), { target: { value: "full" } });
  expect(screen.queryByLabelText("Brief")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "+ Brief" }));
  fireEvent.change(screen.getByLabelText("Brief"), { target: { value: "Run the checks." } });
  fireEvent.click(await enabled("Start now"));
  await waitFor(() => expect(startedWith()).toMatchObject({ taskId: "t1", actor: "owner", launch: { kind: "agent", providerId: "codex", model: "gpt-5", reasoningLevel: "high", permissionMode: "full", brief: "Run the checks." } }));
});

it("shows a launching agent start with its provider icon, model and reasoning, the caller and the brief in the tooltip", async () => {
  handlers.getScheduledStart = () => ({ scheduledStart: info({ mode: "preset", builderArgs: undefined, brief: "Night run\nsecond line", agent: { providerId: "codex", model: "gpt-5", reasoningLevel: "high", permissionMode: "full" } }) });
  block();
  const section = await screen.findByRole("region", { name: "Start" });
  await screen.findByText("gpt-5 · high");
  const icon = screen.getByTestId("provider-icon");
  expect(icon.getAttribute("data-provider")).toBe("codex");
  expect(icon.getAttribute("data-logo")).toBe("/logo/codex");
  expect(section.textContent).not.toMatch(/Night run|set by|full|Full/);
  expect(screen.getByTitle(/set by Name of thr_setter.*Night run/)).toBeTruthy();
  expect(within(section).queryByRole("button")).toBeNull();
});

it("falls back to the provider id for its icon, and reads the owner as the owner", async () => {
  handlers.getScheduledStart = () => ({ scheduledStart: info({ mode: "preset", builderArgs: undefined, setter: "owner", agent: { providerId: "other", model: "m1" } }) });
  block();
  await screen.findByText("m1");
  expect(screen.getByTestId("provider-icon").getAttribute("data-provider")).toBe("other");
  expect(screen.getByTestId("provider-icon").getAttribute("data-logo")).toBe("");
  expect(screen.getByTitle("set by the owner")).toBeTruthy();
});

it("shows a launched session, and an unknown start with its error and the resolve command", async () => {
  handlers.getScheduledStart = () => ({ scheduledStart: info({ state: "launched", threadId: "thr_launched" }) });
  const first = block();
  const link = await screen.findByText("Name of thr_launched");
  expect(link.getAttribute("title")).toBe("thr_launched");
  fireEvent.click(link);
  expect(opened).toEqual(["thr_launched"]);
  expect(screen.queryByText("thr_launched")).toBeNull();
  first.unmount();
  handlers.getScheduledStart = () => ({ scheduledStart: info({ state: "unknown", error: "request timed out" }) });
  block();
  expect((await screen.findByRole("status")).textContent).toMatch(/unknown.*request timed out/i);
  expect(screen.getByText("bb work-board start EXA-1 --launched thr_… | --not-launched")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start now" })).toBeNull();
});

it("shows a \"not now\" answer as a refused start the person can try again", async () => {
  handlers.startNow = () => ({ scheduledStart: info({ state: "refused", error: "not now: Provider pace is over its limit", manual: true }) });
  block();
  await openForm();
  handlers.getScheduledStart = () => ({ scheduledStart: info({ state: "refused", error: "not now: Provider pace is over its limit", manual: true }) });
  fireEvent.click(await enabled("Start now"));
  expect((await screen.findByRole("status")).textContent).toMatch(/not now.*Provider pace/i);
  expect(screen.getByRole("button", { name: "Start now" })).toBeTruthy();
});

it("opens the limit window for a refused Start now and repeats the same launch above the limit on confirmation", async () => {
  handlers.startNow = (input) => {
    if (input.overLimitConfirmation) return { scheduledStart: info({ state: "launched", threadId: "thr_new", manual: true }) };
    throw new Error("project_active_card_limit: EXA-1 cannot take a new active-card slot: 6 of 5 are in use in this project.");
  };
  handlers.getActiveCardLimit = () => ({ limit: 5, count: 6 });
  block();
  await openForm();
  fireEvent.click(await enabled("Start now"));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("6 of 5 active cards. Start EXA-1 above the limit?");
  fireEvent.click(within(dialog).getByRole("button", { name: "Start above the limit" }));
  await waitFor(() => expect(calls).toContainEqual(["startNow", { taskId: "t1", actor: "owner", launch: { kind: "gate" }, overLimitConfirmation: { allowOverLimit: true, projectId: "proj_t" } }]));
  await waitFor(() => expect(document.querySelector("[data-start-later]")).toBeNull());
});
