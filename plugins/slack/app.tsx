import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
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
type Project = Page["projects"][number];
type Link = Page["links"][number];
type Use = Pick<Link, "purpose" | "delay">;
type Edit = Use & { add: boolean; channel: string; project: string };
type Save = (
  input: { key: string; projectId: string; value: boolean | string; team?: string } & Partial<Use>,
) => Promise<unknown>;
const frame = "mb-3.5 rounded-lg border border-border bg-muted/40 px-3.5 pb-3";
const cap = "mb-1 flex items-center gap-2.5 border-b border-border py-2";
const nested = "my-1 ml-5 border-l-2 border-border pl-3.5";
const answerers = [
  { id: "session", name: "Separate session" },
  { id: "manager", name: "Project manager" },
];
const purposes = [
  { id: "discussion", name: "Discussion" },
  { id: "alerts", name: "Alerts" },
];
const delays = [
  { id: "5", name: "After 5 minutes" },
  { id: "0", name: "Right away" },
];
const purposeHint = {
  discussion: "Every message of a person goes to whoever answers.",
  alerts:
    "Messages of every bot in the channel are read as plain text. Each one gets an answer in its thread or is skipped. Replies of people under them are handled as discussion.",
};
const delayHint = {
  0: "The message is read as soon as it arrives.",
  5: "The message is read as it is after 5 minutes. An alert resolved by then needs no reply.",
};

function Setting({ title, text, children }: { title: string; text?: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 items-center gap-x-4 gap-y-1 py-1.5 @xl:grid-cols-[minmax(0,1fr)_226px]">
      <div className="min-w-0">
        <h5 className="text-[13px] font-medium">{title}</h5>
        {text && <p className={hint}>{text}</p>}
      </div>
      {children}
    </div>
  );
}

function Status({ project, loading }: { project: Project; loading: boolean }) {
  const navigate = useBbNavigate();
  const noRoles = !loading && !project.roles.length && !project.rolesProblem;
  const failed = !loading && !project.session && !!(project.rolesProblem || noRoles || project.problem);
  const unchosen = !loading && !project.session && !failed && !project.sessionRole;
  return (
    <div className={"flex items-baseline gap-2 py-2 " + hint}>
      <span
        className={
          "size-2 shrink-0 rounded-full bg-current " +
          (failed || unchosen ? "text-destructive" : project.session ? "text-success" : "")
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
      ) : unchosen ? (
        <div>
          <span className="text-destructive">No role is chosen.</span> Until then the project manager answers.
        </div>
      ) : (
        <div>No session now. The next message starts one.</div>
      )}
    </div>
  );
}

