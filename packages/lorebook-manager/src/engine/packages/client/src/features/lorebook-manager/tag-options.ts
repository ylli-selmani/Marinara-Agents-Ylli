import { categoryMatchedTags } from "../../../../shared/src/features/agents/lorebook-manager/placement.js";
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

export interface TagOption {
  value: string;
  label: string;
}

/**
 * The tags an entry can be given, in Edit, New entry and the inspector: Untagged, the built-in families (a renamed one
 * shows its name), then each custom category under the tag that puts an entry in it (`categoryMatchedTags`, the tag
 * the bulk tag picker writes too). A custom category's id or outlet name stops being that tag once its tags are edited.
 */
export function tagOptions(placementGroups?: readonly LmPlacementGroupConfig[]): TagOption[] {
  const builtIn = BUILT_IN_TAGS.map((value) => {
    const label = placementGroups?.find((group) => group.id === value)?.label?.trim();
    const defaultTitle = value[0]!.toUpperCase() + value.slice(1);
    return {
      value,
      label: label && label !== defaultTitle && label.toLowerCase() !== value ? `${label} (${value})` : value,
    };
  });
  const listed = new Set<string>(["", ...BUILT_IN_TAGS]);
  const custom: TagOption[] = [];
  for (const group of placementGroups ?? []) {
    if (!group.custom) continue;
    const value = categoryMatchedTags(group)[0];
    if (!value || listed.has(value)) continue;
    listed.add(value);
    const label = group.label.trim();
    custom.push({ value, label: label && label.toLowerCase() !== value ? `${label} (${value})` : value });
  }
  return [{ value: "", label: "Untagged (auto)" }, ...builtIn, ...custom];
}
