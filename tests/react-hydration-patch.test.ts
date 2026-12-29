// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(import.meta.url);

test("the hydration fix still applies to the React bundled with the installed Next.js", async () => {
  const patch = require("../scripts/react-hydration-replay-loader.cjs") as (source: string) => string;
  const source = await readFile(join(process.cwd(), "node_modules/next/dist/compiled/react-dom/cjs/react-dom-client.production.js"), "utf8");
  const patched = patch(source);
  assert.notEqual(patched, source, "Next.js was updated: check whether its React already contains facebook/react#35494 and remove the build step");
  // Alle verwendeten Namen gibt es in dieser Datei genau einmal als Deklaration.
  for (const name of ["popToNextHostParent", "resetHooksOnUnwind"]) assert.equal(source.split(`function ${name}(`).length, 2, name);
  for (const name of ["hydrationParentFiber", "nextHydratableInstance", "isHydrating"]) assert.match(source, new RegExp(`\\b${name} = `), name);
  assert.doesNotThrow(() => new vm.Script(`(function(){${patched}\n})`));
  assert.equal(patched.replace(patched.slice(patched.indexOf("\n      var fiber = next;\n      fiber === hydrationParentFiber"), patched.indexOf("\n    default:\n      unwindInterruptedWork(current, next)")), ""), source, "nothing else changes");
});
