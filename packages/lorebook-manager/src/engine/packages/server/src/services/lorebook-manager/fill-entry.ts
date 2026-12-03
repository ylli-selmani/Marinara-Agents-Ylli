import {
  isStubRelationships,
  parseEntityRef,
  representedEntityRefs,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import { composePrompt } from "../../../../shared/src/features/agents/lorebook-manager/prompts.js";
import {
  classifyEntryWithFallback,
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
  LmGraphPayload,
  LmScribeRunRecord,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { resolveCompendiumSettings } from "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js";
import {
  isPopulatedSheetValue,
  applyFieldEdits,
  normalizeFieldEdits,
  parseSheetLines,
  sheetFieldEdits,
} from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
import { CHAT_BINDING_DOC_KIND, CompendiumStoreError, LOREBOOK_MANAGER_PACKAGE_ID } from "./compendiums-store.js";
import { backgroundModelSignal, listLoresmithRuns, sameName, settledMessages, visibleMessages } from "./loresmith.js";
import { getLorebookManagerRuntime, type LorebookManagerMessageRecord } from "./package-runtime.js";
import { comparableFact, createProposal, fillContentHash, listProposals, mergeNewFacts } from "./proposals-store.js";
import { groundedSheetValue, NO_WORD_GAPS, recordRun, scribeSheetFields, summaryText } from "./scribe-weaver.js";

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
const MAX_KEYS_ADDED = 2;
const LEFT_OUT_SHOWN = 4;
const MAX_KEYS_TOTAL = 12;
const VAGUE_VALUE = /^(?:unknown|none|n\/a|unspecified|unstated|-|—|\?)$/iu;
const INSTRUCTIONS_CHARS = 1_200;
const DRAFT_CHARS = 8_000;
const MAX_PICKED_REFERENCES = 12;
/** The entry's neighbours read without being picked: id links first, then mentions. */
const MAX_AUTO_REFERENCES = 20;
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
  /** Its sheet lines; empty = a free-text entry, rewritten whole. */
  template: readonly string[];
  /** Create & fill: the entry doesn't exist yet; its text is the user's draft. */
  isNew?: boolean;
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

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const cleanText = (value: unknown, max: number): string =>
  typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, max) : "";
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * A card's or persona's text for a fill, from an allowlist only: name, description, personality, scenario and the
 * appearance/backstory extensions (V1 or V2 `data.data`), or a persona's description and appearance. System prompts,
 * post-history instructions, creator notes, embedded lorebooks, greetings and example messages never reach the model.
 */
export function cardSourceText(rawData: unknown, kind: "char" | "persona"): string {
  // The Engine returns a card fetched by id with its data still as JSON text.
  let parsed = rawData;
  if (typeof rawData === "string") {
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return "";
    }
  }
  const top = asRecord(parsed);
  const inner = asRecord(top.data);
  const source = kind === "char" && Object.keys(inner).length > 0 ? inner : top;
  const pick = (field: string) => str(source[field]);
  const extensions = asRecord(source.extensions);
  const fields: Array<[string, string]> =
    kind === "char"
      ? [
          ["Name", pick("name")],
          ["Description", pick("description")],
          ["Personality", pick("personality")],
          ["Scenario", pick("scenario")],
          ["Appearance", str(extensions.appearance)],
          ["Backstory", str(extensions.backstory)],
        ]
      : [
          ["Name", pick("name")],
          ["Description", pick("description")],
          ["Appearance", pick("appearance")],
        ];
  const lines = fields
    .filter(([, value]) => value)
    .map(([label, value]) => `${label}: ${value.slice(0, CARD_FIELD_CHARS)}`);
  // A card with nothing but a name says nothing a fill can use.
  return lines.some((line) => !line.startsWith("Name: ")) ? lines.join("\n") : "";
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** The entry's name and keys as whole words; a term in a script without word gaps (CJK, Thai) matches anywhere. */
export function mentionMatcher(terms: readonly string[]): (text: string) => boolean {
  const unique = [
    ...new Set(terms.map((term) => term.trim()).filter((term) => term.length >= 2 || NO_WORD_GAPS.test(term))),
  ];
  const gapless = unique.filter((term) => NO_WORD_GAPS.test(term)).map((term) => term.toLowerCase());
  const spaced = unique.filter((term) => !NO_WORD_GAPS.test(term));
  const pattern =
    spaced.length > 0
      ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${spaced.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}])`, "iu")
      : null;
  return (text) => {
    if (pattern?.test(text)) return true;
    const lower = text.toLowerCase();
    return gapless.some((term) => lower.includes(term));
  };
}

const messageText = (message: LorebookManagerMessageRecord) =>
  (message.agentContent ?? message.content ?? "").trim().slice(0, MESSAGE_CHARS);

/**
 * The messages that mention the entry, each followed by the one before it, newest first until the budget is spent, shown
 * in chat order.
 */
export function chatExcerpt(
  messages: readonly LorebookManagerMessageRecord[],
  mentions: (text: string) => boolean,
  budget = CHAT_CHARS,
): { text: string; mentionCount: number } {
  const hits: number[] = [];
  messages.forEach((message, index) => {
    if (mentions(messageText(message))) hits.push(index);
  });
  const picked = new Set<number>();
  let used = 0;
  outer: for (const index of [...hits].reverse()) {
    for (const at of [index, index - 1]) {
      if (at < 0 || picked.has(at)) continue;
      const length = messageText(messages[at]!).length;
      if (used + length > budget && picked.size > 0) {
        if (at === index) break outer;
        continue;
      }
      picked.add(at);
      used += length;
    }
  }
  const text = [...picked]
    .sort((a, b) => a - b)
    .map((at) => `${messages[at]!.role === "user" ? "User" : "Assistant"}: ${messageText(messages[at]!)}`)
    .join("\n\n");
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
 * "Did you mean …?" for a Create & fill: entries of the Compendium, cards, personas and waiting creates whose name (or a
 * key) is the typed name or contains it as whole words (Loresmith's same-name rule). Notes only, never a block (Ylli,
 * 2026-12-02: "Hound Dog" must not be refused because of "Ryo Inui: Hound Dog").
 */
async function createSimilar(ctx: FillContext, create: LmFillCreate): Promise<string[]> {
  const books = new Set(ctx.compendium.lorebookIds);
  const terms = [create.name, ...create.keys];
  const notes: string[] = [];
  for (const node of ctx.payload.nodes) {
    if (notes.length >= MAX_SIMILAR) break;
    if (node.nodeType === "lore") {
      if (!books.has(node.lorebookId)) continue;
      if (
        sameName(node.name, create.name) ||
        // A key only when it is the whole name: a shared family name ("Ashido") is no "did you mean".
        node.keys.some((key) => comparableFact(key) === comparableFact(create.name)) ||
        terms.some((term) => sameName(term, node.name))
      ) {
        notes.push(`“${node.name.trim()}” in ${node.lorebookName}`);
      }
    } else if (
      (node.nodeType === "character" || node.nodeType === "persona") &&
      terms.some((term) => sameName(node.name, term))
    ) {
      notes.push(`“${node.name.trim()}”, a ${node.nodeType === "persona" ? "persona" : "card"}`);
    }
  }
  if (notes.length < MAX_SIMILAR) {
    const waiting = (await listProposals(getLorebookManagerRuntime().persistence.documents, "pending")).filter(
      (proposal) =>
        proposal.kind === "create_entry" &&
        books.has(proposal.lorebookId) &&
        (terms.some((term) => sameName(proposal.entryName, term)) ||
          (Array.isArray(proposal.patch.keys) ? proposal.patch.keys : []).some(
            (key) => typeof key === "string" && comparableFact(key) === comparableFact(create.name),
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
  picked: 4,
};

/**
 * The references a fill reads: the entry's neighbours in the graph, as the Graph draws them (id links and mentions,
 * both ways; Node tools' neighbours are the same edges), then the picked ones. A new entry isn't in the graph yet, so
 * its mentions are found with the graph's own terms from its name, draft and summary. Mentions in the instructions
 * count too. The entry's own card or persona is never one (the Card source owns it and its off switch); disabled
 * entries are only read when picked; removed ones aren't read at all.
 * Id links go to the model as `<linked>` lines ("Mina sibling of Tommy: …"), the rest as `<references>`.
 */
function fillReferences(
  ctx: FillContext,
  options: LmFillOptions,
  instructions: string,
): { list: LmFillReference[]; linkedText: string; linkedCount: number; text: string } {
  const { payload, root } = ctx;
  const books = new Set(ctx.compendium.lorebookIds);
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
  const auto = [...found.values()]
    .sort((a, b) => RELATION_ORDER[a.relation] - RELATION_ORDER[b.relation])
    .slice(0, MAX_AUTO_REFERENCES);
  const kept = new Set(auto.map((item) => item.node.ref));
  const picked: Array<LmEntryNode | LmEntityNode> = [];
  for (const ref of options.references ?? []) {
    const node = byRef.get(ref);
    if (readable(node) && !kept.has(ref) && !picked.includes(node)) picked.push(node);
  }

  const describe = (
    node: LmEntryNode | LmEntityNode,
    relation: LmFillReferenceRelation,
    links: string[],
  ): LmFillReference => ({
    ref: node.ref,
    name: node.name,
    kind: node.nodeType === "lore" ? "lore" : node.nodeType === "persona" ? "persona" : "character",
    detail: node.nodeType === "lore" ? node.lorebookName : node.nodeType === "persona" ? "persona" : "card",
    auto: relation !== "picked",
    relation,
    relationLabels: links,
    family: node.family,
    summary: nodeSummary(node, REFERENCE_LIST_SUMMARY_CHARS),
  });
  const list = [
    ...auto.map((item) => describe(item.node, item.relation, item.links)),
    ...picked.map((node) => describe(node, "picked", [])),
  ];
  const linked = linkLines.filter((item) => kept.has(item.ref)).map((item) => item.line);
  const text = [...auto.filter((item) => item.links.length === 0).map((item) => item.node), ...picked]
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
  };
}

/** The Compendium's enabled always-on entries, as background for a fill: a line each, capped. */
function worldText(ctx: FillContext): string {
  const books = new Set(ctx.compendium.lorebookIds);
  const lines: string[] = [];
  let used = 0;
  for (const node of ctx.payload.nodes) {
    if (lines.length >= MAX_WORLD_LINES) break;
    if (node.nodeType !== "lore" || !books.has(node.lorebookId) || !node.constant || !node.enabled) continue;
    if (node.ref === ctx.root.ref) continue;
    const line = `- ${oneLine(node.name)}: ${nodeSummary(node, WORLD_LINE_CHARS)}`;
    if (used + line.length > WORLD_CHARS) break;
    lines.push(line);
    used += line.length;
  }
  return lines.join("\n");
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

/** Template lines with no value yet (absent, or "Age:" left blank). */
export function fillMissingFields(content: string, template: readonly string[]): string[] {
  const present = new Set(
    parseSheetLines(content)
      .filter((line) => isPopulatedSheetValue(line.value))
      .map((line) => line.field.toLowerCase()),
  );
  return template.filter((field) => !present.has(field.toLowerCase()));
}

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

  // Waiting suggestions for this entry are laid over its text, so the model doesn't suggest them twice.
  const waitingCards = (await listProposals(runtime.persistence.documents, "pending")).filter(
    (proposal) => proposal.kind === "update_entry" && proposal.targetEntryId === root.id,
  );
  let overlay = root.content;
  let overlayDescription = root.description;
  const overlayKeys = [...root.keys];
  // Oldest first (the store lists newest first), so the latest waiting value wins.
  for (const card of [...waitingCards].reverse()) {
    if (typeof card.patch.content === "string") overlay = card.patch.content;
    const facts = Array.isArray(card.patch.newFacts)
      ? card.patch.newFacts.filter((fact): fact is string => typeof fact === "string")
      : [];
    overlay = mergeNewFacts(overlay, facts);
    const edits = normalizeFieldEdits(card.patch.fieldEdits);
    if (edits.length > 0) overlay = applyFieldEdits(overlay, edits);
    if (typeof card.patch.description === "string" && card.patch.description.trim()) {
      overlayDescription = card.patch.description;
    }
    for (const key of Array.isArray(card.patch.addKeys) ? card.patch.addKeys : []) {
      if (
        typeof key === "string" &&
        key.trim() &&
        !overlayKeys.some((known) => comparableFact(known) === comparableFact(key))
      ) {
        overlayKeys.push(key.trim());
      }
    }
  }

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
    const excerpt = chatExcerpt(messages, mentionMatcher([root.name, ...root.keys]));
    chat = excerpt.text;
    mentionCount = excerpt.mentionCount;
  }

  const references = fillReferences(ctx, options, instructions);
  const linked = { text: references.linkedText, count: references.linkedCount };
  const world = worldText(ctx);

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
        ? "The model may add what it already knows about this name, e.g. a canon character or a real place. It can be wrong; the sources above win"
        : "Off",
    },
  ];
  const selected = sources.filter((source) => source.selected);
  // A draft counts once it says something: "Fill character sheet"'s blank lines ("Age:") alone don't.
  const hasInput =
    instructions !== "" || references.list.length > 0 || (Boolean(ctx.create) && draftSaysSomething(root.content));
  const blocked =
    !options.model && !hasInput && selected.every((source) => source.empty)
      ? ctx.create
        ? "Nothing to fill from: say what it should be in Instructions, add a reference or a draft, pick a chat that mentions it, or let the model add details"
        : `Nothing to fill from: ${selected.map((source) => source.detail).join("; ")}; or write Instructions`
      : null;
  const missingFields = fillMissingFields(overlay, template);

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
      similar,
    },
    subject: {
      name: root.name,
      content: overlay,
      description: summaryText(overlayDescription),
      keys: overlayKeys,
      template,
      ...(ctx.create ? { isNew: true } : {}),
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
  const missing = fillMissingFields(subject.content, subject.template);
  const content =
    subject.content.length > ENTRY_CHARS ? `${subject.content.slice(0, ENTRY_CHARS)}…` : subject.content.trim();
  const entry = [
    `name: ${subject.name}`,
    `description: ${subject.description || "(none)"}`,
    `keys: ${subject.keys.join(", ") || "(none)"}`,
    prose ? "free text: yes" : `sheet lines: ${subject.template.join(", ")}`,
    ...(prose ? [] : [`missing sheet lines: ${missing.join(", ") || "(none)"}`]),
    `replace filled lines: ${replaceFilled ? "yes" : "no"}`,
    ...(subject.isNew ? ["new entry: yes"] : []),
    subject.isNew ? "text (the user's draft):" : "text:",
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
        ? "allowed: prefer the sources above; leave a field out rather than guess"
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
    const shown = new Map<string, string>();
    for (const line of parseSheetLines(subject.content)) {
      if (!shown.has(line.field.toLowerCase())) shown.set(line.field.toLowerCase(), line.value);
    }
    const order = new Map(subject.template.map((field, index) => [field.toLowerCase(), index] as const));
    const rank = (field: string) => order.get(field.toLowerCase()) ?? subject.template.length;
    const fieldEdits = sheetFieldEdits(input.storedContent, subject.template, answer.fields)
      .filter((edit) => {
        const filled = isPopulatedSheetValue(edit.from);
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

  const description = cleanText(answer.description, DESCRIPTION_CHARS);
  const currentDescription = summaryText(input.storedDescription);
  if (
    description &&
    (!currentDescription || replaceFilled) &&
    comparableFact(description) !== comparableFact(currentDescription) &&
    comparableFact(description) !== comparableFact(subject.description)
  ) {
    patch.description = description;
  }

  const known = new Set(subject.keys.map(comparableFact));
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

function parseAnswer(raw: string): Record<string, unknown> | null {
  const json = getLorebookManagerRuntime().json;
  try {
    const parsed: unknown = json ? json.parseJsonish(raw) : JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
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
    answer = completion.content ? parseAnswer(completion.content) : null;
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
