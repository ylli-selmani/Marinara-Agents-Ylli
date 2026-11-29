import { ENTITY_FAMILIES } from "./schema.js";
import type {
  LiveLorebookProviderContribution,
  LmEntryHeadingMode,
  LmEntryNode,
  LmPlacementGroupConfig,
  LmPlacementSettings,
  LmRetrievalActivatedItem,
} from "./schema.js";

export const DEFAULT_PLACEMENT_GROUPS: LmPlacementGroupConfig[] = ENTITY_FAMILIES.map((id) => ({
  id,
  label: id[0]!.toUpperCase() + id.slice(1),
  slot: "before",
  wrapTag: "",
  outletName: id,
  masterEntryId: null,
}));
export const DEFAULT_PLACEMENT_SETTINGS: LmPlacementSettings = {
  headingMode: "when_missing",
  defaultSlot: "before",
  groups: DEFAULT_PLACEMENT_GROUPS,
};

const key = (value: string) => value.trim().toLowerCase();

export function normalizePlacementSettings(raw: unknown): LmPlacementSettings {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const text = (v: unknown, fallback = "") => (typeof v === "string" ? v.trim() : fallback);
  const groups: LmPlacementGroupConfig[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(value.groups) ? value.groups : []) {
    if (!item || typeof item !== "object") continue;
    const id = text(item.id);
    if (!id || seen.has(key(id))) continue;
    seen.add(key(id));
    const builtin = DEFAULT_PLACEMENT_GROUPS.find((group) => group.id === key(id));
    groups.push({
      id: builtin?.id ?? id,
      label: text(item.label, builtin?.label ?? id),
      slot: item.slot === "after" || item.slot === "outlet_only" ? item.slot : "before",
      wrapTag: text(item.wrapTag),
      outletName: text(item.outletName, id),
      masterEntryId: text(item.masterEntryId) || null,
      ...(!builtin ? { custom: true } : {}),
    });
  }
  for (const group of DEFAULT_PLACEMENT_GROUPS) if (!seen.has(group.id)) groups.push({ ...group });
  return {
    headingMode: value.headingMode === "always" || value.headingMode === "never" ? value.headingMode : "when_missing",
    defaultSlot: value.defaultSlot === "after" ? "after" : "before",
    groups,
  };
}

export function resolveEntryPlacementGroup(entry: LmEntryNode, placement: LmPlacementSettings): LmPlacementGroupConfig {
  const outlet = entry.outletName?.trim() ?? "";
  const explicit =
    outlet && placement.groups.find((group) => key(group.outletName) === key(outlet) || key(group.id) === key(outlet));
  if (explicit) return explicit;
  const implicit = (id: string, label: string): LmPlacementGroupConfig => ({
    id,
    label,
    outletName: label,
    slot: placement.defaultSlot,
    wrapTag: "",
    masterEntryId: null,
    custom: true,
  });
  if (entry.position === 7 && outlet) return implicit(`outlet:${key(outlet)}`, outlet);
  const tag = entry.tag.split(",")[0]?.trim() ?? "";
  if (tag)
    return (
      placement.groups.find((group) => key(group.id) === key(tag) || key(group.outletName) === key(tag)) ??
      implicit(`tag:${key(tag)}`, tag)
    );
  return placement.groups.find((group) => key(group.id) === entry.family) ?? implicit(entry.family, entry.family);
}

