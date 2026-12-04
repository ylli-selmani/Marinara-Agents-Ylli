import { OPTIONAL_SUMMARY_RELATIONS } from "./relations.js";
import type { LmRecallSettings, LmRelatedSummarySettings } from "./schema.js";

/**
 * Summary lines are always on since R1 (2026-12-04): laterals stopped pulling full entries, and the lines carry them
 * instead. A share of 0% is the off switch.
 */
export const DEFAULT_RELATED_SUMMARIES: Readonly<LmRelatedSummarySettings> = Object.freeze({
  budgetMode: "reserved",
  budgetPercent: 15,
  maxPerParent: 6,
  maxPerPulledParent: 3,
  maxChars: 200,
  optionalRelations: ["leads"],
});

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
    maxPerParent: recall.relatedSummariesMaxPerParent,
    maxPerPulledParent: recall.relatedSummariesMaxPerPulledParent,
    maxChars: recall.relatedSummariesMaxChars,
    optionalRelations: recall.relatedSummariesOptionalRelations,
  });
}
