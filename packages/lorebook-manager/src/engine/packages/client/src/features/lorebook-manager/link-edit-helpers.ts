import {
  entryNeedsGates,
  formatRelationshipValue,
  pairLink,
  parseEntityRef,
  relationToward,
  parseRelationshipValue,
  toRelationshipKey,
  type LmLinkPull,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import { relationBucket } from "../../../../shared/src/features/agents/lorebook-manager/relations.js";
import type { LmEntryNode } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";

export type NeedsSide = "none" | "source" | "target" | "both";

export function findRawRelationshipKey(entry: LmEntryNode | null | undefined, targetRef: string): string | null {
  return Object.keys(entry?.relationships ?? {}).find((key) => parseEntityRef(key)?.ref === targetRef) ?? null;
}

/** Laterals (family_of, ally_of, near, …) have no direction: a copy stored on either entry is the same link. */
export function isLateralRelation(relation: string | null | undefined): boolean {
  return Boolean(relation) && relationBucket(relation!) === "lateral";
}

/**
 * The pull settings a relation's link can hold, in the order the editor shows them (null is Default): hierarchical
 * links Weak / Default / Pin; laterals and `uses` Default / Pin (their default already never pulls); none for `needs`,
 * `represents` and relations recall doesn't know.
 */
export function pullChoices(relation: string | null | undefined): ReadonlyArray<LmLinkPull | null> {
  const bucket = relation ? relationBucket(relation) : null;
  if (bucket === "hierarchical") return ["weak", null, "pin"];
  if (bucket === "lateral" || bucket === "uses") return [null, "pin"];
  return [];
}

/** The pull setting a relation keeps; one it can't hold (Weak on a lateral, any on `needs`) falls back to Default. */
export function pullFor(relation: string | null | undefined, pull: LmLinkPull | null): LmLinkPull | null {
  return pull && pullChoices(relation).includes(pull) ? pull : null;
}

/**
 * A lateral's pull belongs to the link, not to one copy: Pin on either copy pins it (retrieval reads it that way), so
 * the editor shows Pin when either copy has it and writes the choice to both.
 */
export function lateralPull(...raws: Array<string | null | undefined>): LmLinkPull | null {
  return raws.some((raw) => raw && parseRelationshipValue(raw).pull === "pin") ? "pin" : null;
}

export function linkNeedsSide(source: LmEntryNode | null, targetRef: string, target: LmEntryNode | null): NeedsSide {
  const sourceNeeds =
    parseRelationshipValue(source?.relationships[findRawRelationshipKey(source, targetRef) ?? ""] ?? "").needs !== null;
  const targetNeeds =
    parseRelationshipValue(target?.relationships[findRawRelationshipKey(target, source?.ref ?? "") ?? ""] ?? "")
      .needs !== null;
  return sourceNeeds && targetNeeds ? "both" : sourceNeeds ? "source" : targetNeeds ? "target" : "none";
}

/**
 * Save an edited link: the relation, its pull setting and which side holds the needs gate. The source is the entry that
 * stores the opened link. When the link was a lateral, the target's copy of it is the same link and follows the edit:
 * retyped to another lateral, both copies change; retyped to a directed relation, the source keeps the link and the
 * copy loses its relation (its needs gate, if any, stays). Any other relation the target stores back is its own link
 * and stays as it is. `reverseKey` names the copy when it points at the source's card rather than the source entry.
 */
export function computeEditedLinkUpdates({
  sourceEntry,
  targetEntry,
  targetRef,
  relation,
  initialRelation,
  needsSide,
  pull,
  reverseKey,
}: {
  sourceEntry: LmEntryNode;
  targetEntry: LmEntryNode | null;
  targetRef: string;
  relation: string;
  initialRelation: string;
  needsSide: NeedsSide;
  pull: LmLinkPull | null;
  reverseKey?: string | null;
}): Array<{ entry: LmEntryNode; relationships: Record<string, string> }> {
  if (needsSide === "both") throw new Error("Pick one needs direction before saving.");
  const sourceKey = findRawRelationshipKey(sourceEntry, targetRef);
  if (!sourceKey) throw new Error("That link changed or was removed.");
  const rel = relation.trim();
  const sourceMode =
    needsSide === "source" && rel !== "represents" ? entryNeedsGates(sourceEntry.relationships).mode : null;
  const targetMode =
    needsSide === "target" && targetEntry && rel !== "represents"
      ? entryNeedsGates(targetEntry.relationships).mode
      : null;
  const nextPull = pullFor(rel, pull);
  const sourceRels = { ...sourceEntry.relationships };
  const sourceValue = formatRelationshipValue(rel === "needs" ? null : rel, sourceMode, nextPull);
  if (sourceValue) sourceRels[sourceKey] = sourceValue;
  else delete sourceRels[sourceKey];
  const updates = [{ entry: sourceEntry, relationships: sourceRels }];
  if (targetEntry) {
    const targetRels = { ...targetEntry.relationships };
    const revKey =
      (reverseKey && reverseKey in targetRels ? reverseKey : null) ??
      findRawRelationshipKey(targetEntry, sourceEntry.ref) ??
      toRelationshipKey(sourceEntry.ref);
    const reverse = parseRelationshipValue(targetRels[revKey] ?? "");
    const initial = initialRelation.trim().toLowerCase();
    const isCopy = isLateralRelation(initial) && reverse.relation === initial;
    const keepCopy = isCopy && isLateralRelation(rel);
    const base = isCopy ? (keepCopy ? rel : null) : reverse.relation;
    const basePull = isCopy ? (keepCopy ? nextPull : null) : reverse.pull;
    const value = formatRelationshipValue(base, targetMode, basePull);
    if (value) targetRels[revKey] = value;
    else delete targetRels[revKey];
    if ((targetEntry.relationships[revKey] ?? "") !== value)
      updates.push({ entry: targetEntry, relationships: targetRels });
  }
  return updates;
}

type RelationshipsUpdate = { entry: LmEntryNode; relationships: Record<string, string> };

/** Where a link is stored: the entry and the key that holds its value. */
export interface LinkCopy {
  entry: LmEntryNode;
  key: string;
}

/**
 * Remove a link: every stored copy of it (a lateral can have one on each entry), each key with its value, as the row
 * shows it. One batch, so a lateral never keeps a copy that still counts both ways.
 */
export function computeRemovedLinkUpdates(copies: readonly LinkCopy[]): RelationshipsUpdate[] {
  return copies
    .filter(({ entry, key }) => key in entry.relationships)
    .map(({ entry, key }) => {
      const relationships = { ...entry.relationships };
      delete relationships[key];
      return { entry, relationships };
    });
}

/**
 * Why a new link can't be added between `owner` and `target`, or null: a pair holds one link, whichever entry stores
 * it, so a second one (a lateral copy, the same relation the other way, another relation back) is refused. A needs gate
 * is not a link; gates are set in the link editor.
 */
export function pairLinkError(owner: LmEntryNode, target: LmEntryNode): string | null {
  const link = pairLink(owner, target);
  if (!link) return null;
  const [from, to] = link.holder === "a" ? [owner, target] : [target, owner];
  return `${from.name} already links to ${to.name} as ${link.relation}. Two entries hold one link: edit that one instead.`;
}

/**
 * `entry`'s relationships with a new link to `targetRef`, or null when its key there already holds a link (or a gate,
 * for a new gate). A needs gate stored there is not a link: the relation joins it and the gate stays. Relation `needs`
 * adds a gate in the entry's AND/OR mode.
 */
export function withAddedLink(
  entry: LmEntryNode,
  targetRef: string,
  relation: string,
  pull: LmLinkPull | null,
): Record<string, string> | null {
  const key = findRawRelationshipKey(entry, targetRef);
  const existing = parseRelationshipValue(key ? (entry.relationships[key] ?? "") : "");
  if (key && (existing.relation || (relation === "needs" && existing.needs))) return null;
  const value =
    relation === "needs"
      ? formatRelationshipValue(null, entryNeedsGates(entry.relationships).mode, null)
      : formatRelationshipValue(relation, existing.needs, pullFor(relation, pull));
  return { ...entry.relationships, [key ?? toRelationshipKey(targetRef)]: value };
}

/**
 * Flip `source → target` into `target → source`. Two saves, target first, so a failed second save leaves a duplicate
 * link at worst, never none. The link's pull setting moves with it (the editor's choice when given); a needs gate stays
 * with the entry that owns it. A target that already links back with another relation keeps it: the flip is refused
 * rather than overwriting it.
 */
export function computeFlippedLinkUpdates({
  sourceEntry,
  targetEntry,
  relation,
  pull,
}: {
  sourceEntry: LmEntryNode;
  targetEntry: LmEntryNode;
  relation: string;
  pull?: LmLinkPull | null;
}): { target: RelationshipsUpdate; source: RelationshipsUpdate } | { error: string } {
  const sourceKey = findRawRelationshipKey(sourceEntry, targetEntry.ref);
  if (!sourceKey) return { error: "That link changed or was removed." };
  const source = parseRelationshipValue(sourceEntry.relationships[sourceKey] ?? "");
  const targetKey = findRawRelationshipKey(targetEntry, sourceEntry.ref) ?? toRelationshipKey(sourceEntry.ref);
  const target = parseRelationshipValue(targetEntry.relationships[targetKey] ?? "");
  const gateOnly = relation === "needs";
  // A link the target holds through the source's card is the pair's link too.
  const { [targetKey]: _flipped, ...otherTargetRels } = targetEntry.relationships;
  const back =
    target.relation && target.relation !== relation
      ? target.relation
      : relationToward({ ref: targetEntry.ref, relationships: otherTargetRels }, sourceEntry);
  if (!gateOnly && back) {
    return {
      error: `${targetEntry.name} already links to ${sourceEntry.name} as ${back}. Edit or remove that link first.`,
    };
  }
  const movedPull = pull !== undefined ? pullFor(relation, pull) : (source.pull ?? target.pull);
  const nextTarget = {
    ...targetEntry.relationships,
    [targetKey]: gateOnly
      ? formatRelationshipValue(target.relation, entryNeedsGates(targetEntry.relationships).mode, target.pull)
      : formatRelationshipValue(relation, target.needs, movedPull),
  };
  const nextSource = { ...sourceEntry.relationships };
  if (!gateOnly && source.needs) nextSource[sourceKey] = formatRelationshipValue(null, source.needs, null);
  else delete nextSource[sourceKey];
  return {
    target: { entry: targetEntry, relationships: nextTarget },
    source: { entry: sourceEntry, relationships: nextSource },
  };
}

/** Switch every needs gate on an entry to AND or OR; relations and pull settings stay as they are. */
export function withNeedsMode(
  relationships: Readonly<Record<string, string>>,
  mode: "all" | "any",
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(relationships).map(([key, raw]) => {
      const parsed = parseRelationshipValue(raw);
      return [key, parsed.needs ? formatRelationshipValue(parsed.relation, mode, parsed.pull) : raw];
    }),
  );
}
