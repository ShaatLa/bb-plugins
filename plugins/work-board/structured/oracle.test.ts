import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TaskQuestion } from "../shared/contract";
import { captureOracle } from "./oracle";
import { ORACLE_OPINION_INSTRUCTIONS } from "./oracle-batch";

describe("Oracle v1", () => {
  it("locks the full transport text", () => {
    const db = { prepare: (sql: string) => ({ run: () => {}, get: () => sql.includes("FROM tasks")
      ? { id: "example-card-id", key: "EXA-1", title: "Choose a layout", trackerId: "example-tracker" }
      : { bb_project_id: "proj_example", thread_id: "thr_example", mode: "test" } }) } as unknown as ReturnType<BbPluginApi["storage"]["database"]>;
    const question = { kind: "decision", taskId: "example-card-id", id: "example-question-id", revision: 2, askedByThread: "thr_example", prompt: "Which layout should we use?", steps: ["Open the preview."], mode: "single", allowOther: true, options: [{ id: "option-a", label: "Compact", recommended: true }, { id: "option-b", label: "Spacious" }] } as TaskQuestion;
    expect(captureOracle(db, question)?.text).toBe('[bb message from plugin:work-board]\n\n[work-board:oracle-question:v1]\n{"cardId":"example-card-id","cardKey":"EXA-1","cardTitle":"Choose a layout","questionId":"example-question-id","revision":2,"askedByThread":"thr_example","mode":"test","prompt":"Which layout should we use?","steps":["Open the preview."],"selectionMode":"single","allowOther":true,"options":[{"id":"option-a","label":"Compact","recommended":true},{"id":"option-b","label":"Spacious","recommended":false}],"answerInstructions":' + JSON.stringify(ORACLE_OPINION_INSTRUCTIONS) + '}');
  });
  it("logs capture failure identifiers without question content", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const db = { prepare: () => { throw new Error("private database details"); } } as unknown as ReturnType<BbPluginApi["storage"]["database"]>;
      const question = { kind: "decision", id: "example-question-id", prompt: "Private question" } as TaskQuestion;
      expect(captureOracle(db, question)).toBeUndefined();
      expect(warn).toHaveBeenCalledWith("oracle_capture_failed question=example-question-id");
    } finally { warn.mockRestore(); }
  });
});
