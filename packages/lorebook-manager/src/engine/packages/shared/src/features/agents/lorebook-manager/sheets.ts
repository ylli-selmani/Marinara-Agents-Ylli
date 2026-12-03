import { ENTITY_FAMILIES, type EntityFamily } from "./schema.js";

export const LM_CARD_STATE_FIELDS = ["Role", "Affiliation", "Relationships", "Currently"] as const;

export type LmSheetOverrides = Partial<Record<EntityFamily, string[]>> & {
  cardState?: string[];
  [key: string]: string[] | undefined;
};
export interface LmFieldEdit {
  field: string;
  from: string | null;
  to: string;
}

export const LM_SHEET_TEMPLATES: Readonly<Record<EntityFamily, readonly string[]>> = {
  character: [
    "Aliases",
    "Role",
    "Affiliation",
    "Age",
    "Appearance",
    "Personality",
    "Abilities",
    "Relationships",
    "Currently",
  ],
  location: ["Type", "Region", "Atmosphere", "Notable features", "Inhabitants", "Currently"],
  faction: ["Type", "Leader", "Headquarters", "Members", "Goals", "Stance", "Currently"],
  item: ["Type", "Owner", "Properties", "Condition", "Origin", "Currently"],
  creature: ["Nature", "Habitat", "Abilities", "Weaknesses", "Currently"],
  species: ["Traits", "Origin", "Habitat", "Notable members"],
  ability: ["Type", "Users", "Effect", "Requirements", "Limits"],
  quest: ["Goal", "Giver", "Status", "Steps", "Reward", "Currently"],
  lore: [],
};

export function sheetFamily(family: unknown): EntityFamily {
  if (family === "event") return "quest";
  return ENTITY_FAMILIES.includes(family as EntityFamily) ? (family as EntityFamily) : "lore";
}

export function sheetFields(familyOrId: unknown, overrides?: LmSheetOverrides): readonly string[] {
  const rawKey = typeof familyOrId === "string" ? familyOrId.trim().toLowerCase() : "";
  if (rawKey === "lore") return [];
  if (rawKey && overrides?.[rawKey] !== undefined) return overrides[rawKey]!;
  const key = sheetFamily(familyOrId);
  return key === "lore" ? [] : (overrides?.[key] ?? LM_SHEET_TEMPLATES[key]);
}

export function cardStateFields(overrides?: LmSheetOverrides): readonly string[] {
  return overrides?.cardState ?? LM_CARD_STATE_FIELDS;
}

export function stubSheetFields(overrides?: LmSheetOverrides): readonly string[] {
  const fields = [...sheetFields("character", overrides)];
  for (const field of cardStateFields(overrides)) {
    if (!fields.some((existing) => existing.toLowerCase() === field.toLowerCase())) fields.push(field);
  }
  return fields;
}

export function sheetFieldName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const field = raw.trim();
  return !field || field.length > 40 || /[:\r\n"'“”‘’]|\/\/|\*\*/u.test(field) ? "" : field;
}

const CUSTOM_SHEET_KEY = /^[a-z0-9][a-z0-9_-]{0,47}$/u;

export function normalizeSheetOverrides(raw: unknown): LmSheetOverrides {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const result: LmSheetOverrides = {};
  for (const [rawKey, rawList] of Object.entries(record)) {
    if (!Array.isArray(rawList)) continue;
    const isCardState = rawKey === "cardState";
    const normalizedKey = isCardState ? "cardState" : rawKey.trim().toLowerCase();
    if (!isCardState && (normalizedKey === "lore" || !CUSTOM_SHEET_KEY.test(normalizedKey))) continue;
    const seen = new Set<string>();
    const fields: string[] = [];
    for (const item of rawList as unknown[]) {
      const field = sheetFieldName(typeof item === "string" ? item.trim().slice(0, 40) : item);
      if (!field || seen.has(field.toLowerCase())) continue;
      seen.add(field.toLowerCase());
      fields.push(field);
      if (fields.length === 20) break;
    }
    const builtinFamily = ENTITY_FAMILIES.includes(normalizedKey as EntityFamily)
      ? (normalizedKey as EntityFamily)
      : null;
    if (isCardState || builtinFamily) {
      const defaults = isCardState ? LM_CARD_STATE_FIELDS : LM_SHEET_TEMPLATES[builtinFamily!];
      if (JSON.stringify(fields) !== JSON.stringify(defaults)) result[normalizedKey] = fields;
    } else if (fields.length > 0 || rawList.length === 0) {
      // An explicitly empty custom template is meaningful: it asks for a free-text sheet.
      result[normalizedKey] = fields;
    }
  }
  return result;
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const fieldPattern = (field: string) => new RegExp(`^\\s*${escapeRegex(field)}\\s*:[ \\t]*`, "iu");

export function sheetValue(field: string, raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/\s+/gu, " ").trim().replace(fieldPattern(field), "").trim() : "";
}

