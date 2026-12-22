import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { BASELINE_SQL, BASELINE_VERSION } from "./baseline";
import { initializeTasksSchema, MIGRATIONS } from "./schema";

const open = (db: Database.Database) => initializeTasksSchema(db as never);
const versions = (db: Database.Database) => db.prepare("SELECT * FROM schema_version ORDER BY version").all();

describe("squashed schema", () => {
  it("pins the generated baseline; add changes as migration 143 or later", () => {
    expect(BASELINE_VERSION).toBe(142);
    expect(createHash("sha256").update(BASELINE_SQL).digest("hex")).toBe("b432a66639cfd13952abd05858e3b1a4aaf7c69ee2659567c142a08b66a82f92");
  });

  it("creates all historical version rows and seed data, and reopens without rewriting them", () => {
    const db = new Database(":memory:");
    open(db);
    const before = versions(db);
    expect(before).toHaveLength(BASELINE_VERSION + MIGRATIONS.length);
    expect(db.prepare("SELECT * FROM task_list_revision").all()).toEqual([{ id: 1, revision: 0 }]);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("auto_vacuum", { simple: true })).toBe(2);
    expect(db.pragma("journal_size_limit", { simple: true })).toBe(4194304);
    db.prepare("UPDATE task_list_revision SET revision=17 WHERE id=1").run();
    open(db);
    expect(versions(db)).toEqual(before);
    expect(db.prepare("SELECT revision FROM task_list_revision WHERE id=1").get()).toEqual({ revision: 17 });
    db.close();
  });

  it.each([1, 70, 142])("rejects a missing historical version %i without changing data", version => {
    const db = new Database(":memory:"); open(db);
    db.prepare("DELETE FROM schema_version WHERE version=?").run(version);
    db.prepare("UPDATE task_list_revision SET revision=42").run();
    const before = versions(db);
    expect(() => open(db)).toThrow("0.229.1");
    expect(versions(db)).toEqual(before);
    expect(db.prepare("SELECT revision FROM task_list_revision").get()).toEqual({revision: 42});
    db.close();
  });

  it("rejects an existing unversioned database", () => {
    const db = new Database(":memory:"); db.exec("CREATE TABLE original (value TEXT); INSERT INTO original VALUES ('keep')");
    expect(() => open(db)).toThrow("0.229.1");
    expect(db.prepare("SELECT * FROM original").all()).toEqual([{ value: "keep" }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='schema_version'").get()).toBeUndefined();
    db.close();
  });

  it("rejects an existing database containing only a view", () => {
    const db = new Database(":memory:"); db.exec("CREATE VIEW original AS SELECT 1 AS value");
    expect(() => open(db)).toThrow("0.229.1");
    expect(db.prepare("SELECT * FROM original").all()).toEqual([{ value: 1 }]);
    db.close();
  });

  it("does not mistake a similarly named user table for an internal SQLite table", () => {
    const db = new Database(":memory:"); db.exec("CREATE TABLE sqlitex (value TEXT)");
    expect(() => open(db)).toThrow("0.229.1");
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='schema_version'").get()).toBeUndefined();
    db.close();
  });

  it("rejects an inconsistent nonpositive historical version", () => {
    const db = new Database(":memory:"); open(db);
    db.prepare("INSERT INTO schema_version VALUES (0, 'invalid')").run();
    const before = versions(db);
    expect(() => open(db)).toThrow("0.229.1");
    expect(versions(db)).toEqual(before);
    db.close();
  });

  it("ignores versions newer than it knows and preserves their rows and data", () => {
    const db = new Database(":memory:"); open(db);
    db.prepare("INSERT INTO schema_version VALUES (?, 'future')").run(BASELINE_VERSION + MIGRATIONS.length + 1);
    db.exec("CREATE TABLE future_data(value TEXT); INSERT INTO future_data VALUES ('keep')");
    const before = versions(db); open(db);
    expect(versions(db)).toEqual(before);
    expect(db.prepare("SELECT * FROM future_data").all()).toEqual([{ value: "keep" }]);
    db.close();
  });

  it("applies a subsequent migration once to fresh and existing databases", () => {
    const existing = new Database(":memory:"); open(existing);
    const migrations = MIGRATIONS as Array<string | ((...args: never[]) => void)>;
    migrations.push("CREATE TABLE test_next (id INTEGER PRIMARY KEY); INSERT INTO test_next VALUES (1)");
    try {
      const fresh = new Database(":memory:");
      for (const db of [existing, fresh]) {
        open(db); open(db);
        expect(db.prepare("SELECT * FROM test_next").all()).toEqual([{id: 1}]);
        expect(versions(db)).toHaveLength(BASELINE_VERSION + MIGRATIONS.length);
      }
      fresh.close();
    } finally { migrations.pop(); existing.close(); }
  });

  it("rolls back the baseline when initialization fails", () => {
    const db = new Database(":memory:");
    const wrapper = new Proxy(db, { get(target, property) {
      if (property === "exec") return (sql: string) => { target.exec(sql); throw new Error("injected failure"); };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    expect(() => initializeTasksSchema(wrapper as never)).toThrow("injected failure");
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()).toEqual([]);
    db.close();
  });
});
