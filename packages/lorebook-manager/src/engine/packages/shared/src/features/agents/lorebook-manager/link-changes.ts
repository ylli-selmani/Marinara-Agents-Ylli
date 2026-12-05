import {
  formatRelationshipValue,
  parseEntityRef,
  parseRelationshipValue,
  representedEntityRefs,
  toRelationshipKey,
  type LmLinkPull,
} from "./entity-ref.js";
import { WEAVER_RELATION_DEFS } from "./prompts.js";
import { relationBucket } from "./relations.js";
import type { LmLinkChange, LmLinkChangeAction, LmLinkWrite } from "./schema.js";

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

/** One end of a link change: a lorebook entry. */
export interface LinkChangeEnd {
  id: string;
  name: string;
  relationships: Readonly<Record<string, string>>;
}

/** Never corrected: `part_of` and `represents` are a person's call, and a needs gate is not a link. */
const FIXED_RELATIONS = new Set(["part_of", "represents", "needs"]);
/** What a correction may set: the Weaver's relations. */
const CORRECTION_RELATIONS: ReadonlySet<string> = new Set(WEAVER_RELATION_DEFS.map((relation) => relation.value));

/** The relation a stored value links with: none for a gate-only value or `represents`. */
function linkRelation(raw: string | null | undefined): string | null {
  const relation = raw ? parseRelationshipValue(raw).relation : null;
  return relation && relation !== "represents" && relation !== "needs" ? relation : null;
}

/** Every ref an entry answers to: its own, and the cards or personas it represents. */
function refsOf(end: LinkChangeEnd): Set<string> {
  return new Set([`lore:${end.id}`, ...representedEntityRefs(end.relationships).map((entity) => entity.ref)]);
}

/**
 * Every key `relationships` holds toward one of `refs` (`x` and `lore:x` both count), not only the first. A
 * `represents` key is the entry's own card binding, never a link toward the other end, even when both entries
 * represent the same card: a flip must not land on it.
 */
function keysToward(relationships: Readonly<Record<string, string>>, refs: ReadonlySet<string>): string[] {
  return Object.keys(relationships).filter(
    (key) =>
      refs.has(parseEntityRef(key)?.ref ?? "") && parseRelationshipValue(relationships[key]!).relation !== "represents",
  );
}

/**
 * The links a pair holds, stored on either entry (a link to a card counts for its linked entry). An identical lateral
 * stored on both counts once: one link, two copies. `b` is null for a card with no linked entry, named by `bRef`.
 */
export function pairLinkCount(a: LinkChangeEnd, b: LinkChangeEnd | null, bRef: string): number {
  const relations = (from: LinkChangeEnd, refs: ReadonlySet<string>) =>
    keysToward(from.relationships, refs).flatMap((key) => {
      const relation = linkRelation(from.relationships[key]);
      return relation ? [relation] : [];
    });
  const forward = relations(a, b ? refsOf(b) : new Set([bRef]));
  const unmatched = b ? relations(b, refsOf(a)) : [];
  let count = forward.length + unmatched.length;
  for (const relation of forward) {
    const copy = isLateralRelation(relation) ? unmatched.indexOf(relation) : -1;
    if (copy < 0) continue;
    unmatched.splice(copy, 1);
    count -= 1;
  }
  return count;
}

/** `end` with the writes made to it. */
function withWrites(end: LinkChangeEnd, writes: readonly LmLinkWrite[]): LinkChangeEnd {
  const relationships = { ...end.relationships };
  for (const write of writes) {
    if (write.entryId !== end.id) continue;
    if (write.to === null) delete relationships[write.key];
    else relationships[write.key] = write.to;
  }
  return { ...end, relationships };
}

export type LinkChangeResult = { change: LmLinkChange; writes: LmLinkWrite[] } | { error: string };

