import type { LmLinkPull, LmNeedsMode } from "./entity-ref.js";
import type { LmSheetOverrides } from "./sheets.js";

export type EntityFamily =
  "character" | "location" | "faction" | "item" | "creature" | "species" | "ability" | "quest" | "lore";

export type LorebookFilterMode = "any" | "include" | "exclude";

export const ENTITY_FAMILIES: readonly EntityFamily[] = [
  "character",
  "location",
  "faction",
  "item",
  "creature",
  "species",
  "ability",
  "quest",
  "lore",
];

export interface LmLorebookSummary {
  id: string;
  name: string;
  description: string;
  category: string;
  enabled: boolean;
  entryCount: number;
  tokenBudget?: number | null;
  imagePath?: string | null;
  imageCrop?: unknown;
  characterIds: string[];
  personaIds: string[];
  loaded: boolean;
  /** The book's Vectors switch is off (`excludeFromVectorization`): its entries never match by meaning. */
  vectorsOff?: boolean;
}

export interface LmEntryNode {
  nodeType: "lore";
  ref: string;
  id: string;
  lorebookId: string;
  lorebookName: string;
  lorebookCategory: string;
  name: string;
  description: string;
  content: string;
  keys: string[];
  secondaryKeys: string[];
  tag: string;
  family: EntityFamily;
  secondaryFamilies: EntityFamily[];
  inferredFamily: EntityFamily | null;
  enabled: boolean;
  constant: boolean;
  locked: boolean;
  selective?: boolean;
  selectiveLogic?: "andAny" | "andAll" | "orAny" | "notAny" | "notAll";
  useRegex?: boolean;
  matchWholeWords?: boolean;
  caseSensitive?: boolean;
  order?: number;
  position?: number;
  depth?: number;
  role?: "system" | "user" | "assistant";
  outletName?: string;
  group?: string;
  groupWeight?: number | null;
  characterFilterMode: LorebookFilterMode;
  characterFilterIds: string[];
  relationships: Record<string, string>;
}

export interface LmEntityNode {
  nodeType: "character" | "persona";
  ref: string;
  id: string;
  name: string;
  description: string;
  aliases: string[];
  family: "character";
}

export interface LmBookNode {
  nodeType: "lorebook";
  ref: string;
  id: string;
  name: string;
  description: string;
  category: string;
  enabled: boolean;
  entryCount: number;
  collapsed: boolean;
  family: "lore";
}

export type LmGraphNode = LmEntryNode | LmEntityNode | LmBookNode;

export interface LmGraphEdge {
  hasNeeds?: boolean;
  needsMode?: LmNeedsMode;
  /** The link's own pull setting (`pin` / `weak`); absent means the relation's default. */
  pull?: LmLinkPull;
  needsDirection?: "out" | "in" | "both";
  kind: "explicit" | "mention" | "book_link";
  sourceRef: string;
  targetRef: string;
  relation: string;
  matchedText?: string;
  bidirectional?: boolean;
  reverseMatchedText?: string;
}

export interface LmGraphPayload {
  lorebooks: LmLorebookSummary[];
  nodes: LmGraphNode[];
  explicitEdges: LmGraphEdge[];
  mentionEdges: LmGraphEdge[];
  danglingRelationshipCount: number;
}

export interface LmGraphFilters {
  lorebookIds?: ReadonlySet<string>;
  collapsedLorebookIds?: ReadonlySet<string>;
  hiddenFamilies?: ReadonlySet<EntityFamily>;
  hiddenGroupIds?: ReadonlySet<string>;
  placement?: LmPlacementSettings;
  showCharacters?: boolean;
  showPersonas?: boolean;
  showExplicit?: boolean;
  showMentions?: boolean;
  showBookHubs?: boolean;
  hideOrphans?: boolean;
  search?: string;
}

export interface LmBuiltGraph {
  nodes: Array<LmGraphNode & { degree: number }>;
  edges: LmGraphEdge[];
}

export type LmRetrievalReasonKind =
  "constant" | "keyword" | "bm25" | "semantic" | "location" | "graph_1hop" | "primed" | "card_inherited" | "card_sheet";

export interface LmRetrievalReason {
  kind: LmRetrievalReasonKind;
  detail: string;
  score: number;
  fromRef?: string;
  relation?: string;
  /** The link's pull setting, on a 1-hop, card-inherited or 2-hop reason whose link carries one. */
  pull?: LmLinkPull;
  matchedTerms?: string[];
}

export interface LmRetrievalActivatedItem {
  entry: LmEntryNode;
  tokens: number;
  score: number;
  tier: "constant" | "location" | "card" | "direct" | "graph_1hop";
  injectedContent?: string;
  reasons: LmRetrievalReason[];
  viaRefs: string[];
}

