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
}

export const LM_RELATIONS: readonly LmRelationDefinition[] = [
  {
    value: "related_to",
    hint: "General link when no specific relation fits: Quest → Town",
    symmetric: true,
  },
  {
    value: "part_of",
    hint: "A split-off section of the same subject: Kitty - Abilities → Kitty (use ↔ to always travel together)",
    symmetric: false,
  },
  { value: "is_a", hint: "A kind, form or instance of: Dark Elf → High Elf, Shiza → Dark Fae", symmetric: false },
  { value: "member_of", hint: "Belongs to a group: Student → Class 1-A", symmetric: false },
  { value: "leads", hint: "Rules or heads a group or place: Syliveera → Unseelie Court", symmetric: false },
  { value: "located_in", hint: "Lives, sits, or happens inside a place: Fae → Fae Realm", symmetric: false },
  {
    value: "owns",
    hint: "Physical item, property or place held by someone: Knight → Sword, All Might → Might Tower",
    symmetric: false,
  },
  {
    value: "uses",
    hint: "Ability, spell, technique or bloodline practiced by someone: Wizard → Fireball, Uchiha → Sharingan",
    symmetric: false,
  },
  { value: "family_of", hint: "Blood family, parents, siblings, or household kin, both ways", symmetric: true },
  { value: "lover_of", hint: "Romantic partners, spouses, or lovers, both ways", symmetric: true },
  { value: "ally_of", hint: "Friends, companions, or allies, both ways", symmetric: true },
  { value: "rival_of", hint: "Enemies or rivals, both ways", symmetric: true },
  {
    value: "represents",
    hint: "This entry is that Character Card's stub: while the card is active, only its current-state lines are sent",
    symmetric: false,
  },
];

export const LM_RELATION_VALUES: readonly string[] = LM_RELATIONS.map((relation) => relation.value);
