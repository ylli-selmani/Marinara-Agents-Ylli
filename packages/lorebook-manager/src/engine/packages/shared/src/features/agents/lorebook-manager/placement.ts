import { ENTITY_FAMILIES, type EntityFamily } from "./schema.js";
import type {
  LiveLorebookProviderContribution,
  LmEntryHeadingMode,
  LmEntryNode,
  LmGraphNode,
  LmPlacementGroupConfig,
  LmPlacementSettings,
  LmRetrievalActivatedItem,
} from "./schema.js";

export const DEFAULT_FAMILY_WRAP_TAGS: Record<EntityFamily, string> = {
  character: "characters",
  location: "locations",
  faction: "factions",
  item: "items",
  creature: "creatures",
  species: "species",
  ability: "abilities",
  quest: "quests",
  lore: "lore",
};

const key = (value: string) => value.trim().toLowerCase();

export function normalizeGroupTags(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (typeof part !== "string") continue;
    for (const piece of part.split(",")) {
      const normalized = key(piece);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      tags.push(normalized);
    }
  }
  return tags;
}

export function categoryMatchedTags(group: LmPlacementGroupConfig): string[] {
  const isBuiltin = ENTITY_FAMILIES.includes(group.id as EntityFamily);
  if (isBuiltin) {
    const base = key(group.id);
    return [base, ...(group.tags ?? []).map(key).filter((tag) => tag && tag !== base)];
  }
  if (group.tags !== undefined) return group.tags.map(key).filter(Boolean);
  const legacyTag = key(group.outletName || group.id);
  return legacyTag ? [legacyTag] : [];
}

export function defaultWrapTagForGroup(id: string, outletName?: string): string {
  const familyTag = DEFAULT_FAMILY_WRAP_TAGS[key(id) as EntityFamily];
  if (familyTag) return familyTag;
  const source = (outletName || id)
    .trim()
    .replace(/^(?:outlet|tag):/iu, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return source;
}

export const DEFAULT_PLACEMENT_GROUPS: LmPlacementGroupConfig[] = ENTITY_FAMILIES.map((id) => ({
  id,
  label: id[0]!.toUpperCase() + id.slice(1),
  slot: "before",
  wrapTag: DEFAULT_FAMILY_WRAP_TAGS[id],
  outletName: id,
  masterEntryId: null,
}));
export const DEFAULT_PLACEMENT_SETTINGS: LmPlacementSettings = {
  headingMode: "when_missing",
  defaultSlot: "before",
  groups: DEFAULT_PLACEMENT_GROUPS,
};

export const PLACEMENT_GROUP_COLORS = [
  "#d97706",
  "#10b981",
  "#0ea5e9",
  "#8b5cf6",
  "#f43f5e",
  "#14b8a6",
  "#ea580c",
  "#64748b",
];

export const CATEGORY_ICON_KEYS = [
  "user",
  "users",
  "map-pin",
  "shield",
  "package",
  "ghost",
  "dna",
  "zap",
  "compass",
  "book-open",
  "heart",
  "crown",
  "flame",
  "star",
  "key",
  "scroll-text",
  "sparkles",
  "clock",
  "landmark",
  "swords",
  "feather",
  "tag",
  "folder",
  "layers",
] as const;
const CATEGORY_ICON_SET = new Set<string>(CATEGORY_ICON_KEYS);

export function placementGroupColor(group: LmPlacementGroupConfig, index: number): string {
  return group.color && /^#[0-9a-f]{6}$/iu.test(group.color)
    ? group.color
    : PLACEMENT_GROUP_COLORS[
        ((index % PLACEMENT_GROUP_COLORS.length) + PLACEMENT_GROUP_COLORS.length) % PLACEMENT_GROUP_COLORS.length
      ]!;
}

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
    const outletName = text(item.outletName, id);
    const wrapTag =
      typeof item.wrapTag === "string"
        ? item.wrapTag.trim()
        : (builtin?.wrapTag ?? defaultWrapTagForGroup(id, outletName));
    let tags: string[] | undefined;
    if (builtin) {
      const extra = normalizeGroupTags(item.tags).filter((tag) => tag !== builtin.id);
      if (extra.length > 0) tags = extra;
    } else if (Array.isArray(item.tags) || typeof item.tags === "string") {
      tags = normalizeGroupTags(item.tags);
    } else {
      const legacyTag = key(outletName || id);
      tags = legacyTag ? [legacyTag] : [];
    }
    groups.push({
      id: builtin?.id ?? id,
      label: text(item.label, builtin?.label ?? id),
      slot: item.slot === "after" || item.slot === "outlet_only" ? item.slot : "before",
      wrapTag,
      outletName,
      masterEntryId: text(item.masterEntryId) || null,
      ...(tags !== undefined ? { tags } : {}),
      ...(!builtin ? { custom: true } : {}),
      ...(/^#[0-9a-f]{6}$/iu.test(text(item.color)) ? { color: text(item.color) } : {}),
      ...(CATEGORY_ICON_SET.has(text(item.icon)) ? { icon: text(item.icon) } : {}),
      ...(typeof item.showFrame === "boolean" ? { showFrame: item.showFrame } : {}),
    });
  }
  for (const group of DEFAULT_PLACEMENT_GROUPS) if (!seen.has(group.id)) groups.push({ ...group });
  const groupIds = new Map(groups.map((group) => [key(group.id), group.id]));
  const entryGroups = Object.fromEntries(
    Object.entries(
      value.entryGroups && typeof value.entryGroups === "object" && !Array.isArray(value.entryGroups)
        ? value.entryGroups
        : {},
    ).flatMap(([entryId, target]) => {
      const groupId = groupIds.get(key(text(target)));
      return entryId.trim() && groupId ? [[entryId.trim(), groupId]] : [];
    }),
  );
  return {
    headingMode: value.headingMode === "always" || value.headingMode === "never" ? value.headingMode : "when_missing",
    defaultSlot: value.defaultSlot === "after" ? "after" : "before",
    groups,
    ...(Object.keys(entryGroups).length ? { entryGroups } : {}),
  };
}

