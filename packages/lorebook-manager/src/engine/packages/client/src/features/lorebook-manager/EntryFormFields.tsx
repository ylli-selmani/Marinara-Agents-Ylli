import { useCallback, useState, type Dispatch, type SetStateAction, type ReactNode } from "react";
import { EntryPlacementFields, entryPlacement, type EntryPlacement } from "./PlacementFields";
import { LmSelect } from "./LmSelect";
import { classifyEntryWithFallback } from "../../../../shared/src/features/agents/lorebook-manager/graph-model.js";
import type {
  LmEntryNode,
  LmPlacementGroupConfig,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  parseSheetLines,
  sheetFields,
  type LmSheetOverrides,
} from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";

const SELECTIVE_LOGIC_OPTIONS = [
  { value: "and", label: "AND ANY — primary + at least one secondary" },
  { value: "and_all", label: "AND ALL — primary + all secondary keys" },
  { value: "or", label: "OR — primary OR any secondary key" },
  { value: "not", label: "NOT — primary + none of the secondary keys" },
  { value: "not_all", label: "NOT ALL — primary + not all secondary keys" },
] as const;

export type EngineSelectiveLogic = (typeof SELECTIVE_LOGIC_OPTIONS)[number]["value"];

export function toEngineSelectiveLogic(value: LmEntryNode["selectiveLogic"]): EngineSelectiveLogic {
  if (value === "andAll") return "and_all";
  if (value === "orAny") return "or";
  if (value === "notAny") return "not";
  if (value === "notAll") return "not_all";
  return "and";
}

const TAG_PRESETS = [
  { value: "", label: "Untagged (auto)" },
  { value: "lore", label: "lore" },
  { value: "character", label: "character" },
  { value: "location", label: "location" },
  { value: "faction", label: "faction" },
  { value: "item", label: "item" },
  { value: "creature", label: "creature" },
  { value: "species", label: "species" },
  { value: "ability", label: "ability" },
  { value: "quest", label: "quest" },
] as const;

function buildTagPresetOptions(placementGroups?: readonly LmPlacementGroupConfig[]) {
  const builtinValues = new Set<string>(TAG_PRESETS.map((p) => p.value).filter(Boolean));
  const builtinOptions = TAG_PRESETS.map((preset) => {
    if (!preset.value) return { value: preset.value, label: preset.label };
    const group = placementGroups?.find((g) => g.id === preset.value);
    const label = group?.label?.trim();
    const defaultTitle = preset.value[0]!.toUpperCase() + preset.value.slice(1);
    return {
      value: preset.value,
      label:
        label && label !== defaultTitle && label.toLowerCase() !== preset.value
          ? `${label} (${preset.value})`
          : preset.value,
    };
  });
  const customOptions = (placementGroups ?? [])
    .filter((group) => group.custom && !builtinValues.has(group.id.toLowerCase()))
    .map((group) => {
      const value = group.outletName.trim() || group.id;
      return {
        value,
        label:
          group.label.trim() && group.label.trim().toLowerCase() !== value.toLowerCase()
            ? `${group.label.trim()} (${value})`
            : value,
      };
    });
  return [...builtinOptions, ...customOptions];
}

export interface EntryFieldValues {
  name: string;
  tag: string;
  keysText: string;
  secondaryKeysText: string;
  description: string;
  content: string;
  enabled: boolean;
  constant: boolean;
  selective: boolean;
  selectiveLogic: EngineSelectiveLogic;
  placement: EntryPlacement;
}

export function emptyEntryFields(): EntryFieldValues {
  return {
    name: "",
    tag: "",
    keysText: "",
    secondaryKeysText: "",
    description: "",
    content: "",
    enabled: true,
    constant: false,
    selective: false,
    selectiveLogic: "and",
    placement: entryPlacement(),
  };
}

