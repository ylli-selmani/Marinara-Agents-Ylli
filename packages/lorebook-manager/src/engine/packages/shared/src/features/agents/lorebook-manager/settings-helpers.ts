import { asRecord } from "./text-helpers.js";
import { normalizePlacementSettings } from "./placement.js";
import { normalizeStopwordList } from "./retrieval.js";
import { normalizeSheetOverrides } from "./sheets.js";
import {
  DEFAULT_RELATED_SUMMARIES,
  normalizeRelatedSummarySettings,
  relatedSummarySettingsFromRecall,
} from "./summary-settings.js";
import type {
  LmBm25Strictness,
  LmCompendiumOverrides,
  LmCompendiumRetrievalSettings,
  LmLoresmithMode,
  LmLoresmithOverride,
  LmLoresmithSettings,
  LmRecallSettings,
  LmRelatedSummarySettings,
  LmScribeProseMode,
  LmScribeSettings,
  LmScribeTrigger,
  LmSettings,
  LmStage2Gate,
  LmStage2GateScope,
  LmWorldSettings,
} from "./schema.js";

type RelatedSummaryRecallKey =
  | "relatedSummariesBudgetMode"
  | "relatedSummariesBudgetPercent"
  | "relatedSummariesNamesBudgetPercent"
  | "relatedSummariesMaxPerParent"
  | "relatedSummariesMaxPerPulledParent"
  | "relatedSummariesMaxChars"
  | "relatedSummariesOptionalRelations";

/**
 * The seven flat Recall fields that carry one related-summary configuration. The pre-R1 `relatedSummariesEnabled` and
 * `relatedSummariesRelations` are not among them, so a saved value of either drops on read.
 */
function flatRelatedSummarySettings(
  settings: Readonly<LmRelatedSummarySettings>,
): Pick<LmRecallSettings, RelatedSummaryRecallKey> {
  return {
    relatedSummariesBudgetMode: settings.budgetMode,
    relatedSummariesBudgetPercent: settings.budgetPercent,
    relatedSummariesNamesBudgetPercent: settings.namesBudgetPercent,
    relatedSummariesMaxPerParent: settings.maxPerParent,
    relatedSummariesMaxPerPulledParent: settings.maxPerPulledParent,
    relatedSummariesMaxChars: settings.maxChars,
    relatedSummariesOptionalRelations: [...settings.optionalRelations],
  };
}

/** Factory defaults for Recall. The Settings tab's values start here, and "Reset to defaults" returns here. */
export const DEFAULT_RECALL_SETTINGS: Readonly<LmRecallSettings> = Object.freeze({
  tokenBudget: 2000,
  queryMessageCount: 2,
  maxOneHop: 6,
  looseMatchesPullLinks: false,
  maxTextHits: 5,
  maxMeaningOnlyHits: 3,
  // Off (Ylli, 2026-12-05): lorebooks imported with cards often carry small budgets (500, 1,500) that starve recall,
  // and the Compendium has its own budget.
  respectBookBudgets: false,
  semanticEnabled: false,
  semanticThreshold: 0.15,
  meaningIncludeReplies: true,
  stage2Gate: "instant",
  stage2GateScope: "loose",
  stage2MaxChecks: 16,
  librarianConnectionId: null,
  extraStopwords: [] as string[],
  bm25Strictness: "normal",
  ...flatRelatedSummarySettings(DEFAULT_RELATED_SUMMARIES),
} satisfies LmRecallSettings);

/**
 * The values every Compendium had before the settings hub (2026-11-27). Frozen on purpose: a Compendium saved before
 * then reads its overrides as "what differs from these", and a later change to the factory defaults must not
 * reinterpret it.
 */
const LEGACY_COMPENDIUM_DEFAULTS: Readonly<
  Pick<
    LmRecallSettings,
    | "tokenBudget"
    | "queryMessageCount"
    | "maxOneHop"
    | "maxTextHits"
    | "respectBookBudgets"
    | "semanticEnabled"
    | "semanticThreshold"
    | "stage2Gate"
    | "librarianConnectionId"
  >
> = Object.freeze({
  tokenBudget: 2000,
  queryMessageCount: 2,
  maxOneHop: 6,
  maxTextHits: 5,
  respectBookBudgets: true,
  semanticEnabled: false,
  semanticThreshold: 0.15,
  stage2Gate: "instant",
  librarianConnectionId: null,
});

export const DEFAULT_LORESMITH_SETTINGS: Readonly<LmLoresmithSettings> = Object.freeze({
  mode: "off",
  everyNTurns: 5,
  readBehind: 1,
  connectionId: null,
  maxTokens: 4096,
  // The Engine agents' default (DEFAULT_AGENT_TEMPERATURE); blank in Settings still means the model's own.
  temperature: 0.7,
} satisfies LmLoresmithSettings);

