/**
 * Description-only context for the children of parent entries. A parent keeps its own content and gets a short,
 * grouped list of related names and descriptions appended to the copied injected content. Nothing here mutates the
 * payload: summaries live on the activated item and in `result.relatedSummaries`, and the Stage 2 finalizer can only
 * take lines away (a late drop must never add lore after the gate).
 */
import { entryNeedsGates, representedEntityRefs, type LmLinkPull } from "./entity-ref.js";
import { normalizePlacementSettings, resolveEntryPlacementGroup } from "./placement.js";
import { relationWeight, summarizesLink } from "./relations.js";
import { summaryText, truncateText } from "./text-helpers.js";
import type {
  LmEntryNode,
  LmGraphPayload,
  LmPlacementSettings,
  LmRelatedSummaryInfo,
  LmRelatedSummaryLine,
  LmRelatedSummarySettings,
  LmRetrievalActivatedItem,
  LmRetrievalResult,
} from "./schema.js";

/** A constant is in every turn, so it anchors summaries only when a key or the location found it too (Ylli, 2026-12-02). */
const STRONG_PARENT_REASONS = new Set(["keyword", "location"]);
const DEFAULT_HEADER = "Related entries (brief context):";

export interface RelatedSummaryAdjacencyLink {
  neighborRef: string;
  relation: string;
  direction: "out" | "in" | "both";
  pull: LmLinkPull | null;
}

interface ParentPlanState {
  ref: string;
  item: LmRetrievalActivatedItem;
  baseTokens: number;
  baseInjectedContent?: string;
  baseText: string;
  lines: LmRelatedSummaryLine[];
  appendedTokens: number;
  /** The item exists only for its lines (a card's linked entry with nothing else in the prompt). */
  summaryOnly?: boolean;
  header?: string;
}

interface SummaryPlanState {
  placement: LmPlacementSettings;
  parents: Map<string, ParentPlanState>;
  /** The caller's selection: summary-only items are added to it and leave it with their last line. */
  activated: LmRetrievalActivatedItem[];
}

export interface RelatedSummaryPlanInput {
  activated: LmRetrievalActivatedItem[];
  adjacency: ReadonlyMap<string, readonly RelatedSummaryAdjacencyLink[]>;
  eligibleRefs: ReadonlySet<string>;
  entriesByRef: ReadonlyMap<string, LmEntryNode>;
  /** Expanded card/persona context plus every retained full entry. Summary refs are deliberately absent. */
  activeRefs: ReadonlySet<string>;
  /** NOT-logic selective entries whose exclusion words are in the chat: they stay out of the summaries too. */
  selectiveExcludedRefs: ReadonlySet<string>;
  /**
   * How strongly this turn's text found the child: a key, a shared-word hit over the bar or a meaning match. 0 = none.
   * Never a link's score: a line under a parent is there for the link already.
   */
  textEvidenceOf: (ref: string) => number;
  /** The turn's text: it seeds the per-turn shuffle, so the same text always shows the same lines. */
  queryText: string;
  settings: LmRelatedSummarySettings;
  /** Entries linked to an active Character Card or Persona (`represents`), with the card names: summary parents. */
  cardParents?: ReadonlyMap<string, string>;
  /**
   * Card parents with no item of their own: each lists its links in a fragment that is only those lines, never the
   * entry's content. Fragments that get lines are appended to `activated`.
   */
  summaryOnlyRefs?: ReadonlySet<string>;
  placement?: LmPlacementSettings;
  bookTokenBudgets: ReadonlyMap<string, number>;
  bookUsed: Map<string, number>;
  allocatedTokens: number;
}

export interface RelatedSummaryRefund {
  tokens: number;
  byBook: Array<{ lorebookId: string; tokens: number }>;
}

const PLAN_STATES = new WeakMap<LmRelatedSummaryInfo, SummaryPlanState>();

function textTokenCost(text: string): number {
  return text ? Math.max(1, Math.ceil((text.length + 4) / 4)) : 0;
}

function needsSatisfied(entry: LmEntryNode, active: ReadonlySet<string>): boolean {
  const { targets, mode } = entryNeedsGates(entry.relationships);
  const activeTarget = (ref: string) => ref !== entry.ref && active.has(ref);
  return targets.length === 0 || (mode === "any" ? targets.some(activeTarget) : targets.every(activeTarget));
}

