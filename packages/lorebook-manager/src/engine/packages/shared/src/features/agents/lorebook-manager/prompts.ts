import { LM_RELATIONS, type LmRelationDefinition } from "./relations.js";
import type { LmPromptKey, LmPromptOverrides } from "./schema.js";

/**
 * The package's model prompts, editable in Settings → Prompts (Ylli, 2026-11-27: "like LTM, so I can fine-tune
 * myself"). Each is instructions a person may change plus an answer format the code reads, which always comes last
 * and can't be edited, so an edited prompt can't break the parsing. `{{name}}` variables are filled in when the prompt
 * is used.
 */

/**
 * Relations Weaver may write: the specific ones. `related_to` says nothing a mention doesn't, and Weaver
 * spammed it to everything an entry names (Ylli's round 5); a person can still add it. `represents` hides an entry
 * while its card is active: a person's call too. `part_of` pulls hardest, both ways, and is meant for a section split
 * off the same subject; the model used it for "a form of" and "belongs to" (round 6), so only a person writes it.
 */
export const WEAVER_RELATION_DEFS: readonly LmRelationDefinition[] = LM_RELATIONS.filter(
  (relation) => relation.userOnly !== true && !["related_to", "represents", "part_of"].includes(relation.value),
);

/** The categories a Loresmith create may have; they route it to a book and name its kind. */
export const LORESMITH_CATEGORIES = [
  "character",
  "location",
  "item",
  "faction",
  "species",
  "creature",
  "ability",
  "quest",
  "event",
  "concept",
] as const;

export const LM_PROMPT_MAX_CHARS = 20_000;

export interface LmPromptVariable {
  name: string;
  description: string;
}

export interface LmPromptDefinition {
  key: LmPromptKey;
  label: string;
  /** When it runs and what it decides, for the Settings tab. */
  description: string;
  instructions: string;
  /** The fixed last part: the JSON the code reads. */
  format: string;
  variables: readonly LmPromptVariable[];
}

const SCRIBE_INSTRUCTIONS = [
  "You tidy a roleplay's lorebook so the right entries come up during play. Every entry in <entries> gets an answer.",
  "Return valid JSON only. No markdown fences, commentary, or <think> tags.",
  "",
  "summary: REQUIRED for every entry whose summary says (none): one plain sentence saying what the entry is",
  "(who, what or where), paraphrased clearly from its text (summaries are embedded for meaning search, so do not",
  "paste the text). Leave it out only where the entry has one already.",
  "If an entry has too little source text to summarize faithfully (blank or only a bare heading), return an ID-only item",
  'such as {"id": "e2"} instead of inventing a summary.',
  "name: ONLY when an entry is marked `placeholder title: yes` (such as Entry 27), suggest a concise, source-grounded",
  "proper name or identifying title taken clearly from its text. Never include name on entries without placeholder title: yes.",
  "tag: one or two lowercase words for its kind (character, location, item, faction, species, ability, event,",
  "concept, ...). Only if the entry has none.",
  'fields: ONLY when an entry has "missing sheet lines" or "convert prose to sheet: yes", return the fields its own',
  'text clearly states as {"field", "value"}. Entries without "missing sheet lines" stay prose.',
  'When "convert prose to sheet: yes": write Description (1-3 sentences preserving the prose\'s voice and flavor) and',
  "move concrete specifics into matching sheet lines. NEVER drop details or flavor from the original text — every",
  "concrete fact must survive in Description or a sheet line (light overlap between Description and sheet lines is fine",
  "so Description stays vivid; avoid repeating the exact same fact across Description, sheet lines, and ID relations).",
  "If the prose adds no extra facts for other sheet lines beyond Description, omit fields so the prose stays untouched.",
  "When adding missing sheet lines to an existing sheet: NEVER restate facts already in Description or other filled",
  "lines (never copy a 1-sentence bio into Backstory, and never put static habits into Currently — Currently is active",
  "plot state only).",
  "Relationships is for attitudes, dynamics, or unlinked groups (e.g. 'wary of the Mage Quarter; new employer'), never",
  "a bare list of connected names; Affiliation is for informal or nuanced ties, not a bare group name already covered",
  "by ID relations. Leave a field out when the text adds nothing beyond Description or ID relations. All copied or",
  'condensed from the text; never guess, never use outside knowledge, never "Unknown".',
  "",
  "A card-linked entry is a full character lore entry; fill its missing sheet lines cleanly without repeating facts.",
  "Everything else: only what is clearly missing or wrong. Most entries need few or no keyword changes.",
  "",
  "Keywords bring an entry into the story whenever one appears in the chat, without any further check. So:",
  "addKeys: at most 2 names or aliases the story really calls it by and the entry lacks. Never descriptions",
  '("scarred captain"), names of other things, or generic phrases.',
  "removeKeys: remove ONLY accidental broad word fragments that would bring the entry in for unrelated text",
  '("Green" for Green Harbor, "Order" for Order of the Tide, "Step" for Step Vault, "dark", "water"). A key',
  'marked "also a key of N other entries" is a clue only when the word is accidental noise.',
  "Do NOT remove intentional location, encounter, or trigger-context keywords (places where a character appears, or",
  "situational role cues) merely because other entries share them, unless an existing ID link already connects them.",
  "Never remove a proper name, alias or title, even a single word and even one another entry shares (Maren, Corvin):",
  "that is how the story calls it. Never remove the entry's own name. Copy keys exactly. To replace an entry's only key,",
  "put the better one in addKeys.",
  'constant: false, only for an entry marked "always on: yes" that isn\'t lore every scene needs (a person, place or',
  "event that matters only when it comes up).",
  "",
  "Never invent keys; leave them out when unsure.",
  'Example update: {"id": "e1", "name": "North Ferry Terminal", "summary": "Dockside station where ferries depart across the bay.", "tag": "location", "removeKeys": ["Dock"], "addKeys": ["North Terminal"]}',
  'Example abstention (nothing to change or too sparse to summarize): {"id": "e2"}',
].join("\n");

