/**
 * The relation labels Lorebook Manager offers for explicit ID links, in picker order.
 * One source for the pickers (label + hint), the graph colours and the 1-hop retrieval policy.
 * Links store only `value` in `entry.relationships`; unknown values from older data still work as plain links.
 */
export interface LmRelationDefinition {
  value: string;
  /** One line shown as picker subtext: what it means, with an example. */
  hint: string;
  /** Reads the same both ways (`A ally_of B` = `B ally_of A`). */
  symmetric: boolean;
  weight: number;
  possessive?: boolean;
  userOnly?: boolean;
}

export const LM_RELATIONS: readonly LmRelationDefinition[] = [
  {
    value: "related_to",
    weight: 0.4,
    hint: "General link when no specific relation fits: Quest → Town",
    symmetric: true,
  },
  {
    value: "part_of",
    weight: 1.0,
    hint: "A split-off section of the same subject: Harbor Guard - Gear → Harbor Guard (use ↔ to always travel together)",
    symmetric: false,
  },
  {
    value: "is_a",
    weight: 0.75,
    hint: "A kind, form or instance of: River Ferry → Vessel, Harbor Master → Watch Officer",
    symmetric: false,
  },
  { value: "member_of", weight: 0.75, hint: "Belongs to a group: Deckhand → Ferry Fleet", symmetric: false },
  {
    value: "leads",
    weight: 0.8,
    hint: "Rules or heads a group or place: Captain → Harbor Watch",
    symmetric: false,
  },
  {
    value: "located_in",
    weight: 0.85,
    hint: "Lives, sits, or happens inside a place, also a smaller place in a larger one: Lighthouse → North Harbor",
    symmetric: false,
  },
  {
    value: "owns",
    weight: 0.7,
    possessive: true,
    hint: "Physical item, property or place held by someone: Captain → Brass Compass, Keeper → Lighthouse (a place inside a place is located_in)",
    symmetric: false,
  },
  {
    value: "uses",
    weight: 0.7,
    possessive: true,
    hint: "Ability, spell, technique or trait practiced by someone: Navigator → Star Charting",
    symmetric: false,
  },
  {
    value: "family_of",
    weight: 0.6,
    hint: "Blood family, parents, siblings, or household kin, both ways",
    symmetric: true,
  },
  { value: "lover_of", weight: 0.6, hint: "Romantic partners, spouses, or lovers, both ways", symmetric: true },
  { value: "ally_of", weight: 0.55, hint: "Friends, companions, or allies, both ways", symmetric: true },
  { value: "rival_of", weight: 0.55, hint: "Enemies or rivals, both ways", symmetric: true },
  {
    value: "needs",
    weight: 0,
    hint: "Gate only: requires target active before this entry can trigger (never pulls)",
    symmetric: false,
    userOnly: true,
  },
  {
    value: "represents",
    weight: 0.4,
    hint: "Linked lore entry for a Character Card or Persona: while the card is active, only its current-state lines are sent",
    symmetric: false,
  },
];

export const LM_RELATION_VALUES: readonly string[] = LM_RELATIONS.map((relation) => relation.value);