/** A category that lists `tag` among its own tags; these win over a family's or outlet's implied tag. */
function explicitTagOwner(groups: readonly LmPlacementGroupConfig[], tag: string): LmPlacementGroupConfig | undefined {
  return groups.find((group) => (group.tags ?? []).some((candidate) => key(candidate) === tag));
}

/** The category an entry tagged only `tag` lands in, as `resolveEntryPlacementGroup` decides it from tags. */
export function placementGroupForTag(
  groups: readonly LmPlacementGroupConfig[],
  tag: string,
): LmPlacementGroupConfig | undefined {
  const wanted = key(tag);
  if (!wanted) return undefined;
  return explicitTagOwner(groups, wanted) ?? groups.find((group) => categoryMatchedTags(group).includes(wanted));
}

export function resolveEntryPlacementGroup(entry: LmEntryNode, placement: LmPlacementSettings): LmPlacementGroupConfig {
  const assignedId = placement.entryGroups?.[entry.id];
  const assigned =
    typeof assignedId === "string" && placement.groups.find((group) => key(group.id) === key(assignedId));
  if (assigned) return assigned;
  const outlet = entry.outletName?.trim() ?? "";
  const explicit =
    outlet && placement.groups.find((group) => key(group.outletName) === key(outlet) || key(group.id) === key(outlet));
  if (explicit) return explicit;
  const implicit = (id: string, label: string): LmPlacementGroupConfig => ({
    id,
    label,
    outletName: label,
    slot: placement.defaultSlot,
    wrapTag: defaultWrapTagForGroup(id, label),
    masterEntryId: null,
    custom: true,
  });
  if (entry.position === 7 && outlet) return implicit(`outlet:${key(outlet)}`, outlet);
  const entryTags = entry.tag.split(",").map(key).filter(Boolean);
  if (entryTags.length > 0) {
    for (const tag of entryTags) {
      const explicitMatch = explicitTagOwner(placement.groups, tag);
      if (explicitMatch) return explicitMatch;
    }
    for (const tag of entryTags) {
      const groupMatch = placement.groups.find((group) => categoryMatchedTags(group).includes(tag));
      if (groupMatch) return groupMatch;
    }
  }
  return (
    placement.groups.find((group) => key(group.id) === entry.family) ??
    placement.groups.find((group) => key(group.id) === "lore") ??
    implicit(entry.family, entry.family)
  );
}