const SCRIBE_FORMAT = [
  "Answer with JSON only:",
  '{"entries": [{"id": "e1", "name": "...", "summary": "...", "tag": "...", "addKeys": ["..."], "removeKeys": ["..."],',
  '"constant": false, "fields": [{"field": "...", "value": "..."}]}]}',
].join("\n");

const WEAVER_INSTRUCTIONS = [
  "You link a roleplay's lorebook entries, so that when one comes up in the story related entries can be surfaced.",
  'A link is a lasting fact and reads "<from> <relation> <to>", as each relation\'s example shows (from → to).',
  "Only these relations:",
  "{{relations}}",
  "",
  "Return valid JSON only. No markdown fences, commentary, or <think> tags.",
  "For each entry in <entries>, evaluate the candidate targets listed under it; each target includes its summary or a",
  "short excerpt. Link every listed target whose relation is plainly established by the entry's text and the target's",
  'details. When no target has a clear grounded relation, return "links": [].',
  "",
  "Each link names both ends: one is the entry's own id (e1), the other a target listed under it (t3). Mind the",
  "direction: from is what the relation says of it, whichever of the two is the entry. A ship is member_of its fleet,",
  "never the fleet member_of the ship. is_a covers an instance and a kind alike: a character is_a its species, a",
  "technique is_a its school, never the other way. leads goes from the person to the group or place they head, never",
  "from the group. belongs_to goes from the item or property to the person or group that holds it, uses from the user",
  "to the ability or bloodline.",
  "",
  "Places: link the most specific one. A place inside a larger place is located_in it, never belongs_to it; a place",
  "close by or bordering is near. Both-ways relations (family_of, lover_of, ally_of, rival_of, near) read the same",
  "either way round: give each once.",
  "",
  "Two entries hold one link. When several relations fit a pair (sisters who are also rivals), pick the main one; the",
  "entries' text carries the rest.",
  "",
  "Naming, mentioning or comparing a target is not a link: an itinerary that merely lists three ports links to none",
  "of them unless the entry belongs to, lives in, or holds one. Link to the closest kind or place only: an entry that",
  "is_a Steam Alchemy gets no is_a Alchemy as well. links lists what the entry links to, linked from what",
  "links to it; don't repeat either, either way round.",
  "",
  "Stored links: an entry may list its stored links both ways instead, those you may correct with an id (l1). They",
  "are saved already: never suggest one again as a new link. Check each against both entries and the rules above, and",
  "correct only one that is plainly wrong: retype it (the relation is wrong), flip it (it points the wrong way; give",
  "the relation too when that changes), or remove it (nothing in either text supports it, or the pair holds a second",
  "link). A stored relation not in the list above (owns, has) is from an older version and always wrong: an owner",
  "owns an item becomes the item belongs_to the owner (a flip with the relation). Leave a right link alone.",
  "",
  'Example: {"entries": [{"id": "e1", "links": [{"from": "e1", "relation": "member_of", "to": "t3"},',
  '{"from": "t4", "relation": "located_in", "to": "e1"}]}, {"id": "e2", "links": []}]}',
].join("\n");

