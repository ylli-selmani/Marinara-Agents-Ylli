import { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight, FileText, Plus, RotateCcw, Trash2, X } from "lucide-react";
import {
  CATEGORY_ICON_KEYS,
  categoryMatchedTags,
  DEFAULT_PLACEMENT_GROUPS,
  defaultWrapTagForGroup,
  normalizeGroupTags,
  normalizePlacementSettings,
  PLACEMENT_GROUP_COLORS,
  resolveEntryPlacementGroup,
} from "../../../../shared/src/features/agents/lorebook-manager/placement.js";
import {
  ENTITY_FAMILIES,
  type EntityFamily,
  type LmEntryNode,
  type LmGraphNode,
  type LmPlacementGroupConfig,
  type LmPlacementSettings,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  cardStateFields,
  normalizeSheetOverrides,
  sheetFields,
  type LmSheetOverrides,
} from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
import {
  CATEGORY_COLOR_SWATCHES,
  categoryColorHex,
  categoryIconComponent,
  DEFAULT_FAMILY_COLOR_HEX,
  DEFAULT_FAMILY_ICON_KEY,
} from "./category-icons";

const inputClass =
  "mari-chrome-field h-8 w-full rounded border border-[var(--border)] bg-[var(--background)] px-2 text-xs disabled:opacity-60";

const slotLabelText = (slot: LmPlacementGroupConfig["slot"]) =>
  slot === "after" ? "After" : slot === "outlet_only" ? "Outlet only" : "Before";

