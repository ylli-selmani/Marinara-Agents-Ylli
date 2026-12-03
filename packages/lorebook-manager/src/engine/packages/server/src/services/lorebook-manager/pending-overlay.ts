import { comparableFact } from "../../../../shared/src/features/agents/lorebook-manager/names.js";
import type { LmProposal } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  applyFieldEdits,
  normalizeFieldEdits,
} from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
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

/** The cards waiting to change one entry, oldest first (created, then id), so the newest waiting value wins. */
export function waitingCardsFor(pending: readonly LmProposal[], entryId: string): LmProposal[] {
  return pending
    .filter(
      (proposal) =>
        proposal.status === "pending" && proposal.kind === "update_entry" && proposal.targetEntryId === entryId,
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

const filled = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** Lays the cards over the entry in the order given, with Apply's rules for text, facts, line edits and keys. */
export function overlayWaitingCards(entry: EntryText, cards: readonly LmProposal[]): WaitingView {
  let { name, description, tag, content } = entry;
  let keys = [...entry.keys];
  const removed = new Map<string, string>();
  for (const { patch } of cards) {
    if (typeof patch.content === "string") content = patch.content;
    const facts = Array.isArray(patch.newFacts)
      ? patch.newFacts.filter((fact): fact is string => typeof fact === "string")
      : [];
    content = mergeNewFacts(content, facts);
    const edits = normalizeFieldEdits(patch.fieldEdits);
    if (edits.length > 0) content = applyFieldEdits(content, edits);
    if (filled(patch.description)) description = patch.description;
    if (filled(patch.name)) name = patch.name.trim();
    if (filled(patch.tag)) tag = patch.tag;
    if (Array.isArray(patch.addKeys) || Array.isArray(patch.removeKeys)) {
      const next = mergeKeys(keys, name, patch.addKeys, patch.removeKeys);
      const kept = new Set(next.map(comparableFact));
      for (const key of keys) if (!kept.has(comparableFact(key))) removed.set(comparableFact(key), key);
      for (const key of next) removed.delete(comparableFact(key));
      keys = next;
    }
  }
  return { name, description, tag, content, keys, removedKeys: [...removed.values()] };
}
