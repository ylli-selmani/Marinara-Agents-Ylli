import { useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, GripVertical } from "lucide-react";
import {
  defaultWrapTagForGroup,
  normalizePlacementSettings,
  PLACEMENT_GROUP_COLORS,
  resolveEntryPlacementGroup,
} from "../../../../shared/src/features/agents/lorebook-manager/placement.js";
import type {
  LmEntryNode,
  LmGraphNode,
  LmPlacementGroupConfig,
  LmPlacementSettings,
  LmPlacementSlot,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { LmSelect } from "./LmSelect";

const slots = [
  { value: "before", label: "Before" },
  { value: "after", label: "After" },
  { value: "outlet_only", label: "Outlet only" },
] as const;
const inputClass = "w-full rounded border border-[var(--border)] bg-[var(--background)] px-2 py-1.5 text-xs";

/** Discovered groups stay a preview until edited, so merely opening Settings never dirties it. */
export function PlacementFields({
  value,
  nodes = [],
  onChange,
}: {
  value: LmPlacementSettings;
  nodes?: readonly LmGraphNode[];
  onChange: (value: LmPlacementSettings) => void;
}) {
  const [dragged, setDragged] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [entrySearch, setEntrySearch] = useState<Record<string, string>>({});
  const entries = nodes.filter((node): node is LmEntryNode => node.nodeType === "lore");
  const placement = normalizePlacementSettings(value);
  const groups = [...placement.groups];
  for (const entry of entries) {
    const group = resolveEntryPlacementGroup(entry, { ...placement, groups });
    if (!groups.some((g) => g.id === group.id))
      groups.push({ ...group, id: group.outletName.toLowerCase(), custom: true });
  }
  const update = (id: string, patch: Partial<LmPlacementGroupConfig>) =>
    onChange({ ...placement, groups: groups.map((g) => (g.id === id ? { ...g, ...patch } : g)) });
  const move = (id: string, offset: number) => {
    const index = groups.findIndex((g) => g.id === id);
    const peers = groups.filter((g) => g.slot === groups[index]?.slot);
    const target = peers[peers.findIndex((g) => g.id === id) + offset];
    if (!target) return;
    const other = groups.findIndex((g) => g.id === target.id);
    [groups[index], groups[other]] = [groups[other]!, groups[index]!];
    onChange({ ...placement, groups });
  };
  const toggleExpanded = (id: string) =>
    setExpandedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const anyExpanded = groups.some((group) => expandedIds.has(group.id));

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1">
          <span>Entry headings</span>
          <LmSelect
            label="Entry headings"
            className={inputClass}
            value={placement.headingMode}
            options={[
              { value: "when_missing", label: "When missing" },
              { value: "always", label: "Always" },
              { value: "never", label: "Never" },
            ]}
            onChange={(headingMode) =>
              onChange({ ...placement, headingMode: headingMode as LmPlacementSettings["headingMode"] })
            }
          />
        </label>
        <label className="space-y-1">
          <span>Default slot for custom tags</span>
          <LmSelect
            label="Default slot"
            className={inputClass}
            value={placement.defaultSlot}
            options={slots.slice(0, 2)}
            onChange={(defaultSlot) => onChange({ ...placement, defaultSlot: defaultSlot as "before" | "after" })}
          />
        </label>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[var(--muted-foreground)]">
          A matching preset {"{{outlet::name}}"} takes priority. Outlet only groups wait for that outlet. Drag rows or
          use the arrows to reorder.
        </p>
        <button
          type="button"
          className="mari-chrome-control mari-chrome-control--small shrink-0"
          onClick={() => setExpandedIds(anyExpanded ? new Set() : new Set(groups.map((group) => group.id)))}
        >
          {anyExpanded ? "Collapse all" : "Expand all"}
        </button>
      </div>
      <div className="grid gap-3 xl:grid-cols-3" aria-label="Placement and order">
        {slots.map((slot) => (
          <section
            key={slot.value}
            aria-label={slot.label}
            className="min-w-0 space-y-2 rounded-lg border border-[var(--border)] p-2"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              if (dragged) update(dragged, { slot: slot.value });
              setDragged(null);
            }}
          >
            <h3 className="font-semibold">{slot.label}</h3>
            {groups
              .filter((g) => g.slot === slot.value)
              .map((group, index, peers) => {
                const matching = entries.filter(
                  (entry) => resolveEntryPlacementGroup(entry, { ...placement, groups }).id === group.id,
                );
                const manualEntries = Object.entries(placement.entryGroups ?? {}).filter(([, id]) => id === group.id);
                const autoCount = matching.filter((entry) => placement.entryGroups?.[entry.id] !== group.id).length;
                const manualCount = manualEntries.length;
                const expanded = expandedIds.has(group.id);
                const summaryTitle = `${matching.length} ${matching.length === 1 ? "entry" : "entries"} (${autoCount} by category/tag, ${manualCount} manual overrides)`;
                return (
                  <div
                    key={group.id}
                    draggable
                    onDragStart={(event) => {
                      event.dataTransfer.setData("text/plain", group.id);
                      setDragged(group.id);
                    }}
                    onDragEnd={() => setDragged(null)}
                    onDrop={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      if (dragged && dragged !== group.id) {
                        const next = groups.filter((g) => g.id !== dragged);
                        const moving = groups.find((g) => g.id === dragged);
                        if (moving) {
                          next.splice(
                            next.findIndex((g) => g.id === group.id),
                            0,
                            { ...moving, slot: slot.value },
                          );
                          onChange({ ...placement, groups: next });
                        }
                      }
                      setDragged(null);
                    }}
                    className="rounded border border-[var(--border)] bg-[var(--background)]"
                  >
                    <div className="flex items-center gap-1 px-2 py-1.5">
                      <GripVertical
                        size="0.8125rem"
                        className="shrink-0 cursor-grab text-[var(--muted-foreground)]"
                        aria-hidden="true"
                      />
                      <button
                        type="button"
                        className="shrink-0 rounded p-0.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)] disabled:opacity-35"
                        disabled={index === 0}
                        aria-label={`Move ${group.label} up`}
                        title="Move up"
                        onClick={() => move(group.id, -1)}
                      >
                        <ArrowUp size="0.75rem" />
                      </button>
                      <button
                        type="button"
                        className="shrink-0 rounded p-0.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)] disabled:opacity-35"
                        disabled={index === peers.length - 1}
                        aria-label={`Move ${group.label} down`}
                        title="Move down"
                        onClick={() => move(group.id, 1)}
                      >
                        <ArrowDown size="0.75rem" />
                      </button>
                      <button
                        type="button"
                        aria-expanded={expanded}
                        aria-label={`${expanded ? "Collapse" : "Expand"} ${group.label}`}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        onClick={() => toggleExpanded(group.id)}
                      >
                        {expanded ? (
                          <ChevronDown size="0.8125rem" className="shrink-0 text-[var(--muted-foreground)]" />
                        ) : (
                          <ChevronRight size="0.8125rem" className="shrink-0 text-[var(--muted-foreground)]" />
                        )}
                        {group.color ? (
                          <span
                            aria-hidden="true"
                            className="h-2.5 w-2.5 shrink-0 rounded-full border border-white/20"
                            style={{ background: group.color }}
                          />
                        ) : null}
                        <strong className="min-w-0 truncate">{group.label}</strong>
                      </button>
                      <span
                        className="shrink-0 rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] tabular-nums text-[var(--muted-foreground)]"
                        title={summaryTitle}
                      >
                        {matching.length}
                      </span>
                      {group.wrapTag ? (
                        <span
                          className="hidden max-w-24 truncate rounded border border-[var(--border)] px-1.5 py-0.5 font-mono text-[0.625rem] text-[var(--muted-foreground)] sm:inline"
                          title={`Wrapper: <${group.wrapTag}>…</${group.wrapTag}>`}
                        >
                          {`<${group.wrapTag}>`}
                        </span>
                      ) : null}
                    </div>
                    {expanded ? (
                      <div className="space-y-2.5 border-t border-[var(--border)] p-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-1 text-[var(--muted-foreground)]">
                          <span>{summaryTitle}</span>
                          <span className="font-mono">{`{{outlet::${group.outletName}}}`}</span>
                        </div>
                        {group.custom ? (
                          <label className="block space-y-1">
                            <span>Group label</span>
                            <input
                              className={inputClass}
                              value={group.label}
                              onChange={(event) => update(group.id, { label: event.target.value })}
                            />
                          </label>
                        ) : null}
                        <div className="space-y-1">
                          <span className="block font-medium">Graph frame color</span>
                          <p className="text-[var(--muted-foreground)]">
                            Sets the tinted background frame on the Graph. Picking a color on a built-in category also
                            displays its frame.
                          </p>
                          <div
                            className="flex flex-wrap items-center gap-1 pt-0.5"
                            role="group"
                            aria-label={`Frame color for ${group.label}`}
                          >
                            <button
                              type="button"
                              className="mari-chrome-control mari-chrome-control--small"
                              aria-pressed={!group.color}
                              onClick={() => update(group.id, { color: undefined })}
                            >
                              Auto
                            </button>
                            {PLACEMENT_GROUP_COLORS.map((color) => (
                              <button
                                key={color}
                                type="button"
                                aria-label={`${group.label} color ${color}`}
                                aria-pressed={group.color === color}
                                onClick={() => update(group.id, { color })}
                                className="h-6 w-6 rounded-full border-2"
                                style={{
                                  background: color,
                                  borderColor: group.color === color ? "var(--foreground)" : "transparent",
                                }}
                              />
                            ))}
                          </div>
                        </div>
                        <div className="space-y-1">
                          <span className="block font-medium">Manual entry overrides ({manualCount})</span>
                          <p className="text-[var(--muted-foreground)]">
                            Entries tagged for this category route here automatically. Add overrides only to pull
                            entries from other tags into this group.
                          </p>
                          <div className="flex flex-wrap gap-1">
                            {manualEntries.map(([entryId]) => (
                              <button
                                type="button"
                                key={entryId}
                                className="mari-chrome-control mari-chrome-control--small"
                                aria-label={`Remove override for ${entries.find((entry) => entry.id === entryId)?.name ?? entryId}`}
                                onClick={() => {
                                  const entryGroups = { ...placement.entryGroups };
                                  delete entryGroups[entryId];
                                  onChange(normalizePlacementSettings({ ...placement, groups, entryGroups }));
                                }}
                              >
                                {entries.find((entry) => entry.id === entryId)?.name ?? `Saved entry (${entryId})`} ×
                              </button>
                            ))}
                          </div>
                          <input
                            type="search"
                            className={inputClass}
                            aria-label={`Search entries for ${group.label}`}
                            placeholder="Search entries…"
                            value={entrySearch[group.id] ?? ""}
                            onChange={(event) =>
                              setEntrySearch((previous) => ({ ...previous, [group.id]: event.target.value }))
                            }
                          />
                          <LmSelect
                            label={`Assign entry to ${group.label}`}
                            className={inputClass}
                            value=""
                            options={[
                              { value: "", label: "+ Assign entry…" },
                              ...entries
                                .filter(
                                  (entry) =>
                                    placement.entryGroups?.[entry.id] !== group.id &&
                                    `${entry.name} ${entry.lorebookName}`
                                      .toLowerCase()
                                      .includes((entrySearch[group.id] ?? "").toLowerCase()),
                                )
                                .map((entry) => ({ value: entry.id, label: `${entry.name} · ${entry.lorebookName}` })),
                            ]}
                            onChange={(entryId) => {
                              if (entryId)
                                onChange(
                                  normalizePlacementSettings({
                                    ...placement,
                                    groups,
                                    entryGroups: { ...placement.entryGroups, [entryId]: group.id },
                                  }),
                                );
                            }}
                          />
                        </div>
                        <label className="block space-y-1">
                          <span>Move to</span>
                          <LmSelect
                            label={`Move ${group.label} to`}
                            className={inputClass}
                            value={group.slot}
                            options={slots}
                            onChange={(slot) => update(group.id, { slot: slot as LmPlacementSlot })}
                          />
                        </label>
                        <label className="block space-y-1">
                          <span>Outlet name</span>
                          <input
                            className={inputClass}
                            value={group.outletName}
                            onChange={(event) => update(group.id, { outletName: event.target.value })}
                          />
                          <span className="text-[var(--muted-foreground)]">{`{{outlet::${group.outletName}}}`}</span>
                        </label>
                        <label className="block space-y-1">
                          <span>Wrapper tag</span>
                          <input
                            className={inputClass}
                            value={group.wrapTag}
                            placeholder="e.g. characters (blank = no wrapper)"
                            onChange={(event) => update(group.id, { wrapTag: event.target.value })}
                          />
                          <span className="text-[var(--muted-foreground)]">
                            {group.wrapTag ? `<${group.wrapTag}>…</${group.wrapTag}>` : "No wrapper"}
                          </span>
                        </label>
                        <label className="block space-y-1">
                          <span>Master entry</span>
                          <LmSelect
                            label={`Master entry for ${group.label}`}
                            className={inputClass}
                            value={group.masterEntryId ?? ""}
                            options={[
                              { value: "", label: "None" },
                              ...matching.map((entry) => ({
                                value: entry.id,
                                label: `${entry.name} · ${entry.lorebookName}`,
                              })),
                              ...(group.masterEntryId && !matching.some((entry) => entry.id === group.masterEntryId)
                                ? [{ value: group.masterEntryId, label: "Saved entry (not loaded)" }]
                                : []),
                            ]}
                            onChange={(masterEntryId) => update(group.id, { masterEntryId: masterEntryId || null })}
                          />
                        </label>
                        {group.custom && placement.groups.some((g) => g.id === group.id) ? (
                          <button
                            type="button"
                            className="mari-chrome-control mari-chrome-control--small"
                            onClick={() =>
                              onChange(
                                normalizePlacementSettings({
                                  ...placement,
                                  groups: placement.groups.filter((g) => g.id !== group.id),
                                }),
                              )
                            }
                          >
                            Delete custom group
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
          </section>
        ))}
      </div>
      <button
        type="button"
        className="mari-chrome-control mari-chrome-control--small"
        onClick={() => {
          let number = 1;
          while (groups.some((g) => g.id === `custom-${number}`)) number++;
          const id = `custom-${number}`;
          onChange({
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
                custom: true,
                color: PLACEMENT_GROUP_COLORS[groups.length % PLACEMENT_GROUP_COLORS.length],
              },
            ],
          });
          setExpandedIds((previous) => new Set(previous).add(id));
        }}
      >
        + Add group
      </button>
    </div>
  );
}

export type EntryPlacement = Pick<
  LmEntryNode,
  "position" | "order" | "depth" | "role" | "outletName" | "group" | "groupWeight"
>;
export function entryPlacement(entry: EntryPlacement = {}): EntryPlacement {
  return {
    position: entry.position ?? 0,
    order: entry.order ?? 100,
    depth: entry.depth ?? 4,
    role: entry.role ?? "system",
    outletName: entry.outletName ?? "",
    group: entry.group ?? "",
    groupWeight: entry.groupWeight ?? null,
  };
}

export function EntryPlacementFields({
  value,
  onChange,
  disabled,
}: {
  value: EntryPlacement;
  onChange: (value: EntryPlacement) => void;
  disabled: boolean;
}) {
  const number = (field: "order" | "depth" | "groupWeight", label: string) => (
    <label className="space-y-1">
      <span>{label}</span>
      <input
        className={inputClass}
        disabled={disabled}
        type="number"
        min={field === "depth" ? 0 : undefined}
        value={value[field] ?? ""}
        onWheel={(event) => event.currentTarget.blur()}
        onChange={(event) => {
          const text = event.target.value;
          onChange({ ...value, [field]: text === "" ? (field === "groupWeight" ? null : undefined) : Number(text) });
        }}
      />
    </label>
  );
  return (
    <fieldset disabled={disabled} className="space-y-2 rounded border border-[var(--border)] p-3 text-xs">
      <legend className="px-1 font-medium">Placement &amp; Mutual Exclusion</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1">
          <span>Position</span>
          <LmSelect
            className={inputClass}
            disabled={disabled}
            label="Position"
            value={String(value.position ?? 0)}
            options={[
              { value: "0", label: "Before" },
              { value: "1", label: "After" },
              { value: "2", label: "@Depth" },
              { value: "7", label: "Outlet" },
            ]}
            onChange={(position) => onChange({ ...value, position: Number(position) })}
          />
        </label>
        {number("order", "Order")}
        {value.position === 2 ? (
          <>
            {number("depth", "Depth")}
            <label className="space-y-1">
              <span>Role</span>
              <LmSelect
                label="Role"
                className={inputClass}
                value={value.role ?? "system"}
                disabled={disabled}
                options={[
                  { value: "system", label: "System" },
                  { value: "user", label: "User" },
                  { value: "assistant", label: "Assistant" },
                ]}
                onChange={(role) => onChange({ ...value, role: role as EntryPlacement["role"] })}
              />
            </label>
          </>
        ) : null}
        {value.position === 7 ? (
          <label className="space-y-1">
            <span>Outlet name</span>
            <input
              className={inputClass}
              value={value.outletName ?? ""}
              onChange={(event) => onChange({ ...value, outletName: event.target.value })}
            />
          </label>
        ) : null}
        <label className="space-y-1">
          <span>Mutex group</span>
          <input
            className={inputClass}
            value={value.group ?? ""}
            onChange={(event) => onChange({ ...value, group: event.target.value })}
          />
        </label>
        {number("groupWeight", "Group weight")}
      </div>
      <p className="text-[var(--muted-foreground)]">
        Only one entry per mutex group activates. Higher weight wins (blank = 100); at equal weight, non-constant
        entries beat constants, then score and order decide.
      </p>
    </fieldset>
  );
}
