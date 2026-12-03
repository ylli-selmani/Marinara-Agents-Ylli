import { comparableFact } from "../../../../shared/src/features/agents/lorebook-manager/names.js";
import type { LmProposal } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  applyFieldEdits,
  isPopulatedSheetValue,
  normalizeFieldEdits,
  parseSheetLines,
} from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
import { summaryText } from "../../../../shared/src/features/agents/lorebook-manager/text-helpers.js";
import { mergeNewFacts } from "./proposals-store.js";
import { mergeKeys } from "./writer-helpers.js";

// An entry as it would read once the cards waiting for it in Review were applied (H2-5.4), so a writer doesn't suggest
// again what already waits. It is a prompt's view only: stale checks and baselines (`from`, `fillBase`,
// `fillDescriptionBase`), the card's `entryName` and the chat mention terms keep reading the stored entry. Waiting links
// are left out: a link nobody accepted yet is no source to write from. Each writer picks the cards it lays over.

export interface EntryText {
  name: string;
  description: string;
  tag: string;
  content: string;
  keys: readonly string[];
}

export interface WaitingView {
  name: string;
  description: string;
  tag: string;
  content: string;
  keys: string[];
  /** Keys a waiting card takes away: a writer shows them as going and doesn't suggest them again. */
  removedKeys: string[];
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Oldest first by time (ISO texts of different precision compare by their instant), then by id. */
function createdOrder(a: LmProposal, b: LmProposal): number {
  const at = Date.parse(a.createdAt);
  const bt = Date.parse(b.createdAt);
  if (!Number.isNaN(at) && !Number.isNaN(bt) && at !== bt) return at - bt;
  return compareText(a.createdAt, b.createdAt) || compareText(a.id, b.id);
}

/** The cards waiting to change one entry, oldest first, so the newest waiting value wins. A new entry has none. */
export function waitingCardsFor(pending: readonly LmProposal[], entryId: string): LmProposal[] {
  if (!entryId) return [];
  return pending
    .filter(
      (proposal) =>
        proposal.status === "pending" && proposal.kind === "update_entry" && proposal.targetEntryId === entryId,
    )
    .sort(createdOrder);
}

const filled = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/**
 * Lays the cards over the entry in the order given, with Apply's rules (`proposals-store.ts`): keys against the name
 * the entry has before the card; a Scribe & Weaver card fills only a blank summary (a fill may replace it), a blank tag
 * and missing sheet lines (a fill also a line it saw), and renames only an entry still named as it saw; new facts or
 * line edits are applied to the text as it is, and only a card without them replaces the text. A card Apply would
 * refuse outright (a stale line, a taken title) is still laid over.
 */
export function overlayWaitingCards(entry: EntryText, cards: readonly LmProposal[]): WaitingView {
  let { name, description, tag, content } = entry;
  let keys = [...entry.keys];
  const removed = new Map<string, string>();
  for (const card of cards) {
    const { patch } = card;
    const scribe = card.source === "scribe_weaver";
    if (Array.isArray(patch.addKeys) || Array.isArray(patch.removeKeys)) {
      const next = mergeKeys(keys, name, patch.addKeys, patch.removeKeys);
      const kept = new Set(next.map(comparableFact));
      for (const key of keys) if (!kept.has(comparableFact(key))) removed.set(comparableFact(key), key);
      for (const key of next) removed.delete(comparableFact(key));
      keys = next;
    }
    if (filled(patch.description) && (!scribe || card.fill === true || !summaryText(description))) {
      description = patch.description;
    }
    if (filled(patch.tag) && (!scribe || !tag.trim())) tag = patch.tag;
    if (typeof patch.name === "string") {
      const next = scribe ? patch.name.replace(/\s+/gu, " ").trim().slice(0, 80) : patch.name;
      const saw = card.entryName.trim();
      if (next.trim() && (!scribe || !saw || comparableFact(name) === comparableFact(saw))) name = next;
    }
    const facts = Array.isArray(patch.newFacts)
      ? patch.newFacts.filter((fact): fact is string => typeof fact === "string" && fact.trim().length > 0)
      : [];
    const present = new Set(
      parseSheetLines(content)
        .filter((line) => isPopulatedSheetValue(line.value))
        .map((line) => line.field.toLowerCase()),
    );
    const edits = normalizeFieldEdits(patch.fieldEdits).filter(
      (edit) =>
        !scribe || !present.has(edit.field.toLowerCase()) || (card.fill === true && isPopulatedSheetValue(edit.from)),
    );
    if (facts.length > 0 || edits.length > 0) content = applyFieldEdits(mergeNewFacts(content, facts), edits);
    else if (typeof patch.content === "string") content = patch.content;
  }
  return { name, description, tag, content, keys, removedKeys: [...removed.values()] };
}
