import { useCallback, useId, useState, type Dispatch, type SetStateAction, type ReactNode } from "react";
import { EntryPlacementFields, entryPlacement, type EntryPlacement } from "./PlacementFields";
import { LmSelect } from "./LmSelect";
import { CUSTOM_TAG_VALUE, findTagOption, tagOptions } from "./tag-options";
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

/** The tag picker and free tag text, in Edit and New entry. `children` go under the hint (the sheet button). */
export function TagField({
  tag,
  setTag,
  disabled,
  placementGroups,
  children,
}: {
  tag: string;
  setTag: Dispatch<SetStateAction<string>>;
  disabled: boolean;
  placementGroups?: readonly LmPlacementGroupConfig[];
  children?: ReactNode;
}) {
  const options = tagOptions(placementGroups);
  const listed = findTagOption(options, tag);
  const id = useId();
  return (
    <div className="min-w-0 space-y-1">
      <span className="block font-medium text-[var(--muted-foreground)]">Category / Tag</span>
      <div className="flex gap-1.5">
        <LmSelect
          label="Tag preset"
          disabled={disabled}
          value={listed ? listed.value : CUSTOM_TAG_VALUE}
          onChange={(nextValue) => {
            if (nextValue !== CUSTOM_TAG_VALUE) setTag(nextValue);
          }}
          className="mari-chrome-field h-8 w-36 rounded px-1.5 text-xs disabled:opacity-60"
          options={[...options, ...(listed ? [] : [{ value: CUSTOM_TAG_VALUE, label: "custom" }])]}
        />
        <label htmlFor={id + "-custom"} className="sr-only">
          Custom tags
        </label>
        <input
          id={id + "-custom"}
          aria-describedby={id + "-hint"}
          type="text"
          disabled={disabled}
          value={tag}
          placeholder="custom tag…"
          onChange={(event) => setTag(event.target.value)}
          className="mari-chrome-field h-8 min-w-0 flex-1 rounded px-2 text-xs disabled:opacity-60"
        />
      </div>
      <p id={id + "-hint"} className="text-[0.625rem] text-[var(--muted-foreground)]">
        Comma-separate for multi-tags (e.g. location, faction)
      </p>
      {children}
    </div>
  );
}

export function EntryFormFields({
  form,
  disabled,
  contentRows,
}: {
  form: ReturnType<typeof useEntryFields>;
  disabled: boolean;
  contentRows: number;
}) {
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
            className="mari-chrome-field h-8 w-full rounded px-2 text-xs disabled:opacity-60"
          />
        </label>
        <label className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Secondary keywords (comma-separated)</span>
          <input
            type="text"
            disabled={disabled}
            value={form.secondaryKeysText}
            onChange={(event) => form.setSecondaryKeysText(event.target.value)}
            className="mari-chrome-field h-8 w-full rounded px-2 text-xs disabled:opacity-60"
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
            disabled={disabled || !form.selective}
            value={form.selectiveLogic}
            onChange={(nextValue) => form.setSelectiveLogic(nextValue as EngineSelectiveLogic)}
            className="mari-chrome-field h-8 w-full rounded px-2 text-xs disabled:opacity-60"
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
          className="mari-chrome-field w-full rounded p-2 text-xs disabled:opacity-60"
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
          className="mari-chrome-field w-full rounded p-2 text-xs leading-relaxed disabled:opacity-60"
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
