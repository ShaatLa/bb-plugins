import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const MAX_ROWS = 4096;
const MAX_BYTES = 32 * 1024 * 1024;
export const CACHE_BODY_BYTES = 512 * 1024;
export const CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Stored = { generation: string; etag: string; body: string; validatedAt: number };
export type GithubHttpCache = ReturnType<typeof createGithubHttpCache>;

/** Local, expendable data. A failed read or write must not interrupt a GitHub request. */
export function createGithubHttpCache(db: Database) {
  function read(key: string): Stored | undefined {
    return db.prepare<[string], Stored>(
      "SELECT generation, etag, body, validated_at AS validatedAt FROM github_rest_cache WHERE key = ?",
    ).get(key);
  }

  return {
    load(key: string) {
      try { return read(key); } catch { return undefined; }
    },
    renew(key: string, generation: string, now: number) {
      try {
        db.prepare("UPDATE github_rest_cache SET validated_at = ?, accessed_at = ? WHERE key = ? AND generation = ?")
          .run(now, now, key, generation);
      } catch { /* The online response remains usable. */ }
    },
    replace(key: string, generation: string | undefined, pair: { etag: string; body: string } | null, now: number) {
      try {
        db.transaction(() => {
          const previous = db.prepare<[string], { generation: string }>("SELECT generation FROM github_rest_cache WHERE key = ?").get(key);
          if (previous?.generation !== generation) return;
          if (!pair) {
            db.prepare("DELETE FROM github_rest_cache WHERE key = ?").run(key);
            return;
          }
          const bytes = Buffer.byteLength(pair.body);
          if (bytes > CACHE_BODY_BYTES) return;
          db.prepare("DELETE FROM github_rest_cache WHERE validated_at < ?").run(now - CACHE_MAX_AGE);
          db.prepare(`
            INSERT INTO github_rest_cache (key, generation, etag, body, bytes, validated_at, accessed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET generation=excluded.generation, etag=excluded.etag,
              body=excluded.body, bytes=excluded.bytes, validated_at=excluded.validated_at, accessed_at=excluded.accessed_at
          `).run(key, randomUUID(), pair.etag, pair.body, bytes, now, now);
          const size = db.prepare<[], { rows: number; bytes: number }>(
            "SELECT count(*) AS rows, coalesce(sum(bytes), 0) AS bytes FROM github_rest_cache",
          ).get()!;
          if (size.rows > MAX_ROWS || size.bytes > MAX_BYTES) {
            db.prepare(`
              DELETE FROM github_rest_cache WHERE key IN (
                SELECT key FROM (
                  SELECT key, row_number() OVER newest AS row_count, sum(bytes) OVER newest AS byte_count
                  FROM github_rest_cache
                  WINDOW newest AS (ORDER BY accessed_at DESC, rowid DESC ROWS UNBOUNDED PRECEDING)
                )
                WHERE row_count > ? OR byte_count > ?
              )
            `).run(MAX_ROWS, MAX_BYTES);
          }
        })();
      } catch { /* A missing/corrupt cache never supplies a fallback response. */ }
    },
  };
}