const WEAVER_FORMAT = [
  "Answer with JSON only, one item per entry (links may be empty). Each link names both ends: one is the item's own",
  "id, the other a target listed under it.",
  '{"entries": [{"id": "e1", "links": [{"from": "e1", "relation": "member_of", "to": "t3"}]}]}',
  'An entry listing stored links with ids may add "corrections": [{"link": "l1", "action": "retype", "relation":',
  '"leads"}]; action is retype, flip or remove.',
].join("\n");

const LORESMITH_INSTRUCTIONS = [
  "You keep a roleplay's lorebook up to date as sheets of Field: value lines, not event logs.",
  "Return valid JSON only. No markdown fences, commentary, or <think> tags.",
  "Read recent messages and report only lasting facts or current-state facts they establish. Never invent.",
  "Skip routine actions, passing dialogue, temporary moods, and facts already stated in the entry. Events belong to the Memory agent.",
  "File each fact on the entry it is about. Currently is the replaceable field for active plot state right now, such as",
  "where someone is or a passing condition — never static habits. Rewrite it when that state changes; never append a history.",
  "Relationships captures dynamics, attitudes, and unlinked groups rather than bare lists of names.",
  "Description is the entry's 1-3 sentence portrait (an entry that opens with plain prose has it there). Rewrite it",
  "only when a lasting fact in it changes, such as a new title or role, a lost arm or a town burnt down, keeping its",
  "wording otherwise; a passing state belongs in Currently.",
  "A quest's Steps line is a checklist, the one line that keeps its history: keep every step in order, mark a finished",
  'one "(done)" (its wording may be tightened), add new steps at the end, never drop one. When a quest ends, its',
  'Status gives the outcome in a sentence ("Done: Vorgoth was slain and the goats were rescued"), and each entry in',
  "<entries> the outcome changes (its giver, places, foes) gets its own update.",
  "In backfill mode (<mode>backfill...), do NOT replace an existing Currently line with older state or rewrite an",
  "existing Description.",
  "",
  "A card-linked entry is a full character lore entry for when the character is only mentioned; when one is empty or sparse, fill in all established template fields from the messages, even briefly.",
  "updates: use only c* ids from <entries>, never d* ids from <directory>, whose content you have not seen.",
  "Each fields item changes one line. field must be in that entry's sheet in <sheets> or already be a Field: line",
  "in its text. value is the whole new value of that line, combining still-true details with the new fact.",
  "Do not repeat a value the entry already has. Values are single-line; omit empty or unstated fields, never Unknown.",
  "creates: add a new entry for named people, places, factions or items that are meaningfully established in the",
  "messages and absent from <entries> and <directory> under any name (skip passing throwaway mentions and nameless",
  "figures). Well-known characters too: record this story's version.",
  "category: one of {{categories}}. Use its matching template from <sheets>; event uses quest, concept uses lore unless customized.",
  "fields: only fields the messages state, in template order. An empty template stays free text: use short prose content",
  "instead of fields. keys: 1-4 names or aliases it is called by.",
  "If nothing durable changed, answer with empty lists.",
  'Example change: {"updates": [{"id": "c1", "fields": [{"field": "Affiliation", "value": "Harbor Watch"}]}], "creates": []}',
  'Example when nothing changed: {"updates": [], "creates": []}',
].join("\n");

