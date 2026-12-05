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
    budgetMode: recall.relatedSummariesBudgetMode,
    budgetPercent: recall.relatedSummariesBudgetPercent,
    namesBudgetPercent: recall.relatedSummariesNamesBudgetPercent,
    maxPerParent: recall.relatedSummariesMaxPerParent,
    maxPerPulledParent: recall.relatedSummariesMaxPerPulledParent,
    maxChars: recall.relatedSummariesMaxChars,
    optionalRelations: [...recall.relatedSummariesOptionalRelations],
  };
}

function defaultsAndNormalization() {
  assert.deepEqual(
    relatedOf(DEFAULT_RECALL_SETTINGS),
    DEFAULT_RELATED_SUMMARIES,
    "the seven flat fields carry the contract",
  );
  assert.deepEqual(normalizeRelatedSummarySettings(undefined), DEFAULT_RELATED_SUMMARIES);
  assert.deepEqual(relatedOf(defaultSettings().recall), DEFAULT_RELATED_SUMMARIES);

  const clamped = normalizeRecallSettings({
    relatedSummariesBudgetPercent: 99,
    relatedSummariesMaxPerParent: 0,
    relatedSummariesMaxPerPulledParent: 0,
    relatedSummariesMaxChars: 5000,
  });
  assert.equal(clamped.relatedSummariesMaxPerPulledParent, 0, "0 lines under pulled parents is a real choice");
  assert.equal(clamped.relatedSummariesBudgetPercent, 50, "budget share stops at 50%");
  assert.equal(clamped.relatedSummariesMaxPerParent, 1, "at least one summary per parent");
  assert.equal(clamped.relatedSummariesMaxChars, 1000, "descriptions stop at 1000 characters");

  const floored = normalizeRecallSettings({
    relatedSummariesBudgetPercent: -5,
    relatedSummariesMaxPerParent: 99,
    relatedSummariesMaxPerPulledParent: 99,
    relatedSummariesMaxChars: 10,
  });
  assert.equal(floored.relatedSummariesMaxPerPulledParent, 30);
  assert.equal(floored.relatedSummariesBudgetPercent, 0);
  assert.equal(floored.relatedSummariesMaxPerParent, 30);
  assert.equal(floored.relatedSummariesMaxChars, 40);

  const invalid = normalizeRecallSettings({
    relatedSummariesEnabled: "yes",
    relatedSummariesBudgetMode: "sometimes",
    relatedSummariesBudgetPercent: "12",
    relatedSummariesMaxPerParent: null,
    relatedSummariesMaxPerPulledParent: "lots",
    relatedSummariesMaxChars: Number.NaN,
  });
  assert.equal("relatedSummariesEnabled" in invalid, false, "the pre-R1 toggle drops on read");
  assert.equal(invalid.relatedSummariesMaxPerPulledParent, 3, "Max per pulled parent defaults to 3");
  assert.equal(invalid.relatedSummariesBudgetMode, "reserved", "an unknown mode follows the default");
  assert.equal(invalid.relatedSummariesBudgetPercent, 15);
  assert.equal(invalid.relatedSummariesMaxPerParent, 6);
  assert.equal(invalid.relatedSummariesMaxChars, 200);

  // R3: the names' own share, 10% by default, 0–50%; a value saved before R3 has none and reads the default.
  assert.equal(DEFAULT_RECALL_SETTINGS.relatedSummariesNamesBudgetPercent, 10);
  assert.equal(
    normalizeRecallSettings({ relatedSummariesNamesBudgetPercent: 80 }).relatedSummariesNamesBudgetPercent,
    50,
  );
  assert.equal(
    normalizeRecallSettings({ relatedSummariesNamesBudgetPercent: -1 }).relatedSummariesNamesBudgetPercent,
    0,
  );
  assert.equal(
    normalizeRecallSettings({ relatedSummariesNamesBudgetPercent: "x" }).relatedSummariesNamesBudgetPercent,
    10,
  );
  assert.equal(
    normalizeRecallSettings({ relatedSummariesBudgetPercent: 20 }).relatedSummariesNamesBudgetPercent,
    10,
    "a pre-R3 value takes the default, no migration",
  );
  assert.equal(normalizeRecallSettings({ relatedSummariesNamesBudgetPercent: 0 }).relatedSummariesBudgetPercent, 15);

  const rounded = normalizeRecallSettings({ relatedSummariesBudgetPercent: 12.6 });
  assert.equal(rounded.relatedSummariesBudgetPercent, 13, "whole percentages");

  const unknownRelations = normalizeRecallSettings({
    relatedSummariesOptionalRelations: ["leads", "leads", "bogus", 7, "is_a", "owns", "located_in"],
  });
  assert.deepEqual(
    unknownRelations.relatedSummariesOptionalRelations,
    ["leads", "is_a"],
    "relations are deduplicated and limited to the optional ones (R1: containment always lists, owns is gone)",
  );
  assert.deepEqual(
    normalizeRecallSettings({ relatedSummariesOptionalRelations: "located_in" }).relatedSummariesOptionalRelations,
    DEFAULT_RELATED_SUMMARIES.optionalRelations,
    "a non-array follows the default",
  );
  assert.deepEqual(
    normalizeRecallSettings({ relatedSummariesOptionalRelations: [] }).relatedSummariesOptionalRelations,
    [],
    "an explicit empty list is a real choice",
  );
  const preR1 = normalizeRecallSettings({ relatedSummariesRelations: ["is_a"] });
  assert.deepEqual(preR1.relatedSummariesOptionalRelations, ["leads"], "the pre-R1 list drops on read: Leads again");
  assert.equal("relatedSummariesRelations" in preR1, false);
}

