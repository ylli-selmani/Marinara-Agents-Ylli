import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Copy, Loader2, Save } from "lucide-react";
import { toast } from "sonner";
import {
  normalizeLoresmithOverride,
  normalizeRecallOverrides,
  normalizeWorldSettings,
  resolveCompendiumSettings,
} from "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js";
import type {
  LmCompendium,
  LmGraphNode,
  LmLoresmithOverride,
  LmRecallSettings,
  LmSettings,
  LmWorldSettings,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { LmSelect } from "./LmSelect";
import { LoresmithOverrideFields } from "./AgentFields";
import { CategoriesFields } from "./CategoriesFields";
import { PlacementFields } from "./PlacementFields";
import { RecallFields, type RecallKey } from "./RecallFields";
import { useCompactViewport } from "./useCompactViewport";
import { useFillHeight } from "./useFillHeight";
import { fetchCompendiums } from "./api";
import { ForbiddenNames } from "./ForbiddenNames";
import { confirmWithHostOrBrowser } from "./host-components";

export type CompendiumSettingsTab = "recall" | "categories" | "placement" | "loresmith" | "simulate";

export interface CompendiumSettingsPanelProps {
  simulatePanel?: ReactNode;
  compendium: LmCompendium;
  compendiums: readonly LmCompendium[];
  defaults: LmSettings;
  nodes?: readonly LmGraphNode[];
  onSave: (
    overrides: {
      recall: Partial<LmRecallSettings>;
      loresmith: LmLoresmithOverride;
      world: LmWorldSettings | null;
    },
    expectedRevision: number,
  ) => Promise<LmCompendium>;
  onDirtyChange?: (dirty: boolean) => void;
  initialTab?: CompendiumSettingsTab;
  onTabChange?: (tab: CompendiumSettingsTab) => void;
}

const TABS: ReadonlyArray<{ id: CompendiumSettingsTab; label: string }> = [
  { id: "recall", label: "Recall" },
  { id: "categories", label: "Categories" },
  { id: "placement", label: "Placement" },
  { id: "loresmith", label: "Loresmith" },
];

const inputClass =
  "mari-chrome-field h-11 w-full min-w-0 rounded border border-[var(--border)] bg-[var(--background)] px-2 text-base sm:h-8 sm:text-xs disabled:opacity-60";

/** Key order is not meaningful in these documents, so compare them in a stable order. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .flatMap((key) => {
          const nested = canonicalize((value as Record<string, unknown>)[key]);
          return nested === undefined ? [] : [[key, nested]];
        }),
    );
  }
  return value;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));

const recallOf = (compendium: LmCompendium): Partial<LmRecallSettings> =>
  normalizeRecallOverrides(compendium.overrides?.recall);

const loresmithOf = (compendium: LmCompendium): LmLoresmithOverride =>
  normalizeLoresmithOverride(compendium.overrides?.loresmith);

const worldOf = (compendium: LmCompendium): LmWorldSettings | null =>
  compendium.overrides?.world ? normalizeWorldSettings(compendium.overrides.world) : null;

/** A deep, normalized snapshot, so editing it never reaches the shared defaults. */
const snapshotDefaults = (defaults: LmSettings): LmWorldSettings =>
  normalizeWorldSettings({ placement: defaults.placement, sheets: defaults.sheets });

/**
 * A category/placement/template schema holds no entry memberships: copied groups keep their look and routing tags,
 * but never the source Compendium's entry overrides or lead entries.
 */
function copiedWorld(resolved: LmSettings): LmWorldSettings {
  const placement = { ...resolved.placement };
  delete placement.entryGroups;
  placement.groups = placement.groups.map((group) => ({ ...group, masterEntryId: null }));
  return normalizeWorldSettings({ placement, sheets: resolved.sheets });
}

/**
 * Full-page settings for one Compendium. Recall and Loresmith keep their per-field inheritance; categories,
 * placement and sheet templates share one snapshot that follows the global defaults until customized. One Save
 * commits the whole page against the revision this draft started from.
 */
export function CompendiumSettingsPanel({
  simulatePanel,
  compendium,
  compendiums,
  defaults,
  nodes,
  onSave,
  onDirtyChange,
  initialTab,
  onTabChange,
}: CompendiumSettingsPanelProps) {
  const compact = useCompactViewport();
  const fillRef = useFillHeight<HTMLElement>({ enabled: !compact });
  const [activeTab, setActiveTab] = useState<CompendiumSettingsTab>(initialTab ?? "recall");
  const [focusCategoryId, setFocusCategoryId] = useState<string | null>(null);
  const [source, setSource] = useState<LmCompendium>(compendium);
  const [recallDraft, setRecallDraft] = useState<Partial<LmRecallSettings>>(() => recallOf(compendium));
  const [loresmithDraft, setLoresmithDraft] = useState<LmLoresmithOverride>(() => loresmithOf(compendium));
  const [worldDraft, setWorldDraft] = useState<LmWorldSettings | null>(() => worldOf(compendium));
  const [copySourceId, setCopySourceId] = useState("");
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const tabs = [...TABS, ...(simulatePanel ? [{ id: "simulate" as const, label: "Simulate" }] : [])];
  const tabRefs = useRef<Partial<Record<CompendiumSettingsTab, HTMLButtonElement | null>>>({});
  useEffect(() => onTabChange?.(activeTab), [activeTab, onTabChange]);
  // A save that resolves after the parent switched Compendiums must not write the old result into the new page.
  const currentCompendiumIdRef = useRef(compendium.id);
  currentCompendiumIdRef.current = compendium.id;

  // Never compare a draft against another Compendium's baseline during the one render before the reset effect.
  const sameCompendium = compendium.id === source.id;
  const recallDirty = sameCompendium && !sameJson(normalizeRecallOverrides(recallDraft), recallOf(source));
  const loresmithDirty = sameCompendium && !sameJson(normalizeLoresmithOverride(loresmithDraft), loresmithOf(source));
  const worldDirty = sameCompendium && !sameJson(worldDraft, worldOf(source));
  const dirty = recallDirty || loresmithDirty || worldDirty;
  const tabDirty: Record<CompendiumSettingsTab, boolean> = {
    recall: recallDirty,
    categories: worldDirty,
    placement: worldDirty,
    loresmith: loresmithDirty,
    simulate: false,
  };

  const resolved = useMemo(() => {
    const settings = resolveCompendiumSettings(defaults, {
      recall: recallDraft,
      loresmith: loresmithDraft,
      ...(worldDraft ? { world: worldDraft } : {}),
    });
    // Keep unfinished textarea lines while editing; normalization belongs to Save.
    return worldDraft ? { ...settings, placement: worldDraft.placement, sheets: worldDraft.sheets } : settings;
  }, [defaults, loresmithDraft, recallDraft, worldDraft]);
  const overriddenRecallKeys = useMemo(
    () => new Set(Object.keys(normalizeRecallOverrides(recallDraft)) as RecallKey[]),
    [recallDraft],
  );

  const copyOptions = useMemo(
    () => [
      { value: "", label: "Choose a Compendium…" },
      ...compendiums
        .filter((candidate) => candidate.id !== compendium.id)
        .map((candidate) => ({
          value: candidate.id,
          label: candidate.name,
        })),
    ],
    [compendium.id, compendiums],
  );
  const copySource =
    compendiums.find((candidate) => candidate.id === copySourceId && candidate.id !== compendium.id) ?? null;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  useEffect(() => {
    if (compendium.id !== source.id) {
      setSource(compendium);
      setRecallDraft(recallOf(compendium));
      setLoresmithDraft(loresmithOf(compendium));
      setWorldDraft(worldOf(compendium));
      setCopySourceId("");
      setFocusCategoryId(null);
      setActiveTab(initialTab ?? "recall");
      setJustSaved(false);
      setSaveFailed(false);
      return;
    }
    // While edited, the draft keeps its old baseline revision on purpose: the server's CAS reports the conflict.
    if (compendium.revision > source.revision && !dirty) {
      setSource(compendium);
      setRecallDraft(recallOf(compendium));
      setLoresmithDraft(loresmithOf(compendium));
      setWorldDraft(worldOf(compendium));
      setJustSaved(false);
    }
  }, [compendium, dirty, initialTab, source.id, source.revision]);

  const save = async () => {
    if (!dirty || saving) return;
    const saveCompendiumId = source.id;
    setSaving(true);
    try {
      const saved = await onSave(
        {
          recall: normalizeRecallOverrides(recallDraft),
          loresmith: normalizeLoresmithOverride(loresmithDraft),
          world: worldDraft ? normalizeWorldSettings(worldDraft) : null,
        },
        source.revision,
      );
      if (currentCompendiumIdRef.current !== saveCompendiumId) return;
      setSource(saved);
      setRecallDraft(recallOf(saved));
      setLoresmithDraft(loresmithOf(saved));
      setWorldDraft(worldOf(saved));
      setJustSaved(true);
      setSaveFailed(false);
    } catch (error) {
      if (currentCompendiumIdRef.current !== saveCompendiumId) return;
      setSaveFailed(true);
      toast.error(error instanceof Error ? error.message : "Could not save the Compendium settings");
    } finally {
      setSaving(false);
    }
  };

  const reloadSaved = async () => {
    const reloadCompendiumId = source.id;
    const confirmed = await confirmWithHostOrBrowser({
      title: "Reload saved settings?",
      message: "Discard your unsaved changes and load this Compendium's latest saved settings?",
      confirmLabel: "Reload settings",
    });
    if (!confirmed || currentCompendiumIdRef.current !== reloadCompendiumId) return;
    setSaving(true);
    try {
      const saved = (await fetchCompendiums()).find((item) => item.id === reloadCompendiumId);
      if (currentCompendiumIdRef.current !== reloadCompendiumId) return;
      if (!saved) throw new Error("This Compendium is no longer available");
      setSource(saved);
      setRecallDraft(recallOf(saved));
      setLoresmithDraft(loresmithOf(saved));
      setWorldDraft(worldOf(saved));
      setSaveFailed(false);
      setJustSaved(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not reload the Compendium settings");
    } finally {
      setSaving(false);
    }
  };

  const updateWorld = (next: (previous: LmWorldSettings | null) => LmWorldSettings) => {
    setWorldDraft((previous) => next(previous));
    setJustSaved(false);
  };

  const customizeWorld = () => {
    setWorldDraft(snapshotDefaults(defaults));
    setJustSaved(false);
  };

  const useGlobalDefaults = () => {
    setWorldDraft(null);
    setJustSaved(false);
  };

  const copyConfiguration = () => {
    if (!copySource || saving) return;
    setWorldDraft(copiedWorld(resolveCompendiumSettings(defaults, copySource.overrides)));
    setJustSaved(false);
    toast.success(`Copied ${copySource.name}'s category, placement and template configuration`);
  };

  const stateWord = dirty ? "Unsaved changes" : justSaved ? "Saved" : "No changes";

  return (
    <section
      aria-labelledby="lm-compendium-settings-title"
      aria-busy={saving}
      data-lm-surface="compendium-settings"
      data-lm-compendium-id={compendium.id}
      className="min-w-0 max-w-full space-y-3 pr-1 text-sm sm:text-xs"
      ref={fillRef}
      style={compact ? undefined : { overflowY: "auto" }}
    >
      <div
        className={`flex flex-wrap items-center justify-between gap-2 py-1 ${dirty ? "sticky top-0 z-10 bg-[var(--background)]/95 backdrop-blur-sm" : ""}`}
      >
        <h2
          id="lm-compendium-settings-title"
          className="min-w-[10rem] flex-1 truncate text-sm font-semibold"
          title={`Settings for ${compendium.name}`}
        >
          Settings for <span className="text-[var(--primary)]">{compendium.name}</span>
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {saveFailed ? (
            <button
              type="button"
              disabled={saving}
              onClick={() => void reloadSaved()}
              className="mari-chrome-control mari-chrome-control--small min-h-11 sm:min-h-0"
              style={compact ? { minHeight: 44 } : undefined}
            >
              Reload saved settings
            </button>
          ) : null}
          <span
            role="status"
            data-lm-save-state={dirty ? "dirty" : justSaved ? "saved" : "clean"}
            className={`text-xs font-semibold ${dirty ? "text-[var(--primary)]" : "text-[var(--muted-foreground)]"}`}
          >
            {stateWord}
          </span>
          <button
            type="button"
            disabled={!dirty || saving}
            onClick={() => void save()}
            className="mari-chrome-control mari-chrome-control--small min-h-11 sm:min-h-0 font-medium aria-disabled:opacity-50"
            style={compact ? { minHeight: 44 } : undefined}
          >
            {saving ? (
              <Loader2 aria-hidden="true" size="0.75rem" className="animate-spin" />
            ) : (
              <Save aria-hidden="true" size="0.75rem" />
            )}
            Save settings
          </button>
        </div>
      </div>

      <div
        role="tablist"
        aria-label="Compendium settings sections"
        className="flex w-full max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-lg border border-[var(--border)] p-0.5 sm:w-fit sm:flex-wrap"
      >
        {tabs.map((item, index) => (
          <button
            key={item.id}
            ref={(element) => {
              tabRefs.current[item.id] = element;
            }}
            id={`lm-compendium-settings-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={activeTab === item.id}
            aria-pressed={activeTab === item.id}
            aria-controls={`lm-compendium-settings-panel-${item.id}`}
            tabIndex={activeTab === item.id ? 0 : -1}
            onKeyDown={(event) => {
              let nextIndex: number;
              if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
              else if (event.key === "ArrowLeft") nextIndex = (index + tabs.length - 1) % tabs.length;
              else if (event.key === "Home") nextIndex = 0;
              else if (event.key === "End") nextIndex = tabs.length - 1;
              else return;
              event.preventDefault();
              const next = tabs[nextIndex]!;
              setActiveTab(next.id);
              tabRefs.current[next.id]?.focus();
            }}
            onClick={() => setActiveTab(item.id)}
            className="mari-chrome-control mari-chrome-control--small min-h-11 sm:min-h-0 shrink-0 whitespace-nowrap"
            style={compact ? { minHeight: 44 } : undefined}
          >
            {item.label}
            {tabDirty[item.id] ? (
              <>
                <span aria-hidden="true" className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-[var(--primary)]" />
                <span className="sr-only"> (unsaved changes)</span>
              </>
            ) : null}
          </button>
        ))}
      </div>

      {activeTab === "categories" || activeTab === "placement" ? (
        <div
          data-lm-world-state={worldDraft ? "custom" : "default"}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--background)]/30 px-3 py-2"
        >
          <p className="min-w-0 flex-1 text-[var(--muted-foreground)]">
            {worldDraft ? (
              <>
                <strong className="text-[var(--foreground)]">Customized for {compendium.name}.</strong> Changes to
                default categories, placement and templates no longer reach this Compendium.
              </>
            ) : (
              <>
                <strong className="text-[var(--foreground)]">Follows world defaults for {compendium.name}.</strong>{" "}
                Editing a category, template or placement field snapshots the current defaults for this Compendium.
              </>
            )}
          </p>
          <button
            type="button"
            disabled={saving}
            onClick={worldDraft ? useGlobalDefaults : customizeWorld}
            className="mari-chrome-control mari-chrome-control--small min-h-11 sm:min-h-0 shrink-0"
            style={compact ? { minHeight: 44 } : undefined}
          >
            {worldDraft ? "Use world defaults" : "Customize"}
          </button>
        </div>
      ) : null}

      <div
        id="lm-compendium-settings-panel-categories"
        role="tabpanel"
        aria-labelledby="lm-compendium-settings-tab-categories"
        hidden={activeTab !== "categories"}
        className="min-w-0 rounded-lg border border-[var(--border)] bg-[var(--background)]/30 p-3"
      >
        <div className="space-y-3">
          <div className="space-y-2 rounded-lg border border-[var(--border)] bg-[var(--background)]/30 p-3">
            <div className="min-w-0">
              <span className="block font-medium">Copy configuration</span>
              <p className="text-xs text-[var(--muted-foreground)] sm:text-[0.6875rem]">
                Copies categories, placement and sheet templates. Keeps this Compendium&apos;s books, cast and other
                settings. Entry-specific placement and lead entries are not copied.
              </p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <label className="min-w-0 flex-1 space-y-1">
                <span className="text-[var(--muted-foreground)]">Copy from</span>
                <LmSelect
                  label="Compendium to copy from"
                  className={`${inputClass} max-w-full`}
                  value={copySourceId}
                  options={copyOptions}
                  onChange={setCopySourceId}
                  disabled={saving || copyOptions.length <= 1}
                />
              </label>
              <button
                type="button"
                disabled={!copySource || saving}
                onClick={copyConfiguration}
                className="mari-chrome-control mari-chrome-control--small min-h-11 sm:min-h-0 shrink-0 self-start sm:self-auto"
                style={compact ? { minHeight: 44 } : undefined}
              >
                <Copy aria-hidden="true" size="0.75rem" />
                Copy configuration
              </button>
            </div>
          </div>

          <CategoriesFields
            key={`categories-${compendium.id}`}
            placement={resolved.placement}
            sheets={resolved.sheets}
            nodes={nodes}
            disabled={saving}
            focusCategoryId={focusCategoryId}
            onChangePlacement={(placement) => {
              updateWorld((previous) =>
                previous ? { placement, sheets: previous.sheets } : { placement, sheets: defaults.sheets },
              );
            }}
            onChangeSheets={(sheets) => {
              updateWorld((previous) =>
                previous ? { placement: previous.placement, sheets } : { placement: defaults.placement, sheets },
              );
            }}
          />
        </div>
      </div>

      <div
        id="lm-compendium-settings-panel-placement"
        role="tabpanel"
        aria-labelledby="lm-compendium-settings-tab-placement"
        hidden={activeTab !== "placement"}
        className="min-w-0"
      >
        <fieldset disabled={saving} className="min-w-0">
          <PlacementFields
            key={`placement-${compendium.id}`}
            value={resolved.placement}
            nodes={nodes}
            onChange={(placement) => {
              updateWorld((previous) =>
                previous ? { placement, sheets: previous.sheets } : { placement, sheets: defaults.sheets },
              );
            }}
            onOpenCategory={(categoryId) => {
              setFocusCategoryId(categoryId);
              setActiveTab("categories");
            }}
          />
        </fieldset>
      </div>

      <div
        id="lm-compendium-settings-panel-recall"
        role="tabpanel"
        aria-labelledby="lm-compendium-settings-tab-recall"
        hidden={activeTab !== "recall"}
        className="min-w-0 rounded-lg border border-[var(--border)] bg-[var(--background)]/30 p-3"
      >
        <p className="mb-2 text-[var(--muted-foreground)]">
          Fields marked Default follow the world Recall defaults. Change one to set this Compendium&apos;s own; the
          defaults are never edited here.
        </p>
        <RecallFields
          value={resolved.recall}
          disabled={saving}
          onChange={(key, value) => {
            setRecallDraft((previous) => ({ ...previous, [key]: value }));
            setJustSaved(false);
          }}
          inherit={{
            defaults: defaults.recall,
            overridden: overriddenRecallKeys,
            onUseDefault: (key) => {
              setRecallDraft((previous) => {
                const next = { ...previous };
                delete next[key];
                return next;
              });
              setJustSaved(false);
            },
          }}
        />
      </div>

      {activeTab === "simulate" ? (
        <div
          role="tabpanel"
          aria-labelledby="lm-compendium-settings-tab-simulate"
          id="lm-compendium-settings-panel-simulate"
        >
          <p className="text-sm text-[var(--muted-foreground)]">
            Simulation uses saved settings. Save changes above before testing them.
          </p>
          {simulatePanel}
        </div>
      ) : null}
      <div
        id="lm-compendium-settings-panel-loresmith"
        role="tabpanel"
        aria-labelledby="lm-compendium-settings-tab-loresmith"
        hidden={activeTab !== "loresmith"}
        className="min-w-0 rounded-lg border border-[var(--border)] bg-[var(--background)]/30 p-3"
      >
        <p className="mb-2 text-[var(--muted-foreground)]">
          Whether Loresmith reads this Compendium&apos;s chats, and how often. The connection and model follow the Agent
          settings.
        </p>
        <LoresmithOverrideFields
          defaults={defaults.loresmith}
          overrides={loresmithDraft}
          onChange={(next) => {
            setLoresmithDraft(next);
            setJustSaved(false);
          }}
          disabled={saving}
        />
        <ForbiddenNames compendiumId={compendium.id} enabled={activeTab === "loresmith"} />
      </div>
    </section>
  );
}
