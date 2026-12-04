import type { LmLinkPull } from "./entity-ref.js";

/**
 * The relation labels Lorebook Manager offers for explicit ID links, in picker order, and the one policy that says
 * what a link does in retrieval (R1, 2026-12-04). Links store only `value` in `entry.relationships`. A value not in
 * this table (an `owns` from before R1) is inert: it pulls, primes and summarizes nothing, and Fill doesn't read it.
 *
 * Buckets:
 * - **hierarchical** links point from the smaller thing to the larger one (a section to its subject, a thing to its
 *   place, an item to its owner). By default the link pulls along its arrow and primes against it.
 * - **lateral** links are undirected: one stored link counts both ways, and by default they only prime.
 * - **uses** points from a user to an ability; the user primes the ability.
 * - **structural** links (`needs`, `represents`) never pull.
 */
export type LmRelationBucket = "hierarchical" | "lateral" | "uses" | "structural";

export interface LmRelationDefinition {
  value: string;
  /** One line shown as picker subtext: what it means, with an example. */
  hint: string;
  bucket: LmRelationBucket;
  weight: number;
  userOnly?: boolean;
}

export const LM_RELATIONS: readonly LmRelationDefinition[] = [
  {
    value: "related_to",
    weight: 0.4,
    bucket: "lateral",
    hint: "General link when no specific relation fits, both ways: Quest — Town",
  },
  {
    value: "part_of",
    weight: 1.0,
    bucket: "hierarchical",
    hint: "A split-off section of the same subject: Harbor Guard - Gear → Harbor Guard (Pin it to always travel together)",
  },
  {
    value: "is_a",
    weight: 0.75,
    bucket: "hierarchical",
    hint: "A kind, form or instance of: River Ferry → Vessel, Harbor Master → Watch Officer",
  },
  { value: "member_of", weight: 0.75, bucket: "hierarchical", hint: "Belongs to a group: Deckhand → Ferry Fleet" },
  {
    value: "leads",
    weight: 0.8,
    bucket: "hierarchical",
    hint: "Rules or heads a group or place: Captain → Harbor Watch",
  },
  {
    value: "located_in",
    weight: 0.85,
    bucket: "hierarchical",
    hint: "Lives, sits, or happens inside a place, also a smaller place in a larger one: Lighthouse → North Harbor",
  },
  {
    value: "near",
    weight: 0.5,
    bucket: "lateral",
    hint: "Close by or bordering, both ways: Fishing Village — North Harbor (a place inside a place is located_in)",
  },
  {
    value: "belongs_to",
    weight: 0.7,
    bucket: "hierarchical",
    hint: "Item, property or place held by someone: Brass Compass → Captain, Lighthouse → Keeper (a place inside a place is located_in)",
  },
  {
    value: "uses",
    weight: 0.7,
    bucket: "uses",
    hint: "Ability, spell, technique or trait practiced by someone: Navigator → Star Charting",
  },
  {
    value: "family_of",
    weight: 0.6,
    bucket: "lateral",
    hint: "Blood family, parents, siblings, or household kin, both ways",
  },
  { value: "lover_of", weight: 0.6, bucket: "lateral", hint: "Romantic partners, spouses, or lovers, both ways" },
  { value: "ally_of", weight: 0.55, bucket: "lateral", hint: "Friends, companions, or allies, both ways" },
  { value: "rival_of", weight: 0.55, bucket: "lateral", hint: "Enemies or rivals, both ways" },
  {
    value: "needs",
    weight: 0,
    bucket: "structural",
    hint: "Gate only: requires target active before this entry can trigger (never pulls)",
    userOnly: true,
  },
  {
    value: "represents",
    weight: 0.4,
    bucket: "structural",
    hint: "Linked lore entry for a Character Card or Persona: while the card is active, only its current-state lines are sent",
  },
];

export const LM_RELATION_VALUES: readonly string[] = LM_RELATIONS.map((relation) => relation.value);

