import {
  entryNeedsGates,
  formatRelationshipValue,
  parseEntityRef,
  parseRelationshipValue,
  toRelationshipKey,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import type { LmEntryNode } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";

export type NeedsSide = "none" | "source" | "target" | "both";

export function findRawRelationshipKey(entry: LmEntryNode | null | undefined, targetRef: string): string | null {
  return Object.keys(entry?.relationships ?? {}).find((key) => parseEntityRef(key)?.ref === targetRef) ?? null;
}

export function linkNeedsSide(source: LmEntryNode | null, targetRef: string, target: LmEntryNode | null): NeedsSide {
  const sourceNeeds =
    parseRelationshipValue(source?.relationships[findRawRelationshipKey(source, targetRef) ?? ""] ?? "").needs !== null;
  const targetNeeds =
    parseRelationshipValue(target?.relationships[findRawRelationshipKey(target, source?.ref ?? "") ?? ""] ?? "")
      .needs !== null;
  return sourceNeeds && targetNeeds ? "both" : sourceNeeds ? "source" : targetNeeds ? "target" : "none";
}

export function computeEditedLinkUpdates({
  sourceEntry,
  targetEntry,
  targetRef,
  relation,
  initialRelation,
  needsSide,
  bothWays,
  wasBothWays,
}: {
  sourceEntry: LmEntryNode;
  targetEntry: LmEntryNode | null;
  targetRef: string;
  relation: string;
  initialRelation: string;
  needsSide: NeedsSide;
  bothWays: boolean;
  wasBothWays: boolean;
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
  const sourceRels = { ...sourceEntry.relationships };
  // Each stored side keeps its own pull setting through a retype or a needs change.
  const sourcePull = parseRelationshipValue(sourceRels[sourceKey] ?? "").pull;
  const sourceValue = formatRelationshipValue(rel === "needs" ? null : rel, sourceMode, sourcePull);
  if (sourceValue) sourceRels[sourceKey] = sourceValue;
  else delete sourceRels[sourceKey];
  const updates = [{ entry: sourceEntry, relationships: sourceRels }];
  if (targetEntry) {
    const targetRels = { ...targetEntry.relationships };
    const revKey = findRawRelationshipKey(targetEntry, sourceEntry.ref) ?? toRelationshipKey(sourceEntry.ref);
    const reverse = parseRelationshipValue(targetRels[revKey] ?? "");
    const reverseBase = reverse.relation;
    let base = reverseBase;
    if (rel !== "needs") {
      if (bothWays && rel !== "represents") base = wasBothWays && relation === initialRelation ? reverseBase : rel;
      else if (wasBothWays) base = null;
    }
    const value = formatRelationshipValue(base, targetMode, reverse.pull);
    if (value) targetRels[revKey] = value;
    else delete targetRels[revKey];
    if ((targetEntry.relationships[revKey] ?? "") !== value)
      updates.push({ entry: targetEntry, relationships: targetRels });
  }
  return updates;
}

type RelationshipsUpdate = { entry: LmEntryNode; relationships: Record<string, string> };

/**
 * Flip `source → target` into `target → source`. Two saves, target first, so a failed second save leaves a duplicate
 * link at worst, never none. The link's pull setting moves with it; a needs gate stays with the entry that owns it.
 * A target that already links back with another relation keeps it: the flip is refused rather than overwriting it.
 */
export function computeFlippedLinkUpdates({
  sourceEntry,
  targetEntry,
  relation,
}: {
  sourceEntry: LmEntryNode;
  targetEntry: LmEntryNode;
  relation: string;
}): { target: RelationshipsUpdate; source: RelationshipsUpdate } | { error: string } {
  const sourceKey = findRawRelationshipKey(sourceEntry, targetEntry.ref);
  if (!sourceKey) return { error: "That link changed or was removed." };
  const source = parseRelationshipValue(sourceEntry.relationships[sourceKey] ?? "");
  const targetKey = findRawRelationshipKey(targetEntry, sourceEntry.ref) ?? toRelationshipKey(sourceEntry.ref);
  const target = parseRelationshipValue(targetEntry.relationships[targetKey] ?? "");
  const gateOnly = relation === "needs";
  if (!gateOnly && target.relation && target.relation !== relation) {
    return {
      error: `${targetEntry.name} already links to ${sourceEntry.name} as ${target.relation}. Edit or remove that link first.`,
    };
  }
  const nextTarget = {
    ...targetEntry.relationships,
    [targetKey]: gateOnly
      ? formatRelationshipValue(target.relation, entryNeedsGates(targetEntry.relationships).mode, target.pull)
      : formatRelationshipValue(relation, target.needs, source.pull ?? target.pull),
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