export function applyEntryHeading(name: string, content: string, mode: LmEntryHeadingMode): string {
  const label = name.trim();
  if (mode === "never" || !label) return content;
  // Keep headings inside opening guards, and leave author comments ahead of the body.
  const prefix =
    content.match(/^(?:[ \t]*(?:(?:\{\{#if\b[^\r\n]*\}\}|\{\{\/\/[^\r\n]*\}\})[ \t]*)?\r?\n)*/u)?.[0] ?? "";
  const body = content.slice(prefix.length);
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  if (
    mode === "when_missing" &&
    new RegExp(`^\\s*(?:<${escaped}>|${escaped}\\s*:|#{1,6}\\s+${escaped}(?=\\s|$))`, "iu").test(body)
  )
    return content;
  return `${prefix}<${label}>:\n${body}`;
}

export interface LmPlannedPlacementItem {
  item: LmRetrievalActivatedItem;
  group: LmPlacementGroupConfig | null;
  content: string;
  slotLabel: string;
  omitted: boolean;
  isInlineCardState: boolean;
  contribution: LiveLorebookProviderContribution;
}

export function planLorebookPlacement(
  activated: readonly LmRetrievalActivatedItem[],
  raw: LmPlacementSettings | undefined,
  presetOutletNames: readonly string[] = [],
): { contributions: LiveLorebookProviderContribution[]; items: LmPlannedPlacementItem[] } {
  const placement = normalizePlacementSettings(raw);
  const outlets = new Map(presetOutletNames.map((name) => [key(name), name]));
  const items = activated.map((item): LmPlannedPlacementItem => {
    const { entry } = item;
    const content = applyEntryHeading(entry.name, item.injectedContent ?? entry.content, placement.headingMode);
    const isInlineCardState = item.tier === "card";
    const contribution: LiveLorebookProviderContribution = {
      ...(isInlineCardState
        ? { id: `card-state:${entry.id}`, content }
        : { entryId: entry.id, ...(content !== entry.content ? { content } : {}) }),
      lorebookId: entry.lorebookId,
      name: entry.name,
      order: entry.order ?? 100,
      score: item.score,
      source: item.tier,
    };
    if (entry.position === 2)
      return {
        item,
        content,
        isInlineCardState,
        group: null,
        omitted: false,
        slotLabel: `@Depth ${entry.depth ?? 4}`,
        contribution: { ...contribution, position: "depth", depth: entry.depth ?? 4, role: entry.role ?? "system" },
      };
    const group = resolveEntryPlacementGroup(entry, placement);
    const outlet = outlets.get(key(group.outletName)) ?? outlets.get(key(entry.outletName ?? ""));
    const omitted = !outlet && group.slot === "outlet_only";
    return {
      item,
      content,
      group,
      omitted,
      isInlineCardState,
      slotLabel: outlet
        ? `Outlet: ${outlet}`
        : omitted
          ? "Outlet only (omitted)"
          : group.slot === "after"
            ? "After"
            : "Before",
      contribution: {
        ...contribution,
        position: outlet ? "outlet" : group.slot === "after" ? "after" : "before",
        ...(outlet ? { outletName: outlet } : {}),
        groupTag: group.wrapTag.trim() || null,
      },
    };
  });
  const buckets = new Map<string, LmPlannedPlacementItem[]>();
  for (const item of items) {
    if (!item.group || item.omitted) continue;
    const bucketKey = JSON.stringify([item.contribution.position, item.contribution.outletName, key(item.group.id)]);
    const bucket = buckets.get(bucketKey) ?? [];
    bucket.push(item);
    buckets.set(bucketKey, bucket);
  }
  const rank = (group: LmPlacementGroupConfig) => {
    const index = placement.groups.findIndex((g) => key(g.id) === key(group.id));
    return index < 0 ? placement.groups.length : index;
  };
  const ordered = [...buckets.values()].sort(
    (a, b) => rank(a[0]!.group!) - rank(b[0]!.group!) || a[0]!.group!.label.localeCompare(b[0]!.group!.label),
  );
  // One step for all bands prevents a large earlier group overlapping a later one.
  const step = Math.max(100, ...ordered.map((bucket) => bucket.length + 10));
  ordered.forEach((bucket, bandIndex) => {
    const master = bucket[0]!.group!.masterEntryId;
    if (bucket[0]!.contribution.position === "outlet") {
      const min = Math.min(...bucket.map((item) => item.contribution.order ?? 100));
      for (const item of bucket) if (item.item.entry.id === master) item.contribution.order = min - 1;
      return;
    }
    bucket.sort(
      (a, b) =>
        Number(b.item.entry.id === master) - Number(a.item.entry.id === master) ||
        (a.item.entry.order ?? 100) - (b.item.entry.order ?? 100),
    );
    bucket.forEach((item, index) => {
      item.contribution.order = (bandIndex + 1) * step + index;
    });
  });
  return { contributions: items.filter((item) => !item.omitted).map((item) => item.contribution), items };
}
