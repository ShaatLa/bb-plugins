import { useCallback, useEffect, useRef, useState } from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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
export function SlackSettings({
  page,
  refresh,
  save,
}: {
  page: Page;
  refresh: () => void;
  save: (input: { key: string; projectId: string; value: boolean; team: string }) => Promise<unknown>;
}) {
  const [dialog, open] = useState<Edit>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const projects = page.projects.map((p) => ({ id: p.id, name: p.name + " · " + p.prefix }));
  const channels = page.channels
    .filter((c) => !page.links.some((l) => l.channel === c.id))
    .map((c) => ({ id: c.id, name: (c.is_private ? "Private · " : "#") + c.name }));
  const selected = page.projects.find((p) => p.id === dialog?.project);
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
        <span className={"flex items-center gap-1.5 text-xs " + (page.connected ? "text-success" : "text-muted-foreground")}>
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
            Install the app, set both tokens above and invite the bot to each channel. Only link projects whose information
            may be shared with everyone in the channel.
          </li>
        </ol>
      </details>
      <section className={box}>
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className="min-w-0 flex-1 basis-60">
            <h3 className="font-medium">Channel links</h3>
            <p className={hint}>Project managers answer questions in threads. Only work requests create tasks.</p>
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
                      : "Manager · " + p.name + (p.result ? " · Tasks require a result" : "")}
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
        {!!page.channels.length && !channels.length && <p className={hint + " pb-3"}>All available channels are linked.</p>}
        {error && !dialog && (
          <p role="alert" className="pb-2 text-xs text-destructive">
            {error}
          </p>
        )}
      </section>
      <div className="flex items-start gap-2">
        <Icon name="Info" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <p className={hint + " flex-1"}>
          New tasks wait outside the work queue. The bot replies in the original thread when a task is created or completed.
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
                  ? "Only new messages will be handled. The project manager may share project information with this channel."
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
  const order = useRef(0);
  const refresh = useCallback(() => {
    const id = ++order.current;
    rpc.call("status", null).then(
      (p) => {
        if (order.current === id) {
          setPage(p);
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
  return (
    <div className="@container">
      <SlackSettings key={page.team} page={page} refresh={refresh} save={(input) => rpc.call("config.set", input)} />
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
