import { isLinkRelation, linkPolicy, relationBucket } from "./relations.js";
import { planRelatedSummaries, previewRelatedSummaryChild, shrinkRelatedSummaryChild } from "./related-summaries.js";
import { stubSheetLines } from "./sheets.js";
import { namesPercentInEffect, normalizeRelatedSummarySettings } from "./summary-settings.js";
import { escapeRegExp } from "./text-helpers.js";
import {
  entryNeedsGates,
  parseEntityRef,
  parseRelationshipValue,
  representedCardIds,
  representedPersonaIds,
  representedEntityRefs,
  type LmLinkPull,
} from "./entity-ref.js";
import type {
  LmBm25Strictness,
  LmEntryNode,
  LmGraphPayload,
  LmRelatedSummaryInfo,
  LmRetrievalActivatedItem,
  LmRetrievalInput,
  LmRetrievalReason,
  LmRetrievalResult,
  LmRetrievalSuppressedItem,
} from "./schema.js";

export { finalizeRelatedSummaries } from "./related-summaries.js";

const STOPWORDS = new Set([
  // Two-letter function words and pronouns (the tokenizer keeps anything of two letters or more).
  "a",
  "am",
  "an",
  "as",
  "at",
  "be",
  "by",
  "do",
  "go",
  "he",
  "if",
  "in",
  "is",
  "it",
  "me",
  "my",
  "no",
  "of",
  "oh",
  "ok",
  "on",
  "or",
  "so",
  "to",
  "up",
  "us",
  "we",
  "ye",
  // Pronouns and short verbs the list below doesn't have.
  "him",
  "its",
  "our",
  "ours",
  "hers",
  "mine",
  "yours",
  "theirs",
  "myself",
  "yourself",
  "himself",
  "herself",
  "itself",
  "ourselves",
  "themselves",
  "isn",
  "aren",
  "wasn",
  "weren",
  "don",
  "doesn",
  "didn",
  "haven",
  "hasn",
  "hadn",
  "won",
  "wouldn",
  "couldn",
  "shouldn",
  "can",
  "cannot",
  "ll",
  "ve",
  "re",
  "let",
  "get",
  "got",
  "gets",
  "says",
  "said",
  "too",
  "yet",
  "now",
  "out",
  "own",
  "same",
  "few",
  "nor",
  "per",
  "via",
  // Chat filler.
  "hey",
  "hi",
  "yeah",
  "yes",
  "yep",
  "nope",
  "okay",
  "um",
  "uh",
  "hmm",
  "ah",
  "huh",
  "the",
  "and",
  "for",
  "that",
  "with",
  "this",
  "from",
  "are",
  "was",
  "were",
  "but",
  "not",
  "you",
  "your",
  "his",
  "her",
  "she",
  "they",
  "them",
  "their",
  "have",
  "has",
  "had",
  "been",
  "being",
  "does",
  "did",
  "doing",
  "into",
  "onto",
  "about",
  "what",
  "when",
  "where",
  "who",
  "whom",
  "whose",
  "which",
  "why",
  "how",
  "off",
  "over",
  "under",
  "above",
  "below",
  "between",
  "again",
  "then",
  "than",
  "there",
  "here",
  "these",
  "those",
  "while",
  "all",
  "both",
  "each",
  "every",
  "some",
  "any",
  "many",
  "much",
  "more",
  "most",
  "other",
  "another",
  "such",
  "only",
  "just",
  "also",
  "even",
  "still",
  "very",
  "well",
  "will",
  "would",
  "could",
  "should",
  "may",
  "might",
  "must",
  "shall",
  "during",
  "before",
  "after",
  "until",
  "since",
  "through",
  "though",
  "although",
  "because",
  "around",
  "away",
  "down",
  "near",
  "upon",
  "within",
  "without",
  "one",
  "two",
  "first",
  "like",
  "back",
  "way",
  "make",
  "made",
  "take",
  "took",
  "come",
  "came",
  "goes",
  "went",
  "look",
  "looks",
  "watch",
  "watches",
  "step",
  "steps",
]);

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

export function estimateEntryTokens(entry: Pick<LmEntryNode, "name" | "content">): number {
  return Math.max(1, Math.ceil((entry.name.length + entry.content.length + 4) / 4));
}

const MAX_REGEX_KEY_LENGTH = 300;
const MAX_REGEX_TEXT_LENGTH = 20_000;

function parseRegexLiteral(raw: string): { pattern: string; flags: string } | null {
  if (raw.length < 3 || !raw.startsWith("/")) return null;
  const match = raw.match(/^\/(.+)\/([gimsuy]*)$/u);
  return match ? { pattern: match[1]!, flags: match[2] ?? "" } : null;
}

function tokenMatchesText(
  rawToken: string,
  text: string,
  options: { caseSensitive?: boolean; matchWholeWords?: boolean; useRegex?: boolean },
): boolean {
  const token = rawToken.trim();
  if (!token || !text) return false;

  const literal = parseRegexLiteral(token);
  if (literal || options.useRegex) {
    try {
      const pattern = literal ? literal.pattern : token;
      // Cheap ReDoS guard: skip oversized patterns and only scan a bounded prefix of the text.
      if (pattern.length > MAX_REGEX_KEY_LENGTH) return false;
      let flags = literal ? literal.flags : "";
      if (!options.caseSensitive && !flags.includes("i")) flags += "i";
      if (!flags.includes("u")) flags += "u";
      return new RegExp(pattern, flags).test(
        text.length > MAX_REGEX_TEXT_LENGTH ? text.slice(0, MAX_REGEX_TEXT_LENGTH) : text,
      );
    } catch {
      return false;
    }
  }

  if (options.matchWholeWords === true) {
    const escaped = escapeRegExp(token);
    const prefix = /^[\p{L}\p{N}_]/u.test(token) ? "(?<![\\p{L}\\p{N}_])" : "";
    const suffix = /[\p{L}\p{N}_]$/u.test(token) ? "(?![\\p{L}\\p{N}_])" : "";
    const flags = options.caseSensitive ? "u" : "iu";
    return new RegExp(`${prefix}${escaped}${suffix}`, flags).test(text);
  }

  return options.caseSensitive ? text.includes(token) : text.toLocaleLowerCase().includes(token.toLocaleLowerCase());
}

type KeyMatchResult = { primary: string; secondary: string[] };

function findMatchingKey(entry: LmEntryNode, text: string): KeyMatchResult | null {
  const opts = {
    caseSensitive: entry.caseSensitive,
    matchWholeWords: entry.matchWholeWords,
    useRegex: entry.useRegex,
  };
  const matchedPrimary = entry.keys.find((key) => tokenMatchesText(key, text, opts)) ?? null;
  if (!entry.selective || entry.secondaryKeys.length === 0) {
    return matchedPrimary ? { primary: matchedPrimary, secondary: [] } : null;
  }

  const matchedSecondary = entry.secondaryKeys.filter((key) => tokenMatchesText(key, text, opts));
  const logic = entry.selectiveLogic ?? "andAny";
  if (logic === "orAny") {
    if (matchedPrimary) return { primary: matchedPrimary, secondary: [] };
    return matchedSecondary[0] ? { primary: matchedSecondary[0], secondary: [] } : null;
  }
  if (!matchedPrimary) return null;
  if (logic === "andAny") {
    return matchedSecondary.length > 0 ? { primary: matchedPrimary, secondary: [matchedSecondary[0]!] } : null;
  }
  if (logic === "andAll") {
    return matchedSecondary.length >= entry.secondaryKeys.length
      ? { primary: matchedPrimary, secondary: matchedSecondary }
      : null;
  }
  if (logic === "notAny" && matchedSecondary.length > 0) return null;
  if (logic === "notAll" && matchedSecondary.length >= entry.secondaryKeys.length) return null;

  return { primary: matchedPrimary, secondary: [] };
}

/** Places the World State's location brings in at most, the most specific first. */
const MAX_LOCATION_PLACES = 3;

const LOCATION_MATCH = { matchWholeWords: true, caseSensitive: false, useRegex: false } as const;

/**
 * How the World State's location names a place: by the entry's name, or by a key whose secondary keys hold too, read
 * like a keyword hit against the location text (Ylli, 2026-12-05: every Aprida place has the key "Aprida" plus a
 * second key, and "Aprida — western paddock hollow" pulled them all in). Returns the longest name or key that
 * matched, so the most specific places can go first. An entry whose NOT-logic exclusion words are in the text is no
 * match, by its name either; an OR ANY entry can match by a secondary key alone.
 */