function Answerer({
  project,
  alerts,
  disabled,
  change,
  loading,
}: {
  project: Project;
  alerts: boolean;
  disabled: boolean;
  change: (key: string, value: string) => void;
  loading: boolean;
}) {
  const session = project.answerer === "session";
  const names = (list: string[], chosen: string) =>
    [...new Set([...list, ...(chosen ? [chosen] : [])])].map((id) => ({ id, name: id }));
  return (
    <div role="group" aria-label={"Who answers for " + project.name} className={frame}>
      <div className={cap}>
        <h4 className="flex min-w-0 items-center gap-1.5 font-medium">
          <Icon name="Folder" className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{project.name + " · " + project.prefix}</span>
        </h4>
      </div>
      <Setting
        title="Answered by"
        text={
          session
            ? "A separate session does not wait for the manager."
            : "The project manager answers in threads." + (alerts ? " Every alert wakes it." : "")
        }
      >
        <Picker
          name={"Who answers for " + project.name}
          options={answerers}
          value={project.answerer}
          disabled={disabled}
          change={(value) => change("answerer", value)}
        />
      </Setting>
      {session && (
        <div className={nested}>
          <Setting
            title="Role"
            text={
              "Roles that " + project.name + " lets Slack start without a card. The role says what may be shared."
            }
          >
            <Picker
              name={"Role for " + project.name}
              options={names(project.roles, project.sessionRole)}
              value={project.sessionRole}
              disabled={disabled}
              change={(value) => change("sessionRole", value)}
            />
          </Setting>
          <Setting title="Model" text={"A model tier from " + project.name + "'s Spawn Gate settings."}>
            <Picker
              name={"Model for " + project.name}
              options={names(project.tiers, project.sessionTier)}
              value={project.sessionTier}
              disabled={disabled}
              change={(value) => change("sessionTier", value)}
            />
          </Setting>
          <Status project={project} loading={loading} />
        </div>
      )}
      <div className="mt-2 border-t border-border pt-1">
        <Setting title="New cards filled by" text={project.cardRole ? "A session fills each new card. The manager hears of it once it is filled." : "Off: the project manager hears of each new card and fills it."}>
          <Picker name={"New cards filled by for " + project.name} options={[{ id: "off", name: "Off" }, ...names(project.roles, project.cardRole)]} value={project.cardRole || "off"} disabled={disabled} change={(v) => change("cardRole", v === "off" ? "" : v)} />
        </Setting>
        {project.cardRole && <div className={nested}>
          <Setting title="Model" text={"A model tier from " + project.name + "'s Spawn Gate settings."}>
            <Picker name={"Card model for " + project.name} options={names(project.tiers, project.cardTier)} value={project.cardTier} disabled={disabled} change={(v) => change("cardTier", v)} />
          </Setting>
          <Setting title="Effort" text="Default leaves it to the provider.">
            <Picker name={"Card effort for " + project.name} options={[{id:"default",name:"Default"},{id:"low",name:"Low"},{id:"medium",name:"Medium"},{id:"high",name:"High"},{id:"xhigh",name:"Extra high"}]} value={project.cardEffort || "default"} disabled={disabled} change={(v) => change("cardEffort", v === "default" ? "" : v)} />
          </Setting>
        </div>}
      </div>
    </div>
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
  async function change(channel: string, projectId: string, value: boolean, use?: Partial<Use>) {
    setBusy(true);
    setError("");
    try {
      await save({ key: channel, projectId, value, team: page.team, ...use });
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
            Give the bot <code>chat:write</code>, <code>reactions:write</code> for task reactions and{" "}
            <code>users:read</code> for author names, <code>files:read</code> for attachments and{" "}
            <code>files:write</code> for images in replies. Reinstall the app after adding scopes.
            For public channels grant <code>channels:read</code> and{" "}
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
            <p className={hint}>Questions and alerts are answered in threads. Only work requests create tasks.</p>
          </div>
          <Button
            size="sm"
            disabled={busy || !page.connected || !channels.length || !projects.length}
            onClick={() =>
              edit({ add: true, channel: channels[0].id, project: projects[0].id, purpose: "discussion", delay: 5 })
            }
          >
            <Icon name="Plus" />
            Link channel
          </Button>
        </div>
        {page.links.map((l) => {
          const c = page.channels.find((a) => a.id === l.channel);
          const p = page.projects.find((a) => a.id === l.project);
          const name = c?.name || l.channel;
          return (
            <div key={l.channel} role="group" aria-label={"Settings of " + name} className={frame}>
              <div className={cap}>
                <h4 className="flex min-w-0 items-center gap-1.5 font-medium">
                  <Icon
                    name={c?.is_private ? "Lock" : "slack/channel"}
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                  <span className="truncate">{name}</span>
                </h4>
                <span title="Unlink channel" className="ml-auto inline-flex">
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-8 text-destructive hover:bg-destructive/10 hover:text-destructive"
                    aria-label={"Unlink " + name}
                    disabled={busy}
                    onClick={() => edit({ ...l, add: false })}
                  >
                    <Icon name="Trash2" className="size-4" />
                  </Button>
                </span>
              </div>
              <Setting
                title="Work Board project"
                text={
                  !c ? "Bot not in channel" : !p ? "Project unavailable" : p.result ? "Tasks require a result." : ""
                }
              >
                <Picker
                  name={"Project for " + name}
                  options={projects}
                  value={l.project}
                  disabled={busy || !c}
                  change={(id) => void change(l.channel, id, true)}
                />
              </Setting>
              <Setting title="Used for" text={purposeHint[l.purpose]}>
                <Picker
                  name={"Used for " + name}
                  options={purposes}
                  value={l.purpose}
                  disabled={busy || !c}
                  change={(purpose) =>
                    void change(l.channel, l.project, true, { purpose: purpose as Use["purpose"] })
                  }
                />
              </Setting>
              {l.purpose === "alerts" && (
                <div className={nested}>
                  <Setting title="Read alerts" text={delayHint[l.delay]}>
                    <Picker
                      name={"Read alerts in " + name}
                      options={delays}
                      value={String(l.delay)}
                      disabled={busy || !c}
                      change={(delay) =>
                        void change(l.channel, l.project, true, { delay: Number(delay) as Use["delay"] })
                      }
                    />
                  </Setting>
                </div>
              )}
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
            <p className={hint}>Set once per project, for every channel linked to it.</p>
          </div>
          {linked.map((p) => (
            <Answerer
              key={p.id}
              project={p}
              alerts={page.links.some((l) => l.project === p.id && l.purpose === "alerts")}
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
                  {dialog.purpose === "discussion" && (
                    <p className={hint}>
                      {selected?.result
                        ? "The bot asks the author for the expected result before creating a task."
                        : "Clear requests create tasks immediately."}
                    </p>
                  )}
                </div>
                <div className="space-y-1">
                  <div className="text-sm font-medium">Used for</div>
                  <Picker
                    name="Used for"
                    options={purposes}
                    value={dialog.purpose}
                    disabled={busy}
                    change={(purpose) => open({ ...dialog, purpose: purpose as Use["purpose"] })}
                  />
                  <p className={hint}>{purposeHint[dialog.purpose]}</p>
                </div>
                {dialog.purpose === "alerts" && (
                  <div className="space-y-1 border-l-2 border-border pl-3.5">
                    <div className="text-sm font-medium">Read alerts</div>
                    <Picker
                      name="Read alerts"
                      options={delays}
                      value={String(dialog.delay)}
                      disabled={busy}
                      change={(delay) => open({ ...dialog, delay: Number(delay) as Use["delay"] })}
                    />
                    <p className={hint}>{delayHint[dialog.delay]}</p>
                  </div>
                )}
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
                onClick={() =>
                  void change(
                    dialog.channel,
                    dialog.project,
                    dialog.add,
                    dialog.add ? { purpose: dialog.purpose, delay: dialog.delay } : undefined,
                  )
                }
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
    const isAnswerer = input.key === "answerer" || input.key === "sessionRole" || input.key === "sessionTier" || input.key === "cardRole" || input.key === "cardTier" || input.key === "cardEffort";
    const link = page.links.find((l) => l.channel === input.key);
    // Linking and unlinking a channel wait for the server; a change of a shown setting does not.
    if (!isAnswerer && !(link && input.value === true)) return rpc.call("config.set", input);
    const previous = page.projects.find((p) => p.id === input.projectId);
    saving.current = true;
    ++order.current;
    const startsSession = input.key === "answerer" && input.value === "session" && previous?.answerer !== "session";
    if (startsSession) setLoadingRoles((ids) => [...ids, input.projectId]);
    const show = (values: object) =>
      setPage(
        (p) =>
          p &&
          (isAnswerer
            ? { ...p, projects: p.projects.map((x) => (x.id === input.projectId ? { ...x, ...values } : x)) }
            : { ...p, links: p.links.map((x) => (x.channel === input.key ? { ...x, ...values } : x)) }),
      );
    show(
      isAnswerer
        ? { [input.key]: input.value }
        : {
            project: input.projectId,
            ...(input.purpose ? { purpose: input.purpose } : {}),
            ...(input.delay !== undefined ? { delay: input.delay } : {}),
          },
    );
    try {
      return await rpc.call("config.set", input);
    } catch (error) {
      if (link) show(link);
      else if (previous) show({ [input.key]: previous[input.key as "answerer" | "sessionRole" | "sessionTier" | "cardRole" | "cardTier" | "cardEffort"] });
      if (startsSession) setLoadingRoles((ids) => ids.filter((id) => id !== input.projectId));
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