/** A child's summary line; a card stub's placeholder ("Linked lore entry for the X card") counts as none. */
function descriptionText(raw: string, maxChars: number): string | null {
  const collapsed = summaryText(raw).replace(/\s+/gu, " ");
  if (!collapsed) return null;
  return truncateText(collapsed, maxChars).trimEnd();
}

function categoryRank(placement: LmPlacementSettings, categoryId: string): number {
  const index = placement.groups.findIndex((group) => group.id === categoryId);
  return index < 0 ? placement.groups.length : index;
}

function renderBlock(
  lines: readonly LmRelatedSummaryLine[],
  placement: LmPlacementSettings,
  header = DEFAULT_HEADER,
): string {
  if (lines.length === 0) return "";
  const groups = new Map<string, { id: string; label: string; rank: number; lines: LmRelatedSummaryLine[] }>();
  for (const line of lines) {
    const bucket = groups.get(line.categoryId) ?? {
      id: line.categoryId,
      label: line.categoryLabel,
      rank: categoryRank(placement, line.categoryId),
      lines: [],
    };
    bucket.lines.push(line);
    groups.set(line.categoryId, bucket);
  }
  const ordered = [...groups.values()].sort(
    (a, b) => a.rank - b.rank || a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
  );
  return [
    header,
    ...ordered.map(
      (group) => `${group.label}:\n${group.lines.map((line) => `- ${line.name}: ${line.description}`).join("\n")}`,
    ),
  ].join("\n");
}

function appendedSuffix(baseText: string, block: string): string {
  if (!block) return "";
  return baseText.length > 0 ? `\n\n${block}` : block;
}

