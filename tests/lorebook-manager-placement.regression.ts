import assert from "node:assert/strict";
import {
  applyEntryHeading,
  CATEGORY_ICON_KEYS,
  computeGroupFrames,
  defaultWrapTagForGroup,
  isPlacementGroupFramed,
  placementGroupColor,
  PLACEMENT_GROUP_COLORS,
  normalizePlacementSettings,
  planLorebookPlacement,
  remapPlacementEntryId,
  resolveEntryPlacementGroup,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/placement.js";
import {
  normalizeSheetOverrides,
  sheetFields,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/sheets.js";
import {
  compareMutexCandidates,
  estimateEntryTokens,
  simulateLorebookRetrieval,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/retrieval.js";
import type {
  LmEntryNode,
  LmGraphPayload,
  LmRetrievalActivatedItem,
  LmRetrievalInput,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";
import { configureLorebookManagerRuntime } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import {
  findTagOption,
  tagOptions,
} from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/tag-options.js";
import {
  resetGateVerdicts,
  runStage2Gate,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/stage2-gate.js";

const entry = (id: string, patch: Partial<LmEntryNode> = {}): LmEntryNode => ({
  nodeType: "lore",
  ref: `lore:${id}`,
  id,
  lorebookId: "book",
  lorebookName: "Book",
  lorebookCategory: "world",
  name: id,
  description: "",
  content: "A short body.",
  keys: ["power"],
  secondaryKeys: [],
  tag: "ability",
  family: "ability",
  secondaryFamilies: [],
  inferredFamily: null,
  enabled: true,
  constant: false,
  locked: false,
  characterFilterMode: "any",
  characterFilterIds: [],
  relationships: {},
  ...patch,
});
const item = (entry: LmEntryNode, patch: Partial<LmRetrievalActivatedItem> = {}): LmRetrievalActivatedItem => ({
  entry,
  tier: entry.constant ? "constant" : "direct",
  score: 10,
  tokens: estimateEntryTokens(entry),
  reasons: [{ kind: entry.constant ? "constant" : "keyword", detail: "match", score: 10 }],
  viaRefs: [],
  ...patch,
});
const input: LmRetrievalInput = {
  queryText: "power",
  activeCharacterIds: [],
  tokenBudget: 1000,
  maxOneHop: 6,
  maxTextHits: 0,
};
const retrieve = (entries: LmEntryNode[], overrides: Partial<LmRetrievalInput> = {}) => {
  const payload: LmGraphPayload = {
    lorebooks: [],
    nodes: entries,
    explicitEdges: [],
    mentionEdges: [],
    danglingRelationshipCount: 0,
  };
  return simulateLorebookRetrieval(payload, { ...input, ...overrides });
};

assert.equal(applyEntryHeading("Name", "Body", "never"), "Body");
assert.equal(applyEntryHeading(" ", "Body", "always"), "Body");
assert.equal(applyEntryHeading("Name", "Body", "when_missing"), "<Name>:\nBody");
for (const heading of ["<name>", "NAME:", "# Name", "## name", "  Name: body"])
  assert.equal(applyEntryHeading("Name", heading, "when_missing"), heading);
assert.equal(applyEntryHeading("Name", "# Name\nBody", "always"), "<Name>:\n# Name\nBody");
assert.equal(
  applyEntryHeading("Name", "\n{{#if state}}\nBody\n{{/if}}", "always"),
  "\n{{#if state}}\n<Name>:\nBody\n{{/if}}",
);
const guard = "{{#if state}}\n{{// author note}}\n";
assert.equal(applyEntryHeading("Name", guard + "Body\n{{/if}}", "when_missing"), guard + "<Name>:\nBody\n{{/if}}");
assert.equal(applyEntryHeading("Name", guard + "# NAME\n{{/if}}", "when_missing"), guard + "# NAME\n{{/if}}");
assert.equal(applyEntryHeading("Name", guard + "Name:\n{{/if}}", "always"), guard + "<Name>:\nName:\n{{/if}}");
assert.equal(applyEntryHeading("A+B", "A+B: body", "when_missing"), "A+B: body");

const grouped = normalizePlacementSettings({
  groups: [{ id: "Party", label: "Party", color: " #10B981 " }],
  entryGroups: { " assigned ": " party ", orphan: "removed", empty: "", " ": "Party" },
});
assert.deepEqual(grouped.entryGroups, { assigned: "Party" });
assert.equal(grouped.groups[0]!.color, "#10B981");
assert.equal(placementGroupColor(grouped.groups[0]!, 0), "#10B981");
assert.equal(placementGroupColor({ ...grouped.groups[0]!, color: "invalid" }, 2), PLACEMENT_GROUP_COLORS[2]);
assert.ok(!("color" in normalizePlacementSettings({ groups: [{ id: "invalid", color: "#abc" }] }).groups[0]!));
assert.ok(
  !(
    "entryGroups" in normalizePlacementSettings({ ...grouped, groups: grouped.groups.filter((g) => g.id !== "Party") })
  ),
);
assert.deepEqual(normalizePlacementSettings({ entryGroups: {} }), normalizePlacementSettings(undefined));
assert.deepEqual(normalizePlacementSettings(grouped), grouped, "normalization is idempotent");
for (const extra of [
  { tag: "ability", outletName: "location" },
  { tag: "", family: "lore" as const },
  { position: 7, outletName: "native" },
]) {
  const assigned = entry("assigned", extra);
  const before = structuredClone(assigned);
  assert.equal(resolveEntryPlacementGroup(assigned, grouped).id, "Party");
  assert.deepEqual(assigned, before, "assignment resolution never edits the Engine entry");
  assert.equal(planLorebookPlacement([item(assigned)], grouped).items[0]!.group!.id, "Party");
}
const plainPlacement = normalizePlacementSettings(undefined);
assert.deepEqual(
  Object.fromEntries(plainPlacement.groups.map((g) => [g.id, g.wrapTag])),
  {
    character: "characters",
    location: "locations",
    faction: "factions",
    item: "items",
    creature: "creatures",
    species: "species",
    ability: "abilities",
    quest: "quests",
    lore: "lore",
  },
  "built-in placement groups default to plural XML wrapper tags",
);
assert.equal(defaultWrapTagForGroup("tag:Relationships!!", "Relationships"), "relationships");
assert.equal(
  normalizePlacementSettings({ groups: [{ id: "character", wrapTag: "" }] }).groups.find((g) => g.id === "character")
    ?.wrapTag,
  "",
  "explicit empty wrapTag clears default wrapper opt-out",
);
assert.equal(
  normalizePlacementSettings({ groups: [{ id: "custom-1", outletName: "Memory Fragments" }] }).groups.find(
    (g) => g.id === "custom-1",
  )?.wrapTag,
  "memory_fragments",
);
assert.equal(
  planLorebookPlacement([item(entry("assigned", { outletName: "native" }))], grouped, ["native"]).contributions[0]!
    .position,
  "before",
  "an assignment overrides the old entry outlet without changing the entry",
);
assert.equal(
  planLorebookPlacement([item(entry("assigned", { outletName: "native" }))], grouped, ["Party"]).contributions[0]!
    .outletName,
  "Party",
);
const family = plainPlacement.groups.find((g) => g.id === "ability")!;
assert.equal(isPlacementGroupFramed(family, plainPlacement), false);
assert.equal(
  isPlacementGroupFramed({ ...family, color: "#10b981" }, plainPlacement),
  false,
  "category color no longer auto-enables graph frames",
);
assert.equal(isPlacementGroupFramed({ ...family, custom: true, showFrame: false }, plainPlacement), false);
for (const patch of [{ custom: true }, { showFrame: true }, { id: "outlet:abilities" }])
  assert.equal(isPlacementGroupFramed({ ...family, ...patch }, plainPlacement), true);
for (const patch of [{ slot: "after" as const }, { slot: "outlet_only" as const }])
  assert.equal(
    isPlacementGroupFramed({ ...family, ...patch }, plainPlacement),
    false,
    "slot moves do not auto-frame built-in categories",
  );

const styled = normalizePlacementSettings({
  groups: [
    { id: "character", label: "Cast", icon: CATEGORY_ICON_KEYS[10], color: "#f43f5e", showFrame: false },
    { id: "lore", icon: "not-a-real-icon" },
  ],
});
assert.equal(styled.groups.find((g) => g.id === "character")?.icon, "heart");
assert.equal(styled.groups.find((g) => g.id === "character")?.showFrame, false);
assert.equal(styled.groups.find((g) => g.id === "lore")?.icon, undefined);

const customSheets = normalizeSheetOverrides({
  Relationships: [" Bond ", "bond", "Trust"],
  lore: ["Ignored"],
});
assert.deepEqual(customSheets, { relationships: ["Bond", "Trust"] });
assert.deepEqual(sheetFields("relationships", customSheets), ["Bond", "Trust"]);
assert.deepEqual(sheetFields("lore", customSheets), []);
const remappedPlacement = remapPlacementEntryId(
  normalizePlacementSettings({
    groups: [{ id: "party", label: "Party", custom: true, masterEntryId: "assigned" }],
    entryGroups: { assigned: "party" },
  }),
  "assigned",
  "moved-id",
);
assert.equal(remappedPlacement?.entryGroups?.["moved-id"], "party");
assert.equal(remappedPlacement?.entryGroups?.assigned, undefined);
assert.equal(remappedPlacement?.groups.find((g) => g.id === "party")?.masterEntryId, "moved-id");
assert.equal(remapPlacementEntryId(plainPlacement, "unassigned", "moved-id"), null);
assert.equal(
  isPlacementGroupFramed(family, plainPlacement, 1),
  false,
  "manual overrides do not auto-enable graph frames for built-in categories",
);
const visible = [entry("assigned"), entry("automatic"), entry("unpositioned")];
const points = new Map([
  ["lore:assigned", { x: 100, y: 200 }],
  ["lore:automatic", { x: 300, y: 400 }],
]);
assert.equal(computeGroupFrames(visible, points, plainPlacement, { radiusOf: () => 10 }).length, 0);
const [frame] = computeGroupFrames(visible, points, grouped, { radiusOf: () => 10 });
assert.ok(frame);
assert.equal(frame.x, 62);
assert.equal(frame.y, 150);
assert.ok(frame.width >= 140);
assert.equal(frame.height, 86);
assert.deepEqual(frame.memberRefs, ["lore:assigned"]);
assert.equal(frame.explicitCount, 1);
assert.equal(frame.slotLabel, "Before");
assert.equal(frame.outletLabel, "{{outlet::Party}}");
assert.deepEqual(computeGroupFrames([], points, grouped, { radiusOf: () => 10 }), []);
const assignedFamily = normalizePlacementSettings({ entryGroups: { automatic: "ability" } });
assert.deepEqual(
  computeGroupFrames(visible, points, assignedFamily, { radiusOf: () => 10 }),
  [],
  "assigning entries to a built-in category does not auto-frame it",
);
const assignedFramedFamily = normalizePlacementSettings({
  entryGroups: { automatic: "ability" },
  groups: [{ id: "ability", showFrame: true }],
});
const [familyFrame] = computeGroupFrames(visible, points, assignedFramedFamily, { radiusOf: () => 10 });
assert.equal(familyFrame!.memberRefs.length, 2, "explicit showFrame frames the whole visible family");
assert.equal(familyFrame!.explicitCount, 1);
assert.ok(familyFrame!.width >= 276);
assert.equal(familyFrame!.height, 286);
const [seatedFrame] = computeGroupFrames([entry("assigned")], new Map([["char:card", { x: 500, y: 600 }]]), grouped, {
  radiusOf: () => 20,
  seats: new Map([["lore:assigned", "char:card"]]),
});
assert.equal(seatedFrame!.x, 452);
assert.equal(seatedFrame!.y, 540);
assert.deepEqual(seatedFrame!.memberRefs, ["char:card"], "frame drag pins the seat owner, not the attached stub");
assert.deepEqual(
  computeGroupFrames(visible, new Map([["lore:assigned", { x: NaN, y: 0 }]]), grouped, { radiusOf: () => 10 }),
  [],
);

const basic = entry("basic", { name: "Powerset Basic", constant: true, group: "Powerset" });
const full = entry("full", { name: "Powerset Full", group: " powerset " });
const winner = retrieve([basic, full]);
assert.deepEqual(
  winner.activated.map((i) => i.entry.id),
  ["full"],
  "non-constant beats a constant at equal weight",
);
assert.equal(winner.suppressed[0]?.reason, "group_excluded");
assert.equal(winner.suppressed[0]?.detail, 'Replaced by "Powerset Full" in group " powerset "');
assert.equal(retrieve([{ ...basic, groupWeight: 101 }, full]).activated[0]?.entry.id, "basic", "weight precedes tier");
assert.equal(compareMutexCandidates(item(full, { score: 11 }), item(entry("other"), { score: 10 })), -1);
assert.ok(compareMutexCandidates(item({ ...full, order: 2 }), item(entry("other", { order: 3 }))) < 0);
assert.ok(compareMutexCandidates(item(entry("Alpha")), item(entry("Zulu"))) < 0);
assert.equal(retrieve([full, basic]).activated[0]?.entry.id, "full", "input order cannot change priority");
assert.deepEqual(
  retrieve([basic, { ...full, relationships: { missing: "needs" } }]).activated.map((i) => i.entry.id),
  ["basic"],
);
assert.deepEqual(
  retrieve([basic, { ...full, content: "very long ".repeat(200) }], { tokenBudget: 40 }).activated.map(
    (i) => i.entry.id,
  ),
  ["basic"],
  "budget failure releases the mutex group",
);
const dependency = entry("dependency", { group: "else", groupWeight: 1 });
const rival = entry("rival", { group: "else", groupWeight: 200 });
assert.deepEqual(
  retrieve([basic, { ...full, relationships: { dependency: "needs" } }, dependency, rival])
    .activated.map((i) => i.entry.id)
    .sort(),
  ["basic", "rival"],
  "needs failing during packing promotes the constant on the next pass",
);
const depOversized = entry("depOversized", { group: "gDep", groupWeight: 200, content: "very long ".repeat(200) });
const depSmall = entry("depSmall", { group: "gDep", constant: true });
const needA = entry("needA", { group: "gA", relationships: { "lore:depSmall": "needs" } });
const fallbackAConst = entry("fallbackAConst", { group: "gA", constant: true });
assert.deepEqual(
  retrieve([needA, fallbackAConst, depOversized, depSmall], { tokenBudget: 80 })
    .activated.map((i) => i.entry.id)
    .sort(),
  ["depSmall", "needA"],
  "mutex group stabilization completes before needs pruning blocks dependent entries",
);

const placement = normalizePlacementSettings({
  groups: [
    { id: "ability", slot: "after", wrapTag: "powers", outletName: "memory_fragments", masterEntryId: "master" },
    { id: "lore", slot: "outlet_only", outletName: "notes" },
  ],
});
const entries = [
  item(entry("regular", { order: 1 })),
  item(entry("master", { order: 50 })),
  item(entry("notes", { tag: "lore" })),
];
const fallback = planLorebookPlacement(entries, placement, []);
assert.equal(fallback.contributions.length, 2);
assert.equal(fallback.items[2]?.omitted, true);
assert.equal(fallback.items[2]?.slotLabel, "Outlet only (omitted)");
assert.equal(fallback.contributions[0]?.position, "after");
assert.equal(fallback.contributions[0]?.groupTag, "powers");
assert.equal(
  fallback.contributions[1]!.order! + 1,
  fallback.contributions[0]!.order!,
  "master is first and bucket orders are contiguous",
);
const outlets = planLorebookPlacement(entries, placement, [" MEMORY_FRAGMENTS ", "Notes"]);
assert.equal(outlets.contributions.length, 3);
assert.equal(outlets.contributions[0]?.position, "outlet");
assert.equal(outlets.contributions[0]?.outletName, " MEMORY_FRAGMENTS ", "lookup trims but preserves preset spelling");
assert.equal(outlets.contributions[0]?.order, 1);
assert.equal(outlets.contributions[1]?.order, 0, "master is pinned to the minimum outlet order minus one");
assert.equal(outlets.contributions[2]?.outletName, "Notes", "preset enables outlet_only");
assert.equal(
  resolveEntryPlacementGroup(entry("explicit", { outletName: " MEMORY_FRAGMENTS ", tag: "other" }), placement).id,
  "ability",
);
const custom = planLorebookPlacement(
  [item(entry("custom", { tag: "Memories, mood" })), item(entry("out", { position: 7, outletName: "Journal" }))],
  placement,
  [],
);
assert.equal(
  custom.items[0]?.group?.id,
  "ability",
  "unclaimed custom tags fall back to the entry family instead of auto-spawning",
);
assert.equal(custom.items[1]?.group?.id, "outlet:journal");
assert.equal(custom.items[1]?.group?.wrapTag, "journal");

const matchedPlacement = normalizePlacementSettings({
  groups: [
    { id: "quest", label: "Quests", tags: ["event", "events"], showFrame: false },
    { id: "override-only", label: "Override Only", custom: true, tags: [] },
  ],
});
assert.equal(
  matchedPlacement.groups.find((g) => g.id === "override-only")?.tags?.length,
  0,
  "explicit empty tags on a custom group stay override-only",
);
const routedEvent = planLorebookPlacement(
  [item(entry("ev", { tag: "events" })), item(entry("ov", { tag: "override-only", family: "lore" }))],
  matchedPlacement,
  [],
);
assert.equal(routedEvent.items[0]?.group?.id, "quest", "Matched tags route claimed custom tags to the category");
assert.equal(routedEvent.items[1]?.group?.id, "lore", "override-only custom category does not match raw tags");
assert.equal(
  retrieve([entry("school", { keys: ["school"], matchWholeWords: undefined })], { queryText: "highschool" })
    .activated[0]?.entry.id,
  "school",
  "unset matchWholeWords follows Engine opt-in substring matching",
);
assert.equal(
  retrieve([entry("school", { keys: ["school"], matchWholeWords: false })], { queryText: "highschool" }).activated[0]
    ?.entry.id,
  "school",
);
assert.equal(
  retrieve([entry("school", { keys: ["school"], matchWholeWords: true })], { queryText: "highschool" }).activated
    .length,
  0,
  "explicit matchWholeWords keeps word-boundary matching",
);
assert.equal(
  planLorebookPlacement([item(entry("untagged", { tag: "", family: "ability" }))], placement).items[0]?.group?.id,
  "ability",
);
assert.equal(
  planLorebookPlacement(
    [item(entry("custom", { position: 7, outletName: "Journal" }))],
    normalizePlacementSettings({ defaultSlot: "after" }),
  ).contributions[0]?.position,
  "after",
);
const depth = planLorebookPlacement(
  [item(entry("depth", { position: 2, depth: 8, role: "assistant", order: 7 }))],
  placement,
  ["memory_fragments"],
);
assert.equal(depth.contributions[0]?.position, "depth");
assert.equal(depth.contributions[0]?.depth, 8);
assert.equal(depth.contributions[0]?.role, "assistant");
assert.equal(depth.contributions[0]?.order, 7);
assert.equal(planLorebookPlacement([item(entry("depth", { position: 2 }))], placement).contributions[0]?.depth, 4);
const inline = planLorebookPlacement([item(full, { tier: "card", injectedContent: "Status: Ready" })], placement);
assert.equal(inline.contributions[0]?.entryId, undefined);
assert.equal(inline.contributions[0]?.id, "card-state:full");
assert.equal(inline.items[0]?.isInlineCardState, true);
assert.match(inline.contributions[0]!.content!, /Status: Ready/);
const native = planLorebookPlacement(
  [item(entry("native", { content: "Native body {{include::other}}" }))],
  normalizePlacementSettings({ headingMode: "never" }),
);
assert.equal(Object.hasOwn(native.contributions[0]!, "content"), false);
const largeBucket = Array.from({ length: 160 }, (_, i) => item(entry(`large-${i}`)));
const bands = planLorebookPlacement(
  [...largeBucket, item(entry("second", { tag: "lore" }))],
  normalizePlacementSettings(undefined),
);
const abilityOrders = bands.items.filter((i) => i.group?.id === "ability").map((i) => i.contribution.order!);
const loreOrder = bands.items.find((i) => i.group?.id === "lore")!.contribution.order!;
assert.equal(new Set(abilityOrders).size, 160);
assert.ok(loreOrder > Math.max(...abilityOrders), "large bands do not overlap");
assert.deepEqual(normalizePlacementSettings(null), normalizePlacementSettings(undefined));
assert.equal(
  normalizePlacementSettings({ groups: [{ id: "ability" }, { id: " Ability " }] }).groups.filter(
    (g) => g.id === "ability",
  ).length,
  1,
);

// One tag list for Edit, New entry and the inspector (H2-5.5): a custom category is offered under the tag that puts an
// entry in it (`categoryMatchedTags`), not its id once its tags were edited; one with no tag, or a tag already offered,
// isn't offered; a renamed family shows its name.
const tagChoices = tagOptions(
  normalizePlacementSettings({
    groups: [
      { id: "location", label: "Places" },
      { id: "custom-1", label: "Gods", custom: true, outletName: "custom-1", tags: ["Deity", "god"] },
      { id: "custom-2", label: "custom-2", custom: true, outletName: "custom-2" },
      { id: "custom-3", label: "Empty", custom: true, tags: [] },
      { id: "custom-4", label: "Twin", custom: true, tags: ["deity"] },
      { id: "custom-5", label: "Spots", custom: true, tags: ["location"] },
    ],
  }).groups,
);
assert.deepEqual(tagChoices.slice(0, 2), [
  { value: "", label: "Untagged (auto)" },
  { value: "lore", label: "lore" },
]);
// "Spots" claims the location tag, so that is where a location-tagged entry goes, and what the option says.
assert.deepEqual(
  tagChoices.find((choice) => choice.value === "location"),
  { value: "location", label: "Spots (location)" },
);
assert.deepEqual(tagChoices.slice(10), [
  { value: "deity", label: "Gods (deity)" },
  { value: "custom-2", label: "custom-2" },
]);
assert.equal(tagChoices.length, 12);

// Every offered tag puts an entry in the category it names (H2-5.5 review): a tag another category claims first is
// passed over for the category's next tag, a category left with none isn't offered, a built-in tag a custom category
// claims is named after that category, and the picker's own "__custom__" value is never a tag.
const claimed = normalizePlacementSettings({
  groups: [
    { id: "location", label: "Places", tags: ["realm"] },
    { id: "custom-1", label: "Realms", custom: true, tags: ["realm"] },
    { id: "custom-2", label: "Gods", custom: true, tags: ["deity"] },
    { id: "custom-3", label: "Titans", custom: true, tags: ["deity", "titan"] },
    { id: "custom-4", label: "Relics", custom: true, tags: ["item"] },
    { id: "custom-5", label: "Odd", custom: true, tags: ["__custom__"] },
  ],
});
const claimedChoices = tagOptions(claimed.groups);
assert.deepEqual(
  claimedChoices
    .filter((choice) => choice.value)
    .map((choice) => [choice.value, resolveEntryPlacementGroup(entry("t", { tag: choice.value }), claimed).id]),
  [
    ["lore", "lore"],
    ["character", "character"],
    ["location", "location"],
    ["faction", "faction"],
    ["item", "custom-4"],
    ["creature", "creature"],
    ["species", "species"],
    ["ability", "ability"],
    ["quest", "quest"],
    ["deity", "custom-2"],
    ["titan", "custom-3"],
  ],
);
assert.equal(findTagOption(claimedChoices, "item")?.label, "Relics (item)");
assert.equal(findTagOption(claimedChoices, "location")?.label, "Places (location)", "a renamed family shows its name");
assert.equal(findTagOption(claimedChoices, "titan")?.label, "Titans (titan)");
// An entry tagged before the list followed the category's tag (an outlet name in its own case) still finds it.
assert.equal(findTagOption(claimedChoices, " Titan ")?.value, "titan");
assert.equal(findTagOption(claimedChoices, "realm"), undefined);

async function gateFallback() {
  const release = configureLorebookManagerRuntime({
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    persistence: { documents: {} as never },
    resources: {
      async listLorebooks() {
        return [];
      },
      async listCharacters() {
        return [];
      },
      async listPersonas() {
        return [];
      },
    },
    decisions: {
      async evaluate(request) {
        return {
          answers: Object.fromEntries(request.questions.map((q) => [q.id, 0])),
          choices: {},
          threshold: 0.5,
          model: "test",
        };
      },
    },
  });
  try {
    const staged = {
      ...winner,
      activated: winner.activated.map((i) => ({
        ...i,
        reasons: [{ kind: "semantic" as const, detail: "similar", score: 1 }],
      })),
    };
    const run = async (result = staged) => {
      resetGateVerdicts();
      return runStage2Gate({ stage2Gate: "decision", librarianConnectionId: null }, result, {
        chatId: "mutex",
        mode: "roleplay",
        queryMessages: [{ role: "user", content: "power" }],
        chatConnectionId: null,
        startedAt: Date.now(),
      });
    };
    const restored = await run();
    assert.equal(restored.info?.status, "used");
    assert.deepEqual(
      restored.result.activated.map((i) => i.entry.id),
      ["basic"],
      "Stage 2 rejection restores the constant",
    );
    assert.equal(
      restored.result.suppressed.some((i) => i.entry.id === "basic"),
      false,
    );
    assert.equal((await run({ ...staged, tokenBudget: 1 })).result.activated.length, 0);
    assert.equal((await run({ ...staged, bookTokenBudgets: { book: 1 } })).result.activated.length, 0);
    const needy = {
      ...winner.suppressed[0]!,
      entry: { ...basic, relationships: { missing: "needs" } },
      candidate: item({ ...basic, relationships: { missing: "needs" } }),
    };
    assert.equal(
      (await run({ ...staged, suppressed: [needy] })).result.activated.length,
      0,
      "fallback still needs its dependency",
    );
    const seedEntry = entry("seed", { keys: [], content: "Semantic seed body." });
    const dependentWinner = entry("dependentWinner", {
      group: "Powerset",
      relationships: { [seedEntry.ref]: "needs" },
    });
    const orphanScenario = retrieve([seedEntry, basic, dependentWinner], {
      maxTextHits: 1,
      semanticScores: { [seedEntry.ref]: 0.9 },
      semanticThreshold: 0.3,
    });
    assert.ok(
      orphanScenario.suppressed.some((i) => i.entry.id === "basic" && i.reason === "group_excluded"),
      "setup keeps basic suppressed in Powerset",
    );
    const orphanRestored = await run(orphanScenario);
    assert.deepEqual(
      orphanRestored.result.activated.map((i) => i.entry.id),
      ["basic"],
      "orphaned mutex winner releases its group for the constant fallback",
    );
  } finally {
    release();
  }
}
gateFallback()
  .then(() => console.log("lorebook-manager-placement.regression: all assertions passed"))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
