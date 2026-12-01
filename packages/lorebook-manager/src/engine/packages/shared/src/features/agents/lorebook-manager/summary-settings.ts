import type { LmRecallSettings, LmRelatedSummarySettings } from "./schema.js";

export const DEFAULT_RELATED_SUMMARIES: Readonly<LmRelatedSummarySettings> = Object.freeze({
  enabled: false,
  budgetMode: "reserved",
  budgetPercent: 15,
  maxPerParent: 6,
  maxChars: 200,
  relations: ["located_in", "part_of", "member_of"],
});

function bounded(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** Containment and membership point from child to parent; inventory points from owner to item. */
export const SUMMARY_RELATIONS = ["located_in", "part_of", "member_of", "owns", "uses", "has"] as const;

export function normalizeRelatedSummarySettings(
  raw: unknown,
  fallback: Readonly<LmRelatedSummarySettings> = DEFAULT_RELATED_SUMMARIES,
): LmRelatedSummarySettings {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    enabled: typeof record.enabled === "boolean" ? record.enabled : fallback.enabled,
    budgetMode:
      record.budgetMode === "reserved" || record.budgetMode === "leftover" ? record.budgetMode : fallback.budgetMode,
    budgetPercent: bounded(record.budgetPercent, fallback.budgetPercent, 0, 50),
    maxPerParent: bounded(record.maxPerParent, fallback.maxPerParent, 1, 30),
    maxChars: bounded(record.maxChars, fallback.maxChars, 40, 1000),
    relations: Array.isArray(record.relations)
      ? [
          ...new Set(
            record.relations.filter(
              (value): value is string =>
                typeof value === "string" && SUMMARY_RELATIONS.includes(value as (typeof SUMMARY_RELATIONS)[number]),
            ),
          ),
        ]
      : [...fallback.relations],
  };
}

export function relatedSummarySettingsFromRecall(recall: Readonly<LmRecallSettings>): LmRelatedSummarySettings {
  return normalizeRelatedSummarySettings({
    enabled: recall.relatedSummariesEnabled,
    budgetMode: recall.relatedSummariesBudgetMode,
    budgetPercent: recall.relatedSummariesBudgetPercent,
    maxPerParent: recall.relatedSummariesMaxPerParent,
    maxChars: recall.relatedSummariesMaxChars,
    relations: recall.relatedSummariesRelations,
  });
}
