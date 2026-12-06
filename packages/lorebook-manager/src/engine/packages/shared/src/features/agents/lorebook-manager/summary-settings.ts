import { OPTIONAL_SUMMARY_RELATIONS } from "./relations.js";
import type { LmRecallSettings, LmRelatedSummarySettings } from "./schema.js";

/**
 * Summary lines are always on since R1 (2026-12-04): laterals stopped pulling full entries, and the lines carry them
 * instead. A share of 0% is the off switch. The names in a Links block have their own share since R3 (Ylli,
 * 2026-12-05: "these should probably be on their own budget"), 10% by default, and 0% turns them off.
 */
export const DEFAULT_RELATED_SUMMARIES: Readonly<LmRelatedSummarySettings> = Object.freeze({
  budgetMode: "reserved",
  budgetPercent: 15,
  namesBudgetPercent: 10,
  maxPerParent: 6,
  maxPerPulledParent: 3,
  maxChars: 200,
  optionalRelations: ["leads"],
});

/**
 * The most of the token budget the two shares take together (Ylli, 2026-12-06: "no way helptext should be more
 * populous than the entries themselves"). Summaries first; the names get what is left of it.
 */
export const LINKS_MAX_PERCENT = 50;

/** The names' share in effect: what the summaries leave of `LINKS_MAX_PERCENT`, up to the names' own percentage. */
export function namesPercentInEffect(summaryPercent: number, namesPercent: number): number {
  return Math.max(0, Math.min(namesPercent, LINKS_MAX_PERCENT - summaryPercent));
}

function bounded(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * The summary relations a person ticks. Containment, membership, ownership, laterals and Weak links always list
 * (`summarizesLink` in relations.ts), so they are not in this list.
 */
export const SUMMARY_RELATIONS = OPTIONAL_SUMMARY_RELATIONS;

export function normalizeRelatedSummarySettings(
  raw: unknown,
  fallback: Readonly<LmRelatedSummarySettings> = DEFAULT_RELATED_SUMMARIES,
): LmRelatedSummarySettings {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    budgetMode:
      record.budgetMode === "reserved" || record.budgetMode === "leftover" ? record.budgetMode : fallback.budgetMode,
    budgetPercent: bounded(record.budgetPercent, fallback.budgetPercent, 0, 50),
    namesBudgetPercent: bounded(record.namesBudgetPercent, fallback.namesBudgetPercent, 0, 50),
    maxPerParent: bounded(record.maxPerParent, fallback.maxPerParent, 1, 30),
    maxPerPulledParent: bounded(record.maxPerPulledParent, fallback.maxPerPulledParent, 0, 30),
    maxChars: bounded(record.maxChars, fallback.maxChars, 40, 1000),
    optionalRelations: Array.isArray(record.optionalRelations)
      ? [
          ...new Set(
            record.optionalRelations.filter(
              (value): value is string =>
                typeof value === "string" && SUMMARY_RELATIONS.includes(value as (typeof SUMMARY_RELATIONS)[number]),
            ),
          ),
        ]
      : [...fallback.optionalRelations],
  };
}

export function relatedSummarySettingsFromRecall(recall: Readonly<LmRecallSettings>): LmRelatedSummarySettings {
  return normalizeRelatedSummarySettings({
    budgetMode: recall.relatedSummariesBudgetMode,
    budgetPercent: recall.relatedSummariesBudgetPercent,
    namesBudgetPercent: recall.relatedSummariesNamesBudgetPercent,
    maxPerParent: recall.relatedSummariesMaxPerParent,
    maxPerPulledParent: recall.relatedSummariesMaxPerPulledParent,
    maxChars: recall.relatedSummariesMaxChars,
    optionalRelations: recall.relatedSummariesOptionalRelations,
  });
}