const BY_VALUE = new Map(LM_RELATIONS.map((relation) => [relation.value, relation]));

/** The relation's bucket, or null for a value this table doesn't know (inert). */
export function relationBucket(relation: string): LmRelationBucket | null {
  return BY_VALUE.get(relation.trim().toLowerCase())?.bucket ?? null;
}

/** A relation that links two entries in retrieval: known and not structural. */
export function isLinkRelation(relation: string): boolean {
  const bucket = relationBucket(relation);
  return bucket !== null && bucket !== "structural";
}

export function relationWeight(relation: string): number {
  return BY_VALUE.get(relation.trim().toLowerCase())?.weight ?? 0;
}

/**
 * Which way a link runs, seen from the entry that is already in the prompt (the seed or the summary parent): `out`
 * when that entry stores the link, `in` when the neighbour stores it, `both` for an undirected lateral.
 */
export type LmLinkDirection = "out" | "in" | "both";

export interface LmLinkPolicy {
  weight: number;
  /** The seed brings the neighbour in as a full entry (a 1-hop pull). */
  pulls: boolean;
  /** The seed lowers the neighbour's bar: its secondary key or a weaker text hit is enough. */
  primes: boolean;
}

const INERT = { pulls: false, primes: false } as const;
const PULLS = { pulls: true, primes: false } as const;
const PRIMES = { pulls: false, primes: true } as const;

/**
 * What a link does for a seed, by bucket and the link's pull setting (Weak / default / Pin):
 * - hierarchical: default pulls along the arrow (`out`) and primes against it; Weak never pulls and primes both ways,
 *   like a lateral; Pin pulls both ways.
 * - lateral: primes both ways; Pin pulls both ways. Weak is the default here.
 * - uses: the user primes the ability; Pin pulls it. The ability does nothing for its user.
 * - structural and unknown relations: nothing.
 */
export function linkPolicy(relation: string, direction: LmLinkDirection, pull: LmLinkPull | null): LmLinkPolicy {
  const bucket = relationBucket(relation);
  const weight = relationWeight(relation);
  if (bucket === "lateral") return { weight, ...(pull === "pin" ? PULLS : PRIMES) };
  if (bucket === "uses") {
    if (direction === "in") return { weight, ...INERT };
    return { weight, ...(pull === "pin" ? PULLS : PRIMES) };
  }
  if (bucket === "hierarchical") {
    if (pull === "pin") return { weight, ...PULLS };
    if (pull === "weak") return { weight, ...PRIMES };
    return { weight, ...(direction === "in" ? PRIMES : PULLS) };
  }
  return { weight, ...INERT };
}

/** Hierarchical relations whose children always get a summary line under their parent. */
const ALWAYS_SUMMARIZED = new Set(["located_in", "part_of", "member_of", "belongs_to"]);
/** Relations whose summary lines a person switches on or off (Settings → Recall). */
export const OPTIONAL_SUMMARY_RELATIONS = ["leads", "is_a", "uses"] as const;

/**
 * Whether a parent in the prompt lists this neighbour as a summary line. Laterals and Weak links list both ways;
 * hierarchical links list the child under its parent (`in`): always for containment, membership and ownership, and
 * for `leads` (the leader under the group) and `is_a` (instances under the kind) when ticked. `uses` lists the
 * abilities under their user when ticked.
 */
export function summarizesLink(
  relation: string,
  direction: LmLinkDirection,
  pull: LmLinkPull | null,
  optional: ReadonlySet<string>,
): boolean {
  const rel = relation.trim().toLowerCase();
  const bucket = relationBucket(rel);
  if (bucket === "lateral") return true;
  if (bucket === "uses") return direction !== "in" && optional.has(rel);
  if (bucket !== "hierarchical") return false;
  if (pull === "weak") return true;
  if (direction !== "in") return false;
  return ALWAYS_SUMMARIZED.has(rel) || optional.has(rel);
}