/** Plain Field: lines only: **Field:** markdown is not matched; values are single-line. */
export function parseSheetLines(content: string): Array<{ field: string; value: string }> {
  return content.split(/\r?\n/u).flatMap((line) => {
    if (/^\s*(?:[a-z][a-z0-9+.-]*:\/\/|\d{1,2}:\d{2}\b)/iu.test(line)) return [];
    const match = /^\s*([^:]+?)\s*:[ \t]*(.*)$/u.exec(line);
    const field = sheetFieldName(match?.[1]);
    return field ? [{ field, value: match![2]!.trim() }] : [];
  });
}

/** Recognized, populated sheet lines only, in their original content order. */
export function stubSheetLines(content: string, fields: readonly string[] = LM_CARD_STATE_FIELDS): string[] {
  const allowed = new Set(fields.map((field) => field.toLowerCase()));
  return parseSheetLines(content)
    .filter((line) => allowed.has(line.field.toLowerCase()) && line.value)
    .map(({ field, value }) => `${field}: ${value}`);
}

/** Match comparableFact's notion of a real value: punctuation-only placeholders are empty. */
export function isPopulatedSheetValue(value: string | null | undefined): boolean {
  return typeof value === "string" && /[\p{L}\p{N}]/u.test(value);
}

export function missingSheetFields(content: string, family: unknown, overrides?: LmSheetOverrides): string[] {
  const present = new Set(
    parseSheetLines(content)
      .filter((line) => isPopulatedSheetValue(line.value))
      .map((line) => line.field.toLowerCase()),
  );
  return sheetFields(family, overrides).filter((field) => !present.has(field.toLowerCase()));
}

export function sheetFieldEdits(
  content: string,
  template: readonly string[],
  raw: unknown,
  includeUnchanged = false,
): LmFieldEdit[] {
  const lines = parseSheetLines(content);
  const allowed = [...template, ...lines.map((line) => line.field)];
  const edits: LmFieldEdit[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== "object") continue;
    const name = sheetFieldName(item.field);
    const field = allowed.find((field) => field.toLowerCase() === name.toLowerCase());
    if (!field) continue;
    const to = sheetValue(field, item.value);
    const from = lines.find((line) => line.field.toLowerCase() === field.toLowerCase())?.value ?? null;
    if (to) edits.push({ field, from, to });
  }
  return foldFieldEdits([], edits, includeUnchanged);
}

export function normalizeFieldEdits(raw: unknown): LmFieldEdit[] {
  return (Array.isArray(raw) ? raw : []).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const field = sheetFieldName(item.field);
    const to = field ? sheetValue(field, item.to) : "";
    return field && to && (item.from === null || typeof item.from === "string") ? [{ field, from: item.from, to }] : [];
  });
}

export function foldFieldEdits(
  existing: readonly LmFieldEdit[],
  incoming: readonly LmFieldEdit[],
  includeUnchanged = false,
): LmFieldEdit[] {
  const edits = new Map<string, LmFieldEdit>();
  for (const edit of [...existing, ...incoming]) {
    const key = edit.field.toLowerCase();
    const first = edits.get(key);
    edits.set(key, first ? { ...first, to: edit.to } : { ...edit });
  }
  return [...edits.values()].filter((edit) => includeUnchanged || edit.from !== edit.to);
}

export function applyFieldEdits(content: string, edits: readonly LmFieldEdit[]): string {
  const ending = content.includes("\r\n") ? "\r\n" : "\n";
  for (const edit of edits) {
    const pattern = fieldPattern(edit.field);
    const lines = content.split(/\r?\n/u);
    const index = lines.findIndex((line) => pattern.test(line));
    const value = sheetValue(edit.field, edit.to);
    if (!value) continue;
    if (index >= 0) {
      // A blank "Age:" line gets its space back: "Age: 41", not "Age:41".
      const prefix = lines[index]!.match(pattern)![0];
      lines[index] = `${prefix}${/:$/u.test(prefix) ? " " : ""}${value}`;
      content = lines.join(ending);
    } else content = `${content}${content && !content.endsWith("\n") ? ending : ""}${edit.field}: ${value}`;
  }
  return content;
}

export function createSheetContent(template: readonly string[], raw: unknown): string {
  const edits = sheetFieldEdits("", template, raw);
  return template
    .flatMap((field) => {
      const edit = edits.find((edit) => edit.field.toLowerCase() === field.toLowerCase());
      return edit ? [`${field}: ${edit.to}`] : [];
    })
    .join("\n");
}