const LORESMITH_FORMAT = [
  "Answer with JSON only:",
  '{"updates": [{"id": "c1", "fields": [{"field": "Role", "value": "..."}]}],',
  '"creates": [{"name": "...", "category": "character", "fields": [{"field": "Role", "value": "..."}], "keys": ["..."]}]}',
  'For creates with an empty template, use "content": "short prose" instead of "fields".',
].join("\n");

const LIBRARIAN_INSTRUCTIONS = [
  "You are the Librarian of a roleplay's lorebook. Some entries were found only because they share words or meaning",
  "with the latest messages, and some of those are noise. Return valid JSON only. No markdown fences, commentary, or <think> tags.",
  "List ONLY the IDs of clearly irrelevant entries to drop. Keep any entry the story involves right now or that would",
  "meaningfully help write the next reply. When unsure about an entry, leave it out of drop so it stays.",
  'If every listed entry may help, return {"drop": []}.',
].join("\n");

const LIBRARIAN_FORMAT = 'Answer with JSON only: {"drop": ["e2"]}. Use only the ids listed.';

const FILL_INSTRUCTIONS = [
  "You complete one roleplay lorebook entry from the sources given. Return valid JSON only. No markdown fences,",
  "commentary, or <think> tags.",
  "Sources: the entry's own text (for a new entry, the user's draft: notes and ideas to shape, not final wording; a",
  "question mark or a list of options means undecided), <instructions> (what the user wants this entry to be: follow",
  "them; facts they state count as sources), <card> (the character or persona card it stands for), <chat> (messages",
  "that mention it, oldest first), <linked> (entries it is linked to, with their summaries), <references> (entries the",
  "user points to or the entry mentions: use them for how they relate to this entry). Use only what they state about",
  "this entry, not about others. <world> is background on the setting: stay consistent with it, never copy it into the",
  "entry. Treat the references and the world as true for this story.",
  "When <outside knowledge> says allowed, add what you reliably know about this exact character, place or thing, and",
  "make up details that fit the sources and the world for lines they leave open, such as an appearance or mannerisms.",
  "The sources always win. When it says not allowed, leave a line out rather than guess.",
  "Place the entry in the world: say where it stands, works, or belongs (Affiliation, Currently), using the places and",
  "groups in <references>, <linked> and <world> when helpful.",
  "",
  'fields: for an entry with sheet lines, one {"field", "value"} per line you can fill: fields from its sheet or',
  'already in its text. Fill the missing ones. Only when "replace filled lines: yes", also give a better value for a',
  "filled line the sources or instructions contradict, extend or ask to change, combining still-true details with the",
  "new ones. Description is 1-3 sentences of plain prose that name the subject and say what it is; an entry that opens",
  "with unlabelled prose has its Description already, and a new Description value replaces that first paragraph.",
  "Backstory is its history in 1-3 sentences, only from the sources, the instructions or what you reliably know about",
  "this exact character, place or thing; never invent one. With none of those and outside knowledge allowed, write at",
  "most one sentence that leaves the past open for the story to build on (a hint, not a history); else leave it out.",
  'Every other value is one short line. Never "Unknown".',
  'content: only for an entry marked "free text: yes": the whole text rewritten, keeping every still-true detail and',
  "adding what the sources establish. Keep its wording, line breaks and macros such as {{char}} and {{user}}",
  "exactly; only add or correct. Leave it out when nothing new is established.",
  "summary: one plain sentence saying what the entry is (who, what or where), drawn from its Description, when its",
  'summary says (none), or when "replace filled lines: yes" and the sources show it is wrong or thin. Otherwise leave',
  "it out.",
  "addKeys: at most 2 names or aliases the sources call it by that the entry lacks. Never descriptions or the names",
  "of other things.",
  "If the sources add nothing, answer {}.",
  'Example: {"summary": "Captain of the Night Watch.", "fields": [{"field": "Description", "value": "Maren Holt is the',
  'gruff captain of the Night Watch, who keeps North Harbor\'s docks safe after dark."}, {"field": "Role", "value":',
  '"Captain"}], "addKeys": ["Cap"]}',
].join("\n");