/** FNV-1a: a small, stable hash for the per-turn shuffle (no crypto in shared code, which also runs in the client). */
function hashText(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Parent classes, strongest first. Location, keyword and card parents take Max per parent; pulled ones the smaller cap. */
const PRIORITY = { location: 4, keyword: 3, card: 2, confirmedPull: 1, loosePull: 0 } as const;

function parentPriority(
  item: LmRetrievalActivatedItem,
  cardParents: ReadonlyMap<string, string>,
  confirmedPull: (item: LmRetrievalActivatedItem) => boolean,
): number | null {
  if (item.reasons.some((reason) => reason.kind === "location")) return PRIORITY.location;
  if (item.reasons.some((reason) => reason.kind === "keyword")) return PRIORITY.keyword;
  if (cardParents.has(item.entry.ref)) return PRIORITY.card;
  if (item.tier === "graph_1hop") return confirmedPull(item) ? PRIORITY.confirmedPull : PRIORITY.loosePull;
  return null;
}

interface ChildCandidate {
  entry: LmEntryNode;
  relation: string;
  relationWeight: number;
  description: string;
  evidence: number;
}

/** One line per relation kind in turn, so six items can't crowd out family. */
function takeTurns(queues: ReadonlyMap<string, ChildCandidate[]>, kinds: readonly string[]): ChildCandidate[] {
  const out: ChildCandidate[] = [];
  for (let round = 0; ; round += 1) {
    let added = false;
    for (const kind of kinds) {
      const candidate = queues.get(kind)?.[round];
      if (!candidate) continue;
      out.push(candidate);
      added = true;
    }
    if (!added) return out;
  }
}

/**
 * A parent's children in line order. Children the turn's text found come first (strongest first); the rest are
 * shuffled per turn by the text, the parent and the child, so Simulate, Peek, the send and every swipe with the same
 * text show the same lines and the next turn shows others. Both groups take turns across relation kinds, heavier
 * kinds first from a per-turn starting point; `related_to` (the link for when nothing specific fits) only after every
 * other kind in its group.
 */
function rankChildren(candidates: readonly ChildCandidate[], queryText: string, parentRef: string): ChildCandidate[] {
  const relations = [...new Set(candidates.map((candidate) => candidate.relation))];
  const weighted = relations
    .filter((relation) => relation !== "related_to")
    .sort((a, b) => relationWeight(b) - relationWeight(a) || a.localeCompare(b));
  const offset = weighted.length > 0 ? hashText(`${queryText}\u0000${parentRef}`) % weighted.length : 0;
  const kinds = [...weighted.slice(offset), ...weighted.slice(0, offset)];
  const shuffleKey = new Map(
    candidates.map((candidate) => [
      candidate.entry.ref,
      hashText(`${queryText}\u0000${parentRef}\u0000${candidate.entry.ref}`),
    ]),
  );
  const queuesOf = (group: readonly ChildCandidate[], compare: (a: ChildCandidate, b: ChildCandidate) => number) => {
    const queues = new Map<string, ChildCandidate[]>();
    for (const candidate of group)
      queues.set(candidate.relation, [...(queues.get(candidate.relation) ?? []), candidate]);
    for (const queue of queues.values()) queue.sort(compare);
    return queues;
  };
  const byRef = (a: ChildCandidate, b: ChildCandidate) => a.entry.ref.localeCompare(b.entry.ref);
  const found = queuesOf(
    candidates.filter((candidate) => candidate.evidence > 0),
    (a, b) => b.evidence - a.evidence || (a.entry.order ?? 100) - (b.entry.order ?? 100) || byRef(a, b),
  );
  const rest = queuesOf(
    candidates.filter((candidate) => candidate.evidence <= 0),
    (a, b) => shuffleKey.get(a.entry.ref)! - shuffleKey.get(b.entry.ref)! || byRef(a, b),
  );
  const inTurn = (queues: ReadonlyMap<string, ChildCandidate[]>) => [
    ...takeTurns(queues, kinds),
    ...(queues.get("related_to") ?? []),
  ];
  return [...inTurn(found), ...inTurn(rest)];
}

/** Drop a summary-only item that has no lines left: it would be an empty entry in the prompt. */
function dropEmptySummaryOnly(parent: ParentPlanState, state: SummaryPlanState): void {
  if (!parent.summaryOnly || parent.lines.length > 0) return;
  const index = state.activated.indexOf(parent.item);
  if (index >= 0) state.activated.splice(index, 1);
  state.parents.delete(parent.ref);
}

function childEvidence(input: RelatedSummaryPlanInput, ref: string): number {
  const value = input.textEvidenceOf(ref);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function restoreParentContent(parent: ParentPlanState, state: SummaryPlanState): void {
  parent.item.tokens = parent.baseTokens;
  if (parent.baseInjectedContent !== undefined) parent.item.injectedContent = parent.baseInjectedContent;
  else delete parent.item.injectedContent;
  parent.lines = [];
  parent.appendedTokens = 0;
  state.parents.delete(parent.ref);
}

function applyParentContent(parent: ParentPlanState, state: SummaryPlanState): void {
  const block = renderBlock(parent.lines, state.placement, parent.header);
  const suffix = appendedSuffix(parent.baseText, block);
  parent.appendedTokens = textTokenCost(suffix);
  parent.item.tokens = parent.baseTokens + parent.appendedTokens;
  if (block) parent.item.injectedContent = parent.baseText + suffix;
  else restoreParentContent(parent, state);
}

function refreshInfo(info: LmRelatedSummaryInfo, state: SummaryPlanState): void {
  let usedTokens = 0;
  const parents: LmRelatedSummaryInfo["parents"] = [];
  for (const parent of state.parents.values()) {
    if (parent.lines.length === 0) continue;
    usedTokens += parent.appendedTokens;
    parents.push({
      parentRef: parent.ref,
      baseTokens: parent.baseTokens,
      ...(parent.baseInjectedContent !== undefined ? { baseInjectedContent: parent.baseInjectedContent } : {}),
      tokens: parent.item.tokens,
      lines: [...parent.lines],
      ...(parent.summaryOnly ? { summaryOnly: true } : {}),
      ...(parent.header ? { header: parent.header } : {}),
    });
  }
  info.usedTokens = usedTokens;
  info.parents = parents;
}

/**
 * Add summaries to retained parents, once, within the reserve and the parent's remaining book budget. The
 * caller owns the append-only full-entry refill; this pass never re-runs candidate selection or calls a model.
 */
export function planRelatedSummaries(input: RelatedSummaryPlanInput): LmRelatedSummaryInfo {
  const info: LmRelatedSummaryInfo = {
    allocatedTokens: Math.max(0, input.allocatedTokens),
    usedTokens: 0,
    parents: [],
  };
  const state: SummaryPlanState = {
    placement: normalizePlacementSettings(input.placement),
    parents: new Map(),
    activated: input.activated,
  };
  PLAN_STATES.set(info, state);
  if (input.allocatedTokens <= 0) return info;

  // Optional relations add to the always-listed ones (`summarizesLink`); an empty list leaves those.
  const optionalRelations = new Set(
    input.settings.optionalRelations.map((relation) => relation.trim().toLowerCase()).filter(Boolean),
  );
  const cardParents = input.cardParents ?? new Map<string, string>();

  const maxPerParent =
    Number.isFinite(input.settings.maxPerParent) && input.settings.maxPerParent > 0
      ? Math.max(1, Math.round(input.settings.maxPerParent))
      : 6;
  // 0 is a real value here (no lines under pulled parents), not a missing one.
  const maxPerPulledParent = Number.isFinite(input.settings.maxPerPulledParent)
    ? Math.max(0, Math.round(input.settings.maxPerPulledParent))
    : 3;
  const maxChars =
    Number.isFinite(input.settings.maxChars) && input.settings.maxChars > 0
      ? Math.max(1, Math.round(input.settings.maxChars))
      : 200;
  const usedChildren = new Set<string>();
  let usedSummaryTokens = 0;

  // Parents: locations, keyword hits, an active card's linked entry, and (R1) entries a link pulled in, which take the
  // smaller cap. Constants alone and loose picks (shared words, meaning, primed) never anchor lines: Stage 2 may still
  // turn a loose pick down, and a line must not outlive its reason.
  const activatedByRef = new Map(input.activated.map((item) => [item.entry.ref, item]));
  const activatedRefs = new Set(activatedByRef.keys());
  const confirmedMemo = new Map<string, boolean>();
  // A pull is confirmed when a seed it came through is a card's linked entry or a keyword/location hit; a 2-hop
  // section inherits its 1-hop parent's class.
  const confirmedPull = (item: LmRetrievalActivatedItem, seen = new Set<string>()): boolean => {
    const memo = confirmedMemo.get(item.entry.ref);
    if (memo !== undefined) return memo;
    seen.add(item.entry.ref);
    const confirmed = item.viaRefs.some((via) => {
      if (cardParents.has(via)) return true;
      const seed = activatedByRef.get(via);
      if (!seed || seen.has(via)) return false;
      if (seed.reasons.some((reason) => STRONG_PARENT_REASONS.has(reason.kind))) return true;
      return seed.tier === "graph_1hop" && confirmedPull(seed, seen);
    });
    confirmedMemo.set(item.entry.ref, confirmed);
    return confirmed;
  };
  const priorityOf = new Map<LmRetrievalActivatedItem, number>();
  const summaryOnly = new Set<LmRetrievalActivatedItem>();
  const parents = [
    ...input.activated.filter((item) => {
      const priority = parentPriority(item, cardParents, confirmedPull);
      if (priority === null || (priority < PRIORITY.card && maxPerPulledParent === 0)) return false;
      priorityOf.set(item, priority);
      return true;
    }),
    ...[...(input.summaryOnlyRefs ?? [])].flatMap((ref) => {
      const entry = input.entriesByRef.get(ref);
      const names = cardParents.get(ref);
      if (!entry || names === undefined || activatedRefs.has(ref)) return [];
      // Never the entry's content: the card itself is in the prompt, and its linked entry is only its links here.
      const item: LmRetrievalActivatedItem = {
        entry,
        injectedContent: "",
        tokens: 0,
        score: 1,
        tier: "card",
        reasons: [{ kind: "card_sheet", detail: `Related entries for ${names}`, score: 1 }],
        viaRefs: [],
      };
      summaryOnly.add(item);
      priorityOf.set(item, PRIORITY.card);
      return [item];
    }),
  ].sort(
    (a, b) => priorityOf.get(b)! - priorityOf.get(a)! || b.score - a.score || a.entry.ref.localeCompare(b.entry.ref),
  );

  for (const parent of parents) {
    if (usedSummaryTokens >= input.allocatedTokens) break;
    const lineCap = priorityOf.get(parent)! >= PRIORITY.card ? maxPerParent : maxPerPulledParent;
    // An entry never lists what pulled it in, whether or not that made it into the prompt.
    const pulledBy = new Set(parent.viaRefs);
    const candidates = new Map<string, ChildCandidate>();
    for (const link of input.adjacency.get(parent.entry.ref) ?? []) {
      const relation = link.relation.trim().toLowerCase();
      if (!summarizesLink(relation, link.direction, link.pull, optionalRelations)) continue;
      if (!input.eligibleRefs.has(link.neighborRef)) continue;
      const child = input.entriesByRef.get(link.neighborRef);
      if (!child || child.ref === parent.entry.ref || pulledBy.has(child.ref)) continue;
      // Full entries are already in the prompt; grouped children would spoil a mutex alternative.
      if (input.activeRefs.has(child.ref) || child.group?.trim()) continue;
      // Secondary keys gate the full entry, not this one-line pointer (Ylli, 2026-12-04: Aprida's selective
      // sublocations got no line). An entry whose NOT-logic exclusion words are in the chat still stays out.
      if (input.selectiveExcludedRefs.has(child.ref)) continue;
      if (!needsSatisfied(child, input.activeRefs)) continue;
      const description = descriptionText(child.description, maxChars);
      const name = child.name.trim();
      if (!description || !name) continue;
      const weight = relationWeight(relation);
      const previous = candidates.get(child.ref);
      if (previous && previous.relationWeight >= weight) continue;
      candidates.set(child.ref, {
        entry: child,
        relation,
        relationWeight: weight,
        description,
        evidence: childEvidence(input, child.ref),
      });
    }

    const children = rankChildren([...candidates.values()], input.queryText, parent.entry.ref);
    if (children.length === 0) continue;

    const fragment = summaryOnly.has(parent);
    const parentState: ParentPlanState = {
      ref: parent.entry.ref,
      item: parent,
      baseTokens: parent.tokens,
      ...(parent.injectedContent !== undefined ? { baseInjectedContent: parent.injectedContent } : {}),
      baseText: parent.injectedContent ?? parent.entry.content,
      lines: [],
      appendedTokens: 0,
      ...(fragment
        ? { summaryOnly: true, header: `${cardParents.get(parent.entry.ref)}, related entries (brief context):` }
        : {}),
    };

    for (const child of children) {
      if (parentState.lines.length >= lineCap) break;
      if (usedSummaryTokens >= input.allocatedTokens) break;
      if (usedChildren.has(child.entry.ref)) continue;
      const placementGroup = resolveEntryPlacementGroup(child.entry, state.placement);
      const line: LmRelatedSummaryLine = {
        childRef: child.entry.ref,
        name: child.entry.name.trim(),
        categoryId: placementGroup.id,
        categoryLabel: placementGroup.label,
        description: child.description,
      };
      const nextLines = [...parentState.lines, line];
      const block = renderBlock(nextLines, state.placement, parentState.header);
      const nextAppended = textTokenCost(appendedSuffix(parentState.baseText, block));
      const delta = nextAppended - parentState.appendedTokens;
      if (usedSummaryTokens + delta > input.allocatedTokens) continue;
      const bookId = parent.entry.lorebookId;
      const cap = input.bookTokenBudgets.get(bookId);
      const bookUsed = input.bookUsed.get(bookId) ?? 0;
      if (cap !== undefined && bookUsed + delta > cap) continue;
      parentState.lines = nextLines;
      parentState.appendedTokens = nextAppended;
      usedSummaryTokens += delta;
      usedChildren.add(child.entry.ref);
      input.bookUsed.set(bookId, bookUsed + delta);
    }

    if (parentState.lines.length === 0) continue;
    applyParentContent(parentState, state);
    state.parents.set(parent.entry.ref, parentState);
    if (fragment) input.activated.push(parent);
  }

  refreshInfo(info, state);
  return info;
}

interface ParentRemoval {
  parent: ParentPlanState;
  lines: LmRelatedSummaryLine[];
  appendedTokens: number;
  block: string;
  suffix: string;
  refund: number;
}

function childRemovals(state: SummaryPlanState, childRef: string): ParentRemoval[] {
  const removals: ParentRemoval[] = [];
  for (const parent of state.parents.values()) {
    if (!parent.lines.some((line) => line.childRef === childRef)) continue;
    const lines = parent.lines.filter((line) => line.childRef !== childRef);
    const block = renderBlock(lines, state.placement, parent.header);
    const suffix = appendedSuffix(parent.baseText, block);
    const appendedTokens = textTokenCost(suffix);
    removals.push({
      parent,
      lines,
      appendedTokens,
      block,
      suffix,
      refund: parent.appendedTokens - appendedTokens,
    });
  }
  return removals;
}

function refundOf(removals: readonly ParentRemoval[]): RelatedSummaryRefund {
  let tokens = 0;
  const byBook = new Map<string, number>();
  for (const removal of removals) {
    tokens += removal.refund;
    const bookId = removal.parent.item.entry.lorebookId;
    byBook.set(bookId, (byBook.get(bookId) ?? 0) + removal.refund);
  }
  return {
    tokens,
    byBook: [...byBook].map(([lorebookId, bookTokens]) => ({ lorebookId, tokens: bookTokens })),
  };
}

/** What the append-only refill would refund if it selected this child as a full entry, without changing anything. */
export function previewRelatedSummaryChild(info: LmRelatedSummaryInfo, childRef: string): RelatedSummaryRefund | null {
  const state = PLAN_STATES.get(info);
  if (!state) return null;
  const removals = childRemovals(state, childRef);
  return removals.length > 0 ? refundOf(removals) : null;
}

/** Remove one child's line everywhere. The caller only does this when that child becomes a full entry. */
export function dropRelatedSummaryChild(info: LmRelatedSummaryInfo, childRef: string): RelatedSummaryRefund | null {
  const state = PLAN_STATES.get(info);
  if (!state) return null;
  const removals = childRemovals(state, childRef);
  if (removals.length === 0) return null;
  for (const removal of removals) {
    const parent = removal.parent;
    parent.lines = removal.lines;
    parent.appendedTokens = removal.appendedTokens;
    parent.item.tokens = parent.baseTokens + removal.appendedTokens;
    if (removal.block) parent.item.injectedContent = parent.baseText + removal.suffix;
    else if (parent.baseInjectedContent !== undefined) parent.item.injectedContent = parent.baseInjectedContent;
    else delete parent.item.injectedContent;
    if (parent.lines.length === 0) state.parents.delete(parent.ref);
    dropEmptySummaryOnly(parent, state);
  }
  refreshInfo(info, state);
  return refundOf(removals);
}

function activeRefsAfterStage2(result: LmRetrievalResult, payload: LmGraphPayload): Set<string> {
  const seeds = new Set(
    (result.needsActiveRefs ?? []).filter((ref) => !result.summaryAliasGroups || !ref.startsWith("lore:")),
  );
  for (const item of result.activated) seeds.add(item.entry.ref);
  const disabledBooks = new Set(payload.lorebooks.filter((book) => book.enabled === false).map((book) => book.id));
  const stubToEntities = new Map<string, string[]>();
  const entityToStubs = new Map<string, string[]>();
  const excluded = new Set([...(result.summaryExcludedAliasRefs ?? []), ...(result.summaryRejectedRefs ?? [])]);
  const rejected = new Set(result.summaryRejectedRefs ?? []);
  const aliases =
    result.summaryAliasGroups ??
    payload.nodes.flatMap((node) => {
      if (node.nodeType !== "lore" || !node.enabled || disabledBooks.has(node.lorebookId)) return [];
      return [{ stubRef: node.ref, entityRefs: representedEntityRefs(node.relationships).map((entity) => entity.ref) }];
    });
  for (const { stubRef, entityRefs } of aliases) {
    if (excluded.has(stubRef)) continue;
    stubToEntities.set(stubRef, entityRefs);
    for (const ref of entityRefs) entityToStubs.set(ref, [...(entityToStubs.get(ref) ?? []), stubRef]);
  }
  const expand = () => {
    const active = new Set([...seeds].filter((ref) => !rejected.has(ref)));
    for (const ref of active) {
      for (const equivalent of [...(stubToEntities.get(ref) ?? []), ...(entityToStubs.get(ref) ?? [])]) {
        if (!excluded.has(equivalent)) active.add(equivalent);
      }
    }
    return active;
  };
  // A card seed unblocked by a loose pick during Stage 1 may lose that prerequisite at the gate.
  let active = expand();
  let changed = true;
  while (changed) {
    changed = false;
    for (const ref of result.cardInheritedSeedRefs) {
      const stub = payload.nodes.find((node): node is LmEntryNode => node.nodeType === "lore" && node.ref === ref);
      if (!excluded.has(ref) && stub && !needsSatisfied(stub, active)) {
        excluded.add(ref);
        changed = true;
      }
    }
    if (changed) active = expand();
  }
  return active;
}

/**
 * Stage 2 runs once on the full Stage 1 selection, then this pass only removes summaries that became unsafe: the
 * parent was dropped, the child is now a full entry, a grouped alternative is present, or a late drop left a needs
 * gate unmet. It never plans a new line or refills a rejected full child.
 */
export function finalizeRelatedSummaries(
  result: LmRetrievalResult,
  payload: LmGraphPayload,
  placement?: LmPlacementSettings,
): LmRetrievalResult {
  const info = result.relatedSummaries;
  if (!info) return result;
  const resolvedPlacement = PLAN_STATES.get(info)?.placement ?? normalizePlacementSettings(placement);

  const entriesByRef = new Map<string, LmEntryNode>();
  for (const node of payload.nodes) if (node.nodeType === "lore") entriesByRef.set(node.ref, node);
  const activatedByRef = new Map(result.activated.map((item) => [item.entry.ref, item]));
  const active = activeRefsAfterStage2(result, payload);

  const replacements = new Map<string, LmRetrievalActivatedItem>();
  const removed = new Set<string>();
  const nextParents: LmRelatedSummaryInfo["parents"] = [];
  let changed = false;
  for (const parent of info.parents) {
    const current = activatedByRef.get(parent.parentRef);
    if (!current) {
      changed = true;
      continue;
    }
    const lines = parent.lines.filter((line) => {
      const child = entriesByRef.get(line.childRef);
      if (!child) return false;
      if (result.summaryRejectedRefs?.includes(child.ref)) return false;
      if (activatedByRef.has(child.ref)) return false;
      if (child.group?.trim()) return false;
      return needsSatisfied(child, active);
    });
    if (lines.length === parent.lines.length) {
      nextParents.push({ ...parent, tokens: current.tokens });
      continue;
    }
    changed = true;
    if (lines.length === 0 && parent.summaryOnly) {
      removed.add(parent.parentRef);
      continue;
    }
    if (lines.length === 0) {
      const restored = { ...current, tokens: parent.baseTokens };
      if (parent.baseInjectedContent !== undefined) restored.injectedContent = parent.baseInjectedContent;
      else delete restored.injectedContent;
      replacements.set(parent.parentRef, restored);
      continue;
    }
    const baseText = parent.baseInjectedContent ?? current.entry.content;
    const block = renderBlock(lines, resolvedPlacement, parent.header);
    const suffix = appendedSuffix(baseText, block);
    const appendedTokens = textTokenCost(suffix);
    const nextItem = {
      ...current,
      tokens: parent.baseTokens + appendedTokens,
      injectedContent: baseText + suffix,
    };
    replacements.set(parent.parentRef, nextItem);
    nextParents.push({ ...parent, tokens: nextItem.tokens, lines });
  }
  if (!changed) return result;

  const activated = result.activated
    .filter((item) => !removed.has(item.entry.ref))
    .map((item) => replacements.get(item.entry.ref) ?? item);
  const nextInfo: LmRelatedSummaryInfo = {
    allocatedTokens: info.allocatedTokens,
    usedTokens: nextParents.reduce((sum, parent) => sum + parent.tokens - parent.baseTokens, 0),
    parents: nextParents,
  };
  return {
    ...result,
    activated,
    totalTokens: activated.reduce((sum, item) => sum + item.tokens, 0),
    relatedSummaries: nextInfo,
  };
}