export function CategoriesFields({
  placement: rawPlacement,
  sheets,
  nodes = [],
  disabled,
  focusCategoryId,
  onChangePlacement,
  onChangeSheets,
}: {
  placement: LmPlacementSettings;
  sheets: LmSheetOverrides;
  nodes?: readonly LmGraphNode[];
  disabled?: boolean;
  focusCategoryId?: string | null;
  onChangePlacement: (next: LmPlacementSettings) => void;
  onChangeSheets: (next: LmSheetOverrides) => void;
}) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() =>
    focusCategoryId ? new Set([focusCategoryId]) : new Set(),
  );
  const [tagDrafts, setTagDrafts] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!focusCategoryId) return;
    setExpandedIds((previous) => {
      if (previous.has(focusCategoryId)) return previous;
      const next = new Set(previous);
      next.add(focusCategoryId);
      return next;
    });
  }, [focusCategoryId]);

  const placement = normalizePlacementSettings(rawPlacement);
  const normalizedSheets = normalizeSheetOverrides(sheets);
  const entries = nodes.filter((node): node is LmEntryNode => node.nodeType === "lore");
  const groups = [...placement.groups];

  const updateGroup = (id: string, patch: Partial<LmPlacementGroupConfig>) =>
    onChangePlacement({
      ...placement,
      groups: groups.map((group) => (group.id === id ? { ...group, ...patch } : group)),
    });

  const addTagsToGroup = (group: LmPlacementGroupConfig, raw: string) => {
    const incoming = normalizeGroupTags(raw);
    if (incoming.length === 0) return;
    const isBuiltin = ENTITY_FAMILIES.includes(group.id as EntityFamily);
    const existingTags = group.tags ?? (group.custom ? categoryMatchedTags(group) : []);
    const merged = normalizeGroupTags([...existingTags, ...incoming]).filter((tag) => !isBuiltin || tag !== group.id);
    updateGroup(group.id, { tags: isBuiltin ? (merged.length > 0 ? merged : undefined) : merged });
    setTagDrafts((previous) => ({ ...previous, [group.id]: "" }));
  };

  const removeTagFromGroup = (group: LmPlacementGroupConfig, tagToRemove: string) => {
    const isBuiltin = ENTITY_FAMILIES.includes(group.id as EntityFamily);
    const baseTags = group.tags ?? (group.custom ? categoryMatchedTags(group) : []);
    const remaining = baseTags.filter((tag) => tag.trim().toLowerCase() !== tagToRemove.trim().toLowerCase());
    updateGroup(group.id, { tags: isBuiltin ? (remaining.length > 0 ? remaining : undefined) : remaining });
  };

  const toggleExpanded = (id: string) =>
    setExpandedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const anyExpanded = groups.some((group) => expandedIds.has(group.id));

  const addCustomCategory = () => {
    let number = 1;
    while (groups.some((g) => g.id === `custom-${number}`)) number++;
    const id = `custom-${number}`;
    const color = PLACEMENT_GROUP_COLORS[groups.length % PLACEMENT_GROUP_COLORS.length];
    onChangePlacement({
      ...placement,
      groups: [
        ...groups,
        {
          id,
          label: `Custom ${number}`,
          slot: placement.defaultSlot,
          outletName: id,
          wrapTag: defaultWrapTagForGroup(id, id),
          masterEntryId: null,
          tags: [id],
          custom: true,
          showFrame: true,
          color,
        },
      ],
    });
    setExpandedIds((previous) => new Set(previous).add(id));
  };

  const resetCategories = () => {
    const defaultsById = new Map(DEFAULT_PLACEMENT_GROUPS.map((group) => [group.id, group]));
    const nextGroups = placement.groups
      .filter((group) => !group.custom)
      .map((group) => {
        const def = defaultsById.get(group.id);
        if (!def) return group;
        const nextGroup: LmPlacementGroupConfig = {
          id: def.id,
          label: def.label,
          slot: group.slot,
          wrapTag: def.wrapTag,
          outletName: def.outletName,
          masterEntryId: group.masterEntryId,
        };
        return nextGroup;
      });
    onChangePlacement(normalizePlacementSettings({ ...placement, groups: nextGroups }));
    onChangeSheets({});
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-2xl text-[var(--muted-foreground)]">
          Customize how categories appear on the Graph, their XML wrappers, outlets, and sheet fields. Built-in
          categories keep their internal tag for automatic routing; custom categories can be added or removed anytime.
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={addCustomCategory}
            className="mari-chrome-control mari-chrome-control--small"
          >
            <Plus aria-hidden="true" size="0.75rem" />
            Add category
          </button>
          <button
            type="button"
            onClick={() => setExpandedIds(anyExpanded ? new Set() : new Set(groups.map((group) => group.id)))}
            className="mari-chrome-control mari-chrome-control--small"
          >
            {anyExpanded ? "Collapse all" : "Expand all"}
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={resetCategories}
            className="mari-chrome-control mari-chrome-control--small text-[var(--muted-foreground)]"
          >
            <RotateCcw aria-hidden="true" size="0.75rem" />
            Reset categories
          </button>
        </div>
      </div>

      <div className="space-y-2" aria-label="Categories list">
        {groups.map((group) => {
          const isBuiltin = ENTITY_FAMILIES.includes(group.id as EntityFamily);
          const fallbackFamily: EntityFamily = isBuiltin ? (group.id as EntityFamily) : "lore";
          const expanded = expandedIds.has(group.id);
          const Icon = categoryIconComponent(group.icon, fallbackFamily);
          const color = categoryColorHex(group, fallbackFamily);
          const matching =
            entries.length > 0
              ? entries.filter((entry) => resolveEntryPlacementGroup(entry, { ...placement, groups }).id === group.id)
              : [];
          const sheetKey = group.id.trim().toLowerCase();
          const isLore = sheetKey === "lore";
          const currentFields = isLore ? [] : sheetFields(sheetKey, sheets);
          const hasCustomSheet = !isLore && normalizedSheets[sheetKey] !== undefined;
          const showFrameChecked = group.showFrame ?? Boolean(group.custom || group.id.startsWith("outlet:"));
          const matchedTags = categoryMatchedTags(group);
          const extraMatchedTags = isBuiltin ? matchedTags.filter((tag) => tag !== group.id) : matchedTags;
          const tagDraft = tagDrafts[group.id] ?? "";

          return (
            <div key={group.id} className="rounded-lg border border-[var(--border)] bg-[var(--background)]">
              <div className="flex items-center gap-2 px-2.5 py-2">
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-label={`${expanded ? "Collapse" : "Expand"} category ${group.label}`}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  onClick={() => toggleExpanded(group.id)}
                >
                  {expanded ? (
                    <ChevronDown size="0.875rem" className="shrink-0 text-[var(--muted-foreground)]" />
                  ) : (
                    <ChevronRight size="0.875rem" className="shrink-0 text-[var(--muted-foreground)]" />
                  )}
                  <Icon aria-hidden="true" size="0.875rem" className="shrink-0" style={{ color }} />
                  <strong className="min-w-0 truncate">{group.label}</strong>
                  <span className="hidden rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)] sm:inline">
                    {isBuiltin
                      ? `tag:${group.id}${extraMatchedTags.length ? ` +${extraMatchedTags.length}` : ""}`
                      : group.custom
                        ? `Custom${matchedTags.length ? ` · ${matchedTags.slice(0, 2).join(", ")}${matchedTags.length > 2 ? ` +${matchedTags.length - 2}` : ""}` : ""}`
                        : group.id}
                  </span>
                </button>
                <span className="hidden shrink-0 rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)] sm:inline">
                  {slotLabelText(group.slot)}
                </span>
                {group.wrapTag ? (
                  <span
                    className="hidden max-w-28 shrink-0 truncate rounded border border-[var(--border)] px-1.5 py-0.5 font-mono text-[0.625rem] text-[var(--muted-foreground)] md:inline"
                    title={`Wrapper: <${group.wrapTag}>…</${group.wrapTag}>`}
                  >
                    {`<${group.wrapTag}>`}
                  </span>
                ) : null}
                {entries.length > 0 ? (
                  <span
                    className="w-9 shrink-0 rounded border border-[var(--border)] px-1 py-0.5 text-center text-[0.625rem] tabular-nums text-[var(--muted-foreground)]"
                    title={`${matching.length} matching ${matching.length === 1 ? "entry" : "entries"}`}
                  >
                    {matching.length}
                  </span>
                ) : null}
              </div>

              {expanded ? (
                <div className="space-y-3 border-t border-[var(--border)] p-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block space-y-1">
                      <span className="font-medium">Display name</span>
                      <input
                        className={inputClass}
                        disabled={disabled}
                        value={group.label}
                        onChange={(event) => updateGroup(group.id, { label: event.target.value })}
                      />
                      <span className="block text-[0.6875rem] text-[var(--muted-foreground)]">
                        {isBuiltin
                          ? `Internal tag: "${group.id}" stays fixed so existing entries auto-route cleanly.`
                          : "Shown on Graph pills, category tabs, and entry menus."}
                      </span>
                    </label>
                    <div className="space-y-1">
                      <span className="block font-medium">Graph frame visibility</span>
                      <label className="flex items-center gap-2 rounded border border-[var(--border)] px-2.5 py-2">
                        <input
                          type="checkbox"
                          disabled={disabled}
                          checked={showFrameChecked}
                          onChange={(event) => updateGroup(group.id, { showFrame: event.target.checked })}
                        />
                        <span>Show tinted background frame on Graph</span>
                      </label>
                      <span className="block text-[0.6875rem] text-[var(--muted-foreground)]">
                        Default is off for built-in categories and on for custom groups.
                      </span>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <span className="block font-medium">Icon</span>
                    <div
                      className="flex flex-wrap items-center gap-1"
                      role="group"
                      aria-label={`Icon for ${group.label}`}
                    >
                      <button
                        type="button"
                        disabled={disabled}
                        className="mari-chrome-control mari-chrome-control--small"
                        aria-pressed={!group.icon}
                        onClick={() => updateGroup(group.id, { icon: undefined })}
                      >
                        Auto
                      </button>
                      {CATEGORY_ICON_KEYS.map((iconKey) => {
                        const CandidateIcon = categoryIconComponent(iconKey, fallbackFamily);
                        const selectedIcon =
                          group.icon === iconKey ||
                          (!group.icon && isBuiltin && DEFAULT_FAMILY_ICON_KEY[fallbackFamily] === iconKey);
                        return (
                          <button
                            key={iconKey}
                            type="button"
                            disabled={disabled}
                            aria-label={`${group.label} icon ${iconKey}`}
                            aria-pressed={Boolean(selectedIcon)}
                            onClick={() => updateGroup(group.id, { icon: iconKey })}
                            className="flex h-7 w-7 items-center justify-center rounded border border-[var(--border)] transition-colors hover:bg-[var(--accent)]"
                            style={{
                              borderColor: group.icon === iconKey ? "var(--foreground)" : undefined,
                              background: group.icon === iconKey ? "var(--accent)" : undefined,
                            }}
                          >
                            <CandidateIcon aria-hidden="true" size="0.875rem" style={{ color }} />
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <span className="block font-medium">Category color</span>
                    <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
                      Colors Graph nodes, category filter pills, and the group frame when shown.
                    </p>
                    <div
                      className="flex flex-wrap items-center gap-1.5 pt-0.5"
                      role="group"
                      aria-label={`Color for ${group.label}`}
                    >
                      <button
                        type="button"
                        disabled={disabled}
                        className="mari-chrome-control mari-chrome-control--small"
                        aria-pressed={!group.color}
                        onClick={() => updateGroup(group.id, { color: undefined })}
                      >
                        Default
                      </button>
                      {CATEGORY_COLOR_SWATCHES.map((swatch) => (
                        <button
                          key={swatch}
                          type="button"
                          disabled={disabled}
                          aria-label={`${group.label} color ${swatch}`}
                          aria-pressed={
                            group.color === swatch ||
                            (!group.color && isBuiltin && DEFAULT_FAMILY_COLOR_HEX[fallbackFamily] === swatch)
                          }
                          onClick={() => updateGroup(group.id, { color: swatch })}
                          className="h-6 w-6 rounded-full border-2"
                          style={{
                            background: swatch,
                            borderColor: group.color === swatch ? "var(--foreground)" : "transparent",
                          }}
                        />
                      ))}
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block space-y-1">
                      <span className="font-medium">Outlet name</span>
                      <input
                        className={inputClass}
                        disabled={disabled}
                        value={group.outletName}
                        onChange={(event) => updateGroup(group.id, { outletName: event.target.value })}
                      />
                      <span className="block font-mono text-[0.6875rem] text-[var(--muted-foreground)]">
                        {`{{outlet::${group.outletName}}}`}
                      </span>
                    </label>
                    <label className="block space-y-1">
                      <span className="font-medium">XML wrapper tag</span>
                      <input
                        className={inputClass}
                        disabled={disabled}
                        value={group.wrapTag}
                        placeholder="e.g. characters (blank = no wrapper)"
                        onChange={(event) => updateGroup(group.id, { wrapTag: event.target.value })}
                      />
                      <span className="block text-[0.6875rem] text-[var(--muted-foreground)]">
                        {group.wrapTag ? `<${group.wrapTag}>…</${group.wrapTag}>` : "No wrapper"}
                      </span>
                    </label>
                  </div>

                  <div className="space-y-1.5">
                    <span className="block font-medium">Matched tags</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isBuiltin ? (
                        <span className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--accent)]/40 px-2 py-0.5 font-mono text-[0.6875rem]">
                          {group.id}
                          <span className="text-[0.625rem] text-[var(--muted-foreground)]">built-in</span>
                        </span>
                      ) : null}
                      {extraMatchedTags.map((tag) => (
                        <span
                          key={tag}
                          className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-2 py-0.5 font-mono text-[0.6875rem]"
                        >
                          <span>{tag}</span>
                          <button
                            type="button"
                            disabled={disabled}
                            aria-label={`Remove matched tag ${tag} from ${group.label}`}
                            onClick={() => removeTagFromGroup(group, tag)}
                            className="text-[var(--muted-foreground)] hover:text-[var(--foreground)] disabled:opacity-50"
                          >
                            <X size="0.7rem" />
                          </button>
                        </span>
                      ))}
                      {!isBuiltin && extraMatchedTags.length === 0 ? (
                        <span className="text-[0.6875rem] text-[var(--muted-foreground)]">
                          No matched tags yet (manual overrides only).
                        </span>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <input
                        aria-label={`Add matched tag for ${group.label}`}
                        className="mari-chrome-field h-8 min-w-[11rem] flex-1 rounded border border-[var(--border)] bg-[var(--background)] px-2 text-xs disabled:opacity-60 sm:max-w-xs"
                        disabled={disabled}
                        placeholder="Add tag (e.g. event, lore)…"
                        value={tagDraft}
                        onChange={(event) => {
                          const next = event.target.value;
                          if (next.includes(",")) {
                            addTagsToGroup(group, next);
                          } else {
                            setTagDrafts((previous) => ({ ...previous, [group.id]: next }));
                          }
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            addTagsToGroup(group, tagDraft);
                          }
                        }}
                      />
                      <button
                        type="button"
                        disabled={disabled || !tagDraft.trim()}
                        onClick={() => addTagsToGroup(group, tagDraft)}
                        className="mari-chrome-control mari-chrome-control--small"
                      >
                        <Plus aria-hidden="true" size="0.75rem" />
                        Add
                      </button>
                    </div>
                    <span className="block text-[0.6875rem] text-[var(--muted-foreground)]">
                      Entries with any of these tags automatically route into this category. Unclaimed tags fall back to
                      Lore.
                    </span>
                  </div>

                  {isLore ? (
                    <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
                      Lore entries stay free text (no structured sheet lines).
                    </p>
                  ) : (
                    <div className="space-y-1.5 border-t border-[var(--border)] pt-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <label htmlFor={`lm-cat-sheet-${group.id}`} className="font-medium">
                          Sheet fields
                        </label>
                        {hasCustomSheet ? (
                          <span className="inline-flex items-center gap-1 rounded-lg bg-amber-400/10 px-2 py-0.5 text-[0.625rem] font-medium text-amber-400">
                            <FileText aria-hidden="true" size="0.625rem" /> Custom
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-400/10 px-2 py-0.5 text-[0.625rem] font-medium text-emerald-400">
                            <Check aria-hidden="true" size="0.625rem" /> Using default
                          </span>
                        )}
                        <div className="flex-1" />
                        {sheets[sheetKey] !== undefined ? (
                          <button
                            type="button"
                            disabled={disabled}
                            onClick={() => {
                              const next = { ...sheets };
                              delete next[sheetKey];
                              onChangeSheets(next);
                            }}
                            className="mari-chrome-control mari-chrome-control--small text-[var(--muted-foreground)]"
                          >
                            <RotateCcw aria-hidden="true" size="0.625rem" />
                            Reset fields
                          </button>
                        ) : null}
                      </div>
                      <textarea
                        id={`lm-cat-sheet-${group.id}`}
                        rows={isBuiltin ? 7 : 5}
                        disabled={disabled}
                        value={currentFields.join("\n")}
                        placeholder="One field per line (leave blank for free text)"
                        onChange={(event) => onChangeSheets({ ...sheets, [sheetKey]: event.target.value.split("\n") })}
                        className="mari-chrome-field w-full rounded px-2.5 py-1.5 text-sm md:text-xs"
                      />
                      <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
                        One field per line. Used for template fills and Loresmith sheet updates.
                      </p>

                      {sheetKey === "character" ? (
                        <div className="space-y-1.5 pt-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <label htmlFor="lm-sheet-card-state" className="font-medium">
                              Sent while the card is active
                            </label>
                            {normalizedSheets.cardState !== undefined ? (
                              <span className="inline-flex items-center gap-1 rounded-lg bg-amber-400/10 px-2 py-0.5 text-[0.625rem] font-medium text-amber-400">
                                <FileText aria-hidden="true" size="0.625rem" /> Custom
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-400/10 px-2 py-0.5 text-[0.625rem] font-medium text-emerald-400">
                                <Check aria-hidden="true" size="0.625rem" /> Using default
                              </span>
                            )}
                            <div className="flex-1" />
                            {sheets.cardState !== undefined ? (
                              <button
                                type="button"
                                disabled={disabled}
                                onClick={() => {
                                  const next = { ...sheets };
                                  delete next.cardState;
                                  onChangeSheets(next);
                                }}
                                className="mari-chrome-control mari-chrome-control--small text-[var(--muted-foreground)]"
                              >
                                <RotateCcw aria-hidden="true" size="0.625rem" />
                                Reset fields
                              </button>
                            ) : null}
                          </div>
                          <textarea
                            id="lm-sheet-card-state"
                            rows={5}
                            disabled={disabled}
                            value={cardStateFields(sheets).join("\n")}
                            onChange={(event) =>
                              onChangeSheets({ ...sheets, cardState: event.target.value.split("\n") })
                            }
                            className="mari-chrome-field w-full rounded px-2.5 py-1.5 text-sm md:text-xs"
                          />
                          <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
                            A card&apos;s linked lore entry is sent whole when the character is only mentioned. While
                            the card is active, only these lines ride along with it; the card holds the rest.
                          </p>
                        </div>
                      ) : null}
                    </div>
                  )}

                  {group.custom && placement.groups.some((candidate) => candidate.id === group.id) ? (
                    <div className="border-t border-[var(--border)] pt-2">
                      <button
                        type="button"
                        disabled={disabled}
                        className="mari-chrome-control mari-chrome-control--small text-[var(--destructive)]"
                        onClick={() => {
                          onChangePlacement(
                            normalizePlacementSettings({
                              ...placement,
                              groups: placement.groups.filter((candidate) => candidate.id !== group.id),
                            }),
                          );
                          if (sheets[sheetKey] !== undefined) {
                            const nextSheets = { ...sheets };
                            delete nextSheets[sheetKey];
                            onChangeSheets(nextSheets);
                          }
                        }}
                      >
                        <Trash2 aria-hidden="true" size="0.75rem" />
                        Delete category
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
