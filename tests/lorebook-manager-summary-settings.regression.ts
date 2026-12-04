import assert from "node:assert/strict";
import {
  DEFAULT_RECALL_SETTINGS,
  defaultSettings,
  diffRecallSettings,
  migrateLegacyRetrievalSettings,
  normalizeRecallOverrides,
  normalizeRecallSettings,
  resolveCompendiumSettings,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/settings-helpers.js";
import {
  DEFAULT_RELATED_SUMMARIES,
  normalizeRelatedSummarySettings,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/summary-settings.js";
import type {
  LmRecallSettings,
  LmRelatedSummarySettings,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";

function relatedOf(recall: Readonly<LmRecallSettings>): LmRelatedSummarySettings {
  return {
    enabled: recall.relatedSummariesEnabled,
    budgetMode: recall.relatedSummariesBudgetMode,
    budgetPercent: recall.relatedSummariesBudgetPercent,
    maxPerParent: recall.relatedSummariesMaxPerParent,
    maxChars: recall.relatedSummariesMaxChars,
    relations: [...recall.relatedSummariesRelations],
  };
}

function defaultsAndNormalization() {
  assert.deepEqual(
    relatedOf(DEFAULT_RECALL_SETTINGS),
    DEFAULT_RELATED_SUMMARIES,
    "the six flat fields carry the contract",
  );
  assert.deepEqual(normalizeRelatedSummarySettings(undefined), DEFAULT_RELATED_SUMMARIES);
  assert.deepEqual(relatedOf(defaultSettings().recall), DEFAULT_RELATED_SUMMARIES);

  const clamped = normalizeRecallSettings({
    relatedSummariesBudgetPercent: 99,
    relatedSummariesMaxPerParent: 0,
    relatedSummariesMaxChars: 5000,
  });
  assert.equal(clamped.relatedSummariesBudgetPercent, 50, "budget share stops at 50%");
  assert.equal(clamped.relatedSummariesMaxPerParent, 1, "at least one summary per parent");
  assert.equal(clamped.relatedSummariesMaxChars, 1000, "descriptions stop at 1000 characters");

  const floored = normalizeRecallSettings({
    relatedSummariesBudgetPercent: -5,
    relatedSummariesMaxPerParent: 99,
    relatedSummariesMaxChars: 10,
  });
  assert.equal(floored.relatedSummariesBudgetPercent, 0);
  assert.equal(floored.relatedSummariesMaxPerParent, 30);
  assert.equal(floored.relatedSummariesMaxChars, 40);

  const invalid = normalizeRecallSettings({
    relatedSummariesEnabled: "yes",
    relatedSummariesBudgetMode: "sometimes",
    relatedSummariesBudgetPercent: "12",
    relatedSummariesMaxPerParent: null,
    relatedSummariesMaxChars: Number.NaN,
  });
  assert.equal(invalid.relatedSummariesEnabled, false, "a non-boolean toggle follows the default");
  assert.equal(invalid.relatedSummariesBudgetMode, "reserved", "an unknown mode follows the default");
  assert.equal(invalid.relatedSummariesBudgetPercent, 15);
  assert.equal(invalid.relatedSummariesMaxPerParent, 6);
  assert.equal(invalid.relatedSummariesMaxChars, 200);

  const rounded = normalizeRecallSettings({ relatedSummariesBudgetPercent: 12.6 });
  assert.equal(rounded.relatedSummariesBudgetPercent, 13, "whole percentages");

  const unknownRelations = normalizeRecallSettings({
    relatedSummariesRelations: ["leads", "leads", "bogus", 7, "is_a", "owns", "located_in"],
  });
  assert.deepEqual(
    unknownRelations.relatedSummariesRelations,
    ["leads", "is_a"],
    "relations are deduplicated and limited to the optional ones (R1: containment always lists, owns is gone)",
  );
  assert.deepEqual(
    normalizeRecallSettings({ relatedSummariesRelations: "located_in" }).relatedSummariesRelations,
    DEFAULT_RELATED_SUMMARIES.relations,
    "a non-array follows the default",
  );
  assert.deepEqual(
    normalizeRecallSettings({ relatedSummariesRelations: [] }).relatedSummariesRelations,
    [],
    "an explicit empty list is a real choice",
  );
}

function fallbackAndOverrides() {
  const customFallback = normalizeRecallSettings({
    ...DEFAULT_RECALL_SETTINGS,
    relatedSummariesEnabled: true,
    relatedSummariesBudgetMode: "leftover",
    relatedSummariesBudgetPercent: 25,
    relatedSummariesMaxPerParent: 4,
    relatedSummariesMaxChars: 120,
    relatedSummariesRelations: ["is_a", "uses"],
  });
  const inherited = normalizeRecallSettings({ tokenBudget: 3000 }, customFallback);
  assert.equal(inherited.relatedSummariesEnabled, true, "missing fields follow the passed fallback");
  assert.equal(inherited.relatedSummariesBudgetMode, "leftover");
  assert.equal(inherited.relatedSummariesBudgetPercent, 25);
  assert.equal(inherited.relatedSummariesMaxPerParent, 4);
  assert.equal(inherited.relatedSummariesMaxChars, 120);
  assert.deepEqual(inherited.relatedSummariesRelations, ["is_a", "uses"]);
  assert.equal(inherited.tokenBudget, 3000);

  assert.deepEqual(
    normalizeRecallOverrides({ relatedSummariesEnabled: true, relatedSummariesRelations: [] }),
    { relatedSummariesEnabled: true, relatedSummariesRelations: [] },
    "only given fields become overrides, and an empty relation list survives",
  );
  assert.deepEqual(normalizeRecallOverrides({}), {});

  const changed = normalizeRecallSettings({
    ...DEFAULT_RECALL_SETTINGS,
    relatedSummariesBudgetMode: "leftover",
    relatedSummariesRelations: ["uses"],
  });
  assert.deepEqual(
    diffRecallSettings(DEFAULT_RECALL_SETTINGS, changed),
    { relatedSummariesBudgetMode: "leftover", relatedSummariesRelations: ["uses"] },
    "the diff sees each flat field",
  );

  const defaults = {
    ...defaultSettings(),
    recall: normalizeRecallSettings({
      ...DEFAULT_RECALL_SETTINGS,
      relatedSummariesEnabled: true,
      relatedSummariesMaxPerParent: 3,
    }),
  };
  const resolved = resolveCompendiumSettings(defaults, { recall: { relatedSummariesRelations: ["is_a"] } });
  assert.equal(resolved.recall.relatedSummariesEnabled, true, "unset fields inherit");
  assert.equal(resolved.recall.relatedSummariesMaxPerParent, 3);
  assert.deepEqual(resolved.recall.relatedSummariesRelations, ["is_a"], "a set field wins");
}

function legacyInheritance() {
  const legacy = migrateLegacyRetrievalSettings({
    tokenBudget: 2000,
    queryMessageCount: 2,
    maxOneHop: 6,
    maxTextHits: 9,
    respectBookBudgets: true,
    semanticEnabled: false,
    semanticThreshold: 0.15,
    stage2Gate: "instant",
    librarianConnectionId: null,
    bookTokenBudgets: { court: 500 },
  });
  assert.deepEqual(legacy.overrides, { recall: { maxTextHits: 9 } }, "old frozen values are unchanged");
  assert.deepEqual(legacy.bookTokenBudgets, { court: 500 });

  const withFlatDefaults = migrateLegacyRetrievalSettings({
    tokenBudget: 2000,
    queryMessageCount: 2,
    maxOneHop: 6,
    maxTextHits: 5,
    respectBookBudgets: true,
    semanticEnabled: false,
    semanticThreshold: 0.15,
    stage2Gate: "instant",
    librarianConnectionId: null,
    relatedSummariesEnabled: false,
    relatedSummariesBudgetMode: "reserved",
    relatedSummariesBudgetPercent: 15,
    relatedSummariesMaxPerParent: 6,
    relatedSummariesMaxChars: 200,
    relatedSummariesRelations: ["leads"],
  });
  assert.deepEqual(withFlatDefaults.overrides, {}, "new fields at their defaults inherit instead of pinning");
}

function copyIsolation() {
  const first = normalizeRecallSettings({});
  const second = normalizeRecallSettings({});
  first.relatedSummariesRelations.push("owns");
  assert.deepEqual(second.relatedSummariesRelations, DEFAULT_RELATED_SUMMARIES.relations);
  assert.deepEqual(DEFAULT_RECALL_SETTINGS.relatedSummariesRelations, DEFAULT_RELATED_SUMMARIES.relations);

  const defaults = defaultSettings();
  const resolved = resolveCompendiumSettings(defaults, {});
  resolved.recall.relatedSummariesRelations.push("uses");
  assert.deepEqual(
    defaults.recall.relatedSummariesRelations,
    DEFAULT_RELATED_SUMMARIES.relations,
    "editing a resolved copy leaves the saved defaults alone",
  );
}

function main() {
  defaultsAndNormalization();
  fallbackAndOverrides();
  legacyInheritance();
  copyIsolation();
  console.log("lorebook-manager-summary-settings regression passed");
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
