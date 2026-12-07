import {
  asRecord,
  isStubPlaceholderDescription,
} from "../../../../shared/src/features/agents/lorebook-manager/text-helpers.js";
export {
  stubPlaceholderDescription,
  isStubPlaceholderDescription,
} from "../../../../shared/src/features/agents/lorebook-manager/text-helpers.js";
import {
  LM_SHEET_LEAD,
  isPopulatedSheetValue,
  applyFieldEdits,
  foldFieldEdits,
  normalizeFieldEdits,
  populatedSheetFields,
  replaceProseWithSheet,
  sheetLineValues,
  type LmFieldEdit,
} from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  formatRelationshipValue,
  isCardOrPersonaRef,
  pairLink,
  parseEntityRef,
  parseRelationshipValue,
  representedEntityRefs,
  toRelationshipKey,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import { classifyEntryWithFallback } from "../../../../shared/src/features/agents/lorebook-manager/graph-model.js";
import {
  buildLinkChange,
  pairLinkCount,
  readLinkChangePatch,
  reversedLinkWrites,
  type LinkChangeEnd,
} from "../../../../shared/src/features/agents/lorebook-manager/link-changes.js";
import { LM_RELATIONS } from "../../../../shared/src/features/agents/lorebook-manager/relations.js";
import type {
  LmLinkWrite,
  LmProposal,
  LmProposalInput,
  LmProposalStatus,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { CompendiumStoreError, LOREBOOK_MANAGER_PACKAGE_ID } from "./compendiums-store.js";
import type { LorebookManagerDocumentStore, LorebookManagerRuntimeHost } from "./package-runtime.js";
import { advanceScribeFill, scribeHash, scribeSettingsForProposal, scribeSheetFields } from "./scribe-weaver.js";
import { mergeKeys } from "./writer-helpers.js";
import { comparableFact } from "../../../../shared/src/features/agents/lorebook-manager/names.js";

/**
 * Suggested lorebook changes waiting in the Review tab. Loresmith and Scribe & Weaver write them when the chat's
 * Review Agent Outputs switch is on; applying one goes through the Engine's own entry write path, which refuses
 * locked entries.
 */
export const PROPOSAL_DOC_KIND = "proposal";
const PROPOSAL_STATUSES: readonly LmProposalStatus[] = ["pending", "applied", "dismissed", "undone"];

function toProposal(id: string, revision: number, raw: unknown): LmProposal | null {
  const data = asRecord(raw);
  const kind =
    data.kind === "create_entry" ||
    data.kind === "update_entry" ||
    data.kind === "update_book" ||
    data.kind === "change_links"
      ? data.kind
      : null;
  const status = PROPOSAL_STATUSES.includes(data.status as LmProposalStatus) ? (data.status as LmProposalStatus) : null;
  const lorebookId = typeof data.lorebookId === "string" ? data.lorebookId : "";
  if (!kind || !status || !lorebookId) return null;
  return {
    id,
    revision,
    kind,
    status,
    lorebookId,
    targetEntryId: typeof data.targetEntryId === "string" ? data.targetEntryId : null,
    entryName: typeof data.entryName === "string" ? data.entryName : "",
    patch: asRecord(data.patch),
    reason: typeof data.reason === "string" ? data.reason : "",
    source: data.source === "scribe_weaver" ? "scribe_weaver" : "loresmith",
    compendiumId: typeof data.compendiumId === "string" ? data.compendiumId : null,
    chatId: typeof data.chatId === "string" ? data.chatId : null,
    sourceMessageRefs: Array.isArray(data.sourceMessageRefs)
      ? (data.sourceMessageRefs as LmProposal["sourceMessageRefs"])
      : [],
    duplicateOfEntryId: typeof data.duplicateOfEntryId === "string" ? data.duplicateOfEntryId : null,
    ...(data.reread === true ? { reread: true } : {}),
    ...(data.fill === true ? { fill: true } : {}),
    ...(typeof data.fillBase === "string" && data.fillBase ? { fillBase: data.fillBase } : {}),
    ...(typeof data.fillDescriptionBase === "string" && data.fillDescriptionBase
      ? { fillDescriptionBase: data.fillDescriptionBase }
      : {}),
    before: data.before && typeof data.before === "object" ? asRecord(data.before) : null,
    after: data.after && typeof data.after === "object" ? asRecord(data.after) : null,
    appliedBy: data.appliedBy === "automatic" ? "automatic" : data.appliedBy === "manual" ? "manual" : null,
    appliedEntryId: typeof data.appliedEntryId === "string" ? data.appliedEntryId : null,
    ...(Array.isArray(data.reverseLinks)
      ? {
          reverseLinks: data.reverseLinks
            .map((item) => asRecord(item))
            .filter(
              (item): item is { entryId: string; key: string; relation: string } =>
                typeof item.entryId === "string" && typeof item.key === "string" && typeof item.relation === "string",
            ),
        }
      : {}),
    createdAt: typeof data.createdAt === "string" ? data.createdAt : "",
    decidedAt: typeof data.decidedAt === "string" ? data.decidedAt : null,
  };
}

function proposalData(proposal: LmProposal): Record<string, unknown> {
  const { id: _id, revision: _revision, ...data } = proposal;
  return data;
}

/** The facts the content doesn't hold yet (the Engine's Lorebook Keeper merges the same way), each once. */
export function novelFacts(content: string, facts: readonly string[]): string[] {
  const known = comparableFact(content);
  const seen = new Set<string>();
  return facts.filter((fact) => {
    const comparable = comparableFact(fact);
    if (!comparable || known.includes(comparable) || seen.has(comparable)) return false;
    seen.add(comparable);
    return true;
  });
}

/** The entry's content with the novel facts added as one new paragraph. */
export function mergeNewFacts(content: string, facts: readonly string[]): string {
  const fresh = novelFacts(content, facts);
  if (fresh.length === 0) return content;
  const base = content.trimEnd();
  return base ? `${base}\n\n${fresh.join(" ")}` : fresh.join(" ");
}

/** What a Fill entry rewrite saw: line endings and outer whitespace don't count as a change. */
export function fillContentHash(content: string): string {
  return createHash("sha256").update(content.replace(/\r\n/gu, "\n").trim()).digest("hex").slice(0, 32);
}

/** Longest entry text Review accepts as an edit. */
const MAX_REVIEW_CONTENT = 60_000;

/**
 * Scribe & Weaver's additions (keywords, links) resolved against the entry as it is now: new keywords join the
 * current ones, new links join the current links and never replace one the entry already has.
 */
function resolveScribeAdditions(
  patch: Record<string, unknown>,
  current: Record<string, unknown>,
  proposal: Pick<LmProposal, "source" | "fill">,
): Record<string, unknown> {
  const { source } = proposal;
  const { addKeys, removeKeys, addLinks, ...fields } = patch;
  const resolved: Record<string, unknown> = { ...fields };
  if (source === "scribe_weaver" && resolved.constant === false && current.constant !== true) delete resolved.constant;
  if (source === "scribe_weaver") {
    // Scribe only fills a blank summary or tag (a stub's placeholder summary counts as blank): one written while its
    // suggestion waited stays. A fill was asked for on purpose, so it may replace the summary.
    for (const field of ["description", "tag"] as const) {
      const now = typeof current[field] === "string" ? (current[field] as string).trim() : "";
      const blank = !now || (field === "description" && isStubPlaceholderDescription(now));
      if (field in resolved && !blank && !(field === "description" && proposal.fill)) delete resolved[field];
    }
  }
  if (Array.isArray(addKeys) || Array.isArray(removeKeys)) {
    // Checked again against the entry as it is now (two cards each within the limit could pass 12 together).
    const before = Array.isArray(current.keys)
      ? current.keys.filter((key): key is string => typeof key === "string")
      : [];
    resolved.keys = mergeKeys(before, typeof current.name === "string" ? current.name : null, addKeys, removeKeys);
  }
  if (Array.isArray(addLinks)) {
    const relationships: Record<string, string> = {};
    for (const [key, relation] of Object.entries(asRecord(current.relationships))) {
      if (typeof relation === "string") relationships[key] = relation;
    }
    for (const raw of addLinks) {
      const link = asRecord(raw);
      if (typeof link.key !== "string" || typeof link.relation !== "string" || !link.key) continue;
      if (link.direction === "in") continue;
      const targetRef = parseEntityRef(link.key)?.ref;
      const existingKey = Object.keys(relationships).find((key) => parseEntityRef(key)?.ref === targetRef);
      if (!existingKey) relationships[link.key] = link.relation;
      else {
        // A needs gate stored there is not a link: the relation joins it and the gate stays.
        const existing = parseRelationshipValue(relationships[existingKey]!);
        const added = parseRelationshipValue(link.relation);
        if (!existing.relation && existing.needs && added.relation && added.relation !== "needs")
          relationships[existingKey] = formatRelationshipValue(added.relation, existing.needs, added.pull);
      }
    }
    resolved.relationships = relationships;
  }
  return resolved;
}

function stringRelationships(entry: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(asRecord(entry.relationships)).filter(
      (pair): pair is [string, string] => typeof pair[1] === "string",
    ),
  );
}

