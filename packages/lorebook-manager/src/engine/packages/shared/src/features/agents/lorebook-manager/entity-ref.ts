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
/** A link's pull setting: Pin pulls both ways, Weak never pulls; none is the relation's default. */
export type LmLinkPull = "pin" | "weak";

export interface LmRelationshipValue {
  relation: string | null;
  needs: LmNeedsMode | null;
  pull: LmLinkPull | null;
}

const NEEDS_TOKENS = new Set(["needs", "needs_any"]);
const PULL_TOKENS = new Set(["pin", "weak"]);

/** A stored value is a comma list: one relation, plus optional `pin`/`weak` and `needs`/`needs_any` tokens. */
export function parseRelationshipValue(raw: string): LmRelationshipValue {
  const tokens = raw
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
  const relation = tokens.find((token) => !NEEDS_TOKENS.has(token) && !PULL_TOKENS.has(token)) ?? null;
  return {
    relation,
    needs: tokens.includes("needs_any") ? "any" : tokens.includes("needs") ? "all" : null,
    // A pull setting belongs to a relation; a bare one on a gate-only value means nothing.
    pull: relation ? (tokens.includes("pin") ? "pin" : tokens.includes("weak") ? "weak" : null) : null,
  };
}

/**
 * `pull` has no default on purpose: a writer that rewrites a stored value passes the one it parsed, so a Pin survives
 * an edit, a flip or a gate toggle; a new link passes null. `needs` and `represents` carry no pull.
 */
export function formatRelationshipValue(
  relation: string | null,
  needs: LmNeedsMode | null,
  pull: LmLinkPull | null,
): string {
  let rel = relation?.trim() || null;
  if (rel === "needs" && needs) rel = null;
  const keptPull = rel && rel !== "needs" && rel !== "represents" ? pull : null;
  const suffix = needs ? (needs === "any" ? "needs_any" : "needs") : null;
  return [rel, keptPull, suffix].filter(Boolean).join(", ");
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

/** Lateral relations read the same in both directions (`A ally_of B` = `B ally_of A`). */
export const SYMMETRIC_RELATIONS: ReadonlySet<string> = new Set(
  LM_RELATIONS.filter((r) => r.bucket === "lateral").map((r) => r.value),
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

interface PairEnd {
  ref: string;
  relationships: Readonly<Record<string, string>>;
}

/**
 * The relation `from` stores toward `to`: keyed by `to`'s ref or by a card or persona `to` represents (a link to a card
 * is a link to its linked entry). A gate-only `needs` value and `represents` are not links. Null when it stores none.
 */
export function relationToward(from: PairEnd, to: PairEnd): string | null {
  const refs = new Set([to.ref, ...representedEntityRefs(to.relationships).map((entity) => entity.ref)]);
  for (const [key, raw] of Object.entries(from.relationships)) {
    const ref = parseEntityRef(key)?.ref;
    if (!ref || !refs.has(ref)) continue;
    const relation = parseRelationshipValue(raw).relation;
    if (relation && relation !== "needs" && relation !== "represents") return relation;
  }
  return null;
}

/**
 * A pair of entries holds one link, stored on either of them (Ylli, 2026-12-05): the link `a` or `b` already stores
 * toward the other, or null. Laterals count both ways anyway; a directed relation back would pull like the old ↔, and
 * Pin replaces that. Two relations on one pair (rivals who are also family) give way to the main one.
 */
export function pairLink(a: PairEnd, b: PairEnd): { holder: "a" | "b"; relation: string } | null {
  if (a.ref === b.ref) return null;
  const out = relationToward(a, b);
  if (out) return { holder: "a", relation: out };
  const back = relationToward(b, a);
  return back ? { holder: "b", relation: back } : null;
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