export function remapPlacementEntryId(
  raw: LmPlacementSettings | undefined,
  oldEntryId: string,
  newEntryId: string,
): LmPlacementSettings | null {
  const from = oldEntryId.trim();
  const to = newEntryId.trim();
  if (!from || !to || from === to) return null;
  const placement = normalizePlacementSettings(raw);
  const hadGroup = Boolean(placement.entryGroups?.[from]);
  const hadMaster = placement.groups.some((group) => group.masterEntryId === from);
  if (!hadGroup && !hadMaster) return null;
  const nextEntryGroups = { ...placement.entryGroups };
  if (hadGroup) {
    nextEntryGroups[to] = nextEntryGroups[from]!;
    delete nextEntryGroups[from];
  }
  return normalizePlacementSettings({
    ...placement,
    groups: placement.groups.map((group) => (group.masterEntryId === from ? { ...group, masterEntryId: to } : group)),
    entryGroups: nextEntryGroups,
  });
}

export function isPlacementGroupFramed(
  group: LmPlacementGroupConfig,
  _placement: LmPlacementSettings,
  _assignedMemberCount = 0,
): boolean {
  if (typeof group.showFrame === "boolean") return group.showFrame;
  return group.custom === true || group.id.startsWith("outlet:");
}

export function computeGroupFrames<Node extends LmGraphNode>(
  nodes: readonly Node[],
  positions: ReadonlyMap<string, { x: number; y: number }>,
  placement: LmPlacementSettings,
  options: {
    radiusOf: (node: Node) => number;
    seats?: ReadonlyMap<string, string>;
    labelWidthEstimate?: number;
  },
) {
  const buckets = new Map<
    string,
    { group: LmPlacementGroupConfig; nodes: Node[]; refs: Set<string>; explicitCount: number }
  >();
  const nodesByRef = new Map(nodes.map((node) => [node.ref, node]));
  for (const node of nodes) {
    if (node.nodeType !== "lore") continue;
    const ref = options.seats?.get(node.ref) ?? node.ref;
    const point = positions.get(ref);
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    const group = resolveEntryPlacementGroup(node, placement);
    const bucket = buckets.get(group.id) ?? { group, nodes: [], refs: new Set<string>(), explicitCount: 0 };
    bucket.nodes.push(node);
    bucket.refs.add(ref);
    if (typeof placement.entryGroups?.[node.id] === "string" && key(placement.entryGroups[node.id]!) === key(group.id))
      bucket.explicitCount++;
    buckets.set(group.id, bucket);
  }
  return [...buckets.values()]
    .filter(({ group, explicitCount }) => isPlacementGroupFramed(group, placement, explicitCount))
    .map(({ group, nodes: members, refs, explicitCount }, index) => {
      let left = Infinity,
        top = Infinity,
        right = -Infinity,
        bottom = -Infinity;
      for (const node of members) {
        const ref = options.seats?.get(node.ref) ?? node.ref;
        const point = positions.get(ref)!;
        const radius = options.radiusOf(nodesByRef.get(ref) ?? node);
        left = Math.min(left, point.x - radius - Math.max(28, (options.labelWidthEstimate ?? 0) / 2));
        right = Math.max(right, point.x + radius + Math.max(28, (options.labelWidthEstimate ?? 0) / 2));
        top = Math.min(top, point.y - radius - 40);
        bottom = Math.max(bottom, point.y + radius + 26);
      }
      const outletLabel = group.outletName ? `{{outlet::${group.outletName}}}` : "";
      const slotLabel = group.slot === "outlet_only" ? "Outlet only" : group.slot === "after" ? "After" : "Before";
      const metadata = [outletLabel, slotLabel, String(members.length)].filter(Boolean).join(" · ");
      const width = Math.max(140, right - left, group.label.length * 7 + 24, metadata.length * 6 + 24);
      const configuredIndex = placement.groups.findIndex((candidate) => candidate.id === group.id);
      return {
        group,
        color: placementGroupColor(group, configuredIndex < 0 ? placement.groups.length + index : configuredIndex),
        x: left,
        y: top,
        width,
        height: bottom - top,
        memberRefs: [...refs],
        memberCount: members.length,
        explicitCount,
        slotLabel,
        outletLabel,
      };
    });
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
    const assigned = placement.entryGroups?.[entry.id] === group.id;
    const outlet =
      outlets.get(key(group.outletName)) ?? (assigned ? undefined : outlets.get(key(entry.outletName ?? "")));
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