/**
 * A correction of one stored link as exact writes (R1 Part 2): retype it, flip its direction, or remove it.
 *
 * - Needs gates are never touched: each stays on the entry and key that hold it, also when its link moves or goes.
 * - The link keeps its pull setting (Pin on either lateral copy counts). One the new relation can't hold falls back to
 *   Default, and the change says so (`weakDropped`); `pull` overrides it with one the new relation can hold.
 * - An identical lateral on the other entry is this link's copy: it follows, by losing its relation (one stored copy
 *   counts both ways), before the link itself changes.
 * - A pair that holds another link too (stored before one link per pair) only takes a remove, and no change leaves a
 *   pair with two links. `part_of`, `represents` and gates are never corrected; a retype or flip sets a Weaver relation.
 * - A flip writes the other entry first, so a failed second write leaves a duplicate at worst, never no link.
 *
 * Intended differences from the link editor (`computeEditedLinkUpdates` and co.): a remove keeps the key's gate, a
 * retype clears a lateral copy instead of retyping it, and a link stored under a card key can flip.
 */
export function buildLinkChange(input: {
  action: LmLinkChangeAction;
  holder: LinkChangeEnd;
  /** The raw key on `holder` that stores the link, verbatim. */
  key: string;
  /** The far end: the key's entry, or the entry linked to the card it names; null for a card without one. */
  other: LinkChangeEnd | null;
  /** Retype: the new relation. Flip: the relation the flipped link gets (default: its own). */
  relation?: string | null;
  /** The pull setting the changed link gets; left out, it keeps its own. */
  pull?: LmLinkPull | null;
  /** How to name a card at the far end that has no linked entry. */
  otherName?: string;
}): LinkChangeResult {
  const { action, holder, key, other } = input;
  const raw = holder.relationships[key];
  const keyRef = parseEntityRef(key)?.ref;
  if (raw === undefined || !keyRef) return { error: "That link changed or was removed." };
  const otherRefs = other ? refsOf(other) : new Set([keyRef]);
  if (!otherRefs.has(keyRef) || other?.id === holder.id) return { error: "That link changed or was removed." };
  const stored = parseRelationshipValue(raw);
  const relation = stored.relation;
  if (!relation) return { error: "A needs gate is not a link." };
  if (FIXED_RELATIONS.has(relation)) return { error: `${relation} links are never corrected.` };
  const otherName = other?.name ?? input.otherName ?? keyRef;

  const otherKeys = other ? keysToward(other.relationships, refsOf(holder)) : [];
  const relationAt = (otherKey: string) => linkRelation(other!.relationships[otherKey]);
  const copies = isLateralRelation(relation) ? otherKeys.filter((otherKey) => relationAt(otherKey) === relation) : [];
  // Another relation either way (on another key, or not this link's lateral copy) is a second link.
  const secondLinks = [
    ...keysToward(holder.relationships, otherRefs).filter(
      (holderKey) => holderKey !== key && linkRelation(holder.relationships[holderKey]),
    ),
    ...otherKeys.filter((otherKey) => !copies.includes(otherKey) && relationAt(otherKey)),
  ];
  if (secondLinks.length > 0 && action !== "remove") {
    return { error: `${holder.name} and ${otherName} hold more than one link: remove one of them first.` };
  }

  let next: string | null = null;
  if (action !== "remove") {
    next = (input.relation ?? (action === "flip" ? relation : "")).trim().toLowerCase();
    if (!CORRECTION_RELATIONS.has(next)) return { error: `"${next}" is not a relation a correction can set.` };
    if (action === "retype" && next === relation) return { error: `The link is ${relation} already.` };
    if (action === "flip" && isLateralRelation(next)) {
      return { error: `${next} reads the same both ways: there is nothing to flip.` };
    }
    if (action === "flip" && !other) {
      return { error: `${otherName} has no linked entry to store the link.` };
    }
  }
  const ownPull = isLateralRelation(relation)
    ? lateralPull(raw, ...copies.map((copy) => other!.relationships[copy]))
    : stored.pull;
  if (next && input.pull && !pullChoices(next).includes(input.pull)) {
    return { error: `A ${next} link can't be ${input.pull === "pin" ? "Pin" : "Weak"}.` };
  }
  const nextPull = next ? pullFor(next, input.pull !== undefined ? input.pull : ownPull) : null;

  const writes: LmLinkWrite[] = [];
  const write = (entryId: string, key: string, from: string | null, to: string | null) => {
    if (from !== to) writes.push({ entryId, key, from, to });
  };
  const gateOnly = (value: string) => formatRelationshipValue(null, parseRelationshipValue(value).needs, null) || null;
  if (action === "flip") {
    // The other entry's own key toward this one (a gate, a lateral copy) takes the link; else a new key.
    const targetKey =
      otherKeys.find((otherKey) => parseEntityRef(otherKey)?.ref === `lore:${holder.id}`) ??
      otherKeys[0] ??
      toRelationshipKey(`lore:${holder.id}`);
    const before = other!.relationships[targetKey] ?? null;
    const needs = before ? parseRelationshipValue(before).needs : null;
    write(other!.id, targetKey, before, formatRelationshipValue(next, needs, nextPull));
    for (const copy of copies) {
      if (copy !== targetKey)
        write(other!.id, copy, other!.relationships[copy]!, gateOnly(other!.relationships[copy]!));
    }
    write(holder.id, key, raw, gateOnly(raw));
  } else {
    for (const copy of copies)
      write(other!.id, copy, other!.relationships[copy]!, gateOnly(other!.relationships[copy]!));
    write(
      holder.id,
      key,
      raw,
      action === "remove" ? gateOnly(raw) : formatRelationshipValue(next, stored.needs, nextPull),
    );
  }

  const pairLinks = pairLinkCount(holder, other, keyRef);
  if (action !== "remove") {
    const after = pairLinkCount(withWrites(holder, writes), other ? withWrites(other, writes) : null, keyRef);
    if (after > 1) return { error: `${holder.name} and ${otherName} would hold two links.` };
  }
  const weakDropped = next !== null && input.pull === undefined && ownPull === "weak" && nextPull !== "weak";
  return {
    change: {
      action,
      holderId: holder.id,
      holderName: holder.name,
      key,
      otherRef: keyRef,
      otherId: other?.id ?? null,
      otherName,
      relation,
      nextRelation: next,
      pull: nextPull,
      ...(weakDropped ? { weakDropped: true } : {}),
      pairLinks,
    },
    writes,
  };
}

