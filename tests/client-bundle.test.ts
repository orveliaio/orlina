// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Browsercode darf keine großen Server-Bibliotheken mitziehen: Ein einziger Import aus einem
// Modul mit Prüfschemas schickte zod (rund 27 kB komprimiert) an jede Board- und Kartenseite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import ts from "typescript";

const FORBIDDEN = ["zod", "fast-xml-parser", "drizzle-orm", "pg", "pdf-lib", "node-forge", "sharp"];
const sources = ["app", "components", "lib"].flatMap((root) => (readdirSync(root, { recursive: true }) as string[]).map((file) => join(root, file))).filter((file) => /\.tsx?$/.test(file));

function directive(file: ts.SourceFile): string | null {
  const [first] = file.statements;
  return first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) ? first.expression.text : null;
}

/** Importziele, die nach dem Übersetzen übrig bleiben (ohne reine Typimporte). */
function runtimeImports(file: ts.SourceFile): string[] {
  return file.statements.flatMap((statement) => {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause, bindings = clause?.namedBindings;
      if (clause?.isTypeOnly) return [];
      if (clause && !clause.name && bindings && ts.isNamedImports(bindings) && bindings.elements.length && bindings.elements.every((element) => element.isTypeOnly)) return [];
      return [(statement.moduleSpecifier as ts.StringLiteral).text];
    }
    return ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.moduleSpecifier ? [(statement.moduleSpecifier as ts.StringLiteral).text] : [];
  });
}

function resolve(from: string, target: string): string | null {
  if (!target.startsWith("@/") && !target.startsWith(".")) return null;
  const base = target.startsWith("@/") ? target.slice(2) : normalize(join(dirname(from), target));
  return ["", ".ts", ".tsx", "/index.ts", "/index.tsx"].map((end) => base + end).find((path) => existsSync(path) && statSync(path).isFile()) ?? null;
}

test("Browsercode zieht keine Server-Bibliotheken mit", () => {
  const parsed = new Map(sources.map((path) => [path, ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, false, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)]));
  const queue = [...parsed].filter(([, file]) => directive(file) === "use client").map(([path]) => ({ path, trail: [path] }));
  assert.ok(queue.length > 50, "Client-Komponenten gefunden");
  const seen = new Set<string>(), found: string[] = [];
  for (let next = queue.shift(); next; next = queue.shift()) {
    const file = parsed.get(next.path);
    // Server Actions werden im Browser nur zu Verweisen.
    if (seen.has(next.path) || !file || directive(file) === "use server") continue;
    seen.add(next.path);
    for (const target of runtimeImports(file)) {
      const path = resolve(next.path, target);
      if (path) queue.push({ path, trail: [...next.trail, path] });
      else if (FORBIDDEN.some((name) => target === name || target.startsWith(`${name}/`))) found.push([...next.trail, target].join(" → "));
    }
  }
  assert.deepEqual(found, []);
});