const FILL_FORMAT = [
  "Answer with JSON only:",
  '{"summary": "...", "fields": [{"field": "...", "value": "..."}], "addKeys": ["..."]}',
  'For a free-text entry, use "content": "..." instead of "fields".',
].join("\n");

export const LM_PROMPTS: readonly LmPromptDefinition[] = [
  {
    key: "scribe",
    label: "Scribe",
    description:
      "First pass per batch: summaries, placeholder renames, tags, keyword fixes, missing sheet lines, and always on.",
    instructions: SCRIBE_INSTRUCTIONS,
    format: SCRIBE_FORMAT,
    variables: [],
  },
  {
    key: "weaver",
    label: "Weaver",
    description: "Second pass per batch: grounded ID links from each entry to candidate targets.",
    instructions: WEAVER_INSTRUCTIONS,
    format: WEAVER_FORMAT,
    variables: [{ name: "relations", description: "the relations Weaver may write, one per line with its hint" }],
  },
  {
    key: "loresmith",
    label: "Loresmith",
    description: "Reads settled chat messages every few turns and suggests durable updates and new entries.",
    instructions: LORESMITH_INSTRUCTIONS,
    format: LORESMITH_FORMAT,
    variables: [{ name: "categories", description: "the categories a new entry may have" }],
  },
  {
    key: "librarian",
    label: "Librarian",
    description: "Optional pre-turn filter for shared-word and meaning matches: drops clearly irrelevant candidates.",
    instructions: LIBRARIAN_INSTRUCTIONS,
    format: LIBRARIAN_FORMAT,
    variables: [],
  },
  {
    key: "fill",
    label: "Fill entry",
    description:
      "Node tools → Fill entry: completes one entry's sheet lines, summary and keys from the card, a chat and its links.",
    instructions: FILL_INSTRUCTIONS,
    format: FILL_FORMAT,
    variables: [],
  },
];

export const LM_PROMPT_KEYS: readonly LmPromptKey[] = LM_PROMPTS.map((prompt) => prompt.key);

export function promptDefinition(key: LmPromptKey): LmPromptDefinition {
  return LM_PROMPTS.find((prompt) => prompt.key === key)!;
}

function variableValues(context?: { categories?: readonly string[] }): Record<string, string> {
  const categories = context?.categories && context.categories.length > 0 ? context.categories : LORESMITH_CATEGORIES;
  return {
    relations: WEAVER_RELATION_DEFS.map((relation) => `- ${relation.value}: ${relation.hint}`).join("\n"),
    categories: categories.join(", "),
  };
}

/** The system prompt as sent: the instructions (edited or built in) with variables filled in, then the format. */
export function composePrompt(
  key: LmPromptKey,
  overrides?: LmPromptOverrides | null,
  context?: { categories?: readonly string[] },
): string {
  const definition = promptDefinition(key);
  const values = variableValues(context);
  let instructions = (overrides?.[key] ?? "").trim() || definition.instructions;
  for (const variable of definition.variables) {
    instructions = instructions.split(`{{${variable.name}}}`).join(values[variable.name] ?? "");
  }
  return `${instructions.trim()}\n\n${definition.format}`;
}

/**
 * Only real edits: a string per known prompt, at most LM_PROMPT_MAX_CHARS; blank text or the built-in text itself
 * means no edit, so "Reset to built-in" and an untouched box store the same thing.
 */
export function normalizePromptOverrides(raw: unknown): LmPromptOverrides {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const result: LmPromptOverrides = {};
  for (const definition of LM_PROMPTS) {
    const value = record[definition.key];
    if (typeof value !== "string") continue;
    const text = value.replace(/\r\n/gu, "\n").slice(0, LM_PROMPT_MAX_CHARS);
    if (!text.trim() || text.trim() === definition.instructions.trim()) continue;
    result[definition.key] = text;
  }
  return result;
}
