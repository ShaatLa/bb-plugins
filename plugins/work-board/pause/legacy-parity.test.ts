import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore } from "../api";
import { endPauses, setPauseMode, startManualPause, startSignalPause } from "./store";

/** The pause state, the pause log and the system comments after the transitions below, as the release before the comment stop recorded them. */
const LEGACY = {
  steps: [
    {"pauses": [{"source": "auto", "signal": "background", "thread_id": "thr_example", "reason": "background work in thr_example", "applied": 1, "has_until": 1}], "latches": []},
    {"ended": 1},
    {"pauses": [], "latches": [{"thread_id": "thr_example", "release_on": "idle"}]},
    {"pauses": [{"source": "auto", "signal": "background", "thread_id": "thr_example", "reason": "background work in thr_example", "applied": 1, "has_until": 1}], "latches": [{"thread_id": "thr_example", "release_on": "idle"}]},
    {"ended": 1},
    {"pauses": [], "latches": [{"thread_id": "thr_example", "release_on": "idle"}]},
    {"pauses": [{"source": "auto", "signal": "background", "thread_id": "thr_example", "reason": "background work in thr_example", "applied": 1, "has_until": 1}], "latches": [{"thread_id": "thr_example", "release_on": "idle"}]},
    {"ended": 1},
    {"pauses": [], "latches": [{"thread_id": "thr_example", "release_on": "cleared"}]},
    {"pauses": [{"source": "auto", "signal": "background", "thread_id": "thr_example", "reason": "background work in thr_example", "applied": 1, "has_until": 1}], "latches": [{"thread_id": "thr_example", "release_on": "cleared"}]},
    {"ended": 1},
    {"pauses": [], "latches": [{"thread_id": "thr_example", "release_on": "cleared"}]},
    {"pauses": [{"source": "auto", "signal": "owner_question", "thread_id": "owner", "reason": "waiting for the owner", "applied": 1, "has_until": 0}], "latches": [{"thread_id": "thr_example", "release_on": "cleared"}]},
    {"ended": 1},
    {"pauses": [], "latches": [{"thread_id": "thr_example", "release_on": "cleared"}]},
    {"pauses": [{"source": "auto", "signal": "held", "thread_id": "thr_example", "reason": "held by a dependency", "applied": 0, "has_until": 0}], "latches": [{"thread_id": "thr_example", "release_on": "cleared"}]},
    {"ended": 1},
    {"pauses": [], "latches": [{"thread_id": "thr_example", "release_on": "cleared"}]},
    {"pauses": [{"source": "auto", "signal": "background", "thread_id": "thr_example", "reason": "background work in thr_example", "applied": 1, "has_until": 1}], "latches": [{"thread_id": "thr_example", "release_on": "cleared"}]},
    {"pauses": [], "latches": []},
    {"pauses": [{"source": "manual", "signal": "manual", "thread_id": "thr_example", "reason": "Manual wait", "applied": 1, "has_until": 1}], "latches": []},
    {"ended": 1},
    {"pauses": [], "latches": []},
  ],
  log: [
    {"event": "start", "source": "auto", "signal": "background", "end_reason": null, "thread_id": "thr_example", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "background work in thr_example", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "end", "source": "auto", "signal": "background", "end_reason": "turn_started", "thread_id": "thr_example", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "background work in thr_example", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "start", "source": "auto", "signal": "background", "end_reason": null, "thread_id": "thr_example", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "background work in thr_example", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "end", "source": "auto", "signal": "background", "end_reason": "status_change", "thread_id": "owner", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "background work in thr_example", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "start", "source": "auto", "signal": "background", "end_reason": null, "thread_id": "thr_example", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "background work in thr_example", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "end", "source": "auto", "signal": "background", "end_reason": "expired", "thread_id": "system", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "background work in thr_example", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "start", "source": "auto", "signal": "background", "end_reason": null, "thread_id": "thr_example", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "background work in thr_example", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "end", "source": "auto", "signal": "background", "end_reason": "takeover", "thread_id": "thr_other", "previous_threads": "[\"thr_example\"]", "arm": "auto", "applied": 1, "has_until": 1, "detail": "background work in thr_example", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "start", "source": "auto", "signal": "owner_question", "end_reason": null, "thread_id": "owner", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 0, "detail": "waiting for the owner", "signal_thread_id": "owner", "has_started": 0, "has_coverage": 0},
    {"event": "end", "source": "auto", "signal": "owner_question", "end_reason": "signal_cleared", "thread_id": "system", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 0, "detail": "waiting for the owner", "signal_thread_id": "owner", "has_started": 0, "has_coverage": 0},
    {"event": "start", "source": "auto", "signal": "held", "end_reason": null, "thread_id": "thr_example", "previous_threads": null, "arm": "auto", "applied": 0, "has_until": 0, "detail": "held by a dependency", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "end", "source": "auto", "signal": "held", "end_reason": "signal_cleared", "thread_id": "system", "previous_threads": null, "arm": "auto", "applied": 0, "has_until": 0, "detail": "held by a dependency", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "start", "source": "auto", "signal": "background", "end_reason": null, "thread_id": "thr_example", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "background work in thr_example", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "end", "source": "auto", "signal": "background", "end_reason": "mode_change", "thread_id": "owner", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "background work in thr_example", "signal_thread_id": "thr_example", "has_started": 0, "has_coverage": 0},
    {"event": "mode", "source": null, "signal": null, "end_reason": null, "thread_id": null, "previous_threads": null, "arm": null, "applied": null, "has_until": 0, "detail": "{\"previous\":\"off\",\"mode\":\"on\"}", "signal_thread_id": null, "has_started": 0, "has_coverage": 0},
    {"event": "start", "source": "manual", "signal": "manual", "end_reason": null, "thread_id": "thr_example", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "Manual wait", "signal_thread_id": null, "has_started": 0, "has_coverage": 1},
    {"event": "end", "source": "manual", "signal": "manual", "end_reason": "replaced", "thread_id": "thr_example", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "Manual wait", "signal_thread_id": "thr_example", "has_started": 1, "has_coverage": 1},
    {"event": "start", "source": "manual", "signal": "manual", "end_reason": null, "thread_id": "thr_example", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "Manual wait", "signal_thread_id": null, "has_started": 0, "has_coverage": 1},
    {"event": "end", "source": "manual", "signal": "manual", "end_reason": "resume", "thread_id": "owner", "previous_threads": null, "arm": "auto", "applied": 1, "has_until": 1, "detail": "Manual wait", "signal_thread_id": "thr_example", "has_started": 1, "has_coverage": 1},
  ],
  comments: [
    "Paused automatically: background work in thr_example, until <t>",
    "Resumed: turn started by thr_example (pause: background work in thr_example)",
    "Paused automatically: background work in thr_example, until <t>",
    "Resumed: status change by owner (pause: background work in thr_example)",
    "Paused automatically: background work in thr_example, until <t>",
    "Resumed: expired by system (pause: background work in thr_example)",
    "Paused automatically: background work in thr_example, until <t>",
    "Resumed: takeover by thr_other (pause: background work in thr_example)",
    "Paused automatically: waiting for the owner",
    "Resumed: signal cleared by system (pause: waiting for the owner)",
    "Paused automatically: background work in thr_example, until <t>",
    "Resumed: mode change by owner (pause: background work in thr_example)",
    "Paused by thr_example: Manual wait, until <t>",
    "Resumed: replaced by thr_example (pause: Manual wait)",
    "Paused by thr_example: Manual wait, until <t>",
    "Resumed: resume by owner (pause: Manual wait)",
  ],
};