export const DEFAULT_SCRIBE_SETTINGS: Readonly<LmScribeSettings> = Object.freeze({
  trigger: "after_loresmith",
  proseMode: "keep_prose",
  connectionId: null,
  batchSize: 20,
  // Twice Loresmith's: 20 entries' answers plus a thinking model's reasoning cut off at 3,500 (Ylli's round 5).
  maxTokens: 8192,
  temperature: 0.7,
} satisfies LmScribeSettings);

/** The defaults a fresh install resolves to, before anything is saved. Kept for the Compendium dialog's first draw. */
export const DEFAULT_COMPENDIUM_RETRIEVAL_SETTINGS: Readonly<LmCompendiumRetrievalSettings> = Object.freeze({
  ...DEFAULT_RECALL_SETTINGS,
  bookTokenBudgets: {},
});

export const RECALL_SETTING_KEYS = Object.keys(DEFAULT_RECALL_SETTINGS) as Array<keyof LmRecallSettings>;
export const LORESMITH_OVERRIDE_KEYS = ["mode", "everyNTurns"] as const satisfies ReadonlyArray<
  keyof LmLoresmithSettings
>;

const STAGE2_GATES: readonly LmStage2Gate[] = ["instant", "decision", "librarian"];
const STAGE2_GATE_SCOPES: readonly LmStage2GateScope[] = ["loose", "loose_and_their_1hop", "loose_and_all_1hop"];
const BM25_STRICTNESS: readonly LmBm25Strictness[] = ["loose", "normal", "strict"];
const LORESMITH_MODES: readonly LmLoresmithMode[] = ["off", "suggest", "automatic"];
const SCRIBE_TRIGGERS: readonly LmScribeTrigger[] = ["after_loresmith", "on_demand"];
const SCRIBE_PROSE_MODES: readonly LmScribeProseMode[] = ["keep_prose", "convert_to_sheet"];