export type LmRetrievalSuppressedReason =
  "disabled" | "excluded_by_card" | "not_included_by_card" | "over_budget" | "hop_limit" | "needs" | "group_excluded";

export interface LmRetrievalSuppressedItem {
  entry: LmEntryNode;
  tokens: number;
  reason: LmRetrievalSuppressedReason;
  detail: string;
  /** Original candidate for Stage 2 exclusive-group fallback; absent on other suppression reasons. */
  candidate?: LmRetrievalActivatedItem;
}

export interface LmRetrievalInput {
  queryText: string;
  activeCharacterIds: string[];
  cardStateFields?: readonly string[];
  activePersonaId?: string | null;
  activeLocationText?: string;
  /**
   * Entry refs linked to the chat's current map location (World Maps `lorebookEntryIds`). They join the Location
   * tier right after constants, like the Engine's own `current_location` entries.
   */
  currentLocationEntryRefs?: readonly string[];
  /** The current World Maps location id; entries with a `loc:<id>` relationship to it join the Location tier too. */
  currentLocationId?: string | null;
  tokenBudget: number;
  maxOneHop: number;
  looseMatchesPullLinks?: boolean;
  maxTextHits?: number;
  maxMeaningOnlyHits?: number;
  respectBookBudgets?: boolean;
  bookTokenBudgets?: Record<string, number>;
  /**
   * Meaning match: calibrated similarity (0–1) of each entry ref to the query, computed by the caller from
   * embeddings. Absent = text matching only, exactly as before the semantic lane.
   */
  semanticScores?: Readonly<Record<string, number>>;
  /** Minimum calibrated similarity for a meaning match (default 0.3, the Engine's own lorebook default). */
  semanticThreshold?: number;
  /** Words to skip on top of the built-in list, for shared-word (BM25) matching only. */
  extraStopwords?: readonly string[];
  /** How far a shared-word hit must stand out to count (default "normal"). */
  bm25Strictness?: LmBm25Strictness;
  relatedSummaries?: LmRelatedSummarySettings;
}

export interface LmRelatedSummarySettings {
  budgetMode: "reserved" | "leftover";
  /** The most of the token budget summary lines may use; 0 switches them off. */
  budgetPercent: number;
  /**
   * The names' own share (R3, default 10%): cross-references, the entry's own place or kind, then every other link.
   * 0 switches the names off; the summaries keep their share.
   */
  namesBudgetPercent: number;
  /** Lines under a location, a keyword hit or an active card's linked entry. */
  maxPerParent: number;
  /** Lines under an entry a link pulled in (1-hop, card-inherited, 2-hop); 0 = none. */
  maxPerPulledParent: number;
  maxChars: number;
  /** Optional relations that add lines (`OPTIONAL_SUMMARY_RELATIONS`); the always-listed ones don't need ticking. */
  optionalRelations: string[];
}

/**
 * One linked entry in a links block (R2): `in_prompt` names a neighbour the prompt already holds, `upward` names the
 * entry's place, whole, group, owner or kind when the prompt doesn't hold it, `summary` adds a short description for
 * a neighbour the prompt doesn't hold (the related summaries), and `pointer` names any other linked entry the prompt
 * doesn't hold and this block doesn't describe (R3, "names for the rest").
 */
export type LmRelatedLineKind = "in_prompt" | "upward" | "summary" | "pointer";

export interface LmRelatedSummaryLine {
  childRef: string;
  name: string;
  kind: LmRelatedLineKind;
  relation: string;
  /** Seen from the entry the block sits under: `out` when it stores the link, `both` for a lateral. */
  direction: "out" | "in" | "both";
  /** Summary lines only. */
  description?: string;
}

export interface LmRelatedSummaryInfo {
  /** The summaries' share this turn. */
  allocatedTokens: number;
  /**
   * The names' share this turn (R3). 0 = no names: a summary whose child becomes a full entry goes instead of turning
   * into a name. Absent (a block built before R3) reads as names on.
   */
  namesAllocatedTokens?: number;
  usedTokens: number;
  parents: Array<{
    parentRef: string;
    baseTokens: number;
    baseInjectedContent?: string;
    tokens: number;
    lines: LmRelatedSummaryLine[];
    /** A card's linked entry with nothing else in the prompt: the item is only its lines, and leaves with the last. */
    summaryOnly?: boolean;
    /** The block's first line, when it isn't the default "Links:". */
    header?: string;
  }>;
}

export interface LmRetrievalPrimedItem {
  ref: string;
  name: string;
  lorebookName: string;
  primedByRef: string;
  primedByName: string;
  relation: string;
  weight: number;
}