const time = (value: unknown) => (typeof value === "string" ? value.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<t>") : value);

it("changes nothing but the automatic comments in the pause state and the pause log", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const db = bb.storage.database();
  const state = () => ({
    pauses: db.prepare("SELECT source,signal,thread_id,reason,applied,until IS NOT NULL AS has_until FROM task_pauses WHERE task_id=? ORDER BY signal,thread_id").all(task.id),
    latches: db.prepare("SELECT thread_id,release_on FROM pause_latches WHERE task_id=? ORDER BY thread_id").all(task.id),
  });
  const steps: unknown[] = [];
  const end = (reason: Parameters<typeof endPauses>[2], actor: string, filter?: Parameters<typeof endPauses>[4]) => { steps.push({ ended: db.transaction(() => endPauses(db, task.id, reason, actor, filter))() }); steps.push(state()); };
  const start = (signal: Parameters<typeof startSignalPause>[2], thread: string, reason: string, applied: boolean) => { startSignalPause(db, task.id, signal, thread, reason, applied); steps.push(state()); };

  start("background", "thr_example", "background work in thr_example", true);
  end("turn_started", "thr_example");
  start("background", "thr_example", "background work in thr_example", true);
  end("status_change", "owner");
  start("background", "thr_example", "background work in thr_example", true);
  end("expired", "system", { signal: "background", threadId: "thr_example" });
  start("background", "thr_example", "background work in thr_example", true);
  end("takeover", "thr_other");
  start("owner_question", "owner", "waiting for the owner", true);
  end("signal_cleared", "system", { signal: "owner_question" });
  start("held", "thr_example", "held by a dependency", false);
  end("signal_cleared", "system", { signal: "held" });
  start("background", "thr_example", "background work in thr_example", true);
  setPauseMode(db, project.id, "on");
  steps.push(state());
  startManualPause(db, task.id, "Manual wait", 3_600_000, "thr_example");
  steps.push(state());
  startManualPause(db, task.id, "Manual wait", 7_200_000, "thr_example");
  end("resume", "owner");

  const log = db.prepare("SELECT event,source,signal,end_reason,thread_id,previous_threads,arm,applied,until IS NOT NULL AS has_until,detail,signal_thread_id,pause_started_at IS NOT NULL AS has_started,coverage_started_at IS NOT NULL AS has_coverage FROM pause_log ORDER BY id").all();
  const comments = store.tasks.listComments(task.id).filter(comment => comment.kind === "system").map(comment => time(comment.body));
  expect(JSON.parse(JSON.stringify(steps))).toEqual(LEGACY.steps);
  expect(JSON.parse(JSON.stringify(log))).toEqual(LEGACY.log);
  // Only the comments of automatic starts and ends are gone; every manual one is still there, in order.
  expect(comments).toEqual(LEGACY.comments.filter(body => /^Paused by /.test(body) || /\(pause: Manual wait\)$/.test(body)));
  expect(comments.length).toBeGreaterThan(0);
  expect(LEGACY.comments.length).toBeGreaterThan(comments.length);
  await harness.dispose();
});