/**
 * A pair of entries holds one link, stored on either of them (Ylli, 2026-12-05): suggested links between `owner` and an
 * entry it already links with, either way, are left out (a link to a card counts for the card's linked entry), and so is
 * a second link to the same entry in one suggestion. A needs gate is not a link and stays.
 */
export function withoutPairLinked(
  addLinks: readonly unknown[],
  owner: Record<string, unknown>,
  entries: readonly Record<string, unknown>[],
): unknown[] {
  const ends = new Map<string, { ref: string; relationships: Record<string, string> }>();
  const stubByEntity = new Map<string, string>();
  for (const entry of entries) {
    if (typeof entry.id !== "string") continue;
    const relationships = stringRelationships(entry);
    ends.set(entry.id, { ref: `lore:${entry.id}`, relationships });
    for (const entity of representedEntityRefs(relationships))
      if (!stubByEntity.has(entity.ref)) stubByEntity.set(entity.ref, entry.id);
  }
  const ownerId = String(owner.id);
  const self = { ref: `lore:${ownerId}`, relationships: stringRelationships(owner) };
  const kept: unknown[] = [];
  for (const raw of addLinks) {
    const link = asRecord(raw);
    const parsed = typeof link.key === "string" ? parseEntityRef(link.key) : null;
    const relation = typeof link.relation === "string" ? parseRelationshipValue(link.relation).relation : null;
    // Gates, and `in` links to a card (never written), aren't counted.
    if (!parsed || !relation || relation === "needs" || (link.direction === "in" && parsed.kind !== "lore")) {
      kept.push(raw);
      continue;
    }
    const targetId = parsed.kind === "lore" ? parsed.id : stubByEntity.get(parsed.ref);
    if (targetId === ownerId) continue; // a link to this entry's own card
    let other = targetId ? ends.get(targetId) : undefined;
    if (!other) {
      other = { ref: parsed.ref, relationships: {} };
      ends.set(targetId ?? parsed.ref, other);
    }
    if (pairLink(self, other)) continue;
    if (link.direction === "in") {
      // Written on the other entry, which never replaces a value it holds (a gate included).
      if (Object.keys(other.relationships).some((key) => parseEntityRef(key)?.ref === self.ref)) continue;
      other.relationships = { ...other.relationships, [toRelationshipKey(self.ref)]: link.relation as string };
    } else self.relationships = { ...self.relationships, [link.key as string]: link.relation as string };
    kept.push(raw);
  }
  return kept;
}

const EDITABLE_TEXT = new Set(["name", "description", "tag"]);
const EDITABLE_LISTS = new Set(["addKeys", "removeKeys", "newFacts", "keys"]);
const EDITABLE_RELATIONS = new Set(
  LM_RELATIONS.filter((relation) => relation.value !== "represents" && relation.userOnly !== true).map(
    (relation) => relation.value,
  ),
);
const LINK_DIRECTIONS = new Set(["out", "in", "both"]);

function sanitizeReviewLinks(
  rawList: unknown,
  existingByKey: ReadonlyMap<string, Record<string, unknown>>,
  sourceRef?: string,
): Record<string, unknown>[] {
  const kept: Record<string, unknown>[] = [];
  const seenRefs = new Set<string>();
  const maxCount = existingByKey.size;
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    if (kept.length >= maxCount) break;
    const link = asRecord(raw);
    const key = typeof link.key === "string" ? link.key.trim() : "";
    if (!key) continue;
    const known = existingByKey.get(key);
    const parsed = parseEntityRef(key);
    if (!known && !sourceRef) continue;
    if (!known && (!parsed || parsed.ref === sourceRef)) continue;
    const dedupeKey = parsed ? parsed.ref : key;
    if (seenRefs.has(dedupeKey)) continue;
    const relation =
      typeof link.relation === "string" && EDITABLE_RELATIONS.has(link.relation)
        ? link.relation
        : typeof known?.relation === "string"
          ? (known.relation as string)
          : null;
    if (!relation) continue;
    const direction =
      typeof link.direction === "string" && LINK_DIRECTIONS.has(link.direction)
        ? link.direction
        : typeof known?.direction === "string" && LINK_DIRECTIONS.has(known.direction as string)
          ? (known.direction as string)
          : undefined;
    if (!known) {
      if (direction === "in" && parsed && isCardOrPersonaRef(parsed.ref)) continue;
      seenRefs.add(dedupeKey);
      const name = typeof link.name === "string" && link.name.trim() ? link.name.trim() : key;
      kept.push({
        key: toRelationshipKey(parsed!.ref),
        relation,
        name,
        ...(direction && direction !== "out" ? { direction } : {}),
      });
      continue;
    }
    seenRefs.add(dedupeKey);
    const { direction: _oldDir, ...restKnown } = known;
    kept.push({
      ...restKnown,
      relation,
      ...(direction && direction !== "out" ? { direction } : {}),
    });
  }
  return kept;
}

