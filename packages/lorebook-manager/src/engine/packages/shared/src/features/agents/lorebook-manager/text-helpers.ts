// Small text and record rules every writer and the live path share, so a fix lands in one place.

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Like {@link asRecord}, but also reads JSON text: the Engine returns some rows' data still serialised. */
export function asJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value) as unknown);
    } catch {
      return {};
    }
  }
  return asRecord(value);
}

/** The non-blank strings of an array, trimmed. */
export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((s) => s.trim());
}

/** A list stored as an array, as JSON text, or as comma-separated text. */
export function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return asStringArray(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return asStringArray(parsed);
    } catch {
      return trimmed
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
    }
  }
  return [];
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Scripts with no spaces between words: whole words would stop such a key from matching inside a sentence. */
export const NO_WORD_GAPS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

/** At most `max` UTF-16 units, never ending on half of an emoji or another astral character. */
export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/u.test(text[max - 1] ?? "") ? max - 1 : max;
  return text.slice(0, end);
}

/** A model's or person's text as one line: whitespace collapsed, trimmed, cut to `max`. */
export const cleanText = (value: unknown, max: number): string =>
  typeof value === "string" ? truncateText(value.replace(/\s+/gu, " ").trim(), max) : "";

/** The description a new linked lore entry (stub) starts with. Scribe treats it as blank. */
export function stubPlaceholderDescription(name: string, kind: "card" | "persona"): string {
  return `Linked lore entry for the ${name} ${kind}`;
}

const STUB_PLACEHOLDER = /^Linked lore entry for the .+ (?:card|persona)$/u;

export function isStubPlaceholderDescription(text: string): boolean {
  return STUB_PLACEHOLDER.test(text.trim());
}

/** An entry's own summary: a stub's placeholder ("Linked lore entry for the X card") counts as none. */
export const summaryText = (description: string) =>
  isStubPlaceholderDescription(description) ? "" : description.trim();
