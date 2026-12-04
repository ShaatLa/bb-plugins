import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";

const sqliteModules = new Set(["node:sqlite", "better-sqlite3", "bun:sqlite"]);

function runtimeSpecifier(node: ts.Node): ts.Node | undefined {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (clause?.isTypeOnly) return;
    if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      const imports = clause.namedBindings.elements;
      if (imports.length && imports.every(binding => binding.isTypeOnly)) return;
    }
    return node.moduleSpecifier;
  }
  if (ts.isExportDeclaration(node)) {
    const clause = node.exportClause;
    if (node.isTypeOnly || (clause && ts.isNamedExports(clause) &&
      clause.elements.length && clause.elements.every(binding => binding.isTypeOnly))) return;
    return node.moduleSpecifier;
  }
  if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
    return node.moduleReference.expression;
  }
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
    return node.arguments[0];
  }
}

test("Spawn Gate uses host-owned SQLite instead of importing a second driver", () => {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const sources = ts.sys.readDirectory(root, [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"], [
    "**/node_modules/**", "**/dist/**", "**/*.test.*",
  ]);
  expect(sources.map(path => relative(root, path))).toContain("server.ts");
  const violations: string[] = [];
  for (const path of sources) {
    const source = ts.createSourceFile(path, ts.sys.readFile(path)!, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      const specifier = runtimeSpecifier(node);
      if (specifier && ts.isStringLiteralLike(specifier) && sqliteModules.has(specifier.text)) {
        const { line } = source.getLineAndCharacterOfPosition(specifier.getStart(source));
        violations.push(`${relative(root, path)}:${line + 1} imports ${specifier.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(violations).toEqual([]);
});
