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

/**
 * The line every sheet opens with: 1–3 sentences of plain prose that name the subject and say what it is, so a sheet
 * keeps its whole; the summary is drawn from it (Ylli, 2026-12-04). Unlabelled prose an entry opens with stands for it.
 */
export const LM_SHEET_LEAD = "Description";

export const LM_SHEET_TEMPLATES: Readonly<Record<EntityFamily, readonly string[]>> = {
  character: [
    LM_SHEET_LEAD,
    "Aliases",
    "Role",
    "Affiliation",
    "Age",
    "Backstory",
    "Appearance",
    "Personality",
    "Abilities",
    "Relationships",
    "Currently",
  ],
  location: [LM_SHEET_LEAD, "Backstory", "Atmosphere", "Notable features", "Currently"],
  faction: [LM_SHEET_LEAD, "Backstory", "Goals", "Stance", "Currently"],
  item: [LM_SHEET_LEAD, "Properties", "Condition", "Origin", "Currently"],
  creature: [LM_SHEET_LEAD, "Nature", "Abilities", "Weaknesses", "Currently"],
  species: [LM_SHEET_LEAD, "Traits", "Origin"],
  ability: [LM_SHEET_LEAD, "Effect", "Requirements", "Limits"],
  quest: [LM_SHEET_LEAD, "Goal", "Status", "Steps", "Reward", "Currently"],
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

const isLead = (field: string) => field.toLowerCase() === LM_SHEET_LEAD.toLowerCase();

/**
 * The unlabelled prose an entry opens with ("Alya is a teenage human girl…"), as its first paragraph's line indexes:
 * it stands for the Description line. Null when the text opens with a Field: line or is empty.
 */
function leadProse(lines: readonly string[]): { start: number; end: number } | null {
  let start = 0;
  while (start < lines.length && !lines[start]!.trim()) start++;
  if (start >= lines.length || parseSheetLines(lines[start]!).length > 0) return null;
  let end = start;
  while (end + 1 < lines.length && lines[end + 1]!.trim() && parseSheetLines(lines[end + 1]!).length === 0) end++;
  // A rule ("---", "***") is no Description.
  return isPopulatedSheetValue(lines.slice(start, end + 1).join(" ")) ? { start, end } : null;
}

/**
 * Lower-cased names of the lines that have a value. Leading prose counts as the Description when there is no
 * "Description:" line (a blank one is the line edits write, as in sheetLineValues).
 */
export function populatedSheetFields(content: string): Set<string> {
  const lines = parseSheetLines(content);
  const present = new Set(
    lines.filter((line) => isPopulatedSheetValue(line.value)).map((line) => line.field.toLowerCase()),
  );
  const lead = LM_SHEET_LEAD.toLowerCase();
  if (!lines.some((line) => line.field.toLowerCase() === lead) && leadProse(content.split(/\r?\n/u))) {
    present.add(lead);
  }
  return present;
}

/**
 * Each line's value by lower-cased field, the first line where a field is listed twice (the one edits read and write).
 * With no Description line, leading prose is the Description's value, so an edit to it shows and guards that prose.
 */
export function sheetLineValues(content: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of parseSheetLines(content)) {
    if (!values.has(line.field.toLowerCase())) values.set(line.field.toLowerCase(), line.value);
  }
  const lead = LM_SHEET_LEAD.toLowerCase();
  const lines = content.split(/\r?\n/u);
  const prose = values.has(lead) ? null : leadProse(lines);
  if (prose) {
    values.set(
      lead,
      lines
        .slice(prose.start, prose.end + 1)
        .join(" ")
        .replace(/\s+/gu, " ")
        .trim(),
    );
  }
  return values;
}

/** Template lines with no value yet (absent, or "Age:" left blank). Leading prose counts as the Description. */
export function missingSheetLines(content: string, template: readonly string[]): string[] {
  const present = populatedSheetFields(content);
  return template.filter((field) => !present.has(field.toLowerCase()));
}

export function missingSheetFields(content: string, family: unknown, overrides?: LmSheetOverrides): string[] {
  return missingSheetLines(content, sheetFields(family, overrides));
}

/** Where a new line goes: the Description on top, any other before Currently (the last, replaceable line) or last. */
function insertSheetLine(lines: string[], field: string, line: string): void {
  if (isLead(field)) {
    let top = 0;
    while (top < lines.length && !lines[top]!.trim()) top++;
    lines.splice(top, 0, line);
    return;
  }
  const currently =
    field.toLowerCase() === "currently" ? -1 : lines.findIndex((text) => fieldPattern("Currently").test(text));
  if (currently >= 0) {
    lines.splice(currently, 0, line);
    return;
  }
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
  lines.push(line);
}

