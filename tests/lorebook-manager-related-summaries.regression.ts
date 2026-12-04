/**
 * Related child summaries: off parity, the reserved/leftover budget split, the append-only refill, and the Stage 2
 * finalizer's removal-only contract. The fixtures drive the real `simulateLorebookRetrieval` and placement helpers;
 * no packing or formatting logic is copied into the test.
 */
import assert from "node:assert/strict";
import {
  dropRelatedSummaryChild,
  finalizeRelatedSummaries,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/related-summaries.js";
import {
  estimateEntryTokens,
  simulateLorebookRetrieval,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/retrieval.js";
import { DEFAULT_RELATED_SUMMARIES } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/summary-settings.js";
import type {
  LmEntryNode,
  LmGraphPayload,
  LmPlacementSettings,
  LmRelatedSummarySettings,
  LmRetrievalActivatedItem,
  LmRetrievalInput,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";

const entry = (id: string, patch: Partial<LmEntryNode> = {}): LmEntryNode => ({
  nodeType: "lore",
  ref: `lore:${id}`,
  id,
  lorebookId: "book",
  lorebookName: "Book",
  lorebookCategory: "world",
  name: id,
  description: "",
  content: "Body.",
  keys: [id],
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
  ...patch,
});

const payloadOf = (entries: LmEntryNode[]): LmGraphPayload => ({
  lorebooks: [],
  nodes: entries,
  explicitEdges: [],
  mentionEdges: [],
  danglingRelationshipCount: 0,
});

const input = (overrides: Partial<LmRetrievalInput> = {}): LmRetrievalInput => ({
  queryText: "",
  activeCharacterIds: [],
  tokenBudget: 200,
  maxOneHop: 6,
  maxTextHits: 0,
  ...overrides,
});

const summarySettings = (patch: Partial<LmRelatedSummarySettings> = {}): LmRelatedSummarySettings => ({
  ...DEFAULT_RELATED_SUMMARIES,
  ...patch,
});

const run = (entries: LmEntryNode[], overrides: Partial<LmRetrievalInput> = {}, scoped?: ReadonlySet<string>) =>
  simulateLorebookRetrieval(payloadOf(entries), input(overrides), scoped);

const withoutDuration = (result: ReturnType<typeof simulateLorebookRetrieval>) => ({
  ...result,
  durationMs: 0,
});

const placement: LmPlacementSettings = {
  headingMode: "never",
  defaultSlot: "before",
  groups: [
    { id: "people", label: "People", slot: "before", wrapTag: "people", outletName: "people", masterEntryId: null },
    { id: "places", label: "Places", slot: "before", wrapTag: "places", outletName: "places", masterEntryId: null },
  ],
  entryGroups: { sailor: "people", lighthouse: "places", dock: "places" },
};

function offIsExact() {
  const entries = [
    entry("anchor", { constant: true }),
    entry("lighthouse", { relationships: { anchor: "located_in" }, description: "A tall tower." }),
    entry("beacon", { keys: ["beacon"] }),
  ];
  const off = run(entries, { queryText: "anchor" });
  const disabled = run(entries, {
    queryText: "anchor",
    relatedSummaries: summarySettings({ budgetPercent: 0 }),
  });
  assert.deepEqual(withoutDuration(disabled), withoutDuration(off), "a 0% share is the run without summaries");
  assert.equal("relatedSummaries" in off, false, "off adds no result field");
  assert.equal(finalizeRelatedSummaries(off, payloadOf(entries)), off, "the finalizer is identity when off");
  assert.ok(off.activated.some((item) => item.entry.ref === "lore:anchor"));
}

function unusedReserveIsRefunded() {
  const beacon = entry("beacon", { name: "Beacon", constant: true, content: "x".repeat(230) });
  assert.equal(estimateEntryTokens(beacon), 60);
  const result = run([entry("anchor", { constant: true }), beacon], {
    queryText: "anchor",
    tokenBudget: 100,
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  });
  assert.ok(
    result.activated.some((item) => item.entry.ref === "lore:beacon"),
    "the reserve refills full entries",
  );
  assert.ok(
    !result.suppressed.some((item) => item.entry.ref === "lore:beacon"),
    "a refilled entry is not also suppressed",
  );
  assert.ok(result.totalTokens > 50, "the refund is spent above the strict base budget");
  assert.ok(result.totalTokens <= 100);
  assert.equal(result.relatedSummaries?.allocatedTokens, 50);
  assert.equal(result.relatedSummaries?.usedTokens, 0, "nothing was summarized");
  assert.deepEqual(result.relatedSummaries?.parents, []);
}

function refundPreservesGroupPriority() {
  const entries = [
    entry("anchor", { constant: true }),
    entry("low", { constant: true, group: "choice", groupWeight: 10, order: 10, content: "x".repeat(240) }),
    entry("high", { constant: true, group: "choice", groupWeight: 200, order: 20, content: "x".repeat(280) }),
  ];
  const result = run(entries, { tokenBudget: 100, relatedSummaries: summarySettings({ budgetPercent: 50 }) });
  assert.ok(
    result.activated.some((item) => item.entry.ref === "lore:high"),
    "refunding reserve keeps the configured exclusive-group priority",
  );
  assert.ok(!result.activated.some((item) => item.entry.ref === "lore:low"));
}

function refillRejectionKeepsItsReason() {
  // The bigger group member misses the reduced first-pass budget, so the small one wins the group. After the refill the
  // big one would fit the whole budget, but its group is taken: the reason must not claim "X > budget".
  const entries = [
    entry("anchor", { constant: true }),
    entry("small", { constant: true, group: "pick", groupWeight: 10, order: 10 }),
    entry("big", { constant: true, group: "pick", groupWeight: 200, order: 20, content: "x".repeat(240) }),
  ];
  const result = run(entries, { tokenBudget: 100, relatedSummaries: summarySettings({ budgetPercent: 50 }) });
  assert.ok(
    result.activated.some((item) => item.entry.ref === "lore:small"),
    "the small member won the group in the first pass",
  );
  const bigSkip = result.suppressed.find((item) => item.entry.ref === "lore:big");
  assert.ok(bigSkip, "the big member says why it is out");
  assert.ok(result.totalTokens + bigSkip.tokens <= 100, "precondition: it would fit the whole budget now");
  assert.doesNotMatch(bigSkip.detail, /Exceeds simulation budget/u, "no false budget comparison after the refill");
}

function reservedCompetesWithLeftover() {
  const beacon = entry("beacon", { name: "Beacon", constant: true, content: "x".repeat(230) });
  const description = "A weathered landmark with a long history of its own by the shore.";
  const children = ["first", "second", "third", "fourth", "fifth"].map((id) =>
    entry(id, {
      name: id[0]!.toUpperCase() + id.slice(1),
      description,
      relationships: { anchor: "located_in" },
    }),
  );
  const entries = [entry("anchor", { constant: true }), beacon, ...children];
  const reserved = run(entries, {
    queryText: "anchor",
    tokenBudget: 100,
    relatedSummaries: summarySettings({ budgetPercent: 50, maxChars: 120 }),
  });
  const leftover = run(entries, {
    queryText: "anchor",
    tokenBudget: 100,
    relatedSummaries: summarySettings({ budgetPercent: 50, maxChars: 120, budgetMode: "leftover" }),
  });
  assert.ok(!reserved.activated.some((item) => item.entry.ref === "lore:beacon"), "the reserve keeps the entry out");
  const beaconSkip = reserved.suppressed.find((item) => item.entry.ref === "lore:beacon");
  assert.ok(beaconSkip, "the reserved run says why the entry is out");
  assert.equal(
    beaconSkip.detail,
    `Exceeds simulation budget (${reserved.totalTokens + beaconSkip.tokens} > 100 tokens)`,
    "after the refill the reason compares the final total with the whole budget, not the first pass's reduced one",
  );
  assert.ok(
    leftover.activated.some((item) => item.entry.ref === "lore:beacon"),
    "leftover packs the entry first",
  );
  assert.ok((reserved.relatedSummaries?.usedTokens ?? 0) > 0);
  assert.ok((leftover.relatedSummaries?.usedTokens ?? 0) > 0);
  assert.ok(reserved.totalTokens <= 100);
  assert.ok(leftover.totalTokens <= 100);
  const leftoverBase = leftover.totalTokens - (leftover.relatedSummaries?.usedTokens ?? 0);
  assert.equal(leftover.relatedSummaries?.allocatedTokens, Math.min(50, 100 - leftoverBase));
}

function parentBookRemainingCap() {
  const description = "A weathered landmark with a long history of its own by the shore.";
  const result = run(
    [
      entry("anchor", { constant: true }),
      entry("lighthouse", { description, relationships: { anchor: "located_in" } }),
    ],
    {
      queryText: "anchor",
      tokenBudget: 200,
      bookTokenBudgets: { book: 40 },
      relatedSummaries: summarySettings({ budgetPercent: 50, maxChars: 120 }),
    },
  );
  assert.ok((result.relatedSummaries?.usedTokens ?? 0) > 0);
  const bookTokens = result.activated
    .filter((item) => item.entry.lorebookId === "book")
    .reduce((sum, item) => sum + item.tokens, 0);
  assert.ok(bookTokens <= 40, `book stayed within its cap (${bookTokens})`);
  assert.ok(result.totalTokens <= 200);
}

function fullChildDropsItsSummary() {
  const child = entry("child", {
    name: "Child",
    content: "z".repeat(32),
    description: "A brief note.",
    relationships: { anchor: "located_in" },
  });
  assert.equal(estimateEntryTokens(child), 11);
  const entries = [
    entry("anchor", { constant: true }),
    entry("bulwark", { name: "Bulwark", constant: true, content: "y".repeat(66) }),
    entry("scout", { keys: ["scout"], relationships: { child: "related_to, pin" } }),
    child,
  ];
  const summary = summarySettings({ budgetPercent: 50 });
  // With no 1-hop, the summary exists on its own and the child is not a full entry.
  // "anchor" names the constant this turn: a constant alone anchors no summaries.
  const planned = run(entries, {
    queryText: "scout anchor",
    tokenBudget: 60,
    maxOneHop: 0,
    relatedSummaries: summary,
  });
  assert.ok((planned.relatedSummaries?.usedTokens ?? 0) > 0, "the child was summarized");
  assert.ok(!planned.activated.some((item) => item.entry.ref === "lore:child"));

  const result = run(entries, { queryText: "scout anchor", tokenBudget: 60, relatedSummaries: summary });
  const fullChild = result.activated.find((item) => item.entry.ref === "lore:child");
  assert.ok(fullChild, "refill selected the child as a full entry");
  assert.ok(!result.suppressed.some((item) => item.entry.ref === "lore:child"));
  const anchor = result.activated.find((item) => item.entry.ref === "lore:anchor");
  assert.equal(anchor?.injectedContent, undefined, "the duplicate summary line is gone");
  assert.equal(result.relatedSummaries?.usedTokens, 0);
  assert.deepEqual(result.relatedSummaries?.parents, []);
  assert.ok(result.totalTokens <= 60);
  assert.equal(
    result.totalTokens,
    result.activated.reduce((sum, item) => sum + item.tokens, 0),
  );
}

function basicGroupingAndMaxChars() {
  const entries = [
    entry("anchor", { constant: true }),
    entry("sailor", {
      name: "Sailor",
      family: "character",
      description: "Keeps watch.",
      content: "SAILOR SECRET BODY.",
      relationships: { anchor: "member_of" },
    }),
    entry("lighthouse", {
      name: "Lighthouse",
      family: "location",
      description: "  A tall   white tower watching the bay from the cliffs. ",
      content: "LIGHTHOUSE SECRET BODY.",
      relationships: { anchor: "located_in" },
    }),
    entry("dock", {
      name: "Dock",
      family: "location",
      description: "Wooden piers.",
      content: "DOCK SECRET BODY.",
      relationships: { anchor: "part_of" },
    }),
    entry("blade", {
      name: "Blade",
      family: "item",
      tag: "item",
      description: "A stolen blade.",
      content: "BLADE SECRET BODY.",
      relationships: { anchor: "belongs_to" },
    }),
  ];
  const result = run(entries, {
    queryText: "anchor",
    tokenBudget: 300,
    relatedSummaries: summarySettings({
      budgetPercent: 50,
      maxChars: 40,
      // Containment, membership and ownership always list; the ticked list only adds leads, is_a, uses.
      optionalRelations: [],
    }),
    summaryPlacement: placement,
  });
  const anchor = result.activated.find((item) => item.entry.ref === "lore:anchor");
  assert.ok(anchor?.injectedContent?.startsWith(`${anchor.entry.content}\n\nRelated entries (brief context):`));
  const content = anchor!.injectedContent!;
  const peopleAt = content.indexOf("People:");
  const placesAt = content.indexOf("Places:");
  const itemAt = content.indexOf("Item:");
  assert.ok(peopleAt >= 0 && placesAt > peopleAt && itemAt > placesAt, "configured category order");
  assert.match(content, /People:\n- Sailor: Keeps watch\./u);
  assert.match(content, /Places:\n- Dock: Wooden piers\./u);
  assert.ok(content.includes("- Lighthouse: A tall white tower watching the bay from"));
  assert.ok(!content.includes("cliffs."), "the description stops at maxChars");
  assert.ok(!content.includes("LIGHTHOUSE SECRET BODY"), "only descriptions are appended");
  assert.ok(!content.includes("BLADE SECRET BODY"));

  const info = result.relatedSummaries;
  assert.ok(info);
  assert.equal(info.parents.length, 1);
  const lighthouse = info.parents[0]!.lines.find((line) => line.childRef === "lore:lighthouse");
  assert.ok(lighthouse);
  assert.equal(lighthouse.description, "A tall white tower watching the bay from");
  assert.equal(lighthouse.description.length, 40);
  assert.ok(
    info.parents[0]!.lines.some((line) => line.childRef === "lore:blade"),
    "an owner lists its belongs_to item",
  );
  assert.equal(
    info.usedTokens,
    info.parents.reduce((sum, parent) => sum + parent.tokens - parent.baseTokens, 0),
  );
  assert.equal(
    finalizeRelatedSummaries(result, payloadOf(entries)),
    result,
    "the finalizer does not copy a result whose lines are all safe",
  );
}

// A card's linked entry starts with a placeholder summary; the writers treat it as none, and so does this block.
function stubPlaceholderIsNoSummary() {
  const entries = [
    entry("anchor", { constant: true }),
    entry("wren", {
      name: "Wren",
      family: "character",
      description: "Linked lore entry for the Wren card",
      content: "WREN BODY.",
      relationships: { anchor: "member_of" },
    }),
    entry("dock", {
      name: "Dock",
      family: "location",
      description: "Wooden piers.",
      relationships: { anchor: "part_of" },
    }),
  ];
  const result = run(entries, {
    queryText: "anchor",
    tokenBudget: 300,
    relatedSummaries: summarySettings({ budgetPercent: 50, optionalRelations: ["part_of", "member_of"] }),
    summaryPlacement: placement,
  });
  const content = result.activated.find((item) => item.entry.ref === "lore:anchor")?.injectedContent ?? "";
  assert.match(content, /- Dock: Wooden piers\./u);
  assert.ok(!content.includes("Linked lore entry"), "a placeholder is not a summary");
  assert.ok(
    !result.relatedSummaries?.parents.some((parent) => parent.lines.some((line) => line.childRef === "lore:wren")),
    "the stub gets no line",
  );
}

function finalizerRemovesLostParentAndFullChild() {
  const entries = [
    entry("anchor", { constant: true }),
    entry("lighthouse", { description: "A tall tower.", relationships: { anchor: "located_in" } }),
  ];
  const result = run(entries, {
    queryText: "anchor",
    tokenBudget: 200,
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  });
  const parent = result.activated.find((item) => item.entry.ref === "lore:anchor");
  assert.ok(parent?.injectedContent);
  assert.equal(result.relatedSummaries?.parents.length, 1);

  const parentLost = {
    ...result,
    activated: result.activated.filter((item) => item.entry.ref !== "lore:anchor"),
  };
  parentLost.totalTokens = parentLost.activated.reduce((sum, item) => sum + item.tokens, 0);
  const afterLost = finalizeRelatedSummaries(parentLost, payloadOf(entries));
  assert.deepEqual(afterLost.relatedSummaries?.parents, []);
  assert.equal(afterLost.relatedSummaries?.usedTokens, 0);
  assert.equal(
    afterLost.totalTokens,
    afterLost.activated.reduce((sum, item) => sum + item.tokens, 0),
  );

  const child = entries[1]!;
  const fullChild: LmRetrievalActivatedItem = {
    entry: child,
    tokens: estimateEntryTokens(child),
    score: 1,
    tier: "direct",
    reasons: [],
    viaRefs: [],
  };
  const childFull = { ...result, activated: [...result.activated, fullChild] };
  const afterChild = finalizeRelatedSummaries(childFull, payloadOf(entries));
  const restored = afterChild.activated.find((item) => item.entry.ref === "lore:anchor");
  assert.equal(restored?.injectedContent, undefined);
  assert.equal(restored?.tokens, result.relatedSummaries?.parents[0]?.baseTokens);
  assert.deepEqual(afterChild.relatedSummaries?.parents, []);
  assert.equal(
    afterChild.totalTokens,
    afterChild.activated.reduce((sum, item) => sum + item.tokens, 0),
  );
}

function finalizerRemovesWhenNeedsPrerequisiteDrops() {
  const entries = [
    entry("anchor", { constant: true }),
    entry("guard", { constant: true }),
    entry("dock", { description: "Wooden piers.", relationships: { anchor: "located_in" } }),
    entry("lighthouse", {
      description: "A tall tower.",
      relationships: { anchor: "located_in", guard: "needs" },
    }),
  ];
  const result = run(entries, {
    queryText: "anchor",
    tokenBudget: 200,
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  });
  assert.equal(result.relatedSummaries?.parents.length, 1);
  assert.equal(result.relatedSummaries?.parents[0]?.lines.length, 2);
  const withoutGuard = {
    ...result,
    activated: result.activated.filter((item) => item.entry.ref !== "lore:guard"),
  };
  withoutGuard.totalTokens = withoutGuard.activated.reduce((sum, item) => sum + item.tokens, 0);
  const after = finalizeRelatedSummaries(withoutGuard, payloadOf(entries));
  assert.equal(after.relatedSummaries?.parents.length, 1);
  assert.deepEqual(
    after.relatedSummaries?.parents[0]?.lines.map((line) => line.childRef),
    ["lore:dock"],
  );
  const anchor = after.activated.find((item) => item.entry.ref === "lore:anchor");
  assert.ok(anchor?.injectedContent?.includes("- dock: Wooden piers."));
  assert.ok(!anchor?.injectedContent?.includes("lighthouse"), "the gated child's line is gone");
  const cloned = finalizeRelatedSummaries(JSON.parse(JSON.stringify(withoutGuard)), payloadOf(entries));
  assert.equal(
    cloned.activated.find((item) => item.entry.ref === "lore:anchor")?.injectedContent,
    anchor?.injectedContent,
    "late gate protection also survives serializable result copies",
  );
  assert.equal(cloned.relatedSummaries?.usedTokens, after.relatedSummaries?.usedTokens);
  assert.equal(
    after.totalTokens,
    after.activated.reduce((sum, item) => sum + item.tokens, 0),
  );
}

function protectionsSkipUnsafeChildren() {
  const entries = [
    entry("anchor", { constant: true }),
    entry("visible", { description: "Safe and visible.", relationships: { anchor: "located_in" } }),
    entry("disabled", { enabled: false, description: "Disabled.", relationships: { anchor: "located_in" } }),
    entry("selective", {
      selective: true,
      secondaryKeys: ["signal"],
      description: "Needs its condition.",
      relationships: { anchor: "located_in" },
    }),
    entry("grouped", { group: "crew", description: "A mutex alternative.", relationships: { anchor: "located_in" } }),
    entry("cardbound", {
      characterFilterMode: "include",
      characterFilterIds: ["card-1"],
      description: "Another card's lore.",
      relationships: { anchor: "located_in" },
    }),
    entry("elsewhere", {
      lorebookId: "other",
      lorebookName: "Other",
      description: "Out of scope.",
      relationships: { anchor: "located_in" },
    }),
  ];
  const result = run(
    entries,
    {
      queryText: "anchor",
      tokenBudget: 200,
      relatedSummaries: summarySettings({ budgetPercent: 50 }),
    },
    new Set(["book"]),
  );
  const info = result.relatedSummaries;
  assert.ok(info);
  assert.equal(info.parents.length, 1);
  assert.deepEqual(
    info.parents[0]!.lines.map((line) => line.childRef).sort(),
    ["lore:selective", "lore:visible"],
    "disabled, scoped, grouped and card-excluded children stay out; a selective one gets its line",
  );
}

/** A constant is in every turn: alone it pulls, primes and anchors nothing (Ylli, 2026-12-02 and 2026-12-04). */
function constantsAloneDoNotSeed() {
  const entries = [
    entry("realm", { constant: true, relationships: { cosmos: "part_of" } }),
    entry("cosmos", { description: "Everything there is." }),
    entry("lands", { description: "The human lands.", relationships: { realm: "located_in" } }),
    entry("dock", { selective: true, secondaryKeys: ["harbor"], relationships: { realm: "located_in" } }),
  ];
  const options = { tokenBudget: 400, relatedSummaries: summarySettings({ budgetPercent: 50 }) };
  const has = (result: ReturnType<typeof run>, id: string) =>
    result.activated.some((item) => item.entry.ref === `lore:${id}`);

  const quiet = run(entries, { ...options, queryText: "a quiet harbor" });
  assert.ok(has(quiet, "realm"), "the constant is still in");
  assert.ok(!has(quiet, "cosmos"), "a constant alone pulls no 1-hop neighbour");
  assert.ok(!has(quiet, "dock"), "a constant alone primes no secondary keys");
  assert.deepEqual(quiet.relatedSummaries?.parents, [], "a constant alone carries no related summaries");

  const named = run(entries, { ...options, queryText: "back in the realm, by the harbor" });
  assert.ok(has(named, "cosmos"), "named this turn, it pulls like any entry");
  assert.ok(has(named, "dock"), "named this turn, it primes like any entry");
  assert.deepEqual(
    named.relatedSummaries?.parents[0]?.lines.map((line) => line.childRef),
    ["lore:lands"],
    "named this turn, it carries related summaries",
  );

  // Found by its text alone, it needs the loose-hit score (3.5) like any entry: a weak match primes nothing.
  const textual = entries.map((item) =>
    item.id === "realm" ? { ...item, content: "Salt marshes and tidewater flats." } : item,
  );
  const weak = run(textual, { ...options, queryText: "tidewater flats by the harbor" });
  const weakScore =
    weak.activated.find((item) => item.entry.ref === "lore:realm")?.reasons.find((reason) => reason.kind === "bm25")
      ?.score ?? 0;
  assert.ok(weakScore >= 2.2 && weakScore < 3.5, `precondition: a weak text match (${weakScore})`);
  assert.ok(!has(weak, "dock"), "a weak text match primes no secondary keys");
  const strong = run(textual, { ...options, queryText: "salt marshes and tidewater flats by the harbor" });
  assert.ok(has(strong, "dock") && has(strong, "cosmos"), "a strong one primes and pulls like any entry");
}

function deterministicMultiParentDedup() {
  const entries = [
    entry("alpha", { constant: true }),
    entry("beta", { constant: true }),
    entry("shared", {
      name: "Shared",
      description: "One child, two parents.",
      relationships: { alpha: "located_in", beta: "member_of" },
    }),
  ];
  const options = { queryText: "alpha", tokenBudget: 200, relatedSummaries: summarySettings({ budgetPercent: 50 }) };
  const first = run(entries, options);
  const second = run(entries, options);
  assert.deepEqual(withoutDuration(first), withoutDuration(second));
  const info = first.relatedSummaries;
  assert.ok(info);
  assert.deepEqual(
    info.parents.map((parent) => parent.parentRef),
    ["lore:alpha"],
  );
  assert.equal(info.parents[0]!.lines.length, 1);
  assert.equal(info.parents[0]!.lines[0]!.childRef, "lore:shared");
}

function summaryRefsDoNotOpenNeedsGates() {
  const entries = [
    entry("anchor", { constant: true }),
    entry("lighthouse", { description: "A tall tower.", relationships: { anchor: "located_in" } }),
    entry("listener", { keys: ["harbor"], relationships: { lighthouse: "needs" } }),
  ];
  const result = run(entries, {
    queryText: "harbor anchor",
    tokenBudget: 200,
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  });
  assert.ok((result.relatedSummaries?.usedTokens ?? 0) > 0, "the child was summarized");
  assert.ok(!result.activated.some((item) => item.entry.ref === "lore:listener"), "summaries do not satisfy needs");
  assert.ok(
    result.suppressed.some((item) => item.entry.ref === "lore:listener" && item.reason === "needs"),
    "the listener remains gated",
  );
  assert.ok(!(result.needsActiveRefs ?? []).includes("lore:lighthouse"));
}

// R1 S4: an entry a link pulled in lists its own children, with Max per pulled parent (default 3), and never the entry
// that pulled it, packed or not.
const hallEntries = (memberCount: number, seedPatch: Partial<LmEntryNode> = {}) => [
  entry("seed", {
    keys: ["seed"],
    description: "The seed member.",
    relationships: { hall: "member_of" },
    ...seedPatch,
  }),
  entry("hall", { keys: ["guildhall"], description: "A guild hall." }),
  ...Array.from({ length: memberCount }, (_, index) =>
    entry(`m${index}`, { keys: [], description: `Member ${index}.`, relationships: { hall: "member_of" } }),
  ),
];
const linesOf = (result: ReturnType<typeof run>, parentRef: string) =>
  result.relatedSummaries?.parents
    .find((parent) => parent.parentRef === parentRef)
    ?.lines.map((line) => line.childRef) ?? [];

function pulledParents() {
  const settings = summarySettings({ budgetPercent: 50 });
  const pulled = run(hallEntries(4), { queryText: "seed", tokenBudget: 400, relatedSummaries: settings });
  const hall = pulled.activated.find((item) => item.entry.ref === "lore:hall");
  assert.equal(hall?.tier, "graph_1hop", "the hall comes in by the seed's member_of");
  assert.equal(linesOf(pulled, "lore:hall").length, 3, "a pulled parent takes Max per pulled parent (3)");
  assert.ok(!linesOf(pulled, "lore:hall").includes("lore:seed"), "it never lists the entry that pulled it");

  const strong = run(hallEntries(4), { queryText: "seed guildhall", tokenBudget: 400, relatedSummaries: settings });
  assert.equal(linesOf(strong, "lore:hall").length, 4, "the same hall as a keyword hit takes Max per parent (6)");

  const none = run(hallEntries(4), {
    queryText: "seed",
    tokenBudget: 400,
    relatedSummaries: summarySettings({ budgetPercent: 50, maxPerPulledParent: 0 }),
  });
  assert.deepEqual(linesOf(none, "lore:hall"), [], "0 lines under pulled parents");
  assert.ok(
    none.activated.some((item) => item.entry.ref === "lore:hall"),
    "the pull itself still happens",
  );

  // The seed is too big for the budget, so the hall comes in without it; the seed still isn't a line under the hall.
  const dropped = run(hallEntries(2, { content: "x".repeat(2000) }), {
    queryText: "seed",
    tokenBudget: 200,
    relatedSummaries: settings,
  });
  assert.ok(dropped.suppressed.some((item) => item.entry.ref === "lore:seed" && item.reason === "over_budget"));
  assert.ok(dropped.activated.some((item) => item.entry.ref === "lore:hall"));
  assert.deepEqual(linesOf(dropped, "lore:hall").sort(), ["lore:m0", "lore:m1"], "a budget-dropped seed isn't listed");

  // A child shared by a keyword parent and a pulled one goes under the keyword parent.
  const shared = [
    ...hallEntries(0),
    entry("plaza", { keys: ["plaza"], description: "A plaza." }),
    entry("statue", { keys: [], description: "A statue.", relationships: { hall: "located_in", plaza: "located_in" } }),
  ];
  const sharedRun = run(shared, { queryText: "seed plaza", tokenBudget: 400, relatedSummaries: settings });
  assert.deepEqual(linesOf(sharedRun, "lore:plaza"), ["lore:statue"]);
  assert.deepEqual(linesOf(sharedRun, "lore:hall"), [], "a keyword parent outranks a pulled one");
}

function linesRotatePerTurn() {
  const settings = summarySettings({ budgetPercent: 50 });
  const entries = hallEntries(8);
  const pick = (queryText: string, extra: Partial<LmRetrievalInput> = {}) =>
    linesOf(run(entries, { queryText, tokenBudget: 600, relatedSummaries: settings, ...extra }), "lore:hall");
  assert.deepEqual(pick("seed waves at the door"), pick("seed waves at the door"), "the same text, the same lines");
  const texts = ["seed one", "seed two", "seed three", "seed four", "seed five", "seed six"];
  const picks = new Set(texts.map((text) => pick(text).join(",")));
  assert.ok(picks.size > 1, `different turns show different lines: ${[...picks].join(" | ")}`);
  for (const text of texts) assert.equal(pick(text).length, 3);

  // A child the turn's text found comes first, every turn (here by meaning; a link score is no evidence).
  for (const text of texts) {
    assert.equal(
      pick(text, { semanticScores: { "lore:m5": 0.9 }, semanticThreshold: 0.3 })[0],
      "lore:m5",
      "text evidence first",
    );
  }
}

function linesTakeTurnsAcrossKinds() {
  const settings = summarySettings({ budgetPercent: 50, maxPerParent: 3 });
  // Four items (belongs_to 0.70) can't crowd out family (family_of 0.60) under a 3-line parent.
  const owner = [
    entry("owner", { keys: ["owner"], description: "The owner." }),
    ...["a", "b", "c", "d"].map((id) =>
      entry(`item-${id}`, { keys: [], description: `Item ${id}.`, relationships: { owner: "belongs_to" } }),
    ),
    entry("sister", { keys: [], description: "The sister.", relationships: { owner: "family_of" } }),
  ];
  for (const text of ["owner one", "owner two", "owner three", "owner four"]) {
    const lines = linesOf(run(owner, { queryText: text, tokenBudget: 600, relatedSummaries: settings }), "lore:owner");
    assert.equal(lines.length, 3);
    assert.ok(lines.includes("lore:sister"), `family keeps its line (${text}): ${lines.join(", ")}`);
  }
  // related_to only after every other kind.
  const town = [
    entry("town", { keys: ["town"], description: "A town." }),
    ...["a", "b", "c"].map((id) =>
      entry(`shop-${id}`, { keys: [], description: `Shop ${id}.`, relationships: { town: "located_in" } }),
    ),
    ...["x", "y"].map((id) =>
      entry(`rumor-${id}`, { keys: [], description: `Rumor ${id}.`, relationships: { town: "related_to" } }),
    ),
  ];
  for (const text of ["town one", "town two", "town three"]) {
    const lines = linesOf(run(town, { queryText: text, tokenBudget: 600, relatedSummaries: settings }), "lore:town");
    assert.deepEqual(
      lines.filter((ref) => ref.startsWith("lore:rumor")),
      [],
      `related_to waits (${text})`,
    );
  }
}

function reviewEdgeCases() {
  const entries = [
    entry("anchor", { constant: true }),
    entry("child", {
      description: "a".repeat(39) + "😀 trailing text",
      relationships: { anchor: "located_in" },
    }),
  ];
  // R1: an empty optional list no longer switches summaries off; containment always lists.
  assert.deepEqual(
    run(entries, {
      queryText: "anchor",
      relatedSummaries: summarySettings({ optionalRelations: [], budgetPercent: 50 }),
    }).relatedSummaries?.parents[0]?.lines.map((line) => line.childRef),
    ["lore:child"],
    "an empty optional list still lists a located_in child",
  );
  const unicode = run(entries, {
    queryText: "anchor",
    relatedSummaries: summarySettings({ maxChars: 40, budgetPercent: 50 }),
  });
  assert.equal(
    unicode.relatedSummaries?.parents[0]?.lines[0]?.description,
    "a".repeat(39),
    "a character limit never emits half an emoji",
  );

  // Secondary keys gate the full entry, not the one-line pointer (Ylli, 2026-12-04); a NOT-logic exclusion still does.
  const gated = (id: string, logic: LmEntryNode["selectiveLogic"], word: string) =>
    entry(id, {
      selective: true,
      selectiveLogic: logic,
      secondaryKeys: [word],
      description: `${id} line`,
      relationships: { anchor: "located_in" },
    });
  const selectiveLines = (queryText: string) =>
    run([entries[0]!, gated("andchild", "andAny", "secret"), gated("notchild", "notAny", "spoiler")], {
      queryText,
      tokenBudget: 400,
      maxOneHop: 0,
      relatedSummaries: summarySettings({ budgetPercent: 50 }),
    })
      .relatedSummaries?.parents[0]?.lines.map((line) => line.childRef)
      .sort();
  assert.deepEqual(
    selectiveLines("anchor"),
    ["lore:andchild", "lore:notchild"],
    "a selective child gets its line without its secondary keys",
  );
  assert.deepEqual(
    selectiveLines("anchor spoiler"),
    ["lore:andchild"],
    "a NOT-logic child whose exclusion word is in the chat stays out",
  );

  const aliases = [
    entry("anchor", { constant: true }),
    entry("a", { relationships: { "char:x": "represents", "persona:y": "represents" } }),
    entry("b", { relationships: { "persona:y": "represents", "char:z": "represents" } }),
    entry("s", { relationships: { "char:z": "represents" } }),
    entry("child", { description: "Safe child", relationships: { anchor: "located_in", s: "needs" } }),
  ];
  const chained = run(aliases, {
    queryText: "anchor",
    activeCharacterIds: ["x"],
    maxOneHop: 0,
    tokenBudget: 400,
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  });
  assert.equal(chained.relatedSummaries?.parents[0]?.lines.length, 1);
  assert.equal(
    finalizeRelatedSummaries(JSON.parse(JSON.stringify(chained)), payloadOf(aliases)).relatedSummaries?.usedTokens,
    chained.relatedSummaries?.usedTokens,
    "late cleanup follows the same transitive alias closure",
  );
  const excluded = { ...chained, needsActiveRefs: ["char:x"], summaryExcludedAliasRefs: ["lore:s"] };
  assert.equal(
    finalizeRelatedSummaries(excluded, payloadOf(aliases)).relatedSummaries?.usedTokens,
    0,
    "a deferred gated stub cannot reappear through its represented card",
  );
  const fullSeed = aliases.find((node) => node.id === "s")!;
  const retainedFullSeed = {
    ...excluded,
    activated: [
      ...chained.activated,
      { entry: fullSeed, tokens: 1, score: 1, tier: "direct" as const, reasons: [], viaRefs: [] },
    ],
  };
  assert.equal(
    finalizeRelatedSummaries(retainedFullSeed, payloadOf(aliases)).relatedSummaries?.usedTokens,
    chained.relatedSummaries?.usedTokens,
    "an explicitly retained full entry remains active even when its card alias was deferred earlier",
  );
}

// R1: laterals stop pulling, so an active card's linked entry is a summary parent: its family, lovers, allies and
// items get lines. Without state lines it gets a fragment of its own that is only those lines, never its content.
function activeCardFamily() {
  const mother = (relationships: Record<string, string> = {}) =>
    entry("mother", {
      name: "Mother",
      family: "character",
      description: "Mina's mother.",
      content: "MOTHER BODY.",
      keys: ["Mother"],
      relationships,
    });
  const jacket = entry("jacket", {
    name: "Jacket",
    family: "item",
    tag: "item",
    description: "A pink jacket.",
    content: "JACKET BODY.",
    keys: ["Jacket"],
    relationships: { stub: "belongs_to" },
  });
  const sword = entry("sword", { name: "Sword", description: "An old sword.", keys: ["Sword"] });
  const stub = (relationships: Record<string, string>, patch: Partial<LmEntryNode> = {}) =>
    entry("stub", {
      name: "Mina",
      content: "STUB BODY.",
      keys: [],
      characterFilterMode: "exclude",
      characterFilterIds: ["mina"],
      relationships: { "char:mina": "represents", ...relationships },
      ...patch,
    });
  // The card and the persona themselves, so the fragment is named after them.
  const cast = (["character", "persona"] as const).map(
    (nodeType) =>
      ({
        nodeType,
        ref: `${nodeType === "character" ? "char" : "persona"}:mina`,
        id: "mina",
        name: "Mina",
        description: "",
        aliases: [],
        family: "character",
      }) as unknown as LmEntryNode,
  );
  const runCard = (entries: LmEntryNode[], overrides: Partial<LmRetrievalInput> = {}) =>
    run([...entries, ...cast], {
      activeCharacterIds: ["mina"],
      tokenBudget: 400,
      relatedSummaries: summarySettings({ budgetPercent: 50 }),
      ...overrides,
    });
  const fragmentOf = (result: ReturnType<typeof run>) =>
    result.activated.find((item) => item.entry.ref === "lore:stub");
  const tokensAddUp = (result: ReturnType<typeof run>, label: string) =>
    assert.equal(
      result.totalTokens,
      result.activated.reduce((sum, item) => sum + item.tokens, 0),
      label,
    );

  const personaStub = entry("stub", {
    name: "Mina",
    content: "STUB BODY.",
    keys: [],
    relationships: { "persona:mina": "represents", sword: "owns" },
  });
  const variants: Array<{ label: string; entries: LmEntryNode[]; overrides: Partial<LmRetrievalInput> }> = [
    {
      label: "linked by char:",
      entries: [stub({ sword: "owns" }), mother({ "char:mina": "family_of" }), jacket, sword],
      overrides: {},
    },
    {
      label: "linked on the entry",
      entries: [stub({ mother: "family_of", sword: "owns" }), mother(), jacket, sword],
      overrides: {},
    },
    {
      label: "linked by persona:",
      entries: [personaStub, mother({ "persona:mina": "family_of" }), jacket, sword],
      overrides: { activeCharacterIds: [], activePersonaId: "mina" },
    },
  ];
  for (const { label, entries, overrides } of variants) {
    const result = runCard(entries, overrides);
    const fragment = fragmentOf(result);
    assert.equal(fragment?.tier, "card", label);
    const content = fragment?.injectedContent ?? "";
    assert.ok(content.startsWith("Mina, related entries (brief context):"), `${label}: ${content}`);
    assert.match(content, /- Mother: Mina's mother\./u, label);
    assert.match(content, /- Jacket: A pink jacket\./u, `${label}: items sit next to family`);
    assert.ok(!content.includes("STUB BODY"), `${label}: never the linked entry's content`);
    assert.ok(!content.includes("Sword"), `${label}: a stored owns lists nothing`);
    assert.ok(!result.activated.some((item) => item.entry.ref === "lore:mother"), `${label}: a lateral does not pull`);
    assert.ok(!result.activated.some((item) => item.entry.ref === "lore:sword"), `${label}: owns pulls nothing`);
    assert.ok(
      !result.suppressed.some((item) => item.entry.ref === "lore:stub"),
      `${label}: the fragment is not also listed as suppressed`,
    );
    assert.equal(result.relatedSummaries?.parents.find((p) => p.parentRef === "lore:stub")?.summaryOnly, true, label);
    tokensAddUp(result, label);
  }

  // With state lines, the card's own fragment carries the lines after its state.
  const sheet = runCard([
    stub({ mother: "family_of" }, { content: "Role: Hero student\nCurrently: Training" }),
    mother(),
    jacket,
  ]);
  const sheetContent = fragmentOf(sheet)?.injectedContent ?? "";
  assert.ok(
    sheetContent.startsWith(
      "Mina, current state:\nRole: Hero student\nCurrently: Training\n\nRelated entries (brief context):",
    ),
    sheetContent,
  );
  assert.match(sheetContent, /- Mother: Mina's mother\./u);
  assert.equal(sheet.relatedSummaries?.parents.find((p) => p.parentRef === "lore:stub")?.summaryOnly, undefined);

  // A 0% share (the only off switch since the toggle went): the stub stays suppressed and the family is gone.
  const off = runCard(variants[1]!.entries, { relatedSummaries: summarySettings({ budgetPercent: 0 }) });
  assert.ok(!fragmentOf(off));
  assert.equal(off.suppressed.find((item) => item.entry.ref === "lore:stub")?.reason, "excluded_by_card");

  // A linked entry without a card filter that nothing matched gets the fragment too.
  const open = runCard([
    stub({ mother: "family_of" }, { characterFilterMode: "any", characterFilterIds: [] }),
    mother(),
  ]);
  assert.ok(fragmentOf(open)?.injectedContent?.startsWith("Mina, related entries (brief context):"));

  // No listed link, no fragment.
  const quiet = runCard([stub({ sword: "owns" }), sword]);
  assert.ok(!fragmentOf(quiet), "a linked entry with nothing to list adds nothing");
  assert.equal(quiet.suppressed.find((item) => item.entry.ref === "lore:stub")?.reason, "excluded_by_card");

  // The fragment leaves with its last line: when the refill takes the child as a full entry, and after Stage 2.
  const solo = runCard([stub({ mother: "family_of" }), mother()]);
  assert.ok(fragmentOf(solo));
  dropRelatedSummaryChild(solo.relatedSummaries!, "lore:mother");
  assert.ok(!fragmentOf(solo), "the refill drops an emptied fragment");
  assert.ok(!solo.relatedSummaries!.parents.some((p) => p.parentRef === "lore:stub"));
  const lateEntries = [stub({ mother: "family_of" }), mother(), jacket];
  const late = runCard(lateEntries);
  const finalized = finalizeRelatedSummaries(
    { ...late, summaryRejectedRefs: ["lore:mother", "lore:jacket"] },
    payloadOf([...lateEntries, ...cast]),
  );
  assert.ok(!fragmentOf(finalized), "Stage 2 drops a fragment whose lines all went");
  tokensAddUp(finalized, "tokens after the dropped fragment");
  const partial = finalizeRelatedSummaries(
    { ...late, summaryRejectedRefs: ["lore:jacket"] },
    payloadOf([...lateEntries, ...cast]),
  );
  const kept = fragmentOf(partial)?.injectedContent ?? "";
  assert.ok(kept.startsWith("Mina, related entries (brief context):"), kept);
  assert.ok(kept.includes("- Mother:") && !kept.includes("Jacket"), kept);
}

function main() {
  activeCardFamily();
  reviewEdgeCases();
  offIsExact();
  unusedReserveIsRefunded();
  refundPreservesGroupPriority();
  refillRejectionKeepsItsReason();
  reservedCompetesWithLeftover();
  parentBookRemainingCap();
  fullChildDropsItsSummary();
  basicGroupingAndMaxChars();
  stubPlaceholderIsNoSummary();
  finalizerRemovesLostParentAndFullChild();
  finalizerRemovesWhenNeedsPrerequisiteDrops();
  protectionsSkipUnsafeChildren();
  constantsAloneDoNotSeed();
  deterministicMultiParentDedup();
  summaryRefsDoNotOpenNeedsGates();
  pulledParents();
  linesRotatePerTurn();
  linesTakeTurnsAcrossKinds();
  console.log("lorebook-manager-related-summaries regression passed");
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