export function useEntryFields() {
  const [name, setName] = useState("");
  const [tag, setTag] = useState("");
  const [keysText, setKeysText] = useState("");
  const [secondaryKeysText, setSecondaryKeysText] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [constant, setConstant] = useState(false);
  const [placement, setPlacement] = useState<EntryPlacement>(() => entryPlacement());
  const [selective, setSelective] = useState(false);
  const [selectiveLogic, setSelectiveLogic] = useState<EngineSelectiveLogic>("and");
  const load = useCallback((values: EntryFieldValues) => {
    setName(values.name);
    setTag(values.tag);
    setKeysText(values.keysText);
    setSecondaryKeysText(values.secondaryKeysText);
    setDescription(values.description);
    setContent(values.content);
    setEnabled(values.enabled);
    setConstant(values.constant);
    setSelective(values.selective);
    setSelectiveLogic(values.selectiveLogic);
    setPlacement(values.placement);
  }, []);
  return {
    name,
    setName,
    tag,
    setTag,
    keysText,
    setKeysText,
    secondaryKeysText,
    setSecondaryKeysText,
    description,
    setDescription,
    content,
    setContent,
    enabled,
    setEnabled,
    constant,
    setConstant,
    selective,
    setSelective,
    selectiveLogic,
    setSelectiveLogic,
    placement,
    setPlacement,
    load,
  };
}

export function sheetTemplate(
  tag: string,
  category: string,
  sheetOverrides?: LmSheetOverrides,
): { key: string; fields: readonly string[] } {
  const firstTag = tag.split(",")[0]?.trim().toLowerCase() ?? "";
  const resolvedFamily = classifyEntryWithFallback(tag, category).family;
  const customSheetKey = firstTag && sheetOverrides?.[firstTag]?.length ? firstTag : null;
  const key = customSheetKey ?? resolvedFamily;
  return { key, fields: sheetFields(key, sheetOverrides) };
}

export function SheetTemplateButton({
  template,
  disabled,
  setContent,
}: {
  template: ReturnType<typeof sheetTemplate> | null;
  disabled: boolean;
  setContent: Dispatch<SetStateAction<string>>;
}) {
  if (!template || template.fields.length === 0) return null;
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() =>
        setContent((prev) => {
          const existingFields = new Set(parseSheetLines(prev).map((line) => line.field.toLowerCase()));
          const missingLines = template.fields
            .filter((field) => !existingFields.has(field.toLowerCase()))
            .map((field) => `${field}: `);
          if (missingLines.length === 0) return prev;
          const trimmed = prev.trimEnd();
          return trimmed ? `${trimmed}\n${missingLines.join("\n")}` : missingLines.join("\n");
        })
      }
      className="mari-chrome-control mari-chrome-control--small"
    >
      Fill {template.key} sheet
    </button>
  );
}

export function TagField({
  tag,
  setTag,
  disabled,
  dim,
  placementGroups,
  hint,
  children,
}: {
  tag: string;
  setTag: Dispatch<SetStateAction<string>>;
  disabled: boolean;
  dim: boolean;
  placementGroups?: readonly LmPlacementGroupConfig[];
  hint: boolean;
  children?: ReactNode;
}) {
  const tagOptions = buildTagPresetOptions(placementGroups);
  const dimClass = dim ? " disabled:opacity-60" : "";
  return (
    <div className="min-w-0 space-y-1">
      <span className="block font-medium text-[var(--muted-foreground)]">Category / Tag</span>
      <div className="flex gap-1.5">
        <LmSelect
          label="Tag preset"
          disabled={disabled}
          value={tagOptions.some((p) => p.value === tag) ? tag : "__custom__"}
          onChange={(nextValue) => {
            if (nextValue !== "__custom__") setTag(nextValue);
          }}
          className={"mari-chrome-field h-8 w-36 rounded px-1.5 text-xs" + dimClass}
          options={[
            ...tagOptions,
            ...(!tagOptions.some((p) => p.value === tag) ? [{ value: "__custom__", label: "custom" }] : []),
          ]}
        />
        {hint ? (
          <label htmlFor="lm-entry-custom-tag" className="sr-only">
            Custom tags
          </label>
        ) : null}
        <input
          {...(hint
            ? { id: "lm-entry-custom-tag", "aria-describedby": "lm-entry-tag-hint", type: "text" }
            : { type: "text", "aria-label": "Custom tag" })}
          disabled={disabled}
          value={tag}
          placeholder="custom tag…"
          onChange={(event) => setTag(event.target.value)}
          className={"mari-chrome-field h-8 min-w-0 flex-1 rounded px-2 text-xs" + dimClass}
        />
      </div>
      {hint ? (
        <p id="lm-entry-tag-hint" className="text-[0.625rem] text-[var(--muted-foreground)]">
          Comma-separate for multi-tags (e.g. location, faction)
        </p>
      ) : null}
      {children}
    </div>
  );
}

