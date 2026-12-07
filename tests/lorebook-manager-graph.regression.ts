import * as settingsHelpers from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/settings-helpers.js";
import {
  transferLorebookEntryApi,
  remapMovedEntryLinksApi,
} from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/api.js";
import {
  computeEditedLinkUpdates,
  computeFlippedLinkUpdates,
  computeRemovedLinkUpdates,
  findRawRelationshipKey,
  isLateralRelation,
  lateralPull,
  linkNeedsSide,
  pairLinkError,
  pullChoices,
  withAddedLink,
  withNeedsMode,
  type NeedsSide,
} from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/link-edit-helpers.js";
import { WEAVER_RELATION_DEFS } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/prompts.js";
import { buildUnifiedMentionGroups } from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/inspector-mentions.js";
import assert from "node:assert/strict";
import { ENTITY_FAMILIES } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";
import * as graphHelpers from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/graph-model.js";
import * as placementHelpers from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/placement.js";
import { defaultSettings } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/settings-helpers.js";
import { readFileSync } from "node:fs";
import * as tagOptionsModule from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/tag-options.js";
import { transformSync } from "esbuild";
import type { useEntryMutations } from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/useEntryMutations.js";
import {
  pushGraphHistory,
  pruneGraphHistory,
  type GraphNavState,
} from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/graph-navigation.js";
import { parseCommaSeparatedList } from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/entry-utils.js";