/** Manual links share the proposal's apply/rollback and Undo snapshots. */
function sanitizeExtraLinks(
  raw: unknown,
  patch: Record<string, unknown>,
  sourceRef: string,
): Record<string, unknown>[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new CompendiumStoreError("Extra links must be an array", 400);
  const seen = new Set(
    (Array.isArray(patch.addLinks) ? patch.addLinks : []).flatMap((item) => {
      const key = asRecord(item).key;
      const parsed = typeof key === "string" ? parseEntityRef(key) : null;
      return parsed ? [parsed.ref] : [];
    }),
  );
  const links: Record<string, unknown>[] = [];
  for (const item of raw) {
    const link = asRecord(item);
    const parsed = typeof link.key === "string" ? parseEntityRef(link.key) : null;
    const relation = typeof link.relation === "string" ? link.relation.trim().toLowerCase() : "";
    const direction = link.direction === undefined ? "out" : link.direction;
    if (
      !parsed ||
      !EDITABLE_RELATIONS.has(relation) ||
      typeof direction !== "string" ||
      !LINK_DIRECTIONS.has(direction) ||
      parsed.ref === sourceRef ||
      (direction === "in" && isCardOrPersonaRef(parsed.ref))
    ) {
      throw new CompendiumStoreError("Invalid extra link", 400);
    }
    if (seen.has(parsed.ref)) continue;
    seen.add(parsed.ref);
    links.push({ key: toRelationshipKey(parsed.ref), relation, direction });
  }
  return links;
}

/**
 * A suggestion as the person trimmed it in Review. It may only shrink: a field left out is dropped, a list keeps
 * only items it had, a link keeps its target but may change its relation or direction, and a summary or tag may be
 * reworded.
 */
export function narrowPatch(
  original: Record<string, unknown>,
  edited: unknown,
  sourceRef?: string,
): Record<string, unknown> {
  const next = asRecord(edited);
  const result: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(original)) {
    if (!(field in next)) continue;
    const proposed = next[field];
    if (EDITABLE_TEXT.has(field)) {
      const text = typeof proposed === "string" ? proposed.replace(/\s+/gu, " ").trim() : "";
      if (text) {
        result[field] =
          field === "tag" ? text.toLowerCase().slice(0, 40) : field === "name" ? text.slice(0, 80) : text.slice(0, 400);
      }
      continue;
    }
    if (field === "content") {
      // Review shows the whole text and lets you edit it; line breaks stay, an emptied text keeps nothing.
      const text = typeof proposed === "string" ? proposed.replace(/\r\n/gu, "\n").trim() : "";
      if (text) result[field] = text.slice(0, MAX_REVIEW_CONTENT);
      continue;
    }
    if (field === "fieldEdits") {
      const allowed = normalizeFieldEdits(value);
      const kept = normalizeFieldEdits(proposed).flatMap((edit) => {
        const known = allowed.find((item) => item.field.toLowerCase() === edit.field.toLowerCase());
        return known ? [{ ...known, to: edit.to }] : [];
      });
      const folded = foldFieldEdits([], kept);
      if (folded.length > 0) result[field] = folded;
      continue;
    }
    if (EDITABLE_LISTS.has(field)) {
      const allowed = new Set((Array.isArray(value) ? value : []).filter((item) => typeof item === "string"));
      const kept = [...new Set((Array.isArray(proposed) ? proposed : []).filter((item) => allowed.has(item)))];
      if (kept.length > 0) result[field] = kept;
      continue;
    }
    if (field === "wholeWords") {
      // A whole-words card lists entries; you can leave single ones out.
      const known = new Map(
        (Array.isArray(value) ? value : [])
          .map((item) => asRecord(item))
          .filter((item) => typeof item.id === "string")
          .map((item) => [item.id as string, item] as const),
      );
      const kept: Record<string, unknown>[] = [];
      for (const raw of Array.isArray(proposed) ? proposed : []) {
        const id = asRecord(raw).id;
        const item = typeof id === "string" ? known.get(id) : undefined;
        if (item && !kept.includes(item)) kept.push(item);
      }
      if (kept.length > 0) result[field] = kept;
      continue;
    }
    if (field === "addLinks") {
      const byKey = new Map(
        (Array.isArray(value) ? value : [])
          .map((link) => asRecord(link))
          .filter((link) => typeof link.key === "string")
          .map((link) => [link.key as string, link] as const),
      );
      const kept = sanitizeReviewLinks(proposed, byKey, sourceRef);
      if (kept.length > 0) result[field] = kept;
      continue;
    }
    result[field] = value;
  }
  return result;
}

function factsOf(patch: Record<string, unknown>): string[] {
  return Array.isArray(patch.newFacts)
    ? patch.newFacts.filter((fact): fact is string => typeof fact === "string" && fact.trim().length > 0)
    : [];
}

/** Fold fields by name, retaining the first spelling and baseline and the latest value. Legacy facts stay. */
export async function appendProposalFieldEdits(
  documents: LorebookManagerDocumentStore,
  proposal: LmProposal,
  edits: readonly LmFieldEdit[],
  sourceMessageRefs: LmProposal["sourceMessageRefs"],
): Promise<LmProposal | null> {
  const doc = await documents.getById(LOREBOOK_MANAGER_PACKAGE_ID, proposal.id);
  const current = doc && doc.kind === PROPOSAL_DOC_KIND ? toProposal(doc.id, doc.revision, doc.data) : null;
  if (!current || current.status !== "pending") return null;
  const fieldEdits = foldFieldEdits(normalizeFieldEdits(current.patch.fieldEdits), edits);
  const refs = [...current.sourceMessageRefs];
  for (const ref of sourceMessageRefs) {
    if (!refs.some((known) => known.messageId === ref.messageId && known.swipeIndex === ref.swipeIndex)) refs.push(ref);
  }
  const next: LmProposal = {
    ...current,
    patch: { ...current.patch, fieldEdits },
    sourceMessageRefs: refs,
  };
  const updated = await documents.update({
    id: next.id,
    packageId: LOREBOOK_MANAGER_PACKAGE_ID,
    expectedRevision: current.revision,
    name: next.entryName || "Lorebook change",
    description: "",
    data: proposalData(next),
    updatedAt: new Date().toISOString(),
  });
  return updated ? { ...next, revision: updated.revision } : null;
}

export async function createProposal(
  documents: LorebookManagerDocumentStore,
  input: LmProposalInput,
  now = new Date().toISOString(),
): Promise<LmProposal> {
  if ((input.kind === "update_entry" || input.kind === "change_links") && !input.targetEntryId) {
    throw new CompendiumStoreError("An update needs targetEntryId", 400);
  }
  if (input.kind === "change_links" && !readLinkChangePatch(input.patch)) {
    throw new CompendiumStoreError("A link change needs its change and writes", 400);
  }
  const id = `proposal:${crypto.randomUUID()}`;
  const proposal: LmProposal = {
    id,
    revision: 1,
    kind: input.kind,
    status: "pending",
    lorebookId: input.lorebookId,
    targetEntryId: input.targetEntryId ?? null,
    entryName: input.entryName,
    patch: { ...input.patch },
    reason: input.reason ?? "",
    source: input.source,
    compendiumId: input.compendiumId ?? null,
    chatId: input.chatId ?? null,
    sourceMessageRefs: input.sourceMessageRefs ?? [],
    duplicateOfEntryId: input.duplicateOfEntryId ?? null,
    ...(input.reread ? { reread: true } : {}),
    ...(input.fill ? { fill: true } : {}),
    ...(input.fillBase ? { fillBase: input.fillBase } : {}),
    ...(input.fillDescriptionBase ? { fillDescriptionBase: input.fillDescriptionBase } : {}),
    before: null,
    after: null,
    appliedBy: null,
    appliedEntryId: null,
    createdAt: now,
    decidedAt: null,
  };
  const created = await documents.create({
    id,
    packageId: LOREBOOK_MANAGER_PACKAGE_ID,
    kind: PROPOSAL_DOC_KIND,
    name: input.entryName || "Lorebook change",
    description: "",
    data: proposalData(proposal),
    createdAt: now,
    updatedAt: now,
  });
  return { ...proposal, revision: created.revision };
}

