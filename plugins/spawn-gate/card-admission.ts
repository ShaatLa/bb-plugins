import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { createActiveCardLedger } from "./active-card-ledger";
import { parseTemplate } from "./card";
import { ProcessSourceError, type ProcessSource, type ResolveProcessSource } from "./process-source";
import { StartRefusal } from "./refusal";
import { readProcessInstructions } from "./start";

type DB = ReturnType<BbPluginApi["storage"]["database"]>;
type Ledger = ReturnType<typeof createActiveCardLedger>;
type Enrollment = { enrolled: number; clonePath: string };

export function createCardEnrollment(db: DB, resolveSource: ResolveProcessSource,
  policy: (projectId: string) => { enabled: boolean; method: string; templateFile: string }) {
  db.exec(`CREATE TABLE IF NOT EXISTS card_admission_enrollment_v1 (
    project TEXT PRIMARY KEY, enrolled INTEGER NOT NULL, commit_sha TEXT NOT NULL, clone_path TEXT NOT NULL,
    template_path TEXT NOT NULL, observed_at INTEGER NOT NULL
  );`);
  const previous = db.prepare<[string], Enrollment>(
    "SELECT enrolled, clone_path AS clonePath FROM card_admission_enrollment_v1 WHERE project = ?");
  const verify = db.prepare(`INSERT INTO card_admission_enrollment_v1 VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(project) DO UPDATE SET enrolled=excluded.enrolled, commit_sha=excluded.commit_sha,
      clone_path=excluded.clone_path, template_path=excluded.template_path, observed_at=excluded.observed_at`);

  const needsPolicy = (project: string) => {
    const rules = policy(project);
    const configured = (rules.method === "card" || rules.method === "script") && !!rules.templateFile;
    return rules.enabled && (configured || previous.get(project)?.enrolled === 1);
  };

  const resolve: ResolveProcessSource = async (project, options) => {
    if (!needsPolicy(project)) return resolveSource(project, options);
    const { templateFile } = policy(project);
    let clonePath = previous.get(project)?.clonePath;
    let source: ProcessSource | null | undefined;
    try {
      source = await resolveSource(project, options);
      if (!source) throw new ProcessSourceError("source_not_configured", "No verified process source.");
      clonePath = source.clonePath;
      if (!templateFile) throw new ProcessSourceError("template_not_configured", "No configured policy template.");
      const text = await readProcessInstructions(source, templateFile, options?.signal, "templateFile")
        .catch(() => { throw new ProcessSourceError("template_unreadable", "Cannot read the policy template."); });
      const { rules } = parseTemplate(text, templateFile);
      const enrolled = rules.requireCardParentRole === true;
      verify.run(project, Number(enrolled), source.commit, clonePath, templateFile, Date.now());
      return { ...source, cardAdmissionRequired: enrolled };
    } catch (error) {
      options?.signal?.throwIfAborted();
      if (previous.get(project)?.enrolled === 0) {
        // Keep the original source requirements of legacy starts and mint.
        if (source !== undefined) return source;
        throw error;
      }
      const diagnosis = error instanceof ProcessSourceError ? error : undefined;
      const path = diagnosis?.clonePath ?? clonePath;
      const branch = diagnosis?.branch ? ` on configured branch ${diagnosis.branch}` : "";
      throw new StartRefusal("card_policy_unverified",
        `Cannot verify card admission policy (${diagnosis?.state ?? "invalid_template"}) in process clone ${path ?? "(not available)"}${branch}. Restore the configured process clone and retry.`);
    }
  };

  return {
    resolve,
    async required(project: string) {
      if (!needsPolicy(project)) return false;
      try {
        return (await resolve(project))?.cardAdmissionRequired === true;
      } catch (error) {
        // Legacy dispatch had no process-source dependency. A verified Off
        // record permits that behavior until a different policy is verified.
        if (previous.get(project)?.enrolled === 0) return false;
        throw error;
      }
    },
  };
}

type Proof = {
  digest: string; project: string; card: string; role: string; parent: string; brief: string; attempt: string; localId: string;
};

export function createCardProofs(db: DB, ledger: Ledger) {
  db.exec(`CREATE TABLE IF NOT EXISTS card_admission_proofs_v1 (
    digest TEXT PRIMARY KEY, project TEXT NOT NULL, card TEXT NOT NULL, role TEXT NOT NULL,
    parent TEXT NOT NULL, brief TEXT NOT NULL, attempt TEXT NOT NULL, local_id TEXT NOT NULL
  );`);
  const add = db.prepare("INSERT INTO card_admission_proofs_v1 VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const get = db.prepare<[string], Proof>(
    "SELECT digest, project, card, role, parent, brief, attempt, local_id AS localId FROM card_admission_proofs_v1 WHERE digest = ?");
  const remove = db.prepare<[string]>("DELETE FROM card_admission_proofs_v1 WHERE digest = ?");
  const expire = db.prepare<[number]>(`DELETE FROM card_admission_proofs_v1
    WHERE digest NOT IN (SELECT digest FROM tokens WHERE expires > ?)`);

  return {
    issue(digest: string, project: string, parent: string, brief: string, localId: string) {
      const row = ledger.get(localId);
      if (row?.phase !== "dispatching" || row.tokenDigest !== digest || row.bbProjectId !== project || row.parentThreadId !== parent) {
        throw new Error("Cannot issue proof without the bound card launch.");
      }
      add.run(digest, project, row.cardKey, row.role, parent, brief, row.attemptId, localId);
    },
    matches(digest: string, project: string, parent: string, brief: string, child: string) {
      const proof = get.get(digest);
      if (!proof || proof.digest !== digest || proof.project !== project || proof.parent !== parent || proof.brief !== brief) return false;
      const row = ledger.get(proof.localId);
      return row?.tokenDigest === digest && row.bbProjectId === project && row.parentThreadId === parent &&
        row.cardKey === proof.card && row.role === proof.role && row.attemptId === proof.attempt &&
        (row.childId === null || row.childId === child) &&
        (row.phase === "dispatching" || row.phase === "unknown" || row.phase === "child_confirmed" || row.phase === "attached");
    },
    revoke: (digest: string) => remove.run(digest),
    expire: (now: number) => expire.run(now),
  };
}