import {
  LM_RELATIONS,
  LM_RELATION_VALUES,
  linkPolicy,
  summarizesLink,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/relations.js";
import {
  entryNeedsGates,
  pairLink,
  parseRelationshipValue,
  formatRelationshipValue,
  representedEntityRefs,
  formatEntityRef,
  isImpliedMutualLink,
  parseEntityRef,
  SYMMETRIC_RELATIONS,
  toRelationshipKey,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/entity-ref.js";
import {
  buildLorebookGraph,
  classifyEntryFamily,
  classifyEntryWithFallback,
  collapseBidirectionalEdges,
  defaultFocus,
  extractMentionEdges,
  layoutGraph,
  mentionEdgesOf,
  mentionHaystack,
  neighbourhood,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/graph-model.js";
import { collectLinkedCastForLorebooks } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/compendium-helpers.js";
import {
  countsAgainstHopCap,
  simulateLorebookRetrieval,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/retrieval.js";
import { parseSelectiveLogic } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/routes.js";
import { gateCandidates } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/stage2-gate.js";
import {
  CompendiumStoreError,
  createCompendium,
  deleteCompendium,
  getChatCompendiumBinding,
  listCompendiums,
  setChatCompendiumBinding,
  updateCompendium,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/compendiums-store.js";
import type {
  LorebookManagerDocumentRecord,
  LorebookManagerDocumentStore,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import type {
  LmEntryNode,
  LmGraphEdge,
  LmGraphNode,
  LmGraphPayload,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";

// History transitions are repeatable without mutating their input, including updater replay.
const emptyHistory: GraphNavState = { history: [], index: -1 };
const firstHistory = pushGraphHistory(emptyHistory, "lore:a");
assert.deepEqual(emptyHistory, { history: [], index: -1 });
assert.deepEqual(pushGraphHistory(emptyHistory, "lore:a"), firstHistory);
assert.equal(pushGraphHistory(firstHistory, "lore:a"), firstHistory);
const secondHistory = pushGraphHistory(firstHistory, "lore:b");
const backHistory = { ...secondHistory, index: 0 };
assert.equal(pushGraphHistory(backHistory, "lore:a"), backHistory, "Back selection sync keeps forward history");
const forwardHistory = { ...backHistory, index: 1 };
assert.equal(pushGraphHistory(forwardHistory, "lore:b"), forwardHistory);
assert.deepEqual(pushGraphHistory(backHistory, "lore:c"), { history: ["lore:a", "lore:c"], index: 1 });
assert.deepEqual(pushGraphHistory(secondHistory, "lore:external"), {
  history: ["lore:a", "lore:b", "lore:external"],
  index: 2,
});
assert.equal(pruneGraphHistory(secondHistory, new Set(["lore:a", "lore:b"])), secondHistory);
assert.deepEqual(pruneGraphHistory(secondHistory, new Set(["lore:a"])), emptyHistory);
assert.deepEqual(secondHistory, { history: ["lore:a", "lore:b"], index: 1 });
assert.deepEqual(parseCommaSeparatedList("  lore , , faction, lore  ,"), ["lore", "faction", "lore"]);
assert.deepEqual(parseCommaSeparatedList(" ,  , "), []);

// ── EntityRef parsing and relationship keys ───────────────────────────────────
assert.deepEqual(parseEntityRef("entry-123"), { kind: "lore", id: "entry-123", ref: "lore:entry-123" });
assert.deepEqual(parseEntityRef("char:elara"), { kind: "char", id: "elara", ref: "char:elara" });
assert.deepEqual(parseEntityRef("book:b1"), { kind: "book", id: "b1", ref: "book:b1" });
assert.deepEqual(parseEntityRef("loc:imperial-city"), {
  kind: "loc",
  id: "imperial-city",
  ref: "loc:imperial-city",
});
assert.equal(parseEntityRef("   "), null);
assert.equal(formatEntityRef("persona", "p1"), "persona:p1");
assert.equal(formatEntityRef("book", "b1"), "book:b1");
assert.equal(toRelationshipKey("lore:entry-123"), "entry-123");
assert.equal(toRelationshipKey("char:elara"), "char:elara");

assert.ok(!WEAVER_RELATION_DEFS.some((relation) => relation.userOnly || relation.value === "represents"));

// D6 relationship encoding keeps the gate separate from the pulling relation.
for (const [raw, relation, needs] of [
  ["needs", null, "all"],
  ["needs_any", null, "any"],
  ["part_of, needs", "part_of", "all"],
  ["part_of, needs_any", "part_of", "any"],
  ["part_of", "part_of", null],
  [" NEEDS, PART_OF, needs_any, , owns ", "part_of", "any"],
  [" , ", null, null],
] as const)
  assert.deepEqual(parseRelationshipValue(raw), { relation, needs, pull: null });
// R1 pull token: never read as the relation, and a stray one without a relation means nothing.
for (const [raw, relation, needs, pull] of [
  ["part_of, pin", "part_of", null, "pin"],
  ["located_in, weak, needs", "located_in", "all", "weak"],
  [" PIN, Weak, part_of ", "part_of", null, "pin"],
  ["pin", null, null, null],
  ["pin, needs_any", null, "any", null],
] as const)
  assert.deepEqual(parseRelationshipValue(raw), { relation, needs, pull });
assert.equal(formatRelationshipValue("part_of", "any", "pin"), "part_of, pin, needs_any");
assert.equal(formatRelationshipValue("located_in", null, "weak"), "located_in, weak");
assert.equal(formatRelationshipValue(null, "all", "pin"), "needs", "a gate alone carries no pull");
assert.equal(formatRelationshipValue("needs", "all", "pin"), "needs");
assert.equal(formatRelationshipValue("represents", null, "pin"), "represents");
for (const raw of ["part_of, weak, needs", "ally_of, pin", "needs_any"])
  assert.equal(
    formatRelationshipValue(...(Object.values(parseRelationshipValue(raw)) as [string | null, null, null])),
    raw,
    "parse → format round-trips",
  );
// One edge builder for server and client: a bare pull token is no edge, and never a fake needs gate.
assert.equal(graphHelpers.explicitEdgeFromValue("lore:a", "lore:b", "pin"), null);
assert.equal(graphHelpers.explicitEdgeFromValue("lore:a", "lore:b", ""), null);
assert.deepEqual(graphHelpers.explicitEdgeFromValue("lore:a", "lore:b", "pin, needs"), {
  kind: "explicit",
  sourceRef: "lore:a",
  targetRef: "lore:b",
  relation: "needs",
  hasNeeds: true,
  needsMode: "all",
  needsDirection: "out",
});
assert.equal(graphHelpers.explicitEdgeFromValue("lore:a", "lore:b", "part_of, pin")?.pull, "pin");
assert.equal(graphHelpers.explicitEdgeFromValue("lore:a", "lore:b", "part_of")?.pull, undefined);
assert.equal(graphHelpers.explicitEdgeFromValue("lore:a", "char:fel", "ally_of, weak")?.bidirectional, true);
assert.equal(formatRelationshipValue(" needs ", "all"), "needs");
assert.equal(formatRelationshipValue("part_of", "any"), "part_of, needs_any");
assert.equal(formatRelationshipValue(null, "any"), "needs_any");
assert.equal(formatRelationshipValue(null, null), "");
assert.deepEqual(entryNeedsGates({ a: "needs_any", "lore:a": "needs_any", b: "part_of, needs_any", " ": "needs" }), {
  targets: ["lore:a", "lore:b"],
  mode: "any",
});
assert.deepEqual(entryNeedsGates({ a: "needs_any", b: "needs" }), { targets: ["lore:a", "lore:b"], mode: "all" });
assert.deepEqual(entryNeedsGates({ a: "part_of" }), { targets: [], mode: "all" });
assert.ok(isImpliedMutualLink("char:fel", "ally_of, needs"));
assert.deepEqual(representedEntityRefs({ "persona:fel": "represents, needs" }), [
  { kind: "persona", id: "fel", ref: "persona:fel" },
]);
for (const direction of ["out", "in", "both"] as const) {
  const [edge] = collapseBidirectionalEdges([
    {
      kind: "explicit",
      sourceRef: "lore:a",
      targetRef: "lore:b",
      relation: "part_of",
      ...(direction !== "in" ? { hasNeeds: true, needsMode: "all" as const, needsDirection: "out" as const } : {}),
    },
    {
      kind: "explicit",
      sourceRef: "lore:b",
      targetRef: "lore:a",
      relation: "ally_of",
      ...(direction !== "out" ? { hasNeeds: true, needsMode: "any" as const, needsDirection: "out" as const } : {}),
    },
  ]);
  assert.equal(edge?.hasNeeds, true);
  assert.equal(edge?.needsDirection, direction);
  assert.equal(edge?.needsMode, direction === "in" ? "any" : "all");
}

// Load the actual picker exports with the Engine host stubbed, as in the Select regression.
type PickerElement = { type: unknown; props: Record<string, unknown>; children: PickerElement[] };
const pickerComponents: { Select?: () => null } = {};
const pickerModule = {
  exports:
    {} as typeof import("../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/pickers.js"),
};
const pickerCode = transformSync(
  readFileSync(
    "packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/pickers.tsx",
    "utf8",
  ),
  { loader: "tsx", format: "cjs", jsxFactory: "createElement" },
).code;
new Function("require", "module", "exports", "createElement", pickerCode)(
  (name: string) =>
    name === "./host-components"
      ? { getHostComponents: () => pickerComponents }
      : name === "./tag-options"
        ? tagOptionsModule
        : { LM_RELATIONS },
  pickerModule,
  pickerModule.exports,
  (type: unknown, props: Record<string, unknown>, ...children: PickerElement[]) => ({
    type,
    props,
    children: children.flat(Infinity),
  }),
);
const { buildLinkTargetSelectOptions, LinkTargetPicker } = pickerModule.exports;
const pickerTargets = [
  { ref: "lore:z", name: "Zebra", nodeType: "lore" as const, lorebookName: "World" },
  { ref: "persona:z", name: "Zed", nodeType: "persona" as const },
  { ref: "char:z", name: "Zoe", nodeType: "character" as const },
  {
    ref: "lore:card",
    name: "Aster sheet",
    nodeType: "lore" as const,
    group: "Character Cards" as const,
    lorebookName: "Cast",
    description: "Character Card · Cast",
    searchAlias: "Aster Dawn",
  },
  {
    ref: "lore:persona",
    name: "Aria sheet",
    nodeType: "lore" as const,
    group: "Personas" as const,
    description: "Persona · Cast",
    searchAlias: "Aria",
  },
  { ref: "lore:a", name: "Alpha", nodeType: "lore" as const },
  { ref: "lore:market", name: "Market", nodeType: "lore" as const, group: "Location" },
];
const targetOptions = buildLinkTargetSelectOptions(pickerTargets);
assert.deepEqual(
  targetOptions.map(({ group, label }) => [group, label]),
  [
    ["Character Cards", "Aster sheet"],
    ["Character Cards", "Zoe"],
    ["Personas", "Aria sheet"],
    ["Personas", "Zed"],
    ["Location", "Market"],
    ["Untagged", "Alpha"],
    ["Untagged", "Zebra"],
  ],
  "cards, personas, then the categories (first tag), Untagged last",
);
assert.deepEqual(targetOptions[0], {
  value: "lore:card",
  label: "Aster sheet",
  group: "Character Cards",
  description: "Character Card · Cast",
  searchText: "Aster sheet Cast Character Card · Cast Aster Dawn",
});
assert.equal(targetOptions[1]?.description, "Character Card");
assert.equal(targetOptions[3]?.description, "Persona");
assert.equal(targetOptions[6]?.description, "World");
assert.equal(pickerTargets[0]?.ref, "lore:z", "sorting does not mutate caller options");
assert.deepEqual(buildLinkTargetSelectOptions([]), []);

const pickerProps = {
  value: "lore:card",
  targets: pickerTargets,
  onChange() {},
  placeholder: "Pick…",
  fallbackClassName: "picker",
};
const nativePicker = LinkTargetPicker(pickerProps) as unknown as PickerElement;
assert.equal(nativePicker.type, "select");
assert.deepEqual(
  nativePicker.children.slice(1).map((child) => child.props.label),
  ["Character Cards", "Personas", "Location", "Untagged"],
);
assert.deepEqual(
  nativePicker.children[1]?.children.map((child) => child.props.value),
  ["lore:card", "char:z"],
);
pickerComponents.Select = () => null;
const hostedPicker = LinkTargetPicker(pickerProps) as unknown as PickerElement;
assert.equal(hostedPicker.type, pickerComponents.Select);
assert.deepEqual(hostedPicker.props.options, targetOptions);

async function needsInspectorCases() {
  const source = readFileSync(
    "packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/GraphInspector.tsx",
    "utf8",
  );
  const saveHandler = source.slice(
    source.indexOf("  const handleSaveEditedLink ="),
    source.indexOf("  /** Close the link editor"),
  );
  const flipHandler = source.slice(
    source.indexOf("  const handleFlipEditedLink ="),
    source.indexOf("  const activeTags ="),
  );
  const template = nodes[0] as LmEntryNode;
  const makeEntry = (ref: string, relationships: Record<string, string>): LmEntryNode => ({
    ...template,
    ref,
    relationships,
  });
  const a = makeEntry("lore:a", { b: "part_of, needs_any", c: "needs_any" });
  const b = makeEntry("lore:b", { "lore:a": "ally_of, needs", d: "needs_any" });
  assert.equal(linkNeedsSide(a, b.ref, b), "both");
  assert.equal(linkNeedsSide(a, b.ref, null), "source");
  assert.equal(linkNeedsSide(makeEntry(a.ref, { b: "owns" }), b.ref, b), "target");
  assert.equal(linkNeedsSide(makeEntry(a.ref, {}), b.ref, null), "none");
  const edit = (needsSide: NeedsSide, overrides: Partial<Parameters<typeof computeEditedLinkUpdates>[0]> = {}) =>
    computeEditedLinkUpdates({
      sourceEntry: a,
      targetEntry: b,
      targetRef: b.ref,
      relation: "part_of",
      initialRelation: "part_of",
      needsSide,
      pull: null,
      ...overrides,
    });
  assert.throws(() => edit("both"), /Pick one needs direction/);
  for (const side of ["source", "target", "none"] as const) {
    const updates = edit(side);
    const sourceRels = updates[0]!.relationships;
    const targetRels = updates[1]?.relationships ?? b.relationships;
    assert.equal(sourceRels.b, side === "source" ? "part_of, needs_any" : "part_of");
    assert.equal(targetRels["lore:a"], side === "target" ? "ally_of, needs" : "ally_of");
    assert.equal(sourceRels.c, "needs_any");
    assert.equal(targetRels.d, "needs_any");
  }
  // R1: a directed edit never retypes another relation the target stores back; that is its own link.
  assert.equal(edit("none", { relation: "located_in" })[1]?.relationships["lore:a"], "ally_of");
  // Flipping standalone needs removes the source link, preserving any reverse base relation.
  const standalone = makeEntry("lore:a", { "lore:b": "needs_any", c: "needs_any" });
  const emptyTarget = makeEntry("lore:b", { d: "needs_any" });
  const flipped = edit("target", {
    sourceEntry: standalone,
    targetEntry: emptyTarget,
    relation: "needs",
    initialRelation: "needs",
  });
  assert.deepEqual(flipped[0]?.relationships, { c: "needs_any" });
  assert.deepEqual(flipped[1]?.relationships, { d: "needs_any", a: "needs_any" });
  assert.equal(
    edit("target", { sourceEntry: standalone, relation: "needs", initialRelation: "needs" })[1]?.relationships[
      "lore:a"
    ] ?? b.relationships["lore:a"],
    "ally_of, needs",
  );
  assert.equal(
    edit("source", { sourceEntry: standalone, relation: "needs", initialRelation: "needs" })[0]?.relationships[
      "lore:b"
    ],
    "needs_any",
  );
  const retypedGate = edit("none", {
    sourceEntry: standalone,
    targetEntry: emptyTarget,
    relation: "related_to",
    initialRelation: "needs",
  });
  assert.equal(retypedGate[0]?.relationships["lore:b"], "related_to");
  assert.equal(retypedGate.length, 1, "a lateral is stored once: no second copy on the target");
  assert.equal(
    edit("source", {
      sourceEntry: makeEntry(a.ref, { "char:fel": "ally_of" }),
      targetRef: "char:fel",
      targetEntry: null,
      relation: "ally_of",
      initialRelation: "ally_of",
    })[0]?.relationships["char:fel"],
    "ally_of, needs",
  );
  assert.deepEqual(a.relationships, { b: "part_of, needs_any", c: "needs_any" }, "updates never mutate the snapshot");
  // R1: the editor's pull goes on the edited link; the target's own link keeps its pull.
  const pinned = makeEntry("lore:a", { b: "part_of, pin" });
  const weakBack = makeEntry("lore:b", { "lore:a": "member_of, weak" });
  const retyped = edit("source", {
    sourceEntry: pinned,
    targetEntry: weakBack,
    relation: "located_in",
    initialRelation: "part_of",
    pull: "pin",
  });
  assert.equal(retyped[0]?.relationships.b, "located_in, pin, needs");
  assert.equal(retyped[1]?.relationships["lore:a"] ?? weakBack.relationships["lore:a"], "member_of, weak");
  // A pull the new relation can't hold falls back to Default (laterals have no Weak).
  assert.equal(
    edit("none", {
      sourceEntry: makeEntry("lore:a", { b: "part_of, weak" }),
      targetEntry: null,
      relation: "ally_of",
      initialRelation: "part_of",
      pull: "weak",
    })[0]?.relationships.b,
    "ally_of",
  );
  assert.deepEqual(pullChoices("part_of"), ["weak", null, "pin"]);
  assert.deepEqual(pullChoices("family_of"), [null, "pin"]);
  assert.deepEqual(pullChoices("uses"), [null, "pin"]);
  assert.deepEqual(pullChoices("needs"), []);
  assert.deepEqual(pullChoices("owns"), [], "a relation recall doesn't know takes no pull setting");
  // A lateral stored on both entries is one link: an edit moves both copies, each keeping its own gate, and its Pin
  // belongs to the link (either copy pins it, so unpinning clears both).
  const famA = makeEntry("lore:a", { b: "family_of, needs" });
  const famB = makeEntry("lore:b", { "lore:a": "family_of, pin" });
  assert.equal(lateralPull(famA.relationships.b, famB.relationships["lore:a"]), "pin");
  assert.equal(lateralPull("family_of", undefined), null);
  const unpinned = edit("source", {
    sourceEntry: famA,
    targetEntry: famB,
    relation: "family_of",
    initialRelation: "family_of",
  });
  assert.equal(unpinned[0]?.relationships.b, "family_of, needs");
  assert.equal(unpinned[1]?.relationships["lore:a"], "family_of", "unpinning clears the other copy's Pin too");
  const allied = edit("source", {
    sourceEntry: famA,
    targetEntry: famB,
    relation: "ally_of",
    initialRelation: "family_of",
    pull: "pin",
  });
  assert.equal(allied[0]?.relationships.b, "ally_of, pin, needs");
  assert.equal(allied[1]?.relationships["lore:a"], "ally_of, pin", "a lateral retype moves both copies");
  // Retyped to a directed relation, the opened copy keeps the link; the other copy loses its relation, not its gate.
  const directed = edit("target", {
    sourceEntry: makeEntry("lore:a", { b: "family_of" }),
    targetEntry: makeEntry("lore:b", { "lore:a": "family_of, needs" }),
    relation: "member_of",
    initialRelation: "family_of",
  });
  assert.equal(directed[0]?.relationships.b, "member_of");
  assert.equal(directed[1]?.relationships["lore:a"], "needs");
  // Another lateral the target stores back is its own link.
  const retypedAlly = edit("none", {
    sourceEntry: makeEntry("lore:a", { b: "ally_of" }),
    targetEntry: makeEntry("lore:b", { "lore:a": "rival_of" }),
    relation: "lover_of",
    initialRelation: "ally_of",
  });
  assert.equal(retypedAlly[0]?.relationships.b, "lover_of");
  assert.equal(retypedAlly.length, 1, "the rival_of link stays as it is");
  // A copy that points at the source's card (its key names the card, not the entry) is found by reverseKey.
  const viaCard = edit("none", {
    sourceEntry: makeEntry("lore:a", { b: "family_of" }),
    targetEntry: makeEntry("lore:b", { "char:fel": "family_of, pin" }),
    relation: "family_of",
    initialRelation: "family_of",
    reverseKey: "char:fel",
  });
  assert.deepEqual(viaCard[1]?.relationships, { "char:fel": "family_of" });
  // Remove takes every stored copy in one batch; a second link on a pair is refused at Add.
  assert.deepEqual(
    computeRemovedLinkUpdates([
      { entry: famA, key: "b" },
      { entry: famB, key: "lore:a" },
      { entry: famB, key: "missing" },
    ]).map((update) => [update.entry.ref, update.relationships]),
    [
      ["lore:a", {}],
      ["lore:b", {}],
    ],
  );
  // A pair holds one link, whichever entry stores it (Ylli, 2026-12-05): a lateral copy, the same relation back and
  // another relation back are all refused; a gate is not a link, and a link to the entry's card counts for the entry.
  const named = (ref: string, name: string, relationships: Record<string, string>) => ({
    ...makeEntry(ref, relationships),
    name,
  });
  const loneA = named("lore:a", "A", {});
  assert.match(
    pairLinkError(loneA, named("lore:b", "B", { "lore:a": "family_of, pin" })) ?? "",
    /B already links to A as family_of/,
  );
  assert.match(pairLinkError(loneA, named("lore:b", "B", { "lore:a": "part_of" })) ?? "", /as part_of/);
  assert.match(pairLinkError(named("lore:a", "A", { b: "leads, pin" }), named("lore:b", "B", {})) ?? "", /as leads/);
  assert.equal(pairLinkError(loneA, named("lore:b", "B", { a: "needs" })), null, "a gate-only value is not a link");
  assert.equal(pairLinkError(named("lore:a", "A", { b: "needs_any" }), named("lore:b", "B", {})), null);
  assert.equal(pairLinkError(loneA, named("lore:b", "B", {})), null);
  const stubA = named("lore:a", "A", { "char:fel": "represents" });
  assert.match(pairLinkError(stubA, named("lore:b", "B", { "char:fel": "rival_of" })) ?? "", /as rival_of/);
  assert.match(pairLinkError(named("lore:b", "B", { "char:fel": "rival_of" }), stubA) ?? "", /B already links to A/);
  // A new link joins a gate stored on the same key and keeps it; a key that holds a link is refused.
  assert.deepEqual(withAddedLink(makeEntry("lore:a", { b: "needs_any" }), "lore:b", "part_of", "pin"), {
    b: "part_of, pin, needs_any",
  });
  assert.deepEqual(withAddedLink(makeEntry("lore:a", { x: "near" }), "lore:b", "near", "weak"), {
    x: "near",
    b: "near",
  });
  assert.equal(withAddedLink(makeEntry("lore:a", { b: "part_of" }), "lore:b", "near", null), null);
  assert.equal(withAddedLink(makeEntry("lore:a", { b: "needs" }), "lore:b", "needs", null), null);
  assert.deepEqual(withAddedLink(makeEntry("lore:a", { b: "part_of" }), "lore:c", "needs", null), {
    b: "part_of",
    c: "needs",
  });
  // Flip moves the pull setting with the link; the gate stays with its owner.
  const flippedPin = computeFlippedLinkUpdates({
    sourceEntry: makeEntry("lore:a", { b: "part_of, pin, needs_any", c: "needs_any" }),
    targetEntry: makeEntry("lore:b", { d: "needs" }),
    relation: "part_of",
  });
  assert.ok(!("error" in flippedPin));
  assert.deepEqual(flippedPin.target.relationships, { d: "needs", a: "part_of, pin" });
  assert.deepEqual(flippedPin.source.relationships, { b: "needs_any", c: "needs_any" });
  // Flip writes the editor's pull choice when it has one.
  const flippedWithPull = computeFlippedLinkUpdates({
    sourceEntry: makeEntry("lore:a", { b: "part_of, pin" }),
    targetEntry: makeEntry("lore:b", {}),
    relation: "part_of",
    pull: "weak",
  });
  assert.ok(!("error" in flippedWithPull));
  assert.equal(flippedWithPull.target.relationships.a, "part_of, weak");
  // A flip onto a key that holds another relation is refused instead of overwriting it.
  const refused = computeFlippedLinkUpdates({
    sourceEntry: makeEntry("lore:a", { b: "member_of" }),
    targetEntry: makeEntry("lore:b", { "lore:a": "ally_of, pin" }),
    relation: "member_of",
  });
  assert.ok("error" in refused && /already links/.test(refused.error));
  // So is one onto an entry that already links back through this entry's card: that is the pair's link too.
  const refusedViaCard = computeFlippedLinkUpdates({
    sourceEntry: makeEntry("lore:a", { "char:fel": "represents", b: "part_of" }),
    targetEntry: makeEntry("lore:b", { "char:fel": "rival_of" }),
    relation: "part_of",
  });
  assert.ok("error" in refusedViaCard && /as rival_of/.test(refusedViaCard.error));
  // A gate-only flip keeps the target's relation and pull, and takes the target's own AND/OR mode.
  const gateFlip = computeFlippedLinkUpdates({
    sourceEntry: makeEntry("lore:a", { b: "needs_any" }),
    targetEntry: makeEntry("lore:b", { "lore:a": "located_in, weak", e: "needs_any" }),
    relation: "needs",
  });
  assert.ok(!("error" in gateFlip));
  assert.equal(gateFlip.target.relationships["lore:a"], "located_in, weak, needs_any");
  assert.deepEqual(gateFlip.source.relationships, {});
  // The AND/OR toggle rewrites gates only, keeping relation and pull.
  assert.deepEqual(withNeedsMode({ b: "part_of, pin, needs", c: "located_in, weak", d: "needs" }, "any"), {
    b: "part_of, pin, needs_any",
    c: "located_in, weak",
    d: "needs_any",
  });
  assert.equal(findRawRelationshipKey(b, a.ref), "lore:a");
  // gateRow: a's gate on b retyped to a relation while b already links to a is a second link on the pair, refused.
  for (const variant of ["plain", "allyBack", "gateRow"] as const) {
    const allyBack = variant === "allyBack";
    const gateRow = variant === "gateRow";
    const owner = {
      ...template,
      ref: "lore:a",
      relationships: { b: gateRow ? "needs" : "part_of", c: "needs_any" },
    };
    const target = {
      ...template,
      ref: "lore:b",
      relationships: allyBack ? { a: "ally_of, needs" } : gateRow ? { a: "part_of" } : {},
    } as LmEntryNode;
    const updates: Array<{ entry: LmEntryNode; relationships: Record<string, string> }> = [];
    const savingRefs = new Set<string>();
    const errors: string[] = [];
    const editingLink = {
      sourceRef: owner.ref,
      targetRef: target.ref,
      relation: gateRow ? "leads" : "part_of",
      initialRelation: gateRow ? "needs" : "part_of",
      needsSide: "source" as const,
      initialNeedsSide: "none" as const,
      pull: null,
      reverseKey: null,
    };
    const { code } = transformSync(
      `${saveHandler}
${flipHandler}
export { handleSaveEditedLink, handleFlipEditedLink };`,
      { loader: "ts", format: "cjs" },
    );
    const module = {
      exports: {} as { handleSaveEditedLink: () => Promise<void>; handleFlipEditedLink: () => Promise<void> },
    };
    new Function(
      "module",
      "exports",
      "editingLink",
      "savingRefs",
      "allNodesByRef",
      "findRawRelationshipKey",
      "entryNeedsGates",
      "formatRelationshipValue",
      "parseRelationshipValue",
      "toRelationshipKey",
      "computeEditedLinkUpdates",
      "computeFlippedLinkUpdates",
      "setEditingLink",
      "onBatchSaveRelationships",
      "onSaveRelationships",
      "maybeAutoExcludeCardForRepresents",
      "clearEditingLinkIfCurrent",
      "pairLink",
      "pairLinkError",
      "stubByEntityRef",
      "toast",
      code,
    )(
      module,
      module.exports,
      editingLink,
      savingRefs,
      new Map([
        [owner.ref, owner],
        [target.ref, target],
      ]),
      (entry: LmEntryNode | null, ref: string) =>
        Object.keys(entry?.relationships ?? {}).find((key) => parseEntityRef(key)?.ref === ref) ?? null,
      entryNeedsGates,
      formatRelationshipValue,
      parseRelationshipValue,
      toRelationshipKey,
      computeEditedLinkUpdates,
      computeFlippedLinkUpdates,
      () => {},
      async (batch: typeof updates) => {
        updates.push(...batch);
        return true;
      },
      async (entry: LmEntryNode, relationships: Record<string, string>) => {
        updates.push({ entry, relationships });
        return true;
      },
      async () => {},
      () => {},
      pairLink,
      pairLinkError,
      new Map(),
      { error: (message: string) => errors.push(message) },
    );
    // A second click while either side still saves does nothing (H2-2).
    savingRefs.add(target.ref);
    await module.exports.handleSaveEditedLink();
    await module.exports.handleFlipEditedLink();
    assert.equal(updates.length, 0, "a link save waits for its entries' running saves");
    savingRefs.clear();
    await module.exports.handleSaveEditedLink();
    if (gateRow) {
      assert.equal(updates.length, 0, "a gate retyped into a second link on the pair is refused");
      assert.match(errors.join(" "), /already links to .* as part_of/);
      continue;
    }
    assert.equal(updates.length, allyBack ? 2 : 1, "changing gate direction also clears the reverse gate");
    if (allyBack) assert.equal(updates[1]?.relationships.a, "ally_of");
    assert.equal(updates[0]?.relationships.b, "part_of, needs_any", "owner's OR mode survives");
    owner.relationships.b = "part_of, needs_any";
    updates.length = 0;
    await module.exports.handleFlipEditedLink();
    if (allyBack) {
      assert.equal(updates.length, 0, "flip never overwrites the reverse ally_of link");
      assert.match(errors.join("\n"), /already links/);
      continue;
    }
    assert.deepEqual(errors, []);
    assert.equal(updates[0]?.relationships.a, "part_of", "flip keeps destination gate ownership");
    assert.equal(updates[1]?.relationships.b, "needs_any", "flip leaves source gate with its owner");
  }
}

function loadHandlers<T>(code: string, names: string[], bindings: Record<string, unknown>): T {
  const module = { exports: {} as T };
  const transformed = transformSync(`${code}\nexport { ${names.join(", ")} };`, { loader: "ts", format: "cjs" }).code;
  new Function("module", "exports", ...Object.keys(bindings), transformed)(
    module,
    module.exports,
    ...Object.values(bindings),
  );
  return module.exports;
}

async function linkCreationCases() {
  const source = readFileSync(
    "packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/GraphInspector.tsx",
    "utf8",
  );
  const slice = (start: string, end: string) => {
    const startMarker = `  const ${start} =`;
    const endMarker = `  const ${end} =`;
    const startIndex = source.indexOf(startMarker);
    const endIndex = source.indexOf(endMarker);
    assert.ok(startIndex >= 0, `Missing marker: ${startMarker}`);
    assert.ok(endIndex >= 0, `Missing marker: ${endMarker}`);
    assert.ok(endIndex > startIndex, `Marker ${endMarker} must follow ${startMarker}`);
    return source.slice(startIndex, endIndex);
  };
  const code =
    slice("oppositeNeedsGate", "isSectionOpen") +
    slice("changeLinkRelation", "canPromoteForOther") +
    slice("handleAddExplicit", "handleSaveEditedLink");
  for (const direction of ["outgoing", "incoming"] as const) {
    for (const opposite of [false, true]) {
      const a = {
        ...nodes[0],
        ref: "lore:a",
        relationships: direction === "incoming" && opposite ? { "lore:b": "part_of, needs_any" } : {},
      } as LmEntryNode;
      const b = {
        ...nodes[0],
        ref: "lore:b",
        relationships: direction === "outgoing" && opposite ? { a: "needs" } : {},
      } as LmEntryNode;
      const errors: string[] = [];
      const saves: Record<string, string>[] = [];
      const handlers = loadHandlers<{
        handleAddExplicit(): Promise<void>;
        handlePromoteMention(ref: string): Promise<void>;
        changeLinkRelation(rel: string): void;
      }>(code, ["handleAddExplicit", "handlePromoteMention", "changeLinkRelation"], {
        allNodesByRef: new Map([
          [a.ref, a],
          [b.ref, b],
        ]),
        activeNode: a,
        effectiveOwner: a,
        addTargetRef: b.ref,
        linkRelation: "needs",
        linkDirection: direction,
        linkableTargets: [b],
        ownerNeeds: entryNeedsGates(a.relationships),
        stubByEntityRef: new Map(),
        cardStub: null,
        findRawRelationshipKey,
        entryNeedsGates,
        formatRelationshipValue,
        parseRelationshipValue,
        toRelationshipKey,
        isLateralRelation,
        pairLinkError,
        withAddedLink,
        addPull: null,
        setAddPull() {},
        toast: { error: (message: string) => errors.push(message) },
        setAddTargetRef() {},
        setLinkRelation() {},
        setLinkDirection() {},
        onSaveRelationships: async (_entry: LmEntryNode, relationships: Record<string, string>) => {
          saves.push(relationships);
          return true;
        },
      });
      await handlers.handleAddExplicit();
      await handlers.handlePromoteMention(b.ref);
      assert.equal(saves.length, opposite ? 0 : 2);
      assert.equal(errors.length, opposite ? 2 : 0);
      if (opposite) assert.match(errors[0]!, /Edit the existing link to pick a direction/);
    }
  }
  // R1: a lateral is stored once, on this entry, whatever the direction buttons last said; a pair holds one link, so any
  // relation B already stores toward A refuses the new one, and a gate B holds does not.
  for (const back of [null, "family_of", "part_of", "needs"] as const) {
    const a = { ...nodes[0], ref: "lore:a", name: "A", relationships: {} } as LmEntryNode;
    const b = {
      ...nodes[0],
      ref: "lore:b",
      name: "B",
      relationships: back ? { a: back } : {},
    } as LmEntryNode;
    const errors: string[] = [];
    const saves: Array<[string, Record<string, string>]> = [];
    const handlers = loadHandlers<{
      handleAddExplicit(): Promise<void>;
      handlePromoteMention(ref: string): Promise<void>;
    }>(code, ["handleAddExplicit", "handlePromoteMention"], {
      allNodesByRef: new Map([
        [a.ref, a],
        [b.ref, b],
      ]),
      activeNode: a,
      effectiveOwner: a,
      addTargetRef: b.ref,
      linkRelation: "family_of",
      linkDirection: "incoming",
      linkableTargets: [b],
      ownerNeeds: entryNeedsGates(a.relationships),
      stubByEntityRef: new Map(),
      cardStub: null,
      findRawRelationshipKey,
      entryNeedsGates,
      formatRelationshipValue,
      parseRelationshipValue,
      toRelationshipKey,
      isLateralRelation,
      pairLinkError,
      withAddedLink,
      addPull: back === null ? "pin" : null,
      setAddPull() {},
      toast: { error: (message: string) => errors.push(message) },
      setAddTargetRef() {},
      setLinkRelation() {},
      setLinkDirection() {},
      onSaveRelationships: async (entry: LmEntryNode, relationships: Record<string, string>) => {
        saves.push([entry.ref, relationships]);
        return true;
      },
    });
    await handlers.handleAddExplicit();
    await handlers.handlePromoteMention(b.ref);
    if (back && back !== "needs") {
      assert.equal(saves.length, 0, `B's ${back} back is the pair's link`);
      assert.equal(errors.length, 2);
      assert.match(errors[0]!, new RegExp(`B already links to A as ${back}`));
    } else {
      assert.deepEqual(errors, []);
      assert.deepEqual(
        saves.map(([ref, relationships]) => [ref, relationships.b]),
        back === null
          ? [
              ["lore:a", "family_of, pin"],
              ["lore:a", "family_of, pin"],
            ]
          : [
              ["lore:a", "family_of"],
              ["lore:a", "family_of"],
            ],
        "stored on this entry even with Other → This picked, with the Pull picked at Add",
      );
    }
  }
  const base = nodes[0] as LmEntryNode;
  for (const [target, represented, nextRel, preserved] of [
    [{ ...base, ref: "lore:target" }, false, "needs", true],
    [{ ...base, ref: "lore:target" }, false, "part_of", true],
    [{ ...base, ref: "lore:target" }, false, "represents", false],
    [{ nodeType: "character", ref: "char:c" }, false, "represents", true],
    [{ nodeType: "persona", ref: "persona:p" }, true, "represents", false],
    [{ nodeType: "character", ref: "char:c" }, false, "part_of", false],
  ] as const) {
    let selected = target.ref;
    let direction = "incoming";
    const { changeLinkRelation } = loadHandlers<{ changeLinkRelation(rel: string): void }>(
      slice("changeLinkRelation", "handlePromoteMention"),
      ["changeLinkRelation"],
      {
        allNodesByRef: new Map([[target.ref, target]]),
        addTargetRef: target.ref,
        activeNode: base,
        stubByEntityRef: represented ? new Map([[target.ref, base]]) : new Map(),
        setLinkRelation() {},
        setAddTargetRef: (ref: string) => {
          selected = ref;
        },
        setLinkDirection: (update: string | ((current: string) => string)) => {
          direction = typeof update === "function" ? update(direction) : update;
        },
      },
    );
    changeLinkRelation(nextRel);
    assert.equal(selected, preserved ? target.ref : "");
    // Only represents picks a direction (this entry is lore, so it stores the link); other relations keep the choice.
    assert.equal(direction, nextRel === "represents" ? "outgoing" : "incoming");
  }
}

async function transferCases() {
  const source = readFileSync(
    "packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/EntryReaderModal.tsx",
    "utf8",
  );
  const startMarker = "  const handleTransfer =";
  const endMarker = "  const handleSave =";
  const startIndex = source.indexOf(startMarker);
  const endIndex = source.indexOf(endMarker);
  assert.ok(startIndex >= 0, `Missing marker: ${startMarker}`);
  assert.ok(endIndex >= 0, `Missing marker: ${endMarker}`);
  assert.ok(endIndex > startIndex, `Marker ${endMarker} must follow ${startMarker}`);
  const code = source.slice(startIndex, endIndex);
  for (const scenario of [
    "move",
    "unsupported-remap",
    "locked",
    "remap-failure",
    "copy",
    "copy-failure",
    "transfer-failure",
    "dirty",
    "busy",
    "same-book",
    "missing-id",
  ] as const) {
    const operation = scenario.startsWith("copy") || scenario === "same-book" ? "copy" : "move";
    const node = {
      ...nodes[0],
      id: "old",
      ref: "lore:old",
      lorebookId: "source",
      relationships: { "char:c": "represents", "persona:p": "represents, needs", b: "part_of, needs_any" },
    } as LmEntryNode;
    const calls: string[] = [];
    const notices: Array<[string, string]> = [];
    const busy: boolean[] = [];
    const { handleTransfer } = loadHandlers<{ handleTransfer(operation: "move" | "copy"): Promise<void> }>(
      code,
      ["handleTransfer"],
      {
        isLore: true,
        busy: scenario === "busy",
        hasUnsavedChanges: scenario === "dirty",
        node,
        transferTargetLorebookId: scenario === "same-book" ? "source" : "target",
        destinationBooks: [{ id: "target", name: "World" }],
        setTransferring: (value: boolean) => busy.push(value),
        parseRelationshipValue,
        fetchLiveStatus: async () => ({
          liveRetrieval: scenario !== "unsupported-remap",
          canUpdateEntries: scenario !== "unsupported-remap",
        }),
        transferLorebookEntryApi: async (input: unknown) => {
          calls.push("transfer");
          assert.deepEqual(input, {
            sourceLorebookId: "source",
            targetLorebookId: scenario === "same-book" ? "source" : "target",
            entryId: "old",
            operation,
          });
          if (scenario === "transfer-failure") throw new Error("Transfer failed");
          return { createdId: scenario === "missing-id" ? null : "new" };
        },
        remapMovedEntryLinksApi: async (oldId: string, newId: string) => {
          calls.push("remap");
          assert.deepEqual([oldId, newId], ["old", "new"]);
          if (scenario === "remap-failure") throw new Error("Remap failed");
          return { remapped: 3, skippedLocked: scenario === "locked" ? 1 : 0 };
        },
        patchLorebookEntry: async (book: string, id: string, patch: unknown) => {
          calls.push("clean");
          assert.equal(id, "new");
          assert.equal(book, scenario === "same-book" ? "source" : "target");
          assert.deepEqual(patch, { relationships: { b: "part_of, needs_any" } });
          if (scenario === "copy-failure") throw new Error("Cleanup failed");
        },
        toast: Object.fromEntries(
          ["error", "warning", "success"].map((kind) => [kind, (message: string) => notices.push([kind, message])]),
        ),
        onClose: () => calls.push("close"),
        onEntryTransferred: (info: unknown) => {
          calls.push("refresh");
          assert.deepEqual(info, {
            operation,
            oldEntryRef: "lore:old",
            createdId: scenario === "missing-id" ? null : "new",
            targetLorebookId: scenario === "same-book" ? "source" : "target",
          });
        },
      },
    );
    await handleTransfer(operation);
    if (scenario === "dirty" || scenario === "busy") {
      assert.deepEqual(calls, []);
      continue;
    }
    assert.deepEqual(busy, [true, false]);
    if (scenario === "unsupported-remap") {
      assert.deepEqual(calls, []);
      assert.equal(notices[0]?.[0], "error");
      continue;
    }
    if (scenario === "transfer-failure") {
      assert.deepEqual(calls, ["transfer"]);
      assert.equal(notices[0]?.[0], "error");
      continue;
    }
    assert.deepEqual(calls, [
      "transfer",
      ...(scenario === "missing-id" ? [] : [operation === "copy" ? "clean" : "remap"]),
      "close",
      "refresh",
    ]);
    assert.equal(
      notices[0]?.[0],
      ["locked", "remap-failure", "copy-failure", "missing-id"].includes(scenario) ? "warning" : "success",
    );
    assert.ok(node.relationships["char:c"], "copy cleanup does not mutate original stub");
  }
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; options?: RequestInit }> = [];
  let responseBody: unknown = { created: [{ id: "new" }] };
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    return new Response(JSON.stringify(responseBody));
  };
  try {
    assert.deepEqual(
      await transferLorebookEntryApi({
        sourceLorebookId: "book/a",
        targetLorebookId: "target",
        entryId: "old",
        operation: "move",
      }),
      { createdId: "new" },
    );
    assert.equal(requests[0]?.url, "/api/lorebooks/book%2Fa/entries/transfer");
    assert.equal(requests[0]?.options?.method, "POST");
    assert.equal((requests[0]?.options?.headers as Record<string, string>)["x-marinara-csrf"], "1");
    assert.deepEqual(JSON.parse(String(requests[0]?.options?.body)), {
      targetLorebookId: "target",
      entryIds: ["old"],
      operation: "move",
    });
    responseBody = { created: [{ id: 4 }] };
    assert.deepEqual(
      await transferLorebookEntryApi({
        sourceLorebookId: "source",
        targetLorebookId: "target",
        entryId: "old",
        operation: "copy",
      }),
      { createdId: null },
    );
    responseBody = { remapped: 3, skippedLocked: 1 };
    assert.deepEqual(await remapMovedEntryLinksApi("old", "new"), responseBody);
    assert.equal(requests[2]?.url, "/api/lorebook-manager/entries/remap-links");
    assert.deepEqual(JSON.parse(String(requests[2]?.options?.body)), { oldEntryId: "old", newEntryId: "new" });
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "Locked" }), { status: 409 });
    await assert.rejects(() => remapMovedEntryLinksApi("old", "new"), /Locked/);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ── Family classification, explicit lore, creatures, abilities, multi-tags ────
assert.equal(classifyEntryFamily("location", "world"), "location");
assert.equal(classifyEntryFamily("locations", "world"), "location");
assert.equal(classifyEntryFamily("Guild", "world"), "faction");
assert.equal(classifyEntryFamily("Factions", "world"), "faction");
assert.equal(classifyEntryFamily("characters", "world"), "character");
assert.equal(classifyEntryFamily("artifact", "world"), "item");
assert.equal(classifyEntryFamily("Items", "world"), "item");
assert.equal(classifyEntryFamily("creature", "world"), "creature");
assert.equal(classifyEntryFamily("races", "world"), "species");
assert.equal(classifyEntryFamily("subspecies", "world"), "species");
assert.equal(classifyEntryFamily("monsters", "world"), "creature");
assert.equal(classifyEntryFamily("quirk", "world"), "ability");
assert.equal(classifyEntryFamily("spell", "world"), "ability");
assert.equal(classifyEntryFamily("quests", "world"), "quest");
assert.equal(classifyEntryFamily("", "world"), "lore");

assert.deepEqual(classifyEntryWithFallback("", "character"), {
  family: "lore",
  secondaryFamilies: [],
  inferredFamily: "character",
});
assert.deepEqual(classifyEntryWithFallback("lore", "character"), {
  family: "lore",
  secondaryFamilies: [],
  inferredFamily: null,
});
assert.deepEqual(classifyEntryWithFallback("", "npc"), {
  family: "lore",
  secondaryFamilies: [],
  inferredFamily: "character",
});
assert.deepEqual(classifyEntryWithFallback("", "spellbook"), {
  family: "lore",
  secondaryFamilies: [],
  inferredFamily: "ability",
});
assert.deepEqual(classifyEntryWithFallback("location, faction", "character"), {
  family: "location",
  secondaryFamilies: ["faction"],
  inferredFamily: null,
});

// ── Mutual edge collapsing ────────────────────────────────────────────────────
const collapsedEdges = collapseBidirectionalEdges([
  { kind: "mention", sourceRef: "lore:a", targetRef: "lore:b", relation: "mentions", matchedText: "Alpha" },
  { kind: "mention", sourceRef: "lore:b", targetRef: "lore:a", relation: "mentions", matchedText: "Beta" },
  { kind: "mention", sourceRef: "lore:a", targetRef: "lore:c", relation: "mentions", matchedText: "Gamma" },
]);
assert.equal(collapsedEdges.length, 2);
assert.equal(collapsedEdges[0]?.bidirectional, true);
assert.equal(collapsedEdges[0]?.reverseMatchedText, "Beta");
assert.equal(collapsedEdges[1]?.bidirectional, false);
// R1: a pull setting on either half shows on the drawn line, Pin over Weak.
for (const [first, second, expected] of [
  [undefined, "pin", "pin"],
  ["weak", undefined, "weak"],
  ["weak", "pin", "pin"],
  [undefined, undefined, undefined],
] as const) {
  const [pair] = collapseBidirectionalEdges([
    {
      kind: "explicit",
      sourceRef: "lore:a",
      targetRef: "lore:b",
      relation: "part_of",
      ...(first ? { pull: first } : {}),
    },
    {
      kind: "explicit",
      sourceRef: "lore:b",
      targetRef: "lore:a",
      relation: "family_of",
      ...(second ? { pull: second } : {}),
    },
  ]);
  assert.equal(pair?.pull, expected);
}

// ── Mention extraction & explicit-edge deduplication ──────────────────────────
const nodes: LmGraphNode[] = [
  {
    nodeType: "lore",
    ref: "lore:e1",
    id: "e1",
    lorebookId: "b1",
    lorebookName: "Cyrodiil",
    lorebookCategory: "world",
    name: "Imperial City",
    description: "Capital seat where Tertia works with /guard/i and ox.",
    content: "Tertia Plotia runs her boutique here near Arcane University.",
    keys: ["Imperial City", "IC", "/imperial\\s+city/i"],
    secondaryKeys: [],
    tag: "location, faction",
    family: "location",
    secondaryFamilies: ["faction"],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: { e2: "contains" },
  },
  {
    nodeType: "lore",
    ref: "lore:e2",
    id: "e2",
    lorebookId: "b1",
    lorebookName: "Cyrodiil",
    lorebookCategory: "world",
    name: "Arcane University",
    description: "",
    content: "Mages Guild headquarters inside the capital.",
    keys: ["University"],
    secondaryKeys: [],
    tag: "location",
    family: "location",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {},
  },
  {
    nodeType: "character",
    ref: "char:c1",
    id: "c1",
    name: "Tertia Plotia",
    description: "Tailor",
    aliases: ["Tertia"],
    family: "character",
  },
  {
    nodeType: "character",
    ref: "char:orphan",
    id: "orphan",
    name: "Orphan Card",
    description: "Unconnected",
    aliases: [],
    family: "character",
  },
  {
    nodeType: "lore",
    ref: "lore:e3",
    id: "e3",
    lorebookId: "b2",
    lorebookName: "Misc",
    lorebookCategory: "world",
    name: "Ox",
    description: "",
    content: "Imperial City merchant notes.",
    keys: ["ox"],
    secondaryKeys: [],
    tag: "",
    family: "lore",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {},
  },
];

// D5: cards and represents stubs share canonical, unlinked mention rows.
{
  const entry = nodes[0] as LmEntryNode;
  const card = nodes[2]!;
  const stub: LmEntryNode = { ...entry, ref: "lore:stub", id: "stub", relationships: { [card.ref]: "represents" } };
  const otherCard = { ...card, ref: "persona:other", id: "other", nodeType: "persona" as const };
  const otherStub: LmEntryNode = {
    ...entry,
    ref: "lore:other-stub",
    id: "other-stub",
    relationships: { [otherCard.ref]: "represents" },
  };
  const stubByEntityRef = new Map([
    [card.ref, stub],
    [otherCard.ref, otherStub],
  ]);
  const allNodesByRef = new Map([entry, card, stub, otherCard, otherStub].map((node) => [node.ref, node]));
  const mention = (sourceRef: string, targetRef: string): LmGraphEdge => ({
    kind: "mention",
    sourceRef,
    targetRef,
    relation: "mentions",
    matchedText: "name",
  });
  const emptyGroups = { lateral: [], outgoing: [], incoming: [] };
  const input = {
    activeNode: card,
    cardStub: stub,
    stubByEntityRef,
    allNodesByRef,
    explicitGroups: emptyGroups,
    mentionEdges: [mention(entry.ref, card.ref)],
  };
  assert.equal(
    buildUnifiedMentionGroups({ ...input, explicitGroups: { ...emptyGroups, incoming: [{ sourceRef: entry.ref }] } })
      .incoming.length,
    0,
    "a link to the card's stub suppresses the card mention",
  );
  for (const explicitGroups of [
    { ...emptyGroups, outgoing: [{ targetRef: otherCard.ref }] },
    { ...emptyGroups, lateral: [{ otherRef: otherStub.ref }] },
  ]) {
    assert.equal(
      buildUnifiedMentionGroups({ ...input, explicitGroups, mentionEdges: [mention(card.ref, otherStub.ref)] }).outgoing
        .length,
      0,
      "explicit card and stub links suppress the same canonical neighbor",
    );
  }
  const twins = [mention(card.ref, otherCard.ref), mention(stub.ref, otherStub.ref), mention(card.ref, stub.ref)];
  const merged = buildUnifiedMentionGroups({ ...input, mentionEdges: twins });
  assert.equal(merged.outgoing.length, 1);
  assert.equal(merged.outgoing[0]!.targetRef, otherStub.ref, "Promote targets the other entity's stub");
  const mutual = buildUnifiedMentionGroups({ ...input, mentionEdges: [...twins, mention(otherCard.ref, stub.ref)] });
  assert.equal(mutual.mutual.length, 1);
  assert.equal(mutual.mutual[0]!.otherRef, otherStub.ref);
  assert.equal(mutual.outgoing.length + mutual.incoming.length, 0);
  const fromStub = buildUnifiedMentionGroups({ ...input, activeNode: stub, cardStub: null, mentionEdges: twins });
  assert.equal(fromStub.outgoing.length, 1, "the stub also includes card mentions and ignores internal twins");
  const unstubbed = buildUnifiedMentionGroups({ ...input, cardStub: null, stubByEntityRef: new Map() });
  assert.equal(unstubbed.incoming.length, 1, "an unstubbed card keeps unlinked mentions");
  assert.equal(unstubbed.incoming[0]!.edge.sourceRef, entry.ref);
}

const explicitEdges: LmGraphEdge[] = [
  { kind: "explicit", sourceRef: "lore:e1", targetRef: "lore:e2", relation: "contains" },
];

const mentionEdges = extractMentionEdges(nodes, explicitEdges);
assert.equal(mentionEdges.length, 2, "Explicit pair and <3-char keys must be skipped");
assert.ok(mentionEdges.some((edge) => edge.sourceRef === "lore:e1" && edge.targetRef === "char:c1"));
assert.ok(mentionEdges.some((edge) => edge.sourceRef === "lore:e3" && edge.targetRef === "lore:e1"));

// Unicode word-boundary check: accented names must not match inside larger words.
const unicodeNodes: LmGraphNode[] = [
  {
    nodeType: "lore",
    ref: "lore:u-src-miss",
    id: "u-src-miss",
    lorebookId: "b1",
    lorebookName: "Test",
    lorebookCategory: "world",
    name: "Source Miss",
    description: "",
    content: "Mentions XÉlara and ÉlaraX only.",
    keys: ["Miss"],
    secondaryKeys: [],
    tag: "",
    family: "lore",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {},
  },
  {
    nodeType: "lore",
    ref: "lore:u-src-hit",
    id: "u-src-hit",
    lorebookId: "b1",
    lorebookName: "Test",
    lorebookCategory: "world",
    name: "Source Hit",
    description: "",
    content: "Speaks with Élara at dawn.",
    keys: ["Hit"],
    secondaryKeys: [],
    tag: "",
    family: "lore",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {},
  },
  {
    nodeType: "character",
    ref: "char:elara-uni",
    id: "elara-uni",
    name: "Élara",
    description: "",
    aliases: [],
    family: "character",
  },
];
const unicodeMentions = extractMentionEdges(unicodeNodes, []);
assert.ok(!unicodeMentions.some((edge) => edge.sourceRef === "lore:u-src-miss" && edge.targetRef === "char:elara-uni"));
assert.ok(unicodeMentions.some((edge) => edge.sourceRef === "lore:u-src-hit" && edge.targetRef === "char:elara-uni"));

// Character aliases and extra card scan text both surface mention edges.
const cardAliasNodes: LmGraphNode[] = [
  {
    nodeType: "lore",
    ref: "lore:deku-entry",
    id: "deku-entry",
    lorebookId: "b1",
    lorebookName: "MHA",
    lorebookCategory: "world",
    name: "One For All Notes",
    description: "",
    content: "Deku inherited One For All at U.A. High School.",
    keys: ["One For All"],
    secondaryKeys: [],
    tag: "lore",
    family: "lore",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {},
  },
  {
    nodeType: "lore",
    ref: "lore:ua-entry",
    id: "ua-entry",
    lorebookId: "b1",
    lorebookName: "MHA",
    lorebookCategory: "world",
    name: "U.A. High School",
    description: "",
    content: "Hero academy.",
    keys: ["U.A."],
    secondaryKeys: [],
    tag: "location",
    family: "location",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {},
  },
  {
    nodeType: "character",
    ref: "char:izuku",
    id: "izuku",
    name: "Izuku Midoriya",
    description: "Short bio.",
    aliases: ["Deku"],
    family: "character",
  },
];
const extraScan = new Map([["char:izuku", "Short bio.\nStudent in Class 1-A at U.A. High School."]]);
const cardAliasMentions = extractMentionEdges(cardAliasNodes, [], extraScan);
assert.ok(
  cardAliasMentions.some(
    (edge) => edge.sourceRef === "lore:deku-entry" && edge.targetRef === "char:izuku" && edge.matchedText === "Deku",
  ),
);
assert.ok(cardAliasMentions.some((edge) => edge.sourceRef === "char:izuku" && edge.targetRef === "lore:ua-entry"));

// One term compiler for the graph and Fill (H2-5.1). Scripts without word gaps (CJK, Thai) match inside a sentence,
// and a two-character CJK name counts; Latin terms stay whole words of three letters or more; a regex key is never
// read as text.
function edgeKeysOf(edges: readonly LmGraphEdge[]): string[] {
  return edges.map((edge) => `${edge.sourceRef}>${edge.targetRef}:${edge.matchedText}`).sort();
}
const loreNode = (id: string, name: string, keys: string[], content: string): LmGraphNode => ({
  nodeType: "lore",
  ref: `lore:${id}`,
  id,
  lorebookId: "b1",
  lorebookName: "World",
  lorebookCategory: "world",
  name,
  description: "",
  content,
  keys,
  secondaryKeys: [],
  tag: "",
  family: "lore",
  secondaryFamilies: [],
  inferredFamily: null,
  enabled: true,
  constant: false,
  locked: false,
  characterFilterMode: "any",
  characterFilterIds: [],
  relationships: {},
});
const gaplessNodes: LmGraphNode[] = [
  loreNode("naruto-ja", "鳴人", ["鳴人"], "木ノ葉の忍。"),
  loreNode("diary-ja", "日記", [], "昨日、鳴人が来た。"),
  loreNode("naruto-th", "นารูโตะ", ["นารูโตะ"], "นินจา"),
  loreNode("diary-th", "บันทึก", [], "วันนี้นารูโตะมาที่หมู่บ้าน"),
  loreNode("li", "Li", ["Li"], "A short name."),
  loreNode("pattern", "Pattern", ["/wren.*/i"], "A regex key."),
  loreNode("mentions", "Notes", [], "Li met Wren by the /wren.*/i sign at Pattern_Hall."),
];
const gaplessMentions = edgeKeysOf(extractMentionEdges(gaplessNodes, []));
assert.ok(gaplessMentions.includes("lore:diary-ja>lore:naruto-ja:鳴人"), "a CJK name inside a sentence");
assert.ok(gaplessMentions.includes("lore:diary-th>lore:naruto-th:นารูโตะ"), "a Thai name inside a sentence");
assert.ok(!gaplessMentions.some((key) => key.startsWith("lore:mentions>lore:li")), "two Latin letters are no term");
assert.ok(!gaplessMentions.includes("lore:mentions>lore:pattern:/wren.*/i"), "a regex key is not text");
assert.ok(!gaplessMentions.includes("lore:mentions>lore:pattern:Pattern"), "_ joins a word, as in Stage 1");

// mentionEdgesOf (a fill's O(n) scan of one entry) gives exactly the full scan's edges touching that node: same
// haystacks (a card's full text included), same id-linked pairs skipped. Fill entry relies on it (H2-1, 2026-12-03).
const edgeKeys = edgeKeysOf;
for (const [fixtureNodes, fixtureExplicit, fixtureScan] of [
  [nodes, explicitEdges, undefined],
  [unicodeNodes, [], undefined],
  [cardAliasNodes, [], extraScan],
  [gaplessNodes, [], undefined],
] as const) {
  const full = extractMentionEdges(fixtureNodes, fixtureExplicit, fixtureScan);
  for (const subject of fixtureNodes) {
    if (subject.nodeType === "lorebook") continue;
    const own = mentionEdgesOf(subject, fixtureNodes, mentionHaystack(subject, fixtureScan), true, {
      scanTextByRef: fixtureScan,
      explicitEdges: fixtureExplicit,
    });
    assert.deepEqual(
      edgeKeys(own),
      edgeKeys(full.filter((edge) => edge.sourceRef === subject.ref || edge.targetRef === subject.ref)),
      `mentionEdgesOf(${subject.ref}) matches the full scan`,
    );
  }
}

// ── Graph filtering, multi-tag survival, card book links, collapsed books ─────
const payload: LmGraphPayload = {
  lorebooks: [
    {
      id: "b1",
      name: "Cyrodiil",
      description: "",
      category: "world",
      enabled: true,
      entryCount: 2,
      characterIds: ["c1"],
      personaIds: [],
      loaded: true,
    },
    {
      id: "b2",
      name: "Misc",
      description: "",
      category: "world",
      enabled: true,
      entryCount: 1,
      characterIds: [],
      personaIds: [],
      loaded: true,
    },
  ],
  nodes,
  explicitEdges,
  mentionEdges,
  danglingRelationshipCount: 0,
};

const b1NoMentions = buildLorebookGraph(payload, {
  lorebookIds: new Set(["b1"]),
  showMentions: false,
  hideOrphans: true,
});
assert.equal(b1NoMentions.nodes.filter((n) => n.nodeType === "lore").length, 2);
assert.ok(b1NoMentions.nodes.some((n) => n.ref === "book:b1"));
assert.ok(!b1NoMentions.nodes.some((n) => n.ref === "char:orphan"));
assert.ok(
  b1NoMentions.edges.some((e) => e.kind === "book_link" && e.sourceRef === "char:c1" && e.targetRef === "book:b1"),
);
assert.equal(defaultFocus(b1NoMentions, null), "book:b1");
assert.deepEqual([...neighbourhood(b1NoMentions, "lore:e1", 1)].sort(), ["lore:e1", "lore:e2"]);

// Multi-tagged entry ("location, faction") survives hiding "location" while "faction" stays visible.
const hiddenLocGraph = buildLorebookGraph(payload, {
  lorebookIds: new Set(["b1"]),
  hiddenFamilies: new Set(["location"]),
});
assert.ok(hiddenLocGraph.nodes.some((n) => n.ref === "lore:e1"));
assert.ok(!hiddenLocGraph.nodes.some((n) => n.ref === "lore:e2"));

const collapsedB1 = buildLorebookGraph(payload, {
  lorebookIds: new Set(["b1", "b2"]),
  collapsedLorebookIds: new Set(["b1"]),
});
assert.ok(!collapsedB1.nodes.some((n) => n.nodeType === "lore" && n.lorebookId === "b1"));
assert.ok(collapsedB1.nodes.some((n) => n.ref === "book:b1" && n.nodeType === "lorebook" && n.collapsed));
assert.ok(
  collapsedB1.edges.some((e) => e.kind === "mention" && e.sourceRef === "lore:e3" && e.targetRef === "book:b1"),
);

// ── Layout determinism and spread scaling ─────────────────────────────────────
const layoutA = layoutGraph(b1NoMentions, 1, 50, 1);
const layoutB = layoutGraph(b1NoMentions, 1, 50, 1);
assert.deepEqual([...layoutA.positions.entries()], [...layoutB.positions.entries()]);

{
  const clusterNodes = Array.from({ length: 12 }, (_, i) => ({
    ...nodes[0]!,
    id: `cluster-${i}`,
    ref: `lore:cluster-${i}`,
    degree: 0,
  }));
  const graph = { nodes: clusterNodes, edges: [] };
  const clusters = new Map(clusterNodes.map((node, i) => [node.ref, `group-${i % 3}`]));
  const plain = layoutGraph(graph).positions;
  const clustered = layoutGraph(graph, 1, undefined, 1, clusters).positions;
  const meanDistance = (positions: typeof plain) => {
    let total = 0,
      count = 0;
    for (let i = 0; i < clusterNodes.length; i++)
      for (let j = i + 1; j < clusterNodes.length; j++) {
        const a = clusterNodes[i]!.ref,
          b = clusterNodes[j]!.ref;
        if (clusters.get(a) !== clusters.get(b)) continue;
        total += Math.hypot(positions.get(a)!.x - positions.get(b)!.x, positions.get(a)!.y - positions.get(b)!.y);
        count++;
      }
    return total / count;
  };
  assert.ok(meanDistance(clustered) < meanDistance(plain), "cluster gravity reduces average intra-group distance");
  assert.equal(new Set([...clustered.values()].map(({ x, y }) => `${x},${y}`)).size, clusterNodes.length);
  for (const point of clustered.values()) assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y));
  assert.deepEqual(
    layoutGraph(
      graph,
      1,
      undefined,
      1,
      new Map([
        ["missing", "group"],
        [clusterNodes[0]!.ref, "group"],
      ]),
    ).positions,
    plain,
    "missing refs and singleton clusters have no effect",
  );
  const card = { ...nodes[2]!, degree: 0 };
  const stub = {
    ...(nodes[0] as LmEntryNode),
    id: "seated",
    ref: "lore:seated",
    relationships: { [card.ref]: "represents" },
    degree: 0,
  };
  const seated = {
    nodes: [...clusterNodes, card, stub],
    edges: [{ sourceRef: stub.ref, targetRef: card.ref, kind: "explicit" as const, relation: "represents" }],
  };
  const byStub = new Map([
    [stub.ref, "group"],
    [clusterNodes[0]!.ref, "group"],
  ]);
  const byCard = new Map([
    [card.ref, "group"],
    [clusterNodes[0]!.ref, "group"],
  ]);
  assert.deepEqual(
    layoutGraph(seated, 1, undefined, 1, byStub).positions,
    layoutGraph(seated, 1, undefined, 1, byCard).positions,
    "cluster memberships follow seated stubs to their card",
  );
  assert.deepEqual(
    layoutGraph(
      seated,
      1,
      undefined,
      1,
      new Map([
        [stub.ref, "group"],
        [card.ref, "group"],
      ]),
    ).positions,
    layoutGraph(seated).positions,
    "two refs sharing one seat are a singleton cluster",
  );
}

const layoutWide = layoutGraph(b1NoMentions, 1, 50, 2.2);
const dist = (p: Map<string, { x: number; y: number }>, a: string, b: string) =>
  Math.hypot(p.get(a)!.x - p.get(b)!.x, p.get(a)!.y - p.get(b)!.y);
assert.ok(
  dist(layoutWide.positions, "lore:e1", "lore:e2") > dist(layoutA.positions, "lore:e1", "lore:e2"),
  "Higher spread factor must increase distance between connected nodes",
);

// ── Stage 1 retrieval simulation: keywords, selective, card inheritance, 1-hop, budgets ──
const simNodes: LmGraphNode[] = [
  {
    nodeType: "character",
    ref: "char:izuku",
    id: "izuku",
    name: "Izuku Midoriya",
    description: "",
    aliases: ["Deku"],
    family: "character",
  },
  {
    nodeType: "lore",
    ref: "lore:const",
    id: "const",
    lorebookId: "b-sim",
    lorebookName: "MHA",
    lorebookCategory: "world",
    name: "World Rules",
    description: "",
    content: "Quirks are superpowers.",
    keys: [],
    secondaryKeys: [],
    tag: "lore",
    family: "lore",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: true,
    locked: false,
    order: 10,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {},
  },
  {
    nodeType: "lore",
    ref: "lore:deku-lore",
    id: "deku-lore",
    lorebookId: "b-sim",
    lorebookName: "MHA",
    lorebookCategory: "world",
    name: "Izuku Entry",
    description: "",
    content: "Deku summary entry.",
    keys: ["Deku", "Izuku"],
    secondaryKeys: [],
    tag: "character",
    family: "character",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "exclude",
    characterFilterIds: ["izuku"],
    relationships: {
      "char:izuku": "represents",
      allmight: "ally_of",
    },
  },
  {
    nodeType: "lore",
    ref: "lore:allmight",
    id: "allmight",
    lorebookId: "b-sim",
    lorebookName: "MHA",
    lorebookCategory: "world",
    name: "All Might",
    description: "",
    content: "Symbol of Peace.",
    keys: ["All Might"],
    secondaryKeys: [],
    tag: "character",
    family: "character",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {
      "deku-lore": "ally_of",
    },
  },
  {
    nodeType: "lore",
    ref: "lore:class1a",
    id: "class1a",
    lorebookId: "b-sim",
    lorebookName: "MHA",
    lorebookCategory: "world",
    name: "Class 1-A",
    description: "",
    content: "Hero course class.",
    keys: ["Class 1-A"],
    secondaryKeys: [],
    tag: "faction",
    family: "faction",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {},
  },
  {
    nodeType: "lore",
    ref: "lore:unrelated-student",
    id: "unrelated-student",
    lorebookId: "b-sim",
    lorebookName: "MHA",
    lorebookCategory: "world",
    name: "Minoru Mineta",
    description: "",
    content: "Grape juice quirk.",
    keys: ["Mineta"],
    secondaryKeys: [],
    tag: "character",
    family: "character",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: { class1a: "member_of" },
  },
  {
    nodeType: "lore",
    ref: "lore:shie-selective",
    id: "shie-selective",
    lorebookId: "b-sim",
    lorebookName: "MHA",
    lorebookCategory: "world",
    name: "Overhaul Raid",
    description: "",
    content: "Hero operation.",
    keys: ["Overhaul"],
    secondaryKeys: ["Villain"],
    selective: true,
    selectiveLogic: "notAny",
    tag: "quest",
    family: "quest",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {},
  },
];

const simPayload: LmGraphPayload = {
  lorebooks: [
    {
      id: "b-sim",
      name: "MHA",
      description: "",
      category: "world",
      enabled: true,
      entryCount: 6,
      tokenBudget: 200,
      characterIds: [],
      personaIds: [],
      loaded: true,
    },
  ],
  nodes: simNodes,
  explicitEdges: [],
  mentionEdges: [],
  danglingRelationshipCount: 0,
};

const simRes = simulateLorebookRetrieval(simPayload, {
  queryText: "We meet Class 1-A before the Overhaul mission.",
  activeCharacterIds: ["izuku"],
  tokenBudget: 2000,
  maxOneHop: 6,
});

assert.ok(
  simRes.activated.some((a) => a.entry.ref === "lore:const"),
  "Constant entry must activate",
);
assert.ok(
  simRes.activated.some((a) => a.entry.ref === "lore:class1a"),
  "Keyword Class 1-A must activate",
);
assert.ok(
  simRes.activated.some((a) => a.entry.ref === "lore:shie-selective"),
  "Selective notAny triggers when Overhaul present and Villain absent",
);
assert.ok(
  simRes.suppressed.some((s) => s.entry.ref === "lore:deku-lore" && s.reason === "excluded_by_card"),
  "Izuku Entry must be suppressed while Izuku card is active",
);
// R1: a lateral (ally_of) only primes, so the active card no longer pulls All Might in by default.
assert.ok(
  !simRes.activated.some((a) => a.entry.ref === "lore:allmight"),
  "an unpinned lateral card link does not pull",
);
// Pinned on one copy, the lateral pulls both ways: one deduplicated card-inherited reason, no arrow.
const pinnedAllyRes = simulateLorebookRetrieval(
  {
    ...simPayload,
    nodes: simNodes.map((node) =>
      node.ref === "lore:deku-lore"
        ? { ...node, relationships: { "char:izuku": "represents", allmight: "ally_of, pin" } }
        : node,
    ),
  },
  {
    queryText: "We meet Class 1-A before the Overhaul mission.",
    activeCharacterIds: ["izuku"],
    tokenBudget: 2000,
    maxOneHop: 6,
  },
);
const allMightSim = pinnedAllyRes.activated.find((a) => a.entry.ref === "lore:allmight");
assert.equal(
  allMightSim?.reasons.filter((r) => r.kind === "card_inherited").length,
  1,
  "Active Izuku card inherits a pinned lateral link once from its suppressed represents entry",
);
assert.ok(
  allMightSim?.reasons.some((r) => r.detail.includes("ally_of (Pin) — Izuku Entry")),
  "a pinned lateral says Pin and has no arrow",
);

const bm25OnlyRes = simulateLorebookRetrieval(simPayload, {
  queryText: "quirks superpowers symbol peace",
  activeCharacterIds: [],
  tokenBudget: 2000,
  maxOneHop: 6,
});
const bm25Reason = bm25OnlyRes.activated
  .find((a) => a.entry.ref === "lore:allmight")
  ?.reasons.find((r) => r.kind === "bm25");
assert.ok(
  bm25Reason?.matchedTerms?.includes("symbol") && bm25Reason.detail.includes('"symbol"'),
  "BM25 reason must surface matched query terms cleanly",
);

// Stopwords like "while", "all", "might", "watches" must not trigger BM25-only false positives,
// while exact keyword phrases ("All Might") still activate cleanly.
const fillerRes = simulateLorebookRetrieval(simPayload, {
  queryText: "While all people might watch something, someone mentions a grape juice quirk.",
  activeCharacterIds: [],
  tokenBudget: 2000,
  maxOneHop: 0,
  maxTextHits: 0,
});
assert.ok(
  !fillerRes.activated.some((a) => a.entry.ref === "lore:unrelated-student"),
  "maxTextHits=0 must suppress BM25-only matches cleanly",
);

const exactPhraseThroughStopwords = simulateLorebookRetrieval(simPayload, {
  queryText: "All Might watches while everyone steps forward.",
  activeCharacterIds: [],
  tokenBudget: 2000,
  maxOneHop: 0,
  maxTextHits: 5,
});
assert.ok(
  exactPhraseThroughStopwords.activated.some(
    (a) => a.entry.ref === "lore:allmight" && a.reasons.some((r) => r.kind === "keyword"),
  ),
  "Exact keyword phrase 'All Might' must still activate even when its words are BM25 stopwords",
);
assert.ok(
  !exactPhraseThroughStopwords.activated.some((a) => a.entry.ref === "lore:class1a"),
  "Entries without non-stopword matches must not false-trigger via stopwords",
);
assert.ok(
  !simRes.activated.some((a) => a.entry.ref === "lore:unrelated-student"),
  "Incoming member_of links from Class 1-A must not flood unrelated students",
);
// Round 5: is_a / member_of follow outgoing links only. Even with words of his own in the scene ("grape juice"),
// Mineta doesn't ride in on Class 1-A; named himself, he brings Class 1-A.
{
  const round5Query = { activeCharacterIds: ["izuku"], tokenBudget: 2000 };
  const withEvidence = simulateLorebookRetrieval(simPayload, {
    ...round5Query,
    queryText: "We meet Class 1-A before the Overhaul mission. Someone spilled grape juice.",
    maxTextHits: 0,
    maxOneHop: 6,
  });
  assert.ok(
    !withEvidence.activated.some((a) => a.entry.ref === "lore:unrelated-student"),
    "kind/group → member never comes in by 1-hop, even with text evidence",
  );
  const named = simulateLorebookRetrieval(simPayload, {
    ...round5Query,
    queryText: "Mineta waits by the gate.",
    maxTextHits: 0,
    maxOneHop: 6,
  });
  const group = named.activated.find((a) => a.entry.ref === "lore:class1a");
  assert.equal(group?.tier, "graph_1hop", "member → group comes in by 1-hop");
  assert.ok(
    group?.reasons.some((r) => r.detail.endsWith("member_of ← Minoru Mineta")),
    JSON.stringify(group?.reasons),
  );
}

// Round 5 (B tests): located_in follows outgoing links only. The World State naming a town brings the town, never
// every place in it; a place named in the scene brings its town.
{
  const template = simNodes.find((node) => node.ref === "lore:class1a") as LmEntryNode;
  const place = (id: string, name: string, relationships: Record<string, string>) => ({
    ...template,
    ref: `lore:${id}`,
    id,
    name,
    keys: [name],
    content: `${name}.`,
    tag: "location",
    family: "location" as const,
    relationships,
  });
  const townPayload: LmGraphPayload = {
    ...simPayload,
    nodes: [place("konoha", "Konoha", {}), place("memorial", "Memorial Stone", { konoha: "located_in" })],
  };
  const inTown = simulateLorebookRetrieval(townPayload, {
    queryText: "They walk on.",
    activeLocationText: "Konoha village streets",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
  });
  assert.ok(
    inTown.activated.some((a) => a.entry.ref === "lore:konoha"),
    "the World State location matches the town",
  );
  assert.ok(
    !inTown.activated.some((a) => a.entry.ref === "lore:memorial"),
    "a town never brings the places located in it",
  );
  const atStone = simulateLorebookRetrieval(townPayload, {
    queryText: "They walk on.",
    activeLocationText: "Memorial Stone",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
  });
  assert.equal(
    atStone.activated.find((a) => a.entry.ref === "lore:konoha")?.tier,
    "graph_1hop",
    "a place brings the town it is located in",
  );
}

// R3 S2 (Ylli, 2026-12-05): the World State reads a place's keys like a keyword hit, so its secondary keys must hold
// too ("Aprida" alone pulled every Aprida place), and brings at most 3 places, the longest match first.
{
  const template = simNodes.find((node) => node.ref === "lore:class1a") as LmEntryNode;
  const place = (id: string, name: string, patch: Partial<LmEntryNode> = {}): LmEntryNode => ({
    ...template,
    ref: `lore:${id}`,
    id,
    name,
    keys: [name],
    selective: false,
    secondaryKeys: [],
    content: `${name}.`,
    tag: "location",
    family: "location",
    relationships: {},
    ...patch,
  });
  const selective = (keys: string[], second: string) =>
    ({ keys, selective: true, selectiveLogic: "andAny", secondaryKeys: [second] }) as const;
  const nodes = [
    place("aprida", "Aprida"),
    place("market", "Aprida - Market District", selective(["Aprida", "Market District"], "Market")),
    place("tavern", "Aprida - Tavern", selective(["Aprida"], "Tavern")),
    place("gate", "West Gate"),
    place("paddock", "Paddock"),
    place("hollow", "Hollow"),
  ];
  const placesAt = (activeLocationText: string) =>
    simulateLorebookRetrieval(
      { ...simPayload, nodes },
      { queryText: "They walk on.", activeLocationText, activeCharacterIds: [], tokenBudget: 2000, maxOneHop: 0 },
    )
      .activated.filter((item) => item.reasons.some((reason) => reason.kind === "location"))
      .map((item) => item.entry.ref);
  assert.deepEqual(placesAt("Aprida — the road out of town"), ["lore:aprida"], "a key alone needs its second key");
  assert.deepEqual(
    placesAt("Market District, Aprida").sort(),
    ["lore:aprida", "lore:market"],
    "a key with its second key matches",
  );
  assert.deepEqual(
    placesAt("Aprida Tavern by the West Gate, paddock hollow").sort(),
    ["lore:aprida", "lore:gate", "lore:paddock"],
    "at most 3 places, the longest match first, then the ref",
  );
  // R3 review fixes: NOT logic holds for the name too, OR ANY matches by a secondary key alone, and keys are measured
  // trimmed.
  const placesIn = (extra: LmEntryNode[], activeLocationText: string) =>
    simulateLorebookRetrieval(
      { ...simPayload, nodes: extra },
      { queryText: "They walk on.", activeLocationText, activeCharacterIds: [], tokenBudget: 2000, maxOneHop: 0 },
    )
      .activated.filter((item) => item.reasons.some((reason) => reason.kind === "location"))
      .map((item) => item.entry.ref);
  const mill = place("mill", "Old Mill", { selective: true, selectiveLogic: "notAny", secondaryKeys: ["ruins"] });
  assert.deepEqual(placesIn([mill], "the Old Mill"), ["lore:mill"]);
  assert.deepEqual(placesIn([mill], "the Old Mill ruins"), [], "NOT logic keeps the name out too");
  const fort = place("fort", "Northern Stronghold", {
    keys: ["Stronghold"],
    selective: true,
    selectiveLogic: "orAny",
    secondaryKeys: ["Fortress"],
  });
  assert.deepEqual(placesIn([fort], "the old Fortress"), ["lore:fort"], "OR ANY: a secondary key alone matches");

  // Selective keyword badges include matched secondary key(s) on AND ANY / AND ALL.
  const tavernKw = place("tavern-kw", "Aprida - Tavern", selective(["Aprida"], "Tavern"));
  const nightAllKw = place("night-kw", "Aprida Night", {
    keys: ["Aprida"],
    selective: true,
    selectiveLogic: "andAll",
    secondaryKeys: ["Tavern", "Night"],
  });
  const notAnyKw = place("not-kw", "Quiet Aprida", {
    keys: ["Aprida"],
    selective: true,
    selectiveLogic: "notAny",
    secondaryKeys: ["Brawl"],
  });
  const orAnyKw = place("or-kw", "Side Gate", {
    keys: ["Gate"],
    selective: true,
    selectiveLogic: "orAny",
    secondaryKeys: ["Alley"],
  });
  const kwBadges = simulateLorebookRetrieval(
    { ...simPayload, nodes: [tavernKw, nightAllKw, notAnyKw, orAnyKw] },
    {
      queryText: "We step into the Aprida Tavern at night through the Alley.",
      activeCharacterIds: [],
      tokenBudget: 2000,
      maxOneHop: 0,
      maxTextHits: 0,
    },
  );
  const kwDetail = (ref: string) =>
    kwBadges.activated.find((i) => i.entry.ref === ref)?.reasons.find((r) => r.kind === "keyword")?.detail;
  assert.equal(kwDetail("lore:tavern-kw"), 'Keyword "Aprida" + "Tavern"');
  assert.equal(kwDetail("lore:night-kw"), 'Keyword "Aprida" + "Tavern", "Night"');
  assert.equal(kwDetail("lore:not-kw"), 'Keyword "Aprida"');
  assert.equal(kwDetail("lore:or-kw"), 'Keyword "Alley"');
  const padded = [
    place("zquay", "Quay", { keys: ["      Mill      "] }),
    place("bridge", "Bridge"),
    place("pier", "Pier"),
    place("tower", "Tower"),
  ];
  assert.deepEqual(
    placesIn(padded, "Mill, Bridge, Pier, Tower").sort(),
    ["lore:bridge", "lore:pier", "lore:tower"],
    "a padded key counts by its trimmed length",
  );

  // R3 S3: a primed entry's secondary key alone fires it only as a whole word, whatever the entry's own setting
  // (Halfling Street's imported "st" fired inside "west").
  const quarter = place("quarter", "Halfling Quarter", { tag: "lore", family: "lore" });
  const street = place("street", "Halfling Street", {
    ...selective(["Halfling Street"], "st"),
    matchWholeWords: false,
    tag: "lore",
    family: "lore",
    relationships: { quarter: "located_in" },
  });
  const streetFires = (queryText: string) =>
    simulateLorebookRetrieval(
      { ...simPayload, nodes: [quarter, street] },
      { queryText, activeCharacterIds: [], tokenBudget: 2000, maxOneHop: 0 },
    ).activated.some((item) => item.entry.ref === "lore:street");
  assert.equal(streetFires("Halfling Quarter, out by the west fence."), false, "no part-word hit");
  assert.equal(streetFires("Halfling Quarter, on Mill St today."), true, "a whole word still fires it");
}

const tightBudgetRes = simulateLorebookRetrieval(simPayload, {
  queryText: "We meet Class 1-A before the Overhaul mission.",
  activeCharacterIds: ["izuku"],
  tokenBudget: 15,
  maxOneHop: 6,
});
assert.ok(
  tightBudgetRes.suppressed.some((s) => s.reason === "over_budget"),
  "Entries exceeding token budget must move to suppressed over_budget",
);

// ── Per-book token budget override (Slice 2b) ─────────────────────────────────
const overriddenBookBudgetRes = simulateLorebookRetrieval(simPayload, {
  queryText: "We meet Class 1-A before the Overhaul mission.",
  activeCharacterIds: ["izuku"],
  tokenBudget: 5000,
  maxOneHop: 6,
  respectBookBudgets: false,
  bookTokenBudgets: { "b-sim": 20 },
});
assert.ok(
  overriddenBookBudgetRes.suppressed.some((s) => s.reason === "over_budget"),
  "Compendium per-book token budget override must cap entries even when global budget is large",
);

// ── One-hop cap counts only activated neighbours; disabled lorebooks are suppressed ──
const simQuery = {
  queryText: "We meet Class 1-A before the Overhaul mission.",
  activeCharacterIds: ["izuku"],
  tokenBudget: 2000,
};
const extraAlly = {
  ...(simNodes.find((n) => n.ref === "lore:allmight") as LmEntryNode),
  ref: "lore:extra-ally",
  id: "extra-ally",
  name: "Extra Ally",
  keys: [],
  relationships: {},
};
const oneHopPayload: LmGraphPayload = {
  ...simPayload,
  nodes: simPayload.nodes
    .map((n) =>
      n.ref === "lore:deku-lore" && n.nodeType === "lore"
        ? { ...n, relationships: { "char:izuku": "represents", allmight: "ally_of, pin", "extra-ally": "member_of" } }
        : n,
    )
    .concat([extraAlly]),
};
const oneHopFull = simulateLorebookRetrieval(oneHopPayload, { ...simQuery, maxOneHop: 6 });
const oneHopActivatedCount = oneHopFull.activated.filter((a) => a.tier === "graph_1hop").length;
assert.ok(oneHopActivatedCount >= 2, "Fixture must activate at least two 1-hop neighbours");
// The badge sits on the neighbour: deku-lore member_of extra-ally reads "member_of ← <Deku>" on Extra Ally (round 4:
// "is_a → Lee Clan" on Clan read as if Clan were a Lee Clan).
{
  const dekuName = (oneHopPayload.nodes.find((n) => n.ref === "lore:deku-lore") as LmEntryNode).name;
  const extra = oneHopFull.activated.find((a) => a.entry.ref === "lore:extra-ally");
  assert.ok(extra, "Extra Ally comes in by 1-hop");
  assert.ok(
    extra?.reasons.some((r) => r.detail.endsWith(`member_of ← ${dekuName}`)),
    `arrow reads from the neighbour: ${(extra?.reasons ?? []).map((r) => r.detail).join(" | ")}`,
  );
}
const oneHopCapped = simulateLorebookRetrieval(oneHopPayload, { ...simQuery, maxOneHop: 1 });
assert.equal(
  oneHopCapped.activated.filter((a) => a.tier === "graph_1hop").length,
  1,
  "One-hop cap must hold exactly the configured number of activated neighbours",
);
assert.ok(
  oneHopCapped.suppressed.some((s) => s.reason === "hop_limit" && s.detail.includes("One-hop limit")),
  "Neighbours beyond the one-hop cap must be suppressed with a clear reason",
);
// Invalid numeric options remain bounded instead of disabling budget/cap comparisons.
for (const invalid of [NaN, Infinity, -Infinity, -1]) {
  const invalidBudget = simulateLorebookRetrieval(oneHopPayload, { ...simQuery, maxOneHop: 6, tokenBudget: invalid });
  assert.ok(Number.isFinite(invalidBudget.tokenBudget) && invalidBudget.tokenBudget > 0);
  assert.ok(invalidBudget.totalTokens <= invalidBudget.tokenBudget);
  const invalidHop = simulateLorebookRetrieval(oneHopPayload, { ...simQuery, maxOneHop: invalid });
  assert.equal(invalidHop.activated.filter((a) => a.tier === "graph_1hop").length, 0);
  const invalidText = simulateLorebookRetrieval(oneHopPayload, { ...simQuery, maxOneHop: 0, maxTextHits: invalid });
  const defaultText = simulateLorebookRetrieval(oneHopPayload, {
    ...simQuery,
    maxOneHop: 0,
    maxTextHits: invalid < 0 && Number.isFinite(invalid) ? 0 : 5,
  });
  assert.deepEqual(invalidText.activated, defaultText.activated);
}
assert.equal(simulateLorebookRetrieval(oneHopPayload, { ...simQuery, maxOneHop: 0, tokenBudget: 0 }).tokenBudget, 1);
assert.ok(isImpliedMutualLink("char:izuku", " FAMILY_OF "));
assert.ok(isImpliedMutualLink("persona:user", " LOVER_OF "));
assert.ok(!isImpliedMutualLink("lore:deku-lore", "ally_of"));
assert.deepEqual(
  [...SYMMETRIC_RELATIONS],
  LM_RELATIONS.filter((r) => r.bucket === "lateral").map((r) => r.value),
);
assert.deepEqual(Object.fromEntries(LM_RELATIONS.map((r) => [r.value, r.weight])), {
  related_to: 0.4,
  part_of: 1,
  is_a: 0.75,
  member_of: 0.75,
  leads: 0.8,
  located_in: 0.85,
  near: 0.5,
  belongs_to: 0.7,
  uses: 0.7,
  family_of: 0.6,
  lover_of: 0.6,
  ally_of: 0.55,
  rival_of: 0.55,
  needs: 0,
  represents: 0.4,
});
// R1 buckets (2026-12-04): owns and has are gone; belongs_to (item → owner) and near are in.
assert.deepEqual(Object.fromEntries(LM_RELATIONS.map((r) => [r.value, r.bucket])), {
  related_to: "lateral",
  part_of: "hierarchical",
  is_a: "hierarchical",
  member_of: "hierarchical",
  leads: "hierarchical",
  located_in: "hierarchical",
  near: "lateral",
  belongs_to: "hierarchical",
  uses: "uses",
  family_of: "lateral",
  lover_of: "lateral",
  ally_of: "lateral",
  rival_of: "lateral",
  needs: "structural",
  represents: "structural",
});
// The pull policy is the spec: [relation, direction seen from the seed, pull] → [pulls, primes].
for (const [relation, direction, pull, pulls, primes] of [
  ["located_in", "out", null, true, false],
  ["located_in", "in", null, false, true],
  ["located_in", "out", "weak", false, true],
  ["located_in", "in", "weak", false, true],
  ["located_in", "in", "pin", true, false],
  ["part_of", "in", "pin", true, false],
  ["belongs_to", "out", null, true, false],
  ["belongs_to", "in", null, false, true],
  ["leads", "out", null, true, false],
  ["leads", "in", null, false, true],
  ["family_of", "both", null, false, true],
  ["family_of", "both", "weak", false, true],
  ["family_of", "both", "pin", true, false],
  ["near", "both", null, false, true],
  ["uses", "out", null, false, true],
  ["uses", "out", "pin", true, false],
  ["uses", "in", null, false, false],
  ["uses", "in", "pin", false, false],
  ["owns", "out", "pin", false, false],
  ["has", "out", null, false, false],
  ["needs", "out", "pin", false, false],
  ["represents", "out", null, false, false],
] as const) {
  const policy = linkPolicy(relation, direction, pull);
  assert.deepEqual([policy.pulls, policy.primes], [pulls, primes], `${relation} ${direction} ${pull ?? "default"}`);
}
// Summary lines: [relation, direction seen from the parent, pull, ticked optional relations] → listed?
for (const [relation, direction, pull, optional, listed] of [
  ["located_in", "in", null, [], true],
  ["located_in", "out", null, [], false],
  ["located_in", "out", "weak", [], true],
  ["part_of", "in", "pin", [], true],
  ["member_of", "in", null, [], true],
  ["belongs_to", "in", null, [], true],
  ["belongs_to", "out", null, [], false],
  ["leads", "in", null, [], false],
  ["leads", "in", null, ["leads"], true],
  ["leads", "out", null, ["leads"], false],
  ["is_a", "in", null, ["is_a"], true],
  ["is_a", "in", null, [], false],
  ["uses", "out", null, ["uses"], true],
  ["uses", "in", null, ["uses"], false],
  ["uses", "out", null, [], false],
  ["family_of", "both", null, [], true],
  ["related_to", "both", null, [], true],
  ["owns", "out", null, ["uses"], false],
  ["represents", "out", null, [], false],
] as const) {
  assert.equal(
    summarizesLink(relation, direction, pull, new Set(optional)),
    listed,
    `summary ${relation} ${direction} ${pull ?? "default"} [${optional.join(",")}]`,
  );
}

// The one-hop cap must also hold under a tight token budget.
const oneHopTight = simulateLorebookRetrieval(oneHopPayload, { ...simQuery, maxOneHop: 1, tokenBudget: 15 });
assert.ok(
  oneHopTight.activated.filter((a) => a.tier === "graph_1hop").length <= 1,
  "One-hop cap must hold under a tight token budget",
);

// Backfill: inflate the top-ranked neighbour past the budget; the next neighbour must take the single slot.
{
  const ranked = oneHopFull.activated.filter((a) => a.tier === "graph_1hop");
  const top = ranked[0]!;
  const second = ranked[1]!;
  const inflated: LmGraphPayload = {
    ...oneHopPayload,
    nodes: oneHopPayload.nodes.map((n) =>
      n.ref === top.entry.ref && n.nodeType === "lore" ? { ...n, content: n.content + " lore".repeat(4000) } : n,
    ),
  };
  const nonHopTokens = oneHopFull.activated
    .filter((a) => a.tier !== "graph_1hop")
    .reduce((sum, a) => sum + a.tokens, 0);
  const backfill = simulateLorebookRetrieval(inflated, {
    ...simQuery,
    maxOneHop: 1,
    tokenBudget: nonHopTokens + second.tokens + 5,
  });
  const backfillHops = backfill.activated.filter((a) => a.tier === "graph_1hop");
  assert.equal(backfillHops.length, 1, "One slot must still be filled when the top neighbour is over budget");
  assert.notEqual(backfillHops[0]!.entry.ref, top.entry.ref, "The over-budget top neighbour must not activate");
}

// Relation catalog and the symmetric set used for implied-mutual card links must agree.
for (const relation of LM_RELATIONS) {
  assert.equal(
    SYMMETRIC_RELATIONS.has(relation.value),
    relation.bucket === "lateral",
    `Relation ${relation.value}: the lateral bucket must match SYMMETRIC_RELATIONS`,
  );
}
assert.ok(!LM_RELATION_VALUES.includes("owns") && !LM_RELATION_VALUES.includes("has"), "owns and has are gone");
assert.ok(
  ["belongs_to", "near"].every((rel) => LM_RELATION_VALUES.includes(rel)),
  "belongs_to and near are offered",
);
assert.ok(LM_RELATION_VALUES.includes("is_a") && LM_RELATION_VALUES.includes("leads"), "is_a and leads are offered");
assert.ok(
  ["uses", "family_of", "lover_of"].every((rel) => LM_RELATION_VALUES.includes(rel)),
  "uses, family_of and lover_of are offered",
);
assert.ok(
  ["family_of", "lover_of"].every((rel) => SYMMETRIC_RELATIONS.has(rel)),
  "family_of and lover_of are symmetric",
);

// ── D2 Relation semantics (R1): hierarchical pulls along its arrow, uses primes, Pin pulls, pinned part_of 2-hop ──
{
  const tpl = simNodes.find((n) => n.ref === "lore:class1a") as LmEntryNode;
  const makeEntry = (id: string, name: string, overrides: Partial<LmEntryNode> = {}): LmEntryNode => ({
    ...tpl,
    ref: `lore:${id}`,
    id,
    name,
    keys: [name],
    secondaryKeys: [],
    content: `${name} details.`,
    tag: "lore",
    family: "lore",
    relationships: {},
    ...overrides,
  });

  // 1) part_of pulls along its arrow and primes against it, plus primed secondary key unlock. An old two-way pair is
  // two links: each side's own copy still pulls the other.
  const kitty = makeEntry("kitty", "Kitty", {
    keys: ["Kitty"],
    relationships: { "kitty-rl": "part_of" },
  });
  const kittyRl = makeEntry("kitty-rl", "Kitty RL", {
    keys: ["Kitty RL"],
    relationships: { kitty: "part_of" },
  });
  const kittyAbilities = makeEntry("kitty-abilities", "Kitty - Abilities", {
    keys: ["Kitty"],
    secondaryKeys: ["phase", "intangible"],
    selective: true,
    selectiveLogic: "andAny",
    relationships: { kitty: "part_of" },
  });
  const partOfPayload: LmGraphPayload = { ...simPayload, nodes: [kitty, kittyRl, kittyAbilities] };

  const kittyOnly = simulateLorebookRetrieval(partOfPayload, {
    queryText: "Kitty walks into the kitchen.",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
    maxTextHits: 0,
  });
  assert.ok(
    kittyOnly.activated.some((a) => a.entry.ref === kittyRl.ref),
    "Kitty's own part_of link pulls Kitty RL",
  );
  assert.ok(
    !kittyOnly.activated.some((a) => a.entry.ref === kittyAbilities.ref),
    "1-way part_of does not auto-dump ability sheet when parent is active",
  );

  // D4: Selective entries with secondaryKeys must not bypass primary+secondary gating via BM25 or semantic hits.
  const kittyBm25BypassCheck = simulateLorebookRetrieval(partOfPayload, {
    queryText: "Kitty stands ready in the kitchen.",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
    maxTextHits: 5,
    semanticScores: { [kittyAbilities.ref]: 0.95 },
  });
  assert.ok(
    !kittyBm25BypassCheck.activated.some((a) => a.entry.ref === kittyAbilities.ref),
    "selective + secondaryKeys stays excluded from BM25 and semantic fallback without secondary key match",
  );

  const kittyAbilityDirect = simulateLorebookRetrieval(partOfPayload, {
    queryText: "Kitty can phase cleanly.",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
    maxTextHits: 0,
  });
  assert.ok(
    kittyAbilityDirect.activated.some((a) => a.entry.ref === kitty.ref),
    "ability sheet pulls parent via 1-way part_of",
  );

  const primedUnlock = simulateLorebookRetrieval(partOfPayload, {
    queryText: "Kitty stands ready. Can you phase through the wall?",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
    maxTextHits: 0,
  });
  const unlockedAbilities = primedUnlock.activated.find((a) => a.entry.ref === kittyAbilities.ref);
  assert.ok(
    unlockedAbilities,
    "active Kitty primes Kitty - Abilities so secondary key 'phase' unlocks even without 'Kitty'",
  );
  // Also verify without the word "Kitty" in queryText via card/seed or secondary-only phrase:
  const primedNoPrimaryName = simulateLorebookRetrieval(
    {
      ...simPayload,
      nodes: [
        makeEntry("kitty-card-host", "Shadowcat", {
          keys: [],
          characterFilterMode: "exclude",
          characterFilterIds: ["shadowcat"],
          relationships: { "char:shadowcat": "represents" },
        }),
        makeEntry("phase-sheet", "Shadowcat - Abilities", {
          keys: ["Shadowcat"],
          secondaryKeys: ["phase", "intangible"],
          selective: true,
          selectiveLogic: "andAny",
          relationships: { "kitty-card-host": "part_of" },
        }),
        {
          nodeType: "character",
          ref: "char:shadowcat",
          id: "shadowcat",
          name: "Shadowcat",
          description: "",
          aliases: [],
          family: "character",
        },
      ],
    },
    {
      queryText: "Can you phase through the wall?",
      activeCharacterIds: ["shadowcat"],
      tokenBudget: 2000,
      maxOneHop: 6,
      maxTextHits: 0,
    },
  );
  const unlockedNoName = primedNoPrimaryName.activated.find((a) => a.entry.ref === "lore:phase-sheet");
  assert.ok(
    unlockedNoName,
    "active Character Card primes sub-sheet so secondary key fires without primary key in chat",
  );
  assert.ok(unlockedNoName.reasons.some((r) => r.kind === "keyword"));
  assert.ok(unlockedNoName.reasons.some((r) => r.kind === "primed"));
  assert.equal(gateCandidates(primedNoPrimaryName).length, 0, "keyword + primed is trusted and skips Stage 2 gate");
  assert.ok(unlockedAbilities?.reasons.some((r) => r.kind === "keyword"));

  // 2) Primed BM25 boost lets a borderline linked child beat bm25Floor when primed, stays out when unprimed
  const fillerEntries = Array.from({ length: 12 }, (_, idx) =>
    makeEntry(`filler-${idx}`, `Filler ${idx}`, {
      keys: [`unique_filler_${idx}`],
      content: `Unrelated dungeon topic ${idx}.`,
    }),
  );
  const beaconParent = makeEntry("beacon-parent", "Beacon Tower", {
    keys: ["Beacon Tower"],
    content: "Signal watchtower.",
  });
  const borderlineChild = makeEntry("borderline-child", "Tower Bells", {
    keys: ["Tower Bells"],
    content: "Heavy iron bronze chimes rung during midnight storm.",
    relationships: { "beacon-parent": "part_of" },
  });
  const strongHit = makeEntry("strong-hit", "Midnight Storm", {
    keys: ["unrelated-key"],
    content: "Midnight storm thunder lightning blizzard storm.",
  });
  const bm25PrimePayload: LmGraphPayload = {
    ...simPayload,
    nodes: [beaconParent, borderlineChild, strongHit, ...fillerEntries],
  };
  const unprimedBm25 = simulateLorebookRetrieval(bm25PrimePayload, {
    queryText: "A fierce midnight thunder blizzard lightning storm hits the harbor.",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
    maxTextHits: 5,
  });
  assert.ok(
    !unprimedBm25.activated.some((a) => a.entry.ref === borderlineChild.ref),
    "borderline child stays below relative BM25 floor when parent is inactive",
  );
  const primedBm25 = simulateLorebookRetrieval(bm25PrimePayload, {
    queryText: "At Beacon Tower, a fierce midnight thunder blizzard lightning storm hits the harbor.",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
    maxTextHits: 5,
  });
  const boosted = primedBm25.activated.find((a) => a.entry.ref === borderlineChild.ref);
  assert.ok(boosted, "active parent primes borderline child over relaxed BM25 floor");
  assert.ok(boosted.reasons.some((r) => r.kind === "primed"));
  assert.ok(
    gateCandidates(primedBm25).some((item) => item.entry.ref === borderlineChild.ref),
    "bm25 + primed remains eligible for Stage 2 verification",
  );

  // 3) uses primes the ability and a pinned uses pulls it; belongs_to (item → owner) pulls the owner and the owner
  // primes it; a stored owns is inert.
  const wizard = makeEntry("wizard", "Merlin", {
    keys: ["Merlin"],
    relationships: { fireball: "uses", excal: "owns", staff: "uses, pin" },
  });
  const staff = makeEntry("staff", "Elder Staff", { keys: ["Elder Staff"] });
  const fireball = makeEntry("fireball", "Fireball", {
    keys: ["Fireball"],
    secondaryKeys: ["ignite"],
  });
  const excal = makeEntry("excal", "Iron Sword", {
    keys: ["Iron Sword"],
    secondaryKeys: ["gleams"],
    selective: true,
    selectiveLogic: "andAny",
  });
  const amulet = makeEntry("amulet", "Amulet", {
    keys: ["Amulet"],
    secondaryKeys: ["glows"],
    selective: true,
    selectiveLogic: "andAny",
    relationships: { wizard: "belongs_to" },
  });
  const possPayload: LmGraphPayload = { ...simPayload, nodes: [wizard, staff, fireball, excal, amulet] };

  const wizardActive = simulateLorebookRetrieval(possPayload, {
    queryText: "Merlin adjusts his hat.",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
    maxTextHits: 0,
  });
  assert.ok(!wizardActive.activated.some((a) => a.entry.ref === fireball.ref), "1-way uses does not auto-pull spell");
  assert.ok(!wizardActive.activated.some((a) => a.entry.ref === excal.ref), "a stored owns does not pull");
  assert.ok(!wizardActive.activated.some((a) => a.entry.ref === amulet.ref), "the owner does not pull its item");
  assert.ok(
    wizardActive.activated.some((a) => a.entry.ref === staff.ref),
    "a pinned uses pulls the ability",
  );
  const merlinRun = (queryText: string) =>
    simulateLorebookRetrieval(possPayload, {
      queryText,
      activeCharacterIds: [],
      tokenBudget: 2000,
      maxOneHop: 6,
      maxTextHits: 0,
    }).activated.map((a) => a.entry.ref);
  assert.ok(merlinRun("Merlin's pendant glows.").includes(amulet.ref), "the owner primes its belongs_to item");
  assert.ok(!merlinRun("Merlin's blade gleams.").includes(excal.ref), "a stored owns primes nothing");
  assert.ok(merlinRun("The Amulet glows.").includes(wizard.ref), "a belongs_to item pulls its owner");

  const fireballMentioned = simulateLorebookRetrieval(possPayload, {
    queryText: "A Fireball explodes.",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
    maxTextHits: 0,
  });
  assert.ok(
    !fireballMentioned.activated.some((a) => a.entry.ref === wizard.ref),
    "1-way uses reverse never dumps user",
  );

  const wizardCastsIgnite = simulateLorebookRetrieval(possPayload, {
    queryText: "Merlin gestures to ignite the brazier.",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
    maxTextHits: 0,
  });
  assert.ok(
    wizardCastsIgnite.activated.some((a) => a.entry.ref === fireball.ref),
    "1-way uses primes Fireball so its secondary key triggers when relevant",
  );

  // 4) leads (Person → Group) pulls the group; the group primes its leader
  const queen = makeEntry("queen", "Syliveera", { keys: ["Syliveera"], relationships: { court: "leads" } });
  const court = makeEntry("court", "Unseelie Court", { keys: ["Unseelie Court"] });
  const partner = makeEntry("partner", "Elric", { keys: ["Elric"], relationships: { queen: "lover_of" } });
  const leadsPayload: LmGraphPayload = { ...simPayload, nodes: [queen, court, partner] };

  const atCourt = simulateLorebookRetrieval(leadsPayload, {
    queryText: "Inside the Unseelie Court halls.",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
    maxTextHits: 0,
  });
  assert.ok(!atCourt.activated.some((a) => a.entry.ref === queen.ref), "1-way leads does not dump leader from faction");

  const queenSpeaks = simulateLorebookRetrieval(leadsPayload, {
    queryText: "Syliveera enters.",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 6,
    maxTextHits: 0,
  });
  assert.ok(
    queenSpeaks.activated.some((a) => a.entry.ref === court.ref),
    "1-way leads pulls led faction",
  );

  // 5) pinned part_of 2-hop hitchhike: a pulled entry brings its pinned sections, one step
  const stu = makeEntry("stu", "Deku", { keys: ["Deku"], relationships: { ua1a: "member_of" } });
  const ua1a = makeEntry("ua1a", "Class 1-A", { keys: ["Class 1-A"] });
  const roster = makeEntry("roster", "Class 1-A Roster", {
    keys: ["Class 1-A Roster"],
    relationships: { ua1a: "part_of, pin" },
  });
  const subNote = makeEntry("sub-note", "Homeroom Note", {
    keys: ["Homeroom Note"],
    relationships: { ua1a: "part_of" },
  });
  const hitchRes = simulateLorebookRetrieval(
    { ...simPayload, nodes: [stu, ua1a, roster, subNote] },
    { queryText: "Deku arrives.", activeCharacterIds: [], tokenBudget: 2000, maxOneHop: 6, maxTextHits: 0 },
  );
  assert.ok(
    hitchRes.activated.some((a) => a.entry.ref === ua1a.ref),
    "member_of pulls 1-hop group",
  );
  assert.ok(
    hitchRes.activated.some((a) => a.entry.ref === roster.ref),
    "a pinned part_of section hitchhikes as 2-hop",
  );
  assert.ok(
    hitchRes.activated
      .find((a) => a.entry.ref === roster.ref)
      ?.reasons.some((r) => r.detail === "2-hop part_of (Pin) → Class 1-A"),
  );
  assert.ok(!hitchRes.activated.some((a) => a.entry.ref === subNote.ref), "an unpinned part_of does not hitchhike");

  // R1 S3: a pinned part_of skips the "Extra linked entries" cap; every other link counts, pins sorted first.
  const capRun = (nodes: LmEntryNode[], queryText: string, maxOneHop = 1) =>
    simulateLorebookRetrieval(
      { ...simPayload, nodes },
      { queryText, activeCharacterIds: [], tokenBudget: 4000, maxOneHop, maxTextHits: 0 },
    );
  const refsOf = (res: ReturnType<typeof simulateLorebookRetrieval>) => res.activated.map((a) => a.entry.ref).sort();
  const hopLimited = (res: ReturnType<typeof simulateLorebookRetrieval>) =>
    res.suppressed.filter((s) => s.reason === "hop_limit").map((s) => s.entry.ref);
  const guard = makeEntry("guard", "Harbor Guard", { relationships: { town: "located_in", guild: "member_of" } });
  const harborTown = makeEntry("town", "North Harbor");
  const guild = makeEntry("guild", "Watch Guild");
  const gear = makeEntry("gear", "Harbor Guard - Gear", { keys: [], relationships: { guard: "part_of, pin" } });
  const ranks = makeEntry("ranks", "Harbor Guard - Ranks", { keys: [], relationships: { guard: "part_of, pin" } });
  const sections = capRun([guard, harborTown, guild, gear, ranks], "The Harbor Guard marches.");
  assert.deepEqual(
    refsOf(sections),
    [gear.ref, guard.ref, ranks.ref, harborTown.ref].sort(),
    "both pinned sections pack past a cap of 1; the stronger ordinary link takes the one slot",
  );
  assert.deepEqual(hopLimited(sections), [guild.ref], "the other ordinary link hits the cap");
  assert.deepEqual(
    refsOf(capRun([guard, harborTown, guild, gear, ranks], "The Harbor Guard marches.", 0)),
    [guard.ref],
    "Extra linked entries 0 still turns every link pull off, pinned sections too",
  );

  const pinnedFriend = makeEntry("friend", "Old Friend", { keys: [] });
  const friendly = { ...guard, relationships: { town: "located_in", friend: "ally_of, pin" } };
  const pinsFirst = capRun([friendly, harborTown, pinnedFriend], "The Harbor Guard marches.");
  assert.ok(refsOf(pinsFirst).includes(pinnedFriend.ref), "a pin sorts ahead of a heavier ordinary link");
  assert.deepEqual(hopLimited(pinsFirst), [harborTown.ref], "a pinned lateral still takes a slot");

  // A child reachable by an ordinary hop and a pinned path takes no slot, once.
  const alpha = makeEntry("alpha", "Alpha Post", { relationships: { child: "located_in", depot: "member_of" } });
  const beta = makeEntry("beta", "Beta Hall");
  const child = makeEntry("child", "Shared Child", { keys: [], relationships: { beta: "part_of, pin" } });
  const depot = makeEntry("depot", "Supply Depot", { keys: [] });
  const twoPaths = capRun([alpha, beta, child, depot], "Alpha Post and Beta Hall.");
  assert.deepEqual(refsOf(twoPaths), [alpha.ref, beta.ref, child.ref, depot.ref].sort());
  const childItem = twoPaths.activated.find((a) => a.entry.ref === child.ref)!;
  assert.equal(twoPaths.activated.filter((a) => a.entry.ref === child.ref).length, 1);
  assert.deepEqual(childItem.viaRefs.sort(), [alpha.ref, beta.ref].sort(), "both paths are on the one item");
  assert.ok(childItem.reasons.some((r) => r.relation === "part_of" && r.pull === "pin"));
  assert.equal(countsAgainstHopCap(childItem), false);
  assert.equal(countsAgainstHopCap(twoPaths.activated.find((a) => a.entry.ref === depot.ref)!), true);

  // A pin cycle pulls nothing without a seed, and one step from a seed.
  const ringA = makeEntry("ring-a", "Ring Alpha", { relationships: { "ring-b": "part_of, pin" } });
  const ringB = makeEntry("ring-b", "Ring Beta", { keys: [], relationships: { "ring-c": "part_of, pin" } });
  const ringC = makeEntry("ring-c", "Ring Gamma", { keys: [], relationships: { "ring-a": "part_of, pin" } });
  assert.deepEqual(refsOf(capRun([ringA, ringB, ringC], "Nothing happens here.", 6)), [], "a seedless pin cycle");
  assert.deepEqual(refsOf(capRun([ringA, ringB, ringC], "Ring Alpha hums.", 6)), [ringA.ref, ringB.ref, ringC.ref]);

  // A 2-hop section sorts ahead of its unpinned parent as a pin, but packs right after it.
  const scout = makeEntry("scout", "Harbor Scout", { relationships: { town: "located_in" } });
  const townGear = makeEntry("town-gear", "North Harbor - Docks", {
    keys: [],
    relationships: { town: "part_of, pin" },
  });
  const hitchFirst = capRun([scout, harborTown, townGear], "The Harbor Scout waits.");
  assert.deepEqual(refsOf(hitchFirst), [scout.ref, harborTown.ref, townGear.ref].sort());
  const hitchOrder = hitchFirst.activated.map((a) => a.entry.ref);
  assert.ok(hitchOrder.indexOf(harborTown.ref) < hitchOrder.indexOf(townGear.ref), "the section follows its parent");
  assert.equal(
    hitchFirst.activated.find((a) => a.entry.ref === townGear.ref)?.reasons[0]?.pull,
    "pin",
    "the 2-hop reason says it came along a pin",
  );

  // D6: loose seeds need 3.5; needs gates never pull their own prerequisites.
  const fel = makeEntry("fel", "Fel");
  const belongings = makeEntry("belongings", "Fel's Belongings", {
    keys: ["belongings"],
    content: "kitty kitty kitty",
    relationships: { fel: "part_of, needs" },
  });
  const runNeeds = (entries: LmEntryNode[], overrides: Partial<Parameters<typeof simulateLorebookRetrieval>[1]> = {}) =>
    simulateLorebookRetrieval(
      { ...simPayload, nodes: entries },
      {
        queryText: "kitty",
        activeCharacterIds: [],
        tokenBudget: 4000,
        maxOneHop: 10,
        maxTextHits: 6,
        bm25Strictness: "loose",
        ...overrides,
      },
    );
  const background = Array.from({ length: 24 }, (_, i) => makeEntry(`background-${i}`, `Background ${i}`));
  const looseSeed = { ...belongings, relationships: { fel: "part_of" } };
  const weak = runNeeds([looseSeed, fel, ...background.slice(0, 4)], { looseMatchesPullLinks: true });
  const strongDefault = runNeeds([looseSeed, fel, ...background]);
  const strong = runNeeds([looseSeed, fel, ...background], { looseMatchesPullLinks: true });
  const weakHit = weak.activated.find((item) => item.entry.ref === belongings.ref)!;
  const strongLooseHit = strong.activated.find((item) => item.entry.ref === belongings.ref)!;
  assert.ok(weakHit && weakHit.score < 3.5, `weak BM25 fixture: ${weakHit?.score}`);
  assert.ok(strongLooseHit && strongLooseHit.score >= 3.5, `strong BM25 fixture: ${strongLooseHit?.score}`);
  assert.ok(!weak.activated.some((item) => item.entry.ref === fel.ref));
  assert.ok(
    !strongDefault.activated.some((item) => item.entry.ref === fel.ref),
    "loose matches do not pull 1-hop links by default",
  );
  assert.equal(strong.activated.find((item) => item.entry.ref === fel.ref)?.tier, "graph_1hop");
  const blocked = runNeeds([belongings, fel, ...background], { looseMatchesPullLinks: true });
  assert.ok(!blocked.activated.some((item) => item.entry.ref === fel.ref), "blocked loose seed cannot leak Fel");
  assert.equal(blocked.suppressed.find((item) => item.entry.ref === belongings.ref)?.detail, "Requires Fel");
  const keywordOpen = runNeeds([belongings, fel], { queryText: "Fel belongings" });
  assert.ok(keywordOpen.activated.some((item) => item.entry.ref === belongings.ref));
  const personaStub = { ...fel, relationships: { "persona:fel": "represents" } };
  const personaOpen = runNeeds([belongings, personaStub], { activePersonaId: "fel", queryText: "belongings" });
  assert.ok(personaOpen.activated.some((item) => item.entry.ref === belongings.ref));
  const standalone = { ...belongings, relationships: { fel: "needs" } };
  assert.ok(
    !runNeeds([standalone, fel], { queryText: "belongings" }).activated.some((item) => item.entry.ref === fel.ref),
    "standalone gate never pulls",
  );
  assert.ok(
    runNeeds([standalone, fel], { queryText: "Fel belongings" }).activated.some(
      (item) => item.entry.ref === standalone.ref,
    ),
  );
  const caller = makeEntry("caller", "Caller", { relationships: { fel: "part_of" } });
  const hopOpen = runNeeds([standalone, fel, caller], { queryText: "Caller belongings" });
  assert.equal(
    hopOpen.activated.find((item) => item.entry.ref === standalone.ref)?.tier,
    "direct",
    "1-hop prerequisite re-admits original direct hit",
  );
  for (const kind of ["char", "persona"] as const) {
    const cardGate = { ...standalone, relationships: { [`${kind}:fel`]: "needs" } };
    const stub = { ...fel, relationships: { [`${kind}:fel`]: "represents" } };
    const activeContext = kind === "char" ? { activeCharacterIds: ["fel"] } : { activePersonaId: "fel" };
    for (const gated of [cardGate, standalone]) {
      assert.ok(
        runNeeds([gated, stub], { queryText: "belongings", ...activeContext }).activated.some(
          (item) => item.entry.ref === gated.ref,
        ),
      );
    }
    assert.ok(
      !runNeeds([cardGate, stub], { queryText: "belongings" }).activated.some(
        (item) => item.entry.ref === cardGate.ref,
      ),
      "mentioning an inactive entity is insufficient",
    );
    const disabledStub = { ...stub, enabled: false };
    assert.ok(
      !runNeeds([standalone, disabledStub], { queryText: "belongings", ...activeContext }).activated.some(
        (item) => item.entry.ref === standalone.ref,
      ),
    );
  }
  const location = makeEntry("location-a", "Location A", { family: "location", tag: "location" });
  const constant = makeEntry("constant-needs", "Constant Gate", {
    constant: true,
    relationships: { "location-a": "needs" },
  });
  assert.ok(
    !runNeeds([constant, location], { queryText: "" }).activated.some((item) => item.entry.ref === constant.ref),
  );
  assert.ok(
    runNeeds([constant, location], { queryText: "", currentLocationEntryRefs: [location.ref] }).activated.some(
      (item) => item.entry.ref === constant.ref,
    ),
  );
  const kittyTarget = makeEntry("kitty-target", "Kitty Target");
  for (const mode of ["needs", "needs_any"] as const) {
    const gate = { ...constant, relationships: { fel: mode, "kitty-target": mode } };
    const res = runNeeds([gate, fel, kittyTarget], { queryText: "Fel" });
    assert.equal(
      res.activated.some((item) => item.entry.ref === gate.ref),
      mode === "needs_any",
    );
    assert.ok(
      runNeeds([gate, fel, kittyTarget], { queryText: "Fel Kitty Target" }).activated.some(
        (item) => item.entry.ref === gate.ref,
      ),
    );
    const neither = runNeeds([gate, fel, kittyTarget], { queryText: "" });
    assert.equal(
      neither.suppressed.find((item) => item.entry.ref === gate.ref)?.detail,
      mode === "needs" ? "Requires Fel and Kitty Target" : "Requires any of: Fel, Kitty Target",
    );
  }
  const overBudget = runNeeds([constant, { ...location, content: "enormous ".repeat(1000) }], {
    queryText: "Location A",
    tokenBudget: 100,
  });
  assert.ok(overBudget.suppressed.some((item) => item.entry.ref === location.ref && item.reason === "over_budget"));
  assert.ok(overBudget.suppressed.some((item) => item.entry.ref === constant.ref && item.reason === "needs"));
  assert.equal(
    overBudget.totalTokens,
    overBudget.activated.reduce((sum, item) => sum + item.tokens, 0),
  );
  const hopParent = makeEntry("hop-parent", "Hop Parent", {
    keys: [],
    relationships: { "location-a": "needs" },
  });
  const hopChild = makeEntry("hop-child", "Hop Child", { keys: [], relationships: { "hop-parent": "part_of, pin" } });
  const hopCaller = { ...caller, relationships: { "hop-parent": "part_of" } };
  const prunedHitch = runNeeds([hopCaller, hopParent, hopChild, { ...location, content: "enormous ".repeat(1000) }], {
    queryText: "Caller Location A",
    tokenBudget: 150,
    maxTextHits: 0,
  });
  assert.ok(prunedHitch.suppressed.some((item) => item.entry.ref === hopParent.ref && item.reason === "needs"));
  assert.ok(
    prunedHitch.suppressed.some((item) => item.entry.ref === hopChild.ref && item.reason === "needs"),
    "hitchhiker loses a parent pruned by needs",
  );

  const selfGate = { ...constant, relationships: { "constant-needs": "needs" } };
  assert.ok(!runNeeds([selfGate]).activated.length, "self-needs never satisfies itself");
  const cascade = makeEntry("cascade", "Cascade", { constant: true, relationships: { "constant-needs": "needs" } });
  const chained = runNeeds([cascade, constant, location], { queryText: "" });
  assert.ok(!chained.activated.length, "fixed-point removal closes prerequisite chains");

  // Codex D6 review P2 fixes: blocked parent cannot prime child; blocked card stub cannot pull missing prereq; budget skips retry after pruning gated constants.
  const primeParent = makeEntry("prime-parent", "PrimeParent", {
    keys: ["PrimeParent"],
    relationships: { missing: "needs" },
  });
  const primeChild = makeEntry("prime-child", "PrimeChild", {
    keys: [],
    secondaryKeys: ["condition"],
    selective: true,
    relationships: { "prime-parent": "belongs_to" },
  });
  const primedBlocked = runNeeds([primeParent, primeChild], { queryText: "PrimeParent condition", maxTextHits: 0 });
  assert.ok(!primedBlocked.activated.some((item) => item.entry.ref === primeParent.ref));
  assert.ok(
    !primedBlocked.activated.some((item) => item.entry.ref === primeChild.ref),
    "blocked parent must not prime selective child",
  );

  const gatedStub = makeEntry("gated-stub", "Gated Stub", {
    relationships: { "char:deku-card": "represents", "missing-req": "part_of, needs" },
  });
  const missingReq = makeEntry("missing-req", "Missing Req", { keys: ["NeverMatched"] });
  const stubPullRes = simulateLorebookRetrieval(
    { ...simPayload, nodes: [gatedStub, missingReq] },
    { queryText: "", activeCharacterIds: ["deku-card"], tokenBudget: 2000, maxOneHop: 6, maxTextHits: 0 },
  );
  assert.ok(
    !stubPullRes.activated.some((item) => item.entry.ref === missingReq.ref),
    "card stub with unmet needs must not inherit/pull its own missing prerequisite",
  );

  const heavyText = "word ".repeat(90);
  const heavyConstant = { ...constant, content: heavyText };
  const heavyLocation = { ...location, content: heavyText };
  const retryBudgetRes = runNeeds([heavyConstant, heavyLocation], {
    queryText: "Location A",
    tokenBudget: 150,
    maxTextHits: 0,
  });
  assert.ok(
    retryBudgetRes.activated.some((item) => item.entry.ref === heavyLocation.ref),
    "re-packing after pruning gated constant rescues budget-skipped prerequisite",
  );
  assert.ok(!retryBudgetRes.activated.some((item) => item.entry.ref === heavyConstant.ref));
  assert.ok(retryBudgetRes.suppressed.some((item) => item.entry.ref === heavyConstant.ref && item.reason === "needs"));

  // CR fixes [19, 27]: disabled stub must not seed inherited links; 2-hop skips if its 1-hop parent fails budget.
  const disabledStub = makeEntry("disabled-stub", "Disabled Card Stub", {
    enabled: false,
    relationships: { "char:deku-card": "represents", roster: "ally_of, pin" },
  });
  const disabledSeedRes = simulateLorebookRetrieval(
    { ...simPayload, nodes: [disabledStub, roster] },
    { queryText: "", activeCharacterIds: ["deku-card"], tokenBudget: 2000, maxOneHop: 6, maxTextHits: 0 },
  );
  assert.ok(
    !disabledSeedRes.activated.some((a) => a.entry.ref === roster.ref),
    "disabled stub does not seed inherited 1-hop links",
  );
  const tightUa1a = { ...ua1a, content: "Class 1-A details " + "x ".repeat(120) };
  const skippedParentRes = simulateLorebookRetrieval(
    { ...simPayload, nodes: [stu, tightUa1a, roster] },
    { queryText: "Deku arrives.", activeCharacterIds: [], tokenBudget: 60, maxOneHop: 6, maxTextHits: 0 },
  );
  assert.ok(!skippedParentRes.activated.some((a) => a.entry.ref === tightUa1a.ref));
  assert.ok(
    !skippedParentRes.activated.some((a) => a.entry.ref === roster.ref),
    "2-hop part_of sibling does not survive when its 1-hop parent fails budget",
  );

  // 6) parseSelectiveLogic & orAny
  const legacyAndEntry: LmEntryNode = {
    ...(simNodes.find((node) => node.nodeType === "lore") as LmEntryNode),
    ref: "lore:legacy-selective",
    id: "legacy-selective",
    name: "Legacy",
    constant: false,
    keys: ["Primary"],
    secondaryKeys: ["Secondary", "Another"],
    relationships: {},
    selective: true,
    selectiveLogic: parseSelectiveLogic("and"),
    characterFilterMode: "any",
    characterFilterIds: [],
  };
  for (const queryText of ["Primary", "Primary Secondary"]) {
    const result = simulateLorebookRetrieval(
      { ...simPayload, nodes: [legacyAndEntry] },
      {
        queryText,
        activeCharacterIds: [],
        tokenBudget: 2000,
        maxOneHop: 0,
        maxTextHits: 0,
      },
    );
    assert.equal(result.activated.length, queryText === "Primary" ? 0 : 1, "legacy and needs any secondary key");
  }
  assert.equal(parseSelectiveLogic("and"), "andAny");
  assert.equal(parseSelectiveLogic("and_all"), "andAll");
  assert.equal(parseSelectiveLogic("or"), "orAny");
  assert.equal(parseSelectiveLogic("not"), "notAny");
  assert.equal(parseSelectiveLogic("not_all"), "notAll");
  const orEntry = makeEntry("or-entry", "Or Lore", {
    keys: ["AlphaPrimary"],
    secondaryKeys: ["BetaSecondary"],
    selective: true,
    selectiveLogic: "orAny",
  });
  const orRes = simulateLorebookRetrieval(
    { ...simPayload, nodes: [orEntry] },
    {
      queryText: "Only BetaSecondary appears.",
      activeCharacterIds: [],
      tokenBudget: 2000,
      maxOneHop: 0,
      maxTextHits: 0,
    },
  );
  assert.ok(
    orRes.activated.some((a) => a.entry.ref === orEntry.ref),
    "orAny triggers on secondary key alone",
  );
}

const disabledBookRes = simulateLorebookRetrieval(
  { ...simPayload, lorebooks: simPayload.lorebooks.map((b) => ({ ...b, enabled: false })) },
  { ...simQuery, maxOneHop: 6 },
);
assert.equal(disabledBookRes.activated.length, 0, "Entries of a disabled lorebook must not activate");
assert.ok(
  disabledBookRes.suppressed.some((s) => s.reason === "disabled" && s.detail === "Lorebook is disabled"),
  "Disabled lorebook entries must be suppressed with the lorebook reason",
);

// ── Linked cast discovery helper (Slice 2b) ───────────────────────────────────
const linkedCast = collectLinkedCastForLorebooks(
  [
    {
      id: "b-main",
      name: "Main Book",
      description: "",
      category: "world",
      enabled: true,
      entryCount: 1,
      tokenBudget: null,
      characterIds: ["char-owner"],
      personaIds: ["persona-owner"],
      loaded: true,
    },
    {
      id: "b-other",
      name: "Other Book",
      description: "",
      category: "world",
      enabled: true,
      entryCount: 1,
      tokenBudget: null,
      characterIds: ["char-ignored"],
      personaIds: [],
      loaded: true,
    },
  ],
  new Set(["b-main"]),
  [
    {
      nodeType: "lore",
      ref: "lore:x1",
      id: "x1",
      lorebookId: "b-main",
      lorebookName: "Main Book",
      lorebookCategory: "world",
      name: "Entry X",
      description: "",
      content: "",
      keys: [],
      secondaryKeys: [],
      tag: "",
      family: "lore",
      secondaryFamilies: [],
      inferredFamily: null,
      enabled: true,
      constant: false,
      locked: false,
      characterFilterMode: "exclude",
      characterFilterIds: ["char-filtered"],
      relationships: { "char:char-rel": "represents", "persona:persona-rel": "related_to" },
    },
  ],
);
assert.deepEqual(linkedCast.characterIds.sort(), ["char-filtered", "char-owner", "char-rel"]);
assert.deepEqual(linkedCast.personaIds.sort(), ["persona-owner", "persona-rel"]);

// ── Compendium persistence store & chat bindings (Slice 2b) ───────────────────
function makeMemoryDocStore(): LorebookManagerDocumentStore {
  const docs = new Map<string, LorebookManagerDocumentRecord>();
  return {
    async list(packageId, kind) {
      return [...docs.values()].filter((d) => d.packageId === packageId && d.kind === kind);
    },
    async getById(packageId, id) {
      const doc = docs.get(id);
      return doc && doc.packageId === packageId ? { ...doc } : null;
    },
    async create(input) {
      const record: LorebookManagerDocumentRecord = { ...input, revision: 1 };
      docs.set(record.id, record);
      return { ...record };
    },
    async update(input) {
      const existing = docs.get(input.id);
      if (!existing || existing.packageId !== input.packageId || existing.revision !== input.expectedRevision) {
        return null;
      }
      const next: LorebookManagerDocumentRecord = {
        ...existing,
        name: input.name,
        description: input.description,
        data: input.data,
        revision: existing.revision + 1,
        updatedAt: input.updatedAt,
      };
      docs.set(next.id, next);
      return { ...next };
    },
    async remove(packageId, id, expectedRevision) {
      const existing = docs.get(id);
      if (!existing || existing.packageId !== packageId || existing.revision !== expectedRevision) {
        return false;
      }
      docs.delete(id);
      return true;
    },
  };
}

async function runStoreChecks() {
  const store = makeMemoryDocStore();
  await assert.rejects(
    () => createCompendium(store, { name: "   " }),
    (err: unknown) => err instanceof CompendiumStoreError && err.statusCode === 400,
    "Empty Compendium name must fail with 400",
  );

  const created = await createCompendium(store, {
    name: "U.A. Arc",
    description: "School festival",
    lorebookIds: ["mha", "mha"],
    characterIds: ["izuku"],
    personaIds: ["p1"],
    retrievalSettings: { tokenBudget: 4000, bookTokenBudgets: { mha: 1200 } },
  });
  assert.equal(created.revision, 1);
  assert.deepEqual(created.lorebookIds, ["mha"]);
  assert.equal(created.retrievalSettings.tokenBudget, 4000);
  assert.equal(created.retrievalSettings.bookTokenBudgets.mha, 1200);

  const listed = await listCompendiums(store);
  assert.equal(listed.length, 1);

  const updated = await updateCompendium(store, created.id, {
    name: "U.A. Sports Festival",
    expectedRevision: 1,
    retrievalSettings: { maxTextHits: 2 },
  });
  assert.equal(updated.revision, 2);
  assert.equal(updated.retrievalSettings.bookTokenBudgets.mha, 1200);
  assert.equal(updated.retrievalSettings.maxTextHits, 2);

  await assert.rejects(
    () => updateCompendium(store, created.id, { name: "Stale", expectedRevision: 1 }),
    (err: unknown) => err instanceof CompendiumStoreError && err.statusCode === 409,
    "Stale expectedRevision must throw 409 conflict",
  );

  const unbound = await getChatCompendiumBinding(store, "chat-42");
  assert.equal(unbound.compendiumId, null);

  await assert.rejects(
    () => setChatCompendiumBinding(store, "chat-42", "compendium:missing"),
    (err: unknown) => err instanceof CompendiumStoreError && err.statusCode === 404,
    "Binding unknown Compendium must fail with 404",
  );

  const bound = await setChatCompendiumBinding(store, "chat-42", created.id);
  assert.equal(bound.compendiumId, created.id);
  const reloadedBinding = await getChatCompendiumBinding(store, "chat-42");
  assert.equal(reloadedBinding.compendiumId, created.id);

  await setChatCompendiumBinding(store, "chat-42", null);
  const clearedBinding = await getChatCompendiumBinding(store, "chat-42");
  assert.equal(clearedBinding.compendiumId, null);

  await deleteCompendium(store, created.id, 2);
  assert.equal((await listCompendiums(store)).length, 0);
}

// Use the same isolated-module approach as the Select regression: no React or Engine host needed.
async function runMutationChecks() {
  let cached: LmGraphPayload = {
    lorebooks: [],
    nodes,
    explicitEdges: [],
    mentionEdges: [],
    danglingRelationshipCount: 0,
  };
  let counts = new Map<string, number>();
  const requests: ReturnType<typeof Promise.withResolvers<void>>[] = [];
  const errors: string[] = [];
  const request = () => {
    const deferred = Promise.withResolvers<void>();
    requests.push(deferred);
    return deferred.promise;
  };
  const source = readFileSync(
    "packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/useEntryMutations.ts",
    "utf8",
  );
  const { code } = transformSync(source, { loader: "ts", format: "cjs" });
  const module = { exports: {} as { useEntryMutations: typeof useEntryMutations } };
  new Function("require", "module", "exports", code)(
    (name: string) => {
      if (name === "react")
        return {
          useMemo: (fn: () => unknown) => fn(),
          useState: () => [
            counts,
            (update: (prev: Map<string, number>) => Map<string, number>) => {
              const before = [...counts];
              const next = update(counts);
              assert.deepEqual([...counts], before, "Busy updater must not mutate its input");
              assert.deepEqual(update(counts), next, "Busy updater replay must produce the same counts");
              counts = next;
            },
          ],
        };
      if (name === "@tanstack/react-query")
        return {
          useQueryClient: () => ({
            isFetching: () => 0,
            setQueriesData: (_filter: unknown, updater: (current: LmGraphPayload) => LmGraphPayload) => {
              cached = updater(cached);
            },
            invalidateQueries: () => undefined,
          }),
        };
      if (name === "sonner")
        return { toast: { success: () => undefined, error: (message: string) => errors.push(message) } };
      if (name === "./api")
        return {
          lmQueryKeys: { graphRoot: ["lorebook-manager", "graph"] },
          patchEntryRelationships: request,
          patchLorebookEntry: request,
        };
      if (name.endsWith("/entity-ref.js")) return { parseEntityRef, parseRelationshipValue, isImpliedMutualLink };
      if (name.endsWith("/graph-model.js")) return { classifyEntryWithFallback };
      throw new Error(`Unexpected mutation import: ${name}`);
    },
    module,
    module.exports,
  );
  const render = () => module.exports.useEntryMutations();
  const entry = nodes[0] as LmEntryNode;
  const other = nodes[1] as LmEntryNode;
  assert.equal(await render().batchSaveRelationships([]), true);
  assert.equal(requests.length, 0);
  const batch = render().batchSaveRelationships([
    { entry, relationships: {} },
    { entry: other, relationships: {} },
  ]);
  const overlapping = render().saveRelationships(other, {});
  const edit = render().updateEntry(other, { tag: "lore" });
  assert.deepEqual([...render().savingRefs], [entry.ref, other.ref], "Every touched batch entry is busy");
  requests[0].resolve();
  requests[1].resolve();
  assert.equal(await batch, true);
  assert.deepEqual([...render().savingRefs], [other.ref], "Batch completion preserves overlapping saves");
  requests[2].reject(new Error("Link failed"));
  assert.equal(await overlapping, false);
  assert.equal(render().savingRefs.has(other.ref), true, "Failed links preserve an active entry edit");
  requests[3].reject(new Error("Edit failed"));
  await assert.rejects(edit, /Edit failed/);
  assert.equal(render().savingRefs.size, 0);
  const partial = render().batchSaveRelationships([
    { entry, relationships: {} },
    { entry, relationships: {} },
  ]);
  requests[4].resolve();
  requests[5].reject(new Error("Second update failed"));
  assert.equal(await partial, false);
  assert.equal(render().savingRefs.size, 0, "Duplicate refs balance after partial batch failure");
  const placementPatch = {
    position: 2,
    depth: 8,
    role: "assistant" as const,
    outletName: "memory_fragments",
    order: 7,
    group: "powers",
    groupWeight: 200,
  };
  const placementEdit = render().updateEntry(other, placementPatch);
  requests[6].resolve();
  await placementEdit;
  const cachedEntry = cached.nodes.find((node) => node.ref === other.ref) as LmEntryNode;
  for (const [key, value] of Object.entries(placementPatch))
    assert.equal(cachedEntry[key as keyof LmEntryNode], value, `saved ${key} reaches the local graph`);
  await module.exports
    .useEntryMutations(() => {
      throw new Error("Host refresh failed");
    })
    .notifyLorebooksChanged();
  assert.ok(errors.includes("Saved, but Marinara Engine couldn't refresh its lorebook list."));
}

async function groupingGestureCases() {
  type Element = { type: unknown; props: Record<string, any>; children: Element[] };
  const hooks: any[] = [];
  let hookIndex = 0;
  let compact = false;
  let createdEntries = 0;
  let effects: Array<() => unknown> = [];
  const listeners = new Map<string, (event: any) => void>();
  const svg = {
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    addEventListener() {},
    removeEventListener() {},
  };
  const react = {
    memo: (component: unknown) => component,
    useState: (initial: any) => {
      const index = hookIndex++;
      if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
      return [
        hooks[index],
        (next: any) => {
          hooks[index] = typeof next === "function" ? next(hooks[index]) : next;
        },
      ];
    },
    useRef: (current: unknown) => {
      const index = hookIndex++;
      return (hooks[index] ??= { current });
    },
    useMemo: (compute: () => unknown) => compute(),
    useCallback: (callback: unknown) => callback,
    useEffect: (effect: () => unknown) => effects.push(effect),
    useLayoutEffect() {},
  };
  const createElement = (type: unknown, props: Record<string, any> | null, ...children: Element[]): Element => {
    if (type === "svg" && props?.ref) props.ref.current = svg;
    return { type, props: props ?? {}, children: children.flat(Infinity) as Element[] };
  };
  let settings = defaultSettings();
  const requests: Array<{ placement: typeof settings.placement; expectedRevision: number }> = [];
  const cached: unknown[] = [],
    invalidations: unknown[] = [],
    messages: string[] = [],
    inspected: unknown[] = [];
  let conflict = false,
    refetches = 0;
  const dependencies: Record<string, unknown> = {
    react,
    "react-dom": { createPortal: (content: unknown) => content },
    "lucide-react": {},
    sonner: {
      toast: {
        success: (message: string) => messages.push(message),
        error: (message: string) => messages.push(message),
      },
    },
    "@tanstack/react-query": {
      useQuery: ({ queryKey }: { queryKey: string }) =>
        queryKey === "settings"
          ? {
              data: settings,
              refetch: async () => {
                refetches++;
              },
            }
          : { refetch() {} },
      useQueryClient: () => ({
        setQueryData: (_key: unknown, value: typeof settings) => {
          settings = value;
          cached.push(value);
        },
        invalidateQueries: (query: unknown) => invalidations.push(query),
      }),
    },
    "./api": {
      lmQueryKeys: { settings: "settings", compendiums: "compendiums", scribeUntidied: () => "untidied" },
      saveSettingsApi: async (input: (typeof requests)[number]) => {
        requests.push(input);
        if (conflict) throw new Error("Settings were changed elsewhere; reload them and try again");
        return { ...settings, placement: input.placement, revision: settings.revision + 1 };
      },
    },
    "./useCompactViewport": { useCompactViewport: () => compact },
    "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js": settingsHelpers,
    "./scoped-settings": {
      saveScopedPlacement: async (
        defaults: typeof settings,
        _compendium: unknown,
        placement: typeof settings.placement,
      ) => {
        requests.push({ placement, expectedRevision: defaults.revision });
        if (conflict) throw new Error("Settings were changed elsewhere; reload them and try again");
        settings = { ...settings, placement, revision: settings.revision + 1 };
        cached.push(settings);
      },
    },
    "./useFillHeight": { useFillHeight: () => ({ current: null }) },
    "./category-icons": {
      categoryDisplayLabel: (group: { label?: string } | undefined, family: string) =>
        group?.label?.trim() || `${family[0]!.toUpperCase()}${family.slice(1)}s`,
      categoryIconComponent: () => "icon",
    },
    "./host-components": { confirmWithHostOrBrowser: async () => true },
    "./graph-navigation": { pushGraphHistory, pruneGraphHistory },
    "../../../../shared/src/features/agents/lorebook-manager/graph-model.js": graphHelpers,
    "../../../../shared/src/features/agents/lorebook-manager/placement.js": placementHelpers,
    "../../../../shared/src/features/agents/lorebook-manager/schema.js": { ENTITY_FAMILIES: ENTITY_FAMILIES },
  };
  const module = { exports: {} as { LorebookGraph: (props: any) => Element } };
  const { code } = transformSync(
    readFileSync(
      "packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/LorebookGraph.tsx",
      "utf8",
    ),
    { loader: "tsx", format: "cjs", jsxFactory: "createElement" },
  );
  new Function("require", "module", "exports", "createElement", "window", "document", code)(
    (name: string) => dependencies[name] ?? {},
    module,
    module.exports,
    createElement,
    {
      addEventListener: (name: string, callback: (event: any) => void) => listeners.set(name, callback),
      removeEventListener() {},
    },
    { querySelector: () => null },
  );
  const entries = [0, 1].map((i) => ({
    ...(nodes[0] as LmEntryNode),
    id: `bulk-${i}`,
    ref: `lore:bulk-${i}`,
    tag: "lore",
    family: "lore" as const,
    relationships: {},
  }));
  const card = nodes[2]!;
  entries[0]!.relationships = { [card.ref]: "represents" };
  const payload: LmGraphPayload = {
    lorebooks: [],
    nodes: [...entries, card],
    explicitEdges: [],
    mentionEdges: [],
    danglingRelationshipCount: 0,
  };
  const original = structuredClone(payload);
  const render = () => {
    hookIndex = 0;
    effects = [];
    const tree = module.exports.LorebookGraph({
      payload,
      selectedLorebookIds: new Set(),
      collapsedLorebookIds: new Set(),
      search: "",
      selectedNodeRef: null,
      onSelectNodeRef: (ref: unknown) => inspected.push(ref),
      onCreateEntry: () => createdEntries++,
      savingRefs: new Set(),
    });
    effects.forEach((effect) => effect());
    return tree;
  };
  const all = (element: Element): Element[] => [
    element,
    ...element.children.flatMap((child) => (child && typeof child === "object" && "props" in child ? all(child) : [])),
  ];
  let tree = render();
  const find = (predicate: (element: Element) => boolean) => {
    const element = all(tree).find(predicate);
    assert.ok(element);
    return element;
  };
  const button = (text: string) =>
    find((element) => element.type === "button" && element.children.includes(text as unknown as Element));
  const canvas = () => find((element) => element.type === "svg");
  const node = (ref: string) => find((element) => element.props.node?.ref === ref && element.props.actions);
  const event = (x = 0, y = 0, shiftKey = false, pointerId = 1) => ({
    clientX: x,
    clientY: y,
    shiftKey,
    pointerId,
    pointerType: "mouse",
    button: 0,
    buttons: 1,
    currentTarget: svg,
    stopPropagation() {},
    preventDefault() {},
    target: { closest: () => null },
  });
  const tap = (ref: string, shift = true) => {
    node(ref).props.actions.pointerDownNode(ref, event(10, 10, shift));
    canvas().props.onPointerUp(event(10, 10, shift));
    tree = render();
  };
  tap(entries[0]!.ref);
  assert.ok(all(tree).some((element) => "data-lm-graph-bulk-bar" in element.props));
  assert.equal(inspected.length, 0, "Shift+click selects instead of inspecting");
  tap(entries[0]!.ref);
  assert.ok(!all(tree).some((element) => "data-lm-graph-bulk-bar" in element.props));
  button("Select").props.onClick();
  tree = render();
  tap(entries[1]!.ref, false);
  assert.equal(node(entries[1]!.ref).props.bulkSelected, true);
  listeners.get("keydown")!({ key: "Escape", preventDefault() {} });
  tree = render();
  assert.equal(button("Select").props["aria-pressed"], false);
  assert.equal(node(entries[1]!.ref).props.bulkSelected, false);
  button("Select").props.onClick();
  tree = render();
  // Middle-click pan inside Select mode pans without drawing a marquee or changing selection.
  const preMiddlePanTransform = all(tree).find(
    (element) => typeof element.props.transform === "string" && element.props.transform.startsWith("translate("),
  )!.props.transform;
  canvas().props.onPointerDown({ ...event(10, 10), button: 1, buttons: 4 });
  canvas().props.onPointerMove({ ...event(60, 40), button: 1, buttons: 4 });
  tree = render();
  assert.ok(
    !all(tree).some((element) => "data-lm-graph-marquee" in element.props),
    "middle-click never starts marquee",
  );
  const postMiddlePanTransform = all(tree).find(
    (element) => typeof element.props.transform === "string" && element.props.transform.startsWith("translate("),
  )!.props.transform;
  assert.notEqual(postMiddlePanTransform, preMiddlePanTransform, "middle-click pan moves canvas view in Select mode");
  canvas().props.onPointerUp({ ...event(60, 40), button: 1, buttons: 0 });
  tree = render();

  canvas().props.onPointerDown(event(-10000, -10000));
  canvas().props.onPointerMove(event(10000, 10000));
  tree = render();
  assert.ok(all(tree).some((element) => "data-lm-graph-marquee" in element.props));
  canvas().props.onPointerUp(event(10000, 10000));
  tree = render();
  assert.ok(entries.every((entry) => node(entry.ref).props.bulkSelected));
  assert.equal(node(card.ref).props.bulkSelected, false, "marquee only selects lore entries");
  // A second pointer turns a marquee into a pinch and leaves the selection intact.
  canvas().props.onPointerDown(event(-10000, -10000));
  canvas().props.onPointerDown(event(100, 100, false, 2));
  canvas().props.onPointerMove(event(200, 200, false, 2));
  canvas().props.onPointerUp(event(200, 200, false, 2));
  canvas().props.onPointerUp(event(-10000, -10000));
  tree = render();
  assert.ok(entries.every((entry) => node(entry.ref).props.bulkSelected));
  conflict = true;
  button("Assign").props.onClick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  tree = render();
  assert.equal(refetches, 1);
  assert.ok(messages.at(-1)!.includes("selection is kept"));
  assert.ok(node(entries[0]!.ref).props.bulkSelected);
  assert.equal(cached.length, 0, "failed writes never replace the settings cache");
  conflict = false;
  button("Assign").props.onClick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  tree = render();
  assert.equal(requests.at(-1)!.expectedRevision, 0);
  assert.deepEqual(settings.placement.entryGroups, { "bulk-0": "custom-group", "bulk-1": "custom-group" });
  assert.equal(cached.length, 1);
  assert.deepEqual(
    new Set(invalidations.map((query) => (query as { queryKey: string }).queryKey)),
    new Set(["settings", "compendiums"]),
    "placement changes refresh both default and Compendium scopes",
  );
  assert.equal(messages.at(-1), "Assigned 2 entries to Custom group");
  assert.equal(node(entries[0]!.ref).props.bulkSelected, false);
  const groupHeader = () => find((element) => element.props["aria-label"] === "Select group Custom group");
  groupHeader().props.onPointerDown(event(10, 10));
  canvas().props.onPointerMove(event(50, 60));
  tree = render();
  canvas().props.onPointerUp(event(50, 60));
  assert.equal(node(card.ref).props.pinned, true, "frame dragging pins the stub's card");
  assert.equal(node(entries[1]!.ref).props.pinned, true);
  assert.equal(node(entries[0]!.ref).props.pinned, false, "the seated stub is not independently pinned");
  const beforeSelectDrag = node(entries[1]!.ref).props.bulkSelected;
  node(entries[1]!.ref).props.actions.pointerDownNode(entries[1]!.ref, event(0, 0));
  canvas().props.onPointerMove(event(30, 30));
  canvas().props.onPointerUp(event(30, 30));
  tree = render();
  assert.equal(
    node(entries[1]!.ref).props.bulkSelected,
    beforeSelectDrag,
    "dragging in Select mode never toggles selection",
  );
  tap(entries[0]!.ref);
  assert.equal(button("Clear").props.disabled, false);
  button("Clear").props.onClick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  tree = render();
  assert.deepEqual(settings.placement.entryGroups, { "bulk-1": "custom-group" });
  tap(entries[0]!.ref);
  const beforeDoubleSave = requests.length;
  button("Assign").props.onClick();
  button("Assign").props.onClick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  tree = render();
  assert.equal(requests.length, beforeDoubleSave + 1, "rapid clicks cannot save twice");
  assert.equal(
    settings.placement.entryGroups!["bulk-0"],
    "custom-group-2",
    "new groups receive unique IDs and outlets",
  );
  assert.equal(settings.placement.groups.find((group) => group.id === "custom-group-2")!.outletName, "custom-group-2");
  tap(entries[0]!.ref);
  find((element) => element.props.label === "Assign selected entries to group").props.onChange("custom-group");
  tree = render();
  button("Assign").props.onClick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  tree = render();
  assert.equal(settings.placement.entryGroups!["bulk-0"], "custom-group");
  tap(entries[1]!.ref);
  button("Cancel").props.onClick();
  tree = render();
  assert.equal(button("Select").props["aria-pressed"], false);
  assert.ok(entries.every((entry) => !node(entry.ref).props.bulkSelected));
  button("Select").props.onClick();
  tree = render();

  canvas().props.onPointerDown(event(-10000, -10000));
  canvas().props.onPointerMove(event(10000, 10000));
  canvas().props.onPointerCancel(event(10000, 10000));
  tree = render();
  assert.ok(!all(tree).some((element) => "data-lm-graph-marquee" in element.props));
  assert.ok(
    entries.every((entry) => !node(entry.ref).props.bulkSelected),
    "pointer cancellation never commits a marquee",
  );
  button("Groups").props.onClick();
  tree = render();
  assert.ok(!all(tree).some((element) => "data-lm-graph-frame" in element.props));
  assert.deepEqual(payload, original, "all grouping and drag actions leave Engine entries intact");

  compact = true;
  tree = render();
  const options = () => find((element) => element.props.id === "lm-graph-options");
  const optionsButton = () => find((element) => element.props["aria-label"] === "Graph options");
  assert.equal(options().props.hidden, true, "narrow graphs initially hide secondary controls");
  assert.ok(button("Select"), "selection stays directly available");
  const graphCanvas = find((element) => "data-lm-graph-canvas" in element.props);
  const create = all(graphCanvas).find((element) => "data-lm-graph-create" in element.props)!;
  assert.ok(create, "create entry is directly on the canvas, outside the scrolling category pills");
  create.props.onClick();
  assert.equal(createdEntries, 1);
  optionsButton().props.onClick();
  tree = render();
  assert.equal(options().props.hidden, false);
  assert.equal(optionsButton().props["aria-expanded"], true);
  assert.ok(all(options()).includes(button("Groups")), "group visibility lives in Graph options");
  button("Groups").props.onClick();
  tree = render();
  optionsButton().props.onClick();
  tree = render();
  optionsButton().props.onClick();
  tree = render();
  assert.equal(button("Groups").props["aria-pressed"], true, "closing options preserves graph controls");
  listeners.get("keydown")!({ key: "Escape", preventDefault() {} });
  tree = render();
  assert.equal(options().props.hidden, true, "Escape closes Graph options");
  find((element) => element.props["aria-label"] === "Full screen").props.onClick();
  tree = render();
  assert.equal(tree.props["data-lm-graph-expanded"], true);
  assert.equal(options().props.hidden, true, "expanded phone graphs keep the compact toolbar");
  assert.ok(find((element) => "data-lm-graph-create" in element.props));
  compact = false;
  tree = render();
  assert.equal(options().props.hidden, false, "wide graphs show their full toolbar without opening options");

  // hiddenGroupIds + placement filters lore entries by resolved custom category.
  const customPlacement = placementHelpers.normalizePlacementSettings({
    groups: [{ id: "quests-plus", label: "Quests+", custom: true, tags: ["event"] }],
  });
  const evNode: LmEntryNode = { ...entries[0]!, id: "ev-1", ref: "lore:ev-1", tag: "event", family: "quest" };
  const hiddenCustom = buildLorebookGraph(
    { lorebooks: [], nodes: [evNode, card], explicitEdges: [], mentionEdges: [], danglingRelationshipCount: 0 },
    { hiddenGroupIds: new Set(["quests-plus"]), placement: customPlacement },
  );
  assert.ok(!hiddenCustom.nodes.some((n) => n.ref === evNode.ref), "hiddenGroupIds hides custom-category entries");
}

Promise.all([
  runStoreChecks(),
  runMutationChecks(),
  needsInspectorCases(),
  linkCreationCases(),
  transferCases(),
  groupingGestureCases(),
])
  .then(() => {
    console.log("lorebook-manager-graph.regression: all assertions passed");
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