export interface LmRetrievalResult {
  activated: LmRetrievalActivatedItem[];
  suppressed: LmRetrievalSuppressedItem[];
  /** Linked neighbours primed by active seeds that were not activated as full entries this turn. */
  primed?: LmRetrievalPrimedItem[];
  totalTokens: number;
  tokenBudget: number;
  durationMs: number;
  cardInheritedSeedRefs: string[];
  /** Active card/persona context, including represented linked entries, retained for Stage 2. */
  needsActiveRefs?: string[];
  /**
   * The `needs` gates of the card-linked entries (seeds) that have one, so Stage 2 can close a seed whose gate a
   * rejected pick had opened. Absent when no seed has a gate.
   */
  cardSeedGates?: Array<{ ref: string; targets: string[]; mode: LmNeedsMode }>;
  bookTokenBudgets?: Record<string, number>;
  maxOneHop?: number;
  relatedSummaries?: LmRelatedSummaryInfo;
  /** Stage 1's scoped represents closure and deferred stubs, reused by summary cleanup after Stage 2. */
  summaryAliasGroups?: Array<{ stubRef: string; entityRefs: string[] }>;
  summaryExcludedAliasRefs?: string[];
  summaryRejectedRefs?: string[];
}

/** Recall: what live retrieval and Simulate use. Defaults live in the Settings tab; a Compendium may override any field. */
export interface LmRecallSettings {
  tokenBudget: number;
  /** Live retrieval matches the last this-many messages (1–10). */
  queryMessageCount: number;
  maxOneHop: number;
  /** Whether entries found only by shared words or meaning (score 3.5+) can pull 1-hop linked neighbors. */
  looseMatchesPullLinks: boolean;
  maxTextHits: number;
  /** Most entries admitted from meaning match alone (without shared words). */
  maxMeaningOnlyHits: number;
  respectBookBudgets: boolean;
  /** Meaning match: also pick entries whose embeddings are close to the recent messages. Off by default. */
  semanticEnabled: boolean;
  /** Minimum calibrated similarity for a meaning match (0.05–0.95). */
  semanticThreshold: number;
  /**
   * Also match the replies' meaning, separately from the user's messages, and keep the stronger score (the Engine's
   * "Include character context"). On by default here: a scene's places and people are mostly in the replies.
   */
  meaningIncludeReplies: boolean;
  /** Stage 2: how loose picks (and optionally 1-hop links) are checked before they reach the prompt. `instant` = not at all. */
  stage2Gate: LmStage2Gate;
  /** Which entries Stage 2 evaluates when enabled. */
  stage2GateScope: LmStage2GateScope;
  /** Maximum candidates Stage 2 evaluates per turn (1–32). */
  stage2MaxChecks: number;
  /** The Librarian's connection. null = the agents' default connection, then the chat's. */
  librarianConnectionId: string | null;
  /** Words to skip on top of the built-in list (lowercase, one word each). */
  extraStopwords: string[];
  /** How far a shared-word hit must stand out from the best one to count. */
  bm25Strictness: LmBm25Strictness;
  /** Summary lines always run (R1); a share of 0% switches them off. The names have their own share (R3). */
  relatedSummariesBudgetMode: "reserved" | "leftover";
  relatedSummariesBudgetPercent: number;
  /** The Links names' own share (R3); 0 switches the names off. */
  relatedSummariesNamesBudgetPercent: number;
  relatedSummariesMaxPerParent: number;
  relatedSummariesMaxPerPulledParent: number;
  relatedSummariesMaxChars: number;
  /** The ticked optional relations (Leads, Is a, Uses); the always-listed ones aren't in it. */
  relatedSummariesOptionalRelations: string[];
}

export type LmBm25Strictness = "loose" | "normal" | "strict";

/** A Compendium's resolved retrieval settings: the defaults, its overrides, and its own per-book budgets. */
export interface LmCompendiumRetrievalSettings extends LmRecallSettings {
  bookTokenBudgets: Record<string, number>;
}

/** Off; Suggest = every change waits in Review; Automatic = follows the chat's Review Agent Outputs switch. */
export type LmLoresmithMode = "off" | "suggest" | "automatic";

export interface LmLoresmithSettings {
  mode: LmLoresmithMode;
  /** Runs after every this-many assistant turns (1–50). */
  everyNTurns: number;
  /** Read Behind: AI replies it leaves unread at the chat's end, so a swipe can't write lore (0–5; 0 reads the newest). */
  readBehind: number;
  /** null = the agents' default connection, then the chat's. */
  connectionId: string | null;
  /** The answer's token limit; a thinking model spends part of it reasoning. */
  maxTokens: number;
  /** null = the model's own default (Google asks Gemini 3 to keep 1.0; reasoning models ignore it). */
  temperature: number | null;
}

