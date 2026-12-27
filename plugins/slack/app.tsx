import { useCallback, useEffect, useRef, useState } from "react";
import { definePluginApp, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Page, rpcContract } from "./server";

function SlackMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 36 36" aria-hidden="true">
      {["#36c5f0", "#2eb67d", "#ecb22e", "#e01e5a"].map((color, i) => (
        <g key={color} fill={color} transform={`rotate(${90 * i} 18 18)`}>
          <rect x="1" y="9.7" width="15.8" height="7.1" rx="3.55" />
          <path d="M16.8 8.1h-3.55a3.55 3.55 0 1 1 3.55-3.55z" />
        </g>
      ))}
    </svg>
  );
}

function Picker({
  name,
  options,
  value,
  change,
  disabled,
}: {
  name: string;
  options: { id: string; name: string }[];
  value: string;
  change: (id: string) => void;
  disabled: boolean;
}) {
  return (
    <Select value={value} onValueChange={change} disabled={disabled || !options.length}>
      <SelectTrigger aria-label={name} className="h-8 w-full min-w-0 text-sm">
        <SelectValue placeholder={name} />
      </SelectTrigger>
      <SelectContent align="end">
        {options.map((p) => (
          <SelectItem key={p.id} value={p.id}>
            {p.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
const hint = "text-xs leading-relaxed text-muted-foreground";
const box = "rounded-lg border border-border bg-background px-4";
type Edit = { add: boolean; channel: string; project: string };
type Save = (input: { key: string; projectId: string; value: boolean | string; team?: string }) => Promise<unknown>;
type Project = Page["projects"][number];
const row =
  "grid grid-cols-1 items-center gap-x-4 gap-y-1.5 border-t border-border py-3 @xl:grid-cols-[minmax(0,1fr)_240px]";
const nested = "border-l-2 border-border pl-3";
const answerers = [
  { id: "session", name: "Separate session" },
  { id: "manager", name: "Project manager" },
];

function Status({ project, loading }: { project: Project; loading: boolean }) {
  const navigate = useBbNavigate();
  const noRoles = !loading && !project.roles.length && !project.rolesProblem;
  const failed = !loading && !project.session && !!(project.rolesProblem || noRoles || project.problem);
  return (
    <div className={"flex items-baseline gap-2 border-t border-border py-2.5 " + hint}>
      <span
        className={
          "size-2 shrink-0 rounded-full bg-current " +
          (failed ? "text-destructive" : project.session ? "text-success" : "")
        }
      />
      {loading ? (
        <div>Loading roles and models…</div>
      ) : project.session ? (
        <div>
          Session is idle and closes after 30 minutes without messages ·{" "}
          <button
            type="button"
            className="text-foreground underline"
            onClick={() => navigate.toThread(project.session)}
          >
            Open chat
          </button>
        </div>
      ) : noRoles ? (
        <div>
          <span className="text-destructive">{project.name} allows no role for Slack yet.</span> Add one to the
          project's Spawn Gate template. The project manager answers until then.
        </div>
      ) : failed ? (
        <div role="alert">
          <span className="text-destructive">Could not start: {project.rolesProblem || project.problem}</span> The
          project manager answers until a session starts.
        </div>
      ) : (
        <div>No session now. The next message starts one.</div>
      )}
    </div>
  );
}

function Answerer({
  project,
  disabled,
  change,
  loading,
}: {
  project: Project;
  disabled: boolean;
  change: (key: string, value: string) => void;
  loading: boolean;
}) {
  const label = project.name + " · " + project.prefix;
  const session = project.answerer === "session";
  const names = (list: string[], chosen: string) =>
    [...new Set([...list, ...(chosen ? [chosen] : [])])].map((id) => ({ id, name: id }));
  return (
    <>
      <div className={row}>
        <div className="min-w-0">
          <h4 className="font-medium">{label}</h4>
          <p className={hint}>
            {session
              ? "A separate session in this project does not wait for the manager."
              : "The project manager answers in threads."}
          </p>
        </div>
        <Picker
          name={"Who answers for " + project.name}
          options={answerers}
          value={project.answerer}
          disabled={disabled}
          change={(value) => change("answerer", value)}
        />
      </div>
      {session && (
        <>
          <div className={row}>
            <div className={nested}>
              <h4 className="font-medium">Role</h4>
              <p className={hint}>
                Roles that {project.name} lets Slack start without a card. The role says what may be shared.
              </p>
            </div>
            <Picker
              name={"Role for " + project.name}
              options={names(project.roles, project.sessionRole)}
              value={project.sessionRole}
              disabled={disabled}
              change={(value) => change("sessionRole", value)}
            />
          </div>
          <div className={row}>
            <div className={nested}>
              <h4 className="font-medium">Model</h4>
              <p className={hint}>A model tier from {project.name}'s Spawn Gate settings.</p>
            </div>
            <Picker
              name={"Model for " + project.name}
              options={names(project.tiers, project.sessionTier)}
              value={project.sessionTier}
              disabled={disabled}
              change={(value) => change("sessionTier", value)}
            />
          </div>
          <Status project={project} loading={loading} />
        </>
      )}
    </>
  );
}
export function SlackSettings({ page, refresh, save, loadingRoles = [] }: {
  page: Page;
  refresh: () => void;
  save: Save;
  loadingRoles?: string[];
}) {
  const [dialog, open] = useState<Edit>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const projects = page.projects.map((p) => ({ id: p.id, name: p.name + " · " + p.prefix }));
  const channels = page.channels
    .filter((c) => !page.links.some((l) => l.channel === c.id))
    .map((c) => ({ id: c.id, name: (c.is_private ? "Private · " : "#") + c.name }));
  const selected = page.projects.find((p) => p.id === dialog?.project);
  const linked = page.projects.filter((p) => page.links.some((l) => l.project === p.id));
  async function answer(projectId: string, key: string, value: string) {
    setBusy(true);
    setError("");
    try {
      await save({ key, projectId, value });
      refresh();
    } catch {
      setError("Could not save who answers. Check Work Board and try again.");
      refresh();
    } finally {
      setBusy(false);
    }
  }
  function edit(value?: Edit) {
    setError("");
    open(value);
  }
  async function change(channel: string, projectId: string, value: boolean) {
    setBusy(true);
    setError("");
    try {
      await save({ key: channel, projectId, value, team: page.team });
      open(undefined);
      refresh();
    } catch {
      setError("Could not save this link. Check channel membership and project access, then try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon name="slack/mark" className="size-[26px] @min-[461px]:size-[29px] @min-[601px]:size-[34px]" />
          <div>
            <div className="font-medium">{page.workspace || "Slack workspace"}</div>
            <div className={hint}>Socket Mode</div>
          </div>
        </div>
        <span
          className={"flex items-center gap-1.5 text-xs " + (page.connected ? "text-success" : "text-muted-foreground")}
        >
          <span className="size-2 rounded-full bg-current" />
          {page.connected ? "Connected" : "Not connected"}
        </span>
      </div>
      {page.problem && (
        <p role="alert" className="text-xs text-destructive">
          {page.problem}
        </p>
      )}
      <details className={box + " py-3"} open={!page.connected}>
        <summary className="cursor-pointer">How to set up the Slack app</summary>
        <ol className="mt-3 list-decimal space-y-2 pl-5 text-xs leading-relaxed">
          <li>
            Enable Socket Mode and Interactivity. Create an app-level token with <code>connections:write</code>.
          </li>
          <li>
            Give the bot <code>chat:write</code>. For public channels grant <code>channels:read</code> and{" "}
            <code>channels:history</code> and subscribe to <code>message.channels</code>.
          </li>
          <li>
            For private channels grant <code>groups:read</code> and <code>groups:history</code> and subscribe to{" "}
            <code>message.groups</code>.
          </li>
          <li>
            Install the app, set both tokens above and invite the bot to each channel. Only link projects whose
            information may be shared with everyone in the channel.
          </li>
        </ol>
      </details>
      <section className={box}>
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className="min-w-0 flex-1 basis-60">
            <h3 className="font-medium">Channel links</h3>
            <p className={hint}>Questions are answered in threads. Only work requests create tasks.</p>
          </div>
          <Button
            size="sm"
            disabled={busy || !page.connected || !channels.length || !projects.length}
            onClick={() => edit({ add: true, channel: channels[0].id, project: projects[0].id })}
          >
            <Icon name="Plus" />
            Link channel
          </Button>
        </div>
        {page.links.length > 0 && (
          <div className="hidden grid-cols-[1fr_1rem_32%_2rem] gap-3 border-t border-border pt-3 text-xs text-muted-foreground @xl:grid">
            <span>Slack channel</span>
            <span />
            <span>Work Board project</span>
          </div>
        )}
        {page.links.map((l) => {
          const c = page.channels.find((a) => a.id === l.channel);
          const p = page.projects.find((a) => a.id === l.project);
          return (
            <div
              key={l.channel}
              className="grid grid-cols-[minmax(0,1fr)_2rem] items-center gap-2 border-t border-border py-3 @xl:grid-cols-[minmax(0,1fr)_1rem_32%_2rem] @xl:gap-3"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 font-medium">
                  <Icon name={c?.is_private ? "Lock" : "slack/channel"} className="size-4 text-muted-foreground" />
                  <span className="truncate">{c?.name || l.channel}</span>
                </div>
                <div className={hint + " pl-5"}>
                  {!c
                    ? "Bot not in channel"
                    : !p
                      ? "Project unavailable"
                      : p.name + (p.result ? " · Tasks require a result" : "")}
                </div>
              </div>
              <Icon name="ArrowRight" className="hidden size-4 text-muted-foreground @xl:block" />
              <div className="col-span-2 row-start-2 min-w-0 @xl:col-span-1 @xl:row-start-auto">
                <Picker
                  name={"Project for " + (c?.name || l.channel)}
                  options={projects}
                  value={l.project}
                  disabled={busy || !c}
                  change={(id) => void change(l.channel, id, true)}
                />
              </div>
              <span title="Unlink channel" className="inline-flex">
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-8 text-destructive hover:bg-destructive/10 hover:text-destructive"
                  aria-label={"Unlink " + (c?.name || l.channel)}
                  disabled={busy}
                  onClick={() => edit({ add: false, channel: l.channel, project: l.project })}
                >
                  <Icon name="Trash2" className="size-4" />
                </Button>
              </span>
            </div>
          );
        })}
        {!page.links.length && (
          <div className={hint + " border-t border-border py-4 text-center"}>
            {!page.connected
              ? "Connect Slack to choose a channel."
              : !projects.length
                ? "Create a Work Board project first."
                : !channels.length
                  ? "Invite the bot to a channel, then refresh."
                  : "Link a channel to a project."}
          </div>
        )}
        {!!page.channels.length && !channels.length && (
          <p className={hint + " pb-3"}>All available channels are linked.</p>
        )}
        {error && !dialog && (
          <p role="alert" className="pb-2 text-xs text-destructive">
            {error}
          </p>
        )}
      </section>
      {linked.length > 0 && (
        <section className={box}>
          <div className="py-3.5">
            <h3 className="font-medium">Who answers</h3>
            <p className={hint}>For every channel linked to the project.</p>
          </div>
          {linked.map((p) => (
            <Answerer
              key={p.id}
              project={p}
              loading={loadingRoles.includes(p.id)}
              disabled={busy || !page.connected}
              change={(key, value) => void answer(p.id, key, value)}
            />
          ))}
        </section>
      )}
      <div className="flex items-start gap-2">
        <Icon name="Info" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <p className={hint + " flex-1"}>
          New tasks wait outside the work queue. The bot replies in the original thread when a task is created or
          completed.
        </p>
        <Button variant="ghost" size="sm" onClick={refresh} disabled={busy}>
          Refresh
        </Button>
      </div>
      {dialog && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v && !busy) edit();
          }}
        >
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>
                {dialog.add
                  ? "Link channel"
                  : "Unlink #" + (page.channels.find((c) => c.id === dialog.channel)?.name || dialog.channel) + "?"}
              </DialogTitle>
              <DialogDescription>
                {dialog.add
                  ? "Only new messages will be handled. The bot may share project information with this channel."
                  : "The bot will stop responding here. Existing tasks stay in Work Board."}
              </DialogDescription>
            </DialogHeader>
            {dialog.add && (
              <>
                <div className="space-y-1">
                  <div className="text-sm font-medium">Slack channel</div>
                  <Picker
                    name="Slack channel"
                    options={channels}
                    value={dialog.channel}
                    disabled={busy}
                    change={(channel) => open({ ...dialog, channel })}
                  />
                  <p className={hint}>Missing a channel? Invite the bot to it in Slack.</p>
                </div>
                <div className="space-y-1">
                  <div className="text-sm font-medium">Work Board project</div>
                  <Picker
                    name="Work Board project"
                    options={projects}
                    value={dialog.project}
                    disabled={busy}
                    change={(project) => open({ ...dialog, project })}
                  />
                  <p className={hint}>
                    {selected?.result
                      ? "The bot asks the author for the expected result before creating a task."
                      : "Clear requests create tasks immediately."}
                  </p>
                </div>
              </>
            )}
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => edit()}>
                Cancel
              </Button>
              <Button
                variant={dialog.add ? "default" : "destructive"}
                disabled={busy}
                onClick={() => void change(dialog.channel, dialog.project, dialog.add)}
              >
                {dialog.add ? "Link channel" : "Unlink"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

function Settings() {
  const rpc = useRpc<typeof rpcContract>();
  const [page, setPage] = useState<Page>();
  const [failed, setFailed] = useState(false);
  const [loadingRoles, setLoadingRoles] = useState<string[]>([]);
  const saving = useRef(false);
  const order = useRef(0);
  const refresh = useCallback(() => {
    if (saving.current) return;
    const id = ++order.current;
    rpc.call("status", null).then(
      (p) => {
        if (order.current === id) {
          setPage(p);
          setLoadingRoles([]);
          setFailed(false);
        }
      },
      () => {
        if (order.current === id) setFailed(true);
      },
    );
  }, [rpc]);
  useEffect(refresh, [refresh]);
  useRealtime("slack-changed", refresh);
  if (failed)
    return (
      <div role="alert">
        Cannot load links. Check Work Board and Slack permissions. <Button onClick={refresh}>Retry</Button>
      </div>
    );
  if (!page) return <p>Loading Slack…</p>;
  const save: Save = async (input) => {
    const isAnswerer = input.key === "answerer" || input.key === "sessionRole" || input.key === "sessionTier";
    if (!isAnswerer) return rpc.call("config.set", input);
    const previous = page.projects.find((p) => p.id === input.projectId);
    saving.current = true;
    ++order.current;
    if (input.key === "answerer" && input.value === "session" && previous?.answerer !== "session") {
      setLoadingRoles((ids) => [...ids, input.projectId]);
    }
    setPage((p) => p && {
      ...p,
      projects: p.projects.map((project) =>
        project.id === input.projectId ? { ...project, [input.key]: input.value } : project),
    });
    try {
      return await rpc.call("config.set", input);
    } catch (error) {
      if (previous) setPage((p) => p && {
        ...p,
        projects: p.projects.map((project) => project.id === input.projectId
          ? { ...project, [input.key]: previous[input.key as "answerer" | "sessionRole" | "sessionTier"] }
          : project),
      });
      if (input.key === "answerer" && input.value === "session" && previous?.answerer !== "session") {
        setLoadingRoles((ids) => ids.filter((id) => id !== input.projectId));
      }
      throw error;
    } finally {
      saving.current = false;
    }
  };
  return (
    <div className="@container">
      <SlackSettings key={page.team} page={page} refresh={refresh} save={save} loadingRoles={loadingRoles} />
    </div>
  );
}

export default definePluginApp((app) => {
  // BB renders these inputs outside the plugin slot. Mask only its saved-state placeholder.
  app.contentScripts.register({
    id: "saved-token-dots",
    mount() {
      const style = document.createElement("style");
      style.textContent = `
        [data-testid="plugin-detail-slack"] input[type="password"][placeholder="[set]"]::placeholder {
          -webkit-text-security: disc;
        }
      `;
      document.head.append(style);
      return () => style.remove();
    },
  });
  app.experimental_icons.register({ name: "slack/mark", component: SlackMark });
  app.slots.settingsSection({ id: "links", component: Settings });
});