function toNumber(value: unknown): number {
  return typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = toNumber(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function clampFloat(value: unknown, fallback: number, min: number, max: number): number {
  const num = toNumber(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num * 100) / 100));
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function connectionIdOr(value: unknown, fallback: string | null): string | null {
  if (value === null) return null;
  return typeof value === "string" ? value.trim() || null : fallback;
}

/** Blank or null = the model's own default; otherwise 0–2. */
function temperatureOr(value: unknown, fallback: number | null): number | null {
  if (value === null || (typeof value === "string" && !value.trim())) return null;
  const num = toNumber(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(2, Math.round(num * 100) / 100));
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** Every Recall field, each one valid; a missing or broken field takes the fallback's value. */
export function normalizeRecallSettings(
  raw: unknown,
  fallback: Readonly<LmRecallSettings> = DEFAULT_RECALL_SETTINGS,
): LmRecallSettings {
  const record = asRecord(raw);
  const related = normalizeRelatedSummarySettings(
    {
      budgetMode: record.relatedSummariesBudgetMode,
      budgetPercent: record.relatedSummariesBudgetPercent,
      namesBudgetPercent: record.relatedSummariesNamesBudgetPercent,
      maxPerParent: record.relatedSummariesMaxPerParent,
      maxPerPulledParent: record.relatedSummariesMaxPerPulledParent,
      maxChars: record.relatedSummariesMaxChars,
      optionalRelations: record.relatedSummariesOptionalRelations,
    },
    relatedSummarySettingsFromRecall(fallback),
  );
  return {
    tokenBudget: clampInt(record.tokenBudget, fallback.tokenBudget, 100, 128000),
    queryMessageCount: clampInt(record.queryMessageCount, fallback.queryMessageCount, 1, 10),
    maxOneHop: clampInt(record.maxOneHop, fallback.maxOneHop, 0, 20),
    looseMatchesPullLinks: boolOr(record.looseMatchesPullLinks, fallback.looseMatchesPullLinks),
    maxTextHits: clampInt(record.maxTextHits, fallback.maxTextHits, 0, 25),
    maxMeaningOnlyHits: clampInt(record.maxMeaningOnlyHits, fallback.maxMeaningOnlyHits, 0, 25),
    respectBookBudgets: boolOr(record.respectBookBudgets, fallback.respectBookBudgets),
    semanticEnabled: boolOr(record.semanticEnabled, fallback.semanticEnabled),
    semanticThreshold: clampFloat(record.semanticThreshold, fallback.semanticThreshold, 0.05, 0.95),
    meaningIncludeReplies: boolOr(record.meaningIncludeReplies, fallback.meaningIncludeReplies),
    stage2Gate: oneOf(record.stage2Gate, STAGE2_GATES, fallback.stage2Gate),
    stage2GateScope: oneOf(record.stage2GateScope, STAGE2_GATE_SCOPES, fallback.stage2GateScope),
    stage2MaxChecks: clampInt(record.stage2MaxChecks, fallback.stage2MaxChecks, 1, 32),
    librarianConnectionId: connectionIdOr(record.librarianConnectionId, fallback.librarianConnectionId),
    extraStopwords: Array.isArray(record.extraStopwords)
      ? normalizeStopwordList(record.extraStopwords)
      : [...fallback.extraStopwords],
    bm25Strictness: oneOf(record.bm25Strictness, BM25_STRICTNESS, fallback.bm25Strictness),
    ...flatRelatedSummarySettings(related),
  };
}

export function normalizeLoresmithSettings(
  raw: unknown,
  fallback: Readonly<LmLoresmithSettings> = DEFAULT_LORESMITH_SETTINGS,
): LmLoresmithSettings {
  const record = asRecord(raw);
  return {
    mode: oneOf(record.mode, LORESMITH_MODES, fallback.mode),
    everyNTurns: clampInt(record.everyNTurns, fallback.everyNTurns, 1, 50),
    readBehind: clampInt(record.readBehind, fallback.readBehind, 0, 5),
    connectionId: connectionIdOr(record.connectionId, fallback.connectionId),
    maxTokens: clampInt(record.maxTokens, fallback.maxTokens, 512, 65536),
    temperature: temperatureOr(record.temperature, fallback.temperature),
  };
}

export function normalizeScribeSettings(
  raw: unknown,
  fallback: Readonly<LmScribeSettings> = DEFAULT_SCRIBE_SETTINGS,
): LmScribeSettings {
  const record = asRecord(raw);
  return {
    trigger: oneOf(record.trigger, SCRIBE_TRIGGERS, fallback.trigger),
    proseMode: oneOf(record.proseMode, SCRIBE_PROSE_MODES, fallback.proseMode),
    connectionId: connectionIdOr(record.connectionId, fallback.connectionId),
    batchSize: clampInt(record.batchSize, fallback.batchSize, 5, 50),
    maxTokens: clampInt(record.maxTokens, fallback.maxTokens, 512, 65536),
    temperature: temperatureOr(record.temperature, fallback.temperature),
  };
}

export function defaultSettings(): LmSettings {
  return {
    recall: normalizeRecallSettings({}),
    loresmith: normalizeLoresmithSettings({}),
    scribe: normalizeScribeSettings({}),
    prompts: {},
    sheets: {},
    placement: normalizePlacementSettings(undefined),
    revision: 0,
    updatedAt: "",
  };
}

/** Only the keys present in `raw`, each normalized; absent keys stay absent (they follow the default). */
function pickPresent<T extends object>(raw: unknown, keys: readonly (keyof T)[], full: T): Partial<T> {
  const record = asRecord(raw);
  const picked: Partial<T> = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key as string] !== undefined) {
      picked[key] = full[key];
    }
  }
  return picked;
}

export function normalizeRecallOverrides(raw: unknown): Partial<LmRecallSettings> {
  return pickPresent(raw, RECALL_SETTING_KEYS, normalizeRecallSettings(raw));
}

export function normalizeLoresmithOverride(raw: unknown): LmLoresmithOverride {
  return pickPresent<Pick<LmLoresmithSettings, "mode" | "everyNTurns">>(
    raw,
    LORESMITH_OVERRIDE_KEYS,
    normalizeLoresmithSettings(raw),
  );
}

/** A Compendium's categories, placement and sheet templates, normalized as one snapshot. */
export function normalizeWorldSettings(raw: unknown): LmWorldSettings {
  const record = asRecord(raw);
  return {
    placement: normalizePlacementSettings(record.placement),
    sheets: normalizeSheetOverrides(record.sheets),
  };
}

/** A group with nothing in it is dropped, so "no overrides" has one shape. */
export function normalizeCompendiumOverrides(raw: unknown): LmCompendiumOverrides {
  const record = asRecord(raw);
  const recall = normalizeRecallOverrides(record.recall);
  const loresmith = normalizeLoresmithOverride(record.loresmith);
  const hasWorld =
    Object.prototype.hasOwnProperty.call(record, "world") && record.world !== undefined && record.world !== null;
  return {
    ...(Object.keys(recall).length > 0 ? { recall } : {}),
    ...(Object.keys(loresmith).length > 0 ? { loresmith } : {}),
    // A supplied bundle stays even when its sheet map is empty: that is a pinned free-text choice.
    ...(hasWorld ? { world: normalizeWorldSettings(record.world) } : {}),
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => item === b[i]);
  return a === b;
}

