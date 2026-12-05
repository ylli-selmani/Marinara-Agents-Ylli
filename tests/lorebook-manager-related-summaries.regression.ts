/**
 * The links block under injected entries (R2) and its related summaries: off parity, the reserved/leftover budget
 * split, the append-only refill, names on both ends of a link, upward names and their gates, and the Stage 2
 * finalizer's shrink-or-remove contract. The fixtures drive the real `simulateLorebookRetrieval`; no packing or
 * formatting logic is copied into the test.
 */
import assert from "node:assert/strict";
import {
  countLinkLines,
  finalizeRelatedSummaries,
  shrinkRelatedSummaryChild,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/related-summaries.js";
import {
  estimateEntryTokens,
  simulateLorebookRetrieval,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/retrieval.js";
import { DEFAULT_RELATED_SUMMARIES } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/summary-settings.js";
import type {
  LmEntryNode,
  LmGraphPayload,
  LmRelatedLineKind,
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

/** A Character Card or Persona node, so blocks can name it. */
const castNode = (kind: "character" | "persona", id: string, name: string) =>
  ({
    nodeType: kind,
    ref: `${kind === "character" ? "char" : "persona"}:${id}`,
    id,
    name,
    description: "",
    aliases: [],
    family: "character",
  }) as unknown as LmEntryNode;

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

type RunResult = ReturnType<typeof run>;

const withoutDuration = (result: RunResult) => ({
  ...result,
  durationMs: 0,
});

/** The child refs of one entry's block, optionally only one kind of line. */
const linesOf = (result: RunResult, parentRef: string, kind?: LmRelatedLineKind) =>
  result.relatedSummaries?.parents
    .find((parent) => parent.parentRef === parentRef)
    ?.lines.filter((line) => !kind || line.kind === kind)
    .map((line) => line.childRef) ?? [];
const summaryLinesOf = (result: RunResult, parentRef: string) => linesOf(result, parentRef, "summary");
const contentOf = (result: RunResult, id: string) =>
  result.activated.find((item) => item.entry.ref === `lore:${id}`)?.injectedContent;
const tokensAddUp = (result: RunResult, label: string) =>
  assert.equal(
    result.totalTokens,
    result.activated.reduce((sum, item) => sum + item.tokens, 0),
    label,
  );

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
  assert.equal(contentOf(off, "anchor"), undefined, "0% turns the names off too");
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

// R2: a child the refill takes as a full entry keeps its link as a name; only the description goes.
function fullChildShrinksItsSummary() {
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
  assert.deepEqual(summaryLinesOf(planned, "lore:anchor"), ["lore:child"], "the child was summarized");
  assert.ok(!planned.activated.some((item) => item.entry.ref === "lore:child"));

  const result = run(entries, { queryText: "scout anchor", tokenBudget: 60, relatedSummaries: summary });
  const fullChild = result.activated.find((item) => item.entry.ref === "lore:child");
  assert.ok(fullChild, "refill selected the child as a full entry");
  assert.ok(!result.suppressed.some((item) => item.entry.ref === "lore:child"));
  assert.equal(contentOf(result, "anchor"), "Body.\n\nLinks:\n- In it: Child", "the summary shrank to a name");
  assert.deepEqual(linesOf(result, "lore:anchor", "in_prompt"), ["lore:child"]);
  assert.ok(
    (result.relatedSummaries?.usedTokens ?? 0) < (planned.relatedSummaries?.usedTokens ?? 0),
    "the shrink refunded the description",
  );
  assert.ok(result.totalTokens <= 60);
  tokensAddUp(result, "tokens after the shrink");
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
  });
  // One line per relation, in the fixed order down the hierarchy; each summary under its line.
  assert.equal(
    contentOf(result, "anchor"),
    [
      "Body.",
      "",
      "Links:",
      "- In it:",
      "  - Lighthouse: A tall white tower watching the bay from",
      "- Sections:",
      "  - Dock: Wooden piers.",
      "- Members:",
      "  - Sailor: Keeps watch.",
      "- Owns:",
      "  - Blade: A stolen blade.",
    ].join("\n"),
  );

  const info = result.relatedSummaries;
  assert.ok(info);
  assert.equal(info.parents.length, 1);
  const lighthouse = info.parents[0]!.lines.find((line) => line.childRef === "lore:lighthouse");
  assert.ok(lighthouse);
  assert.equal(lighthouse.kind, "summary");
  assert.equal(lighthouse.relation, "located_in");
  assert.equal(lighthouse.direction, "in");
  assert.equal(lighthouse.description, "A tall white tower watching the bay from");
  assert.equal(lighthouse.description.length, 40);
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
  });
  const content = contentOf(result, "anchor") ?? "";
  assert.match(content, /- Dock: Wooden piers\./u);
  assert.ok(!content.includes("Linked lore entry"), "a placeholder is not a summary");
  assert.ok(
    !result.relatedSummaries?.parents.some((parent) => parent.lines.some((line) => line.childRef === "lore:wren")),
    "the stub gets no line",
  );
}

