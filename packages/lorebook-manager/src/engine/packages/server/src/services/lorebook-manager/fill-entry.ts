import { parseModelObject, MAX_KEYS_ADDED, MAX_KEYS_TOTAL } from "./writer-helpers.js";
import {
  asRecord,
  cleanText,
  summaryText,
  truncateText,
} from "../../../../shared/src/features/agents/lorebook-manager/text-helpers.js";
import { cardFields } from "./card-fields.js";
import {
  isStubRelationships,
  parseEntityRef,
  representedEntityRefs,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import { composePrompt } from "../../../../shared/src/features/agents/lorebook-manager/prompts.js";
import { relationBucket } from "../../../../shared/src/features/agents/lorebook-manager/relations.js";
import {
  CHAT_MENTION_TERMS,
  classifyEntryWithFallback,
  compileMentionTerms,
  mentionEdgesOf,
  mentionHaystack,
} from "../../../../shared/src/features/agents/lorebook-manager/graph-model.js";
import type {
  LmCompendium,
  LmEntityNode,
  LmEntryNode,
  LmFillChatChoice,
  LmFillCreate,
  LmFillOptions,
  LmFillPlan,
  LmFillReference,
  LmFillReferenceRelation,
  LmFillSourceState,
  LmGraphNode,
  LmGraphPayload,
  LmRetrievalActivatedItem,
  LmRetrievalResult,
  LmScribeRunRecord,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { resolveCompendiumSettings } from "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js";
import { simulateLorebookRetrieval } from "../../../../shared/src/features/agents/lorebook-manager/retrieval.js";
import { relatedSummarySettingsFromRecall } from "../../../../shared/src/features/agents/lorebook-manager/summary-settings.js";
import {
  applyFieldEdits,
  cardStateFields,
  missingSheetLines,
  normalizeFieldEdits,
  parseSheetLines,
  sheetFieldEdits,
  sheetLineValues,
} from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
import { CHAT_BINDING_DOC_KIND, CompendiumStoreError, LOREBOOK_MANAGER_PACKAGE_ID } from "./compendiums-store.js";
import { CHAT_SPEAKERS, clipText, formatChatMessages, messageBody } from "./chat-excerpts.js";
import { backgroundModelSignal, listLoresmithRuns, settledMessages, visibleMessages } from "./loresmith.js";
import { getLorebookManagerRuntime, type LorebookManagerMessageRecord } from "./package-runtime.js";
import { createProposal, fillContentHash, listProposals } from "./proposals-store.js";
import { overlayWaitingCards, waitingCardsFor } from "./pending-overlay.js";
import {
  comparableFact,
  nameOverlaps,
  sameEntityName,
} from "../../../../shared/src/features/agents/lorebook-manager/names.js";
import { groundedSheetValue, recordRun, scribeSheetFields } from "./scribe-weaver.js";

// ── Fill entry (D3b-2): one Scribe call completes one chosen entry from the sources the user ticks. ──
// Sources: the card/persona the entry stands for (an allowlist of its fields), one chat bound to the Compendium (the
// settled messages that mention the entry), the entries it is linked to, and, only when asked, the model's own
// knowledge. The answer becomes one pending `fill` card: sheet lines (a filled one only with Replace filled lines), a
// summary and up to two keys, or a whole-text rewrite for a free-text entry. Nothing is ever applied here.

type CompendiumSettings = ReturnType<typeof resolveCompendiumSettings>;

/** Chat text read for one fill, newest mentions first: about one Loresmith window. */
const CHAT_CHARS = 12_000;
const MESSAGE_CHARS = 4_000;
/** One card field, so a huge description can't push the chat out. */
const CARD_FIELD_CHARS = 2_000;
const LINKED_SUMMARY_CHARS = 200;
/** The entry's own text as the model reads it. */
const ENTRY_CHARS = 8_000;
/** A rewritten free-text entry, as long as Review lets you edit. */
const FILL_CONTENT_CHARS = 60_000;
const DESCRIPTION_CHARS = 240;
const LEFT_OUT_SHOWN = 4;
const VAGUE_VALUE = /^(?:unknown|none|n\/a|unspecified|unstated|-|—|\?)$/iu;
const INSTRUCTIONS_CHARS = 1_200;
const DRAFT_CHARS = 8_000;
const MAX_PICKED_REFERENCES = 12;
/** The entry's neighbours read without being picked: id links first, then mentions. */
const MAX_AUTO_REFERENCES = 20;
/** Stage 1's matches for the name, draft and instructions: about one turn's text hits. */
const MAX_MATCHED_REFERENCES = 15;
const REFERENCE_SUMMARY_CHARS = 300;
/** A reference's summary as the list shows it. */
const REFERENCE_LIST_SUMMARY_CHARS = 160;
const MAX_WORLD_LINES = 8;
const WORLD_CHARS = 1_600;
const WORLD_LINE_CHARS = 200;
const MAX_SIMILAR = 3;

export interface FillContext {
  compendium: LmCompendium;
  /** Built without mention edges: `fillReferences` scans the entry's own. */
  payload: LmGraphPayload;
  /** Cards' and personas' full text, so their mentions count as the Graph counts them. */
  scanTextByRef?: ReadonlyMap<string, string>;
  /** The entry being filled, resolved and checked (unlocked, enabled) by the caller just now. */
  root: LmEntryNode;
  settings: CompendiumSettings;
  /** Create & fill: `root` is the new entry as typed (no id, no text, no links) and the card creates it. */
  create?: LmFillCreate;
}

/** What the model is told about the entry: plain data, so Create & fill (D3b-3) can pass a new entry the same way. */
export interface FillSubject {
  name: string;
  /** The entry's text with waiting suggestions laid over it. */
  content: string;
  description: string;
  keys: readonly string[];
  /** Keys a waiting card removes: shown as going, and never suggested again. */
  removedKeys?: readonly string[];
  /** Its sheet lines; empty = a free-text entry, rewritten whole. */
  template: readonly string[];
  /** Create & fill: the entry doesn't exist yet; its text is the user's draft. */
  isNew?: boolean;
  /** A new entry's draft without sheet lines: notes, not lines, so every sheet line is still missing. */
  notesDraft?: boolean;
}

export interface FillSourceTexts {
  card: string;
  chat: string;
  linked: string;
  /** Outside knowledge allowed. */
  model: boolean;
  instructions?: string;
  references?: string;
  /** The Compendium's always-on entries, as background. */
  world?: string;
}

export interface FillGathered {
  plan: LmFillPlan;
  subject: FillSubject;
  /** The entry's stored text: line edits' `from` and a rewrite's baseline come from it, not from the overlay. */
  storedContent: string;
  sources: FillSourceTexts;
  /** How the card's reason names its sources. */
  usedLabels: string[];
}

export interface FillOutcome {
  status: "done" | "failed" | "stopped";
  proposalId: string | null;
  detail: string | null;
}

export function normalizeFillOptions(raw: unknown): LmFillOptions {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const chatId = typeof record.chatId === "string" ? record.chatId.trim() : "";
  const create = normalizeFillCreate(record.create);
  const instructions =
    typeof record.instructions === "string"
      ? record.instructions.replace(/\r\n/gu, "\n").trim().slice(0, INSTRUCTIONS_CHARS)
      : "";
  const draft =
    typeof record.draft === "string" ? record.draft.replace(/\r\n/gu, "\n").trim().slice(0, DRAFT_CHARS) : "";
  const refs = (value: unknown, max: number) =>
    [
      ...new Set(
        (Array.isArray(value) ? value : []).filter((ref): ref is string => typeof ref === "string" && ref !== ""),
      ),
    ].slice(0, max);
  const references = refs(record.references, MAX_PICKED_REFERENCES);
  const skipReferences = refs(record.skipReferences, 40);
  return {
    card: record.card === true,
    chatId: chatId || null,
    model: record.model === true,
    replaceFilled: record.replaceFilled === true,
    ...(create ? { create } : {}),
    ...(instructions ? { instructions } : {}),
    ...(draft ? { draft } : {}),
    ...(references.length > 0 ? { references } : {}),
    ...(skipReferences.length > 0 ? { skipReferences } : {}),
  };
}

/** Create & fill's new entry; null when there is none (no name or no book). */
function normalizeFillCreate(raw: unknown): LmFillCreate | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const name = cleanText(record.name, 80);
  const lorebookId = typeof record.lorebookId === "string" ? record.lorebookId.trim() : "";
  if (!name || !lorebookId) return null;
  const keys = (Array.isArray(record.keys) ? record.keys : [])
    .map((key) => cleanText(key, 60))
    .filter(
      (key, index, all) => key && all.findIndex((other) => comparableFact(other) === comparableFact(key)) === index,
    )
    .slice(0, MAX_KEYS_TOTAL - 1);
  // The same limits as an edited card in Review (`narrowPatch`), so a later edit there never cuts what was typed.
  return {
    lorebookId,
    name,
    tag: cleanText(record.tag, 40).toLowerCase(),
    keys,
    description: cleanText(record.description, 400),
  };
}

/**
 * The new entry of a Create & fill as an entry node: its sheet comes from the same placement rules Tidy uses later, so
 * the created entry isn't "missing" lines Tidy would then add.
 */
export function createFillRoot(
  create: LmFillCreate,
  book: { name: string; category?: string | null },
  draft = "",
): LmEntryNode {
  const classification = classifyEntryWithFallback(create.tag, book.category ?? "");
  const keys = [create.name, ...create.keys.filter((key) => comparableFact(key) !== comparableFact(create.name))];
  return {
    nodeType: "lore",
    ref: "lore:",
    id: "",
    lorebookId: create.lorebookId,
    lorebookName: book.name,
    lorebookCategory: book.category ?? "",
    name: create.name,
    description: create.description,
    content: draft,
    keys,
    secondaryKeys: [],
    tag: create.tag,
    family: classification.family,
    secondaryFamilies: classification.secondaryFamilies,
    inferredFamily: classification.inferredFamily,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "exclude",
    characterFilterIds: [],
    relationships: {},
  } as unknown as LmEntryNode;
}

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** A card's or persona's text for a fill: `cardFields`' allowlist, each field cut to its prompt budget. */
export function cardSourceText(rawData: unknown, kind: "char" | "persona"): string {
  const { fields } = cardFields(rawData, kind);
  // A card with nothing but a name says nothing a fill can use.
  if (!fields.some((field) => field.label !== "Name")) return "";
  return fields.map((field) => `${field.label}: ${truncateText(field.value, CARD_FIELD_CHARS)}`).join("\n");
}

/**
 * Where the entry's name or a key first appears in a chat message (-1 when it doesn't): the graph's terms, with the
 * chat's shorter limits.
 */
export function mentionFinder(terms: readonly string[]): (text: string) => number {
  const compiled = compileMentionTerms(terms, CHAT_MENTION_TERMS);
  return (text) => {
    let first = -1;
    for (const term of compiled) {
      const at = text.search(term.regex);
      if (at >= 0 && (first < 0 || at < first)) first = at;
    }
    return first;
  };
}

/**
 * The entry's terms for finding it in a chat: its name and keys, and the name's part before a spaced dash ("Marla -
 * Dwarf" is Marla), unless another entry is named or keyed that ("Great Forest - North" would find every Great Forest
 * message). Never the part after: "Dwarf" would find every dwarf.
 */
export function chatMentionTerms(
  root: { ref: string; name: string; keys: readonly string[] },
  nodes: readonly LmGraphNode[],
): string[] {
  const terms = [root.name, ...root.keys];
  const head = root.name.split(/\s+[-\u2013\u2014]\s+/u)[0]!.trim();
  if (!head || head === root.name.trim()) return terms;
  const lowered = head.toLocaleLowerCase();
  const taken = nodes.some(
    (node) =>
      node.nodeType === "lore" &&
      node.ref !== root.ref &&
      [node.name, ...node.keys].some((term) => term.trim().toLocaleLowerCase() === lowered),
  );
  return taken ? terms : [...terms, head];
}

/**
 * The messages that mention the entry, each followed by the one before it, newest first until the budget is spent, shown
 * in chat order. The whole message is searched; one longer than its share shows the text around the mention.
 */
export function chatExcerpt(
  messages: readonly LorebookManagerMessageRecord[],
  findMention: (text: string) => number,
  budget = CHAT_CHARS,
): { text: string; mentionCount: number } {
  const mentionAt = new Map<number, number>();
  messages.forEach((message, index) => {
    const at = findMention(messageBody(message));
    if (at >= 0) mentionAt.set(index, at);
  });
  const hits = [...mentionAt.keys()];
  const messageText = (at: number) => clipText(messageBody(messages[at]!), MESSAGE_CHARS, mentionAt.get(at));
  const picked = new Set<number>();
  let used = 0;
  outer: for (const index of [...hits].reverse()) {
    for (const at of [index, index - 1]) {
      if (at < 0 || picked.has(at)) continue;
      const length = messageText(at).length;
      if (used + length > budget && picked.size > 0) {
        if (at === index) break outer;
        continue;
      }
      picked.add(at);
      used += length;
    }
  }
  const text = formatChatMessages(
    [...picked].sort((a, b) => a - b).map((at) => ({ role: messages[at]!.role, text: messageText(at) })),
    CHAT_SPEAKERS,
  );
  return { text, mentionCount: hits.length };
}

/** Chats bound to this Compendium that still exist, the latest Loresmith read first, then the newest binding. */
export async function boundChats(compendiumId: string): Promise<LmFillChatChoice[]> {
  const runtime = getLorebookManagerRuntime();
  const [bindings, runs] = await Promise.all([
    runtime.persistence.documents.list(LOREBOOK_MANAGER_PACKAGE_ID, CHAT_BINDING_DOC_KIND),
    listLoresmithRuns(),
  ]);
  const lastRead = new Map<string, string>();
  for (const run of runs) {
    if (run.compendiumId !== null && run.compendiumId !== compendiumId) continue;
    if (!lastRead.has(run.chatId)) lastRead.set(run.chatId, run.at);
  }
  const seen = new Set<string>();
  const chats: LmFillChatChoice[] = [];
  for (const doc of bindings) {
    const data = asRecord(doc.data);
    const chatId = str(data.chatId);
    if (!chatId || str(data.compendiumId) !== compendiumId || seen.has(chatId)) continue;
    seen.add(chatId);
    const chat =
      typeof runtime.persistence.getChat === "function"
        ? await runtime.persistence.getChat(chatId)
        : { name: undefined };
    if (!chat) continue;
    chats.push({
      id: chatId,
      name: str(chat.name) || "Untitled chat",
      lastReadAt: lastRead.get(chatId) ?? null,
      boundAt: doc.updatedAt || doc.createdAt,
    });
  }
  return chats.sort(
    (a, b) =>
      (b.lastReadAt ?? "").localeCompare(a.lastReadAt ?? "") || (b.boundAt ?? "").localeCompare(a.boundAt ?? ""),
  );
}

/**
 * The entry a new one would duplicate: the same name, a key that is the whole name, or one a typed key names. Exact
 * names only (`sameEntityName`): one that merely holds the other ("Hound Dog") is a note, not a duplicate.
 */
function duplicates(node: LmEntryNode, create: LmFillCreate): boolean {
  return (
    sameEntityName(node.name, create.name) ||
    node.keys.some((key) => sameEntityName(key, create.name)) ||
    create.keys.some((key) => sameEntityName(key, node.name))
  );
}

/**
 * "Did you mean …?" for a Create & fill: entries of the Compendium, cards, personas and waiting creates whose name (or a
 * key) is the typed name or contains it as whole words (Loresmith's same-name rule). Notes only, never a block (Ylli,
 * 2026-12-02: "Hound Dog" must not be refused because of "Ryo Inui: Hound Dog").
 */
async function createSimilar(ctx: FillContext, create: LmFillCreate): Promise<string[]> {
  const books = new Set(ctx.compendium.lorebookIds);
  const terms = [create.name, ...create.keys];
  // Exact matches first, so the entry a card flags as a possible duplicate is always among the notes shown.
  const exact: string[] = [];
  const loose: string[] = [];
  for (const node of ctx.payload.nodes) {
    if (node.nodeType === "lore") {
      if (!books.has(node.lorebookId)) continue;
      const note = `“${node.name.trim()}” in ${node.lorebookName}`;
      // A key counts only when it is the whole name (in `duplicates`): a shared family name ("Ashido") is no note.
      if (duplicates(node, create)) exact.push(note);
      else if (nameOverlaps(node.name, create.name) || terms.some((term) => nameOverlaps(term, node.name))) {
        loose.push(note);
      }
    } else if (
      (node.nodeType === "character" || node.nodeType === "persona") &&
      terms.some((term) => nameOverlaps(node.name, term))
    ) {
      loose.push(`“${node.name.trim()}”, a ${node.nodeType === "persona" ? "persona" : "card"}`);
    }
  }
  const notes = [...new Set([...exact, ...loose])].slice(0, MAX_SIMILAR);
  if (notes.length < MAX_SIMILAR) {
    const waiting = (await listProposals(getLorebookManagerRuntime().persistence.documents, "pending")).filter(
      (proposal) =>
        proposal.kind === "create_entry" &&
        books.has(proposal.lorebookId) &&
        (terms.some((term) => nameOverlaps(proposal.entryName, term)) ||
          (Array.isArray(proposal.patch.keys) ? proposal.patch.keys : []).some(
            (key) => typeof key === "string" && sameEntityName(key, create.name),
          )),
    );
    for (const proposal of waiting) {
      if (notes.length >= MAX_SIMILAR) break;
      notes.push(`“${proposal.entryName.trim()}”, waiting in Review`);
    }
  }
  return [...new Set(notes)];
}

const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

const nodeSummary = (node: LmEntryNode | LmEntityNode, max: number): string => {
  const text = node.nodeType === "lore" ? summaryText(node.description) || node.content : node.description;
  const clean = text.replace(/\s+/gu, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

const RELATION_ORDER: Record<LmFillReferenceRelation, number> = {
  links_to: 0,
  linked_from: 1,
  mentions: 2,
  mentioned_by: 3,
  matched: 4,
  picked: 5,
  always_on: 6,
};

/** A reference as the plan lists it. */
function describeReference(
  node: LmEntryNode | LmEntityNode,
  relation: LmFillReferenceRelation,
  labels: string[],
): LmFillReference {
  return {
    ref: node.ref,
    name: node.name,
    kind: node.nodeType === "lore" ? "lore" : node.nodeType === "persona" ? "persona" : "character",
    detail: node.nodeType === "lore" ? node.lorebookName : node.nodeType === "persona" ? "persona" : "card",
    auto: relation !== "picked",
    relation,
    relationLabels: labels,
    family: node.family,
    category: node.nodeType === "lore" ? (node.tag.split(",")[0] ?? "").trim().toLowerCase() : "",
    summary: nodeSummary(node, REFERENCE_LIST_SUMMARY_CHARS),
    ...(relation !== "always_on" && node.nodeType === "lore" && node.constant && node.enabled
      ? { alwaysOn: true }
      : {}),
  };
}

/** Why Stage 1 picked an entry, as its row says it. */
function matchReason(item: LmRetrievalActivatedItem, nameOf: (ref: string) => string): string {
  const reason = item.reasons[0];
  if (reason?.kind === "keyword") return "keyword";
  if (reason?.kind === "bm25") return "shared words";
  if (reason?.kind === "graph_1hop") return reason.fromRef ? `1-hop from ${nameOf(reason.fromRef)}` : "1-hop";
  return reason?.kind.replace(/_/gu, " ") ?? "match";
}

/**
 * What the narrator would get for the entry's name, text or draft and the instructions: Stage 1 with the Compendium's
 * Recall settings (keywords, shared words, 1-hop, related summaries), no meaning match and no model call.
 */
function stage1Matches(ctx: FillContext, instructions: string): LmRetrievalResult {
  const recall = ctx.compendium.retrievalSettings;
  // A sheet line is read for its value: labels ("Role:", "Age:") are in every sheet and would match them all.
  const text = ctx.root.content
    .split("\n")
    .map((line) => parseSheetLines(line)[0]?.value ?? line)
    .join("\n");
  return simulateLorebookRetrieval(
    ctx.payload,
    {
      queryText: [ctx.root.name, text, instructions].join("\n"),
      activeCharacterIds: [],
      cardStateFields: cardStateFields(ctx.settings.sheets),
      tokenBudget: recall.tokenBudget,
      maxOneHop: recall.maxOneHop,
      looseMatchesPullLinks: recall.looseMatchesPullLinks,
      maxTextHits: recall.maxTextHits,
      maxMeaningOnlyHits: recall.maxMeaningOnlyHits,
      respectBookBudgets: recall.respectBookBudgets,
      bookTokenBudgets: recall.bookTokenBudgets,
      extraStopwords: recall.extraStopwords,
      bm25Strictness: recall.bm25Strictness,
      relatedSummaries: relatedSummarySettingsFromRecall(recall),
    },
    new Set(ctx.compendium.lorebookIds),
  );
}

/**
 * The references a fill reads: the entry's neighbours in the graph, as the Graph draws them (id links and mentions,
 * both ways; Node tools' neighbours are the same edges), then the picked ones. A new entry isn't in the graph yet, so
 * its mentions are found with the graph's own terms from its name, draft and summary. Mentions in the instructions
 * count too. Then Stage 1's matches (`stage1Matches`), as their own group. The entry's own card or persona is never one
 * (the Card source owns it and its off switch); disabled entries are only read when picked; removed ones aren't read at
 * all. Always-on entries are `<world>` background: listed apart (`alwaysOn`), never a mention-only or matched or picked
 * reference.
 * Id links go to the model as `<linked>` lines ("Mina sibling of Tommy: …"), the rest as `<references>`.
 */
function fillReferences(
  ctx: FillContext,
  options: LmFillOptions,
  instructions: string,
): {
  list: LmFillReference[];
  linkedText: string;
  linkedCount: number;
  text: string;
  alwaysOn: LmFillReference[];
  worldText: string;
} {
  const { payload, root } = ctx;
  const books = new Set(ctx.compendium.lorebookIds);
  // Always-on entries are `<world>` lines (capped); an id link lists one as a reference instead, read once.
  const isWorld = (node: LmEntryNode | LmEntityNode) =>
    node.nodeType === "lore" && node.constant && node.enabled && books.has(node.lorebookId);
  const represented = new Set(representedEntityRefs(root.relationships).map((entity) => entity.ref));
  const rootRefs = new Set([root.ref, ...represented]);
  const byRef = new Map(payload.nodes.map((node) => [node.ref, node] as const));
  const skip = new Set(options.skipReferences ?? []);
  const readable = (node: LmGraphPayload["nodes"][number] | undefined): node is LmEntryNode | LmEntityNode =>
    Boolean(node) &&
    node!.ref !== root.ref &&
    !represented.has(node!.ref) &&
    ((node!.nodeType === "lore" && books.has(node!.lorebookId)) ||
      node!.nodeType === "character" ||
      node!.nodeType === "persona");

  // The Graph's mention edges touching the entry and its card, scanned for just those (O(n)), not for every pair: the
  // payload is built without them.
  const scan = { scanTextByRef: ctx.scanTextByRef, explicitEdges: payload.explicitEdges };
  const edges = ctx.create
    ? mentionEdgesOf(root, payload.nodes, [root.name, root.description, root.content, instructions].join("\n"), true, {
        scanTextByRef: ctx.scanTextByRef,
      })
    : [
        ...payload.explicitEdges,
        ...[...rootRefs].flatMap((ref) => {
          const subject = byRef.get(ref);
          return subject
            ? mentionEdgesOf(subject, payload.nodes, mentionHaystack(subject, ctx.scanTextByRef), true, scan)
            : [];
        }),
        ...(instructions ? mentionEdgesOf(root, payload.nodes, instructions, false) : []),
      ];
  const found = new Map<
    string,
    { node: LmEntryNode | LmEntityNode; relation: LmFillReferenceRelation; links: string[] }
  >();
  const linkLines: Array<{ ref: string; line: string }> = [];
  for (const edge of edges) {
    if (edge.kind === "book_link") continue;
    const outgoing = rootRefs.has(edge.sourceRef);
    if (!outgoing && !rootRefs.has(edge.targetRef)) continue;
    const otherRef = parseEntityRef(outgoing ? edge.targetRef : edge.sourceRef)?.ref ?? "";
    if (rootRefs.has(otherRef) || skip.has(otherRef)) continue;
    const node = byRef.get(otherRef);
    if (!readable(node) || (node.nodeType === "lore" && !node.enabled)) continue;
    const explicit = edge.kind === "explicit";
    // A relation the package doesn't know (an `owns` from before R1) is inert: Fill doesn't read it either.
    if (explicit && relationBucket(edge.relation) === null) continue;
    const relation: LmFillReferenceRelation = explicit
      ? outgoing || edge.bidirectional
        ? "links_to"
        : "linked_from"
      : outgoing
        ? "mentions"
        : "mentioned_by";
    const known = found.get(otherRef);
    if (!known) found.set(otherRef, { node, relation, links: [] });
    else if (RELATION_ORDER[relation] < RELATION_ORDER[known.relation]) known.relation = relation;
    if (!explicit) continue;
    const label = edge.relation.replace(/_/gu, " ");
    const entry = found.get(otherRef)!;
    if (entry.links.includes(label)) continue;
    entry.links.push(label);
    const summary = nodeSummary(node, LINKED_SUMMARY_CHARS);
    const link = outgoing ? `${root.name} ${label} ${node.name}` : `${node.name} ${label} ${root.name}`;
    linkLines.push({ ref: otherRef, line: `- ${oneLine(link)}${summary ? `: ${summary}` : ""}` });
  }
  // A `<world>` line is read anyway, so it is no mention; one past the lines' cap still is, and can be picked.
  const world = worldEntries(
    ctx,
    new Set(
      [...found.values()].filter((item) => item.links.length > 0 && isWorld(item.node)).map((item) => item.node.ref),
    ),
  );
  const worldRefs = new Set(world.nodes.map((node) => node.ref));
  const auto = [...found.values()]
    .filter((item) => !worldRefs.has(item.node.ref))
    .sort((a, b) => RELATION_ORDER[a.relation] - RELATION_ORDER[b.relation])
    .slice(0, MAX_AUTO_REFERENCES);
  const kept = new Set(auto.map((item) => item.node.ref));

  // Stage 1's picks, then the child entries it would summarize under a parent; constants are the world group.
  const matched: Array<{ node: LmEntryNode; why: string }> = [];
  const nameOf = (ref: string) => byRef.get(ref)?.name ?? ref;
  const consider = (ref: string, why: string) => {
    if (matched.length >= MAX_MATCHED_REFERENCES || rootRefs.has(ref) || skip.has(ref) || kept.has(ref)) return;
    const node = byRef.get(ref);
    if (!readable(node) || node.nodeType !== "lore" || !node.enabled || node.constant) return;
    kept.add(ref);
    matched.push({ node, why });
  };
  const stage1 = stage1Matches(ctx, instructions);
  for (const item of stage1.activated)
    if (item.tier !== "constant") consider(item.entry.ref, matchReason(item, nameOf));
  for (const parent of stage1.relatedSummaries?.parents ?? []) {
    // A removed parent takes its lines along: they are only here "under" it.
    if (skip.has(parent.parentRef)) continue;
    for (const line of parent.lines)
      if (line.kind === "summary") consider(line.childRef, `summary under ${nameOf(parent.parentRef)}`);
  }

  const picked: Array<LmEntryNode | LmEntityNode> = [];
  for (const ref of options.references ?? []) {
    const node = byRef.get(ref);
    if (readable(node) && !kept.has(ref) && !worldRefs.has(ref) && !picked.includes(node)) picked.push(node);
  }

  const list = [
    ...auto.map((item) => describeReference(item.node, item.relation, item.links)),
    ...matched.map((item) => describeReference(item.node, "matched", [item.why])),
    ...picked.map((node) => describeReference(node, "picked", [])),
  ];
  const linked = linkLines.filter((item) => kept.has(item.ref)).map((item) => item.line);
  const text = [
    ...auto.filter((item) => item.links.length === 0).map((item) => item.node),
    ...matched.map((item) => item.node),
    ...picked,
  ]
    .map((node) => {
      const tag = node.nodeType === "lore" ? node.tag.trim() : node.nodeType === "persona" ? "persona" : "card";
      const summary = nodeSummary(node, REFERENCE_SUMMARY_CHARS);
      return `- ${oneLine(node.name)}${tag ? ` (${oneLine(tag)})` : ""}${summary ? `: ${summary}` : ""}`;
    })
    .join("\n");
  return {
    list,
    linkedText: linked.join("\n"),
    linkedCount: auto.filter((item) => item.links.length > 0).length,
    text,
    alwaysOn: world.nodes.map((node) => describeReference(node, "always_on", [])),
    worldText: world.text,
  };
}

/** The Compendium's enabled always-on entries, as background for a fill: a line each, capped. Linked ones are left
 * out: they are read as `<linked>` references, with their relation. */
function worldEntries(ctx: FillContext, linked: ReadonlySet<string>): { nodes: LmEntryNode[]; text: string } {
  const books = new Set(ctx.compendium.lorebookIds);
  const nodes: LmEntryNode[] = [];
  const lines: string[] = [];
  let used = 0;
  for (const node of ctx.payload.nodes) {
    if (lines.length >= MAX_WORLD_LINES) break;
    if (node.nodeType !== "lore" || !books.has(node.lorebookId) || !node.constant || !node.enabled) continue;
    if (node.ref === ctx.root.ref || linked.has(node.ref)) continue;
    const line = `- ${oneLine(node.name)}: ${nodeSummary(node, WORLD_LINE_CHARS)}`;
    if (used + line.length > WORLD_CHARS) break;
    nodes.push(node);
    lines.push(line);
    used += line.length;
  }
  return { nodes, text: lines.join("\n") };
}

/** A line that is only a label ("Age:"), as "Fill character sheet" lays them out. */
const BLANK_SHEET_LINE = /^[^\S\n]*[^:\n]{1,60}:[^\S\n]*$/u;

/** Whether a draft holds more than blank sheet lines. */
const draftSaysSomething = (draft: string): boolean =>
  draft.split("\n").some((line) => line.trim() !== "" && !BLANK_SHEET_LINE.test(line));

/** A new entry's text without the template lines nobody filled. */
const withoutBlankTemplateLines = (content: string, template: readonly string[]): string =>
  content
    .split("\n")
    .filter((line) => {
      if (!BLANK_SHEET_LINE.test(line)) return true;
      const field = line.trim().slice(0, -1).trim().toLowerCase();
      return !template.some((name) => name.toLowerCase() === field);
    })
    .join("\n")
    .trim();

/**
 * Everything a fill reads, without a model call: the plan step shows it, and the job gathers it again right before
 * its call. A chosen chat must be bound to this Compendium.
 */
export async function gatherFill(ctx: FillContext, options: LmFillOptions): Promise<FillGathered> {
  const runtime = getLorebookManagerRuntime();
  const { compendium, root, settings } = ctx;
  const template = scribeSheetFields(root, settings.sheets, settings.placement);
  // A new entry's text is the user's draft. Its sheet lines count as filled (kept); a draft without sheet lines is
  // notes: read as text, and the card's sheet is built from what the model fills.
  const draftIsNotes =
    Boolean(ctx.create) &&
    template.length > 0 &&
    !parseSheetLines(root.content).some((line) =>
      template.some((field) => field.toLowerCase() === line.field.toLowerCase()),
    );
  const storedContent = draftIsNotes ? "" : root.content;
  const isStub = isStubRelationships(root.relationships);
  const similar = ctx.create ? await createSimilar(ctx, ctx.create) : [];
  const instructions = options.instructions ?? "";

  // Every card waiting for this entry is laid over its text, so the model doesn't suggest them twice. A fill never
  // replaces an earlier card, so none is left out. The name stays the stored one: the chat is searched for it.
  const waitingCards = waitingCardsFor(await listProposals(runtime.persistence.documents, "pending"), root.id);
  const waiting = overlayWaitingCards(root, waitingCards);

  // Card / persona: every card or persona the entry stands for, also ones outside the Compendium's cast.
  const represented = representedEntityRefs(root.relationships);
  const charIds = represented.filter((entity) => entity.kind === "char").map((entity) => entity.id);
  const personaIds = represented.filter((entity) => entity.kind === "persona").map((entity) => entity.id);
  let card = "";
  let cardsFound = 0;
  const cardNames: string[] = [];
  if (represented.length > 0) {
    const [characters, personas] = await Promise.all([
      charIds.length > 0 ? runtime.resources.listCharacters(charIds) : Promise.resolve([]),
      personaIds.length > 0 ? runtime.resources.listPersonas(personaIds) : Promise.resolve([]),
    ]);
    const blocks: string[] = [];
    for (const row of characters) {
      if (!charIds.includes(row.id)) continue;
      cardsFound += 1;
      const text = cardSourceText(row.data, "char");
      if (text) blocks.push(text);
    }
    for (const row of personas) {
      if (!personaIds.includes(row.id)) continue;
      cardsFound += 1;
      const text = cardSourceText(row.data, "persona");
      if (text) blocks.push(text);
    }
    card = blocks.join("\n\n");
    for (const block of blocks) cardNames.push(/^Name: (.+)$/mu.exec(block)?.[1] ?? "the card");
  }

  // Chat: the settled messages (Read Behind's unread replies may still be swiped) that mention the entry.
  const chats = await boundChats(compendium.id);
  let chat = "";
  let mentionCount = 0;
  const chosen = options.chatId ? chats.find((candidate) => candidate.id === options.chatId) : undefined;
  if (options.chatId && !chosen) throw new CompendiumStoreError("That chat isn't bound to this Compendium", 400);
  if (chosen && typeof runtime.persistence.listMessages === "function") {
    const messages = settledMessages(
      visibleMessages(await runtime.persistence.listMessages(chosen.id)),
      settings.loresmith.readBehind,
    );
    const excerpt = chatExcerpt(messages, mentionFinder(chatMentionTerms(root, ctx.payload.nodes)));
    chat = excerpt.text;
    mentionCount = excerpt.mentionCount;
  }

  const references = fillReferences(ctx, options, instructions);
  const linked = { text: references.linkedText, count: references.linkedCount };
  const world = references.worldText;

  const sources: LmFillSourceState[] = [
    {
      key: "card",
      selected: options.card,
      empty: !card,
      detail: ctx.create
        ? "A new entry has no card"
        : represented.length === 0
          ? "Not linked to a card or persona"
          : card
            ? `From ${cardNames.join(", ")}`
            : cardsFound === 0
              ? "The linked card is gone"
              : "The card has nothing but a name",
    },
    {
      key: "chat",
      selected: Boolean(chosen),
      empty: !chat,
      detail:
        chats.length === 0
          ? "No chat is bound to this Compendium"
          : !chosen
            ? "No chat chosen"
            : chat
              ? `${plural(mentionCount, "message mentions", "messages mention")} it in “${chosen.name}”`
              : `Not mentioned in “${chosen.name}”`,
    },
    {
      key: "linked",
      selected: true,
      empty: linked.count === 0,
      detail: ctx.create
        ? "A new entry has no links yet"
        : linked.count === 0
          ? "No linked entries"
          : plural(linked.count, "linked entry", "linked entries"),
    },
    {
      key: "model",
      selected: options.model,
      empty: false,
      detail: options.model
        ? "The model may add what it knows about this name (a canon character, a real place) and make up details that fit the sources, like an appearance nobody described. The sources above win"
        : "Off",
    },
  ];
  const selected = sources.filter((source) => source.selected);
  // A draft counts once it says something: "Fill character sheet"'s blank lines ("Age:") alone don't. Stage 1's matches
  // for a bare name are a guess, not input.
  const hasInput =
    instructions !== "" ||
    references.list.some((reference) => reference.relation !== "matched") ||
    (Boolean(ctx.create) && draftSaysSomething(root.content));
  const blocked =
    !options.model && !hasInput && selected.every((source) => source.empty)
      ? ctx.create
        ? "Nothing to fill from: say what it should be in Instructions, add a reference or a draft, pick a chat that mentions it, or let the model add details"
        : `Nothing to fill from: ${selected.map((source) => source.detail).join("; ")}; or write Instructions`
      : null;
  // Notes have no lines yet: their prose isn't the Description (the card is built from what the model fills).
  const missingFields = draftIsNotes ? [...template] : missingSheetLines(waiting.content, template);

  const usedLabels = [
    ...(instructions ? ["your instructions"] : []),
    ...(ctx.create && root.content.trim() ? ["your draft"] : []),
    ...(references.list.length > linked.count
      ? [plural(references.list.length - linked.count, "reference", "references")]
      : []),
    ...(options.card && card ? [`${cardNames.join(", ")}'s card`] : []),
    ...(chat && chosen ? [`the chat “${chosen.name}”`] : []),
    ...(linked.count > 0 ? [plural(linked.count, "linked entry", "linked entries")] : []),
    ...(options.model ? ["what the model knows"] : []),
  ];
  return {
    plan: {
      entryName: root.name,
      isStub,
      sheet: template.length === 0 ? "prose" : isStub ? "stub" : "sheet",
      missingFields,
      filledCount: template.length - missingFields.length,
      waiting: waitingCards.length,
      sources,
      chats,
      blocked,
      references: references.list,
      alwaysOn: references.alwaysOn,
      similar,
    },
    subject: {
      name: root.name,
      content: waiting.content,
      description: summaryText(waiting.description),
      keys: waiting.keys,
      ...(waiting.removedKeys.length > 0 ? { removedKeys: waiting.removedKeys } : {}),
      template,
      ...(ctx.create ? { isNew: true } : {}),
      ...(draftIsNotes ? { notesDraft: true } : {}),
    },
    storedContent,
    sources: {
      card: options.card ? card : "",
      chat,
      linked: linked.text,
      model: options.model,
      instructions,
      references: references.text,
      world,
    },
    usedLabels,
  };
}

/** What a fill left out, for the job's status line: the first few, each with why. */
export function leftOutText(skipped: ReadonlyArray<{ name: string; why: string }>): string {
  const shown = skipped.slice(0, LEFT_OUT_SHOWN).map((item) => `${item.name} (${item.why})`);
  const more = skipped.length - shown.length;
  return `${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

/** The user message of a fill call. */
export function fillUserPrompt(subject: FillSubject, sources: FillSourceTexts, replaceFilled: boolean): string {
  const prose = subject.template.length === 0;
  const missing = subject.notesDraft ? [...subject.template] : missingSheetLines(subject.content, subject.template);
  const content =
    subject.content.length > ENTRY_CHARS ? `${subject.content.slice(0, ENTRY_CHARS)}…` : subject.content.trim();
  const entry = [
    `name: ${subject.name}`,
    `summary: ${subject.description || "(none)"}`,
    `keys: ${subject.keys.join(", ") || "(none)"}`,
    ...(subject.removedKeys?.length ? [`keys waiting to be removed: ${subject.removedKeys.join(", ")}`] : []),
    prose ? "free text: yes" : `sheet lines: ${subject.template.join(", ")}`,
    ...(prose ? [] : [`missing sheet lines: ${missing.join(", ") || "(none)"}`]),
    `replace filled lines: ${replaceFilled ? "yes" : "no"}`,
    ...(subject.isNew ? ["new entry: yes"] : []),
    subject.isNew ? "text (the user's draft: notes to shape, not final wording):" : "text:",
    content || "(empty)",
  ].join("\n");
  return [
    `<entry>\n${entry}\n</entry>`,
    ...(sources.instructions ? [`<instructions>\n${sources.instructions}\n</instructions>`] : []),
    ...(sources.card ? [`<card>\n${sources.card}\n</card>`] : []),
    ...(sources.chat ? [`<chat>\n${sources.chat}\n</chat>`] : []),
    ...(sources.linked ? [`<linked>\n${sources.linked}\n</linked>`] : []),
    ...(sources.references ? [`<references>\n${sources.references}\n</references>`] : []),
    ...(sources.world ? [`<world>\n${sources.world}\n</world>`] : []),
    `<outside knowledge>${
      sources.model
        ? "allowed: the sources above come first; for lines they leave open, add what you know and make up details that fit them and the world"
        : "not allowed: use only the entry and the sources above"
    }</outside knowledge>`,
  ].join("\n\n");
}

/**
 * The card's patch from the model's answer. Line edits read `from` from the stored text (Apply's stale check compares
 * it); a value already shown (stored or waiting) is left out. Without outside knowledge, a line or key must be in the
 * entry or the sources.
 */
export function fillPatch(input: {
  subject: FillSubject;
  storedContent: string;
  storedDescription: string;
  answer: Record<string, unknown>;
  replaceFilled: boolean;
  /** The entry and its sources, to check lines and keys against; null when outside knowledge is allowed. */
  groundText: string | null;
}): { patch: Record<string, unknown>; skipped: Array<{ name: string; why: string }> } {
  const { subject, answer, replaceFilled, groundText } = input;
  const patch: Record<string, unknown> = {};
  const skipped: Array<{ name: string; why: string }> = [];
  const grounded = (value: string) =>
    groundText === null ? !VAGUE_VALUE.test(value.trim()) : groundedSheetValue(value, groundText);

  if (subject.template.length === 0) {
    const text =
      typeof answer.content === "string"
        ? answer.content.replace(/\r\n/gu, "\n").trim().slice(0, FILL_CONTENT_CHARS)
        : "";
    const unchanged = (other: string) => text === other.replace(/\r\n/gu, "\n").trim();
    // A rewrite that loses a {{macro}} ({{char}}, {{user}}) would break the entry in play: left out, and said so.
    const lost = [...new Set(input.storedContent.match(/\{\{[^{}]+\}\}/g) ?? [])].filter(
      (macro) => text && !text.includes(macro),
    );
    if (lost.length > 0) skipped.push({ name: "text", why: `the rewrite dropped ${lost.join(", ")}` });
    else if (text && !unchanged(input.storedContent) && !unchanged(subject.content)) patch.content = text;
  } else {
    // Notes aren't kept, so a line that echoes them is still news.
    const shown = sheetLineValues(subject.notesDraft ? "" : subject.content);
    const order = new Map(subject.template.map((field, index) => [field.toLowerCase(), index] as const));
    const rank = (field: string) => order.get(field.toLowerCase()) ?? subject.template.length;
    // Filled means not missing: the prose an entry opens with is its Description, though it has no "Description:".
    const missing = new Set(missingSheetLines(input.storedContent, subject.template).map((f) => f.toLowerCase()));
    const fieldEdits = sheetFieldEdits(input.storedContent, subject.template, answer.fields)
      .filter((edit) => {
        const filled = !missing.has(edit.field.toLowerCase());
        if (filled && !replaceFilled) {
          skipped.push({ name: edit.field, why: "already filled; Replace filled lines is off" });
          return false;
        }
        const current = shown.get(edit.field.toLowerCase());
        if (current !== undefined && comparableFact(current) === comparableFact(edit.to)) return false;
        if (!grounded(edit.to)) {
          skipped.push({ name: edit.field, why: groundText === null ? "no real value" : "not in the sources" });
          return false;
        }
        return true;
      })
      .sort((a, b) => rank(a.field) - rank(b.field));
    if (fieldEdits.length > 0) patch.fieldEdits = fieldEdits;
  }

  const description = cleanText(answer.summary, DESCRIPTION_CHARS);
  const currentDescription = summaryText(input.storedDescription);
  if (
    description &&
    (!currentDescription || replaceFilled) &&
    comparableFact(description) !== comparableFact(currentDescription) &&
    comparableFact(description) !== comparableFact(subject.description)
  ) {
    patch.description = description;
  }

  const known = new Set([...subject.keys, ...(subject.removedKeys ?? [])].map(comparableFact));
  const addKeys: string[] = [];
  for (const raw of Array.isArray(answer.addKeys) ? answer.addKeys : []) {
    const key = cleanText(raw, 60);
    const comparable = comparableFact(key);
    if (!comparable || known.has(comparable)) continue;
    if (addKeys.length >= MAX_KEYS_ADDED || subject.keys.length + addKeys.length >= MAX_KEYS_TOTAL) break;
    if (!grounded(key)) {
      skipped.push({ name: `key ${key}`, why: groundText === null ? "no real value" : "not in the sources" });
      continue;
    }
    known.add(comparable);
    addKeys.push(key);
  }
  if (addKeys.length > 0) patch.addKeys = addKeys;
  return { patch, skipped };
}

type RecordRun = (
  status: LmScribeRunRecord["status"],
  detail: string | null,
  proposalIds: string[],
  skipped: LmScribeRunRecord["skipped"],
) => Promise<void>;

/**
 * Create & fill's card: the grounded sheet lines in template order (or the free text), the typed keys and summary as
 * typed plus what the fill adds. No grounded text means no card: Apply refuses a new entry without content.
 */
async function createFromFill(
  ctx: FillContext,
  create: LmFillCreate,
  gathered: FillGathered,
  patch: Record<string, unknown>,
  skipped: LmScribeRunRecord["skipped"],
  left: string,
  record: RecordRun,
  signal: AbortSignal,
  startedAt: number,
): Promise<FillOutcome> {
  const runtime = getLorebookManagerRuntime();
  const content =
    gathered.subject.template.length === 0
      ? typeof patch.content === "string"
        ? patch.content
        : ""
      : withoutBlankTemplateLines(
          applyFieldEdits(gathered.storedContent, normalizeFieldEdits(patch.fieldEdits)),
          gathered.subject.template,
        );
  if (!content.trim() || (patch.fieldEdits === undefined && patch.content === undefined)) {
    const detail = `Nothing to write for “${create.name}” from the sources; no card made${left}`;
    await record("nothing_to_do", detail, [], skipped);
    return { status: "done", proposalId: null, detail };
  }
  const keys = [...gathered.subject.keys, ...(Array.isArray(patch.addKeys) ? (patch.addKeys as string[]) : [])];
  const description = create.description || (typeof patch.description === "string" ? patch.description : "");
  // An entry this one would duplicate marks the card (Review links to it), as Loresmith's creates are.
  const books = new Set(ctx.compendium.lorebookIds);
  const duplicate = ctx.payload.nodes.find(
    (node) => node.nodeType === "lore" && books.has(node.lorebookId) && duplicates(node, create),
  );
  if (signal.aborted) return { status: "stopped", proposalId: null, detail: "Stopped" };
  const proposal = await createProposal(runtime.persistence.documents, {
    kind: "create_entry",
    lorebookId: create.lorebookId,
    entryName: create.name,
    patch: {
      content,
      keys,
      ...(create.tag ? { tag: create.tag } : {}),
      ...(description ? { description } : {}),
    },
    reason: `Create & fill, from ${gathered.usedLabels.join(", ")}`,
    source: "scribe_weaver",
    fill: true,
    compendiumId: ctx.compendium.id,
    chatId: null,
    duplicateOfEntryId: duplicate?.id ?? null,
  });
  await record("done", left ? left.slice(2) : null, [proposal.id], skipped);
  runtime.logger.debug(
    "[lorebook-manager] Create & fill %s: 1 suggestion, %d left out, %d ms",
    create.name,
    skipped.length,
    Date.now() - startedAt,
  );
  return { status: "done", proposalId: proposal.id, detail: left ? `Made one suggestion${left}` : null };
}

/**
 * One fill call on the Scribe's connection (falling back to the Loresmith's) and its pending card. The run is recorded
 * with Scribe & Weaver's runs (`tool: "fill"`), lines left out included; Redo last batch skips it.
 */
export async function runFill(
  ctx: FillContext,
  gathered: FillGathered,
  options: LmFillOptions,
  signal: AbortSignal,
): Promise<FillOutcome> {
  const startedAt = Date.now();
  const runtime = getLorebookManagerRuntime();
  const documents = runtime.persistence.documents;
  const { compendium, root, settings } = ctx;
  let modelName: string | null = null;
  const record = async (
    status: LmScribeRunRecord["status"],
    detail: string | null,
    proposalIds: string[],
    skipped: LmScribeRunRecord["skipped"],
  ) => {
    await recordRun(documents, {
      at: new Date().toISOString(),
      compendiumId: compendium.id,
      compendiumName: compendium.name,
      status,
      trigger: "manual",
      entryCount: 1,
      entryIds: root.id ? [root.id] : [],
      proposals: proposalIds.length,
      remaining: 0,
      skipped,
      proposalIds,
      model: modelName,
      ms: Date.now() - startedAt,
      tool: "fill",
      ...(detail ? { detail } : {}),
    });
  };
  const failed = async (detail: string): Promise<FillOutcome> => {
    await record("failed", detail, [], []);
    return { status: "failed", proposalId: null, detail };
  };

  const languageModels = runtime.languageModels;
  if (!languageModels) return failed("This Engine has no language model host");
  let answer: Record<string, unknown> | null;
  try {
    let chatConnectionId: string | null = null;
    if (options.chatId && typeof runtime.persistence.getChat === "function") {
      chatConnectionId = (await runtime.persistence.getChat(options.chatId))?.connectionId ?? null;
    }
    const model = await languageModels.resolveForRequest({
      connectionId: settings.scribe.connectionId ?? settings.loresmith.connectionId,
      chatConnectionId,
    });
    modelName = model.model;
    if (signal.aborted) return { status: "stopped", proposalId: null, detail: "Stopped" };
    const completion = await model.chatComplete(
      [
        { role: "system", content: composePrompt("fill", settings.prompts) },
        { role: "user", content: fillUserPrompt(gathered.subject, gathered.sources, options.replaceFilled) },
      ],
      {
        ...(settings.scribe.temperature === null ? {} : { temperature: settings.scribe.temperature }),
        maxTokens: settings.scribe.maxTokens,
        signal: backgroundModelSignal(signal),
      },
    );
    if (signal.aborted) return { status: "stopped", proposalId: null, detail: "Stopped" };
    if (completion.finishReason === "length") {
      return failed("The model's answer was cut off: raise Max tokens in Settings → Scribe & Weaver");
    }
    answer = completion.content ? parseModelObject(completion.content) : null;
  } catch (error) {
    if (signal.aborted) return { status: "stopped", proposalId: null, detail: "Stopped" };
    return failed(error instanceof Error ? error.message.slice(0, 200) : String(error));
  }
  if (!answer) return failed("The model's answer wasn't readable");

  const groundText = options.model
    ? null
    : [
        gathered.subject.name,
        gathered.storedContent,
        gathered.subject.content,
        gathered.subject.description,
        gathered.subject.keys.join("\n"),
        gathered.sources.card,
        gathered.sources.chat,
        gathered.sources.linked,
        gathered.sources.instructions ?? "",
        gathered.sources.references ?? "",
        // Not <world>: it is background, never copied, so it grounds nothing (agy review of D3b-4).
      ].join("\n");
  const filled = fillPatch({
    subject: gathered.subject,
    storedContent: gathered.storedContent,
    storedDescription: root.description,
    answer,
    replaceFilled: options.replaceFilled,
    groundText,
  });
  const { patch } = filled;
  // A new entry's draft lines are kept as typed; the model restating them isn't "left out".
  const skipped = ctx.create ? filled.skipped.filter((item) => !item.why.startsWith("already filled")) : filled.skipped;
  const left = skipped.length > 0 ? `; left out ${leftOutText(skipped)}` : "";
  if (ctx.create) return createFromFill(ctx, ctx.create, gathered, patch, skipped, left, record, signal, startedAt);
  if (Object.keys(patch).length === 0) {
    const detail = `Nothing new to suggest for “${root.name}”${left}`;
    await record("nothing_to_do", detail, [], skipped);
    return { status: "done", proposalId: null, detail };
  }
  // Last point where Stop still means "nothing saved".
  if (signal.aborted) return { status: "stopped", proposalId: null, detail: "Stopped" };
  const proposal = await createProposal(documents, {
    kind: "update_entry",
    lorebookId: root.lorebookId,
    targetEntryId: root.id,
    entryName: root.name,
    patch,
    reason: `Fill entry, from ${gathered.usedLabels.join(", ")}`,
    source: "scribe_weaver",
    fill: true,
    ...(typeof patch.content === "string" ? { fillBase: fillContentHash(gathered.storedContent) } : {}),
    ...(typeof patch.description === "string" ? { fillDescriptionBase: fillContentHash(root.description) } : {}),
    compendiumId: compendium.id,
    chatId: null,
  });
  await record("done", left ? left.slice(2) : null, [proposal.id], skipped);
  runtime.logger.debug(
    "[lorebook-manager] Fill entry %s: 1 suggestion, %d left out, %d ms",
    root.name,
    skipped.length,
    Date.now() - startedAt,
  );
  return { status: "done", proposalId: proposal.id, detail: left ? `Made one suggestion${left}` : null };
}
