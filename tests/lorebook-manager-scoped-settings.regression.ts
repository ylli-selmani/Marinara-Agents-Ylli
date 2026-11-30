import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { defaultSettings } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/settings-helpers.js";
import type { LmPlacementSettings } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";

const { code } = transformSync(
  readFileSync(
    "packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/scoped-settings.ts",
    "utf8",
  ),
  { loader: "ts", format: "cjs" },
);
function load(api: Record<string, unknown>) {
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(
    (name: string) => (name === "./api" ? api : {}),
    module,
    module.exports,
  );
  return module.exports as typeof import("../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/scoped-settings.js");
}
const settings = defaultSettings();
const world = { placement: settings.placement, sheets: {} };
const compendium = (id: string, revision = 1) => ({ id, name: `World ${id}`, revision, overrides: { world } });
const transform = (placement: LmPlacementSettings) => ({ ...placement, entryGroups: {} });

async function successfulCleanup() {
  const writes: unknown[] = [];
  const { updatePlacementReferences } = load({
    fetchSettings: async () => ({ ...settings, revision: 3 }),
    saveSettingsApi: async (input: unknown) => writes.push(["global", input]),
    fetchCompendiums: async () => [compendium("a"), { id: "inherited", overrides: {} }, compendium("b", 4)],
    updateCompendiumApi: async (id: string, input: unknown) => writes.push([id, input]),
  });
  await updatePlacementReferences(transform);
  assert.deepEqual(
    writes,
    [
      ["global", { placement: transform(settings.placement), expectedRevision: 3 }],
      ["a", { overrides: { world: { ...world, placement: transform(world.placement) } }, expectedRevision: 1 }],
      ["b", { overrides: { world: { ...world, placement: transform(world.placement) } }, expectedRevision: 4 }],
    ],
    "cleanup updates global defaults and custom worlds without pinning inherited worlds",
  );
  writes.length = 0;
  await updatePlacementReferences(() => null);
  assert.equal(writes.length, 0, "an unaffected placement is never written");
}

async function retryWithFreshRevision() {
  let settingsReads = 0;
  let worldReads = 0;
  const globalRevisions: number[] = [];
  const worldRevisions: number[] = [];
  const { updatePlacementReferences } = load({
    fetchSettings: async () => ({ ...settings, revision: ++settingsReads }),
    saveSettingsApi: async ({ expectedRevision }: { expectedRevision: number }) => {
      globalRevisions.push(expectedRevision);
      if (expectedRevision === 1) throw new Error("revision conflict");
    },
    fetchCompendiums: async () => [compendium("a", ++worldReads)],
    updateCompendiumApi: async (_id: string, { expectedRevision }: { expectedRevision: number }) => {
      worldRevisions.push(expectedRevision);
      if (expectedRevision === 1) throw new Error("revision conflict");
    },
  });
  await updatePlacementReferences(transform);
  assert.deepEqual(globalRevisions, [1, 2], "global retry re-reads the current revision");
  assert.deepEqual(worldRevisions, [1, 2], "world retry re-reads the current revision");
}

async function isolateScopeFailures() {
  let globalAttempts = 0;
  const worldAttempts: string[] = [];
  const { updatePlacementReferences } = load({
    fetchSettings: async () => settings,
    saveSettingsApi: async () => {
      globalAttempts++;
      throw new Error("global unavailable");
    },
    fetchCompendiums: async () => [compendium("a"), compendium("b")],
    updateCompendiumApi: async (id: string) => {
      worldAttempts.push(id);
      if (id === "a") throw new Error("world unavailable");
    },
  });
  await assert.rejects(updatePlacementReferences(transform), (error: Error) => {
    assert.match(error.message, /Global defaults/);
    assert.match(error.message, /World a \(a\)/);
    assert.doesNotMatch(error.message, /World b/);
    return true;
  });
  assert.equal(globalAttempts, 2, "failed global writes have one bounded retry");
  assert.deepEqual(worldAttempts, ["a", "a", "b"], "failed scopes do not prevent later world cleanup");
}

async function main() {
  await successfulCleanup();
  await retryWithFreshRevision();
  await isolateScopeFailures();
  console.log("lorebook-manager-scoped-settings regression passed");
}
void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
