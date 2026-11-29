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
  const sourceValue = formatRelationshipValue(rel === "needs" ? null : rel, sourceMode);
  if (sourceValue) sourceRels[sourceKey] = sourceValue;
  else delete sourceRels[sourceKey];
  const updates = [{ entry: sourceEntry, relationships: sourceRels }];
  if (targetEntry) {
    const targetRels = { ...targetEntry.relationships };
    const revKey = findRawRelationshipKey(targetEntry, sourceEntry.ref) ?? toRelationshipKey(sourceEntry.ref);
    const reverseBase = parseRelationshipValue(targetRels[revKey] ?? "").relation;
    let base = reverseBase;
    if (rel !== "needs") {
      if (bothWays && rel !== "represents") base = wasBothWays && relation === initialRelation ? reverseBase : rel;
      else if (wasBothWays) base = null;
    }
    const value = formatRelationshipValue(base, targetMode);
    if (value) targetRels[revKey] = value;
    else delete targetRels[revKey];
    if ((targetEntry.relationships[revKey] ?? "") !== value)
      updates.push({ entry: targetEntry, relationships: targetRels });
  }
  return updates;
}
