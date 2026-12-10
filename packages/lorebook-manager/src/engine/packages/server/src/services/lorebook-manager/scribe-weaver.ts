import { parseModelJson, prependRunRecord, MAX_KEYS_ADDED, MAX_KEYS_TOTAL } from "./writer-helpers.js";
import {
  asRecord,
  cleanText,
  NO_WORD_GAPS,
  summaryText,
} from "../../../../shared/src/features/agents/lorebook-manager/text-helpers.js";
export { summaryText } from "../../../../shared/src/features/agents/lorebook-manager/text-helpers.js";
import {
  isStubRelationships,
  parseEntityRef,
  parseRelationshipValue,
  representedEntityRefs,
  toRelationshipKey,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import {
  buildLinkChange,
  isLateralRelation,
  readLinkChangePatch,
  type LinkChangeEnd,
} from "../../../../shared/src/features/agents/lorebook-manager/link-changes.js";
import {
  composePrompt,
  WEAVER_RELATION_DEFS,
} from "../../../../shared/src/features/agents/lorebook-manager/prompts.js";
import type {
  LmCompendium,
  LmScribeRunRecord,
  LmScribeRunStatus,
  LmEntityNode,
  LmEntryNode,
  LmGraphPayload,
  LmPlacementSettings,
  LmProposal,
  LmScribeProseMode,
  LmNodeToolMode,
  LmLinkChange,
  LmLinkWrite,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { resolveEntryPlacementGroup } from "../../../../shared/src/features/agents/lorebook-manager/placement.js";
import {
  LM_SHEET_LEAD,
  isPopulatedSheetValue,
  isProseOnlyContent,
  missingSheetLines,
  stubSheetFields,
  sheetFieldEdits,
  sheetFields,
  type LmSheetOverrides,
} from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
import { backgroundModelSignal, runInBackgroundQueue } from "./loresmith.js";
import {
  CompendiumStoreError,
  getCompendium,
  listCompendiums,
  LOREBOOK_MANAGER_PACKAGE_ID,
} from "./compendiums-store.js";
import { resolveCompendiumForChat } from "./live-claims.js";
import { getLorebookManagerRuntime, type LorebookManagerDocumentStore } from "./package-runtime.js";
import { createProposal, dismissProposal, listProposals } from "./proposals-store.js";
import { comparableFact } from "../../../../shared/src/features/agents/lorebook-manager/names.js";

import { buildLorebookManagerGraph, buildLorebookManagerGraphPayload } from "./routes.js";
import { similarEntries, type EntryVectorSource } from "./semantic-index.js";
import { getSettings } from "./settings-store.js";
import { resolveCompendiumSettings } from "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js";

// ── Scribe & Weaver (Tidy entries): two model calls per batch fill in what an entry is missing. ──
// Call 1 (Scribe) suggests a summary and a tag where an entry has none, keyword fixes (a needed alias, a too-broad
// key out) and "always on" off where it doesn't belong. Call 2 (Weaver) suggests specific links to the entries and
// cards its text mentions or its meaning is close to, each shown with its summary. Everything goes to Review, one
// suggestion per entry. An entry counts as tidied once the model has seen it with its current name and content; editing
// either (an applied Loresmith fact, a hand edit) queues it again.

const CONTENT_CHARS = 1_500;
const MAX_LINK_TARGETS = 12;
// Enough ids for the largest batch (50) with every entry's full list (12 mentions + 4 by meaning).
const MAX_TARGETS = 800;
const DESCRIPTION_CHARS = 240;
/** The Weaver links call reads a shorter text: the summary carries most of it. */
const LINKS_CONTENT_CHARS = 800;
/** Node tools: the stored links listed under an entry for the Weaver to correct (R1 Part 2). */
const MAX_STORED_LINKS = 40;
const TARGET_SUMMARY_CHARS = 160;
/** Extra link targets from the meaning index, on top of what the text names. */
const MAX_SIMILAR_TARGETS = 4;
/** Calibrated entry-to-entry similarity a meaning target needs (0 = the model's unrelated-text floor). */
// Calibrated true neighbors score ~0.45-0.75 (median unrelated entry ~0.18).
const SIMILAR_MIN = 0.35;
/** The "also a key of N other entries" note starts at 2 others: one other is often a namesake. */
const KEY_SHARED_NOTE_FROM = 2;
const TAG_CHARS = 40;
const MAX_RECORDED_RUNS = 20;

export const SCRIBE_RUN_DOC_KIND = "scribe_run";
export const SCRIBE_STATE_DOC_KIND = "scribe_state";

const WEAVER_RELATIONS = WEAVER_RELATION_DEFS.map((relation) => relation.value);
/** Both-ways relations read the same either way round, so the answering entry keeps the link. */
const SYMMETRIC_WEAVER_RELATIONS = new Set(
  WEAVER_RELATION_DEFS.filter((relation) => relation.bucket === "lateral").map((relation) => relation.value),
);
/**
 * Relations that form a ladder: a link goes to the closest rung, never one the entry already reaches through it. Not
 * `member_of`: a guard may be a member of the Watch and of the Order it answers to (R1 slice 6).
 */
const LADDER_RELATIONS = new Set(["is_a", "located_in"]);
/** Tries for a summary before an entry is left as it is, so a model that keeps skipping one can't hold the queue. */
const MAX_SUMMARY_TRIES = 2;
const FIELD_STOPWORDS = new Set("a an the of and or in on at to for with by from is was".split(" "));

/** A sheet fill must use the entry's own words, with every number accounted for. */
export function groundedSheetValue(value: string, content: string): boolean {
  const normalize = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const normalized = normalize(value).trim();
  if (/^(?:unknown|none|n\/a|unspecified|unstated|-|—)$/u.test(normalized)) return false;
  const source = normalize(content);
  if (NO_WORD_GAPS.test(value)) {
    return Boolean(normalized) && source.replace(/\s/gu, "").includes(normalized.replace(/\s/gu, ""));
  }
  const tokens = (normalized.match(/[\p{L}\p{N}]+/gu) ?? []).filter((token) => !FIELD_STOPWORDS.has(token));
  const known = new Set(source.match(/[\p{L}\p{N}]+/gu) ?? []);
  return (
    tokens.length > 0 &&
    tokens.every((token) => !/\p{N}/u.test(token) || known.has(token)) &&
    tokens.filter((token) => known.has(token)).length * 3 >= tokens.length * 2
  );
}
const AFTER_LORESMITH_WAIT_MS = 20_000;
/** A steady stream of Applies can't hold the run back longer than this after the first one. */
const AFTER_LORESMITH_MAX_WAITS = 3;

const stateDocId = (compendiumId: string) => `scribe_state:${compendiumId}`;
const runDocId = (compendiumId: string) => `scribe_run:${compendiumId}`;

const PLACEHOLDER_TITLE_RE = /^(?:(?:entry|untitled|item|note|lore|character|npc|location)\s*#?\d+|new entry)$/iu;
const SPARSE_CONTENT_MIN_CHARS = 20;
const TARGET_EXCERPT_CHARS = 120;

export function isPlaceholderEntryTitle(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && PLACEHOLDER_TITLE_RE.test(trimmed);
}

/**
 * Bumped when Scribe & Weaver's rules change enough to look again: every entry is untidied once (5: grounded sheet
 * fills, only for entries with missing sheet lines; prose families and complete sheets stay at 4; 6: the same for
 * card-linked entries, now full character sheets instead of state-only; 7: placeholder entry titles queued once for
 * rename suggestions). Costs nothing until Tidy entries runs.
 */
const SCRIBE_RULES_VERSION = 4;

type ScribeEntry = Pick<LmEntryNode, "name" | "content"> &
  Partial<Pick<LmEntryNode, "id" | "tag" | "outletName" | "position" | "family" | "inferredFamily" | "relationships">>;

export function scribeSheetFields(
  entry: ScribeEntry,
  sheets?: LmSheetOverrides,
  placement?: LmPlacementSettings,
): readonly string[] {
  if (isStubRelationships(entry.relationships ?? {})) return stubSheetFields(sheets);
  if (placement && typeof entry.id === "string" && typeof entry.family === "string") {
    const group = resolveEntryPlacementGroup(entry as LmEntryNode, placement);
    return sheetFields(group.id, sheets);
  }
  return sheetFields(entry.inferredFamily ?? entry.family, sheets);
}
function scribeMissingFields(
  entry: ScribeEntry,
  sheets?: LmSheetOverrides,
  placement?: LmPlacementSettings,
  proseMode: LmScribeProseMode = "keep_prose",
): string[] {
  if (!entry.content.trim()) return [];
  const template = scribeSheetFields(entry, sheets, placement);
  if (template.length === 0) return [];
  if (isProseOnlyContent(entry.content)) {
    return proseMode === "convert_to_sheet" ? [...template] : [];
  }
  return missingSheetLines(entry.content, template);
}

/** What the model read of an entry: its name and content, under these rules. A change to either untidies it again. */
export function scribeHash(
  entry: ScribeEntry,
  sheets?: LmSheetOverrides,
  placement?: LmPlacementSettings,
  proseMode: LmScribeProseMode = "keep_prose",
): string {
  const missingFields = scribeMissingFields(entry, sheets, placement, proseMode);
  const missing = missingFields.length > 0;
  const linked = isStubRelationships(entry.relationships ?? {});
  const converting = proseMode === "convert_to_sheet" && isProseOnlyContent(entry.content);
  const version = isPlaceholderEntryTitle(entry.name) ? 7 : missing ? (linked ? 6 : 5) : SCRIBE_RULES_VERSION;
  const text = `${version}${converting ? ":convert" : ""}\n${entry.name}\n${entry.content}${
    missing
      ? `\n${missingFields
          .map((field) => field.toLowerCase())
          .sort()
          .join("\n")}`
      : ""
  }`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

interface ScribeState {
  tidied: Record<string, string>;
  /**
   * Runs that looked at an entry without tidying it (no summary, or left out of the answer), with what they read: an
   * edit starts the count over.
   */
  attempts: Record<string, { hash: string; count: number }>;
}

/** Tries for the entry as it is now. */
function triesOf(
  state: ScribeState,
  entry: LmEntryNode,
  sheets?: LmSheetOverrides,
  placement?: LmPlacementSettings,
  proseMode: LmScribeProseMode = "keep_prose",
): number {
  const attempt = state.attempts[entry.id];
  return attempt && attempt.hash === scribeHash(entry, sheets, placement, proseMode) ? attempt.count : 0;
}

/** The state with these entries untidied and their tries cleared (Redo, before its run is recorded). */
function withoutEntries(state: ScribeState, ids: readonly string[]): ScribeState {
  const tidied = { ...state.tidied };
  const attempts = { ...state.attempts };
  for (const id of ids) {
    delete tidied[id];
    delete attempts[id];
  }
  return { tidied, attempts };
}

async function readState(
  documents: LorebookManagerDocumentStore,
  compendiumId: string,
): Promise<{ state: ScribeState; revision: number | null }> {
  const doc = await documents.getById(LOREBOOK_MANAGER_PACKAGE_ID, stateDocId(compendiumId));
  const data = (doc?.data ?? {}) as { tidied?: unknown; attempts?: unknown };
  const tidied: Record<string, string> = {};
  const attempts: ScribeState["attempts"] = {};
  if (data.tidied && typeof data.tidied === "object" && !Array.isArray(data.tidied)) {
    for (const [id, hash] of Object.entries(data.tidied as Record<string, unknown>)) {
      if (typeof hash === "string") tidied[id] = hash;
    }
  }
  if (data.attempts && typeof data.attempts === "object" && !Array.isArray(data.attempts)) {
    for (const [id, raw] of Object.entries(data.attempts as Record<string, unknown>)) {
      const attempt = (raw ?? {}) as { hash?: unknown; count?: unknown };
      if (typeof attempt.hash === "string" && typeof attempt.count === "number" && attempt.count > 0) {
        attempts[id] = { hash: attempt.hash, count: attempt.count };
      }
    }
  }
  return { state: { tidied, attempts }, revision: doc ? doc.revision : null };
}

/**
 * Untidied entries start over; tidied ones are marked with what the model read; tried ones count a try. Applied to the
 * state as stored, again on a revision conflict, so a write never silently drops another one.
 */
async function saveScribeState(
  documents: LorebookManagerDocumentStore,
  compendiumId: string,
  change: {
    tidied?: readonly LmEntryNode[];
    tried?: readonly LmEntryNode[];
    untidy?: readonly string[];
    reset?: boolean;
    advance?: { entryId: string; from: string; to: string };
  },
  sheets?: LmSheetOverrides,
  placement?: LmPlacementSettings,
  proseMode: LmScribeProseMode = "keep_prose",
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { state: stored, revision } = await readState(documents, compendiumId);
    const state: ScribeState = change.reset
      ? { tidied: {}, attempts: {} }
      : withoutEntries(stored, change.untidy ?? []);
    if (change.advance) {
      const { entryId, from, to } = change.advance;
      if (state.tidied[entryId] !== from) return;
      state.tidied[entryId] = to;
    }
    for (const entry of change.tidied ?? []) {
      state.tidied[entry.id] = scribeHash(entry, sheets, placement, proseMode);
      delete state.attempts[entry.id];
    }
    for (const entry of change.tried ?? []) {
      state.attempts[entry.id] = {
        hash: scribeHash(entry, sheets, placement, proseMode),
        count: triesOf(state, entry, sheets, placement, proseMode) + 1,
      };
    }
    const now = new Date().toISOString();
    const data = { compendiumId, tidied: state.tidied, attempts: state.attempts };
    if (revision === null) {
      await documents.create({
        id: stateDocId(compendiumId),
        packageId: LOREBOOK_MANAGER_PACKAGE_ID,
        kind: SCRIBE_STATE_DOC_KIND,
        name: `Scribe state for Compendium ${compendiumId}`,
        description: "",
        data,
        createdAt: now,
        updatedAt: now,
      });
      return;
    }
    const updated = await documents.update({
      id: stateDocId(compendiumId),
      packageId: LOREBOOK_MANAGER_PACKAGE_ID,
      expectedRevision: revision,
      name: `Scribe state for Compendium ${compendiumId}`,
      description: "",
      data,
      updatedAt: now,
    });
    if (updated) return;
  }
  if (change.reset) throw new CompendiumStoreError("Scribe state kept changing; try again", 409);
  getLorebookManagerRuntime().logger.warn(
    "[lorebook-manager] Scribe state for %s kept changing; not saved",
    compendiumId,
  );
}

export async function resetScribeState(compendiumId: string): Promise<{ cleared: number }> {
  const documents = getLorebookManagerRuntime().persistence.documents;
  const { state } = await readState(documents, compendiumId);
  const cleared = new Set([...Object.keys(state.tidied), ...Object.keys(state.attempts)]).size;
  if (cleared > 0) await saveScribeState(documents, compendiumId, { reset: true });
  return { cleared };
}

export async function recordRun(documents: LorebookManagerDocumentStore, record: LmScribeRunRecord): Promise<void> {
  // Best effort, like the retrieval runs: a failed Activity write never changes the run's outcome.
  try {
    await prependRunRecord(
      documents,
      {
        id: runDocId(record.compendiumId),
        kind: SCRIBE_RUN_DOC_KIND,
        name: `Compendium ${record.compendiumId} Scribe & Weaver runs`,
        owner: { compendiumId: record.compendiumId },
      },
      record,
      MAX_RECORDED_RUNS,
    );
  } catch (error) {
    getLorebookManagerRuntime().logger.warn("[lorebook-manager] Could not record a run: %s", error);
  }
}

export async function listScribeRuns(): Promise<LmScribeRunRecord[]> {
  const documents = getLorebookManagerRuntime().persistence.documents;
  const docs = await documents.list(LOREBOOK_MANAGER_PACKAGE_ID, SCRIBE_RUN_DOC_KIND);
  return docs
    .flatMap((doc) => {
      const runs = (doc.data as { runs?: unknown } | undefined)?.runs;
      return Array.isArray(runs) ? (runs as LmScribeRunRecord[]) : [];
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}

// ── Selection ──

export async function compendiumGraph(
  compendium: LmCompendium,
  withMentions: boolean,
  vectorSources?: EntryVectorSource[],
): Promise<LmGraphPayload> {
  return (await compendiumGraphParts(compendium, withMentions, vectorSources)).payload;
}

/** The Compendium's graph plus the cards' scan text, for a caller that scans one entry's mentions itself. */
export async function compendiumGraphParts(
  compendium: LmCompendium,
  withMentions: boolean,
  vectorSources?: EntryVectorSource[],
): Promise<{ payload: LmGraphPayload; scanTextByRef: ReadonlyMap<string, string> }> {
  return buildLorebookManagerGraph({
    lorebookIds: new Set(compendium.lorebookIds),
    characterIds: new Set(compendium.characterIds),
    personaIds: new Set(compendium.personaIds),
    onlyRequested: true,
    skipMentions: !withMentions,
    ...(vectorSources ? { vectorSources } : {}),
  });
}

/** The entry's gaps first (no summary, no tag, few keys), then book order. */
function gapScore(entry: LmEntryNode): number {
  return (summaryText(entry.description) ? 0 : 4) + (entry.tag.trim() ? 0 : 2) + (entry.keys.length < 2 ? 1 : 0);
}

/**
 * Entries Scribe & Weaver may still tidy: unlocked, changed since it last looked, no Scribe & Weaver suggestion
 * waiting. Entries already tried come last, so a model that keeps skipping one summary can't hold the rest back.
 */
function untidied(
  payload: LmGraphPayload,
  compendium: LmCompendium,
  state: ScribeState,
  pending: readonly LmProposal[],
  sheets?: LmSheetOverrides,
  placement?: LmPlacementSettings,
  proseMode: LmScribeProseMode = "keep_prose",
): LmEntryNode[] {
  const books = new Set(compendium.lorebookIds);
  const waiting = new Set(
    pending
      .filter((proposal) => proposal.source === "scribe_weaver" && proposal.kind === "update_entry")
      .map((proposal) => proposal.targetEntryId),
  );
  const tries = (entry: LmEntryNode) => triesOf(state, entry, sheets, placement, proseMode);
  return payload.nodes
    .filter((node): node is LmEntryNode => node.nodeType === "lore" && books.has(node.lorebookId))
    .filter(
      (entry) =>
        !entry.locked &&
        !waiting.has(entry.id) &&
        state.tidied[entry.id] !== scribeHash(entry, sheets, placement, proseMode),
    )
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => tries(a.entry) - tries(b.entry) || gapScore(b.entry) - gapScore(a.entry) || a.index - b.index)
    .map((item) => item.entry);
}

/** How many entries Scribe & Weaver would still look at in this Compendium. */
export async function countUntidied(compendiumId: string): Promise<number> {
  const documents = getLorebookManagerRuntime().persistence.documents;
  const compendium = await getCompendium(documents, compendiumId);
  if (!compendium || compendium.lorebookIds.length === 0) return 0;
  const [payload, { state }, pending, defaults] = await Promise.all([
    compendiumGraph(compendium, false),
    readState(documents, compendiumId),
    listProposals(documents, "pending"),
    getSettings(documents),
  ]);
  const settings = resolveCompendiumSettings(defaults, compendium.overrides);
  return untidied(payload, compendium, state, pending, settings.sheets, settings.placement, settings.scribe.proseMode)
    .length;
}

/**
 * The Graph's "Not tidied" marker: entries of these books that Scribe & Weaver has not seen as they are now.
 * Locked entries and entries with a Scribe & Weaver suggestion waiting in Review aren't listed.
 */
export async function untidiedEntryIds(lorebookIds: readonly string[], compendiumId?: string): Promise<string[]> {
  if (lorebookIds.length === 0) return [];
  const documents = getLorebookManagerRuntime().persistence.documents;
  if (compendiumId) {
    const compendium = await getCompendium(documents, compendiumId);
    if (!compendium) return [];
    const [payload, { state }, pending, defaults] = await Promise.all([
      compendiumGraph(compendium, false),
      readState(documents, compendiumId),
      listProposals(documents, "pending"),
      getSettings(documents),
    ]);
    const settings = resolveCompendiumSettings(defaults, compendium.overrides);
    const books = new Set(lorebookIds);
    return untidied(payload, compendium, state, pending, settings.sheets, settings.placement, settings.scribe.proseMode)
      .filter((entry) => books.has(entry.lorebookId))
      .map((entry) => entry.id);
  }
  const [payload, stateDocs, pending, settings] = await Promise.all([
    buildLorebookManagerGraphPayload({ lorebookIds: new Set(lorebookIds), onlyRequested: true, skipMentions: true }),
    documents.list(LOREBOOK_MANAGER_PACKAGE_ID, SCRIBE_STATE_DOC_KIND),
    listProposals(documents, "pending"),
    getSettings(documents),
  ]);
  const waiting = new Set(
    pending
      .filter((proposal) => proposal.source === "scribe_weaver" && proposal.kind === "update_entry")
      .map((proposal) => proposal.targetEntryId),
  );
  const tidiedAs = new Map<string, Set<string>>();
  for (const doc of stateDocs) {
    const rawMap = (doc.data as { tidied?: unknown } | undefined)?.tidied;
    if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) continue;
    for (const [id, hash] of Object.entries(rawMap as Record<string, unknown>)) {
      if (typeof hash !== "string") continue;
      let hashes = tidiedAs.get(id);
      if (!hashes) tidiedAs.set(id, (hashes = new Set()));
      hashes.add(hash);
    }
  }
  const books = new Set(lorebookIds);
  return payload.nodes
    .filter((node): node is LmEntryNode => node.nodeType === "lore" && books.has(node.lorebookId))
    .filter(
      (entry) =>
        !entry.locked &&
        !waiting.has(entry.id) &&
        !tidiedAs.get(entry.id)?.has(scribeHash(entry, settings.sheets, settings.placement, settings.scribe.proseMode)),
    )
    .map((entry) => entry.id);
}

// ── The prompts (their text is in shared prompts.ts; Settings → Prompts can edit the instructions) ──

/** The built-in prompts as sent. */
export const SCRIBE_SYSTEM = composePrompt("scribe");
export const WEAVER_SYSTEM = composePrompt("weaver");

function displayName(node: LmEntryNode | LmEntityNode, renamedName?: string): string {
  if (node.nodeType === "lore") return renamedName ?? node.name;
  return `${node.name} (${node.nodeType === "persona" ? "persona" : "card"})`;
}

/** A link's story relation: a "needs" gate is none, and "located_in, needs" is located_in. */
const storyRelation = (raw: unknown): string | null => parseRelationshipValue(String(raw)).relation;

/** The entry's links as the prompt shows them; related_to and bare gates stay out, so the model doesn't copy them. */
function shownLinks(entry: LmEntryNode, nameOf: (ref: string) => string): string {
  return Object.entries(entry.relationships)
    .flatMap(([target, raw]) => {
      const relation = storyRelation(raw);
      return relation && relation !== "related_to" ? [`${relation} ${nameOf(target)}`] : [];
    })
    .join(", ");
}

export function scribeUserPrompt(
  batch: readonly LmEntryNode[],
  nameOf: (ref: string) => string,
  /** How many entries in the Compendium have each key (compared loosely): a shared common word is a broad one. */
  keyUse: ReadonlyMap<string, number> = new Map(),
  sheets?: LmSheetOverrides,
  placement?: LmPlacementSettings,
  proseMode: LmScribeProseMode = "keep_prose",
): string {
  const blocks = batch.map((entry, index) => {
    const missing = scribeMissingFields(entry, sheets, placement, proseMode);
    const converting = proseMode === "convert_to_sheet" && missing.length > 0 && isProseOnlyContent(entry.content);
    const content = entry.content.length > CONTENT_CHARS ? `${entry.content.slice(0, CONTENT_CHARS)}…` : entry.content;
    const keys = entry.keys.map((key) => {
      const others = (keyUse.get(comparableFact(key)) ?? 1) - 1;
      // One other entry sharing a name is common (two clans of one name); from two on it points at a broad word.
      return others >= KEY_SHARED_NOTE_FROM ? `${key} (also a key of ${others} other entries)` : key;
    });
    return [
      `[e${index + 1}] ${entry.name}`,
      ...(isPlaceholderEntryTitle(entry.name) ? ["placeholder title: yes"] : []),
      `summary: ${summaryText(entry.description) || "(none)"}`,
      `tag: ${entry.tag.trim() || "(none)"}`,
      ...(converting ? ["convert prose to sheet: yes"] : []),
      ...(missing.length > 0 ? [`missing sheet lines: ${missing.join(", ")}`] : []),
      `keys: ${keys.join(", ") || "(none)"}`,
      ...(entry.constant ? ["always on: yes"] : []),
      `links: ${shownLinks(entry, nameOf) || "(none)"}`,
      content.trim(),
    ].join("\n");
  });
  return `<entries>\n${blocks.join("\n\n")}\n</entries>`;
}

export interface WeaverLinkTarget {
  shortId: string;
  node: LmEntryNode | LmEntityNode;
}

/**
 * The Weaver links call: each entry with targets, its summary (the one Scribe just suggested where it had none) and a
 * shorter text; each target with its own summary (or a short content excerpt when unsummarized), so the model knows
 * what it would link to.
 */
export function weaverLinksPrompt(
  batch: readonly LmEntryNode[],
  linkTargets: ReadonlyMap<string, readonly WeaverLinkTarget[]>,
  nameOf: (ref: string) => string,
  summaryOf: (node: LmEntryNode | LmEntityNode) => string,
  freshNames?: ReadonlyMap<string, string>,
  draftSummaryIds?: ReadonlySet<string>,
  /** The entries that link to this one, with their relation, so the model doesn't add the same link backwards. */
  linkedFrom?: (entry: LmEntryNode) => string,
  /**
   * Node tools: the entry's stored links both ways, an id on each one the Weaver may correct. They replace the links
   * and linked from lines, and an entry with one to correct is listed without targets too.
   */
  storedLinks?: ReadonlyMap<string, { lines: readonly string[]; correctable: number }>,
): string {
  const blocks = batch.flatMap((entry, index) => {
    const targets = linkTargets.get(entry.ref) ?? [];
    const stored = storedLinks?.get(entry.ref);
    if (targets.length === 0 && !stored?.correctable) return [];
    const content =
      entry.content.length > LINKS_CONTENT_CHARS ? `${entry.content.slice(0, LINKS_CONTENT_CHARS)}…` : entry.content;
    const targetLines = targets.map(({ shortId, node }) => {
      const tag = node.nodeType === "lore" ? node.tag.trim() : "";
      const summary = summaryOf(node);
      const renamed = node.nodeType === "lore" ? freshNames?.get(node.id) : undefined;
      const isDraft = node.nodeType === "lore" && Boolean(draftSummaryIds?.has(node.id));
      let detail = "";
      if (summary) {
        detail = isDraft ? `: (draft summary) ${summary}` : `: ${summary}`;
      } else if (node.nodeType === "lore" && node.content.trim()) {
        const cleanExcerpt = node.content.replace(/\s+/gu, " ").trim();
        const excerpt =
          cleanExcerpt.length > TARGET_EXCERPT_CHARS ? `${cleanExcerpt.slice(0, TARGET_EXCERPT_CHARS)}…` : cleanExcerpt;
        if (excerpt) detail = `: (excerpt) ${excerpt}`;
      }
      return `- ${shortId} ${displayName(node, renamed)}${tag ? ` (${tag})` : ""}${detail}`;
    });
    const entryName = freshNames?.get(entry.id) ?? entry.name;
    return [
      [
        `[e${index + 1}] ${entryName}`,
        `summary: ${summaryOf(entry) || "(none)"}`,
        `tag: ${entry.tag.trim() || "(none)"}`,
        ...(stored
          ? ["stored links:", ...(stored.lines.length > 0 ? stored.lines : ["(none)"])]
          : [`links: ${shownLinks(entry, nameOf) || "(none)"}`, `linked from: ${linkedFrom?.(entry) || "(none)"}`]),
        "targets:",
        ...(targetLines.length > 0 ? targetLines : ["(none)"]),
        content.trim(),
      ].join("\n"),
    ];
  });
  return `<entries>\n${blocks.join("\n\n")}\n</entries>`;
}

/**
 * A link Weaver suggests; `key` is what `entry.relationships` stores, `name` is for Review. `direction: "in"`: the target
 * links to the entry, so Apply saves it on the target (its source).
 */
export interface WeaverLink {
  key: string;
  relation: string;
  name: string;
  direction?: "in";
}

// ── The run ──

export interface ScribeWeaverOutcome {
  status: LmScribeRunStatus;
  run: LmScribeRunRecord | null;
  /** Why nothing ran, when no run was recorded. */
  detail?: string;
}

export interface ScribeWeaverRunOptions {
  /** Only these entries (an applied Loresmith change); otherwise the next batch of untidied ones. */
  entryIds?: readonly string[];
  trigger?: LmScribeRunRecord["trigger"];
  /** The chat whose connection backs up Scribe & Weaver's own (after a Loresmith change). */
  chatId?: string | null;
  signal?: AbortSignal;
  /**
   * Redo: these waiting suggestions are replaced. Their entries count as untidied for this run, and the suggestions are
   * dismissed only once the run is done, so a failed model call loses nothing.
   */
  replacing?: readonly string[];
  /**
   * Recheck batch: allow entries with pending Scribe & Weaver suggestions to join this batch and replace their old card
   * on finish. A Fill entry card was asked for on purpose and stays.
   */
  force?: boolean;
  /**
   * Node tools: the exact entryIds are the source, whether or not they are tidied or already have a suggestion waiting.
   * Every other guard still applies when the batch runs.
   */
  targeted?: boolean;
  /** Node tools' model calls: weaver skips Scribe, duo runs both. */
  mode?: LmNodeToolMode;
  /**
   * Node tools: the entries whose stored links the Weaver is shown for correction (R1 Part 2): the chosen entry, not
   * its neighbours. Left out, every targeted entry's are.
   */
  correctLinksOf?: readonly string[];
}

/**
 * A manual batch: the next entry in gap order, then untidied entries connected to the batch (a mention or a link,
 * either way), so related entries see each other and their fresh summaries in one links call; the next entry in order
 * when nothing connects. Entries tried more often than the first one aren't pulled forward.
 */
export function neighbourhoodBatch(
  ordered: readonly LmEntryNode[],
  payload: LmGraphPayload,
  size: number,
  triesOf: (entry: LmEntryNode) => number,
): LmEntryNode[] {
  if (ordered.length <= size) return [...ordered];
  const neighbours = new Map<string, Set<string>>();
  const connect = (a: string, b: string) => {
    if (a === b) return;
    for (const [from, to] of [
      [a, b],
      [b, a],
    ] as const) {
      let set = neighbours.get(from);
      if (!set) neighbours.set(from, (set = new Set()));
      set.add(to);
    }
  };
  for (const edge of [...payload.mentionEdges, ...payload.explicitEdges]) connect(edge.sourceRef, edge.targetRef);
  const seedTries = triesOf(ordered[0]!);
  const batch: LmEntryNode[] = [];
  const inBatch = new Set<string>();
  while (batch.length < size) {
    const connected = ordered.find(
      (entry) =>
        !inBatch.has(entry.ref) &&
        triesOf(entry) <= seedTries &&
        [...(neighbours.get(entry.ref) ?? [])].some((ref) => inBatch.has(ref)),
    );
    const next = connected ?? ordered.find((entry) => !inBatch.has(entry.ref));
    if (!next) break;
    batch.push(next);
    inBatch.add(next.ref);
  }
  return batch;
}

type ModelAnswer = { ok: true; parsed: Record<string, unknown> } | { ok: false; detail: string; aborted?: boolean };

export async function runScribeWeaver(
  compendiumId: string,
  options: ScribeWeaverRunOptions = {},
): Promise<ScribeWeaverOutcome> {
  // Stopped while it waited in the background queue: nothing runs, nothing is recorded.
  if (options.signal?.aborted) return { status: "failed", run: null };
  const startedAt = Date.now();
  const runtime = getLorebookManagerRuntime();
  const documents = runtime.persistence.documents;
  const trigger = options.trigger ?? "manual";
  const targeted = options.targeted === true;
  const mode: LmNodeToolMode = targeted ? (options.mode ?? "duo") : "duo";
  const weaverOnly = targeted && mode === "weaver";
  const compendium = await getCompendium(documents, compendiumId);
  const base = (status: LmScribeRunStatus, detail?: string): LmScribeRunRecord => ({
    at: new Date().toISOString(),
    compendiumId,
    compendiumName: compendium?.name ?? null,
    status,
    trigger,
    entryCount: 0,
    proposals: 0,
    remaining: 0,
    skipped: [],
    proposalIds: [],
    model: null,
    ms: Date.now() - startedAt,
    ...(targeted ? { tool: mode } : {}),
    ...(detail ? { detail } : {}),
  });
  if (!compendium) return { status: "not_found", run: null };
  const finish = async (run: LmScribeRunRecord): Promise<ScribeWeaverOutcome> => {
    await recordRun(documents, run);
    return { status: run.status, run };
  };
  if (compendium.lorebookIds.length === 0) return finish(base("nothing_to_do", "This Compendium has no lorebooks"));

  const settings = resolveCompendiumSettings(await getSettings(documents), compendium.overrides);
  const scribe = settings.scribe;
  const vectorSources: EntryVectorSource[] = [];
  const [payload, { state: stored }, everyPending] = await Promise.all([
    compendiumGraph(compendium, true, vectorSources),
    readState(documents, compendiumId),
    listProposals(documents, "pending"),
  ]);
  const compendiumBooks = new Set(compendium.lorebookIds);
  const enabledBooks = new Set(payload.lorebooks.filter((book) => book.enabled).map((book) => book.id));
  const forceReplaced =
    options.force && !targeted
      ? everyPending.filter(
          (proposal) =>
            proposal.source === "scribe_weaver" &&
            !proposal.fill &&
            proposal.kind === "update_entry" &&
            proposal.targetEntryId &&
            compendiumBooks.has(proposal.lorebookId),
        )
      : [];
  const replacing = new Set([
    ...(targeted ? [] : (options.replacing ?? [])),
    ...forceReplaced.map((proposal) => proposal.id),
  ]);
  const pending = everyPending.filter((proposal) => !replacing.has(proposal.id));
  // Redo asks again from scratch: its entries are untidied and their tries cleared (saved with the run).
  const redoIds = !targeted && trigger === "redo" ? (options.entryIds ?? []) : [];
  const state = withoutEntries(stored, redoIds);
  const everyUntidied = targeted
    ? []
    : untidied(payload, compendium, state, pending, settings.sheets, settings.placement, scribe.proseMode);
  let candidates = everyUntidied;
  if (targeted) {
    const wanted = new Set(options.entryIds ?? []);
    const order = new Map([...wanted].map((id, index) => [id, index] as const));
    // The selected ids are taken as they are now: unlocked, enabled and still in this Compendium's books.
    candidates = payload.nodes
      .filter(
        (node): node is LmEntryNode =>
          node.nodeType === "lore" &&
          wanted.has(node.id) &&
          compendiumBooks.has(node.lorebookId) &&
          enabledBooks.has(node.lorebookId) &&
          node.enabled &&
          !node.locked,
      )
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  } else if (options.entryIds) {
    const wanted = new Set(options.entryIds);
    candidates = candidates.filter((entry) => wanted.has(entry.id));
  }
  const batch = targeted
    ? candidates
    : options.entryIds
      ? candidates.slice(0, scribe.batchSize)
      : neighbourhoodBatch(candidates, payload, scribe.batchSize, (entry) =>
          triesOf(state, entry, settings.sheets, settings.placement, scribe.proseMode),
        );
  let remainingAfter = targeted
    ? 0
    : trigger === "after_loresmith"
      ? 0
      : Math.max(0, everyUntidied.length - batch.length);
  if (batch.length === 0) {
    // After a Loresmith change there's nothing to say when the entry is already tidy: record only Scribe & Weaver runs with work.
    if (trigger === "after_loresmith") return { status: "nothing_to_do", run: null };
    const books = new Set(compendium.lorebookIds);
    const waiting = pending.filter(
      (proposal) => proposal.source === "scribe_weaver" && books.has(proposal.lorebookId),
    ).length;
    const nothing =
      waiting > 0
        ? `Nothing left to tidy; ${waiting} Scribe & Weaver suggestions wait in Review`
        : "Every entry is tidied";
    return finish(base("nothing_to_do", nothing));
  }
  const languageModels = runtime.languageModels;
  if (!languageModels) return finish(base("unavailable", "This Engine has no language model host"));

  const nodesByRef = new Map(payload.nodes.map((node) => [node.ref, node] as const));
  const nameOf = (raw: string) => {
    const node = nodesByRef.get(parseEntityRef(raw)?.ref ?? raw);
    return node && node.nodeType !== "lorebook" ? node.name : raw;
  };
  // A key several entries share may be a broad one; the prompt says so next to it.
  const ownBooks = new Set(compendium.lorebookIds);
  const keyUse = new Map<string, number>();
  for (const node of payload.nodes) {
    if (node.nodeType !== "lore" || !ownBooks.has(node.lorebookId)) continue;
    for (const key of new Set(node.keys.map(comparableFact))) if (key) keyUse.set(key, (keyUse.get(key) ?? 0) + 1);
  }

  let modelName: string | null = null;
  let model: Awaited<ReturnType<typeof languageModels.resolveForRequest>> | null = null;
  const ask = async (system: string, user: string): Promise<ModelAnswer> => {
    try {
      if (!model) {
        let chatConnectionId: string | null = null;
        if (options.chatId && typeof runtime.persistence.getChat === "function") {
          chatConnectionId = (await runtime.persistence.getChat(options.chatId))?.connectionId ?? null;
        }
        model = await languageModels.resolveForRequest({
          connectionId: scribe.connectionId ?? settings.loresmith.connectionId,
          chatConnectionId,
        });
        modelName = model.model;
      }
      const completion = await model.chatComplete(
        [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        {
          ...(scribe.temperature === null ? {} : { temperature: scribe.temperature }),
          maxTokens: scribe.maxTokens,
          signal: backgroundModelSignal(options.signal),
        },
      );
      if (options.signal?.aborted) return { ok: false, detail: "aborted", aborted: true };
      if (completion.finishReason === "length") {
        return {
          ok: false,
          detail:
            "The model's answer was cut off: raise Max tokens or lower Entries per run in Settings → Scribe & Weaver",
        };
      }
      const parsed = asRecord(completion.content ? parseModelJson(completion.content) : null);
      if (!Array.isArray(parsed.entries)) return { ok: false, detail: "The model's answer wasn't readable" };
      return { ok: true, parsed };
    } catch (error) {
      if (options.signal?.aborted) return { ok: false, detail: "aborted", aborted: true };
      return { ok: false, detail: error instanceof Error ? error.message.slice(0, 200) : String(error) };
    }
  };
  const failed = (detail: string) =>
    finish({
      ...base("failed", detail),
      entryCount: batch.length,
      model: modelName,
      remaining: targeted ? 0 : candidates.length,
    });

  // ── Call 1 (Scribe): summary, tag, keys, always on, placeholder renames. ──
  const tidyAnswer = weaverOnly
    ? null
    : await ask(
        composePrompt("scribe", settings.prompts),
        scribeUserPrompt(batch, nameOf, keyUse, settings.sheets, settings.placement, scribe.proseMode),
      );
  if (tidyAnswer && !tidyAnswer.ok)
    return tidyAnswer.aborted ? { status: "failed", run: null } : failed(tidyAnswer.detail);

  const usedNamesByBook = new Map<string, Set<string>>();
  const takeTitle = (lorebookId: string, title: string) => {
    const fact = comparableFact(title);
    if (!fact) return;
    let names = usedNamesByBook.get(lorebookId);
    if (!names) usedNamesByBook.set(lorebookId, (names = new Set()));
    names.add(fact);
  };
  for (const node of payload.nodes) if (node.nodeType === "lore") takeTitle(node.lorebookId, node.name);
  // A title a waiting card will give is taken too (H2-5.3): a new entry's, or another entry's rename that Apply would
  // still make (the entry exists and has the name the card saw). An entry's own waiting rename isn't: suggesting it
  // again is no collision. Only the cards this run dismisses when it ends don't count.
  const inBatch = new Set(batch.map((entry) => entry.id));
  const dismissedAtEnd = new Set(
    targeted
      ? []
      : [
          ...(options.replacing ?? []),
          ...forceReplaced
            .filter((proposal) => inBatch.has(proposal.targetEntryId ?? ""))
            .map((proposal) => proposal.id),
        ],
  );
  const loreById = new Map(
    payload.nodes.filter((node): node is LmEntryNode => node.nodeType === "lore").map((node) => [node.id, node]),
  );
  /** Book and title → the entries a waiting card renames to it. */
  const waitingRenames = new Map<string, Set<string>>();
  for (const proposal of everyPending) {
    if (dismissedAtEnd.has(proposal.id)) continue;
    if (proposal.kind === "create_entry") takeTitle(proposal.lorebookId, proposal.entryName);
    if (proposal.kind !== "update_entry" || typeof proposal.patch.name !== "string") continue;
    const target = loreById.get(proposal.targetEntryId ?? "");
    const saw = proposal.entryName.trim();
    if (!target || (saw && comparableFact(target.name) !== comparableFact(saw))) continue;
    const fact = comparableFact(proposal.patch.name);
    if (!fact) continue;
    const at = `${proposal.lorebookId}\n${fact}`;
    let holders = waitingRenames.get(at);
    if (!holders) waitingRenames.set(at, (holders = new Set()));
    holders.add(target.id);
  }
  const titleTaken = (entry: LmEntryNode, fact: string) =>
    usedNamesByBook.get(entry.lorebookId)?.has(fact) === true ||
    [...(waitingRenames.get(`${entry.lorebookId}\n${fact}`) ?? [])].some((id) => id !== entry.id);
  const skipped: LmScribeRunRecord["skipped"] = [];
  const byEntryId = new Map<string, LmEntryNode>(batch.map((entry, index) => [`e${index + 1}`, entry]));
  const answered = new Set<string>();
  const tidied: LmEntryNode[] = [];
  const tried: LmEntryNode[] = [];
  const patches = new Map<string, Record<string, unknown>>();
  if (weaverOnly) {
    // Weaver alone: every selected entry is "answered" with an empty patch, so links can be added without Scribe.
    for (const entry of batch) {
      answered.add(entry.id);
      patches.set(entry.id, {});
    }
  }
  const tidyEntries = tidyAnswer ? (tidyAnswer.parsed.entries as unknown[]) : [];
  for (const raw of tidyEntries) {
    const item = asRecord(raw);
    const shortId = cleanText(item.id, 12);
    const entry = byEntryId.get(shortId);
    if (!entry || answered.has(entry.id)) {
      if (!entry) skipped.push({ name: shortId || "?", why: "unknown entry" });
      continue;
    }
    answered.add(entry.id);
    const patch: Record<string, unknown> = {};
    const ownName = comparableFact(entry.name);
    if (isPlaceholderEntryTitle(entry.name) && typeof item.name === "string") {
      const suggestedName = cleanText(item.name, 80);
      const comparableName = comparableFact(suggestedName);
      if (suggestedName && comparableName && comparableName !== ownName && !isPlaceholderEntryTitle(suggestedName)) {
        let bookNames = usedNamesByBook.get(entry.lorebookId);
        if (!bookNames) usedNamesByBook.set(entry.lorebookId, (bookNames = new Set()));
        if (titleTaken(entry, comparableName)) {
          skipped.push({ name: `${entry.name} → ${suggestedName}`, why: "title already used in lorebook" });
        } else {
          bookNames.add(comparableName);
          patch.name = suggestedName;
        }
      }
    }
    const description = cleanText(item.summary, DESCRIPTION_CHARS);
    if (description && !summaryText(entry.description)) patch.description = description;
    const tag = cleanText(item.tag, TAG_CHARS).toLowerCase();
    if (tag && !entry.tag.trim()) patch.tag = tag;
    const missingList = scribeMissingFields(entry, settings.sheets, settings.placement, scribe.proseMode);
    const missingFields = new Set(missingList.map((field) => field.toLowerCase()));
    const convertingProse =
      scribe.proseMode === "convert_to_sheet" && missingList.length > 0 && isProseOnlyContent(entry.content);
    if (missingFields.size > 0) {
      const fieldEdits = sheetFieldEdits(
        entry.content,
        scribeSheetFields(entry, settings.sheets, settings.placement),
        item.fields,
        convertingProse,
      )
        .filter(
          (edit) =>
            missingFields.has(edit.field.toLowerCase()) &&
            (!isPopulatedSheetValue(edit.from) ||
              (convertingProse && edit.field.toLowerCase() === LM_SHEET_LEAD.toLowerCase())),
        )
        .filter((edit) => {
          if (groundedSheetValue(edit.to, entry.content)) return true;
          skipped.push({ name: `${entry.name}'s ${edit.field}`, why: "not in the entry's text" });
          return false;
        })
        .slice(0, 6);
      const hasLead = fieldEdits.some((edit) => edit.field.toLowerCase() === LM_SHEET_LEAD.toLowerCase());
      const hasExtraSheetLine = fieldEdits.some((edit) => edit.field.toLowerCase() !== LM_SHEET_LEAD.toLowerCase());
      if (fieldEdits.length > 0 && !(convertingProse && hasLead && !hasExtraSheetLine)) {
        patch.fieldEdits = fieldEdits;
        if (convertingProse && hasLead) {
          patch.replaceProse = true;
        }
      }
    }
    // A too-broad key out: only one the entry has, never its own name, and at least one key stays (checked below).
    const removeKeys: string[] = [];
    for (const key of Array.isArray(item.removeKeys) ? item.removeKeys : []) {
      const wanted = comparableFact(cleanText(key, 60));
      const existing = entry.keys.find((candidate) => comparableFact(candidate) === wanted);
      if (!wanted || !existing || wanted === ownName || removeKeys.includes(existing)) continue;
      removeKeys.push(existing);
    }
    if (item.constant === false && entry.constant) patch.constant = false;
    // The entry's name may join its keys: a swap ("Shadow" out, "Shadow Clone Technique" in) needs it.
    const known = new Set(entry.keys.map(comparableFact));
    const addKeys: string[] = [];
    // `keys` was phase 1's name for the field; an older prompt's answer still reads.
    const keysAnswer = Array.isArray(item.addKeys) ? item.addKeys : Array.isArray(item.keys) ? item.keys : [];
    for (const key of keysAnswer) {
      const clean = cleanText(key, 60);
      const comparable = comparableFact(clean);
      if (!comparable || known.has(comparable)) continue;
      // A removed key frees its place: a broad key can be swapped for its real alias on a full entry.
      const total = entry.keys.length - removeKeys.length + addKeys.length;
      if (addKeys.length >= MAX_KEYS_ADDED || total >= MAX_KEYS_TOTAL) break;
      known.add(comparable);
      addKeys.push(clean);
    }
    if (addKeys.length > 0) patch.addKeys = addKeys;
    // Without a better key in addKeys, the last one stays.
    while (removeKeys.length > 0 && entry.keys.length - removeKeys.length + addKeys.length < 1) removeKeys.pop();
    if (removeKeys.length > 0) patch.removeKeys = removeKeys;
    // A summary is required where the entry has none unless its content is too sparse to summarize without inventing.
    if (
      !summaryText(entry.description) &&
      !patch.description &&
      entry.content.trim().length >= SPARSE_CONTENT_MIN_CHARS
    ) {
      const tries = triesOf(state, entry, settings.sheets, settings.placement, scribe.proseMode) + 1;
      if (tries >= MAX_SUMMARY_TRIES) {
        tidied.push(entry);
        skipped.push({ name: entry.name, why: `no summary after ${tries} tries` });
      } else {
        tried.push(entry);
        skipped.push({ name: entry.name, why: "no summary; asked again next run" });
      }
    } else {
      tidied.push(entry);
    }
    patches.set(entry.id, patch);
  }

  // ── Call 2: links, with every target's summary (the fresh ones from call 1 too). ──
  const freshSummary = new Map<string, string>();
  const freshName = new Map<string, string>();
  const draftSummaryIds = new Set<string>();
  for (const [entryId, patch] of patches) {
    if (typeof patch.description === "string") {
      freshSummary.set(entryId, patch.description);
      draftSummaryIds.add(entryId);
    }
    if (typeof patch.name === "string") freshName.set(entryId, patch.name);
  }
  const summaryOf = (node: LmEntryNode | LmEntityNode) => {
    const text =
      node.nodeType === "lore" ? summaryText(node.description) || freshSummary.get(node.id) || "" : node.description;
    const clean = text.replace(/\s+/gu, " ").trim();
    return clean.length > TARGET_SUMMARY_CHARS ? `${clean.slice(0, TARGET_SUMMARY_CHARS)}…` : clean;
  };
  // Only entries the model answered: one left out gets its links on its next run.
  const linkBatch = batch.filter((entry) => answered.has(entry.id));
  const similar = await similarEntries(
    vectorSources.filter((source) => ownBooks.has(source.lorebookId)),
    linkBatch.map((entry) => entry.id),
    // More than offered: the ones already linked or mentioned drop out below, and the cap there decides.
    { limit: MAX_SIMILAR_TARGETS + MAX_LINK_TARGETS, minSimilarity: SIMILAR_MIN },
  );
  const linkedRefByEntityRef = new Map<string, string>();
  for (const node of payload.nodes) {
    if (node.nodeType !== "lore" || !ownBooks.has(node.lorebookId)) continue;
    for (const entityRef of representedEntityRefs(node.relationships)) {
      if (!linkedRefByEntityRef.has(entityRef.ref)) linkedRefByEntityRef.set(entityRef.ref, node.ref);
    }
  }
  for (const node of payload.nodes) {
    if (node.nodeType !== "lore") continue;
    for (const entityRef of representedEntityRefs(node.relationships)) {
      if (!linkedRefByEntityRef.has(entityRef.ref)) linkedRefByEntityRef.set(entityRef.ref, node.ref);
    }
  }
  // A link key as the lore entry it stands for: a card or persona key counts for the entry that represents it.
  const loreRefOf = (key: string): string | null => {
    const ref = parseEntityRef(key)?.ref ?? key;
    if (nodesByRef.get(ref)?.nodeType === "lore") return ref;
    return linkedRefByEntityRef.get(ref) ?? null;
  };
  // What already links to each entry, from the entries' own links (the graph's edges merge a pair into one): the prompt
  // shows them, and a target linked either way isn't offered again (D3b-5 item 10).
  // A bare "needs" gate counts as linked (its pair isn't offered: a new link would replace the gate) but isn't shown.
  const incomingByRef = new Map<
    string,
    Array<{ sourceRef: string; relation: string | null; holder: LmEntryNode; key: string }>
  >();
  for (const node of payload.nodes) {
    if (node.nodeType !== "lore") continue;
    for (const [key, relation] of Object.entries(node.relationships)) {
      const ref = loreRefOf(key);
      if (!ref || ref === node.ref) continue;
      let list = incomingByRef.get(ref);
      if (!list) incomingByRef.set(ref, (list = []));
      list.push({ sourceRef: node.ref, relation: storyRelation(relation), holder: node, key });
    }
  }
  const linkedFrom = (entry: LmEntryNode): string =>
    (incomingByRef.get(entry.ref) ?? [])
      .filter((link) => link.relation && link.relation !== "related_to")
      .map((link) => `${nameOf(link.sourceRef)} (${link.relation})`)
      .join(", ");
  const loreByName = new Map<string, LmEntryNode[]>();
  for (const node of payload.nodes) {
    if (node.nodeType !== "lore" || !ownBooks.has(node.lorebookId)) continue;
    const normalized = comparableFact(freshName.get(node.id) ?? node.name);
    if (normalized.length < 3) continue;
    let list = loreByName.get(normalized);
    if (!list) loreByName.set(normalized, (list = []));
    if (!list.includes(node)) list.push(node);
  }
  const shortIds = new Map<string, string>();
  const byShortId = new Map<string, LmEntryNode | LmEntityNode>();
  const linkTargets = new Map<string, WeaverLinkTarget[]>();
  const linksAnswered = new Set<string>();
  const targetFor = (node: LmEntryNode | LmEntityNode): WeaverLinkTarget | null => {
    let shortId = shortIds.get(node.ref);
    if (!shortId) {
      if (shortIds.size >= MAX_TARGETS) return null;
      shortId = `t${shortIds.size + 1}`;
      shortIds.set(node.ref, shortId);
      byShortId.set(shortId, node);
    }
    return { shortId, node };
  };
  for (const entry of linkBatch) {
    // Linked either way: its own links and the entries that link to it.
    const linked = new Set<string>();
    for (const key of Object.keys(entry.relationships)) {
      const ref = loreRefOf(key);
      if (ref) linked.add(ref);
    }
    for (const link of incomingByRef.get(entry.ref) ?? []) linked.add(link.sourceRef);
    const seen = new Set<string>();
    const targets: WeaverLinkTarget[] = [];
    // Node tools ground a selected entry in every mention neighbour up to the batch-wide target budget (an id-link
    // neighbour is linked already, either way).
    const targetCap = targeted ? MAX_TARGETS : MAX_LINK_TARGETS;
    const offer = (rawRef: string) => {
      const rawNode = nodesByRef.get(rawRef);
      if (!rawNode || rawNode.nodeType === "lorebook") return;
      // Route card/persona mentions to their representing linked lore entry; skip unlinked raw cards/personas.
      const ref = rawNode.nodeType === "lore" ? rawRef : linkedRefByEntityRef.get(rawRef);
      if (!ref || ref === entry.ref || linked.has(ref) || seen.has(ref)) return;
      const node = nodesByRef.get(ref);
      if (!node || node.nodeType !== "lore") return;
      const target = targetFor(node);
      if (!target) return;
      seen.add(ref);
      targets.push(target);
    };
    if (targeted) {
      const sourceRefs = new Set([
        entry.ref,
        ...representedEntityRefs(entry.relationships).map((entity) => entity.ref),
      ]);
      // Node tools: all outgoing and incoming mentions (not only rosters).
      for (const edge of payload.mentionEdges) {
        if (seen.size >= targetCap) break;
        if (sourceRefs.has(edge.sourceRef)) offer(edge.targetRef);
      }
      for (const edge of payload.mentionEdges) {
        if (seen.size >= targetCap) break;
        if (sourceRefs.has(edge.targetRef)) offer(edge.sourceRef);
      }
    } else {
      // Outgoing mentions, place/faction rosters mentioning this entry, entries named by its keys, and semantic neighbors.
      for (const edge of payload.mentionEdges) {
        if (edge.sourceRef === entry.ref && seen.size < targetCap) offer(edge.targetRef);
      }
      if (entry.family !== "location" && entry.family !== "faction") {
        for (const edge of payload.mentionEdges) {
          if (edge.targetRef !== entry.ref || seen.size >= targetCap) continue;
          const source = nodesByRef.get(edge.sourceRef);
          if (source?.nodeType === "lore" && (source.family === "location" || source.family === "faction")) {
            offer(edge.sourceRef);
          }
        }
      }
    }
    for (const key of entry.keys) {
      if (seen.size >= targetCap) break;
      const matches = loreByName.get(comparableFact(key)) ?? [];
      for (const match of matches) {
        if (seen.size >= targetCap) break;
        offer(match.ref);
      }
    }
    const mentioned = seen.size;
    for (const item of similar.get(entry.id) ?? []) {
      if (seen.size >= mentioned + MAX_SIMILAR_TARGETS) break;
      offer(`lore:${item.entryId}`);
    }
    linkTargets.set(entry.ref, targets);
  }

  // Node tools (R1 Part 2): each entry's stored links, both ways, with an id on the ones the Weaver may correct: not
  // part_of or represents (a person's call), not one whose holder is locked or outside this Compendium, and only when
  // the far end is an entry of this Compendium (Apply reads it again; a card whose linked entry sits outside the
  // Compendium would make a card that never applies). A link to something the graph doesn't hold isn't listed; an
  // identical lateral copy is the same link and listed once.
  type StoredLink = { holder: LmEntryNode; key: string; other: LmEntryNode; otherRef: string; label: string };
  const storedById = new Map<string, StoredLink>();
  const storedIdAt = new Map<string, string>();
  const storedShown = new Map<string, Set<string>>();
  const storedLines = new Map<string, { lines: string[]; correctable: number }>();
  // Declared before the links call: collectLinks (hoisted) reaches them through collectCorrections.
  const corrections: Array<{ holder: LmEntryNode; change: LmLinkChange; writes: LmLinkWrite[] }> = [];
  // Keys (`entry\0key`) a correction in this answer writes, so a second one touching any of them is left out.
  const correctedAt = new Set<string>();
  // The keys whose links have a correction waiting. A new correction that writes any of them (the link itself, or its
  // lateral copy, which clears the waiting card's key) is left out.
  const waitingCorrections = new Set(
    everyPending.flatMap((proposal) => {
      const stored = proposal.kind === "change_links" ? readLinkChangePatch(proposal.patch) : null;
      return stored ? [`${stored.change.holderId}\u0000${stored.change.key}`] : [];
    }),
  );
  if (targeted) {
    const correctFor = options.correctLinksOf ? new Set(options.correctLinksOf) : null;
    for (const entry of linkBatch) {
      if (correctFor && !correctFor.has(entry.id)) continue;
      const rows = [
        ...Object.keys(entry.relationships).map((key) => ({ holder: entry, key })),
        ...(incomingByRef.get(entry.ref) ?? []).map(({ holder, key }) => ({ holder, key })),
      ];
      const lines: string[] = [];
      const shown = new Set<string>();
      const lateralPairs = new Set<string>();
      for (const { holder, key } of rows) {
        if (lines.length >= MAX_STORED_LINKS) break;
        const relation = storyRelation(holder.relationships[key]);
        const keyRef = parseEntityRef(key)?.ref;
        if (!relation || !keyRef) continue;
        const farRef = loreRefOf(key) ?? keyRef;
        const far = nodesByRef.get(farRef);
        if (farRef === holder.ref || !far) continue;
        if (isLateralRelation(relation)) {
          const pair = `${[holder.ref, farRef].sort().join("\u0000")}\u0000${relation}`;
          if (lateralPairs.has(pair)) continue;
          lateralPairs.add(pair);
        }
        const label = `${freshName.get(holder.id) ?? holder.name} ${relation} ${nameOf(farRef)}`;
        const farEntry = far.nodeType === "lore" && ownBooks.has(far.lorebookId) ? far : null;
        if (
          !farEntry ||
          relation === "part_of" ||
          relation === "represents" ||
          holder.locked ||
          !ownBooks.has(holder.lorebookId)
        ) {
          lines.push(`- ${label}`);
          continue;
        }
        const at = `${holder.id}\u0000${key}`;
        let id = storedIdAt.get(at);
        if (!id) {
          id = `l${storedIdAt.size + 1}`;
          storedIdAt.set(at, id);
          storedById.set(id, { holder, key, other: farEntry, otherRef: keyRef, label });
        }
        shown.add(id);
        lines.push(`- ${id} ${label}`);
      }
      storedShown.set(entry.ref, shown);
      storedLines.set(entry.ref, { lines, correctable: shown.size });
    }
  }

  if (
    [...linkTargets.values()].some((targets) => targets.length > 0) ||
    [...storedLines.values()].some((stored) => stored.correctable > 0)
  ) {
    const linksAnswer = await ask(
      composePrompt("weaver", settings.prompts),
      weaverLinksPrompt(
        batch,
        linkTargets,
        nameOf,
        summaryOf,
        freshName,
        draftSummaryIds,
        linkedFrom,
        targeted ? storedLines : undefined,
      ),
    );
    if (linksAnswer.ok) {
      collectLinks(linksAnswer.parsed.entries as unknown[]);
    } else if (linksAnswer.aborted) {
      return { status: "failed", run: null };
    } else if (weaverOnly) {
      // Weaver alone has no Scribe work to keep: without links the run made no suggestion.
      return failed(`Links: ${linksAnswer.detail}`);
    } else if (trigger === "redo") {
      // Redo replaces suggestions that may carry links: without new ones it keeps the old (nothing saved or dismissed).
      return failed(`Links: ${linksAnswer.detail}`);
    } else {
      // Scribe's summaries and keys stand on their own; Redo last batch asks Weaver for links again.
      skipped.push({ name: "Links", why: `not checked: ${linksAnswer.detail}` });
    }
  }
  // An entry offered targets but not answered in call 2 isn't tidied: it counts a try and its links are asked again.
  for (const entry of linkBatch) {
    if ((linkTargets.get(entry.ref)?.length ?? 0) === 0 || linksAnswered.has(entry.id)) continue;
    const index = tidied.indexOf(entry);
    if (index < 0) continue;
    tidied.splice(index, 1);
    tried.push(entry);
  }

  /** Node tools: the Weaver's corrections of stored links listed under this entry, each a change card for Review. */
  function collectCorrections(entry: LmEntryNode, entryName: string, raw: unknown) {
    // Stored names: a change card doesn't apply a rename waiting in this run, and its header names the entry as stored.
    const changeEnd = (node: LmEntryNode): LinkChangeEnd => ({
      id: node.id,
      name: node.name,
      relationships: node.relationships,
    });
    for (const rawFix of Array.isArray(raw) ? raw : []) {
      const fix = asRecord(rawFix);
      const linkId = cleanText(fix.link, 12);
      const stored = storedById.get(linkId);
      if (!stored || !storedShown.get(entry.ref)?.has(linkId)) {
        if (linkId) skipped.push({ name: `${entryName}: ${linkId}`, why: "not a listed link" });
        continue;
      }
      const action = cleanText(fix.action, 12).toLowerCase();
      if (action !== "retype" && action !== "flip" && action !== "remove") {
        skipped.push({ name: stored.label, why: `unknown correction "${action}"` });
        continue;
      }
      const relation = cleanText(fix.relation, 30).toLowerCase();
      const built = buildLinkChange({
        action,
        holder: changeEnd(stored.holder),
        key: stored.key,
        other: changeEnd(stored.other),
        ...(relation ? { relation } : {}),
        otherName: nameOf(stored.otherRef),
      });
      if ("error" in built) {
        skipped.push({ name: stored.label, why: built.error });
        continue;
      }
      // Every key it writes, the link's own always among them: one a waiting card or an earlier correction in this
      // answer holds (the same link, its lateral copy) means the link is being corrected already.
      const writeKeys = built.writes.map((write) => `${write.entryId}\u0000${write.key}`);
      if (writeKeys.some((key) => waitingCorrections.has(key))) {
        skipped.push({ name: stored.label, why: "a correction of it already waits in Review" });
        continue;
      }
      if (writeKeys.some((key) => correctedAt.has(key))) continue;
      // Written only on unlocked entries of this Compendium, as an incoming link is.
      let blocked: string | null = null;
      for (const write of built.writes) {
        const node = loreById.get(write.entryId);
        if (!node) blocked = "an entry it writes is missing";
        else if (node.locked) blocked = `${node.name} is locked`;
        else if (!ownBooks.has(node.lorebookId)) blocked = `${node.name} is outside this Compendium's lorebooks`;
        if (blocked) break;
      }
      if (blocked) {
        skipped.push({ name: stored.label, why: blocked });
        continue;
      }
      for (const key of writeKeys) correctedAt.add(key);
      corrections.push({ holder: stored.holder, change: built.change, writes: built.writes });
    }
  }

  function collectLinks(items: unknown[]) {
    // Ladders (is_a, located_in): a target the entry already reaches through a lower rung is dropped.
    // Stored links, plus this item's own suggestions while its ladder is checked (`pending`), so a shortcut beside a
    // rung suggested in the same answer is caught either way round.
    let pending: Array<{ fromRef: string; ref: string; relation: string }> = [];
    const linksOf = (ref: string) => {
      const node = nodesByRef.get(ref);
      const stored =
        node?.nodeType === "lore"
          ? Object.entries(node.relationships).flatMap(([key, raw]) => {
              const target = loreRefOf(key);
              const relation = storyRelation(raw);
              return target && relation ? [{ ref: target, relation }] : [];
            })
          : [];
      return [...stored, ...pending.filter((link) => link.fromRef === ref)];
    };
    /** Whether `fromRef` climbs to `targetRef` along `relation` without passing through `avoidRef`. */
    const reaches = (fromRef: string, relation: string, targetRef: string, avoidRef: string): boolean => {
      const seen = new Set([fromRef, avoidRef]);
      const queue = [fromRef];
      while (queue.length > 0) {
        for (const link of linksOf(queue.shift()!)) {
          if (link.relation !== relation || seen.has(link.ref)) continue;
          if (link.ref === targetRef) return true;
          seen.add(link.ref);
          queue.push(link.ref);
        }
      }
      return false;
    };
    // One link per pair in the batch: two entries that list each other may both answer for it, maybe opposite ways.
    const pairKeyOf = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
    const suggestedPairs = new Map<string, string>();
    for (const raw of items) {
      const item = asRecord(raw);
      const ownId = cleanText(item.id, 12);
      const entry = byEntryId.get(ownId);
      if (!entry || linksAnswered.has(entry.id) || !patches.has(entry.id)) continue;
      if (item.links !== undefined && !Array.isArray(item.links)) continue;
      linksAnswered.add(entry.id);
      const entryName = freshName.get(entry.id) ?? entry.name;
      collectCorrections(entry, entryName, item.corrections);
      const allowed = new Map((linkTargets.get(entry.ref) ?? []).map((target) => [target.shortId, target.node]));
      type Candidate = WeaverLink & { ref: string; incoming: boolean; label: string };
      const addLinks: Candidate[] = [];
      for (const rawLink of Array.isArray(item.links) ? item.links : []) {
        const link = asRecord(rawLink);
        const from = cleanText(link.from, 12);
        const to = cleanText(link.to, 12);
        const relation = cleanText(link.relation, 30).toLowerCase();
        // The answer names both ends; one is the entry. Without that there is no direction to trust, so no default.
        const incoming = to === ownId && from !== ownId;
        if (!incoming && !(from === ownId && to !== ownId)) {
          if (from || to) {
            skipped.push({
              name: `${entryName}: ${from || "?"} → ${to || "?"}`,
              why: "doesn't name this entry at one end",
            });
          }
          continue;
        }
        const otherId = incoming ? from : to;
        const node = allowed.get(otherId);
        if (!node || !byShortId.has(otherId)) {
          if (otherId) skipped.push({ name: `${entryName} ↔ ${otherId}`, why: "not a listed target" });
          continue;
        }
        const otherName = displayName(node, freshName.get(node.id));
        // Both-ways relations read the same either way round: the answering entry keeps them.
        const savedIncoming = incoming && !SYMMETRIC_WEAVER_RELATIONS.has(relation);
        const label = savedIncoming ? `${otherName} → ${entryName}` : `${entryName} → ${otherName}`;
        if (!WEAVER_RELATIONS.includes(relation)) {
          skipped.push({ name: label, why: `unknown relation "${relation}"` });
          continue;
        }
        // An incoming link is written on the other entry: never a locked one, nor one outside this Compendium's books.
        if (savedIncoming && node.nodeType === "lore" && (node.locked || !ownBooks.has(node.lorebookId))) {
          skipped.push({
            name: label,
            why: node.locked ? `${otherName} is locked` : `${otherName} is outside this Compendium's lorebooks`,
          });
          continue;
        }
        if (addLinks.some((existing) => existing.ref === node.ref)) continue;
        const earlier = suggestedPairs.get(pairKeyOf(entry.ref, node.ref));
        if (earlier) {
          skipped.push({ name: label, why: `already suggested with ${earlier}` });
          continue;
        }
        addLinks.push({
          key: toRelationshipKey(node.ref),
          relation,
          name: otherName,
          ref: node.ref,
          incoming: savedIncoming,
          label,
        });
      }
      // From the link's own source: an incoming link climbs from the target to this entry.
      const endsOf = (link: Candidate) => (link.incoming ? [link.ref, entry.ref] : [entry.ref, link.ref]);
      pending = addLinks.map((link) => {
        const [fromRef, ref] = endsOf(link);
        return { fromRef: fromRef!, ref: ref!, relation: link.relation };
      });
      const links = addLinks.filter((link) => {
        if (!LADDER_RELATIONS.has(link.relation)) return true;
        const [fromRef, toRef] = endsOf(link);
        const rungs = linksOf(fromRef!)
          .filter((other) => other.relation === link.relation)
          .map((other) => other.ref);
        // Judged without the link in question: a rung that only reaches the target back through this entry isn't one.
        const lower = rungs.find((ref) => ref !== toRef && reaches(ref, link.relation, toRef!, fromRef!));
        if (lower) skipped.push({ name: link.label, why: `already under ${nameOf(lower)}` });
        return !lower;
      });
      pending = [];
      for (const link of links) suggestedPairs.set(pairKeyOf(entry.ref, link.ref), entryName);
      if (links.length > 0) {
        patches.get(entry.id)!.addLinks = links.map(({ key, relation, name, incoming }): WeaverLink => ({
          key,
          relation,
          name,
          ...(incoming ? { direction: "in" as const } : {}),
        }));
      }
    }
  }

  // Last point where Stop still means "nothing saved": from here the batch is written as one piece.
  if (options.signal?.aborted) return { status: "failed", run: null };
  const proposalIds: string[] = [];
  for (const entry of batch) {
    const patch = patches.get(entry.id);
    if (!patch || Object.keys(patch).length === 0) continue;
    const proposal = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: entry.lorebookId,
      targetEntryId: entry.id,
      entryName: entry.name,
      patch,
      reason: "Scribe & Weaver: what the entry was missing",
      source: "scribe_weaver",
      compendiumId: compendium.id,
      chatId: options.chatId ?? null,
    });
    proposalIds.push(proposal.id);
  }
  // Corrections wait in Review as change cards, one per link, on the entry that stores it (never applied automatically).
  for (const fix of corrections) {
    const proposal = await createProposal(documents, {
      kind: "change_links",
      lorebookId: fix.holder.lorebookId,
      targetEntryId: fix.holder.id,
      entryName: fix.holder.name,
      patch: { change: fix.change, writes: fix.writes },
      reason: "Weaver: a stored link looks wrong",
      source: "scribe_weaver",
      compendiumId: compendium.id,
      chatId: options.chatId ?? null,
    });
    proposalIds.push(proposal.id);
  }

  // An entry the model answered for counts as tidied, also with nothing to add (but its summary, if it had none); one
  // it left out stays untidied and counts a try, so it moves behind the entries not tried yet.
  const leftOut = batch.filter((entry) => !answered.has(entry.id));
  tried.push(...leftOut);
  // Weaver-only never writes Scribe's fingerprint; duo saves the selected entries like an ordinary run.
  if (!weaverOnly) {
    await saveScribeState(
      documents,
      compendiumId,
      { untidy: redoIds, tidied, tried },
      settings.sheets,
      settings.placement,
      scribe.proseMode,
    );
  }
  // Replaced suggestions go only now so a failed model call keeps existing cards intact; force only dismisses batched entries.
  const batchIds = new Set(batch.map((entry) => entry.id));
  const dismissIds = new Set([
    ...(options.replacing ?? []),
    ...forceReplaced.filter((proposal) => batchIds.has(proposal.targetEntryId!)).map((proposal) => proposal.id),
  ]);
  if (!targeted) {
    for (const id of dismissIds) {
      try {
        await dismissProposal(documents, id);
      } catch {
        // Already applied or dismissed.
      }
    }
  }
  if (leftOut.length > 0) {
    skipped.push({ name: `${leftOut.length} entries`, why: "not answered, left for the next run" });
  }
  if (!targeted) remainingAfter += batch.length - tidied.length;
  const run: LmScribeRunRecord = {
    ...base("done"),
    entryCount: batch.length,
    entryIds: batch.map((entry) => entry.id),
    proposals: proposalIds.length,
    remaining: remainingAfter,
    skipped,
    proposalIds,
    model: modelName,
    ms: Date.now() - startedAt,
  };
  runtime.logger.debug(
    "[lorebook-manager] Scribe & Weaver %s: %d entries, %d suggestions, %d skipped, %d left, %d ms",
    compendium.name,
    batch.length,
    proposalIds.length,
    skipped.length,
    remainingAfter,
    run.ms,
  );
  return finish(run);
}

/**
 * Redo last batch, for a model hiccup: the newest finished batch's entries are asked again, and its waiting
 * suggestions are dismissed once the new run is done. An entry whose suggestion from that batch was applied stays as
 * it is.
 */
export async function redoLastScribe(
  compendiumId: string,
  options: { signal?: AbortSignal } = {},
): Promise<ScribeWeaverOutcome> {
  if (options.signal?.aborted) return { status: "failed", run: null };
  const documents = getLorebookManagerRuntime().persistence.documents;
  if (!(await getCompendium(documents, compendiumId))) return { status: "not_found", run: null };
  const last = (await listScribeRuns()).find(
    (run) => !run.tool && run.compendiumId === compendiumId && run.status === "done" && (run.entryIds?.length ?? 0) > 0,
  );
  if (!last) return { status: "nothing_to_do", run: null, detail: "No batch to redo yet" };
  const fromRun = new Set(last.proposalIds);
  const applied = new Set<string>();
  const replacing: string[] = [];
  for (const proposal of await listProposals(documents)) {
    if (!fromRun.has(proposal.id) || proposal.kind !== "update_entry" || !proposal.targetEntryId) continue;
    if (proposal.status === "applied") applied.add(proposal.targetEntryId);
    else if (proposal.status === "pending") replacing.push(proposal.id);
  }
  const again = last.entryIds!.filter((id) => !applied.has(id));
  if (again.length === 0) {
    return { status: "nothing_to_do", run: null, detail: "Every suggestion from the last batch was applied" };
  }
  return runScribeWeaver(compendiumId, { entryIds: again, trigger: "redo", replacing, signal: options.signal });
}

/** The Compendium an applied Loresmith change belongs to: its chat's, else the first one holding its lorebook. */
async function compendiumOf(proposal: LmProposal): Promise<LmCompendium | null> {
  const documents = getLorebookManagerRuntime().persistence.documents;
  if (proposal.compendiumId) return getCompendium(documents, proposal.compendiumId);
  const run = (await listScribeRuns()).find((record) => record.proposalIds.includes(proposal.id));
  if (run) return getCompendium(documents, run.compendiumId);
  const fromChat = proposal.chatId ? await resolveCompendiumForChat(proposal.chatId) : null;
  if (fromChat && fromChat.lorebookIds.includes(proposal.lorebookId)) return fromChat;
  const all = await listCompendiums(getLorebookManagerRuntime().persistence.documents);
  return all.find((compendium) => compendium.lorebookIds.includes(proposal.lorebookId)) ?? null;
}

/** Use the proposing run's world, even when several Compendiums share its lorebook. */
export async function scribeSettingsForProposal(proposal: LmProposal) {
  const documents = getLorebookManagerRuntime().persistence.documents;
  const compendium = await compendiumOf(proposal);
  return resolveCompendiumSettings(await getSettings(documents), compendium?.overrides);
}

/** Keep Scribe & Weaver's own fills tidied, unless a separate edit already changed what it read. */
export async function advanceScribeFill(proposal: LmProposal, from: string, to: string): Promise<void> {
  const documents = getLorebookManagerRuntime().persistence.documents;
  const compendium = await compendiumOf(proposal);
  if (!compendium || !proposal.targetEntryId) return;
  const settings = resolveCompendiumSettings(await getSettings(documents), compendium.overrides);
  await saveScribeState(
    documents,
    compendium.id,
    {
      advance: { entryId: proposal.targetEntryId, from, to },
    },
    settings.sheets,
    settings.placement,
    settings.scribe.proseMode,
  );
}

/** Applied Loresmith changes waiting to be tidied together, per Compendium. */
interface WaitingScribe {
  entryIds: Set<string>;
  /** null once the gathered entries come from more than one chat. */
  chatId: string | null;
  firstAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  done: Promise<ScribeWeaverOutcome | null>;
  resolve: (outcome: ScribeWeaverOutcome | null) => void;
}
const waitingScribes = new Map<string, WaitingScribe>();

/** Tidy entries / Redo runs started from Review, one per Compendium; Stop and deactivation abort them. */
export const manualScribeRuns = new Map<string, AbortController>();

/**
 * "After Loresmith" runs once their wait is over (queued or writing). Deactivation aborts them too: before H2-3 the
 * timer handed off with no signal, so only the 5-minute model deadline could end a run of a package already turned off.
 */
const backgroundScribeRuns = new Set<AbortController>();

/** Package deactivation: cancel pending runs and release their callers. */
export function stopScribeWeaver(): void {
  for (const controller of manualScribeRuns.values()) controller.abort();
  manualScribeRuns.clear();
  for (const controller of backgroundScribeRuns) controller.abort();
  backgroundScribeRuns.clear();
  for (const waiting of waitingScribes.values()) {
    if (waiting.timer) clearTimeout(waiting.timer);
    waiting.resolve(null);
  }
  waitingScribes.clear();
}

/** Add an entry to the Compendium's waiting run and start the wait again; all of them share one run. */
function scheduleScribe(compendiumId: string, entryId: string, chatId: string | null, waitMs: number) {
  let waiting = waitingScribes.get(compendiumId);
  if (!waiting) {
    let resolve: (outcome: ScribeWeaverOutcome | null) => void = () => undefined;
    const done = new Promise<ScribeWeaverOutcome | null>((settle) => (resolve = settle));
    waiting = { entryIds: new Set(), chatId, firstAt: Date.now(), timer: null, done, resolve };
    waitingScribes.set(compendiumId, waiting);
  } else if (waiting.chatId !== chatId) {
    // Suggestions from several chats: none of them owns the run (its connection falls back to Scribe & Weaver's own).
    waiting.chatId = null;
  }
  const current = waiting;
  current.entryIds.add(entryId);
  if (current.timer) clearTimeout(current.timer);
  const deadline = current.firstAt + waitMs * AFTER_LORESMITH_MAX_WAITS;
  current.timer = setTimeout(
    () => {
      waitingScribes.delete(compendiumId);
      const entryIds = [...current.entryIds];
      const controller = new AbortController();
      backgroundScribeRuns.add(controller);
      runInBackgroundQueue(async () => {
        if (controller.signal.aborted) return null;
        // More applied entries than one run takes: one run per batch, so each gets its tidy pass.
        const { batchSize } = (await getSettings(getLorebookManagerRuntime().persistence.documents)).scribe;
        let outcome: ScribeWeaverOutcome | null = null;
        for (let start = 0; start < entryIds.length; start += batchSize) {
          if (controller.signal.aborted) break;
          const chunk = entryIds.slice(start, start + batchSize);
          outcome = await runScribeWeaver(compendiumId, {
            entryIds: chunk,
            trigger: "after_loresmith",
            chatId: current.chatId,
            signal: controller.signal,
          });
          if (outcome.status === "failed" || outcome.status === "unavailable") break;
        }
        return outcome;
      })
        .then(current.resolve, (error: unknown) => {
          try {
            getLorebookManagerRuntime().logger.warn(
              "[lorebook-manager] Scribe & Weaver after Loresmith changes failed: %s",
              error,
            );
          } catch {
            // Runtime unbound during deactivation.
          }
          current.resolve(null);
        })
        .finally(() => backgroundScribeRuns.delete(controller));
    },
    Math.max(0, Math.min(waitMs, deadline - Date.now())),
  );
  return current.done;
}

/**
 * After a Loresmith change is applied: tidy that entry in the background, when Scribe & Weaver runs after Loresmith.
 * Applies within `waitMs` of each other share one run (clicking through Review's stack is one call, not one per Apply).
 * Never throws; the apply request doesn't wait for it.
 */
export async function scribeAfterLoresmith(
  proposal: LmProposal,
  { waitMs = AFTER_LORESMITH_WAIT_MS }: { waitMs?: number } = {},
): Promise<ScribeWeaverOutcome | null> {
  try {
    if (proposal.source !== "loresmith" || proposal.status !== "applied" || !proposal.appliedEntryId) return null;
    const runtime = getLorebookManagerRuntime();
    const settings = await getSettings(runtime.persistence.documents);
    if (settings.scribe.trigger !== "after_loresmith") return null;
    const compendium = await compendiumOf(proposal);
    if (!compendium) return null;
    return await scheduleScribe(compendium.id, proposal.appliedEntryId, proposal.chatId, waitMs);
  } catch (error) {
    try {
      getLorebookManagerRuntime().logger.warn(
        "[lorebook-manager] Scribe & Weaver after a Loresmith change failed: %s",
        error,
      );
    } catch {
      // Deactivation may already have unbound the runtime.
    }
    return null;
  }
}
