import { randomUUID } from "node:crypto";
import { createOnceNotices, type NoticeRow } from "../notices/once";
import { managerOf } from "../queue/store";
import { isEnabled, now, type Database } from "./store";

type Row = NoticeRow & { notice_id: string; created_at: string; text: string };
const episodeOf = (db: Database, projectId: string) => db.prepare<[string], { catalog_empty_episode: string | null }>(
  "SELECT catalog_empty_episode FROM staffing_projects WHERE project_id=?",
).get(projectId)?.catalog_empty_episode ?? null;

export const drainCatalogNotices = createOnceNotices<Row>({
  table: "staffing_catalog_notices", key: "notice_id", order: "created_at",
  label: "Staffing catalog notice", cardless: true, managerOnly: true,
  marker: (row) => `<!-- work-board-staffing-catalog:${row.notice_id} -->`,
  text: (_db, row) => row.text,
  stale: (db, row) => !isEnabled(db, row.project_id) || episodeOf(db, row.project_id) !== row.notice_id,
  ready: async (bb, row, recipient) => () => managerOf(bb.storage.database(), row.project_id) === recipient,
});

export function recordCatalogReadiness(db: Database, projectId: string, prefix: string, state: string) {
  if (state !== "empty" && state !== "ready") return;
  db.transaction(() => {
    const episode = episodeOf(db, projectId);
    if (state === "ready" && episode) {
      db.prepare("UPDATE staffing_projects SET catalog_empty_episode=NULL WHERE project_id=?").run(projectId);
    } else if (state === "empty" && !episode && isEnabled(db, projectId)) {
      const id = randomUUID();
      db.prepare("UPDATE staffing_projects SET catalog_empty_episode=? WHERE project_id=?").run(id, projectId);
      db.prepare("INSERT INTO staffing_catalog_notices(notice_id, project_id, text, created_at) VALUES (?, ?, ?, ?)")
        .run(id, projectId, `The staffing catalog for ${prefix} is empty. Staffing remains enabled and has no eligible catalog selections. Check Spawn Gate settings.`, now());
    }
  })();
}
