// Small text and record rules every writer and the live path share, so a fix lands in one place.

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export const cleanText = (value: unknown, max: number): string =>
  typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, max) : "";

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
