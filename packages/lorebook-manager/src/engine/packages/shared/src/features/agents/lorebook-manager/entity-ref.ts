import { LM_RELATIONS } from "./relations.js";

export type EntityRefKind = "lore" | "char" | "persona" | "book" | "npc" | "item" | "itemdef" | "loc";

export interface ParsedEntityRef {
  kind: EntityRefKind;
  id: string;
  ref: string;
}

const KNOWN_KINDS = new Set<EntityRefKind>(["lore", "char", "persona", "book", "npc", "item", "itemdef", "loc"]);

/**
 * Parse a relationship target or entity reference string. Bare non-empty IDs
 * without a known prefix resolve to `lore:<id>` for backward compatibility
 * with existing Engine `LorebookEntry.relationships` maps.
 */
export function parseEntityRef(raw: string): ParsedEntityRef | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const colonIndex = trimmed.indexOf(":");
  if (colonIndex > 0) {
    const prefix = trimmed.slice(0, colonIndex) as EntityRefKind;
    const id = trimmed.slice(colonIndex + 1).trim();
    if (KNOWN_KINDS.has(prefix) && id) {
      return { kind: prefix, id, ref: `${prefix}:${id}` };
    }
  }
  return { kind: "lore", id: trimmed, ref: `lore:${trimmed}` };
}

export type LmNeedsMode = "all" | "any";

export function parseRelationshipValue(raw: string): { relation: string | null; needs: LmNeedsMode | null } {
  const tokens = raw
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
  return {
    relation: tokens.find((token) => token !== "needs" && token !== "needs_any") ?? null,
    needs: tokens.includes("needs_any") ? "any" : tokens.includes("needs") ? "all" : null,
  };
}

export function formatRelationshipValue(relation: string | null, needs: LmNeedsMode | null): string {
  let rel = relation?.trim() || null;
  if (rel === "needs" && needs) rel = null;
  const suffix = needs ? (needs === "any" ? "needs_any" : "needs") : null;
  return [rel, suffix].filter(Boolean).join(", ");
}

export function entryNeedsGates(relationships: Readonly<Record<string, string>>): {
  targets: string[];
  mode: LmNeedsMode;
} {
  const targets = new Set<string>();
  let allAny = true;
  for (const [key, value] of Object.entries(relationships)) {
    const needs = parseRelationshipValue(value).needs;
    const target = parseEntityRef(key);
    if (!needs || !target) continue;
    targets.add(target.ref);
    if (needs !== "any") allAny = false;
  }
  return { targets: [...targets], mode: targets.size > 0 && allAny ? "any" : "all" };
}

/** Build a canonical typed entity reference string. */
export function formatEntityRef(kind: EntityRefKind, id: string): string {
  const cleanId = id.trim();
  if (!cleanId) throw new Error(`Cannot format empty ${kind} entity ref`);
  return `${kind}:${cleanId}`;
}

/**
 * Map a canonical EntityRef to the key stored in `LorebookEntry.relationships`.
 * Lorebook entries keep bare IDs so Engine's `remapLorebookEntryRelationships`
 * continues to remap links when duplicating a lorebook; non-lore entities keep
 * their full typed prefix.
 */
export function toRelationshipKey(targetRef: string): string {
  const parsed = parseEntityRef(targetRef);
  if (!parsed) throw new Error(`Invalid entity ref: ${targetRef}`);
  return parsed.kind === "lore" ? parsed.id : parsed.ref;
}

/** Relations that read the same in both directions (`A ally_of B` = `B ally_of A`). */
export const SYMMETRIC_RELATIONS: ReadonlySet<string> = new Set(
  LM_RELATIONS.filter((r) => r.symmetric).map((r) => r.value),
);

/** Character Cards and Personas have no `relationships` map, so links to them live on the entry side only. */
export function isCardOrPersonaRef(ref: string): boolean {
  const kind = parseEntityRef(ref)?.kind;
  return kind === "char" || kind === "persona";
}

/**
 * A symmetric link stored on an entry and pointing at a Card or Persona is mutual by meaning:
 * the card side cannot store the reverse link, so the single entry-side link stands for both.
 */
export function isImpliedMutualLink(targetRef: string, relation: string): boolean {
  return isCardOrPersonaRef(targetRef) && SYMMETRIC_RELATIONS.has(parseRelationshipValue(relation).relation ?? "");
}

/** Character Cards represented by an entry; Personas use `representedPersonaIds`. */
export function representedCardIds(relationships: Readonly<Record<string, string>>): string[] {
  return [
    ...new Set(
      Object.entries(relationships).flatMap(([ref, relation]) => {
        const parsed = parseEntityRef(ref);
        return (parseRelationshipValue(relation).relation ?? "") === "represents" && parsed?.kind === "char"
          ? [parsed.id]
          : [];
      }),
    ),
  ];
}

/** Personas represented by an entry. */
export function representedPersonaIds(relationships: Readonly<Record<string, string>>): string[] {
  return [
    ...new Set(
      Object.entries(relationships).flatMap(([ref, relation]) => {
        const parsed = parseEntityRef(ref);
        return (parseRelationshipValue(relation).relation ?? "") === "represents" && parsed?.kind === "persona"
          ? [parsed.id]
          : [];
      }),
    ),
  ];
}

/** All Character Card or Persona refs represented by an entry (`char:<id>` or `persona:<id>`). */
export function representedEntityRefs(
  relationships: Readonly<Record<string, string>>,
): Array<{ kind: "char" | "persona"; id: string; ref: string }> {
  const seen = new Set<string>();
  const result: Array<{ kind: "char" | "persona"; id: string; ref: string }> = [];
  for (const [rawRef, relation] of Object.entries(relationships)) {
    if ((parseRelationshipValue(relation).relation ?? "") !== "represents") continue;
    const parsed = parseEntityRef(rawRef);
    if (!parsed || (parsed.kind !== "char" && parsed.kind !== "persona")) continue;
    if (seen.has(parsed.ref)) continue;
    seen.add(parsed.ref);
    result.push({ kind: parsed.kind, id: parsed.id, ref: parsed.ref });
  }
  return result;
}

/** True when an entry represents at least one Character Card or Persona. */
export function isStubRelationships(relationships: Readonly<Record<string, string>>): boolean {
  return representedEntityRefs(relationships).length > 0;
}
