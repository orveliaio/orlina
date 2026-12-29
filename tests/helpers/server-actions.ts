// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import type { User } from "../../lib/db/schema";

const context = globalThis as unknown as { __testUser?: User };
/** Angemeldete Person für die nächsten Aufrufe. */
export const actAs = (user: User | undefined) => { context.__testUser = user; };

/**
 * Lädt Server Actions außerhalb von Next.js: Sitzung und Navigation sind ersetzt,
 * alles andere ist der echte Code. `modules` ordnet Namen den Dateien zu.
 */
export async function loadServerActions(modules: Record<string, string>) {
  const output = await mkdtemp(join(tmpdir(), "orlina-actions-"));
  try {
    const entry = join(output, "actions.cjs");
    await build({
      stdin: { contents: Object.entries(modules).map(([key, path]) => `export * as ${key} from ${JSON.stringify(join(process.cwd(), path))};`).join("\n"), resolveDir: process.cwd() },
      outfile: entry, platform: "node", format: "cjs", bundle: true, packages: "external", logLevel: "error",
      plugins: [{ name: "request-context", setup(builder) {
        builder.onResolve({ filter: /^@\/lib\/auth$/ }, () => ({ path: "auth", namespace: "test" }));
        builder.onResolve({ filter: /^next\/(navigation|cache)$/ }, ({ path }) => ({ path, namespace: "test" }));
        builder.onLoad({ filter: /.*/, namespace: "test" }, ({ path }) => ({ loader: "js", contents: path === "auth"
          ? 'export async function requireUser(){if(!globalThis.__testUser)throw Error("login");return globalThis.__testUser;} export async function requireAdmin(){const u=await requireUser();if(u.role!=="admin")throw Error("denied");return u;} export const getCurrentUser=requireUser,requireTemplateManager=requireUser;'
          : 'export function notFound(){throw Error("not-found")} export function redirect(){throw Error("redirect")} export function revalidatePath(){} export function unstable_rethrow(){}' }));
      } }],
    });
    const Module = createRequire(import.meta.url)("node:module");
    const loaded = new Module(entry, module);
    loaded.filename = entry; loaded.paths = module.paths;
    loaded._compile(await readFile(entry, "utf8"), entry);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { api: loaded.exports as any, close: () => rm(output, { recursive: true, force: true }) };
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}
