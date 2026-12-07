import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { publishProjectsChanged, type TasksApiStore } from "../api";
import { planningOn } from "../shared/project-settings";
import { drainCatalogNotices, recordCatalogReadiness } from "./catalog-notice";
import { refuse } from "./errors";
import { readCapabilitiesV2, readCatalogV2 } from "./peer-v2";
import { isUnsupported, listProfiles, probeContract } from "./spawn";
import { appendEvent, isEnabled, now, OPEN_ATTEMPT, setEnabled, staffingProtocol, type RoundRow } from "./store";

export function staffingSettings(bb: BbPluginApi, store: TasksApiStore, sweep: () => Promise<void>) {
  const db = bb.storage.database();
  const protocolOf = (projectId: string) => staffingProtocol(db, projectId);
  const enabledProjects = () => db.prepare<[], { project_id: string }>("SELECT project_id FROM staffing_projects WHERE enabled=1").all().map(row => row.project_id);

  async function readiness(bbProjectId: string | null | undefined, protocol: 1 | 2) {
    if (!bbProjectId) return { readiness: "unavailable" as const };
    try {
      if (protocol === 2) {
        try { await readCapabilitiesV2(bb); } catch (error) {
          return { readiness: isUnsupported(error) || error instanceof Error && error.name === "ZodError"
            ? "incompatible" as const : "unavailable" as const };
        }
        const { state, choices } = await readCatalogV2(bb, bbProjectId);
        return { readiness: state, choices };
      }
      const { profiles } = await listProfiles(bb, bbProjectId);
      return { readiness: profiles.some(profile => profile.status === "available") ? "ready" as const
        : profiles.some(profile => profile.status === "unverified") ? "unavailable" as const : "empty" as const };
    } catch (error) {
      return { readiness: isUnsupported(error) ? "incompatible" as const : "unavailable" as const };
    }
  }

  async function observeCatalogs() {
    await Promise.all(enabledProjects().map(async (projectId) => {
      const project = store.tasks.getProject(projectId);
      if (!project?.linkedBbProjectId) return;
      const protocol = protocolOf(projectId);
      const state = await readiness(project.linkedBbProjectId, protocol);
      if (protocolOf(projectId) === protocol && store.tasks.getProject(projectId)?.linkedBbProjectId === project.linkedBbProjectId) {
        recordCatalogReadiness(db, projectId, project.prefix, state.readiness);
      }
    }));
    await drainCatalogNotices(bb);
  }

  async function activateV2(projectId: string) {
    const project = store.tasks.getProject(projectId) ?? refuse("Project not found");
    const linked = project.linkedBbProjectId ?? refuse("Link the tracker to a bb project before activating staffing v2");
    if (protocolOf(projectId) === 2) return settingOf(projectId);
    const [legacy, next] = await Promise.all([listProfiles(bb, linked), readiness(linked, 2)]);
    if (legacy.profiles.length) refuse("The v1 catalog needs an approved migration before activating staffing v2");
    if (next.readiness !== "ready") refuse(`Staffing v2 stays off: the catalog is ${next.readiness}`);
    db.transaction(() => {
      if (store.tasks.getProject(projectId)?.linkedBbProjectId !== linked) refuse("The linked project changed; try again");
      if (protocolOf(projectId) === 2) return;
      if (isEnabled(db, projectId) && !planningOn(store.tasks.getProject(projectId)!)) refuse("Staffing requires planning before switching protocol");
      const pending = db.prepare(`SELECT 1 FROM staffing_attempts a JOIN tasks t ON t.id=a.task_id
        WHERE t.project_id=? AND a.protocol=1 AND a.state IN ${OPEN_ATTEMPT} LIMIT 1`).get(projectId);
      const attachment = db.prepare(`SELECT 1 FROM staffing_launches l JOIN tasks t ON t.id=l.task_id
        WHERE t.project_id=? AND l.attachment IN ('pending','unconfirmed') AND l.fence_released_at IS NULL LIMIT 1`).get(projectId);
      if (pending || attachment) refuse("Reconcile pending v1 launches and attachments before activating staffing v2");
      const unfinishedRound = db.prepare(`SELECT 1 FROM staffing_rounds r JOIN tasks t ON t.id=r.task_id
        WHERE t.project_id=? AND r.protocol=1 AND r.state='open'
        AND EXISTS (SELECT 1 FROM staffing_launches l WHERE l.round_id=r.id)
        AND EXISTS (SELECT 1 FROM staffing_roles ro WHERE ro.round_id=r.id AND ro.state IN ('waiting','agreed')) LIMIT 1`).get(projectId);
      if (unfinishedRound) refuse("Finish the remaining roles in partially launched v1 rounds before activating staffing v2");
      if (!db.prepare("SELECT 1 FROM staffing_projects WHERE project_id=?").get(projectId)) setEnabled(db, projectId, false);
      db.prepare("UPDATE staffing_projects SET protocol=2 WHERE project_id=?").run(projectId);
      const rounds = db.prepare<[string], RoundRow>(`SELECT r.* FROM staffing_rounds r JOIN tasks t ON t.id=r.task_id
        WHERE t.project_id=? AND r.protocol=1 AND r.state='open' AND NOT EXISTS
        (SELECT 1 FROM staffing_launches l WHERE l.round_id=r.id)`).all(projectId);
      for (const round of rounds) {
        db.prepare("UPDATE staffing_rounds SET state='superseded', revision=revision+1 WHERE id=?").run(round.id);
        appendEvent(db, { taskId: round.task_id, roundId: round.id, kind: "superseded", actor: "Work Board",
          data: { cause: "protocol_switch", detail: "Staffing v2 superseded this unlaunched v1 round." } });

      }
    })();
    publishProjectsChanged(bb, projectId);
    void sweep().catch(() => undefined);
    return settingOf(projectId);
  }

  async function setting(projectId: string, enabled: boolean) {
    const project = store.tasks.getProject(projectId) ?? refuse("Project not found");
    const protocol = protocolOf(projectId);
    if (enabled && !isEnabled(db, projectId)) {
      if (!project.linkedBbProjectId) return refuse("Link the tracker to a bb project before turning staffing on");
      if (!planningOn(project)) refuse("Staffing needs planning on: it starts from the critic's approved plan");
      if (protocol === 1) {
        const probe = await probeContract(bb, project.linkedBbProjectId);
        if (!probe.ok) refuse(`Staffing stays off: ${probe.reason}`);
      }
      const state = await readiness(project.linkedBbProjectId, protocol);
      if (state.readiness !== "ready") refuse(`Staffing stays off: the catalog is ${state.readiness}`);
    }
    db.transaction(() => {
      const current = store.tasks.getProject(projectId);
      if (!current || current.linkedBbProjectId !== project.linkedBbProjectId || protocolOf(projectId) !== protocol ||
          (enabled && !planningOn(current))) refuse("Project staffing settings changed; try again");
      setEnabled(db, project.id, enabled);
      // A dispatch already started or with an unknown outcome keeps its record.
      if (!enabled) db.prepare<[string, string]>("UPDATE staffing_attempts SET state='superseded', updated_at=? WHERE state IN ('claimed','cap_held') AND task_id IN (SELECT id FROM tasks WHERE project_id=?)").run(now(), project.id);
    })();
    bb.log.info(`staffing for ${project.prefix}: ${enabled ? "on" : "off"}`);
    return { projectId: project.id, enabled };
  }

  const settingOf = async (projectId: string) => {
    const protocol = protocolOf(projectId);
    const observed = await readiness(store.tasks.getProject(projectId)?.linkedBbProjectId, protocol);
    return { projectId, enabled: isEnabled(db, projectId), protocol, ...observed };
  };

  return { setting, settingOf, activateV2, observeCatalogs };
}