function locationMatch(entry: LmEntryNode, text: string): string | null {
  const asPlace = { ...entry, ...LOCATION_MATCH };
  if (selectiveExclusionHit(asPlace, text)) return null;
  const said = (token: string) => tokenMatchesText(token, text, LOCATION_MATCH);
  const matched = [entry.name.trim()].filter(said);
  const keyHit = findMatchingKey(asPlace, text);
  if (keyHit) matched.push(keyHit.primary.trim(), ...entry.keys.filter(said).map((key) => key.trim()));
  return matched.reduce<string | null>((best, token) => (!best || token.length > best.length ? token : best), null);
}

/** A NOT-logic selective entry whose exclusion words are in the text ("notAny": any of them, "notAll": all of them). */
function selectiveExclusionHit(entry: LmEntryNode, text: string): boolean {
  if (!entry.selective || entry.secondaryKeys.length === 0) return false;
  const logic = entry.selectiveLogic ?? "andAny";
  if (logic !== "notAny" && logic !== "notAll") return false;
  const opts = {
    caseSensitive: entry.caseSensitive,
    matchWholeWords: entry.matchWholeWords,
    useRegex: entry.useRegex,
  };
  const matched = entry.secondaryKeys.filter((key) => tokenMatchesText(key, text, opts)).length;
  return logic === "notAny" ? matched > 0 : matched >= entry.secondaryKeys.length;
}

/**
 * When an entry is primed by an active linked parent/card, the primary key is treated as satisfied so its secondary
 * keys can act as direct trigger conditions (for example, "Maren - Harbor Skills" needing only "signal" while Maren is
 * active), regardless of whether the raw entry's `selective` switch is toggled on.
 */
function findPrimedSecondaryKey(entry: LmEntryNode, text: string): string | null {
  if (!text.trim() || entry.secondaryKeys.length === 0) return null;
  const logic = entry.selectiveLogic ?? "andAny";
  if (logic === "notAny" || logic === "notAll") return null;
  // Whole words whatever the entry says: a secondary key alone is a low bar, and an imported "st" (whole words off)
  // fired inside "west" every turn (Ylli, 2026-12-05). Keyword hits keep the entry's own setting.
  const opts = { caseSensitive: entry.caseSensitive, matchWholeWords: true, useRegex: entry.useRegex };
  const matchedSecondary = entry.secondaryKeys.filter((key) => tokenMatchesText(key, text, opts));
  if (logic === "andAll") {
    return matchedSecondary.length === entry.secondaryKeys.length ? (matchedSecondary[0] ?? null) : null;
  }
  return matchedSecondary[0] ?? null;
}

function tokenizeBm25(text: string, extraStopwords?: ReadonlySet<string>): string[] {
  // Macros like {{user}} are placeholders, not words: a greeting stored with a raw {{user}} matched every entry that
  // says {{user}} on "user" (Ylli's test round 2).
  const tokens =
    text
      .replace(/\{\{[^{}]*\}\}/gu, " ")
      .toLocaleLowerCase()
      .match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  return tokens.filter((token) => !STOPWORDS.has(token) && !extraStopwords?.has(token));
}

/**
 * Words to skip, split and cleaned the way BM25 reads words (lowercase, letters and digits, two or more), so a
 * saved word always matches what the tokenizer produces.
 */
export function normalizeStopwordList(raw: unknown, limit = 200): string[] {
  const parts = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
  const seen = new Set<string>();
  for (const part of parts) {
    for (const token of part.toLocaleLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []) {
      seen.add(token);
      if (seen.size >= limit) return [...seen];
    }
  }
  return [...seen];
}

/** The score a shared-word hit needs. A one-word query keeps a low fixed floor; longer ones scale with the best hit. */
export function bm25FloorFor(
  queryTokenCount: number,
  topBm25: number,
  strictness: LmBm25Strictness = "normal",
): number {
  if (strictness === "loose") return queryTokenCount <= 1 ? 1.5 : Math.max(3.0, topBm25 * 0.35);
  if (strictness === "strict") return queryTokenCount <= 1 ? 2.2 : Math.max(5.0, topBm25 * 0.55);
  return queryTokenCount <= 1 ? 1.8 : Math.max(4.0, topBm25 * 0.45);
}

function computeBm25Scores(
  entries: readonly LmEntryNode[],
  queryText: string,
  extraStopwords?: ReadonlySet<string>,
): Map<string, { score: number; matchedTerms: string[] }> {
  const scores = new Map<string, { score: number; matchedTerms: string[] }>();
  // Words to skip only leave the query: the entries' lengths stay as they are, so scores don't shift elsewhere.
  const queryTerms = [...new Set(tokenizeBm25(queryText, extraStopwords))];
  if (queryTerms.length === 0 || entries.length === 0) return scores;

  const docs = entries.map((entry) => {
    const tf = new Map<string, number>();
    let totalWeight = 0;
    const addField = (text: string, weight: number) => {
      for (const tok of tokenizeBm25(text)) {
        tf.set(tok, (tf.get(tok) ?? 0) + weight);
        totalWeight += weight;
      }
    };
    addField(entry.name, 2.5);
    addField(entry.keys.join(" "), 2.0);
    addField(entry.description, 1.5);
    addField(entry.content, 1.0);
    return { ref: entry.ref, tf, length: Math.max(1, totalWeight) };
  });

  const df = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const doc of docs) {
      if ((doc.tf.get(term) ?? 0) > 0) count += 1;
    }
    df.set(term, count);
  }

  const N = docs.length;
  const avgLen = docs.reduce((sum, doc) => sum + doc.length, 0) / N || 1;
  const k1 = 1.2;
  const b = 0.75;

  for (const doc of docs) {
    let total = 0;
    const matched: Array<{ term: string; contrib: number }> = [];
    for (const term of queryTerms) {
      const f = doc.tf.get(term) ?? 0;
      if (f === 0) continue;
      const nq = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
      const denom = f + k1 * (1 - b + b * (doc.length / avgLen));
      const contrib = idf * ((f * (k1 + 1)) / denom);
      total += contrib;
      matched.push({ term, contrib });
    }
    if (total > 0) {
      matched.sort((aItem, bItem) => bItem.contrib - aItem.contrib);
      scores.set(doc.ref, { score: total, matchedTerms: matched.map((item) => item.term) });
    }
  }
  return scores;
}

/**
 * Pure-code Stage 1 retrieval simulation over loaded lorebook entries.
 * Respects enabled state, native active-card filters, `represents` card proxy
 * link inheritance, constant/keyword/regex/location/BM25 matching, relation-weighted
 * gated 1-hop ID graph expansion, and overall + per-lorebook token budgets.
 */
/** Deterministic priority shared by Stage 1 packing and Stage 2 fallback. */
export function compareMutexCandidates(a: LmRetrievalActivatedItem, b: LmRetrievalActivatedItem): number {
  return (
    (b.entry.groupWeight ?? 100) - (a.entry.groupWeight ?? 100) ||
    Number(a.tier === "constant") - Number(b.tier === "constant") ||
    b.score - a.score ||
    (a.entry.order ?? 100) - (b.entry.order ?? 100) ||
    a.entry.name.localeCompare(b.entry.name)
  );
}

/** A reason that came along a pinned `part_of` link: a split-off section of the same subject, always together. */
function isPinnedSectionReason(reason: LmRetrievalReason): boolean {
  return (
    (reason.kind === "graph_1hop" || reason.kind === "card_inherited") &&
    reason.relation === "part_of" &&
    reason.pull === "pin"
  );
}

/**
 * Whether a linked entry takes one of the "Extra linked entries" slots (R1, Ylli's rule): every link does, except a
 * pinned `part_of`, so a split entry always stays whole. Stage 1 packing, its refill and Stage 2's fallback all ask this.
 */
export function countsAgainstHopCap(item: Pick<LmRetrievalActivatedItem, "tier" | "reasons">): boolean {
  return item.tier === "graph_1hop" && !item.reasons.some(isPinnedSectionReason);
}

