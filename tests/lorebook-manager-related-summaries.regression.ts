/**
 * Related child summaries: off parity, the reserved/leftover budget split, the append-only refill, and the Stage 2
 * finalizer's removal-only contract. The fixtures drive the real `simulateLorebookRetrieval` and placement helpers;
 * no packing or formatting logic is copied into the test.
 */
import assert from "node:assert/strict";
import { finalizeRelatedSummaries } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/related-summaries.js";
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
  enabled: true,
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
    relatedSummaries: summarySettings({ enabled: false }),
  });
  assert.deepEqual(withoutDuration(disabled), withoutDuration(off), "the disabled setting is the previous run");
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
    entry("scout", { keys: ["scout"], relationships: { child: "related_to" } }),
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
    entry("anchor", { constant: true, relationships: { blade: "owns" } }),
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
    }),
  ];
  const result = run(entries, {
    queryText: "anchor",
    tokenBudget: 300,
    relatedSummaries: summarySettings({
      budgetPercent: 50,
      maxChars: 40,
      relations: ["located_in", "part_of", "member_of", "owns"],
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
    "outward owns is summarized",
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
    relatedSummaries: summarySettings({ budgetPercent: 50, relations: ["part_of", "member_of"] }),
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

function weakGraphParentsStayOut() {
  const entries = [
    entry("seed", { keys: ["seed"], relationships: { weak: "part_of" } }),
    entry("weak", { description: "Only graph-found." }),
    entry("echo", { description: "A child of a weak parent.", relationships: { weak: "located_in" } }),
  ];
  const result = run(entries, {
    queryText: "seed",
    tokenBudget: 200,
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  });
  assert.ok(
    result.activated.some((item) => item.entry.ref === "lore:weak"),
    "the weak parent is a graph 1-hop",
  );
  assert.deepEqual(result.relatedSummaries?.parents, [], "only keyword/location/constant parents are summarized");
  assert.equal(result.relatedSummaries?.usedTokens, 0);
}

function reviewEdgeCases() {
  const entries = [
    entry("anchor", { constant: true }),
    entry("child", {
      description: "a".repeat(39) + "😀 trailing text",
      relationships: { anchor: "located_in" },
    }),
  ];
  assert.deepEqual(
    withoutDuration(run(entries, { relatedSummaries: summarySettings({ relations: [] }) })),
    withoutDuration(run(entries)),
    "an empty relation list preserves ordinary packing exactly",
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

function main() {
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
  weakGraphParentsStayOut();
  console.log("lorebook-manager-related-summaries regression passed");
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