/**
 * "Fill <kind> sheet": the template's absent lines, blank, each where it belongs. Opening prose is the Description, so
 * it becomes that line's value, words unchanged: labelled where there is no line, moved into a blank one (D3b-6).
 */
export function withBlankSheetLines(content: string, template: readonly string[]): string {
  const ending = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.trim() ? content.trimEnd().split(/\r?\n/u) : [];
  const lead = LM_SHEET_LEAD.toLowerCase();
  const prose = template.some((field) => field.toLowerCase() === lead) ? leadProse(lines) : null;
  const descriptionLine = parseSheetLines(content).find((line) => line.field.toLowerCase() === lead);
  let labelled = false;
  if (prose && (!descriptionLine || !isPopulatedSheetValue(descriptionLine.value))) {
    const text = lines
      .slice(prose.start, prose.end + 1)
      .join(" ")
      .replace(/\s+/gu, " ")
      .trim();
    // The blank line sits below the prose (prose opens the entry), so removing it first keeps the prose's indexes.
    const blank = descriptionLine ? lines.findIndex((line) => fieldPattern(LM_SHEET_LEAD).test(line)) : -1;
    if (blank > prose.end) lines.splice(blank, 1);
    lines.splice(prose.start, prose.end - prose.start + 1, `${LM_SHEET_LEAD}: ${text}`);
    labelled = true;
  }
  const present = new Set(parseSheetLines(lines.join("\n")).map((line) => line.field.toLowerCase()));
  const missing = template.filter((field) => !present.has(field.toLowerCase()));
  if (missing.length === 0 && !labelled) return content;
  for (const field of missing) insertSheetLine(lines, field, `${field}: `);
  return lines.join(ending);
}

export function sheetFieldEdits(
  content: string,
  template: readonly string[],
  raw: unknown,
  includeUnchanged = false,
): LmFieldEdit[] {
  const lines = parseSheetLines(content);
  const values = sheetLineValues(content);
  const allowed = [...template, ...lines.map((line) => line.field)];
  const edits: LmFieldEdit[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== "object") continue;
    const name = sheetFieldName(item.field);
    const field = allowed.find((field) => field.toLowerCase() === name.toLowerCase());
    if (!field) continue;
    const to = sheetValue(field, item.value);
    const from = values.get(field.toLowerCase()) ?? null;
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
    } else if (!content.trim()) {
      content = `${edit.field}: ${value}`;
      continue;
    } else {
      // A new Description takes the place of the prose it stands for: the first paragraph, nothing after it.
      const lead = isLead(edit.field) ? leadProse(lines) : null;
      if (lead) lines.splice(lead.start, lead.end - lead.start + 1, `${edit.field}: ${value}`);
      else insertSheetLine(lines, edit.field, `${edit.field}: ${value}`);
    }
    content = lines.join(ending);
  }
  return content;
}

export function isProseOnlyContent(content: string): boolean {
  return Boolean(content.trim()) && parseSheetLines(content).length === 0;
}

/**
 * Format field edits into a clean standalone sheet (used when explicitly converting a prose-only entry to a sheet),
 * keeping Description first, template order next (or existing order), any extra fields before Currently, and
 * Currently last.
 */
export function replaceProseWithSheet(edits: readonly LmFieldEdit[], template?: readonly string[]): string {
  const byKey = new Map<string, { field: string; value: string }>();
  for (const edit of edits) {
    const value = sheetValue(edit.field, edit.to);
    if (!value) continue;
    const key = edit.field.toLowerCase();
    byKey.set(key, { field: byKey.get(key)?.field ?? edit.field, value });
  }
  const ordered: Array<{ field: string; value: string }> = [];
  const take = (key: string) => {
    const hit = byKey.get(key);
    if (!hit) return;
    byKey.delete(key);
    ordered.push(hit);
  };
  take(LM_SHEET_LEAD.toLowerCase());
  for (const field of template ?? []) {
    const key = field.toLowerCase();
    if (key !== "currently") take(key);
  }
  for (const key of [...byKey.keys()]) {
    if (key !== "currently") take(key);
  }
  take("currently");
  return ordered.map(({ field, value }) => `${field}: ${value}`).join("\n");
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
