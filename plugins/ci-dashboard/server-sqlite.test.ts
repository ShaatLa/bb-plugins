import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const sqliteModule = /^(?:node:sqlite|better-sqlite3|bun:sqlite)(?:\/|$)/;
const skippedDirectories = new Set(["node_modules", "dist", "coverage", "test", "tests", "__tests__", "fixtures"]);

function productionSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name.startsWith(".") || skippedDirectories.has(entry.name) ? [] : productionSources(path);
    }
    const source = /\.[cm]?[jt]sx?$/.test(entry.name);
    const testOnly = /(?:\.(?:test|spec)|^test-support)\.[cm]?[jt]sx?$/.test(entry.name);
    return source && !testOnly ? [path] : [];
  });
}

test("production sources use host storage for SQLite", () => {
  const violations: string[] = [];
  for (const path of productionSources(".")) {
    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
    // A module specifier literal covers imports, re-exports, import(), and require aliases.
    function scan(node: ts.Node) {
      if (ts.isStringLiteralLike(node) && sqliteModule.test(node.text)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push(`${path}:${line + 1}: ${node.text}`);
      }
      ts.forEachChild(node, scan);
    }
    scan(source);
  }
  expect(violations).toEqual([]);
});
