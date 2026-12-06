/**
 * The links block under an injected entry (R2, locked 2026-12-05). An entry in the prompt gets a short block that
 * names its linked entries, worded by relation and direction ("Located in: North Harbor", "Allies: Fishing Village"),
 * so the narrator reads what the links say, which before only code read. Linked entries the prompt doesn't hold get a
 * short description instead (the related summaries) under the strongest parents, or, for the entry's own place,
 * whole, group, owner or kind, just the name. Every other linked entry gets its name too (R3, "names for the rest").
 * Names and summaries each have their own share of the budget (R3): names go cross-references first, then the entry's
 * own place or kind, then the rest; summaries keep theirs.
 *
 * Nothing here mutates the payload: blocks live on the activated item and in `result.relatedSummaries`. The Stage 1
 * refill and the Stage 2 finalizer only shrink or take lines away (a late change must never add lore after the gate).
 */
import { entryNeedsGates, representedEntityRefs, type LmLinkPull } from "./entity-ref.js";
import {
  isUpwardLink,
  linkLabel,
  linkLineKey,
  linkLineRank,
  relationWeight,
  summarizesLink,
  type LmLinkDirection,
} from "./relations.js";
import { summaryText, truncateText } from "./text-helpers.js";
import type {
  LmEntryNode,
  LmGraphPayload,
  LmRelatedLineKind,
  LmRelatedSummaryInfo,
  LmRelatedSummaryLine,
  LmRelatedSummarySettings,
  LmRetrievalActivatedItem,
  LmRetrievalResult,
} from "./schema.js";

/** A constant is in every turn, so it anchors summaries only when a key or the location found it too (Ylli, 2026-12-02). */
const STRONG_PARENT_REASONS = new Set(["keyword", "location"]);
const DEFAULT_HEADER = "Links:";
/** Names on one line; the rest are cut silently ("and N more" couldn't stay right after Stage 2). */
const MAX_NAMES_PER_LINE = 8;
const MAX_NAME_CHARS = 80;

export interface RelatedSummaryAdjacencyLink {
  neighborRef: string;
  relation: string;
  direction: LmLinkDirection;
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
  parents: Map<string, ParentPlanState>;
  /** False when the names' share is 0: a shrink drops a summary instead of naming its child. */
  namesOn: boolean;
  /** The array the plan appended its fragments to, so a shrink that empties one can take it out again. */
  activated: LmRetrievalActivatedItem[];
}

export interface RelatedSummaryPlanInput {
  activated: LmRetrievalActivatedItem[];
  adjacency: ReadonlyMap<string, readonly RelatedSummaryAdjacencyLink[]>;
  /**
   * Links an entry stores straight to a Character Card or Persona that has no linked entry (`char:<id>`,
   * `persona:<id>`): the card is named while it is active.
   */
  entityLinks?: ReadonlyMap<string, readonly RelatedSummaryAdjacencyLink[]>;
  /**
   * Names of what is in the scene without an entry of its own in the prompt: the active cards and persona
   * (`char:<id>`, `persona:<id>`), and a card's linked entry its `needs` held back (under the card's name).
   */
  entityNames?: ReadonlyMap<string, string>;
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
  bookTokenBudgets: ReadonlyMap<string, number>;
  bookUsed: Map<string, number>;
  /** The summaries' share. */
  allocatedTokens: number;
  /** The names' share (R3): cross-references, the entry's own place or kind, then every other link. 0 = no names. */
  namesAllocatedTokens: number;
  /** Both shares together may use at most this ("Only if room is left": what the full entries leave). */
  maxTotalTokens?: number;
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

function cleanName(raw: string): string {
  return truncateText(raw.replace(/\s+/gu, " ").trim(), MAX_NAME_CHARS).trimEnd();
}

/**
 * One line per relation and direction, in a fixed order (up, down, uses, laterals). Names sit on the line, separated
 * by `; ` because a name can hold a comma; a summary sits under its line as `  - Name: description`.
 */
function renderBlock(lines: readonly LmRelatedSummaryLine[], header = DEFAULT_HEADER): string {
  const groups = new Map<string, { label: string; rank: number; names: string[]; summaries: LmRelatedSummaryLine[] }>();
  for (const line of lines) {
    const label = linkLabel(line.relation, line.direction);
    if (!label) continue;
    const key = linkLineKey(line.relation, line.direction);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { label, rank: linkLineRank(key), names: [], summaries: [] }));
    if (line.kind === "summary") group.summaries.push(line);
    else if (!group.names.includes(line.name)) group.names.push(line.name);
  }
  if (groups.size === 0) return "";
  const ordered = [...groups].sort(([aKey, a], [bKey, b]) => a.rank - b.rank || aKey.localeCompare(bKey));
  return [
    header,
    ...ordered.map(([, group]) =>
      [
        `- ${group.label}:${group.names.length > 0 ? ` ${group.names.join("; ")}` : ""}`,
        ...group.summaries.map((line) => `  - ${line.name}: ${line.description ?? ""}`),
      ].join("\n"),
    ),
  ].join("\n");
}