function fallbackAndOverrides() {
  const customFallback = normalizeRecallSettings({
    ...DEFAULT_RECALL_SETTINGS,
    relatedSummariesBudgetMode: "leftover",
    relatedSummariesBudgetPercent: 25,
    relatedSummariesNamesBudgetPercent: 5,
    relatedSummariesMaxPerParent: 4,
    relatedSummariesMaxPerPulledParent: 1,
    relatedSummariesMaxChars: 120,
    relatedSummariesOptionalRelations: ["is_a", "uses"],
  });
  const inherited = normalizeRecallSettings({ tokenBudget: 3000 }, customFallback);
  assert.equal(inherited.relatedSummariesMaxPerPulledParent, 1, "missing fields follow the passed fallback");
  assert.equal(inherited.relatedSummariesBudgetMode, "leftover");
  assert.equal(inherited.relatedSummariesBudgetPercent, 25);
  assert.equal(inherited.relatedSummariesNamesBudgetPercent, 5);
  assert.equal(inherited.relatedSummariesMaxPerParent, 4);
  assert.equal(inherited.relatedSummariesMaxChars, 120);
  assert.deepEqual(inherited.relatedSummariesOptionalRelations, ["is_a", "uses"]);
  assert.equal(inherited.tokenBudget, 3000);

  assert.deepEqual(
    normalizeRecallOverrides({ relatedSummariesOptionalRelations: [] }),
    { relatedSummariesOptionalRelations: [] },
    "only given fields become overrides, and an empty relation list survives",
  );
  assert.deepEqual(
    normalizeRecallOverrides({ relatedSummariesEnabled: false, relatedSummariesRelations: ["is_a"] }),
    {},
    "a Compendium's pre-R1 toggle and list overrides drop on read",
  );
  assert.deepEqual(normalizeRecallOverrides({}), {});

  const changed = normalizeRecallSettings({
    ...DEFAULT_RECALL_SETTINGS,
    relatedSummariesBudgetMode: "leftover",
    relatedSummariesOptionalRelations: ["uses"],
  });
  assert.deepEqual(
    diffRecallSettings(DEFAULT_RECALL_SETTINGS, changed),
    { relatedSummariesBudgetMode: "leftover", relatedSummariesOptionalRelations: ["uses"] },
    "the diff sees each flat field",
  );

  const defaults = {
    ...defaultSettings(),
    recall: normalizeRecallSettings({
      ...DEFAULT_RECALL_SETTINGS,
      relatedSummariesMaxPerPulledParent: 5,
      relatedSummariesMaxPerParent: 3,
    }),
  };
  const resolved = resolveCompendiumSettings(defaults, { recall: { relatedSummariesOptionalRelations: ["is_a"] } });
  assert.equal(resolved.recall.relatedSummariesMaxPerPulledParent, 5, "unset fields inherit");
  assert.equal(resolved.recall.relatedSummariesMaxPerParent, 3);
  assert.deepEqual(resolved.recall.relatedSummariesOptionalRelations, ["is_a"], "a set field wins");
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
    relatedSummariesRelations: ["is_a"],
    relatedSummariesBudgetMode: "reserved",
    relatedSummariesBudgetPercent: 15,
    relatedSummariesMaxPerParent: 6,
    relatedSummariesMaxPerPulledParent: 3,
    relatedSummariesMaxChars: 200,
    relatedSummariesOptionalRelations: ["leads"],
  });
  assert.deepEqual(withFlatDefaults.overrides, {}, "new fields at their defaults inherit instead of pinning");
}

function copyIsolation() {
  const first = normalizeRecallSettings({});
  const second = normalizeRecallSettings({});
  first.relatedSummariesOptionalRelations.push("owns");
  assert.deepEqual(second.relatedSummariesOptionalRelations, DEFAULT_RELATED_SUMMARIES.optionalRelations);
  assert.deepEqual(
    DEFAULT_RECALL_SETTINGS.relatedSummariesOptionalRelations,
    DEFAULT_RELATED_SUMMARIES.optionalRelations,
  );

  const defaults = defaultSettings();
  const resolved = resolveCompendiumSettings(defaults, {});
  resolved.recall.relatedSummariesOptionalRelations.push("uses");
  assert.deepEqual(
    defaults.recall.relatedSummariesOptionalRelations,
    DEFAULT_RELATED_SUMMARIES.optionalRelations,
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