export type LmScribeTrigger = "after_loresmith" | "on_demand";

export type LmScribeProseMode = "keep_prose" | "convert_to_sheet";

export interface LmScribeSettings {
  trigger: LmScribeTrigger;
  /** How Scribe handles prose-only entries (no Field: lines): keep prose as-is, or convert prose into a sheet. */
  proseMode: LmScribeProseMode;
  /** null = the Loresmith's connection. */
  connectionId: string | null;
  /** Entries per call when Scribe & Weaver checks a batch (5–50). */
  batchSize: number;
  /** The answer's token limit; a thinking model spends part of it reasoning. */
  maxTokens: number;
  /** null = the model's own default. */
  temperature: number | null;
}

/** The package's global settings document (the Settings tab). */
/** The prompts Settings → Prompts can edit. */
export type LmPromptKey = "scribe" | "weaver" | "loresmith" | "librarian" | "fill";
/** Edited instructions per prompt; a missing key uses the built-in text. */
export type LmPromptOverrides = Partial<Record<LmPromptKey, string>>;

export type LmEntryHeadingMode = "when_missing" | "always" | "never";
export type LmPlacementSlot = "before" | "after" | "outlet_only";
export type LmPlacementGroupConfig = {
  id: string;
  label: string;
  slot: LmPlacementSlot;
  wrapTag: string;
  outletName: string;
  masterEntryId: string | null;
  tags?: string[];
  custom?: boolean;
  color?: string;
  icon?: string;
  showFrame?: boolean;
};
export type LmPlacementSettings = {
  headingMode: LmEntryHeadingMode;
  defaultSlot: "before" | "after";
  groups: LmPlacementGroupConfig[];
  entryGroups?: Record<string, string>;
};

/** A Compendium's categories, placement and sheet templates, kept together as one pinned snapshot. */
export type LmWorldSettings = {
  placement: LmPlacementSettings;
  sheets: LmSheetOverrides;
};

/** Package-owned mirror of the Engine 1.850 contribution contract. */
export interface LiveLorebookProviderContribution {
  entryId?: string;
  id?: string;
  lorebookId: string;
  name?: string;
  content?: string;
  position?: "before" | "after" | "depth" | "outlet";
  depth?: number;
  role?: "system" | "user" | "assistant";
  outletName?: string;
  order?: number;
  groupTag?: string | null;
  score?: number;
  source?: string;
}

export interface LmSettings {
  placement: LmPlacementSettings;
  recall: LmRecallSettings;
  loresmith: LmLoresmithSettings;
  scribe: LmScribeSettings;
  prompts: LmPromptOverrides;
  sheets: LmSheetOverrides;
  /** 0 until first saved. */
  revision: number;
  updatedAt: string;
}

/** The Loresmith fields a Compendium may set for itself; its model stays global. */
export type LmLoresmithOverride = Partial<Pick<LmLoresmithSettings, "mode" | "everyNTurns">>;

/**
 * What a Compendium sets for itself. A field that is absent follows the default, so changing a default reaches every
 * Compendium that didn't set that field.
 */
export interface LmCompendiumOverrides {
  recall?: Partial<LmRecallSettings>;
  loresmith?: LmLoresmithOverride;
  /** Custom categories, placement and sheet templates as one pinned snapshot; absent = all inherit. */
  world?: LmWorldSettings;
}

export type LmStage2Gate = "instant" | "decision" | "librarian";

export type LmStage2GateScope = "loose" | "loose_and_their_1hop" | "loose_and_all_1hop";

/**
 * How the Stage 2 gate went on one turn. Only `used` and `cached` dropped anything; every other status kept the
 * meaning-only picks as Stage 1 chose them.
 */
export type LmGateRunStatus = "used" | "cached" | "nothing_to_check" | "unavailable" | "timeout" | "error" | "skipped";

export interface LmGateRunInfo {
  mode: Exclude<LmStage2Gate, "instant">;
  status: LmGateRunStatus;
  /** Meaning-only picks the gate looked at, and the ones it turned down. */
  checked: number;
  dropped: Array<{ ref: string; name: string }>;
  /** 1-hop entries that came only through dropped ones and went with them (not counted in `checked`). */
  orphaned?: Array<{ ref: string; name: string }>;
  ms: number;
  model?: string;
  detail?: string;
}

/** How the meaning-match lane went on one turn. "used" is the only state where similarities reached Stage 1. */
export type LmSemanticRunStatus = "off" | "used" | "no_vectors" | "timeout" | "error";

