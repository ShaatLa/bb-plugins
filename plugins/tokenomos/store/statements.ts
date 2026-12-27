// Test-only: records the SQL of every statement executed between this call and `stop()`, async work included.
import type { Database, Statement } from 'better-sqlite3';
export function recordStatements(db: Database) {
  const prepare = db.prepare, sql: string[] = [];
  db.prepare = ((text: string) => {
    const statement = prepare.call(db, text) as Statement;
    for (const method of ['get', 'all', 'run'] as const) {
      const execute = statement[method].bind(statement) as (...args: unknown[]) => unknown;
      Object.assign(statement, { [method]: (...args: unknown[]) => { sql.push(text); return execute(...args); } });
    }
    return statement;
  }) as typeof db.prepare;
  return { sql, stop: () => { db.prepare = prepare; } };
}