/** The writes after `writes`, made back: each value returned to what it was. */
export function reversedLinkWrites(writes: readonly LmLinkWrite[]): LmLinkWrite[] {
  return [...writes].reverse().map(({ entryId, key, from, to }) => ({ entryId, key, from: to, to: from }));
}

/** A stored link change card's patch, or null when it isn't one. */
export function readLinkChangePatch(
  patch: Record<string, unknown>,
): { change: LmLinkChange; writes: LmLinkWrite[] } | null {
  const change = patch.change as Partial<LmLinkChange> | undefined;
  const writes = patch.writes;
  const text = (value: unknown) => typeof value === "string" && value.length > 0;
  const nullableText = (value: unknown) => value === null || typeof value === "string";
  if (
    !change ||
    typeof change !== "object" ||
    !["retype", "flip", "remove"].includes(change.action as string) ||
    !text(change.holderId) ||
    !text(change.key) ||
    !text(change.otherRef) ||
    !nullableText(change.otherId) ||
    !text(change.relation) ||
    !nullableText(change.nextRelation) ||
    typeof change.pairLinks !== "number" ||
    !Array.isArray(writes) ||
    writes.length === 0
  ) {
    return null;
  }
  const valid = writes.every((raw) => {
    const write = (raw ?? {}) as Record<string, unknown>;
    return text(write.entryId) && text(write.key) && nullableText(write.from) && nullableText(write.to);
  });
  return valid ? { change: change as LmLinkChange, writes: writes as LmLinkWrite[] } : null;
}