export function simulateLorebookRetrieval(
  payload: LmGraphPayload,
  input: LmRetrievalInput,
  scopedLorebookIds?: ReadonlySet<string>,
): LmRetrievalResult {
  const startedAt = nowMs();
  const queryText = input.queryText ?? "";
  const activeCharSet = new Set(input.activeCharacterIds);
  const locationQuery = (input.activeLocationText ?? "").trim();
  const locationEntryRefs = new Set(input.currentLocationEntryRefs ?? []);
  const currentLocationId = input.currentLocationId?.trim() || null;
  const linkedToCurrentLocation = (entry: LmEntryNode): boolean => {
    if (locationEntryRefs.has(entry.ref)) return true;
    if (!currentLocationId) return false;
    return Object.entries(entry.relationships).some(([rawKey, relation]) => {
      if (!isLinkRelation(parseRelationshipValue(relation).relation ?? "")) return false;
      const parsed = parseEntityRef(rawKey);
      return parsed?.kind === "loc" && parsed.id === currentLocationId;
    });
  };

  const cardNamesById = new Map<string, string>();
  const personaNamesById = new Map<string, string>();
  const scopedEntries: LmEntryNode[] = [];
  for (const node of payload.nodes) {
    if (node.nodeType === "character") {
      cardNamesById.set(node.id, node.name);
      continue;
    }
    if (node.nodeType === "persona") {
      personaNamesById.set(node.id, node.name);
      continue;
    }
    if (node.nodeType !== "lore") continue;
    if (scopedLorebookIds && scopedLorebookIds.size > 0 && !scopedLorebookIds.has(node.lorebookId)) continue;
    scopedEntries.push(node);
  }
  const activePersonaId = input.activePersonaId?.trim() || null;

  const bookBudgetsById = new Map<string, number>();
  if (input.respectBookBudgets !== false) {
    for (const book of payload.lorebooks) {
      if (typeof book.tokenBudget === "number" && Number.isFinite(book.tokenBudget) && book.tokenBudget > 0) {
        bookBudgetsById.set(book.id, book.tokenBudget);
      }
    }
  }
  if (input.bookTokenBudgets) {
    for (const [bookId, cap] of Object.entries(input.bookTokenBudgets)) {
      if (typeof cap === "number" && Number.isFinite(cap) && cap > 0) {
        bookBudgetsById.set(bookId, Math.round(cap));
      }
    }
  }

  const disabledBookIds = new Set(payload.lorebooks.filter((book) => book.enabled === false).map((book) => book.id));

  const entriesByRef = new Map(scopedEntries.map((entry) => [entry.ref, entry]));
  const eligibleEntries: LmEntryNode[] = [];
  const eligibleSet = new Set<string>();
  const suppressed: LmRetrievalSuppressedItem[] = [];
  const cardSheets: LmRetrievalActivatedItem[] = [];

  for (const entry of scopedEntries) {
    const tokens = estimateEntryTokens(entry);
    if (disabledBookIds.has(entry.lorebookId)) {
      suppressed.push({ entry, tokens, reason: "disabled", detail: "Lorebook is disabled" });
      continue;
    }
    if (!entry.enabled) {
      suppressed.push({ entry, tokens, reason: "disabled", detail: "Entry is disabled" });
      continue;
    }
    if (entry.characterFilterMode === "exclude") {
      const hitIds = [...new Set(entry.characterFilterIds.filter((id) => activeCharSet.has(id)))];
      if (hitIds.length > 0) {
        const names = [...new Set(hitIds.map((id) => cardNamesById.get(id) ?? id))].join(", ");
        const represented = new Set(representedCardIds(entry.relationships));
        const lines = stubSheetLines(entry.content, input.cardStateFields);
        if (lines.length > 0 && hitIds.every((id) => represented.has(id))) {
          const injectedContent = `${names}, current state:\n${lines.join("\n")}`;
          cardSheets.push({
            entry,
            injectedContent,
            tokens: estimateEntryTokens({ name: entry.name, content: injectedContent }),
            tier: "card",
            score: 1,
            reasons: [{ kind: "card_sheet", detail: `Current state of ${names}'s linked entry`, score: 1 }],
            viaRefs: [],
          });
          continue;
        }
        suppressed.push({
          entry,
          tokens,
          reason: "excluded_by_card",
          detail: `Excluded while ${names} active`,
        });
        continue;
      }
    }
    if (entry.characterFilterMode === "include" && entry.characterFilterIds.length > 0) {
      const hasMatch = entry.characterFilterIds.some((id) => activeCharSet.has(id));
      if (!hasMatch) {
        const names = entry.characterFilterIds.map((id) => cardNamesById.get(id) ?? id).join(", ");
        suppressed.push({
          entry,
          tokens,
          reason: "not_included_by_card",
          detail: `Requires active card: ${names}`,
        });
        continue;
      }
    }
    if (activePersonaId && representedPersonaIds(entry.relationships).includes(activePersonaId)) {
      const personaName = personaNamesById.get(activePersonaId) ?? activePersonaId;
      const lines = stubSheetLines(entry.content, input.cardStateFields);
      if (lines.length > 0) {
        const injectedContent = `${personaName}, current state:\n${lines.join("\n")}`;
        cardSheets.push({
          entry,
          injectedContent,
          tokens: estimateEntryTokens({ name: entry.name, content: injectedContent }),
          tier: "card",
          score: 1,
          reasons: [{ kind: "card_sheet", detail: `Current state of ${personaName}'s linked entry`, score: 1 }],
          viaRefs: [],
        });
        continue;
      }
      suppressed.push({
        entry,
        tokens,
        reason: "excluded_by_card",
        detail: `Excluded while ${personaName} active`,
      });
      continue;
    }
    eligibleEntries.push(entry);
    eligibleSet.add(entry.ref);
  }

  // Active Character Cards and Personas inherit explicit 1-hop links from any lorebook entry that `represents` them.
  const cardInheritedSeeds = new Map<string, string>();
  if (activeCharSet.size > 0 || activePersonaId) {
    for (const entry of scopedEntries) {
      if (disabledBookIds.has(entry.lorebookId) || !entry.enabled) continue;
      const matchedEntities: string[] = [];
      for (const [rawKey, rel] of Object.entries(entry.relationships)) {
        if (parseRelationshipValue(rel).relation !== "represents") continue;
        const parsed = parseEntityRef(rawKey);
        if (parsed?.kind === "char" && activeCharSet.has(parsed.id)) {
          matchedEntities.push(cardNamesById.get(parsed.id) ?? parsed.id);
        } else if (activePersonaId && parsed?.kind === "persona" && parsed.id === activePersonaId) {
          matchedEntities.push(personaNamesById.get(parsed.id) ?? parsed.id);
        }
      }
      if (matchedEntities.length > 0) {
        cardInheritedSeeds.set(entry.ref, [...new Set(matchedEntities)].join(", "));
      }
    }
  }

  const stubToEntities = new Map<string, string[]>();
  const entityToStubs = new Map<string, string[]>();
  for (const entry of scopedEntries) {
    if (!entry.enabled || disabledBookIds.has(entry.lorebookId)) continue;
    const entities = representedEntityRefs(entry.relationships).map((entity) => entity.ref);
    stubToEntities.set(entry.ref, entities);
    for (const ref of entities) entityToStubs.set(ref, [...(entityToStubs.get(ref) ?? []), entry.ref]);
  }
  const isNeedsSatisfied = (entry: LmEntryNode, activeRefs: ReadonlySet<string>): boolean => {
    const { targets, mode } = entryNeedsGates(entry.relationships);
    const active = (ref: string) => ref !== entry.ref && activeRefs.has(ref);
    return targets.length === 0 || (mode === "any" ? targets.some(active) : targets.every(active));
  };
  const deferredCardSeeds = new Map<string, string>();
  const expandActiveRefs = (refs: Iterable<string>): Set<string> => {
    const active = new Set(refs);
    for (const ref of active) {
      for (const equivalent of [...(stubToEntities.get(ref) ?? []), ...(entityToStubs.get(ref) ?? [])]) {
        if (!deferredCardSeeds.has(equivalent)) active.add(equivalent);
      }
    }
    return active;
  };
  const cardEntityRefs = [
    ...[...activeCharSet].map((id) => `char:${id}`),
    ...(activePersonaId ? [`persona:${activePersonaId}`] : []),
  ];
  let cardNeedsChanged = true;
  while (cardNeedsChanged) {
    cardNeedsChanged = false;
    const active = expandActiveRefs([...cardEntityRefs, ...cardInheritedSeeds.keys()]);
    for (const [ref, cardName] of cardInheritedSeeds) {
      const stub = entriesByRef.get(ref);
      if (!stub || isNeedsSatisfied(stub, active)) continue;
      cardInheritedSeeds.delete(ref);
      deferredCardSeeds.set(ref, cardName);
      cardNeedsChanged = true;
    }
  }
  const baseActiveRefs = expandActiveRefs([...cardEntityRefs, ...cardInheritedSeeds.keys()]);
  const allNodesByRef = new Map(payload.nodes.map((node) => [node.ref, node]));
  const suppressNeeds = (entry: LmEntryNode, activeRefs: ReadonlySet<string>, tokens = estimateEntryTokens(entry)) => {
    const { targets, mode } = entryNeedsGates(entry.relationships);
    const names = targets
      .filter((ref) => ref === entry.ref || !activeRefs.has(ref))
      .map((ref) => allNodesByRef.get(ref)?.name ?? ref);
    const detail = mode === "any" ? `Requires any of: ${names.join(", ")}` : `Requires ${names.join(" and ")}`;
    suppressed.push({ entry, tokens, reason: "needs", detail });
  };

  const extraStopwords = input.extraStopwords?.length
    ? new Set(normalizeStopwordList(input.extraStopwords))
    : undefined;
  const bm25Scores = computeBm25Scores(eligibleEntries, queryText, extraStopwords);
  const queryTokenCount = tokenizeBm25(queryText, extraStopwords).length;
  let topBm25 = 0;
  for (const hit of bm25Scores.values()) {
    if (hit.score > topBm25) topBm25 = hit.score;
  }
  const bm25Floor = bm25FloorFor(queryTokenCount, topBm25, input.bm25Strictness);
  const maxTextHits =
    typeof input.maxTextHits === "number" && Number.isFinite(input.maxTextHits) ? Math.max(0, input.maxTextHits) : 5;
  const semanticScores = input.semanticScores ?? null;
  const semanticThreshold = Math.max(0, Math.min(1, input.semanticThreshold ?? 0.3));
  const semanticHit = (ref: string): number | null => {
    const similarity = semanticScores?.[ref];
    return typeof similarity === "number" && Number.isFinite(similarity) && similarity >= semanticThreshold
      ? similarity
      : null;
  };

  type DirectCandidate = {
    entry: LmEntryNode;
    tier: "constant" | "location" | "direct";
    score: number;
    reasons: LmRetrievalReason[];
    matchedLocation: boolean;
  };
  const directCandidates = new Map<string, DirectCandidate>();

  // The places the location text names, most specific (longest match) first, at most 3. Places the map links to the
  // current location come in on their own and take no slot.
  const locationPlaces = new Set<string>();
  if (locationQuery) {
    const hits = eligibleEntries.flatMap((entry) => {
      const place = entry.family === "location" || entry.secondaryFamilies.includes("location");
      const token = place && !linkedToCurrentLocation(entry) ? locationMatch(entry, locationQuery) : null;
      return token ? [{ entry, token }] : [];
    });
    hits.sort(
      (a, b) =>
        b.token.length - a.token.length ||
        (a.entry.order ?? 100) - (b.entry.order ?? 100) ||
        a.entry.ref.localeCompare(b.entry.ref),
    );
    for (const hit of hits.slice(0, MAX_LOCATION_PLACES)) locationPlaces.add(hit.entry.ref);
  }

  for (const entry of eligibleEntries) {
    const reasons: LmRetrievalReason[] = [];
    let score = 0;
    let tier: "constant" | "location" | "direct" | null = null;
    let matchedLocation = false;

    if (entry.constant) {
      tier = "constant";
      score += 100;
      reasons.push({ kind: "constant", detail: "Constant entry", score: 100 });
    }

    const keywordHit = queryText.trim() ? findMatchingKey(entry, queryText) : null;
    if (keywordHit) {
      tier ??= "direct";
      score += 10;
      const secondaryLabel =
        keywordHit.secondary.length > 0 ? ` + ${keywordHit.secondary.map((key) => `"${key}"`).join(", ")}` : "";
      reasons.push({ kind: "keyword", detail: `Keyword "${keywordHit.primary}"${secondaryLabel}`, score: 10 });
    }

    // The map links this entry to where the chat is: forced in, like the Engine's `current_location` entries.
    if (linkedToCurrentLocation(entry)) {
      tier ??= "location";
      matchedLocation = true;
      score += 12;
      reasons.push({
        kind: "location",
        detail: locationQuery ? `Linked to the current location "${locationQuery}"` : "Linked to the current location",
        score: 12,
      });
    } else if (locationPlaces.has(entry.ref)) {
      tier ??= "direct";
      matchedLocation = true;
      score += 12;
      reasons.push({ kind: "location", detail: `Location "${locationQuery}"`, score: 12 });
    }

    if (tier) {
      directCandidates.set(entry.ref, { entry, tier, score, reasons, matchedLocation });
    }
  }

  const formatBm25Reason = (bm25Hit: { score: number; matchedTerms: string[] }): LmRetrievalReason => {
    const topTerms = bm25Hit.matchedTerms.slice(0, 3).map((t) => `"${t}"`);
    const extraCount = bm25Hit.matchedTerms.length - topTerms.length;
    const termsLabel = extraCount > 0 ? `${topTerms.join(", ")} +${extraCount}` : topTerms.join(", ");
    return {
      kind: "bm25",
      detail: termsLabel
        ? `Text: ${termsLabel} (${bm25Hit.score.toFixed(1)})`
        : `Text score ${bm25Hit.score.toFixed(1)}`,
      score: bm25Hit.score,
      matchedTerms: bm25Hit.matchedTerms,
    };
  };

  // A meaning match adds at most SEMANTIC_WEIGHT to the score: evidence, but below the 3.5 loose-hit seed threshold,
  // so an entry found by meaning alone never pulls its neighbours in.
  const SEMANTIC_WEIGHT = 2;
  const formatSemanticReason = (similarity: number): LmRetrievalReason => ({
    kind: "semantic",
    detail: `Meaning match ${similarity.toFixed(2)}`,
    score: similarity * SEMANTIC_WEIGHT,
  });

  for (const [ref, direct] of directCandidates) {
    const bm25Hit = bm25Scores.get(ref);
    if (bm25Hit && bm25Hit.score >= 2.0) {
      direct.score += bm25Hit.score;
      direct.reasons.push(formatBm25Reason(bm25Hit));
    }
    const similarity = semanticHit(ref);
    if (similarity !== null) {
      direct.score += similarity * SEMANTIC_WEIGHT;
      direct.reasons.push(formatSemanticReason(similarity));
    }
  }

  // Lore adjacency, one link per relation and stored direction. A lateral is undirected: an identical copy on the other
  // entry counts once, and it is pinned when either copy pins. A hierarchical link stored on both entries stays two
  // facts, each with its own pull setting. Inert relations (unknown, `needs`, `represents`) are no links here.
  type AdjLink = { neighborRef: string; relation: string; direction: "out" | "in" | "both"; pull: LmLinkPull | null };
  const adjacency = new Map<string, AdjLink[]>();
  const adjByPair = new Map<string, AdjLink>();
  const upsertAdj = (
    fromRef: string,
    neighborRef: string,
    relation: string,
    stored: "out" | "in",
    pull: LmLinkPull | null,
  ) => {
    const direction = relationBucket(relation) === "lateral" ? "both" : stored;
    const pairKey = `${fromRef}\u0000${neighborRef}\u0000${relation}\u0000${direction}`;
    const existing = adjByPair.get(pairKey);
    if (existing) {
      if (pull === "pin" || !existing.pull) existing.pull = pull ?? existing.pull;
      return;
    }
    const item: AdjLink = { neighborRef, relation, direction, pull };
    adjByPair.set(pairKey, item);
    const list = adjacency.get(fromRef);
    if (list) list.push(item);
    else adjacency.set(fromRef, [item]);
  };

  const entityLinks = new Map<string, AdjLink[]>();
  const stubRefsByCardId = new Map<string, string[]>();
  const stubRefsByPersonaId = new Map<string, string[]>();
  for (const entry of scopedEntries) {
    if (!entry.enabled || disabledBookIds.has(entry.lorebookId)) continue;
    for (const cardId of representedCardIds(entry.relationships)) {
      const list = stubRefsByCardId.get(cardId);
      if (list) list.push(entry.ref);
      else stubRefsByCardId.set(cardId, [entry.ref]);
    }
    for (const personaId of representedPersonaIds(entry.relationships)) {
      const list = stubRefsByPersonaId.get(personaId);
      if (list) list.push(entry.ref);
      else stubRefsByPersonaId.set(personaId, [entry.ref]);
    }
  }

  for (const entry of scopedEntries) {
    for (const [rawKey, rawRelation] of Object.entries(entry.relationships)) {
      const { relation: rel, pull } = parseRelationshipValue(rawRelation);
      if (!rel || !isLinkRelation(rel)) continue;
      const parsed = parseEntityRef(rawKey);
      if (!parsed) continue;
      if (parsed.kind === "lore") {
        const target = entriesByRef.get(parsed.ref);
        if (!target || target.ref === entry.ref) continue;
        upsertAdj(entry.ref, target.ref, rel, "out", pull);
        upsertAdj(target.ref, entry.ref, rel, "in", pull);
      } else if (parsed.kind === "char" || parsed.kind === "persona") {
        // A link to a card is a link to its linked entry (a card has no relationships of its own).
        const stubMap = parsed.kind === "char" ? stubRefsByCardId : stubRefsByPersonaId;
        const stubRefs = stubMap.get(parsed.id) ?? [];
        for (const stubRef of stubRefs) {
          if (stubRef === entry.ref) continue;
          upsertAdj(entry.ref, stubRef, rel, "out", pull);
          upsertAdj(stubRef, entry.ref, rel, "in", pull);
        }
        // A card with no linked entry: the links block still names the card while it is active (R2).
        if (stubRefs.length === 0) {
          const direction = relationBucket(rel) === "lateral" ? "both" : "out";
          const list = entityLinks.get(entry.ref) ?? [];
          if (!list.some((link) => link.neighborRef === parsed.ref && link.relation === rel)) {
            list.push({ neighborRef: parsed.ref, relation: rel, direction, pull });
            entityLinks.set(entry.ref, list);
          }
        }
      }
    }
  }

  // Stage 1b — Priming pass: filter blocked direct entries first so unmet `needs` cannot prime child entries.
  const deferredDirectByNeeds = new Map<string, DirectCandidate>();
  const deferBlockedDirect = () => {
    let changed = true;
    while (changed) {
      changed = false;
      const active = expandActiveRefs([...baseActiveRefs, ...directCandidates.keys()]);
      for (const [ref, candidate] of directCandidates) {
        if (isNeedsSatisfied(candidate.entry, active)) continue;
        directCandidates.delete(ref);
        deferredDirectByNeeds.set(ref, candidate);
        changed = true;
      }
    }
  };
  deferBlockedDirect();
  // Unblock a card's inherited seed if direct hits already satisfied its `needs` gate.
  if (deferredCardSeeds.size > 0) {
    let unblocked = true;
    while (unblocked) {
      unblocked = false;
      const active = expandActiveRefs([...baseActiveRefs, ...directCandidates.keys()]);
      for (const [ref, cardName] of deferredCardSeeds) {
        const stub = entriesByRef.get(ref);
        if (!stub || !isNeedsSatisfied(stub, active)) continue;
        deferredCardSeeds.delete(ref);
        cardInheritedSeeds.set(ref, cardName);
        baseActiveRefs.add(ref);
        unblocked = true;
      }
    }
  }

  // A constant is in every turn, so its 100 says nothing about this one: it primes and seeds neighbours only when a key,
  // the location or the text found it as well (Ylli, 2026-12-02 and 2026-12-04). Found by text alone, it needs the
  // loose-hit score like any other entry.
  const looseMatchesPullLinks = input.looseMatchesPullLinks === true;
  const turnScore = (direct: DirectCandidate) => direct.score - (direct.tier === "constant" ? 100 : 0);
  const LOOSE_SEED_THRESHOLD = 3.5;
  const isConfirmedSeed = (direct: DirectCandidate) =>
    direct.reasons.some((reason) => reason.kind === "keyword" || reason.kind === "location");
  const seedsNeighbours = (direct: DirectCandidate) =>
    isConfirmedSeed(direct)
      ? turnScore(direct) >= 2.2
      : looseMatchesPullLinks && turnScore(direct) >= LOOSE_SEED_THRESHOLD;

  const primingSeeds = new Map<string, string>();
  for (const [ref, direct] of directCandidates) {
    if (seedsNeighbours(direct)) primingSeeds.set(ref, direct.entry.name);
  }
  for (const [ref, cardName] of cardInheritedSeeds) {
    if (!primingSeeds.has(ref)) {
      primingSeeds.set(ref, cardName || entriesByRef.get(ref)?.name || ref);
    }
  }

  type PrimeSource = { seedRef: string; seedName: string; relation: string; weight: number };
  const primedByRef = new Map<string, PrimeSource>();
  for (const [seedRef, seedName] of primingSeeds) {
    for (const link of adjacency.get(seedRef) ?? []) {
      if (!eligibleSet.has(link.neighborRef) || directCandidates.has(link.neighborRef)) continue;
      const policy = linkPolicy(link.relation, link.direction, link.pull);
      if (!policy.primes) continue;
      const prev = primedByRef.get(link.neighborRef);
      if (!prev || policy.weight > prev.weight) {
        primedByRef.set(link.neighborRef, {
          seedRef,
          seedName,
          relation: link.relation,
          weight: policy.weight,
        });
      }
    }
  }

  for (const [ref, prime] of primedByRef) {
    const entry = entriesByRef.get(ref);
    if (!entry) continue;
    const secondaryHit = findPrimedSecondaryKey(entry, queryText);
    if (!secondaryHit) continue;
    const reasons: LmRetrievalReason[] = [
      { kind: "keyword", detail: `Secondary key "${secondaryHit}" (primed)`, score: 10 },
      {
        kind: "primed",
        detail: `Primed by ${prime.seedName} (${prime.relation})`,
        score: 1,
        fromRef: prime.seedRef,
        relation: prime.relation,
      },
    ];
    let score = 11;
    const bm25Hit = bm25Scores.get(ref);
    if (bm25Hit && bm25Hit.score >= 2.0) {
      score += bm25Hit.score;
      reasons.push(formatBm25Reason(bm25Hit));
    }
    const similarity = semanticHit(ref);
    if (similarity !== null) {
      score += similarity * SEMANTIC_WEIGHT;
      reasons.push(formatSemanticReason(similarity));
    }
    directCandidates.set(ref, { entry, tier: "direct", score, reasons, matchedLocation: false });
    primedByRef.delete(ref);
  }

  if (maxTextHits > 0) {
    // Entries gated by selective + secondary keys require explicit condition/primed match rather than loose text hits.
    const textPool = eligibleEntries.filter(
      (entry) => !directCandidates.has(entry.ref) && !(entry.selective && entry.secondaryKeys.length > 0),
    );
    const bm25Ranked = textPool
      .map((entry) => {
        const hit = bm25Scores.get(entry.ref);
        if (!hit) return null;
        const prime = primedByRef.get(entry.ref);
        const floor = prime ? Math.max(1.4, bm25Floor * 0.65) : bm25Floor;
        if (hit.score < floor) return null;
        return { entry, hit, sortScore: prime ? hit.score * 1.35 : hit.score };
      })
      .filter(
        (item): item is { entry: LmEntryNode; hit: { score: number; matchedTerms: string[] }; sortScore: number } =>
          Boolean(item),
      )
      .sort((a, b) => b.sortScore - a.sortScore);
    const semanticRanked = semanticScores
      ? textPool
          .map((entry) => {
            const raw = semanticScores[entry.ref];
            if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
            const prime = primedByRef.get(entry.ref);
            const floor = prime
              ? Math.min(semanticThreshold, Math.max(0.05, semanticThreshold - 0.08))
              : semanticThreshold;
            if (raw < floor) return null;
            return { entry, similarity: raw, sortScore: prime ? Math.min(1, raw + 0.15) : raw };
          })
          .filter((item): item is { entry: LmEntryNode; similarity: number; sortScore: number } => Boolean(item))
          .sort((a, b) => b.sortScore - a.sortScore)
      : [];

    // Reciprocal rank fusion only orders the pool; scores stay on the text-score scale the rest of Stage 1 compares.
    // Without semantic scores this is the BM25 order, so the result is the same as text matching alone.
    const RRF_K = 60;
    const fused = new Map<
      string,
      {
        entry: LmEntryNode;
        rrf: number;
        bm25?: { score: number; matchedTerms: string[] };
        bm25SortScore?: number;
        similarity?: number;
        similaritySortScore?: number;
      }
    >();
    bm25Ranked.forEach(({ entry, hit, sortScore }, index) => {
      fused.set(entry.ref, { entry, rrf: 1 / (RRF_K + index + 1), bm25: hit, bm25SortScore: sortScore });
    });
    semanticRanked.forEach(({ entry, similarity, sortScore }, index) => {
      const existing = fused.get(entry.ref);
      if (existing) {
        existing.rrf += 1 / (RRF_K + index + 1);
        existing.similarity = similarity;
        existing.similaritySortScore = sortScore;
      } else {
        fused.set(entry.ref, {
          entry,
          rrf: 1 / (RRF_K + index + 1),
          similarity,
          similaritySortScore: sortScore,
        });
      }
    });

    // Meaning-only picks get at most maxMeaningOnlyHits slots, so they can't push every text match out.
    const maxMeaningOnly =
      typeof input.maxMeaningOnlyHits === "number" && Number.isFinite(input.maxMeaningOnlyHits)
        ? Math.max(0, Math.min(maxTextHits, Math.round(input.maxMeaningOnlyHits)))
        : Math.ceil(maxTextHits / 2);
    let taken = 0;
    let meaningOnlyTaken = 0;
    const ordered = [...fused.values()].sort(
      (a, b) =>
        b.rrf - a.rrf ||
        (b.bm25SortScore ?? 0) - (a.bm25SortScore ?? 0) ||
        (b.similaritySortScore ?? 0) - (a.similaritySortScore ?? 0),
    );
    for (const item of ordered) {
      if (taken >= maxTextHits) break;
      if (!item.bm25) {
        if (meaningOnlyTaken >= maxMeaningOnly) continue;
        meaningOnlyTaken += 1;
      }
      taken += 1;
      const reasons: LmRetrievalReason[] = [];
      let score = 0;
      if (item.bm25) {
        score += item.bm25.score;
        reasons.push(formatBm25Reason(item.bm25));
      }
      if (item.similarity !== undefined) {
        score += item.similarity * SEMANTIC_WEIGHT;
        reasons.push(formatSemanticReason(item.similarity));
      }
      const prime = primedByRef.get(item.entry.ref);
      if (prime) {
        score += 0.5;
        reasons.push({
          kind: "primed",
          detail: `Primed by ${prime.seedName} (${prime.relation})`,
          score: 0.5,
          fromRef: prime.seedRef,
          relation: prime.relation,
        });
      }
      directCandidates.set(item.entry.ref, {
        entry: item.entry,
        tier: "direct",
        score,
        reasons,
        matchedLocation: false,
      });
    }
  }

  // Defer any newly admitted direct/primed/loose entries with unmet `needs` before 1-hop expansion.
  deferBlockedDirect();
  let needsChanged = true;

  type OneHopCandidate = {
    entry: LmEntryNode;
    score: number;
    reasons: LmRetrievalReason[];
    viaRefs: Set<string>;
    requiresActiveVia?: boolean;
  };
  const oneHopByRef = new Map<string, OneHopCandidate>();

  const seedEntries = new Map<string, { viaCardName?: string; seedScore: number; matchedLocation: boolean }>();
  for (const [ref, direct] of directCandidates) {
    const score = turnScore(direct);
    if (seedsNeighbours(direct)) {
      seedEntries.set(ref, {
        viaCardName: cardInheritedSeeds.get(ref),
        seedScore: Math.min(1.5, Math.max(0.75, score / 10)),
        matchedLocation: direct.matchedLocation,
      });
    }
  }
  for (const [ref, cardName] of cardInheritedSeeds) {
    if (!seedEntries.has(ref)) {
      seedEntries.set(ref, { viaCardName: cardName, seedScore: 1.0, matchedLocation: false });
    }
  }

  if (input.maxOneHop > 0) {
    for (const [seedRef, seed] of seedEntries) {
      const seedEntry = entriesByRef.get(seedRef);
      if (!seedEntry) continue;
      for (const link of adjacency.get(seedRef) ?? []) {
        if (!eligibleSet.has(link.neighborRef) || directCandidates.has(link.neighborRef)) continue;
        const neighborEntry = entriesByRef.get(link.neighborRef);
        if (!neighborEntry) continue;

        const policy = linkPolicy(link.relation, link.direction, link.pull);
        if (!policy.pulls) continue;

        const bm25 = bm25Scores.get(link.neighborRef)?.score ?? 0;
        const hopScore = policy.weight * seed.seedScore + bm25 * 0.25;
        // The badge sits on the neighbour, so the arrow reads from it: link "in" (neighbour → seed) shows "→ seed".
        // A lateral has no direction; a pinned link says so, since that is why it pulled.
        const arrow = link.direction === "both" ? "—" : link.direction === "in" ? "→" : "←";
        const label = link.pull === "pin" ? `${link.relation} (Pin)` : link.relation;
        const pull = link.pull ? { pull: link.pull } : {};
        const reason: LmRetrievalReason = seed.viaCardName
          ? {
              kind: "card_inherited",
              detail: `Card link (${seed.viaCardName}) ${label} ${arrow} ${seedEntry.name}`,
              score: hopScore,
              fromRef: seedRef,
              relation: link.relation,
              ...pull,
            }
          : {
              kind: "graph_1hop",
              detail: `1-hop ${label} ${arrow} ${seedEntry.name}`,
              score: hopScore,
              fromRef: seedRef,
              relation: link.relation,
              ...pull,
            };

        const existing = oneHopByRef.get(link.neighborRef);
        if (existing) {
          existing.score = Math.max(existing.score, hopScore);
          existing.reasons.push(reason);
          existing.viaRefs.add(seedRef);
        } else {
          oneHopByRef.set(link.neighborRef, {
            entry: neighborEntry,
            score: hopScore,
            reasons: [reason],
            viaRefs: new Set([seedRef]),
          });
        }
      }
    }

    // 2-hop hitchhike, one step: a 1-hop entry brings its pinned `part_of` sections along (a section split off the same
    // subject, Pin = always travel together), so a split entry stays whole without opening general 2-hop traversal.
    const hitchByRef = new Map<string, OneHopCandidate>();
    for (const [hopRef, hop] of oneHopByRef) {
      for (const link of adjacency.get(hopRef) ?? []) {
        if (link.relation !== "part_of" || link.pull !== "pin" || link.direction !== "in") continue;
        if (
          !eligibleSet.has(link.neighborRef) ||
          directCandidates.has(link.neighborRef) ||
          oneHopByRef.has(link.neighborRef)
        ) {
          continue;
        }
        const neighborEntry = entriesByRef.get(link.neighborRef);
        if (!neighborEntry) continue;
        const hitchScore = hop.score * 0.9;
        const reason: LmRetrievalReason = {
          kind: "graph_1hop",
          detail: `2-hop part_of (Pin) → ${hop.entry.name}`,
          score: hitchScore,
          fromRef: hopRef,
          relation: "part_of",
          pull: "pin",
        };
        const existing = hitchByRef.get(link.neighborRef);
        if (existing) {
          existing.score = Math.max(existing.score, hitchScore);
          existing.reasons.push(reason);
          existing.viaRefs.add(hopRef);
        } else {
          hitchByRef.set(link.neighborRef, {
            entry: neighborEntry,
            score: hitchScore,
            reasons: [reason],
            viaRefs: new Set([hopRef]),
            requiresActiveVia: true,
          });
        }
      }
    }
    for (const [ref, candidate] of hitchByRef) {
      oneHopByRef.set(ref, candidate);
    }
  }

  // Independent graph hits can open a deferred direct entry, without restarting graph expansion.
  needsChanged = true;
  while (needsChanged) {
    needsChanged = false;
    const active = expandActiveRefs([...baseActiveRefs, ...directCandidates.keys(), ...oneHopByRef.keys()]);
    for (const [ref, candidate] of deferredDirectByNeeds) {
      if (!isNeedsSatisfied(candidate.entry, active)) continue;
      oneHopByRef.delete(ref);
      directCandidates.set(ref, candidate);
      deferredDirectByNeeds.delete(ref);
      needsChanged = true;
    }
  }
  needsChanged = true;
  while (needsChanged) {
    needsChanged = false;
    const active = expandActiveRefs([...baseActiveRefs, ...directCandidates.keys(), ...oneHopByRef.keys()]);
    for (const candidates of [directCandidates, oneHopByRef]) {
      for (const [ref, candidate] of candidates) {
        if (isNeedsSatisfied(candidate.entry, active)) continue;
        candidates.delete(ref);
        suppressNeeds(candidate.entry, active);
        deferredDirectByNeeds.delete(ref);
        needsChanged = true;
      }
    }
  }
  const remainingActive = expandActiveRefs([...baseActiveRefs, ...directCandidates.keys(), ...oneHopByRef.keys()]);
  for (const candidate of deferredDirectByNeeds.values()) suppressNeeds(candidate.entry, remainingActive);

  const rankedConstants = [...directCandidates.values()]
    .filter((item) => item.tier === "constant")
    .sort((a, b) => (a.entry.order ?? 100) - (b.entry.order ?? 100) || a.entry.name.localeCompare(b.entry.name));
  const rankedLocation = [...directCandidates.values()]
    .filter((item) => item.tier === "location")
    .sort((a, b) => (a.entry.order ?? 100) - (b.entry.order ?? 100) || a.entry.name.localeCompare(b.entry.name));
  const rankedDirect = [...directCandidates.values()]
    .filter((item) => item.tier === "direct")
    .sort((a, b) => b.score - a.score || (a.entry.order ?? 100) - (b.entry.order ?? 100));
  // Pinned links first, without a score boost (R1); then score and order.
  const pinned = (item: OneHopCandidate) => item.reasons.some((reason) => reason.pull === "pin");
  const sortedOneHop = [...oneHopByRef.values()].sort(
    (a, b) =>
      Number(pinned(b)) - Number(pinned(a)) || b.score - a.score || (a.entry.order ?? 100) - (b.entry.order ?? 100),
  );
  // A 2-hop section packs right after the last of its 1-hop parents: sorted ahead of them as a pin, packing would
  // reject it before any parent was in.
  const plainOneHop = sortedOneHop.filter((item) => !item.requiresActiveVia);
  const plainIndex = new Map(plainOneHop.map((item, index) => [item.entry.ref, index]));
  const hitchAfter = new Map<number, OneHopCandidate[]>();
  const rankedOneHop: OneHopCandidate[] = [];
  for (const item of sortedOneHop) {
    if (!item.requiresActiveVia) continue;
    const last = Math.max(-1, ...[...item.viaRefs].map((ref) => plainIndex.get(ref) ?? -1));
    // No 1-hop parent left (it became a direct hit, or needs removed it): it keeps its pinned place at the front.
    if (last < 0) rankedOneHop.push(item);
    else hitchAfter.set(last, [...(hitchAfter.get(last) ?? []), item]);
  }
  plainOneHop.forEach((item, index) => rankedOneHop.push(item, ...(hitchAfter.get(index) ?? [])));

  const orderedPool: Array<LmRetrievalActivatedItem & { requiresActiveVia?: boolean }> = [
    ...rankedConstants.map((item) => ({
      entry: item.entry,
      tokens: estimateEntryTokens(item.entry),
      score: item.score,
      tier: "constant" as const,
      reasons: item.reasons,
      viaRefs: [],
    })),
    ...rankedLocation.map((item) => ({
      entry: item.entry,
      tokens: estimateEntryTokens(item.entry),
      score: item.score,
      tier: "location" as const,
      reasons: item.reasons,
      viaRefs: [],
    })),
    ...cardSheets,
    ...rankedDirect.map((item) => ({
      entry: item.entry,
      tokens: estimateEntryTokens(item.entry),
      score: item.score,
      tier: "direct" as const,
      reasons: item.reasons,
      viaRefs: [],
    })),
    ...rankedOneHop.map((item) => ({
      entry: item.entry,
      tokens: estimateEntryTokens(item.entry),
      score: item.score,
      tier: "graph_1hop" as const,
      reasons: item.reasons,
      viaRefs: [...item.viaRefs],
      requiresActiveVia: item.requiresActiveVia,
    })),
  ];

  const pooledRefs = new Set(orderedPool.map((item) => item.entry.ref));
  const budget = Number.isFinite(input.tokenBudget) && input.tokenBudget > 0 ? input.tokenBudget : 1;
  const maxOneHop = Number.isFinite(input.maxOneHop) && input.maxOneHop >= 0 ? input.maxOneHop : 0;
  const summarySettings = input.relatedSummaries ? normalizeRelatedSummarySettings(input.relatedSummaries) : null;
  // The Links blocks run when the caller passes their settings (R1). Names and summaries each have a share (R3); a
  // share of 0% switches that half off, both at 0% the blocks. Together they take at most half the budget (Ylli,
  // 2026-12-06: "no way helptext should be more populous than the entries themselves"): summaries first, the names
  // get what is left of the half. Capped here, on the values in effect, since a world can set one and inherit the other.
  const summaryPercent = summarySettings?.budgetPercent ?? 0;
  const namesPercent = namesPercentInEffect(summaryPercent, summarySettings?.namesBudgetPercent ?? 0);
  const summaryShare = Math.floor((budget * summaryPercent) / 100);
  const namesShare = Math.floor((budget * namesPercent) / 100);
  const linksEnabled = summarySettings !== null && (summaryPercent > 0 || namesPercent > 0);
  const baseBudget =
    linksEnabled && summarySettings?.budgetMode === "reserved"
      ? Math.max(1, budget - summaryShare - namesShare)
      : budget;
  const blockedInPacking = new Set<string>();
  let activated: LmRetrievalActivatedItem[] = [];
  let totalTokens = 0;

  while (true) {
    const winners = new Map<string, LmRetrievalActivatedItem>();
    for (const candidate of orderedPool) {
      if (blockedInPacking.has(candidate.entry.ref)) continue;
      const group = candidate.entry.group?.trim().toLowerCase();
      if (!group) continue;
      const winner = winners.get(group);
      if (!winner || compareMutexCandidates(candidate, winner) < 0) winners.set(group, candidate);
    }
    let prunedThisRound = false;
    const usedByBook = new Map<string, number>();
    const passSuppressed: LmRetrievalSuppressedItem[] = [];
    const passActivated: LmRetrievalActivatedItem[] = [];
    const activatedRefs = new Set<string>();
    let passTokens = 0;
    let oneHopCount = 0;

    for (const candidate of orderedPool) {
      if (blockedInPacking.has(candidate.entry.ref)) continue;
      const { requiresActiveVia, ...activatedItem } = candidate;
      const group = candidate.entry.group?.trim().toLowerCase();
      const winner = group ? winners.get(group) : undefined;
      if (winner && winner.entry.ref !== candidate.entry.ref) {
        passSuppressed.push({
          entry: candidate.entry,
          tokens: candidate.tokens,
          candidate: activatedItem,
          reason: "group_excluded",
          detail: `Replaced by "${winner.entry.name}" in group "${winner.entry.group}"`,
        });
        continue;
      }
      // A grouped winner that cannot pack must release its group on the next pass.
      const rejectPacking = (reason: "over_budget" | "hop_limit", detail: string) => {
        const item = { entry: candidate.entry, tokens: candidate.tokens, reason, detail };
        if (group) {
          blockedInPacking.add(candidate.entry.ref);
          suppressed.push(item);
          prunedThisRound = true;
        } else passSuppressed.push(item);
      };
      if (requiresActiveVia && !candidate.viaRefs.some((ref) => activatedRefs.has(ref))) {
        rejectPacking("over_budget", "Its 1-hop parent entry was left out");
        continue;
      }
      if (countsAgainstHopCap(candidate) && oneHopCount >= maxOneHop) {
        rejectPacking("hop_limit", `One-hop limit reached (${maxOneHop} neighbours)`);
        continue;
      }
      if (passTokens + candidate.tokens > baseBudget) {
        rejectPacking(
          "over_budget",
          `Exceeds simulation budget (${passTokens + candidate.tokens} > ${baseBudget} tokens)`,
        );
        continue;
      }
      const bookCap = bookBudgetsById.get(candidate.entry.lorebookId);
      const currentBookUsed = usedByBook.get(candidate.entry.lorebookId) ?? 0;
      if (bookCap !== undefined && currentBookUsed + candidate.tokens > bookCap) {
        rejectPacking("over_budget", `Exceeds ${candidate.entry.lorebookName} book budget (${bookCap} tokens)`);
        continue;
      }
      passTokens += candidate.tokens;
      usedByBook.set(candidate.entry.lorebookId, currentBookUsed + candidate.tokens);
      passActivated.push(activatedItem);
      activatedRefs.add(candidate.entry.ref);
      if (countsAgainstHopCap(candidate)) oneHopCount += 1;
    }
    if (prunedThisRound) continue;

    let pruneLoop = true;
    while (pruneLoop) {
      pruneLoop = false;
      const active = expandActiveRefs([...baseActiveRefs, ...passActivated.map((item) => item.entry.ref)]);
      for (let index = passActivated.length - 1; index >= 0; index -= 1) {
        const item = passActivated[index]!;
        const lostParent =
          oneHopByRef.get(item.entry.ref)?.requiresActiveVia && !item.viaRefs.some((ref) => activatedRefs.has(ref));
        if (isNeedsSatisfied(item.entry, active) && !lostParent) continue;
        passActivated.splice(index, 1);
        activatedRefs.delete(item.entry.ref);
        blockedInPacking.add(item.entry.ref);
        prunedThisRound = true;
        pruneLoop = true;
        if (lostParent) {
          suppressed.push({
            entry: item.entry,
            tokens: item.tokens,
            reason: "needs",
            detail: "Parent 1-hop entry no longer active",
          });
        } else {
          suppressNeeds(item.entry, active, item.tokens);
        }
      }
    }

    if (!prunedThisRound) {
      suppressed.push(...passSuppressed);
      activated = passActivated;
      totalTokens = passActivated.reduce((sum, item) => sum + item.tokens, 0);
      break;
    }
  }

  let summaryInfo: LmRelatedSummaryInfo | undefined;
  if (linksEnabled && summarySettings) {
    const baseSelectedTokens = activated.reduce((sum, item) => sum + item.tokens, 0);
    const bookUsed = new Map<string, number>();
    for (const item of activated)
      bookUsed.set(item.entry.lorebookId, (bookUsed.get(item.entry.lorebookId) ?? 0) + item.tokens);
    // "Only if room is left": each share up to its percentage, both together only what the full entries leave.
    const leftover = Math.max(0, budget - baseSelectedTokens);
    const reserved = summarySettings.budgetMode === "reserved";
    const allocatedTokens = reserved ? summaryShare : Math.min(summaryShare, leftover);
    const namesAllocatedTokens = reserved ? namesShare : Math.min(namesShare, leftover);
    // The active cards and persona by name: a link straight to one names it (R2). A card's linked entry its needs
    // held back goes by the card's name too: the card is still in the scene.
    const entityNames = new Map<string, string>(
      [...activeCharSet].map((id): [string, string] => [`char:${id}`, cardNamesById.get(id) ?? id]),
    );
    if (activePersonaId) {
      entityNames.set(`persona:${activePersonaId}`, personaNamesById.get(activePersonaId) ?? activePersonaId);
    }
    for (const [ref, cardName] of deferredCardSeeds) entityNames.set(ref, cardName);
    // A card's linked entry with no item in the pool (excluded by its card with no state lines, or unmatched) lists
    // its links in a fragment of its own. One with an item, even one the budget dropped, gets none.
    const fragmentRefs = new Set([...cardInheritedSeeds.keys()].filter((ref) => !pooledRefs.has(ref)));
    const plannedSummaries = planRelatedSummaries({
      activated,
      adjacency,
      eligibleRefs: eligibleSet,
      entriesByRef,
      activeRefs: expandActiveRefs([...baseActiveRefs, ...activated.map((item) => item.entry.ref)]),
      selectiveExcludedRefs: new Set(
        eligibleEntries.filter((entry) => selectiveExclusionHit(entry, queryText)).map((entry) => entry.ref),
      ),
      // The turn's own evidence for a child: a direct match (a constant's +100 says nothing about this turn), a
      // shared-word score over the hit bar, or a meaning match. A link's hop score is not evidence.
      textEvidenceOf: (ref) => {
        const direct = directCandidates.get(ref);
        if (direct) return Math.max(0, turnScore(direct));
        const bm25 = bm25Scores.get(ref)?.score ?? 0;
        return bm25 >= bm25Floor ? bm25 : (semanticHit(ref) ?? 0);
      },
      queryText,
      settings: summarySettings,
      cardParents: cardInheritedSeeds,
      summaryOnlyRefs: fragmentRefs,
      entityLinks,
      entityNames,
      bookTokenBudgets: bookBudgetsById,
      bookUsed,
      allocatedTokens,
      namesAllocatedTokens,
      // Reserved mode too. The 50% cap already keeps the reserved shares inside the budget; this ceiling holds it
      // should the shares ever change.
      maxTotalTokens: leftover,
    });
    summaryInfo = plannedSummaries;
    totalTokens = activated.reduce((sum, item) => sum + item.tokens, 0);

    // Append-only refill: the base winners stay, the scan only adds entries that now fit. A child becoming a full
    // entry first gives back its summary line, and no new parent starts a second planning pass.
    const selectedRefs = new Set(activated.map((item) => item.entry.ref));
    // A card's fragment holds only links, never the entry: it doesn't take its exclusive group.
    const selectedGroups = new Set(
      activated
        .filter((item) => !fragmentRefs.has(item.entry.ref))
        .map((item) => item.entry.group?.trim().toLowerCase())
        .filter((group): group is string => Boolean(group)),
    );
    let oneHopCount = activated.filter(countsAgainstHopCap).length;
    const refillGroups = new Map<string, typeof orderedPool>();
    for (const candidate of summarySettings.budgetMode === "reserved" ? orderedPool : []) {
      const group = candidate.entry.group?.trim().toLowerCase();
      if (group) {
        let members = refillGroups.get(group);
        if (!members) refillGroups.set(group, (members = []));
        members.push(candidate);
      }
    }
    for (const candidates of refillGroups.values()) candidates.sort(compareMutexCandidates);
    let addedInRefill = summarySettings.budgetMode === "reserved";
    let refillPasses = 0;
    while (addedInRefill && refillPasses < orderedPool.length + 1) {
      addedInRefill = false;
      refillPasses += 1;
      let activeRefs = expandActiveRefs([...baseActiveRefs, ...selectedRefs]);
      const assess = (candidate: (typeof orderedPool)[number]) => {
        if (selectedRefs.has(candidate.entry.ref)) return null;
        if (candidate.requiresActiveVia && !candidate.viaRefs.some((ref) => selectedRefs.has(ref))) return null;
        if (!isNeedsSatisfied(candidate.entry, activeRefs)) return null;
        if (countsAgainstHopCap(candidate) && oneHopCount >= maxOneHop) return null;
        const preview = previewRelatedSummaryChild(plannedSummaries, candidate.entry.ref);
        const refundByBook = preview?.byBook ?? [];
        const refunded = preview?.tokens ?? 0;
        if (totalTokens - refunded + candidate.tokens > budget) return null;
        const bookId = candidate.entry.lorebookId;
        const bookCap = bookBudgetsById.get(bookId);
        const sameBookRefund = refundByBook
          .filter((refund) => refund.lorebookId === bookId)
          .reduce((sum, refund) => sum + refund.tokens, 0);
        if (bookCap !== undefined && (bookUsed.get(bookId) ?? 0) - sameBookRefund + candidate.tokens > bookCap)
          return null;
        return { preview, refundByBook, refunded, bookId };
      };
      for (const candidate of orderedPool) {
        const ref = candidate.entry.ref;
        if (selectedRefs.has(ref)) continue;
        const group = candidate.entry.group?.trim().toLowerCase();
        if (group && selectedGroups.has(group)) continue;
        if (group && refillGroups.get(group)?.find((item) => assess(item))?.entry.ref !== ref) continue;
        const assessment = assess(candidate);
        if (!assessment) continue;
        const { preview, refundByBook, refunded, bookId } = assessment;
        if (preview) {
          shrinkRelatedSummaryChild(plannedSummaries, ref);
          for (const refund of refundByBook) {
            if (refund.tokens === 0) continue;
            bookUsed.set(refund.lorebookId, (bookUsed.get(refund.lorebookId) ?? 0) - refund.tokens);
          }
        }
        activated.push({
          entry: candidate.entry,
          tokens: candidate.tokens,
          score: candidate.score,
          tier: candidate.tier,
          reasons: candidate.reasons,
          viaRefs: candidate.viaRefs,
          ...(candidate.injectedContent !== undefined ? { injectedContent: candidate.injectedContent } : {}),
        });
        selectedRefs.add(ref);
        if (group) selectedGroups.add(group);
        if (countsAgainstHopCap(candidate)) oneHopCount += 1;
        bookUsed.set(bookId, (bookUsed.get(bookId) ?? 0) + candidate.tokens);
        totalTokens = totalTokens - refunded + candidate.tokens;
        activeRefs = expandActiveRefs([...baseActiveRefs, ...selectedRefs]);
        addedInRefill = true;
      }
    }
    totalTokens = activated.reduce((sum, item) => sum + item.tokens, 0);
  }
  const cardSeedGates = [...cardInheritedSeeds.keys()].flatMap((ref) => {
    const gate = entryNeedsGates(entriesByRef.get(ref)?.relationships ?? {});
    return gate.targets.length > 0 ? [{ ref, ...gate }] : [];
  });
  const refilledRefs = new Set(activated.map((item) => item.entry.ref));
  // Reserved mode: the first pass measured against the budget minus the reserve; after the refill gave the unused
  // reserve back, compare with the final total and the whole budget.
  const reservedSummaries = linksEnabled && summarySettings?.budgetMode === "reserved";
  const finalSuppressed = linksEnabled
    ? suppressed
        .filter((item) => !refilledRefs.has(item.entry.ref))
        .map((item) => {
          if (!reservedSummaries || item.reason !== "over_budget") return item;
          if (!item.detail.startsWith("Exceeds simulation budget")) return item;
          const total = totalTokens + item.tokens;
          return {
            ...item,
            detail:
              total > budget
                ? `Exceeds simulation budget (${total} > ${budget} tokens)`
                : "Fits once the unused reserve was given back, but another rule kept it out (its group, its lorebook's budget, the 1-hop limit or an entry it needs)",
          };
        })
    : suppressed;
  const activatedRefs = new Set(activated.map((item) => item.entry.ref));
  const primed = [...primedByRef.entries()]
    .filter(([ref]) => !activatedRefs.has(ref))
    .flatMap(([ref, prime]) => {
      const entry = entriesByRef.get(ref);
      if (!entry) return [];
      return [
        {
          ref,
          name: entry.name,
          lorebookName: entry.lorebookName,
          primedByRef: prime.seedRef,
          primedByName: prime.seedName,
          relation: prime.relation,
          weight: prime.weight,
        },
      ];
    })
    .sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
  return {
    activated,
    suppressed: finalSuppressed,
    ...(primed.length > 0 ? { primed } : {}),
    totalTokens,
    tokenBudget: budget,
    durationMs: Math.max(0, nowMs() - startedAt),
    cardInheritedSeedRefs: [...cardInheritedSeeds.keys()],
    needsActiveRefs: [...baseActiveRefs],
    ...(cardSeedGates.length > 0 ? { cardSeedGates } : {}),
    bookTokenBudgets: Object.fromEntries(bookBudgetsById),
    maxOneHop,
    ...(summaryInfo ? { relatedSummaries: summaryInfo } : {}),
    ...(summaryInfo
      ? {
          summaryAliasGroups: [...stubToEntities].map(([stubRef, entityRefs]) => ({ stubRef, entityRefs })),
          summaryExcludedAliasRefs: [...deferredCardSeeds.keys()],
        }
      : {}),
  };
}