/** The Recall fields of `next` that differ from `base`. */
export function diffRecallSettings(
  base: Readonly<LmRecallSettings>,
  next: Readonly<LmRecallSettings>,
): Partial<LmRecallSettings> {
  const diff: Partial<LmRecallSettings> = {};
  for (const key of RECALL_SETTING_KEYS) {
    if (!sameValue(base[key], next[key])) (diff as Record<string, unknown>)[key] = next[key];
  }
  return diff;
}

/** The defaults plus a Compendium's overrides and its per-book budgets. */
export function resolveRetrievalSettings(
  recallDefaults: Readonly<LmRecallSettings>,
  overrides: LmCompendiumOverrides,
  bookTokenBudgets: Record<string, number>,
): LmCompendiumRetrievalSettings {
  return {
    ...normalizeRecallSettings({ ...recallDefaults, ...overrides.recall }, recallDefaults),
    bookTokenBudgets: { ...bookTokenBudgets },
  };
}

export function resolveLoresmithSettings(
  defaults: Readonly<LmLoresmithSettings>,
  overrides: LmCompendiumOverrides,
): LmLoresmithSettings {
  return normalizeLoresmithSettings({ ...defaults, ...overrides.loresmith }, defaults);
}

/**
 * A Compendium's settings as its runtime sees them. Recall and Loresmith merge their field overrides; placement and
 * sheets inherit the defaults until a world snapshot is pinned, then both come from that snapshot as one bundle.
 * Every returned value is a fresh normalized copy, so a caller may edit it without touching the defaults or snapshot.
 */
export function resolveCompendiumSettings(
  defaults: Readonly<LmSettings>,
  overrides: LmCompendiumOverrides = {},
): LmSettings {
  const world = overrides.world;
  return {
    placement: normalizePlacementSettings(world ? world.placement : defaults.placement),
    recall: normalizeRecallSettings({ ...defaults.recall, ...overrides.recall }, defaults.recall),
    loresmith: normalizeLoresmithSettings({ ...defaults.loresmith, ...overrides.loresmith }, defaults.loresmith),
    scribe: normalizeScribeSettings(defaults.scribe, defaults.scribe),
    prompts: { ...defaults.prompts },
    sheets: normalizeSheetOverrides(world ? world.sheets : defaults.sheets),
    revision: defaults.revision,
    updatedAt: defaults.updatedAt,
  };
}

/**
 * A Compendium saved before the settings hub kept a full `retrievalSettings` object. It reads as overrides = the
 * fields that differ from the frozen pre-hub defaults, so a Compendium that never changed a value follows the new
 * defaults, and one that did keeps its own.
 */
export function migrateLegacyRetrievalSettings(raw: unknown): {
  overrides: LmCompendiumOverrides;
  bookTokenBudgets: Record<string, number>;
} {
  const record = asRecord(raw);
  // Fields added after the hub never were in an old Compendium: they follow the defaults, so the diff cannot pin them.
  const legacyBase: LmRecallSettings = {
    ...LEGACY_COMPENDIUM_DEFAULTS,
    looseMatchesPullLinks: DEFAULT_RECALL_SETTINGS.looseMatchesPullLinks,
    maxMeaningOnlyHits: DEFAULT_RECALL_SETTINGS.maxMeaningOnlyHits,
    stage2GateScope: DEFAULT_RECALL_SETTINGS.stage2GateScope,
    stage2MaxChecks: DEFAULT_RECALL_SETTINGS.stage2MaxChecks,
    extraStopwords: [],
    bm25Strictness: "normal",
    meaningIncludeReplies: DEFAULT_RECALL_SETTINGS.meaningIncludeReplies,
    ...flatRelatedSummarySettings(DEFAULT_RELATED_SUMMARIES),
  };
  const legacy = normalizeRecallSettings(record, legacyBase);
  const recall = diffRecallSettings(legacyBase, legacy);
  return {
    overrides: Object.keys(recall).length > 0 ? { recall } : {},
    bookTokenBudgets: normalizeBookTokenBudgets(record.bookTokenBudgets),
  };
}

export function normalizeBookTokenBudgets(raw: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [bookId, value] of Object.entries(asRecord(raw))) {
    const cleanId = bookId.trim();
    if (!cleanId) continue;
    const num = toNumber(value);
    if (Number.isFinite(num) && num > 0) result[cleanId] = Math.round(num);
  }
  return result;
}

/** A full retrieval-settings object from anything; kept for callers that predate the hub (normalizes, no overrides). */
export function normalizeCompendiumRetrievalSettings(raw: unknown): LmCompendiumRetrievalSettings {
  return {
    ...normalizeRecallSettings(raw),
    bookTokenBudgets: normalizeBookTokenBudgets(asRecord(raw).bookTokenBudgets),
  };
}