/** One entry's links block as the prompt got it, header included (Activity stores it apart from the entry's text). */
export function renderLinksBlock(parent: Pick<LmRelatedSummaryInfo["parents"][number], "lines" | "header">): string {
  return renderBlock(parent.lines, parent.header);
}

/**
 * One block's names and summaries, counted apart as the prompt shows them: a name on a line twice (two entries with
 * one name) counts once.
 */
export function countLinkLines(lines: readonly LmRelatedSummaryLine[]): { names: number; summaries: number } {
  const names = new Set<string>();
  let summaries = 0;
  for (const line of lines) {
    if (line.kind === "summary") summaries += 1;
    else names.add(`${linkLineKey(line.relation, line.direction)}\u0000${line.name}`);
  }
  return { names: names.size, summaries };
}

/** Several blocks, counted block by block: Simulate and Activity show both counts, also on a turn with names only. */
export function countBlockLinks(blocks: ReadonlyArray<{ lines: readonly LmRelatedSummaryLine[] }>): {
  names: number;
  summaries: number;
} {
  let names = 0;
  let summaries = 0;
  for (const block of blocks) {
    const count = countLinkLines(block.lines);
    names += count.names;
    summaries += count.summaries;
  }
  return { names, summaries };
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
/** Entries that hold names only (constants alone, loose picks): planned after every summary parent. */
const NAMES_ONLY = -1;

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

const DIRECTION_RANK: Record<LmLinkDirection, number> = { out: 0, in: 1, both: 2 };

/** The link a pair shows when it stores two (old data): the heavier relation, then relation name, then `out` first. */
type LinkSide = Pick<RelatedSummaryAdjacencyLink, "relation" | "direction">;

function compareLinks(a: LinkSide, b: LinkSide): number {
  return (
    relationWeight(b.relation) - relationWeight(a.relation) ||
    a.relation.localeCompare(b.relation) ||
    DIRECTION_RANK[a.direction] - DIRECTION_RANK[b.direction]
  );
}

interface ChildCandidate {
  entry: LmEntryNode;
  relation: string;
  direction: LmLinkDirection;
  /** Summaries only: a name for the rest needs none (Human's examples mostly have no description). */
  description?: string;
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

function childEvidence(input: RelatedSummaryPlanInput, ref: string): number {
  const value = input.textEvidenceOf(ref);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Every line has a label, so a holder with lines always gets a block. */
function applyParentContent(parent: ParentPlanState): void {
  const suffix = appendedSuffix(parent.baseText, renderBlock(parent.lines, parent.header));
  parent.appendedTokens = textTokenCost(suffix);
  parent.item.tokens = parent.baseTokens + parent.appendedTokens;
  parent.item.injectedContent = parent.baseText + suffix;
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

/** A summary whose child is now a full entry keeps the link as a name: shorter text, never new lore. */
function asName(line: LmRelatedSummaryLine): LmRelatedSummaryLine {
  return {
    childRef: line.childRef,
    name: line.name,
    kind: "in_prompt",
    relation: line.relation,
    direction: line.direction,
  };
}

/**
 * Turn the summaries `shrink` picks into names: the link is still true, only the description goes. A name already on
 * the line takes no slot. A line that already names 8 gives up its last name for the rest, so the cross-reference
 * stays and the cap holds (R3: hub lines sit at 8); with no such name to give up, the summary goes. With the names off
 * (`namesOn` false) the summaries just go. Either way the block only gets shorter. A name for the rest whose entry
 * has come into the prompt since (`inPrompt`) is a cross-reference now and never gives up its slot.
 */
function summariesToNames(
  lines: readonly LmRelatedSummaryLine[],
  shrink: (line: LmRelatedSummaryLine) => boolean,
  namesOn = true,
  inPrompt: (ref: string) => boolean = () => false,
): LmRelatedSummaryLine[] {
  if (!namesOn) return lines.filter((line) => line.kind !== "summary" || !shrink(line));
  const restName = (other: LmRelatedSummaryLine) => other.kind === "pointer" && !inPrompt(other.childRef);
  let out = [...lines];
  for (const line of lines) {
    if (line.kind !== "summary" || !shrink(line)) continue;
    const key = linkLineKey(line.relation, line.direction);
    const onLine = out.filter(
      (other) => other.kind !== "summary" && linkLineKey(other.relation, other.direction) === key,
    );
    const names = new Set(onLine.map((other) => other.name));
    if (!names.has(line.name) && names.size >= MAX_NAMES_PER_LINE) {
      // Only a name every line of which is a name for the rest frees a slot when it goes.
      const evict = [...onLine]
        .reverse()
        .find((other) => restName(other) && onLine.every((same) => same.name !== other.name || restName(same)))?.name;
      if (evict === undefined) {
        out = out.filter((other) => other !== line);
        continue;
      }
      out = out.filter(
        (other) => !(restName(other) && other.name === evict && linkLineKey(other.relation, other.direction) === key),
      );
    }
    out = out.map((other) => (other === line ? asName(line) : other));
  }
  return out;
}

/** One entry's plan while the passes run: its block, the names on each line, its links and its summary candidates. */
interface HolderPlan {
  holder: LmRetrievalActivatedItem;
  priority: number;
  fragment: boolean;
  parent: ParentPlanState;
  namesOnLine: Map<string, Set<string>>;
  /** One link per neighbour: an old pair that stores two shows the heavier relation. */
  links: RelatedSummaryAdjacencyLink[];
  /** The entry's own place, whole, group, owner or kind outside the prompt, behind the summary gates. */
  upward: RelatedSummaryAdjacencyLink[];
  candidates: Map<string, ChildCandidate>;
}

type Pool = "names" | "summaries";

/**
 * Plan every entry's links block, once, within the two shares (R3: names and summaries each have their own) and each
 * entry's remaining book budget. Every pass runs over the entries strongest first (location, keyword, card, confirmed
 * pull, loose pull; constants alone and loose picks last): names of neighbours in the prompt, then each entry's own
 * place or kind, then the summaries in their share, then the names for the rest. So a hub's many names can't crowd
 * out another entry's cross-references. The caller owns the append-only full-entry refill; this pass never re-runs
 * candidate selection or calls a model.
 */
export function planRelatedSummaries(input: RelatedSummaryPlanInput): LmRelatedSummaryInfo {
  const summaryCap = Math.max(0, input.allocatedTokens);
  const namesCap = Math.max(0, input.namesAllocatedTokens);
  const ceiling = Math.min(summaryCap + namesCap, Math.max(0, input.maxTotalTokens ?? Number.POSITIVE_INFINITY));
  const info: LmRelatedSummaryInfo = {
    allocatedTokens: summaryCap,
    namesAllocatedTokens: namesCap,
    usedTokens: 0,
    parents: [],
  };
  const state: SummaryPlanState = { parents: new Map(), namesOn: namesCap > 0, activated: input.activated };
  PLAN_STATES.set(info, state);
  if (ceiling <= 0) return info;

  // Optional relations add to the always-listed ones (`summarizesLink`); an empty list leaves those.
  const optionalRelations = new Set(
    input.settings.optionalRelations.map((relation) => relation.trim().toLowerCase()).filter(Boolean),
  );
  const cardParents = input.cardParents ?? new Map<string, string>();
  const entityNames = input.entityNames ?? new Map<string, string>();

  const maxPerParent =
    Number.isFinite(input.settings.maxPerParent) && input.settings.maxPerParent > 0
      ? Math.max(1, Math.round(input.settings.maxPerParent))
      : 6;
  // 0 is a real value here (no summaries under pulled parents), not a missing one.
  const maxPerPulledParent = Number.isFinite(input.settings.maxPerPulledParent)
    ? Math.max(0, Math.round(input.settings.maxPerPulledParent))
    : 3;
  const maxChars =
    Number.isFinite(input.settings.maxChars) && input.settings.maxChars > 0
      ? Math.max(1, Math.round(input.settings.maxChars))
      : 200;
  const spent: Record<Pool, number> = { names: 0, summaries: 0 };
  // A pool's room: its own share, and never past both together (the leftover mode's ceiling).
  const roomIn = (pool: Pool) =>
    Math.min((pool === "names" ? namesCap : summaryCap) - spent[pool], ceiling - spent.names - spent.summaries);

  const activatedByRef = new Map(input.activated.map((item) => [item.entry.ref, item]));
  const activatedRefs = new Set(activatedByRef.keys());
  // In the prompt or the scene: a selected entry, an active card's linked entry (also one its needs held back: the card
  // is still there), or an active card or persona itself.
  const inPrompt = (ref: string) => activatedRefs.has(ref) || cardParents.has(ref) || entityNames.has(ref);
  // A card's linked entry and the card itself go by the card's name.
  const displayName = (ref: string) =>
    cleanName(cardParents.get(ref) ?? entityNames.get(ref) ?? input.entriesByRef.get(ref)?.name ?? "");
  const nameOrder = (a: RelatedSummaryAdjacencyLink, b: RelatedSummaryAdjacencyLink) =>
    (input.entriesByRef.get(a.neighborRef)?.order ?? 100) - (input.entriesByRef.get(b.neighborRef)?.order ?? 100) ||
    // A fixed locale: the client and the server must sort names the same way.
    displayName(a.neighborRef).localeCompare(displayName(b.neighborRef), "en") ||
    a.neighborRef.localeCompare(b.neighborRef);
  // The same gates as a summary: a name must not leak what a summary couldn't.
  const nameable = (ref: string) => {
    const child = input.entriesByRef.get(ref);
    return Boolean(
      child &&
      input.eligibleRefs.has(ref) &&
      !child.group?.trim() &&
      !input.selectiveExcludedRefs.has(ref) &&
      needsSatisfied(child, input.activeRefs),
    );
  };

  // Summary parents: locations, keyword hits, an active card's linked entry, and entries a link pulled in, which take
  // the smaller cap. Constants alone and loose picks never anchor summaries: Stage 2 may still turn a loose pick down,
  // and a description must not outlive its reason. They still name their links.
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
  for (const item of input.activated) {
    const priority = parentPriority(item, cardParents, confirmedPull);
    const summaries = priority !== null && !(priority < PRIORITY.card && maxPerPulledParent === 0);
    priorityOf.set(item, summaries ? priority : NAMES_ONLY);
  }
  const holders = [
    ...input.activated,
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
        reasons: [{ kind: "card_sheet", detail: `Links for ${names}`, score: 1 }],
        viaRefs: [],
      };
      summaryOnly.add(item);
      priorityOf.set(item, PRIORITY.card);
      return [item];
    }),
  ].sort(
    (a, b) => priorityOf.get(b)! - priorityOf.get(a)! || b.score - a.score || a.entry.ref.localeCompare(b.entry.ref),
  );

  const plans: HolderPlan[] = holders.map((holder) => {
    const ref = holder.entry.ref;
    const priority = priorityOf.get(holder)!;
    const fragment = summaryOnly.has(holder);
    const best = new Map<string, RelatedSummaryAdjacencyLink>();
    for (const raw of [...(input.adjacency.get(ref) ?? []), ...(input.entityLinks?.get(ref) ?? [])]) {
      const link = { ...raw, relation: raw.relation.trim().toLowerCase() };
      if (link.neighborRef === ref || !linkLabel(link.relation, link.direction)) continue;
      const previous = best.get(link.neighborRef);
      if (!previous || compareLinks(link, previous) < 0) best.set(link.neighborRef, link);
    }
    // Summary candidates: today's rules, only under parents. An entry never describes what pulled it in.
    const candidates = new Map<string, ChildCandidate>();
    if (priority !== NAMES_ONLY && summaryCap > 0) {
      const pulledBy = new Set(holder.viaRefs);
      for (const raw of input.adjacency.get(ref) ?? []) {
        const relation = raw.relation.trim().toLowerCase();
        if (!summarizesLink(relation, raw.direction, raw.pull, optionalRelations)) continue;
        if (!input.eligibleRefs.has(raw.neighborRef)) continue;
        const child = input.entriesByRef.get(raw.neighborRef);
        if (!child || child.ref === ref || pulledBy.has(child.ref)) continue;
        // Full entries and cards are already in the prompt; grouped children would spoil a mutex alternative.
        if (input.activeRefs.has(child.ref) || inPrompt(child.ref) || child.group?.trim()) continue;
        // Secondary keys gate the full entry, not this one-line pointer (Ylli, 2026-12-04: Aprida's selective
        // sublocations got no line). An entry whose NOT-logic exclusion words are in the chat still stays out.
        if (input.selectiveExcludedRefs.has(child.ref)) continue;
        if (!needsSatisfied(child, input.activeRefs)) continue;
        const description = descriptionText(child.description, maxChars);
        const name = cleanName(child.name);
        if (!description || !name) continue;
        const candidate: ChildCandidate = {
          entry: child,
          relation,
          direction: raw.direction,
          description,
          evidence: childEvidence(input, child.ref),
        };
        const previous = candidates.get(child.ref);
        if (previous && compareLinks(previous, candidate) <= 0) continue;
        candidates.set(child.ref, candidate);
      }
    }
    const links = [...best.values()];
    return {
      holder,
      priority,
      fragment,
      parent: {
        ref,
        item: holder,
        baseTokens: holder.tokens,
        ...(holder.injectedContent !== undefined ? { baseInjectedContent: holder.injectedContent } : {}),
        baseText: holder.injectedContent ?? holder.entry.content,
        lines: [],
        appendedTokens: 0,
        ...(fragment ? { summaryOnly: true, header: `${cleanName(cardParents.get(ref) ?? "")}'s links:` } : {}),
      },
      namesOnLine: new Map(),
      links,
      upward: links
        .filter((link) => isUpwardLink(link.relation, link.direction) && !inPrompt(link.neighborRef))
        .filter((link) => nameable(link.neighborRef))
        .sort(nameOrder),
      candidates,
    };
  });

  const tryAdd = (plan: HolderPlan, line: LmRelatedSummaryLine, pool: Pool): boolean => {
    const parent = plan.parent;
    const nextLines = [...parent.lines, line];
    const nextAppended = textTokenCost(appendedSuffix(parent.baseText, renderBlock(nextLines, parent.header)));
    const delta = nextAppended - parent.appendedTokens;
    if (delta > roomIn(pool)) return false;
    const bookId = plan.holder.entry.lorebookId;
    const cap = input.bookTokenBudgets.get(bookId);
    const bookUsed = input.bookUsed.get(bookId) ?? 0;
    if (cap !== undefined && bookUsed + delta > cap) return false;
    parent.lines = nextLines;
    parent.appendedTokens = nextAppended;
    spent[pool] += delta;
    input.bookUsed.set(bookId, bookUsed + delta);
    return true;
  };
  const addName = (plan: HolderPlan, link: RelatedSummaryAdjacencyLink, kind: LmRelatedLineKind) => {
    const key = linkLineKey(link.relation, link.direction);
    const names = plan.namesOnLine.get(key) ?? new Set<string>();
    const name = displayName(link.neighborRef);
    // Two entries with one name show it once, so the second takes no slot.
    if (!name || (!names.has(name) && names.size >= MAX_NAMES_PER_LINE)) return;
    const line = { childRef: link.neighborRef, name, kind, relation: link.relation, direction: link.direction };
    if (tryAdd(plan, line, "names")) plan.namesOnLine.set(key, names.add(name));
  };

  if (namesCap > 0) {
    // 1. Names of neighbours the prompt holds, on both ends of the link (the cross-references).
    for (const plan of plans) {
      for (const link of plan.links.filter((item) => inPrompt(item.neighborRef)).sort(nameOrder)) {
        addName(plan, link, "in_prompt");
      }
    }
    // 2. Each entry's own place, whole, group, owner or kind. A summary of the same neighbour on this entry wins (a
    //    Weak upward link summarizes both ways); if it gets none, its name follows in step 4.
    for (const plan of plans) {
      for (const link of plan.upward) if (!plan.candidates.has(link.neighborRef)) addName(plan, link, "upward");
    }
  }
  // 3. Summaries, in their own share, under parents only, each child once across all of them.
  const usedChildren = new Set<string>();
  for (const plan of plans) {
    if (plan.priority === NAMES_ONLY || plan.candidates.size === 0) continue;
    const lineCap = plan.priority >= PRIORITY.card ? maxPerParent : maxPerPulledParent;
    let summaries = 0;
    for (const child of rankChildren([...plan.candidates.values()], input.queryText, plan.parent.ref)) {
      if (summaries >= lineCap || roomIn("summaries") <= 0) break;
      if (usedChildren.has(child.entry.ref)) continue;
      const line: LmRelatedSummaryLine = {
        childRef: child.entry.ref,
        name: cleanName(child.entry.name),
        kind: "summary",
        relation: child.relation,
        direction: child.direction,
        description: child.description ?? "",
      };
      if (!tryAdd(plan, line, "summaries")) continue;
      summaries += 1;
      usedChildren.add(child.entry.ref);
    }
  }
  if (namesCap > 0) {
    // 4. An upward neighbour that had a summary candidate here but got no line.
    for (const plan of plans) {
      for (const link of plan.upward) {
        if (!plan.candidates.has(link.neighborRef)) continue;
        if (plan.parent.lines.some((line) => line.childRef === link.neighborRef)) continue;
        addName(plan, link, "upward");
      }
    }
    // 5. Names for the rest (R3): every other linked entry outside the prompt that this block doesn't describe, any
    //    relation and direction, behind the summary gates. The turn's text finds first, then the per-turn shuffle with
    //    relation kinds taking turns, like the summaries; still 8 per line, so a hub shows others next turn.
    //    Only under entries the turn found itself (a location, a keyword, a card's linked entry): a hub a link pulled
    //    in (a species, a region) listed members the scene never touched (Ylli, 2026-12-06: "only under found entries").
    for (const plan of plans) {
      if (roomIn("names") <= 0) break;
      if (plan.priority < PRIORITY.card) continue;
      const onBlock = new Set(plan.parent.lines.map((line) => line.childRef));
      const rest = plan.links.flatMap((link): ChildCandidate[] => {
        const ref = link.neighborRef;
        if (onBlock.has(ref) || inPrompt(ref) || input.activeRefs.has(ref)) return [];
        // Upward links had their turn in steps 2 and 4.
        if (isUpwardLink(link.relation, link.direction) || !nameable(ref)) return [];
        const entry = input.entriesByRef.get(ref)!;
        return [{ entry, relation: link.relation, direction: link.direction, evidence: childEvidence(input, ref) }];
      });
      const linkOf = new Map(plan.links.map((link) => [link.neighborRef, link]));
      for (const child of rankChildren(rest, input.queryText, plan.parent.ref)) {
        if (roomIn("names") <= 0) break;
        addName(plan, linkOf.get(child.entry.ref)!, "pointer");
      }
    }
  }

  for (const plan of plans) {
    if (plan.parent.lines.length === 0) continue;
    applyParentContent(plan.parent);
    state.parents.set(plan.parent.ref, plan.parent);
    if (plan.fragment) input.activated.push(plan.holder);
  }
  refreshInfo(info, state);
  return info;
}

interface ParentShrink {
  parent: ParentPlanState;
  lines: LmRelatedSummaryLine[];
  appendedTokens: number;
  block: string;
  suffix: string;
  refund: number;
}

/** Every block that describes this child, with its summary turned into a name. */
function childShrinks(state: SummaryPlanState, childRef: string): ParentShrink[] {
  const shrinks: ParentShrink[] = [];
  // The refill adds to the same `activated` the plan holds, so it says what is in the prompt now.
  const inPrompt = new Set([childRef, ...state.activated.map((item) => item.entry.ref)]);
  for (const parent of state.parents.values()) {
    if (!parent.lines.some((line) => line.childRef === childRef && line.kind === "summary")) continue;
    const lines = summariesToNames(
      parent.lines,
      (line) => line.childRef === childRef,
      state.namesOn,
      (ref) => inPrompt.has(ref),
    );
    const block = renderBlock(lines, parent.header);
    const suffix = appendedSuffix(parent.baseText, block);
    const appendedTokens = textTokenCost(suffix);
    shrinks.push({ parent, lines, appendedTokens, block, suffix, refund: parent.appendedTokens - appendedTokens });
  }
  return shrinks;
}

function refundOf(shrinks: readonly ParentShrink[]): RelatedSummaryRefund {
  let tokens = 0;
  const byBook = new Map<string, number>();
  for (const shrink of shrinks) {
    tokens += shrink.refund;
    const bookId = shrink.parent.item.entry.lorebookId;
    byBook.set(bookId, (byBook.get(bookId) ?? 0) + shrink.refund);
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
  const shrinks = childShrinks(state, childRef);
  return shrinks.length > 0 ? refundOf(shrinks) : null;
}

/**
 * Turn one child's summaries into names everywhere. The caller only does this when that child becomes a full entry:
 * the link is still true, and only the description goes. Names already there stay. With the names off the summaries
 * go, and a block left with no line goes too (a card's fragment leaves the prompt).
 */
export function shrinkRelatedSummaryChild(info: LmRelatedSummaryInfo, childRef: string): RelatedSummaryRefund | null {
  const state = PLAN_STATES.get(info);
  if (!state) return null;
  const shrinks = childShrinks(state, childRef);
  if (shrinks.length === 0) return null;
  for (const shrink of shrinks) {
    const parent = shrink.parent;
    parent.lines = shrink.lines;
    parent.appendedTokens = shrink.appendedTokens;
    parent.item.tokens = parent.baseTokens + shrink.appendedTokens;
    if (shrink.lines.length > 0) {
      parent.item.injectedContent = parent.baseText + shrink.suffix;
      continue;
    }
    // Only with the names off: the block's last line was this summary.
    state.parents.delete(parent.ref);
    if (parent.summaryOnly) {
      const index = state.activated.indexOf(parent.item);
      if (index >= 0) state.activated.splice(index, 1);
    } else if (parent.baseInjectedContent !== undefined) parent.item.injectedContent = parent.baseInjectedContent;
    else delete parent.item.injectedContent;
  }
  refreshInfo(info, state);
  return refundOf(shrinks);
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
 * Stage 2 runs once on the full Stage 1 selection, then this pass only shrinks or removes lines that became wrong:
 * the block's entry was dropped; a named neighbour left the prompt; a described child is now a full entry (its
 * summary becomes a name) or was rejected, is a grouped alternative, or a late drop left its needs gate unmet. A name
 * for an entry outside the prompt (its own place or kind, or one of the rest) goes on the same gates. It never plans a
 * new line or refills a rejected full child.
 */
export function finalizeRelatedSummaries(result: LmRetrievalResult, payload: LmGraphPayload): LmRetrievalResult {
  const info = result.relatedSummaries;
  if (!info) return result;

  const entriesByRef = new Map<string, LmEntryNode>();
  for (const node of payload.nodes) if (node.nodeType === "lore") entriesByRef.set(node.ref, node);
  const activatedByRef = new Map(result.activated.map((item) => [item.entry.ref, item]));
  const active = activeRefsAfterStage2(result, payload);
  const rejected = new Set(result.summaryRejectedRefs ?? []);
  // A card's linked entry goes by the card's name, and the card stays in the scene when the gate turns its entry down.
  const cardInScene = (ref: string) => {
    const stub = entriesByRef.get(ref);
    return Boolean(stub && representedEntityRefs(stub.relationships).some((entity) => active.has(entity.ref)));
  };
  const keepLine = (line: LmRelatedSummaryLine): boolean => {
    if (line.kind === "in_prompt") return active.has(line.childRef) || cardInScene(line.childRef);
    const child = entriesByRef.get(line.childRef);
    return Boolean(child && !rejected.has(child.ref) && !child.group?.trim() && needsSatisfied(child, active));
  };
  // A summary whose child is now in the prompt becomes a name (with the names off, it goes).
  const namesOn = info.namesAllocatedTokens !== 0;
  const finalLines = (lines: readonly LmRelatedSummaryLine[]) =>
    summariesToNames(
      lines.filter(keepLine),
      (line) => active.has(line.childRef),
      namesOn,
      (ref) => active.has(ref),
    );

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
    const lines = finalLines(parent.lines);
    if (lines.length === parent.lines.length && lines.every((line, index) => line === parent.lines[index])) {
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
    const block = renderBlock(lines, parent.header);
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
    ...(info.namesAllocatedTokens !== undefined ? { namesAllocatedTokens: info.namesAllocatedTokens } : {}),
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
