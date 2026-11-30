import { CategoriesFields } from "./CategoriesFields";
import { PlacementFields } from "./PlacementFields";
import { useCompactViewport } from "./useCompactViewport";
import { normalizePlacementSettings } from "../../../../shared/src/features/agents/lorebook-manager/placement.js";
import type {
  LmGraphNode,
  LmPlacementSettings,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  normalizeSheetOverrides,
  type LmSheetOverrides,
} from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Eraser, Loader2, RotateCcw, Save, Sparkles } from "lucide-react";
import {
  diffRecallSettings,
  defaultSettings,
  normalizeLoresmithSettings,
  normalizeScribeSettings,
  normalizeRecallSettings,
} from "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js";
import {
  LM_PROMPT_KEYS,
  normalizePromptOverrides,
} from "../../../../shared/src/features/agents/lorebook-manager/prompts.js";
import type {
  LmLoresmithSettings,
  LmCompendium,
  LmScribeSettings,
  LmPromptOverrides,
  LmRecallSettings,
  LmSettings,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { LoresmithFields, ScribeWeaverFields } from "./AgentFields";
import { useFillHeight } from "./useFillHeight";
import {
  clearLiveRunsApi,
  fetchSettings,
  indexSemanticApi,
  lmQueryKeys,
  resetSettingsApi,
  saveSettingsApi,
} from "./api";
import { confirmWithHostOrBrowser } from "./host-components";
import { PromptFields } from "./PromptFields";
import { RecallFields } from "./RecallFields";

export type SettingsTab =
  "recall" | "categories" | "placement" | "loresmith" | "scribe" | "prompts" | "simulate" | "troubleshooting";

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface SettingsPanelProps {
  section?: "agent" | "world" | "all";
  onDirtyChange?: (dirty: boolean) => void;
  compendiums: readonly LmCompendium[];
  nodes?: readonly LmGraphNode[];
  tab?: SettingsTab;
  onTabChange?: (tab: SettingsTab) => void;
  simulatePanel?: ReactNode;
}

/**
 * The settings hub, after Long-Term Memory's Memory Settings: the defaults every Compendium uses unless it sets its
 * own, one Save for the whole page (Recall, Loresmith and Scribe & Weaver together), and the maintenance actions.
 */
export function SettingsPanel({
  section = "all",
  onDirtyChange,
  nodes,
  compendiums,
  tab: controlledTab,
  onTabChange,
  simulatePanel,
}: SettingsPanelProps) {
  const compact = useCompactViewport();
  const fillRef = useFillHeight<HTMLElement>({ enabled: !compact });
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({ queryKey: lmQueryKeys.settings, queryFn: fetchSettings });
  const saved = settingsQuery.data ?? null;
  const [baseline, setBaseline] = useState<LmSettings | null>(null);
  const [internalTab, setInternalTab] = useState<SettingsTab>("recall");
  const [focusCategoryId, setFocusCategoryId] = useState<string | null>(null);
  const requestedTab = controlledTab ?? internalTab;
  const setTab = (next: SettingsTab) => {
    setInternalTab(next);
    onTabChange?.(next);
  };
  const allTabs: Array<{ id: SettingsTab; label: string }> = [
    { id: "recall", label: "Recall" },
    { id: "categories", label: "Categories" },
    { id: "placement", label: "Placement" },
    { id: "loresmith", label: "Loresmith" },
    { id: "scribe", label: "Scribe & Weaver" },
    { id: "prompts", label: "Prompts" },
    ...(simulatePanel ? [{ id: "simulate" as const, label: "Simulate" }] : []),
    { id: "troubleshooting", label: "Troubleshooting" },
  ];
  const worldEnabled = section !== "agent";
  const agentEnabled = section !== "world";
  const tabs = allTabs.filter(
    ({ id }) =>
      id === "loresmith" || (["scribe", "prompts", "troubleshooting"].includes(id) ? agentEnabled : worldEnabled),
  );
  const activeTab = tabs.some(({ id }) => id === requestedTab) ? requestedTab : tabs[0]!.id;
  const tabRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({});
  const loresmithFields = (value: LmLoresmithSettings): Partial<LmLoresmithSettings> =>
    section === "agent"
      ? {
          readBehind: value.readBehind,
          connectionId: value.connectionId,
          maxTokens: value.maxTokens,
          temperature: value.temperature,
        }
      : section === "world"
        ? { mode: value.mode, everyNTurns: value.everyNTurns }
        : value;
  const [draft, setDraft] = useState<LmRecallSettings | null>(null);
  const [loresmithDraft, setLoresmithDraft] = useState<LmLoresmithSettings | null>(null);
  const [scribeDraft, setScribeDraft] = useState<LmScribeSettings | null>(null);
  const [promptsDraft, setPromptsDraft] = useState<LmPromptOverrides | null>(null);
  const [sheetsDraft, setSheetsDraft] = useState<LmSheetOverrides | null>(null);
  const [placementDraft, setPlacementDraft] = useState<LmPlacementSettings | null>(null);
  const [busy, setBusy] = useState<"save" | "reset" | "index" | "clear" | null>(null);
  const [justSaved, setJustSaved] = useState(false);

  const recallDirty =
    worldEnabled && Boolean(baseline && draft && Object.keys(diffRecallSettings(baseline.recall, draft)).length > 0);
  const loresmithDirty = Boolean(
    baseline && loresmithDraft && !sameJson(loresmithFields(baseline.loresmith), loresmithFields(loresmithDraft)),
  );
  const scribeDirty = agentEnabled && Boolean(baseline && scribeDraft && !sameJson(baseline.scribe, scribeDraft));
  const promptsDirty = Boolean(
    agentEnabled &&
    baseline &&
    promptsDraft &&
    !sameJson(normalizePromptOverrides(baseline.prompts), normalizePromptOverrides(promptsDraft)),
  );
  const sheetsDirty = Boolean(
    worldEnabled &&
    baseline &&
    sheetsDraft &&
    !sameJson(normalizeSheetOverrides(baseline.sheets), normalizeSheetOverrides(sheetsDraft)),
  );
  const placementDirty = Boolean(
    worldEnabled &&
    baseline &&
    placementDraft &&
    !sameJson(normalizePlacementSettings(baseline.placement), normalizePlacementSettings(placementDraft)),
  );
  const dirty = placementDirty || recallDirty || loresmithDirty || scribeDirty || promptsDirty || sheetsDirty;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const tabDirty: Record<SettingsTab, boolean> = {
    categories: placementDirty || sheetsDirty,
    placement: placementDirty,
    recall: recallDirty,
    loresmith: loresmithDirty,
    scribe: scribeDirty,
    prompts: promptsDirty,
    simulate: false,
    troubleshooting: false,
  };
  // Follow the server while nothing is edited (first load, a save, a reset, a refetch).
  useEffect(() => {
    if (saved && !dirty) {
      setBaseline(saved);
      setDraft(saved.recall);
      setLoresmithDraft(saved.loresmith);
      setScribeDraft(saved.scribe);
      setPromptsDraft(saved.prompts);
      setSheetsDraft(saved.sheets);
      setPlacementDraft(normalizePlacementSettings(saved.placement));
    }
  }, [saved, dirty]);

  const customCount = useMemo(
    () => compendiums.filter((compendium) => Object.keys(compendium.overrides ?? {}).length > 0).length,
    [compendiums],
  );
  const compendiumBookIds = useMemo(
    () => [...new Set(compendiums.flatMap((compendium) => compendium.lorebookIds))],
    [compendiums],
  );

  const applySaved = (next: LmSettings) => {
    setBaseline(next);
    queryClient.setQueryData(lmQueryKeys.settings, next);
    setDraft(next.recall);
    setLoresmithDraft(next.loresmith);
    setScribeDraft(next.scribe);
    setPromptsDraft(next.prompts);
    setSheetsDraft(next.sheets);
    setPlacementDraft(normalizePlacementSettings(next.placement));
    // Every Compendium that follows a default now resolves to the new value.
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.compendiums });
  };

  const save = async () => {
    if (!saved || !draft || !dirty || busy) return;
    setBusy("save");
    try {
      applySaved(
        await saveSettingsApi({
          ...(recallDirty ? { recall: normalizeRecallSettings(draft) } : {}),
          ...(loresmithDirty && loresmithDraft
            ? { loresmith: loresmithFields(normalizeLoresmithSettings(loresmithDraft)) }
            : {}),
          ...(scribeDirty && scribeDraft ? { scribe: normalizeScribeSettings(scribeDraft) } : {}),
          // Every prompt, so one put back to its built-in text is cleared on the server too.
          ...(promptsDirty && promptsDraft
            ? {
                prompts: Object.fromEntries(
                  LM_PROMPT_KEYS.map((key) => [key, normalizePromptOverrides(promptsDraft)[key] ?? null]),
                ),
              }
            : {}),
          ...(sheetsDirty && sheetsDraft ? { sheets: normalizeSheetOverrides(sheetsDraft) } : {}),
          ...(placementDirty && placementDraft ? { placement: normalizePlacementSettings(placementDraft) } : {}),
          expectedRevision: baseline?.revision ?? saved.revision,
        }),
      );
      setJustSaved(true);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save the settings");
    } finally {
      setBusy(null);
    }
  };

  const reset = async () => {
    if (!saved || busy) return;
    const confirmed = await confirmWithHostOrBrowser({
      title:
        section === "agent"
          ? "Reset agent settings?"
          : section === "world"
            ? "Reset world defaults?"
            : "Reset to defaults?",
      message:
        section === "agent"
          ? "Resets shared Loresmith generation settings, Scribe & Weaver and edited prompts. World defaults and Compendium settings stay as they are."
          : section === "world"
            ? "Resets Recall, categories, placement, templates and default Loresmith behavior. Agent settings and customized Compendiums stay as they are."
            : "Every setting on this page goes back to how Lorebook Manager ships, edited prompts too. Compendiums keep what they set themselves.",
      confirmLabel: "Reset",
      variant: "destructive",
    });
    if (!confirmed) return;
    setBusy("reset");
    try {
      const defaults = defaultSettings();
      const expectedRevision = baseline?.revision ?? saved.revision;
      applySaved(
        section === "all"
          ? await resetSettingsApi(expectedRevision)
          : await saveSettingsApi({
              ...(section === "world"
                ? { recall: defaults.recall, placement: defaults.placement, sheets: defaults.sheets }
                : {
                    scribe: defaults.scribe,
                    prompts: Object.fromEntries(LM_PROMPT_KEYS.map((key) => [key, null])),
                  }),
              loresmith: loresmithFields(defaults.loresmith),
              expectedRevision,
            }),
      );
      setJustSaved(false);
      toast.success("Settings are back to the defaults");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not reset the settings");
    } finally {
      setBusy(null);
    }
  };

  const vectorizeAll = async () => {
    if (busy || compendiumBookIds.length === 0) return;
    setBusy("index");
    try {
      const status = await indexSemanticApi(compendiumBookIds);
      if (status.failed > 0) toast.error(`${status.failed} entries could not be vectorized. Check the server log.`);
      else
        toast.success(
          status.embedded > 0 ? `Vectorized ${status.embedded} entries` : "Every entry is already vectorized",
        );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not vectorize the lorebooks");
    } finally {
      setBusy(null);
    }
  };

  const clearActivity = async () => {
    if (busy) return;
    const confirmed = await confirmWithHostOrBrowser({
      title: "Clear Activity?",
      message: "Forgets the recorded turns of every chat. Lorebooks, Compendiums and settings stay as they are.",
      confirmLabel: "Clear",
      variant: "destructive",
    });
    if (!confirmed) return;
    setBusy("clear");
    try {
      const cleared = await clearLiveRunsApi();
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.runs });
      toast.success(
        cleared > 0
          ? `Cleared the Activity of ${cleared} chat${cleared === 1 ? "" : "s"}`
          : "Activity was already empty",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not clear Activity");
    } finally {
      setBusy(null);
    }
  };

  if (settingsQuery.error) {
    return (
      <div role="alert" className="rounded-lg border border-[var(--destructive)]/40 p-4 text-sm">
        {settingsQuery.error instanceof Error ? settingsQuery.error.message : "Could not load the settings"}
      </div>
    );
  }
  if (!saved || !draft || !loresmithDraft || !scribeDraft || !promptsDraft || !sheetsDraft || !placementDraft) {
    return (
      <div className="flex items-center gap-2 p-4 text-xs text-[var(--muted-foreground)]">
        <Loader2 aria-hidden="true" size="0.875rem" className="animate-spin" />
        Loading settings…
      </div>
    );
  }

  const stateWord = dirty ? "Unsaved changes" : justSaved ? "Saved" : "No changes";

  return (
    <section
      aria-labelledby="lm-settings-title"
      data-lm-surface="settings"
      className="space-y-3 pr-1 text-sm sm:text-xs"
      ref={fillRef}
      style={compact ? undefined : { overflowY: "auto" }}
    >
      <div
        className={`flex flex-wrap items-center justify-between gap-2 py-1 ${dirty ? "sticky top-0 z-10 bg-[var(--background)]/95 backdrop-blur-sm" : ""}`}
      >
        <h2 id="lm-settings-title" className="text-sm font-semibold">
          {section === "agent" ? "Agent settings" : section === "world" ? "World defaults" : "Settings"}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {/* One save model for the page, as in Memory Settings: the state word, Save always there, Discard once edited. */}
          <span
            role="status"
            data-lm-save-state={dirty ? "dirty" : justSaved ? "saved" : "clean"}
            className={`text-xs font-semibold ${dirty ? "text-[var(--primary)]" : "text-[var(--muted-foreground)]"}`}
          >
            {stateWord}
          </span>
          <button
            type="button"
            aria-disabled={!dirty || busy !== null}
            onClick={() => void save()}
            className="mari-chrome-control mari-chrome-control--small min-h-11 font-medium aria-disabled:opacity-50 sm:min-h-0"
            style={compact ? { minHeight: 44 } : undefined}
          >
            {busy === "save" ? (
              <Loader2 aria-hidden="true" size="0.75rem" className="animate-spin" />
            ) : (
              <Save aria-hidden="true" size="0.75rem" />
            )}
            Save settings
          </button>
          {dirty ? (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => {
                setDraft(saved.recall);
                setLoresmithDraft(saved.loresmith);
                setScribeDraft(saved.scribe);
                setPromptsDraft(saved.prompts);
                setSheetsDraft(saved.sheets);
                setPlacementDraft(normalizePlacementSettings(saved.placement));
                setJustSaved(false);
              }}
              className="mari-chrome-control mari-chrome-control--small text-[var(--destructive)]"
            >
              Discard changes
            </button>
          ) : null}
        </div>
      </div>

      <div
        role="tablist"
        aria-label="Settings sections"
        className="flex w-full max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-lg border border-[var(--border)] p-0.5 sm:w-fit sm:flex-wrap"
      >
        {tabs.map((item, index) => (
          <button
            key={item.id}
            ref={(element) => {
              tabRefs.current[item.id] = element;
            }}
            id={`lm-settings-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={activeTab === item.id}
            aria-pressed={activeTab === item.id}
            aria-controls={`lm-settings-panel-${item.id}`}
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
              setTab(next.id);
              tabRefs.current[next.id]?.focus();
            }}
            onClick={() => setTab(item.id)}
            className="mari-chrome-control mari-chrome-control--small min-h-11 shrink-0 whitespace-nowrap sm:min-h-0"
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

      <p data-lm-settings-reassurance hidden={activeTab === "simulate"} className="text-[var(--muted-foreground)]">
        {section === "agent" ? (
          "Shared by every Compendium. World-specific behavior is in World settings."
        ) : (
          <>
            Used by every Compendium unless it sets its own
            {customCount === 1
              ? " (1 Compendium sets some of its own; edit it in that Compendium)"
              : customCount > 1
                ? ` (${customCount} Compendiums set some of their own; edit them in each Compendium)`
                : ""}
            .
          </>
        )}{" "}
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void reset()}
          className="inline-flex min-h-11 items-center underline hover:text-[var(--foreground)] sm:min-h-8"
        >
          {section === "agent"
            ? "Reset agent settings"
            : section === "world"
              ? "Reset world defaults"
              : "Reset to defaults"}
        </button>
      </p>

      <div
        id="lm-settings-panel-categories"
        role="tabpanel"
        aria-labelledby="lm-settings-tab-categories"
        hidden={activeTab !== "categories"}
        className="rounded-lg border border-[var(--border)] bg-[var(--background)]/30 p-3"
      >
        <CategoriesFields
          placement={placementDraft}
          sheets={sheetsDraft}
          nodes={nodes}
          disabled={busy !== null}
          focusCategoryId={focusCategoryId}
          onChangePlacement={(value) => {
            setPlacementDraft(value);
            setJustSaved(false);
          }}
          onChangeSheets={(next) => {
            setSheetsDraft(next);
            setJustSaved(false);
          }}
        />
      </div>

      <div
        id="lm-settings-panel-placement"
        role="tabpanel"
        aria-labelledby="lm-settings-tab-placement"
        hidden={activeTab !== "placement"}
      >
        <fieldset disabled={busy !== null}>
          <PlacementFields
            value={placementDraft}
            nodes={nodes}
            onChange={(value) => {
              setPlacementDraft(value);
              setJustSaved(false);
            }}
            onOpenCategory={(categoryId) => {
              setFocusCategoryId(categoryId);
              setTab("categories");
            }}
          />
        </fieldset>
      </div>

      <div
        id="lm-settings-panel-recall"
        role="tabpanel"
        aria-labelledby="lm-settings-tab-recall"
        hidden={activeTab !== "recall"}
        className="rounded-lg border border-[var(--border)] bg-[var(--background)]/30 p-3"
      >
        <RecallFields
          value={draft}
          disabled={busy !== null}
          onChange={(key, value) => {
            setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
            setJustSaved(false);
          }}
        />
      </div>

      <div
        id="lm-settings-panel-loresmith"
        role="tabpanel"
        aria-labelledby="lm-settings-tab-loresmith"
        hidden={activeTab !== "loresmith"}
        className="rounded-lg border border-[var(--border)] bg-[var(--background)]/30 p-3"
      >
        <LoresmithFields
          section={section}
          value={loresmithDraft}
          disabled={busy !== null}
          onChange={(key, value) => {
            setLoresmithDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
            setJustSaved(false);
          }}
        />
      </div>

      <div
        id="lm-settings-panel-scribe"
        role="tabpanel"
        aria-labelledby="lm-settings-tab-scribe"
        hidden={activeTab !== "scribe"}
        className="rounded-lg border border-[var(--border)] bg-[var(--background)]/30 p-3"
      >
        <ScribeWeaverFields
          value={scribeDraft}
          disabled={busy !== null}
          onChange={(key, value) => {
            setScribeDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
            setJustSaved(false);
          }}
        />
      </div>

      <div
        id="lm-settings-panel-prompts"
        role="tabpanel"
        aria-labelledby="lm-settings-tab-prompts"
        hidden={activeTab !== "prompts"}
        className="rounded-lg border border-[var(--border)] bg-[var(--background)]/30 p-3"
      >
        <PromptFields
          value={promptsDraft}
          disabled={busy !== null}
          onChange={(next) => {
            setPromptsDraft(next);
            setJustSaved(false);
          }}
        />
      </div>

      {simulatePanel ? (
        <div
          id="lm-settings-panel-simulate"
          role="tabpanel"
          aria-labelledby="lm-settings-tab-simulate"
          hidden={activeTab !== "simulate"}
        >
          {activeTab === "simulate" ? simulatePanel : null}
        </div>
      ) : null}

      <div
        id="lm-settings-panel-troubleshooting"
        role="tabpanel"
        aria-labelledby="lm-settings-tab-troubleshooting"
        hidden={activeTab !== "troubleshooting"}
        className="space-y-3 rounded-lg border border-[var(--border)] bg-[var(--background)]/30 p-3"
      >
        <div className="space-y-1">
          <button
            type="button"
            disabled={busy !== null || compendiumBookIds.length === 0}
            onClick={() => void vectorizeAll()}
            className="mari-chrome-control mari-chrome-control--small disabled:opacity-45"
          >
            {busy === "index" ? (
              <Loader2 aria-hidden="true" size="0.75rem" className="animate-spin" />
            ) : (
              <Sparkles aria-hidden="true" size="0.75rem" />
            )}
            Vectorize missing
          </button>
          <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
            Embeds every entry in your Compendiums&apos; lorebooks that has no vector yet in Lorebook Manager&apos;s
            meaning-match cache (separate from each lorebook&apos;s native Vectors index; matching Engine vectors are
            reused automatically). Missing vectors also fill in after the first turns.
          </p>
        </div>
        <div className="space-y-1 border-t border-[var(--border)] pt-3">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void clearActivity()}
            className="mari-chrome-control mari-chrome-control--small"
          >
            {busy === "clear" ? (
              <Loader2 aria-hidden="true" size="0.75rem" className="animate-spin" />
            ) : (
              <Eraser aria-hidden="true" size="0.75rem" />
            )}
            Clear Activity
          </button>
          <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
            Forgets the recorded turns in the Activity tab, for every chat.
          </p>
        </div>
        <div className="space-y-1 border-t border-[var(--border)] pt-3">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void reset()}
            className="mari-chrome-control mari-chrome-control--small text-[var(--destructive)]"
          >
            <RotateCcw aria-hidden="true" size="0.75rem" />
            {section === "agent" ? "Reset agent settings" : "Reset to defaults"}
          </button>
          <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
            {section === "agent"
              ? "Resets shared Loresmith generation settings, Scribe & Weaver and prompts. World settings stay as they are."
              : "Puts every setting here back to how Lorebook Manager ships, edited prompts too. Compendiums keep what they set themselves."}
          </p>
        </div>
      </div>
    </section>
  );
}