export async function listProposals(
  documents: LorebookManagerDocumentStore,
  status?: LmProposalStatus,
): Promise<LmProposal[]> {
  const docs = await documents.list(LOREBOOK_MANAGER_PACKAGE_ID, PROPOSAL_DOC_KIND);
  return docs
    .map((doc) => toProposal(doc.id, doc.revision, doc.data))
    .filter((proposal): proposal is LmProposal => proposal !== null && (!status || proposal.status === status))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Keep recent decisions for Activity and Undo, without deleting waiting suggestions. */
export async function pruneDecidedProposals(documents: LorebookManagerDocumentStore, keep = 500): Promise<void> {
  const decided = (await listProposals(documents))
    .filter((proposal) => proposal.status !== "pending")
    .sort((a, b) => (b.decidedAt || b.createdAt).localeCompare(a.decidedAt || a.createdAt));
  for (const proposal of decided.slice(Math.max(0, keep))) {
    await documents.remove(LOREBOOK_MANAGER_PACKAGE_ID, proposal.id, proposal.revision).catch(() => undefined);
  }
}

let decisionsSincePrune = 0;

async function loadPending(documents: LorebookManagerDocumentStore, id: string): Promise<LmProposal> {
  const doc = await documents.getById(LOREBOOK_MANAGER_PACKAGE_ID, id);
  const proposal = doc && doc.kind === PROPOSAL_DOC_KIND ? toProposal(doc.id, doc.revision, doc.data) : null;
  if (!proposal) throw new CompendiumStoreError("Suggestion not found", 404);
  if (proposal.status !== "pending") throw new CompendiumStoreError("This suggestion was already handled", 409);
  return proposal;
}

async function saveDecision(documents: LorebookManagerDocumentStore, next: LmProposal): Promise<LmProposal> {
  const updated = await documents.update({
    id: next.id,
    packageId: LOREBOOK_MANAGER_PACKAGE_ID,
    expectedRevision: next.revision,
    name: next.entryName || "Lorebook change",
    description: "",
    data: proposalData(next),
    updatedAt: new Date().toISOString(),
  });
  if (!updated) throw new CompendiumStoreError("Suggestion changed meanwhile; reload and try again", 409);
  // In the background: the first prune on a long-used install may remove thousands, and the click shouldn't wait.
  if (++decisionsSincePrune % 25 === 0) void pruneDecidedProposals(documents).catch(() => undefined);
  return { ...next, revision: updated.revision };
}

export async function dismissProposal(documents: LorebookManagerDocumentStore, id: string): Promise<LmProposal> {
  beginDecision(id);
  try {
    const proposal = await loadPending(documents, id);
    return await saveDecision(documents, { ...proposal, status: "dismissed", decidedAt: new Date().toISOString() });
  } finally {
    deciding.delete(id);
  }
}

/**
 * Apply one suggestion through the Engine. For an update, the fields it changes are snapshotted first (`before`), so
 * Activity can offer Undo later. The Engine refuses a locked entry; that error is reported, and the suggestion stays
 * pending.
 */
export async function applyProposal(
  runtime: LorebookManagerRuntimeHost,
  id: string,
  /** The suggestion as trimmed in Review; see `narrowPatch`. The applied suggestion keeps this version. */
  edits?: unknown,
  /** The revision the edits were made on: a suggestion that grew meanwhile (more facts) is refused, not cut. */
  editedRevision?: number,
  appliedBy: "manual" | "automatic" = "manual",
  extraLinks?: unknown,
): Promise<LmProposal> {
  beginDecision(id);
  try {
    const documents = runtime.persistence.documents;
    const { createLorebookEntry, updateLorebookEntry, listLorebooks } = runtime.resources;
    if (typeof createLorebookEntry !== "function" || typeof updateLorebookEntry !== "function") {
      throw new CompendiumStoreError("Applying suggestions needs a newer Marinara Engine (Capability API 1.849)", 501);
    }
    const loaded = await loadPending(documents, id);
    if (
      (edits !== undefined || extraLinks !== undefined) &&
      editedRevision !== undefined &&
      editedRevision !== loaded.revision
    ) {
      throw new CompendiumStoreError("This suggestion changed while you edited it; check it again", 409);
    }
    if (loaded.kind === "change_links") return await applyLinkChange(runtime, loaded, edits, appliedBy, extraLinks);
    const proposal =
      edits === undefined
        ? { ...loaded, patch: { ...loaded.patch } }
        : { ...loaded, patch: narrowPatch(loaded.patch, edits, `lore:${loaded.targetEntryId ?? ""}`) };
    const links = sanitizeExtraLinks(extraLinks, proposal.patch, `lore:${proposal.targetEntryId ?? ""}`);
    if (links.length > 0) {
      if (proposal.kind !== "update_entry") throw new CompendiumStoreError("Extra links need an existing entry", 400);
      proposal.patch.addLinks = [...(Array.isArray(proposal.patch.addLinks) ? proposal.patch.addLinks : []), ...links];
    }
    if (Object.keys(proposal.patch).length === 0) {
      throw new CompendiumStoreError("Nothing is left to apply; dismiss the suggestion instead", 400);
    }
    if (proposal.kind === "create_entry" && typeof loaded.patch.content === "string" && !proposal.patch.content) {
      throw new CompendiumStoreError("A new entry needs its content", 400);
    }
    const decidedAt = new Date().toISOString();
    const appliedDecision = async (next: LmProposal): Promise<LmProposal> => {
      return saveDecision(documents, { ...next, appliedBy });
    };

    if (proposal.kind === "create_entry") {
      const created = await createLorebookEntry(proposal.lorebookId, { name: proposal.entryName, ...proposal.patch });
      try {
        return await appliedDecision({
          ...proposal,
          status: "applied",
          // Only what this create wrote: the Engine may rewrite other fields (embedding, updatedAt) in the background.
          after: structuredClone(
            Object.fromEntries(["name", ...Object.keys(proposal.patch)].map((key) => [key, created.data[key] ?? null])),
          ),
          appliedEntryId: created.id,
          decidedAt,
        });
      } catch (error) {
        await runtime.resources.removeLorebookEntry?.(created.id).catch(() => undefined);
        throw error;
      }
    }

    if (proposal.kind === "update_book") {
      // Whole words on, entry by entry: one the Engine refuses (locked meanwhile, deleted) is left out of what's applied.
      const listed = Array.isArray(proposal.patch.wholeWords) ? proposal.patch.wholeWords.map(asRecord) : [];
      const applied: Record<string, unknown>[] = [];
      for (const item of listed) {
        if (typeof item.id !== "string") continue;
        try {
          if (await updateLorebookEntry(item.id, { matchWholeWords: true })) applied.push(item);
        } catch {
          // Locked or gone: the rest still apply.
        }
      }
      if (applied.length === 0) throw new CompendiumStoreError("None of these entries could be changed", 409);
      // Entries you left out in Review are kept apart, so the next card doesn't list them again. One the Engine refused
      // (locked, a failed write) is neither: a later card may list it again.
      const kept = new Set(listed.map((item) => item.id));
      const original = Array.isArray(loaded.patch.wholeWords) ? loaded.patch.wholeWords.map(asRecord) : [];
      const leftOut = original.filter((item) => typeof item.id === "string" && !kept.has(item.id));
      try {
        return await appliedDecision({
          ...proposal,
          patch: { wholeWords: applied, ...(leftOut.length > 0 ? { leftOut } : {}) },
          status: "applied",
          before: Object.fromEntries(applied.map((item) => [item.id as string, { matchWholeWords: false }])),
          after: Object.fromEntries(applied.map((item) => [item.id as string, { matchWholeWords: true }])),
          decidedAt,
        });
      } catch (error) {
        for (const item of applied)
          await updateLorebookEntry(item.id as string, { matchWholeWords: false }).catch(() => undefined);
        throw error;
      }
    }

    const [book] = await listLorebooks([proposal.lorebookId]);
    const current = (book?.entries ?? [])
      .map((entry) => asRecord(entry))
      .find((entry) => entry.id === proposal.targetEntryId);
    if (!current) throw new CompendiumStoreError("The entry this suggestion changes no longer exists", 404);
    // The links written leave out the ones a pair already holds; the applied suggestion still records what you approved.
    let allBooks: Awaited<ReturnType<typeof listLorebooks>> | null = null;
    let writePatch = proposal.patch;
    if (Array.isArray(proposal.patch.addLinks) && proposal.patch.addLinks.length > 0) {
      allBooks = await listLorebooks();
      const entries = allBooks.flatMap((b) => b.entries.map((entry) => asRecord(entry)));
      const addLinks = withoutPairLinked(proposal.patch.addLinks, current, entries);
      if (addLinks.length < proposal.patch.addLinks.length) {
        const { addLinks: _refused, ...rest } = proposal.patch;
        writePatch = addLinks.length > 0 ? { ...rest, addLinks } : rest;
        if (Object.keys(writePatch).length === 0) {
          throw new CompendiumStoreError(
            "These entries already link to each other; dismiss the suggestion instead",
            409,
          );
        }
      }
    }
    // Resolve field edits and legacy facts against the full content as it is now.
    const {
      newFacts: _newFacts,
      fieldEdits: _fieldEdits,
      replaceProse: _replaceProse,
      ...fields
    } = resolveScribeAdditions(writePatch, current, proposal);
    if (typeof fields.name === "string" && proposal.source === "scribe_weaver") {
      const currentName = typeof current.name === "string" ? current.name.trim() : "";
      const expectedName = proposal.entryName.trim();
      const nextName = fields.name.replace(/\s+/gu, " ").trim().slice(0, 80);
      if (!nextName || (expectedName && comparableFact(currentName) !== comparableFact(expectedName))) {
        delete fields.name;
      } else {
        const collision = (book?.entries ?? []).some((entry) => {
          const rec = asRecord(entry);
          return (
            rec.id !== proposal.targetEntryId &&
            typeof rec.name === "string" &&
            comparableFact(rec.name) === comparableFact(nextName)
          );
        });
        if (collision) throw new CompendiumStoreError("Another entry in this lorebook already has that title", 409);
        fields.name = nextName;
      }
    }
    const facts = factsOf(proposal.patch);
    const content = typeof current.content === "string" ? current.content : "";
    // A blank line ("Age:" or "Age: —") counts as missing; leading prose counts as the Description. With a field
    // listed twice, the first line is the one edits read and write (`sheetFieldEdits`, `applyFieldEdits`).
    const present = populatedSheetFields(content);
    const currentLineValues = sheetLineValues(content);
    const replaceProse = proposal.source === "scribe_weaver" && proposal.patch.replaceProse === true;
    // Scribe fills missing lines only (unless explicitly converting prose to a sheet). A fill may also replace a line
    // it saw (`from`), checked below.
    const fieldEdits = normalizeFieldEdits(proposal.patch.fieldEdits).filter(
      (edit) =>
        proposal.source !== "scribe_weaver" ||
        !present.has(edit.field.toLowerCase()) ||
        (replaceProse && edit.field.toLowerCase() === LM_SHEET_LEAD.toLowerCase()) ||
        (proposal.fill === true && isPopulatedSheetValue(edit.from)),
    );
    // An edit that saw a value applies only while the line still reads it, also when you apply by hand. Automatic
    // Loresmith applies are stricter: a line written meanwhile also stops a "new line" edit.
    const staleEdit = fieldEdits.find((edit) => {
      const currentVal = currentLineValues.get(edit.field.toLowerCase());
      if (edit.from !== null) {
        // A deleted line is a change too; a value made only of symbols ("—", "?") is compared as typed.
        if (currentVal === undefined) return true;
        const seen = comparableFact(edit.from);
        return seen ? comparableFact(currentVal) !== seen : currentVal.trim() !== edit.from.trim();
      }
      return (
        appliedBy === "automatic" &&
        proposal.source === "loresmith" &&
        currentVal !== undefined &&
        isPopulatedSheetValue(currentVal)
      );
    });
    if (staleEdit) {
      throw new CompendiumStoreError(
        `“${staleEdit.field}” changed since this suggestion was made; leave it out or dismiss the suggestion`,
        409,
      );
    }
    // A Fill entry rewrite replaces the whole text: only while the entry still reads what the model saw.
    if (
      proposal.fill === true &&
      typeof fields.content === "string" &&
      fillContentHash(content) !== proposal.fillBase
    ) {
      throw new CompendiumStoreError(
        "The entry's text changed since this suggestion was made; dismiss it and fill the entry again",
        409,
      );
    }
    // A fill's summary replaces the one it saw: only while the entry still has it.
    if (
      proposal.fill === true &&
      typeof fields.description === "string" &&
      proposal.fillDescriptionBase &&
      fillContentHash(typeof current.description === "string" ? current.description : "") !==
        proposal.fillDescriptionBase
    ) {
      throw new CompendiumStoreError(
        "The entry's summary changed since this suggestion was made; leave it out or dismiss the suggestion",
        409,
      );
    }
    // Ordinary Scribe fills and renames stay tidied; Fill entry brings new facts for Scribe & Weaver to check.
    const scribeFill =
      proposal.source === "scribe_weaver" &&
      !proposal.fill &&
      (fieldEdits.length > 0 || typeof fields.name === "string");
    const scribeSettings = scribeFill ? await scribeSettingsForProposal(proposal) : undefined;
    const entryMetaFor = (data: Record<string, unknown>) => ({
      id: proposal.targetEntryId ?? "",
      name: typeof data.name === "string" ? data.name : "",
      tag: typeof data.tag === "string" ? data.tag : "",
      ...(typeof data.outletName === "string" ? { outletName: data.outletName } : {}),
      ...(typeof data.position === "number" ? { position: data.position } : {}),
      content: typeof data.content === "string" ? data.content : "",
      relationships: asRecord(data.relationships) as Record<string, string>,
      ...classifyEntryWithFallback(
        typeof data.tag === "string" ? data.tag : "",
        typeof book?.data.category === "string" ? book.data.category : "",
      ),
    });
    const convertingProse =
      replaceProse && fieldEdits.some((edit) => edit.field.toLowerCase() === LM_SHEET_LEAD.toLowerCase());
    const nextContent = convertingProse
      ? replaceProseWithSheet(
          fieldEdits,
          scribeSettings
            ? scribeSheetFields(entryMetaFor(current), scribeSettings.sheets, scribeSettings.placement)
            : undefined,
        )
      : applyFieldEdits(mergeNewFacts(content, facts), fieldEdits);
    const patch = facts.length > 0 || fieldEdits.length > 0 ? { ...fields, content: nextContent } : fields;
    const reverseLinks = Array.isArray(writePatch.addLinks)
      ? writePatch.addLinks
          .map((raw) => asRecord(raw))
          // An old suggestion's "both" writes this entry's link only: a pair holds one link.
          .filter((link) => link.direction === "in" && typeof link.relation === "string")
          .flatMap((link) => {
            const parsed = typeof link.key === "string" ? parseEntityRef(link.key) : null;
            return parsed?.kind === "lore" && parsed.id !== proposal.targetEntryId
              ? [{ targetId: parsed.id, relation: link.relation as string }]
              : [];
          })
      : [];
    if (reverseLinks.length > 0 && "relationships" in patch) {
      const cleanTargetRel = asRecord(patch.relationships);
      const hadAnyBefore = Object.keys(asRecord(current.relationships)).length > 0;
      const keysMatchCurrent =
        Object.keys(cleanTargetRel).length === Object.keys(asRecord(current.relationships)).length &&
        Object.entries(cleanTargetRel).every(([k, v]) => asRecord(current.relationships)[k] === v);
      if (keysMatchCurrent && (hadAnyBefore || Object.keys(cleanTargetRel).length === 0)) {
        delete patch.relationships;
      }
    }
    if (Object.keys(patch).length === 0 && reverseLinks.length === 0) {
      if (writePatch !== proposal.patch)
        throw new CompendiumStoreError("These entries already link to each other; dismiss the suggestion instead", 409);
      if ("fieldEdits" in proposal.patch)
        throw new CompendiumStoreError("Nothing is left to apply; dismiss the suggestion instead", 400);
    }
    const before = structuredClone(Object.fromEntries(Object.keys(patch).map((key) => [key, current[key] ?? null])));
    const hashOf = (data: Record<string, unknown>) =>
      scribeHash(
        entryMetaFor(data),
        scribeSettings?.sheets,
        scribeSettings?.placement,
        scribeSettings?.scribe.proseMode,
      );
    const preApplyHash = scribeFill ? hashOf(current) : "";
    let postApplyHash = "";
    let after: Record<string, unknown> = {};
    const reverseApplied: Array<{ entryId: string; key: string; relation: string; prevRels: Record<string, string> }> =
      [];
    let applied: LmProposal;
    let sourceApplied = false;
    try {
      if (Object.keys(patch).length > 0 || reverseLinks.length === 0) {
        const updated = await updateLorebookEntry(proposal.targetEntryId!, patch);
        if (!updated) throw new CompendiumStoreError("The entry this suggestion changes no longer exists", 404);
        sourceApplied = true;
        after = structuredClone(Object.fromEntries(Object.keys(patch).map((key) => [key, updated.data[key] ?? null])));
        if (scribeFill) postApplyHash = hashOf(updated.data);
      }
      if (reverseLinks.length > 0) {
        allBooks ??= await listLorebooks();
        const entriesById = new Map<string, Record<string, unknown>>();
        for (const b of allBooks) {
          for (const e of b.entries) {
            const rec = asRecord(e);
            if (typeof rec.id === "string") entriesById.set(rec.id, rec);
          }
        }
        const sourceRef = `lore:${proposal.targetEntryId!}`;
        for (const rev of reverseLinks) {
          const targetEntry = entriesById.get(rev.targetId);
          if (!targetEntry) throw new CompendiumStoreError("A linked target entry no longer exists", 404);
          if (targetEntry.locked === true) throw new CompendiumStoreError("A linked entry is locked", 409);
          const prevRels: Record<string, string> = {};
          for (const [k, v] of Object.entries(asRecord(targetEntry.relationships))) {
            if (typeof v === "string") prevRels[k] = v;
          }
          const alreadyLinked = Object.keys(prevRels).some((k) => parseEntityRef(k)?.ref === sourceRef);
          if (!alreadyLinked) {
            const writeKey = proposal.targetEntryId!;
            const nextRels = { ...prevRels, [writeKey]: rev.relation };
            const updatedTarget = await updateLorebookEntry(rev.targetId, { relationships: nextRels });
            if (!updatedTarget) throw new CompendiumStoreError("The linked target entry no longer exists", 404);
            reverseApplied.push({ entryId: rev.targetId, key: writeKey, relation: rev.relation, prevRels });
            // Update cached snapshot in case the same proposal references the same target twice.
            entriesById.set(rev.targetId, { ...targetEntry, relationships: nextRels });
          }
        }
      }
      const recordedReverse = reverseApplied.map(({ entryId, key, relation }) => ({ entryId, key, relation }));
      applied = await appliedDecision({
        ...proposal,
        ...(proposal.source === "scribe_weaver" && "fieldEdits" in proposal.patch
          ? {
              patch:
                fieldEdits.length > 0
                  ? { ...proposal.patch, fieldEdits }
                  : Object.fromEntries(Object.entries(proposal.patch).filter(([key]) => key !== "fieldEdits")),
            }
          : {}),
        status: "applied",
        before,
        after,
        appliedEntryId: proposal.targetEntryId,
        ...(recordedReverse.length > 0 ? { reverseLinks: recordedReverse } : {}),
        decidedAt,
      });
    } catch (error) {
      // Roll back partial writes so a failed apply leaves neither dangling source nor reverse links.
      for (const written of [...reverseApplied].reverse()) {
        await updateLorebookEntry(written.entryId, { relationships: written.prevRels }).catch(() => undefined);
      }
      if (sourceApplied && Object.keys(before).length > 0) {
        await updateLorebookEntry(proposal.targetEntryId!, before).catch(() => undefined);
      }
      if (error instanceof CompendiumStoreError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new CompendiumStoreError(message || "The Engine refused this change", 409);
    }

    if (scribeFill && preApplyHash !== postApplyHash) await advanceScribeFill(applied, preApplyHash, postApplyHash);
    return applied;
  } finally {
    deciding.delete(id);
  }
}

/** Every lorebook entry by id, read fresh: a link change's two entries can sit in different books. */
async function entriesById(runtime: LorebookManagerRuntimeHost): Promise<Map<string, Record<string, unknown>>> {
  const entries = new Map<string, Record<string, unknown>>();
  for (const book of await runtime.resources.listLorebooks()) {
    for (const raw of book.entries) {
      const entry = asRecord(raw);
      if (typeof entry.id === "string") entries.set(entry.id, entry);
    }
  }
  return entries;
}

function changeEnd(entry: Record<string, unknown>): LinkChangeEnd {
  const id = String(entry.id);
  return {
    id,
    name: typeof entry.name === "string" && entry.name ? entry.name : id,
    relationships: stringRelationships(entry),
  };
}

/** The entry at a link's far end: the lore entry, or the first entry linked to the card or persona the ref names. */
export function linkedEntryOf(
  ref: string,
  entries: ReadonlyMap<string, Record<string, unknown>>,
): Record<string, unknown> | null {
  const parsed = parseEntityRef(ref);
  if (!parsed) return null;
  if (parsed.kind === "lore") return entries.get(parsed.id) ?? null;
  for (const entry of entries.values()) {
    if (representedEntityRefs(stringRelationships(entry)).some((entity) => entity.ref === parsed.ref)) return entry;
  }
  return null;
}

function engineError(error: unknown, fallback: string): CompendiumStoreError {
  if (error instanceof CompendiumStoreError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new CompendiumStoreError(message || fallback, 409);
}

/** Put back the relationships these entries had, last written first. Best effort: it runs after a failure. */
async function restoreRelationships(
  runtime: LorebookManagerRuntimeHost,
  written: ReadonlyArray<{ entryId: string; relationships: Record<string, string> }>,
): Promise<void> {
  for (const item of [...written].reverse()) {
    await runtime.resources
      .updateLorebookEntry?.(item.entryId, { relationships: item.relationships })
      .catch(() => undefined);
  }
}

/**
 * Make link writes, one Engine write per entry, entries in the order they first appear (the builder puts the safe one
 * first). Each patches the entry's relationships as just read. A failure puts back the entries already written and
 * throws; on success the entries' previous relationships come back, for a rollback after a later failure.
 */
async function writeLinkWrites(
  runtime: LorebookManagerRuntimeHost,
  entries: ReadonlyMap<string, Record<string, unknown>>,
  writes: readonly LmLinkWrite[],
): Promise<Array<{ entryId: string; relationships: Record<string, string> }>> {
  const update = runtime.resources.updateLorebookEntry;
  if (typeof update !== "function") {
    throw new CompendiumStoreError("Changing links needs a newer Marinara Engine (Capability API 1.849)", 501);
  }
  const written: Array<{ entryId: string; relationships: Record<string, string> }> = [];
  try {
    for (const entryId of new Set(writes.map((write) => write.entryId))) {
      const previous = stringRelationships(entries.get(entryId) ?? {});
      const next = { ...previous };
      for (const write of writes) {
        if (write.entryId !== entryId) continue;
        if (write.to === null) delete next[write.key];
        else next[write.key] = write.to;
      }
      if (!(await update(entryId, { relationships: next }))) {
        throw new CompendiumStoreError("An entry this change writes no longer exists", 404);
      }
      written.push({ entryId, relationships: previous });
    }
  } catch (error) {
    await restoreRelationships(runtime, written);
    throw engineError(error, "The Engine refused this change");
  }
  return written;
}

/** Every entry the writes touch exists and is unlocked; checked before the first write. */
function assertWritable(
  entries: ReadonlyMap<string, Record<string, unknown>>,
  writes: readonly LmLinkWrite[],
  gone: string,
): void {
  for (const entryId of new Set(writes.map((write) => write.entryId))) {
    const entry = entries.get(entryId);
    if (!entry) throw new CompendiumStoreError(gone, 409);
    if (entry.locked === true) throw new CompendiumStoreError(`${changeEnd(entry).name} is locked`, 409);
  }
}

/**
 * Apply a link change card (R1 Part 2). Never automatic. Its writes are built again from both entries as they are now
 * and must equal the stored ones, exact before values included, so a link edited, a copy pinned or a second link added
 * since refuses it. Review may pick the pull setting (`{ pull }`, for a Weak link retyped to a lateral); nothing else
 * is editable. Both entries are checked before either is written; a failed second write, or a failed save of the
 * decision, puts the first back and the card stays pending.
 */
async function applyLinkChange(
  runtime: LorebookManagerRuntimeHost,
  loaded: LmProposal,
  edits: unknown,
  appliedBy: "manual" | "automatic",
  extraLinks: unknown,
): Promise<LmProposal> {
  if (appliedBy === "automatic") throw new CompendiumStoreError("A link change always waits in Review", 409);
  if (extraLinks !== undefined && !(Array.isArray(extraLinks) && extraLinks.length === 0)) {
    throw new CompendiumStoreError("A link change takes no extra links", 400);
  }
  const stored = readLinkChangePatch(loaded.patch);
  if (!stored) throw new CompendiumStoreError("This suggestion can't be read; dismiss it", 400);
  const edit = edits === undefined ? {} : asRecord(edits);
  if (Object.keys(edit).some((field) => field !== "pull")) {
    throw new CompendiumStoreError("Only a link change's pull setting can be edited", 400);
  }
  const pull = edit.pull;
  if (pull !== undefined && pull !== null && pull !== "pin" && pull !== "weak") {
    throw new CompendiumStoreError("Invalid pull setting", 400);
  }
  const { change } = stored;
  const entries = await entriesById(runtime);
  const holder = entries.get(change.holderId);
  if (!holder) throw new CompendiumStoreError("The entry that stores this link no longer exists", 404);
  // The far end the card was made with; the builder checks it still answers to the key (a card it no longer links to
  // refuses). A card that had no linked entry and has one now is a change too.
  const other = change.otherId ? (entries.get(change.otherId) ?? null) : linkedEntryOf(change.otherRef, entries);
  const changed = "These links changed since this suggestion was made; dismiss it and look again";
  if ((other ? String(other.id) : null) !== change.otherId) throw new CompendiumStoreError(changed, 409);
  const build = (override?: "pin" | "weak" | null) =>
    buildLinkChange({
      action: change.action,
      holder: changeEnd(holder),
      key: change.key,
      other: other ? changeEnd(other) : null,
      relation: change.nextRelation,
      otherName: change.otherName,
      ...(override !== undefined ? { pull: override } : {}),
    });
  const fresh = build();
  if ("error" in fresh) throw new CompendiumStoreError(fresh.error, 409);
  if (!isDeepStrictEqual(fresh.writes, stored.writes)) throw new CompendiumStoreError(changed, 409);
  const final = pull === undefined ? fresh : build(pull as "pin" | "weak" | null);
  if ("error" in final) throw new CompendiumStoreError(final.error, 400);
  assertWritable(entries, final.writes, "An entry this change writes no longer exists");
  const written = await writeLinkWrites(runtime, entries, final.writes);
  try {
    return await saveDecision(runtime.persistence.documents, {
      ...loaded,
      patch: { change: final.change, writes: final.writes },
      status: "applied",
      before: null,
      after: null,
      appliedBy,
      appliedEntryId: change.holderId,
      decidedAt: new Date().toISOString(),
    });
  } catch (error) {
    await restoreRelationships(runtime, written);
    throw error;
  }
}

/**
 * Undo a link change: every key goes back to its value before, and only when every key still reads what Apply wrote.
 * A later edit on any of them refuses it (putting back half a change could leave a flipped pair with no link, or drop
 * the pin a cleared copy held). Also refused when an entry is gone or locked, or when the pair would end with more
 * links than it held before the change (at least one may stay).
 */
async function undoLinkChange(runtime: LorebookManagerRuntimeHost, proposal: LmProposal): Promise<LmProposal> {
  const stored = readLinkChangePatch(proposal.patch);
  if (!stored) throw new CompendiumStoreError("Undo is unavailable for this suggestion", 409);
  const { change } = stored;
  const entries = await entriesById(runtime);
  assertWritable(entries, stored.writes, "Changed since: an entry this change wrote no longer exists");
  const valueNow = (write: LmLinkWrite) => stringRelationships(entries.get(write.entryId)!)[write.key] ?? null;
  if (stored.writes.some((write) => valueNow(write) !== write.to)) {
    throw new CompendiumStoreError("Changed since: Undo would overwrite newer edits", 409);
  }
  const back = reversedLinkWrites(stored.writes);
  const restored = (entry: Record<string, unknown> | null | undefined): LinkChangeEnd | null => {
    if (!entry) return null;
    const end = changeEnd(entry);
    const relationships = { ...end.relationships };
    for (const write of back) {
      if (write.entryId !== end.id) continue;
      if (write.to === null) delete relationships[write.key];
      else relationships[write.key] = write.to;
    }
    return { ...end, relationships };
  };
  // The far end as Apply finds it: a card that has a linked entry now counts through it.
  const otherNow = change.otherId ? entries.get(change.otherId) : linkedEntryOf(change.otherRef, entries);
  const holder = restored(entries.get(change.holderId));
  if (holder && pairLinkCount(holder, restored(otherNow), change.otherRef) > Math.max(1, change.pairLinks)) {
    throw new CompendiumStoreError(
      `Changed since: Undo would leave ${change.holderName} and ${change.otherName} with two links`,
      409,
    );
  }
  const written = await writeLinkWrites(runtime, entries, back);
  try {
    return await saveDecision(runtime.persistence.documents, { ...proposal, status: "undone" });
  } catch (error) {
    await restoreRelationships(runtime, written);
    throw error;
  }
}

// Keep each proposal's Engine writes and document decision in one critical section.
const deciding = new Set<string>();

function beginDecision(id: string): void {
  if (deciding.has(id)) throw new CompendiumStoreError("A decision is already in progress", 409);
  deciding.add(id);
}

export async function undoProposal(runtime: LorebookManagerRuntimeHost, id: string): Promise<LmProposal> {
  beginDecision(id);
  try {
    const documents = runtime.persistence.documents;
    const doc = await documents.getById(LOREBOOK_MANAGER_PACKAGE_ID, id);
    const proposal = doc && doc.kind === PROPOSAL_DOC_KIND ? toProposal(doc.id, doc.revision, doc.data) : null;
    if (!proposal) throw new CompendiumStoreError("Suggestion not found", 404);
    if (proposal.status !== "applied") throw new CompendiumStoreError("This suggestion cannot be undone again", 409);
    if (proposal.kind === "change_links") return await undoLinkChange(runtime, proposal);
    if (!proposal.after || proposal.kind === "update_book") {
      throw new CompendiumStoreError("Undo is unavailable for this suggestion", 409);
    }
    const [book] = await runtime.resources.listLorebooks([proposal.lorebookId]);
    const current = (book?.entries ?? []).map(asRecord).find((entry) => entry.id === proposal.appliedEntryId);
    if (
      !current ||
      !Object.entries(proposal.after).every(([key, value]) => isDeepStrictEqual(current[key] ?? null, value))
    ) {
      throw new CompendiumStoreError("Changed since: Undo would overwrite newer edits", 409);
    }
    if (current.locked === true) throw new CompendiumStoreError("This entry is locked", 409);
    const reverseEntries = proposal.reverseLinks ?? [];
    const reverseRollbacks: Array<{
      entryId: string;
      prevRels: Record<string, string>;
      restoredRels: Record<string, string>;
    }> = [];
    if (reverseEntries.length > 0) {
      const allBooks = await runtime.resources.listLorebooks();
      const entriesById = new Map<string, Record<string, unknown>>();
      for (const b of allBooks) {
        for (const e of b.entries) {
          const rec = asRecord(e);
          if (typeof rec.id === "string") entriesById.set(rec.id, rec);
        }
      }
      for (const rev of reverseEntries) {
        const targetEntry = entriesById.get(rev.entryId);
        if (!targetEntry) throw new CompendiumStoreError("Changed since: linked entry no longer exists", 409);
        if (targetEntry.locked === true) throw new CompendiumStoreError("A linked entry is locked", 409);
        const currentRels: Record<string, string> = {};
        for (const [k, v] of Object.entries(asRecord(targetEntry.relationships))) {
          if (typeof v === "string") currentRels[k] = v;
        }
        if (currentRels[rev.key] !== rev.relation) {
          throw new CompendiumStoreError("Changed since: Undo would overwrite newer edits", 409);
        }
        const restoredRels = { ...currentRels };
        delete restoredRels[rev.key];
        reverseRollbacks.push({ entryId: rev.entryId, prevRels: currentRels, restoredRels });
      }
    }
    try {
      if (proposal.kind === "create_entry") {
        if (!runtime.resources.removeLorebookEntry) {
          throw new CompendiumStoreError("Undo needs an Engine with resources.removeLorebookEntry", 501);
        }
        await runtime.resources.removeLorebookEntry(proposal.appliedEntryId!);
      } else {
        if (!proposal.before || !runtime.resources.updateLorebookEntry) {
          throw new CompendiumStoreError("Undo is unavailable for this suggestion", 409);
        }
        if (Object.keys(proposal.before).length > 0 || reverseRollbacks.length === 0) {
          if (!(await runtime.resources.updateLorebookEntry(proposal.appliedEntryId!, proposal.before))) {
            throw new CompendiumStoreError("Changed since: Undo would overwrite newer edits", 409);
          }
        }
        for (const rev of reverseRollbacks) {
          if (!(await runtime.resources.updateLorebookEntry(rev.entryId, { relationships: rev.restoredRels }))) {
            throw new CompendiumStoreError("Changed since: Undo would overwrite newer edits", 409);
          }
        }
      }
    } catch (error) {
      if (error instanceof CompendiumStoreError) throw error;
      throw new CompendiumStoreError(error instanceof Error ? error.message : "The Engine refused Undo", 409);
    }
    // Keep the apply time so Undo doesn't move an old change to the top of Activity.
    return await saveDecision(documents, { ...proposal, status: "undone" });
  } finally {
    deciding.delete(id);
  }
}