export interface LmSemanticRunInfo {
  status: LmSemanticRunStatus;
  /** Time spent on the query embedding, in ms. */
  embedMs: number;
  /** Entries with a usable vector, and how many came from the Engine's own lorebook vectors. */
  vectorCount: number;
  engineVectorCount: number;
  /** Entries still waiting for a vector (indexed in the background). */
  missingCount: number;
  detail?: string;
}

/** The meaning-match index of one Compendium, as Index now and the Compendium modal show it. */
export interface LmSemanticIndexStatus {
  spaceLabel: string;
  total: number;
  indexed: number;
  engineVectors: number;
  excluded: number;
  /** Books whose Vectors switch (`excludeFromVectorization`) is off: never matched by meaning, as in the Engine. */
  excludedBooks: string[];
  embedded: number;
  failed: number;
  detail?: string;
}

export interface LmCompendium {
  id: string;
  name: string;
  description: string;
  lorebookIds: string[];
  characterIds: string[];
  personaIds: string[];
  worldMapId?: string | null;
  /** Resolved: the defaults plus this Compendium's overrides and per-book budgets. Read-only. */
  retrievalSettings: LmCompendiumRetrievalSettings;
  /** What this Compendium sets for itself (absent = follows the default). */
  overrides: LmCompendiumOverrides;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** One live retrieval turn, as the Activity tab shows it. */
export interface LmLiveRunRecord {
  at: string;
  compendiumId: string;
  compendiumName: string;
  queryMessageCount: number;
  durationMs: number;
  totalTokens: number;
  tokenBudget: number;
  /** Link names in this turn's links blocks (R2; absent on older runs). */
  linkNameCount?: number;
  /** Related-summary lines (descriptions) in this turn's links blocks. */
  relatedSummaryCount?: number;
  /** Tokens of every links block, names and summaries together. */
  relatedSummaryTokens?: number;
  activated: Array<{
    ref: string;
    name: string;
    lorebookName: string;
    tier: LmRetrievalActivatedItem["tier"];
    /**
     * What was sent instead of the entry's own content (a card's current state; "" for an item that is only its
     * links). Absent when the entry's content was sent. Runs before R2 kept the links block inside it.
     */
    injectedContent?: string;
    /** The links block appended to the item's text this turn (R2), stored apart so runs don't repeat entry texts. */
    linksBlock?: string;
    slotLabel?: string;
    outletName?: string;
    groupTag?: string | null;
    tokens: number;
    /** Combined retrieval score (absent on runs recorded before score breakdown support). */
    score?: number;
    reasons: Array<{
      kind: LmRetrievalReasonKind;
      detail: string;
      score?: number;
      fromRef?: string;
      relation?: string;
    }>;
    /** Link names in this item's links block. */
    linkNames?: number;
    /** Related-summary lines in this item's links block. */
    relatedSummaryLines?: number;
  }>;
  suppressedCount: number;
  /** What the token budgets or the linked-entry cap left out this turn, as Simulate lists it; capped. */
  skipped?: LmLiveRunSkip[];
  /** Left out beyond the `skipped` list. */
  skippedMore?: number;
  /** Linked neighbours that remained primed (and/or received a related summary) without triggering in full. */
  primed?: LmLiveRunPrimed[];
  /** Left out beyond the `primed` list. */
  primedMore?: number;
  /** Absent on runs recorded before the semantic lane. */
  semantic?: LmSemanticRunInfo;
  /** Where the chat was this turn, when known. Absent on older runs and when no location source answered. */
  location?: LmLocationRunInfo;
  /** The Stage 2 gate, when the Compendium has one. Absent on Instant. */
  gate?: LmGateRunInfo;
  /** The contributor's whole time (Stage 1 in `durationMs` is only part of it). Absent on older runs. */
  totalMs?: number;
  /** A swipe (or the send after a Peek) of an unchanged moment: the earlier run's lore, nothing ran again. */
  reused?: boolean;
}

/** An entry a live run left out for room: a token budget (`over_budget`) or the linked-entry cap (`hop_limit`). */
export interface LmLiveRunSkip {
  ref: string;
  name: string;
  lorebookName: string;
  tokens: number;
  reason: Extract<LmRetrievalSuppressedReason, "over_budget" | "hop_limit">;
  detail: string;
}

/** A linked entry that was primed and/or received a related summary without full injection. */
export interface LmLiveRunPrimed {
  ref: string;
  name: string;
  lorebookName?: string;
  primedBy?: string;
  relation: string;
  hasSummary?: boolean;
  summary?: string;
  summaryUnder?: string;
}

/** The location a live run used: World Maps (linked entries + boost) or the World State tracker (boost only). */
export interface LmLocationRunInfo {
  source: "world_maps" | "world_state";
  text: string;
  linkedEntryCount: number;
}

export interface LmChatRuns {
  chatId: string;
  chatName: string;
  runs: LmLiveRunRecord[];
}

export type LmProposalStatus = "pending" | "applied" | "dismissed" | "undone";

/** What a Loresmith run came to. Only Run now records the quiet ones (off, not due, …). */
export type LmLoresmithRunStatus =
  | "done"
  | "failed"
  | "unavailable"
  | "off"
  | "not_bound"
  | "reply_pending"
  | "cooling_down"
  | "nothing_new"
  | "not_due";

/** What a Scribe & Weaver run came to. */
export type LmScribeRunStatus = "done" | "failed" | "unavailable" | "nothing_to_do" | "not_found";

export interface LmScribeRunRecord {
  at: string;
  compendiumId: string;
  compendiumName: string | null;
  status: LmScribeRunStatus;
  /** manual = Scribe & Weaver run; after_loresmith = an applied Loresmith change; redo = Redo last batch. */
  trigger: "manual" | "after_loresmith" | "redo";
  /** Entries sent to the model this run. */
  entryCount: number;
  /** Their ids, so Redo last batch can ask again. */
  entryIds?: string[];
  /** Suggestions made. */
  proposals: number;
  /** Entries still remaining after this run (in the Compendium's books). */
  remaining: number;
  skipped: Array<{ name: string; why: string }>;
  proposalIds: string[];
  model: string | null;
  ms: number;
  detail?: string;
  /** Set when the run came from Node tools: Weaver-only, Scribe + Weaver on selected entries, or Fill entry. */
  tool?: LmNodeToolMode;
}

export type LmNodeToolMode = "weaver" | "duo" | "fill";

/** Fill entry's sources: the linked card/persona, one bound chat, the linked entries, the model's own knowledge. */
export type LmFillSourceKey = "card" | "chat" | "linked" | "model";

/** What a Fill entry run reads and may change. Linked entries are always read. */
export interface LmFillOptions {
  card: boolean;
  /** One chat bound to the Compendium; null reads no chat. */
  chatId: string | null;
  /** Outside knowledge: the prompt says to prefer the sources and leave a field out rather than guess. */
  model: boolean;
  /** Also suggest better values for lines that already have one (each applies only while it still reads the old value). */
  replaceFilled: boolean;
  /** Create & fill (D3b-3): the new entry as typed in New entry. Its card waits in Review; nothing is written before Apply. */
  create?: LmFillCreate | null;
  /** D3b-4: what the user wants this entry to be. Facts it states count as sources. */
  instructions?: string;
  /** D3b-4, Create & fill only: the Content typed in New entry, used as the new entry's text. */
  draft?: string;
  /** D3b-4: entries, cards and personas of the Compendium picked as references (refs). */
  references?: string[];
  /** D3b-4: auto-found references the user removed (refs). */
  skipReferences?: string[];
}

/**
 * How a reference is related to the entry, from the graph's own edges: an id link either way, a mention either way (its
 * text names the entry, or the entry's text or the instructions name it), a Stage 1 match for the name, draft and
 * instructions (`matched`: what the narrator would get), picked by the user, or an always-on entry the fill reads as
 * world background (`always_on`: listed, never picked or removed).
 */
export type LmFillReferenceRelation =
  "links_to" | "linked_from" | "mentions" | "mentioned_by" | "matched" | "picked" | "always_on";

/** A reference a fill reads: the entry's neighbours in the graph, its Stage 1 matches, or picked by the user. */
export interface LmFillReference {
  ref: string;
  name: string;
  kind: "lore" | "character" | "persona";
  /** Its lorebook, or "card" / "persona". */
  detail: string;
  auto: boolean;
  relation: LmFillReferenceRelation;
  /** An id link's relations ("located in"), or why Stage 1 matched it ("keyword", "1-hop from Aprida"); else empty. */
  relationLabels: string[];
  /** Its category, for grouping (cards and personas are "character"). */
  family: EntityFamily;
  /** Its first tag as typed ("location"), for grouping; "" when untagged or a card or persona. */
  category: string;
  /** Its summary, else the start of its text (a card's or persona's description). */
  summary: string;
  /** An always-on entry listed by its id link: read once, here, not again as world background. */
  alwaysOn?: boolean;
}

/** A new entry for Create & fill: name, category (tag) and book, plus typed keys and summary kept as typed. */
export interface LmFillCreate {
  lorebookId: string;
  name: string;
  tag: string;
  keys: string[];
  description: string;
}

export interface LmFillSourceState {
  key: LmFillSourceKey;
  selected: boolean;
  /** Selected but nothing to read (not linked to a card, not mentioned in the chat, no links). */
  empty: boolean;
  detail: string;
}

export interface LmFillChatChoice {
  id: string;
  name: string;
  /** The chat's latest Loresmith run. */
  lastReadAt: string | null;
  boundAt: string;
}

/** Fill entry's plan step: what the call would read, built without a model call. */
export interface LmFillPlan {
  entryName: string;
  isStub: boolean;
  /** stub = the card sheet; prose = a free-text entry, rewritten whole. */
  sheet: "stub" | "sheet" | "prose";
  missingFields: string[];
  filledCount: number;
  /** Pending suggestions for this entry, laid over its text first. */
  waiting: number;
  sources: LmFillSourceState[];
  chats: LmFillChatChoice[];
  /** Why the run can't start: every selected source is empty and there are no instructions, draft or references. */
  blocked: string | null;
  /** D3b-4: the references the run reads, auto-found ones first. */
  references: LmFillReference[];
  /** D3b-5: the always-on entries the run reads as world background; listed, never picked or removed. */
  alwaysOn: LmFillReference[];
  /** D3b-4, Create & fill: entries, cards or waiting creates with a similar name ("Did you mean …?"); never a block. */
  similar: string[];
}

/** What Node tools would do, built without a model call; the server rebuilds it fresh on start. */
export interface LmNodeToolPlan {
  compendiumId: string;
  rootRef: string;
  mode: LmNodeToolMode;
  includeNeighbors: boolean;
  entries: Array<{ id: string; ref: string; name: string }>;
  estimatedCalls: number;
  batchSize: number;
  truncated: boolean;
  /** Fill entry only. */
  fill?: LmFillPlan;
}

/** An in-memory Node tools run. Terminal jobs are capped; jobs never persist across a restart. */
export interface LmNodeToolJob {
  id: string;
  compendiumId: string;
  rootRef: string;
  mode: LmNodeToolMode;
  status: "queued" | "running" | "done" | "cancelled" | "failed";
  entries: Array<{ id: string; ref: string; name: string }>;
  completedEntries: number;
  skippedEntries: number;
  proposalCount: number;
  /** Fill entry: the suggestion it made, for Write with the Scribe's result card. */
  proposalId?: string | null;
  currentEntryNames: string[];
  detail: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface LmLoresmithRunRecord {
  at: string;
  chatId: string;
  compendiumId: string | null;
  compendiumName: string | null;
  status: LmLoresmithRunStatus;
  /** auto = after turns; manual = Run now; backfill = older unread history; range = a chosen span read again. */
  trigger: "auto" | "manual" | "backfill" | "range";
  /** Messages read this run. */
  messageCount: number;
  /** Entries looked up and shown in full. */
  candidateCount: number;
  /** Suggestions made (an update folded into a pending one counts too). */
  updates: number;
  creates: number;
  /** What the model said that code left out, and why (locked, unknown entry, already known, dismissed before…). */
  skipped: Array<{ name: string; why: string }>;
  proposalIds: string[];
  model: string | null;
  ms: number;
  detail?: string;
}

/** A Weaver correction of one stored link (R1 Part 2): give it another relation, turn it round, or remove it. */
export type LmLinkChangeAction = "retype" | "flip" | "remove";

/** One stored relationship value a link change rewrites: the raw key, verbatim, and its value before and after. */
export interface LmLinkWrite {
  entryId: string;
  key: string;
  /** null: the key was absent. */
  from: string | null;
  /** null: the key is deleted. */
  to: string | null;
}

/** What a link change card corrects, for Review and for Apply to build its writes again. */
export interface LmLinkChange {
  action: LmLinkChangeAction;
  /** The entry that stores the link, and the raw key it stores it under. */
  holderId: string;
  holderName: string;
  key: string;
  /** The far end as the key names it (a card, for a link to a card), and the entry that ref routes to. */
  otherRef: string;
  otherId: string | null;
  otherName: string;
  relation: string;
  /** Retype and flip: the relation the link gets. Null for a remove. */
  nextRelation: string | null;
  /** The pull setting the changed link gets: its own, unless the new relation can't hold it. */
  pull: LmLinkPull | null;
  /** The link was Weak and the new relation has no Weak: it becomes Default unless Review picks Pin. */
  weakDropped?: boolean;
  /** Links the pair held before (an identical lateral copy counts once); Undo never leaves more than max(1, this). */
  pairLinks: number;
}

/** What Loresmith or Scribe & Weaver suggests. */
export interface LmProposalInput {
  /**
   * update_book: one change to several entries of a lorebook (whole words on), listed in the patch. change_links: a
   * Weaver correction of one link, `{ change: LmLinkChange, writes: LmLinkWrite[] }`; always waits in Review.
   */
  kind: "create_entry" | "update_entry" | "update_book" | "change_links";
  lorebookId: string;
  targetEntryId?: string | null;
  entryName: string;
  /** The fields to set (an update) or the new entry's fields (a create). */
  patch: Record<string, unknown>;
  reason?: string;
  source: "loresmith" | "scribe_weaver";
  /** The world whose templates produced this suggestion, retained after run history expires. */
  compendiumId?: string | null;
  chatId?: string | null;
  sourceMessageRefs?: Array<{ messageId: string; swipeIndex: number }>;
  duplicateOfEntryId?: string | null;
  /** Made by a range re-read (D3a): always waits in Review; Automatic never applies or folds into it. */
  reread?: boolean;
  /**
   * Made by Fill entry (D3b): asked for on purpose, so Apply may replace sheet lines it saw (only while they still read
   * `from`) and the description. Ordinary Scribe cards only fill blanks.
   */
  fill?: boolean;
  /** A fill's whole-text rewrite: a hash of the text the model saw. Apply refuses once the text has changed. */
  fillBase?: string;
  /** A fill's new summary: a hash of the summary it replaces. Apply refuses once the summary has changed. */
  fillDescriptionBase?: string;
}

export interface LmProposal extends Required<
  Omit<LmProposalInput, "reason" | "reread" | "fill" | "fillBase" | "fillDescriptionBase">
> {
  reread?: boolean;
  fill?: boolean;
  fillBase?: string;
  fillDescriptionBase?: string;
  id: string;
  revision: number;
  status: LmProposalStatus;
  reason: string;
  /** For an applied update: the changed fields' values before, for Undo. */
  before: Record<string, unknown> | null;
  /** Values returned by the Engine after applying; Undo refuses to overwrite later edits. */
  after: Record<string, unknown> | null;
  appliedBy: "manual" | "automatic" | null;
  appliedEntryId: string | null;
  /** Target entries whose incoming/mutual relationships were written by Apply, for Undo. */
  reverseLinks?: Array<{ entryId: string; key: string; relation: string }>;
  createdAt: string;
  decidedAt: string | null;
}

export interface LmLiveStatus {
  /** Capability API 1.850: lorebook claims and native placement. */
  liveRetrieval: boolean;
  canUpdateEntries?: boolean;
}

export interface LmChatCompendiumBinding {
  chatId: string;
  compendiumId: string | null;
  revision: number;
  updatedAt: string;
  /** Present and non-null when the effective binding is inherited from an ancestor chat branch. */
  inheritedFromChatId?: string | null;
}

export interface LmLoresmithBackfillJob {
  status: "running" | "done" | "stopped" | "failed";
  startedAt: string;
  windowsDone: number;
  detail?: string;
  /** A range job (D3a): the 1-based message numbers it reads, and its model calls in all. */
  range?: { from: number; to: number };
  windowsTotal?: number;
}

/** 1-based message numbers over the messages the Loresmith reads (user and assistant, not hidden, not empty). */
export interface LmLoresmithRangeEstimate {
  from: number;
  to: number;
  messages: number;
  windows: number;
  /** More windows than one job runs (40): it stops there. */
  capped: boolean;
  /** Why this range can't start. */
  error?: string;
}

export interface LmLoresmithBackfillStatus {
  olderUnread: number;
  windowsEstimated: number;
  job: LmLoresmithBackfillJob | null;
  /** Settled messages: a range may end at this number at most. */
  settledCount?: number;
  /** The form's starting range: the older unread messages, else the whole settled chat. */
  rangeDefault?: { from: number; to: number } | null;
  rangeEstimate?: LmLoresmithRangeEstimate;
}

export interface LmCompendiumBackupTarget {
  kind: "lore" | "char" | "persona" | "loc";
  name: string;
  lorebookName?: string;
}

export interface LmCompendiumBackupEntry {
  lorebookId: string;
  lorebookName: string;
  id: string;
  name: string;
  tag?: string;
  description?: string;
  relationships: Record<string, string>;
  targetNames?: Record<string, LmCompendiumBackupTarget>;
}

export interface LmCompendiumBackupV1 {
  format: "marinara-lorebook-manager-compendium";
  schemaVersion: 1;
  exportedAt: string;
  compendium: {
    name: string;
    description: string;
    lorebooks: Array<{ id: string; name: string }>;
    characters: Array<{ id: string; name: string }>;
    personas: Array<{ id: string; name: string }>;
    worldMapId: string | null;
    overrides: LmCompendiumOverrides;
    bookTokenBudgets: Record<string, number>;
  };
  entries: LmCompendiumBackupEntry[];
}

export interface LmCompendiumImportResult {
  compendium: LmCompendium;
  created: boolean;
  matchedLorebooks: number;
  updatedEntries: number;
  restoredLinks: number;
  skippedLocked: number;
  unmatchedEntries: number;
  unmatchedTargets: number;
}
