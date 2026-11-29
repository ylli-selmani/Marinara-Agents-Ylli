import { LM_RELATIONS } from "../../../../shared/src/features/agents/lorebook-manager/relations.js";
import { getHostComponents, type HostSelectOption } from "./host-components";

/**
 * Relation picker: the host's shared Select (hint as subtext) when the Engine provides it,
 * a native select with the hint as tooltip otherwise.
 */
export function RelationPicker({
  value,
  onChange,
  ariaLabel,
  fallbackClassName,
}: {
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  fallbackClassName: string;
}) {
  const HostSelect = getHostComponents().Select;
  // Keep a relation from older data selectable even if it isn't in the catalog.
  const custom = value && !LM_RELATIONS.some((relation) => relation.value === value) ? value : null;
  const options: HostSelectOption[] = [
    ...LM_RELATIONS.map((relation) => ({ value: relation.value, label: relation.value, description: relation.hint })),
    ...(custom ? [{ value: custom, label: custom, description: "Custom relation" }] : []),
  ];

  if (HostSelect) {
    return (
      <HostSelect
        value={value}
        options={options}
        onChange={onChange}
        label={ariaLabel}
        title={ariaLabel}
        className={fallbackClassName}
      />
    );
  }
  return (
    <select
      aria-label={ariaLabel}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className={fallbackClassName}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value} title={option.description}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

export type LinkTargetGroup = "Character Cards" | "Personas" | "Entries";

export interface LinkTargetOption {
  ref: string;
  name: string;
  nodeType: "lore" | "character" | "persona";
  lorebookName?: string;
  group?: LinkTargetGroup;
  description?: string;
  searchAlias?: string;
}

const LINK_TARGET_GROUPS: readonly LinkTargetGroup[] = ["Character Cards", "Personas", "Entries"];

export function buildLinkTargetSelectOptions(targets: readonly LinkTargetOption[]): HostSelectOption[] {
  return targets
    .map((target) => ({
      value: target.ref,
      label: target.name,
      description:
        target.description ??
        (target.nodeType === "lore"
          ? target.lorebookName
          : target.nodeType === "character"
            ? "Character Card"
            : "Persona"),
      searchText: [target.name, target.lorebookName ?? "", target.description ?? "", target.searchAlias ?? ""]
        .filter(Boolean)
        .join(" "),
      group:
        target.group ??
        (target.nodeType === "character" ? "Character Cards" : target.nodeType === "persona" ? "Personas" : "Entries"),
    }))
    .sort(
      (a, b) =>
        LINK_TARGET_GROUPS.indexOf(a.group) - LINK_TARGET_GROUPS.indexOf(b.group) || a.label.localeCompare(b.label),
    );
}

/**
 * Searchable link-target picker grouped into Entries / Character Cards / Personas, with the lorebook as subtext.
 * Falls back to a native select when the host has no shared Select.
 */
export function LinkTargetPicker({
  value,
  targets,
  onChange,
  placeholder,
  fallbackClassName,
}: {
  value: string;
  targets: readonly LinkTargetOption[];
  onChange: (value: string) => void;
  placeholder: string;
  fallbackClassName: string;
}) {
  const HostSelect = getHostComponents().Select;
  const options = buildLinkTargetSelectOptions(targets);

  if (HostSelect) {
    return (
      <HostSelect
        value={value || null}
        options={options}
        onChange={onChange}
        label="Link target"
        title="Link target"
        placeholder={placeholder}
        searchable
        className={fallbackClassName}
      />
    );
  }
  return (
    <select
      aria-label="Target entity"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className={fallbackClassName}
    >
      <option value="">{placeholder}</option>
      {LINK_TARGET_GROUPS.map((group) => {
        const members = options.filter((option) => option.group === group);
        return members.length ? (
          <optgroup key={group} label={group}>
            {members.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
                {option.description ? ` · ${option.description}` : ""}
              </option>
            ))}
          </optgroup>
        ) : null;
      })}
    </select>
  );
}