function finalizerRemovesLostParentAndShrinksFullChild() {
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
  tokensAddUp(afterLost, "tokens after the lost parent");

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
  assert.equal(contentOf(afterChild, "anchor"), "Body.\n\nLinks:\n- In it: lighthouse", "a full child keeps its name");
  assert.deepEqual(linesOf(afterChild, "lore:anchor", "in_prompt"), ["lore:lighthouse"]);
  assert.ok((afterChild.relatedSummaries?.usedTokens ?? 0) < (result.relatedSummaries?.usedTokens ?? 0));
  tokensAddUp(afterChild, "tokens after the shrink");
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
  tokensAddUp(after, "tokens after the gate");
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
  const has = (result: RunResult, id: string) => result.activated.some((item) => item.entry.ref === `lore:${id}`);

  const quiet = run(entries, { ...options, queryText: "a quiet harbor" });
  assert.ok(has(quiet, "realm"), "the constant is still in");
  assert.ok(!has(quiet, "cosmos"), "a constant alone pulls no 1-hop neighbour");
  assert.ok(!has(quiet, "dock"), "a constant alone primes no secondary keys");
  assert.deepEqual(summaryLinesOf(quiet, "lore:realm"), [], "a constant alone carries no related summaries");
  assert.equal(contentOf(quiet, "realm"), "Body.\n\nLinks:\n- Part of: cosmos", "it still names its own whole");

  const named = run(entries, { ...options, queryText: "back in the realm, by the harbor" });
  assert.ok(has(named, "cosmos"), "named this turn, it pulls like any entry");
  assert.ok(has(named, "dock"), "named this turn, it primes like any entry");
  assert.deepEqual(summaryLinesOf(named, "lore:realm"), ["lore:lands"], "named this turn, it carries summaries");
  assert.deepEqual(linesOf(named, "lore:realm", "in_prompt").sort(), ["lore:cosmos", "lore:dock"]);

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

// R1 S4: an entry a link pulled in lists its own children, with Max per pulled parent (default 3), and never describes
// the entry that pulled it, packed or not. R2: it names that entry when it is in the prompt.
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

function pulledParents() {
  const settings = summarySettings({ budgetPercent: 50 });
  const pulled = run(hallEntries(4), { queryText: "seed", tokenBudget: 400, relatedSummaries: settings });
  const hall = pulled.activated.find((item) => item.entry.ref === "lore:hall");
  assert.equal(hall?.tier, "graph_1hop", "the hall comes in by the seed's member_of");
  assert.equal(summaryLinesOf(pulled, "lore:hall").length, 3, "a pulled parent takes Max per pulled parent (3)");
  assert.ok(!summaryLinesOf(pulled, "lore:hall").includes("lore:seed"), "it never describes the entry that pulled it");
  assert.deepEqual(linesOf(pulled, "lore:hall", "in_prompt"), ["lore:seed"], "it names it");
  assert.deepEqual(linesOf(pulled, "lore:seed", "in_prompt"), ["lore:hall"], "and the seed names the hall");

  const strong = run(hallEntries(4), { queryText: "seed guildhall", tokenBudget: 400, relatedSummaries: settings });
  assert.equal(
    summaryLinesOf(strong, "lore:hall").length,
    4,
    "the same hall as a keyword hit takes Max per parent (6)",
  );

  const none = run(hallEntries(4), {
    queryText: "seed",
    tokenBudget: 400,
    relatedSummaries: summarySettings({ budgetPercent: 50, maxPerPulledParent: 0 }),
  });
  assert.deepEqual(summaryLinesOf(none, "lore:hall"), [], "0 lines under pulled parents");
  assert.deepEqual(linesOf(none, "lore:hall", "in_prompt"), ["lore:seed"], "names stay");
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
  assert.deepEqual(summaryLinesOf(sharedRun, "lore:plaza"), ["lore:statue"]);
  assert.deepEqual(summaryLinesOf(sharedRun, "lore:hall"), [], "a keyword parent outranks a pulled one");
}

function linesRotatePerTurn() {
  const settings = summarySettings({ budgetPercent: 50 });
  const entries = hallEntries(8);
  const pick = (queryText: string, extra: Partial<LmRetrievalInput> = {}) =>
    summaryLinesOf(run(entries, { queryText, tokenBudget: 600, relatedSummaries: settings, ...extra }), "lore:hall");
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
    const lines = summaryLinesOf(
      run(owner, { queryText: text, tokenBudget: 600, relatedSummaries: settings }),
      "lore:owner",
    );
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
    const lines = summaryLinesOf(
      run(town, { queryText: text, tokenBudget: 600, relatedSummaries: settings }),
      "lore:town",
    );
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
  const cast = [castNode("character", "mina", "Mina"), castNode("persona", "mina", "Mina")];
  const runCard = (entries: LmEntryNode[], overrides: Partial<LmRetrievalInput> = {}) =>
    run([...entries, ...cast], {
      activeCharacterIds: ["mina"],
      tokenBudget: 400,
      relatedSummaries: summarySettings({ budgetPercent: 50 }),
      ...overrides,
    });
  const fragmentOf = (result: RunResult) => result.activated.find((item) => item.entry.ref === "lore:stub");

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
    assert.equal(
      fragment?.injectedContent,
      "Mina's links:\n- Owns:\n  - Jacket: A pink jacket.\n- Family:\n  - Mother: Mina's mother.",
      `${label}: items sit next to family, under the card's name`,
    );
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
    sheetContent.startsWith("Mina, current state:\nRole: Hero student\nCurrently: Training\n\nLinks:\n"),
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
  assert.ok(fragmentOf(open)?.injectedContent?.startsWith("Mina's links:\n"));

  // No listed link, no fragment.
  const quiet = runCard([stub({ sword: "owns" }), sword]);
  assert.ok(!fragmentOf(quiet), "a linked entry with nothing to list adds nothing");
  assert.equal(quiet.suppressed.find((item) => item.entry.ref === "lore:stub")?.reason, "excluded_by_card");

  // R2: when the refill takes the child as a full entry, the fragment keeps the link as a name.
  const solo = runCard([stub({ mother: "family_of" }), mother()]);
  assert.ok(fragmentOf(solo));
  shrinkRelatedSummaryChild(solo.relatedSummaries!, "lore:mother");
  assert.equal(fragmentOf(solo)?.injectedContent, "Mina's links:\n- Family: Mother");
  assert.deepEqual(linesOf(solo, "lore:stub", "in_prompt"), ["lore:mother"]);
  // The fragment leaves with its last line after Stage 2.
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
  assert.equal(kept, "Mina's links:\n- Family:\n  - Mother: Mina's mother.");
}

// R2 rule 1: a link between two entries in the prompt is named on both ends, worded from each end; a summary of a
// neighbour the prompt doesn't hold sits under the same line.
function bothEndsNamed() {
  const entries = [
    entry("harbor", { name: "North Harbor", keys: ["harbor"], description: "A busy port." }),
    entry("lighthouse", {
      name: "Lighthouse",
      keys: ["lighthouse"],
      description: "A tall tower.",
      relationships: { harbor: "located_in" },
    }),
    entry("village", {
      name: "Fishing Village",
      keys: ["village"],
      description: "Huts.",
      relationships: { harbor: "near" },
    }),
    entry("dock", { name: "Dock", description: "Wooden piers.", relationships: { harbor: "located_in" } }),
  ];
  const payload = payloadOf(entries);
  const result = run(entries, {
    queryText: "harbor lighthouse village",
    tokenBudget: 400,
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  });
  assert.equal(
    contentOf(result, "harbor"),
    "Body.\n\nLinks:\n- In it: Lighthouse\n  - Dock: Wooden piers.\n- Near: Fishing Village",
  );
  assert.equal(contentOf(result, "lighthouse"), "Body.\n\nLinks:\n- Located in: North Harbor");
  assert.equal(contentOf(result, "village"), "Body.\n\nLinks:\n- Near: North Harbor");
  assert.equal(finalizeRelatedSummaries(result, payload), result, "every name is still true after Stage 2");
  tokensAddUp(result, "tokens with names");

  // Stage 2 turns the village down: its own block goes, and so does its name on the harbor.
  const rejected = finalizeRelatedSummaries(
    {
      ...result,
      activated: result.activated.filter((item) => item.entry.ref !== "lore:village"),
      summaryRejectedRefs: ["lore:village"],
    },
    payload,
  );
  assert.equal(contentOf(rejected, "harbor"), "Body.\n\nLinks:\n- In it: Lighthouse\n  - Dock: Wooden piers.");
  assert.deepEqual(linesOf(rejected, "lore:village"), []);
  tokensAddUp(rejected, "tokens after the rejection");

  // A neighbour that left the prompt loses its name; the summary keeps its line.
  const lost = finalizeRelatedSummaries(
    { ...result, activated: result.activated.filter((item) => item.entry.ref !== "lore:lighthouse") },
    payload,
  );
  assert.equal(
    contentOf(lost, "harbor"),
    "Body.\n\nLinks:\n- In it:\n  - Dock: Wooden piers.\n- Near: Fishing Village",
  );
}

// R2: line order (up, down, uses, laterals with related_to last), the wording per direction, and the name cut.
function lineOrderAndWording() {
  const entries = [
    entry("keep", { name: "Keep", keys: ["keep"], relationships: { realm: "located_in", magic: "uses" } }),
    entry("realm", { name: "R".repeat(100), keys: ["realm"] }),
    entry("room", { name: "Room", keys: ["room"], relationships: { keep: "located_in" } }),
    entry("lord", { name: "Lord", keys: ["lord"], relationships: { keep: "leads" } }),
    entry("magic", { name: "Magic", keys: ["magic"] }),
    entry("town", { name: "Town", keys: ["town"], relationships: { keep: "near" } }),
    entry("rumor", { name: "Rumor", keys: ["rumor"], relationships: { keep: "related_to" } }),
    entry("foe", { name: "Foe", keys: ["foe"], relationships: { keep: "rival_of" } }),
    entry("friend", { name: "Friend", keys: ["friend"], relationships: { keep: "ally_of" } }),
    // Two entries by one name read as one name.
    ...["guard-a", "guard-b"].map((id) =>
      entry(id, { name: "Guard", keys: [id], relationships: { keep: "member_of" } }),
    ),
  ];
  const result = run(entries, {
    queryText: "keep realm room lord magic town rumor foe friend guard-a guard-b",
    tokenBudget: 800,
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  });
  assert.equal(
    contentOf(result, "keep"),
    [
      "Body.",
      "",
      "Links:",
      `- Located in: ${"R".repeat(80)}`,
      "- In it: Room",
      "- Members: Guard",
      "- Led by: Lord",
      "- Uses: Magic",
      "- Near: Town",
      "- Allies: Friend",
      "- Rivals: Foe",
      "- Related: Rumor",
    ].join("\n"),
  );
  assert.equal(contentOf(result, "lord"), "Body.\n\nLinks:\n- Leads: Keep");
  assert.equal(contentOf(result, "magic"), "Body.\n\nLinks:\n- Used by: Keep");
}

// R2: at most 8 names on one line, cut silently, in name order.
function eightNamesPerLine() {
  const rooms = Array.from({ length: 10 }, (_, index) =>
    entry(`room${index}`, { name: `Room ${index}`, keys: [`room${index}`], relationships: { hub: "located_in" } }),
  );
  const entries = [entry("hub", { name: "Hub", keys: ["hub"] }), ...rooms];
  const result = run(entries, {
    queryText: ["hub", ...rooms.map((room) => room.id)].join(" "),
    tokenBudget: 2000,
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  });
  assert.equal(rooms.filter((room) => contentOf(result, room.id) !== undefined).length, 10, "precondition");
  const names = Array.from({ length: 8 }, (_, index) => `Room ${index}`).join("; ");
  assert.equal(contentOf(result, "hub"), `Body.\n\nLinks:\n- In it: ${names}`);
  assert.equal(contentOf(result, "room9"), "Body.\n\nLinks:\n- Located in: Hub", "every room still names the hub");
}

// R2 rule 3: an entry names its own place, whole, group, owner or kind when the prompt doesn't hold it, behind the same
// gates as a summary; a Weak upward link gets a summary where one fits.
function upwardNames() {
  const village = (patch: Partial<LmEntryNode> = {}) =>
    entry("village", { name: "Village", keys: ["village"], description: "A quiet village.", ...patch });
  const cottage = (relation = "located_in", patch: Partial<LmEntryNode> = {}) =>
    entry("cottage", { name: "Cottage", keys: ["cottage"], relationships: { village: relation }, ...patch });
  const options = { tokenBudget: 400, maxOneHop: 0, relatedSummaries: summarySettings({ budgetPercent: 50 }) };
  const upward = (entries: LmEntryNode[], queryText = "cottage", scoped?: ReadonlySet<string>) =>
    run(entries, { ...options, queryText }, scoped);

  const base = upward([cottage(), village()]);
  assert.equal(contentOf(base, "village"), undefined, "precondition: the village is not in the prompt");
  assert.equal(contentOf(base, "cottage"), "Body.\n\nLinks:\n- Located in: Village");
  assert.deepEqual(linesOf(base, "lore:cottage", "upward"), ["lore:village"]);
  const basePayload = payloadOf([cottage(), village()]);
  assert.equal(finalizeRelatedSummaries(base, basePayload), base, "Stage 2 keeps an upward name");
  const rejected = finalizeRelatedSummaries({ ...base, summaryRejectedRefs: ["lore:village"] }, basePayload);
  assert.equal(contentOf(rejected, "cottage"), undefined, "a rejected neighbour loses its name");
  assert.deepEqual(rejected.relatedSummaries?.parents, []);

  const gates: Array<[string, RunResult]> = [
    ["grouped", upward([cottage(), village({ group: "places" })])],
    ["disabled", upward([cottage(), village({ enabled: false })])],
    ["needs unmet", upward([cottage(), village({ relationships: { guard: "needs" } }), entry("guard")])],
    [
      "NOT-logic word in the chat",
      upward(
        [cottage(), village({ selective: true, selectiveLogic: "notAny", secondaryKeys: ["spoiler"] })],
        "cottage spoiler",
      ),
    ],
    ["out of scope", upward([cottage(), village({ lorebookId: "other" })], "cottage", new Set(["book"]))],
  ];
  for (const [label, result] of gates) assert.equal(contentOf(result, "cottage"), undefined, label);
  const open: Array<[string, RunResult]> = [
    ["needs met", upward([cottage(), village({ relationships: { guard: "needs" } }), entry("guard")], "cottage guard")],
    [
      "secondary keys",
      upward([cottage(), village({ selective: true, selectiveLogic: "andAny", secondaryKeys: ["x"] })]),
    ],
  ];
  for (const [label, result] of open) {
    assert.equal(contentOf(result, "cottage"), "Body.\n\nLinks:\n- Located in: Village", label);
  }

  // Weak: the upward neighbour is a summary candidate, so a summary parent describes it instead of naming it.
  const weak = upward([cottage("located_in, weak"), village()]);
  assert.equal(contentOf(weak, "cottage"), "Body.\n\nLinks:\n- Located in:\n  - Village: A quiet village.");
  // A constant alone holds names only.
  const constant = upward([cottage("located_in, weak", { constant: true }), village()], "nothing here");
  assert.equal(contentOf(constant, "cottage"), "Body.\n\nLinks:\n- Located in: Village");
  // Each child is described once: the second Weak holder falls back to the name.
  const well = entry("well", { name: "Well", keys: ["well"], relationships: { village: "located_in, weak" } });
  const shared = upward([cottage("located_in, weak"), well, village()], "cottage well");
  const kinds = ["lore:cottage", "lore:well"].flatMap(
    (ref) =>
      shared.relatedSummaries?.parents.find((parent) => parent.parentRef === ref)?.lines.map((l) => l.kind) ?? [],
  );
  assert.deepEqual(kinds.sort(), ["summary", "upward"], `one summary, one name: ${kinds.join(", ")}`);
}

// R2: links straight to a Character Card or Persona name it while it is active; a card's linked entry goes by the
// card's name.
function cardAndPersonaNames() {
  const entries = [
    entry("friend", { name: "Friend", keys: ["friend"], relationships: { "char:mina": "ally_of" } }),
    entry("jacket", { name: "Jacket", keys: ["jacket"], relationships: { "char:mina": "belongs_to" } }),
    entry("letter", { name: "Letter", keys: ["letter"], relationships: { "persona:rin": "belongs_to" } }),
    entry("rival", { name: "Rival", keys: ["rival"], relationships: { "char:ochaco": "rival_of" } }),
    entry("stub", { name: "Ochaco entry", keys: [], content: "STUB", relationships: { "char:ochaco": "represents" } }),
    castNode("character", "mina", "Mina"),
    castNode("character", "ochaco", "Ochaco"),
    castNode("persona", "rin", "Rin"),
  ];
  const options = {
    queryText: "friend jacket letter rival",
    tokenBudget: 400,
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  };
  const active = run(entries, { ...options, activeCharacterIds: ["mina", "ochaco"], activePersonaId: "rin" });
  assert.equal(contentOf(active, "friend"), "Body.\n\nLinks:\n- Allies: Mina");
  const friendLine = active.relatedSummaries?.parents.find((parent) => parent.parentRef === "lore:friend")?.lines[0];
  assert.deepEqual(
    [friendLine?.childRef, friendLine?.relation, friendLine?.direction, friendLine?.kind],
    ["char:mina", "ally_of", "both", "in_prompt"],
    "a lateral card link is stored undirected, like any lateral",
  );
  assert.equal(contentOf(active, "jacket"), "Body.\n\nLinks:\n- Belongs to: Mina");
  assert.equal(contentOf(active, "letter"), "Body.\n\nLinks:\n- Belongs to: Rin");
  assert.equal(contentOf(active, "rival"), "Body.\n\nLinks:\n- Rivals: Ochaco", "the card's name, not its entry's");
  assert.equal(contentOf(active, "stub"), "Ochaco's links:\n- Rivals: Rival", "and the card names the entry back");
  assert.equal(finalizeRelatedSummaries(active, payloadOf(entries)), active, "active cards stay named after Stage 2");

  const inactive = run(entries, options);
  for (const id of ["friend", "jacket", "letter", "rival"]) {
    assert.equal(contentOf(inactive, id), undefined, `${id}: an inactive card is not named`);
  }
}

// Neon R2 review: a shrink never breaks the 8-name cap, and two entries with one name take one slot.
function namesCapHoldsThroughShrinks() {
  const rooms = Array.from({ length: 8 }, (_, index) =>
    entry(`room${index}`, { name: `Room ${index}`, keys: [`room${index}`], relationships: { hub: "located_in" } }),
  );
  const cellar = entry("cellar", {
    name: "Cellar",
    keys: ["cellar"],
    description: "A damp cellar.",
    relationships: { hub: "located_in" },
  });
  const hub = entry("hub", { name: "Hub", keys: ["hub"] });
  const entries = [hub, ...rooms, cellar];
  const names = rooms.map((room) => room.name).join("; ");
  const options = {
    queryText: ["hub", ...rooms.map((room) => room.id)].join(" "),
    tokenBudget: 2000,
    maxOneHop: 0,
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  };
  const base = run(entries, options);
  assert.equal(
    contentOf(base, "hub"),
    `Body.\n\nLinks:\n- In it: ${names}\n  - Cellar: A damp cellar.`,
    "precondition",
  );

  // The refill takes the cellar as a full entry: the line already names 8, so the summary goes instead.
  const refilled = run(entries, options);
  const refund = shrinkRelatedSummaryChild(refilled.relatedSummaries!, "lore:cellar");
  assert.ok((refund?.tokens ?? 0) > 0, "the dropped summary is refunded");
  assert.equal(contentOf(refilled, "hub"), `Body.\n\nLinks:\n- In it: ${names}`);
  assert.equal(linesOf(refilled, "lore:hub").length, 8);

  // Stage 2 the same way.
  const cellarItem: LmRetrievalActivatedItem = {
    entry: cellar,
    tokens: estimateEntryTokens(cellar),
    score: 1,
    tier: "direct",
    reasons: [],
    viaRefs: [],
  };
  const after = finalizeRelatedSummaries({ ...base, activated: [...base.activated, cellarItem] }, payloadOf(entries));
  assert.equal(contentOf(after, "hub"), `Body.\n\nLinks:\n- In it: ${names}`);
  assert.equal(linesOf(after, "lore:hub").length, 8);
  tokensAddUp(after, "tokens after the dropped summary");

  // A second "Room 1" shows once and takes no slot, so Room 7 still fits; both entries stay on the line.
  const twin = entry("twin", { name: "Room 1", keys: ["twin"], relationships: { hub: "located_in" } });
  const twins = run([hub, ...rooms, twin], { ...options, queryText: `${options.queryText} twin` });
  assert.equal(contentOf(twins, "hub"), `Body.\n\nLinks:\n- In it: ${names}`);
  assert.equal(linesOf(twins, "lore:hub", "in_prompt").length, 9);
  const twinLines = twins.relatedSummaries?.parents.find((parent) => parent.parentRef === "lore:hub")?.lines ?? [];
  assert.deepEqual(countLinkLines(twinLines), { names: 8, summaries: 0 }, "names count as the prompt shows them");
}

// Neon R2 review: a card stays in the scene when Stage 2 turns its linked entry down or its needs hold the entry back,
// so links to it keep the card's name.
function cardNameOutlivesItsEntry() {
  const rival = entry("rival", { name: "Rival", keys: ["rival"], relationships: { "char:ochaco": "rival_of" } });
  const stub = (relationships: Record<string, string> = {}) =>
    entry("stub", {
      name: "Ochaco entry",
      keys: [],
      content: "STUB",
      relationships: { "char:ochaco": "represents", ...relationships },
    });
  const ochaco = castNode("character", "ochaco", "Ochaco");
  const options = {
    queryText: "rival",
    tokenBudget: 400,
    activeCharacterIds: ["ochaco"],
    relatedSummaries: summarySettings({ budgetPercent: 50 }),
  };
  const entries = [rival, stub(), ochaco];
  const base = run(entries, options);
  assert.equal(contentOf(base, "rival"), "Body.\n\nLinks:\n- Rivals: Ochaco", "precondition");
  const gated = finalizeRelatedSummaries(
    {
      ...base,
      activated: base.activated.filter((item) => item.entry.ref !== "lore:stub"),
      summaryRejectedRefs: ["lore:stub"],
    },
    payloadOf(entries),
  );
  assert.equal(
    contentOf(gated, "rival"),
    "Body.\n\nLinks:\n- Rivals: Ochaco",
    "the gate turned the entry down, not the card",
  );
  tokensAddUp(gated, "tokens after the rejected linked entry");

  const heldEntries = [rival, stub({ guard: "needs" }), entry("guard"), ochaco];
  const held = run(heldEntries, options);
  assert.ok(!held.activated.some((item) => item.entry.ref === "lore:stub"), "precondition: needs held the entry back");
  assert.equal(contentOf(held, "rival"), "Body.\n\nLinks:\n- Rivals: Ochaco");
  assert.equal(finalizeRelatedSummaries(held, payloadOf(heldEntries)), held, "and Stage 2 keeps the name");

  // A fragment's header is a name like any other: collapsed and cut.
  const spaced = run([rival, stub(), castNode("character", "ochaco", "Ochaco\n  Uraraka")], options);
  assert.equal(contentOf(spaced, "stub"), "Ochaco Uraraka's links:\n- Rivals: Rival");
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
  fullChildShrinksItsSummary();
  basicGroupingAndMaxChars();
  stubPlaceholderIsNoSummary();
  finalizerRemovesLostParentAndShrinksFullChild();
  finalizerRemovesWhenNeedsPrerequisiteDrops();
  protectionsSkipUnsafeChildren();
  constantsAloneDoNotSeed();
  deterministicMultiParentDedup();
  summaryRefsDoNotOpenNeedsGates();
  pulledParents();
  linesRotatePerTurn();
  linesTakeTurnsAcrossKinds();
  bothEndsNamed();
  lineOrderAndWording();
  eightNamesPerLine();
  upwardNames();
  cardAndPersonaNames();
  namesCapHoldsThroughShrinks();
  cardNameOutlivesItsEntry();
  console.log("lorebook-manager-related-summaries regression passed");
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