export function EntryFormFields({
  form,
  disabled,
  logicDisabled,
  dim,
  contentRows,
}: {
  form: ReturnType<typeof useEntryFields>;
  disabled: boolean;
  logicDisabled: boolean;
  dim: boolean;
  contentRows: number;
}) {
  const dimClass = dim ? " disabled:opacity-60" : "";
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Primary keywords (comma-separated)</span>
          <input
            type="text"
            disabled={disabled}
            value={form.keysText}
            onChange={(event) => form.setKeysText(event.target.value)}
            className={"mari-chrome-field h-8 w-full rounded px-2 text-xs" + dimClass}
          />
        </label>
        <label className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Secondary keywords (comma-separated)</span>
          <input
            type="text"
            disabled={disabled}
            value={form.secondaryKeysText}
            onChange={(event) => form.setSecondaryKeysText(event.target.value)}
            className={"mari-chrome-field h-8 w-full rounded px-2 text-xs" + dimClass}
          />
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex items-center gap-1.5 pt-4">
          <input
            type="checkbox"
            disabled={disabled}
            checked={form.selective}
            onChange={(event) => form.setSelective(event.target.checked)}
          />
          <span>Selective (use secondary keys condition)</span>
        </label>
        <label className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Selective logic</span>
          <LmSelect
            label="Selective logic"
            disabled={logicDisabled || !form.selective}
            value={form.selectiveLogic}
            onChange={(nextValue) => form.setSelectiveLogic(nextValue as EngineSelectiveLogic)}
            className={"mari-chrome-field h-8 w-full rounded px-2 text-xs" + dimClass}
            options={SELECTIVE_LOGIC_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
          />
        </label>
      </div>

      <label className="block space-y-1">
        <span className="block font-medium text-[var(--muted-foreground)]">Description (short summary)</span>
        <textarea
          rows={2}
          disabled={disabled}
          value={form.description}
          onChange={(event) => form.setDescription(event.target.value)}
          className={"mari-chrome-field w-full rounded p-2 text-xs" + dimClass}
        />
      </label>

      <EntryPlacementFields value={form.placement} onChange={form.setPlacement} disabled={disabled} />
      <label className="block space-y-1">
        <span className="block font-medium text-[var(--muted-foreground)]">Content</span>
        <textarea
          rows={contentRows}
          disabled={disabled}
          value={form.content}
          onChange={(event) => form.setContent(event.target.value)}
          className={"mari-chrome-field w-full rounded p-2 text-xs leading-relaxed" + dimClass}
        />
      </label>
    </>
  );
}

export function EntryFlags({ form, disabled }: { form: ReturnType<typeof useEntryFields>; disabled: boolean }) {
  return (
    <div className="flex items-center gap-4">
      <label className="flex items-center gap-1.5">
        <input
          type="checkbox"
          disabled={disabled}
          checked={form.enabled}
          onChange={(event) => form.setEnabled(event.target.checked)}
        />
        <span>Enabled</span>
      </label>
      <label className="flex items-center gap-1.5">
        <input
          type="checkbox"
          disabled={disabled}
          checked={form.constant}
          onChange={(event) => form.setConstant(event.target.checked)}
        />
        <span>Constant</span>
      </label>
    </div>
  );
}
