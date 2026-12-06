import {
  asJsonRecord,
  asRecord,
  parseStringArray,
} from "../../../../shared/src/features/agents/lorebook-manager/text-helpers.js";

// A Character Card's or Persona's fields, read one way for the graph and for Fill (H2-5.5). Each caller keeps its own
// budget: Fill cuts every field for the prompt, the graph scans the whole text for mentions. A persona arrives as a
// card too (Capability API 1.838): its appearance sits in `extensions`, its comment on the record beside `data`.

export interface CardField {
  label: string;
  value: string;
}

export interface CardFields {
  /** The card's own name; "" when it has none (the graph shows "Unnamed character"). */
  name: string;
  /** Its summary, as the graph node shows it. */
  description: string;
  /** Other names it goes by: graph mention terms. */
  aliases: string[];
  /**
   * The allowlist a fill may send to a model, labelled, in order: name, description, personality, scenario and the
   * appearance/backstory extensions, or a persona's name, description and appearance. System prompts, post-history
   * instructions, creator notes, embedded lorebooks, greetings and example messages never appear.
   */
  fields: CardField[];
  /** What the graph scans for mentions: the allowlist's text, plus a persona's comment. Never sent to a model. */
  scanText: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** `comment`: a persona record's comment, which the graph scans for mentions. */
export function cardFields(rawData: unknown, kind: "char" | "persona", comment?: unknown): CardFields {
  // A card fetched by id arrives with its data still as JSON text.
  const top = asJsonRecord(rawData);
  const inner = asRecord(top.data);
  // A V2 card (`data.data`) reads only its data block: its top level is a V1 copy the card editor never shows (D3b-2).
  const source = kind === "char" && Object.keys(inner).length > 0 ? inner : top;
  const extensions = asRecord(source.extensions);
  const name = text(source.name) || text(top.name);
  const description = text(source.description);
  const labelled: Array<[string, string]> =
    kind === "char"
      ? [
          ["Name", name],
          ["Description", description],
          ["Personality", text(source.personality)],
          ["Scenario", text(source.scenario)],
          ["Appearance", text(extensions.appearance)],
          ["Backstory", text(extensions.backstory)],
        ]
      : [
          ["Name", name],
          ["Description", description],
          ["Appearance", text(extensions.appearance)],
        ];
  const fields = labelled.filter(([, value]) => value).map(([label, value]) => ({ label, value }));
  const aliases = [
    ...new Set([
      ...parseStringArray(source.nameAliases),
      ...parseStringArray(top.nameAliases),
      ...parseStringArray(extensions.nameAliases),
    ]),
  ];
  const scanText = [
    ...fields.filter((field) => field.label !== "Name").map((field) => field.value),
    ...(kind === "persona" ? [text(comment)] : []),
  ]
    .filter(Boolean)
    .join("\n");
  return { name, description, aliases, fields, scanText };
}
