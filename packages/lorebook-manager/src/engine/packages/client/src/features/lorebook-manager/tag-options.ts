import {
  categoryMatchedTags,
  placementGroupForTag,
} from "../../../../shared/src/features/agents/lorebook-manager/placement.js";
import type { LmPlacementGroupConfig } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";

const BUILT_IN_TAGS = [
  "lore",
  "character",
  "location",
  "faction",
  "item",
  "creature",
  "species",
  "ability",
  "quest",
] as const;

/** The pickers' value for "the entry's tag isn't one of these"; never offered as a tag. */
export const CUSTOM_TAG_VALUE = "__custom__";

export interface TagOption {
  value: string;
  label: string;
}

/** Placement matches tags case-insensitively, so "MagicSystem" and "magicsystem" are one tag. */
export const sameTag = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** A picker group for an entry: its first tag, capitalised ("location" → "Location"); "Untagged" when it has none. */
export function tagGroupLabel(tag: string): string {
  const first = (tag.split(",")[0] ?? "").trim();
  return first ? `${first[0]!.toUpperCase()}${first.slice(1)}` : UNTAGGED_GROUP;
}
export const UNTAGGED_GROUP = "Untagged";

/** Picker groups in order: the leading ones as given, the categories alphabetically, Untagged, then the trailing ones. */
export function compareGroups(leading: readonly string[], trailing: readonly string[] = []) {
  const rank = (group: string) => {
    if (leading.includes(group)) return leading.indexOf(group);
    if (trailing.includes(group)) return leading.length + 2 + trailing.indexOf(group);
    return group === UNTAGGED_GROUP ? leading.length + 1 : leading.length;
  };
  return (a: string, b: string) => rank(a) - rank(b) || a.localeCompare(b);
}

/** The option for an entry's tag, in any case. */
export function findTagOption(options: readonly TagOption[], tag: string): TagOption | undefined {
  return options.find((option) => sameTag(option.value, tag));
}

/**
 * The tags an entry can be given, in Edit, New entry and the inspector: Untagged, the built-in families, then each
 * custom category under the first of its tags that puts an entry in it (`placementGroupForTag`, the rule placement
 * uses). A tag is labelled with the category it puts an entry in when that category is renamed or isn't the family:
 * a custom category that claims "item" turns the item option into "Relics (item)". A custom category whose tags are
 * all claimed first isn't offered.
 */
export function tagOptions(placementGroups?: readonly LmPlacementGroupConfig[]): TagOption[] {
  const groups = placementGroups ?? [];
  const named = (value: string, label: string | undefined, plainTitle: string) =>
    label && label !== plainTitle && label.toLowerCase() !== value ? `${label} (${value})` : value;
  const builtIn = BUILT_IN_TAGS.map((value) => {
    const owner = placementGroupForTag(groups, value) ?? groups.find((group) => group.id === value);
    return { value, label: named(value, owner?.label?.trim(), value[0]!.toUpperCase() + value.slice(1)) };
  });
  const listed = new Set<string>(["", CUSTOM_TAG_VALUE, ...BUILT_IN_TAGS]);
  const custom: TagOption[] = [];
  for (const group of groups) {
    if (!group.custom) continue;
    const value = categoryMatchedTags(group).find(
      (tag) => !listed.has(tag) && placementGroupForTag(groups, tag) === group,
    );
    if (!value) continue;
    listed.add(value);
    custom.push({ value, label: named(value, group.label.trim(), value) });
  }
  return [{ value: "", label: "Untagged (auto)" }, ...builtIn, ...custom];
}
