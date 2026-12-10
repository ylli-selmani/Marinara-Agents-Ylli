import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Activity as ActivityIcon,
  ArrowLeft,
  BookMarked,
  Check,
  FolderOpen,
  Inbox,
  Maximize2,
  Minimize2,
  Network,
  Pencil,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import type {
  LmCompendium,
  LmEntityNode,
  LmEntryNode,
  LmGraphPayload,
  LmRecallSettings,
  LmRetrievalInput,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  DEFAULT_RECALL_SETTINGS,
  defaultSettings,
  resolveCompendiumSettings,
} from "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js";
import { remapPlacementEntryId } from "../../../../shared/src/features/agents/lorebook-manager/placement.js";
import {
  createCompendiumApi,
  deleteCompendiumApi,
  fetchChatCompendiumBinding,
  fetchCompendiums,
  fetchLiveStatus,
  fetchLorebookManagerGraph,
  fetchProposals,
  fetchSettings,
  lmQueryKeys,
  setChatCompendiumBindingApi,
  updateCompendiumApi,
  type LmCompendiumSavePayload,
} from "./api";
import { ActivityPanel } from "./ActivityPanel";
import { CompendiumModal } from "./CompendiumModal";
import { CreateEntryModal, type EntryReaderModalProps } from "./EntryReaderModal";
import { confirmWithHostOrBrowser, getHostComponents } from "./host-components";
import { LorebookGraph } from "./LorebookGraph";
import { ReviewPanel, type ReviewDraftCache } from "./ReviewPanel";
import { useEntryMutations } from "./useEntryMutations";
import { SettingsPanel, type SettingsTab } from "./SettingsPanel";
import { CompendiumSettingsPanel } from "./CompendiumSettingsPanel";
import { LmSelect } from "./LmSelect";
import { updatePlacementReferences } from "./scoped-settings";
import { SimulatePanel, type SimGraphHighlight } from "./SimulatePanel";
import { useCompactViewport } from "./useCompactViewport";
import type { CapabilityProps } from "./types";

const MANAGED_BOOKS_STORAGE_KEY = "lm:managed-books:v1";
const AUTO_SELECT_ENTRY_CEILING = 400;
const ADHOC_SCOPE_VALUE = "__adhoc__";
/** Retrieval settings outside any Compendium (whole-library view): the defaults from the Settings tab. */
function adHocRetrieval(
  recall: LmRecallSettings = DEFAULT_RECALL_SETTINGS,
): Pick<
  LmRetrievalInput,
  | "tokenBudget"
  | "maxOneHop"
  | "looseMatchesPullLinks"
  | "maxTextHits"
  | "maxMeaningOnlyHits"
  | "respectBookBudgets"
  | "bookTokenBudgets"
  | "semanticThreshold"
  | "extraStopwords"
  | "bm25Strictness"
> {
  return {
    tokenBudget: recall.tokenBudget,
    maxOneHop: recall.maxOneHop,
    looseMatchesPullLinks: recall.looseMatchesPullLinks,
    maxTextHits: recall.maxTextHits,
    maxMeaningOnlyHits: recall.maxMeaningOnlyHits,
    respectBookBudgets: recall.respectBookBudgets,
    bookTokenBudgets: undefined,
    semanticThreshold: undefined,
    extraStopwords: recall.extraStopwords,
    bm25Strictness: recall.bm25Strictness,
  };
}

const LIBRARY_STYLE = `
[data-lm-compendium-grid] {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
@media (min-width: 48rem) {
  [data-lm-compendium-grid] {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (min-width: 72rem) {
  [data-lm-compendium-grid] {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
/* Phone tap targets. The package ships no stylesheet, so a Tailwind class the Engine never uses (max-sm:min-h-[44px]!)
   renders as nothing; the attribute selector also outranks .mari-chrome-control--small/--icon. */
@media (max-width: 639px) {
  .mari-chrome-control[data-lm-tap] {
    min-height: 2.75rem;
    min-width: 2.75rem;
  }
  [data-lm-tap-row] {
    gap: 0.75rem;
  }
}
`;

function readStoredManagedBooks(): string[] | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(MANAGED_BOOKS_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : null;
  } catch {
    return null;
  }
}

function writeStoredManagedBooks(ids: readonly string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(MANAGED_BOOKS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Ignore storage quota / private-browsing errors.
  }
}

export function LorebookManagerDetail({ props }: { props: CapabilityProps }) {
  const queryClient = useQueryClient();
  const [surface, setSurface] = useState<"library" | "workbench" | "settings">("library");
  const [view, setView] = useState<"graph" | "activity" | "review" | "settings">("graph");
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("recall");
  const [settingsScope, setSettingsScope] = useState<"compendium" | "defaults">("compendium");
  const [settingsSection, setSettingsSection] = useState<"agent" | "world">("world");
  const [agentSettingsTab, setAgentSettingsTab] = useState<SettingsTab>("loresmith");
  const [settingsDirty, setSettingsDirty] = useState(false);
  const navigateSettings = async (action: () => void) => {
    if (
      settingsDirty &&
      !(await confirmWithHostOrBrowser({
        title: "Discard settings changes?",
        message: "Your unsaved settings changes will be lost.",
        confirmLabel: "Discard changes",
      }))
    )
      return;
    setSettingsDirty(false);
    action();
  };
  const [search, setSearch] = useState("");
  const [managedLorebookIds, setManagedLorebookIds] = useState<string[] | null>(() => readStoredManagedBooks());
  const [collapsedLorebookIds, setCollapsedLorebookIds] = useState<Set<string>>(() => new Set());
  const [selectedNodeRef, setSelectedNodeRef] = useState<string | null>(null);
  const {
    savingRefs,
    saveRelationships,
    batchSaveRelationships,
    updateEntry,
    bulkUpdateEntryTag,
    bulkDeleteEntries,
    notifyLorebooksChanged,
  } = useEntryMutations(props.onLorebooksChanged);
  const reviewDraftCache = useRef<ReviewDraftCache>(new Map());
  const [selectedCompendiumId, setSelectedCompendiumId] = useState<string | null>(null);
  const [compendiumModal, setCompendiumModal] = useState<{ open: boolean; editing: LmCompendium | null }>({
    open: false,
    editing: null,
  });
  const [createEntryOpen, setCreateEntryOpen] = useState(false);
  const [savingCompendium, setSavingCompendium] = useState(false);
  const [bindingBusy, setBindingBusy] = useState(false);
  const autoBoundChatRef = useRef<string | null>(null);
  // Compendium opened automatically from a chat binding; only this one closes again when the chat changes.
  const autoOpenedCompendiumIdRef = useRef<string | null>(null);

  const [simConfig, setSimConfig] = useState<LmRetrievalInput>({
    queryText: "",
    activeCharacterIds: [],
    activePersonaId: null,
    activeLocationText: "",
    ...adHocRetrieval(),
  });
  const [simHighlight, setSimHighlight] = useState<SimGraphHighlight | null>(null);
  const simEditedKeys = useRef(new Set<keyof LmRetrievalInput>());

  const compendiumsQuery = useQuery({
    queryKey: lmQueryKeys.compendiums,
    queryFn: fetchCompendiums,
  });
  const liveStatusQuery = useQuery({ queryKey: lmQueryKeys.status, queryFn: fetchLiveStatus, staleTime: 60_000 });
  const settingsQuery = useQuery({ queryKey: lmQueryKeys.settings, queryFn: fetchSettings });
  const globalRecall = settingsQuery.data?.recall;
  // Read through a ref so applyCompendiumSettings keeps its identity (the auto-open effect depends on it).
  const globalRecallRef = useRef(globalRecall);
  globalRecallRef.current = globalRecall;
  const pendingProposalsQuery = useQuery({
    queryKey: lmQueryKeys.proposals("pending"),
    queryFn: () => fetchProposals("pending"),
  });
  const pendingCount = pendingProposalsQuery.data?.length ?? 0;

  const chatId = props.chatId ?? null;
  const chatBindingQuery = useQuery({
    queryKey: lmQueryKeys.chatBinding(chatId ?? "__none__"),
    queryFn: () => fetchChatCompendiumBinding(chatId!),
    enabled: Boolean(chatId),
  });

  const compendiums = useMemo(() => compendiumsQuery.data ?? [], [compendiumsQuery.data]);
  const activeCompendium = useMemo(
    () => (selectedCompendiumId ? (compendiums.find((c) => c.id === selectedCompendiumId) ?? null) : null),
    [compendiums, selectedCompendiumId],
  );
  const effectiveSettings = useMemo(
    () => resolveCompendiumSettings(settingsQuery.data ?? defaultSettings(), activeCompendium?.overrides),
    [settingsQuery.data, activeCompendium?.overrides],
  );
  const activeCompendiumIdRef = useRef(activeCompendium?.id);
  activeCompendiumIdRef.current = activeCompendium?.id;

  const applyCompendiumSettings = useCallback((compendium: LmCompendium | null) => {
    simEditedKeys.current.clear();
    if (!compendium) {
      // Leaving a Compendium: back to the whole-library defaults, keeping the scene inputs.
      setSimConfig((prev) => ({ ...prev, ...adHocRetrieval(globalRecallRef.current) }));
      return;
    }
    const charSet = new Set(compendium.characterIds);
    setSimConfig((prev) => ({
      ...prev,
      tokenBudget: compendium.retrievalSettings.tokenBudget,
      maxOneHop: compendium.retrievalSettings.maxOneHop,
      looseMatchesPullLinks: compendium.retrievalSettings.looseMatchesPullLinks,
      maxTextHits: compendium.retrievalSettings.maxTextHits,
      maxMeaningOnlyHits: compendium.retrievalSettings.maxMeaningOnlyHits,
      respectBookBudgets: compendium.retrievalSettings.respectBookBudgets,
      semanticThreshold: compendium.retrievalSettings.semanticThreshold,
      extraStopwords: compendium.retrievalSettings.extraStopwords,
      bm25Strictness: compendium.retrievalSettings.bm25Strictness,
      bookTokenBudgets:
        Object.keys(compendium.retrievalSettings.bookTokenBudgets).length > 0
          ? compendium.retrievalSettings.bookTokenBudgets
          : undefined,
      activeCharacterIds: prev.activeCharacterIds.filter((id) => charSet.has(id)),
    }));
  }, []);

  // Saved values keep following the open world's defaults; explicit simulation edits stay local until switching worlds.
  useEffect(() => {
    const baseline = {
      ...adHocRetrieval(effectiveSettings.recall),
      semanticThreshold: activeCompendium ? effectiveSettings.recall.semanticThreshold : undefined,
      bookTokenBudgets: activeCompendium?.retrievalSettings.bookTokenBudgets,
    };
    setSimConfig((previous) => {
      const next = { ...previous };
      for (const key of Object.keys(baseline) as Array<keyof typeof baseline>) {
        if (!simEditedKeys.current.has(key)) Object.assign(next, { [key]: baseline[key] });
      }
      return next;
    });
  }, [effectiveSettings.recall, activeCompendium?.retrievalSettings.bookTokenBudgets, activeCompendium?.id]);

  // When opened inside a chat bound to a Compendium, jump straight into that Compendium once.
  // The host keeps this component mounted across chat switches, so a Compendium that was auto-opened for the
  // previous chat closes when the new chat has no binding. One the user opened by hand stays open.
  useEffect(() => {
    const closeAutoOpened = () => {
      const autoId = autoOpenedCompendiumIdRef.current;
      autoOpenedCompendiumIdRef.current = null;
      if (autoId && selectedCompendiumId === autoId) {
        setSelectedCompendiumId(null);
        applyCompendiumSettings(null);
        setSurface("library");
      }
    };
    if (settingsDirty) return;
    if (!chatId) {
      if (autoBoundChatRef.current !== null) closeAutoOpened();
      autoBoundChatRef.current = null;
      return;
    }
    if (autoBoundChatRef.current === chatId) return;
    const binding = chatBindingQuery.data;
    // Wait for a successful list: marking the chat handled after a failed fetch would skip the retry.
    if (!binding || !compendiumsQuery.isSuccess) return;
    autoBoundChatRef.current = chatId;
    const bound = binding.compendiumId ? compendiums.find((c) => c.id === binding.compendiumId) : undefined;
    if (bound) {
      autoOpenedCompendiumIdRef.current = bound.id;
      setSelectedCompendiumId(bound.id);
      applyCompendiumSettings(bound);
      setSurface("workbench");
    } else {
      closeAutoOpened();
    }
  }, [
    applyCompendiumSettings,
    chatBindingQuery.data,
    chatId,
    compendiums,
    compendiumsQuery.isSuccess,
    selectedCompendiumId,
    settingsDirty,
  ]);

  // Drop stale selection if a Compendium was deleted externally.
  useEffect(() => {
    if (selectedCompendiumId && !compendiumsQuery.isLoading && !activeCompendium) {
      setSelectedCompendiumId(null);
      applyCompendiumSettings(null);
      setSurface("library");
    }
  }, [activeCompendium, applyCompendiumSettings, compendiumsQuery.isLoading, selectedCompendiumId]);

  const requestedLorebookIds =
    surface !== "workbench" ? [] : activeCompendium ? activeCompendium.lorebookIds : (managedLorebookIds ?? []);
  const requestedCharacterIds = surface !== "workbench" || !activeCompendium ? null : activeCompendium.characterIds;
  const requestedPersonaIds = surface !== "workbench" || !activeCompendium ? null : activeCompendium.personaIds;

  const scopeKey =
    surface !== "workbench"
      ? "__library_meta__"
      : activeCompendium
        ? `comp:${activeCompendium.id}:${JSON.stringify([requestedLorebookIds, requestedCharacterIds, requestedPersonaIds])}`
        : managedLorebookIds === null
          ? "__init__"
          : [...requestedLorebookIds].sort().join(",") || "__none__";

  const graphQuery = useQuery({
    queryKey: lmQueryKeys.graph(scopeKey),
    queryFn: () =>
      fetchLorebookManagerGraph({
        lorebookIds: requestedLorebookIds,
        characterIds: requestedCharacterIds,
        personaIds: requestedPersonaIds,
      }),
  });

  const payload = graphQuery.data;
  const handleRefresh = () => {
    void graphQuery.refetch();
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.runs });
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
  };
  // Activity's rows open to an entry's text; the graph already holds it.
  const loreTextByRef = useMemo(
    () =>
      new Map(
        (payload?.nodes ?? []).flatMap((node) => (node.nodeType === "lore" ? [[node.ref, node.content] as const] : [])),
      ),
    [payload],
  );
  const lorebooksById = useMemo(
    () => new Map((payload?.lorebooks ?? []).map((book) => [book.id, book])),
    [payload?.lorebooks],
  );

  // On first workbench visit (no saved ad-hoc selection yet), inspect library size:
  // auto-load small libraries (<= 400 entries or single book), otherwise keep opt-in empty.
  useEffect(() => {
    if (surface !== "workbench" || activeCompendium || managedLorebookIds !== null || !payload) return;
    const totalEntries = payload.lorebooks.reduce((sum, book) => sum + book.entryCount, 0);
    const initial =
      totalEntries <= AUTO_SELECT_ENTRY_CEILING || payload.lorebooks.length <= 1
        ? payload.lorebooks.map((book) => book.id)
        : [];
    writeStoredManagedBooks(initial);
    setManagedLorebookIds(initial);
  }, [activeCompendium, managedLorebookIds, payload, surface]);

  const managedSet = useMemo(
    () => new Set(activeCompendium ? activeCompendium.lorebookIds : (managedLorebookIds ?? [])),
    [activeCompendium, managedLorebookIds],
  );
  const handleEntryTransferred: NonNullable<EntryReaderModalProps["onEntryTransferred"]> = ({
    operation,
    oldEntryRef,
    createdId,
    targetLorebookId,
  }) => {
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
    void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-pending"] });
    void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-untidied"] });
    void notifyLorebooksChanged();
    if (operation === "move") {
      setSelectedNodeRef((current) =>
        current === oldEntryRef
          ? createdId && managedSet.has(targetLorebookId)
            ? `lore:${createdId}`
            : null
          : current,
      );
      if (createdId && oldEntryRef.startsWith("lore:")) {
        const oldId = oldEntryRef.slice(5);
        void (async () => {
          try {
            await updatePlacementReferences((placement) => remapPlacementEntryId(placement, oldId, createdId));
          } catch (error) {
            toast.warning(
              error instanceof Error
                ? error.message
                : "Moved entry, but its placement group assignment could not be migrated.",
            );
          } finally {
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: lmQueryKeys.settings }),
              queryClient.invalidateQueries({ queryKey: lmQueryKeys.compendiums }),
            ]);
          }
        })();
      }
    }
  };

  const allBooksManaged = Boolean(
    payload && payload.lorebooks.length > 0 && payload.lorebooks.every((book) => managedSet.has(book.id)),
  );

  const visibleLorebooks = useMemo(() => {
    if (!payload) return [];
    if (!activeCompendium) return payload.lorebooks;
    const compSet = new Set(activeCompendium.lorebookIds);
    return payload.lorebooks.filter((book) => compSet.has(book.id));
  }, [activeCompendium, payload]);

  const updateManagedBooks = (nextIds: string[]) => {
    const deduped = [...new Set(nextIds)];
    writeStoredManagedBooks(deduped);
    setManagedLorebookIds(deduped);
  };

  const toggleManagedBook = (lorebookId: string) => {
    if (activeCompendium) return;
    const current = managedLorebookIds ?? [];
    if (managedSet.has(lorebookId)) {
      updateManagedBooks(current.filter((id) => id !== lorebookId));
      setCollapsedLorebookIds((prev) => {
        if (!prev.has(lorebookId)) return prev;
        const next = new Set(prev);
        next.delete(lorebookId);
        return next;
      });
    } else {
      updateManagedBooks([...current, lorebookId]);
    }
  };

  const toggleCollapseLorebook = (lorebookId: string) => {
    setCollapsedLorebookIds((current) => {
      const next = new Set(current);
      if (!next.delete(lorebookId)) next.add(lorebookId);
      return next;
    });
  };

  const openCompendiumWorkbench = (compendium: LmCompendium | null) => {
    // Opened by hand: it stays open when the chat changes (only binding-opened ones close).
    autoOpenedCompendiumIdRef.current = null;
    setSelectedCompendiumId(compendium?.id ?? null);
    setCollapsedLorebookIds(new Set());
    setSelectedNodeRef(null);
    setSimHighlight(null);
    applyCompendiumSettings(compendium);
    setSurface("workbench");
  };

  const handleSelectCompendium = (nextValue: string) => {
    void navigateSettings(() => {
      const target = nextValue === ADHOC_SCOPE_VALUE ? null : (compendiums.find((c) => c.id === nextValue) ?? null);
      openCompendiumWorkbench(target);
      if (!target) setSettingsScope("defaults");
    });
  };

  const handleSaveCompendium = async (data: LmCompendiumSavePayload, existingId?: string) => {
    setSavingCompendium(true);
    try {
      const saved = existingId ? await updateCompendiumApi(existingId, data) : await createCompendiumApi(data);
      await queryClient.invalidateQueries({ queryKey: lmQueryKeys.compendiums });
      setCompendiumModal({ open: false, editing: null });
      if (!existingId || selectedCompendiumId === saved.id) {
        openCompendiumWorkbench(saved);
      }
      toast.success(existingId ? `Saved Compendium "${saved.name}"` : `Created Compendium "${saved.name}"`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save Compendium");
    } finally {
      setSavingCompendium(false);
    }
  };

  const handleDeleteCompendium = async (target: LmCompendium) => {
    setSavingCompendium(true);
    try {
      try {
        await deleteCompendiumApi(target.id, target.revision);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Could not delete Compendium");
        return;
      }
      // The delete succeeded: always close and refresh, even if the binding refresh below fails.
      if (selectedCompendiumId === target.id) {
        setSelectedCompendiumId(null);
        applyCompendiumSettings(null);
        setSurface("library");
      }
      setCompendiumModal({ open: false, editing: null });
      toast.success(`Deleted Compendium "${target.name}"`);
      // The server clears every chat binding that pointed at it; refetch so badges drop it.
      await Promise.allSettled([
        queryClient.invalidateQueries({ queryKey: lmQueryKeys.compendiums }),
        queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "chat-binding"] }),
      ]);
    } finally {
      setSavingCompendium(false);
    }
  };

  const handleDeleteFromLibraryCard = async (target: LmCompendium) => {
    const confirmed = await confirmWithHostOrBrowser({
      title: `Delete "${target.name}"?`,
      message: "Your lorebooks, Character Cards, and Personas stay untouched; only this Compendium bundle is removed.",
      confirmLabel: "Delete",
      variant: "destructive",
    });
    if (!confirmed) return;
    await handleDeleteCompendium(target);
  };

  const handleBindCompendium = async (target: LmCompendium) => {
    if (!chatId) return;
    const isBoundHere = chatBindingQuery.data?.compendiumId === target.id;
    setBindingBusy(true);
    try {
      // Unbind only if this chat is still bound to it (another tab may have rebound it meanwhile).
      const updated = await setChatCompendiumBindingApi(
        chatId,
        isBoundHere ? null : target.id,
        isBoundHere ? target.id : null,
      );
      queryClient.setQueryData(lmQueryKeys.chatBinding(chatId), updated);
      // As ChatSettingsPanel's binding does, plus the open plans (they list the bound chats).
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.loresmithBackfill(chatId) });
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
      void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "node-tool-plan"] });
      void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-fill-plan"] });
      toast.success(
        isBoundHere
          ? `Unbound "${target.name}" from ${props.chatName || "this chat"}`
          : `Bound "${target.name}" to ${props.chatName || "this chat"}`,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update chat binding");
    } finally {
      setBindingBusy(false);
    }
  };

  const totalLibraryEntries = payload?.lorebooks.reduce((sum, book) => sum + book.entryCount, 0) ?? 0;
  const hostComponents = getHostComponents();
  const HostSelect = hostComponents.Select;
  const compendiumOptions = useMemo(
    () => [
      {
        value: ADHOC_SCOPE_VALUE,
        label: "Browse library",
        description: "Pick lorebooks freely across your library",
      },
      ...compendiums.map((c) => ({
        value: c.id,
        label: c.name,
        description: `${c.lorebookIds.length} book${c.lorebookIds.length === 1 ? "" : "s"} · ${c.characterIds.length} card${c.characterIds.length === 1 ? "" : "s"} · ${c.personaIds.length} persona${c.personaIds.length === 1 ? "" : "s"}`,
      })),
    ],
    [compendiums],
  );
  const boundHere = Boolean(chatId && activeCompendium && chatBindingQuery.data?.compendiumId === activeCompendium.id);

  const modalLoadedEntries = useMemo(
    () => (payload?.nodes ?? []).filter((node): node is LmEntryNode => node.nodeType === "lore"),
    [payload],
  );
  const modalCharacters = useMemo(
    () => (payload?.nodes ?? []).filter((node): node is LmEntityNode => node.nodeType === "character"),
    [payload],
  );
  const modalPersonas = useMemo(
    () => (payload?.nodes ?? []).filter((node): node is LmEntityNode => node.nodeType === "persona"),
    [payload],
  );

  const simulation = payload ? (
    <SimulatePanel
      compendium={activeCompendium}
      embedded
      onEntryTransferred={handleEntryTransferred}
      compendiumLorebookIds={activeCompendium?.lorebookIds}
      payload={payload}
      managedLorebookIds={managedSet}
      config={simConfig}
      onChangeConfig={(next) => {
        for (const key of Object.keys(next) as Array<keyof LmRetrievalInput>) {
          if (JSON.stringify(next[key]) !== JSON.stringify(simConfig[key])) simEditedKeys.current.add(key);
        }
        setSimConfig(next);
      }}
      savingRefs={savingRefs}
      onOpenLorebook={props.onOpenLorebook}
      onUpdateEntry={updateEntry}
      onHighlightOnGraph={(highlight) => {
        void navigateSettings(() => {
          setSimHighlight(highlight);
          setView("graph");
        });
      }}
      semanticEnabled={activeCompendium?.retrievalSettings.semanticEnabled ?? false}
      onInspectNode={(ref) => {
        void navigateSettings(() => {
          setSelectedNodeRef(ref);
          setView("graph");
        });
      }}
    />
  ) : undefined;

  // Same look as the settings tab bar below (SettingsPanel's Recall · Categories · … row): one bordered group per
  // choice, small chrome controls, 44px tall on phones only.
  const segmentGroup =
    "flex w-fit max-w-full flex-wrap items-center gap-1 rounded-lg border border-[var(--border)] p-0.5";
  const segmentButton = "mari-chrome-control mari-chrome-control--small min-h-11 whitespace-nowrap sm:min-h-0";
  const compactHeader = useCompactViewport();
  // .mari-chrome-control--small sets its own min-height, so phones need the inline one (as in SettingsPanel).
  const segmentStyle = compactHeader ? { minHeight: 44 } : undefined;
  const settingsNavigation = (
    <div className="flex flex-wrap items-center gap-2">
      <div role="group" aria-label="Settings area" className={segmentGroup}>
        {(["agent", "world"] as const).map((section) => (
          <button
            key={section}
            type="button"
            aria-pressed={settingsSection === section}
            className={segmentButton}
            style={segmentStyle}
            onClick={() => {
              if (settingsSection !== section) void navigateSettings(() => setSettingsSection(section));
            }}
          >
            {section === "agent" ? "Agent settings" : "World settings"}
          </button>
        ))}
      </div>
      {settingsSection === "world" && surface === "workbench" && activeCompendium ? (
        <div role="group" aria-label="World settings scope" className={segmentGroup}>
          <button
            type="button"
            aria-pressed={settingsScope === "defaults"}
            className={segmentButton}
            style={segmentStyle}
            onClick={() => {
              if (settingsScope !== "defaults") void navigateSettings(() => setSettingsScope("defaults"));
            }}
          >
            Defaults
          </button>
          <button
            type="button"
            aria-pressed={settingsScope === "compendium"}
            className={`${segmentButton} min-w-0 truncate`}
            style={segmentStyle}
            onClick={() => {
              if (settingsScope !== "compendium") void navigateSettings(() => setSettingsScope("compendium"));
            }}
          >
            This Compendium
          </button>
        </div>
      ) : null}
    </div>
  );

  return (
    <div data-lm-scroll-root className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-2.5 px-2.5 py-2 sm:gap-3 sm:px-4 sm:py-3">
        <style>{LIBRARY_STYLE}</style>

        {!props.engineHeader ? (
          <div className="flex items-center justify-between gap-2">
            <div>
              <h1 className="text-lg font-semibold">Lorebook Manager</h1>
              <p className="text-xs text-[var(--muted-foreground)]">
                Multi-lorebook knowledge graph over existing Engine entries, Character Cards, and Personas.
              </p>
            </div>
            {props.onClose ? (
              <button type="button" className="mari-chrome-control mari-chrome-control--small" onClick={props.onClose}>
                Back
              </button>
            ) : null}
          </div>
        ) : null}

        {surface === "library" ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--card)]/70 p-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold">Compendiums</h2>
                <p className="text-xs text-[var(--muted-foreground)]">
                  Bundle lorebooks, Character Cards, Personas, and token budgets per world or campaign. Your underlying
                  lorebooks and cards stay untouched.
                </p>
                {chatId ? (
                  <p className="text-xs text-[var(--foreground)]">
                    Current chat: <span className="font-medium">{props.chatName || chatId}</span>
                    {chatBindingQuery.data?.compendiumId
                      ? ` · Bound to "${compendiums.find((c) => c.id === chatBindingQuery.data?.compendiumId)?.name ?? chatBindingQuery.data.compendiumId}"`
                      : " · No Compendium bound yet"}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small"
                  onClick={() => openCompendiumWorkbench(null)}
                >
                  <Network aria-hidden="true" size="0.875rem" />
                  Browse library
                </button>
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small"
                  onClick={() => {
                    setSettingsTab((current) => (current === "simulate" ? "recall" : current));
                    setSettingsSection("agent");
                    setSurface("settings");
                  }}
                >
                  <SlidersHorizontal aria-hidden="true" size="0.875rem" />
                  Settings
                </button>
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small font-medium"
                  onClick={() => setCompendiumModal({ open: true, editing: null })}
                >
                  <Plus aria-hidden="true" size="0.875rem" />
                  New Compendium
                </button>
              </div>
            </div>

            {compendiumsQuery.isLoading ? (
              <div className="rounded-xl border border-[var(--border)] p-6 text-sm text-[var(--muted-foreground)]">
                Loading Compendiums…
              </div>
            ) : compendiumsQuery.isError ? (
              <div className="flex flex-col items-start gap-3 rounded-xl border border-[var(--border)] p-6">
                <p className="text-sm text-[var(--muted-foreground)]">
                  Couldn't load your Compendiums.{" "}
                  {compendiumsQuery.error instanceof Error ? compendiumsQuery.error.message : ""}
                </p>
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small"
                  onClick={() => void compendiumsQuery.refetch()}
                >
                  Try again
                </button>
              </div>
            ) : compendiums.length === 0 ? (
              <div className="flex flex-col items-start gap-3 rounded-xl border border-dashed border-[var(--border)] bg-[var(--card)]/40 p-6">
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold">No Compendiums yet</h3>
                  <p className="max-w-xl text-xs text-[var(--muted-foreground)]">
                    Create a Compendium to group specific lorebooks together with just the Character Cards, Personas,
                    and token budget that belong in that setting — or open Browse library to inspect your full library
                    right away.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="mari-chrome-control mari-chrome-control--small font-medium"
                    onClick={() => setCompendiumModal({ open: true, editing: null })}
                  >
                    <Plus aria-hidden="true" size="0.875rem" />
                    Create first Compendium
                  </button>
                  <button
                    type="button"
                    className="mari-chrome-control mari-chrome-control--small"
                    onClick={() => openCompendiumWorkbench(null)}
                  >
                    <FolderOpen aria-hidden="true" size="0.875rem" />
                    Open Browse library
                  </button>
                </div>
              </div>
            ) : (
              <div data-lm-compendium-grid>
                {compendiums.map((comp) => {
                  const isBoundToChat = Boolean(chatId && chatBindingQuery.data?.compendiumId === comp.id);
                  const bookNames = comp.lorebookIds.map((id) => lorebooksById.get(id)?.name ?? id).slice(0, 3);
                  const extraBooks = Math.max(0, comp.lorebookIds.length - bookNames.length);
                  return (
                    <div
                      key={comp.id}
                      className="flex flex-col justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--card)]/75 p-4"
                    >
                      <div className="space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <h3 className="truncate text-sm font-semibold">{comp.name}</h3>
                            {comp.description ? (
                              <p className="mt-0.5 line-clamp-2 text-xs text-[var(--muted-foreground)]">
                                {comp.description}
                              </p>
                            ) : null}
                          </div>
                          {isBoundToChat ? (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--primary)]/50 bg-[var(--primary)]/10 px-1.5 py-0.5 text-[0.6875rem] font-medium">
                              <Check size="0.7rem" />
                              Chat active
                            </span>
                          ) : null}
                        </div>

                        <div className="text-[0.6875rem] text-[var(--muted-foreground)]">
                          {comp.lorebookIds.length} lorebook{comp.lorebookIds.length === 1 ? "" : "s"} ·{" "}
                          {comp.characterIds.length} card{comp.characterIds.length === 1 ? "" : "s"} ·{" "}
                          {comp.personaIds.length} persona{comp.personaIds.length === 1 ? "" : "s"} ·{" "}
                          {comp.retrievalSettings.tokenBudget.toLocaleString()} token budget
                        </div>

                        {bookNames.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {bookNames.map((bookName, idx) => (
                              <span
                                key={`${comp.id}-b-${idx}`}
                                className="rounded border border-[var(--border)] bg-[var(--background)]/40 px-1.5 py-0.5 text-[0.6875rem] text-[var(--muted-foreground)]"
                              >
                                {bookName}
                              </span>
                            ))}
                            {extraBooks > 0 ? (
                              <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.6875rem] text-[var(--muted-foreground)]">
                                +{extraBooks} more
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-[var(--border)] pt-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            className="mari-chrome-control mari-chrome-control--small font-medium"
                            onClick={() => openCompendiumWorkbench(comp)}
                          >
                            <FolderOpen aria-hidden="true" size="0.75rem" />
                            Open
                          </button>
                          {chatId ? (
                            <button
                              type="button"
                              disabled={bindingBusy}
                              aria-pressed={isBoundToChat}
                              className="mari-chrome-control mari-chrome-control--small"
                              onClick={() => void handleBindCompendium(comp)}
                            >
                              {isBoundToChat ? (
                                <Check aria-hidden="true" size="0.75rem" />
                              ) : (
                                <BookMarked aria-hidden="true" size="0.75rem" />
                              )}
                              {isBoundToChat ? "Bound" : "Use in chat"}
                            </button>
                          ) : null}
                        </div>
                        <div data-lm-tap-row className="flex items-center gap-1">
                          <button
                            type="button"
                            data-lm-tap
                            aria-label={`Edit ${comp.name}`}
                            className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon"
                            onClick={() => setCompendiumModal({ open: true, editing: comp })}
                          >
                            <Pencil aria-hidden="true" size="0.75rem" />
                          </button>
                          <button
                            type="button"
                            disabled={savingCompendium}
                            data-lm-tap
                            aria-label={`Delete ${comp.name}`}
                            className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon text-[var(--destructive)]"
                            onClick={() => void handleDeleteFromLibraryCard(comp)}
                          >
                            <Trash2 aria-hidden="true" size="0.75rem" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : surface === "settings" ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                className="mari-chrome-control mari-chrome-control--small"
                onClick={() => void navigateSettings(() => setSurface("library"))}
              >
                <ArrowLeft aria-hidden="true" size="0.75rem" />
                Compendiums
              </button>
            </div>
            {settingsNavigation}
            <SettingsPanel
              key={settingsSection}
              section={settingsSection}
              nodes={payload?.nodes}
              compendiums={compendiums}
              onDirtyChange={setSettingsDirty}
              tab={settingsSection === "agent" ? agentSettingsTab : settingsTab === "simulate" ? "recall" : settingsTab}
              onTabChange={settingsSection === "agent" ? setAgentSettingsTab : setSettingsTab}
            />
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                {view !== "graph" ? (
                  <button
                    type="button"
                    className="mari-chrome-control mari-chrome-control--small"
                    onClick={() => void navigateSettings(() => setView("graph"))}
                    title="Back to graph"
                  >
                    <ArrowLeft aria-hidden="true" size="0.75rem" />
                    Graph
                  </button>
                ) : (
                  <button
                    type="button"
                    className="mari-chrome-control mari-chrome-control--small"
                    onClick={() => void navigateSettings(() => setSurface("library"))}
                    title="All Compendiums"
                  >
                    <FolderOpen aria-hidden="true" size="0.75rem" />
                    Compendiums
                  </button>
                )}
                {HostSelect ? (
                  <div className="min-w-0 flex-1 sm:min-w-[9.5rem] sm:flex-none">
                    <HostSelect
                      value={activeCompendium?.id ?? ADHOC_SCOPE_VALUE}
                      options={compendiumOptions}
                      onChange={handleSelectCompendium}
                      label="Compendium scope"
                      placeholder="Browse library"
                      className="mari-chrome-field h-9 w-full rounded-lg px-2.5 text-xs"
                    />
                  </div>
                ) : (
                  <label className="flex items-center gap-1.5 text-xs">
                    <BookMarked aria-hidden="true" size="0.875rem" className="text-[var(--muted-foreground)]" />
                    <select
                      aria-label="Compendium scope"
                      value={activeCompendium?.id ?? ADHOC_SCOPE_VALUE}
                      onChange={(event) => handleSelectCompendium(event.target.value)}
                      className="mari-chrome-field h-9 rounded-lg px-2 text-xs"
                    >
                      {compendiumOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {activeCompendium ? (
                  <button
                    type="button"
                    className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon"
                    aria-label="Edit Compendium"
                    title="Edit Compendium"
                    onClick={() => setCompendiumModal({ open: true, editing: activeCompendium })}
                  >
                    <Pencil aria-hidden="true" size="0.75rem" />
                  </button>
                ) : null}
                {chatId && activeCompendium ? (
                  <button
                    type="button"
                    disabled={bindingBusy}
                    aria-pressed={boundHere}
                    onClick={() => void handleBindCompendium(activeCompendium)}
                    title={
                      boundHere
                        ? `Bound to ${props.chatName || "this chat"} — click to unbind`
                        : `Bind to ${props.chatName || "this chat"}`
                    }
                    className="mari-chrome-control mari-chrome-control--small"
                  >
                    {boundHere ? (
                      <Check aria-hidden="true" size="0.75rem" />
                    ) : (
                      <BookMarked aria-hidden="true" size="0.75rem" />
                    )}
                    {boundHere ? "Bound" : "Bind"}
                  </button>
                ) : null}
                {view === "graph" ? (
                  <div className="relative w-full sm:min-w-[10rem] sm:flex-1 sm:max-w-xs">
                    <Search
                      aria-hidden="true"
                      size="0.875rem"
                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)]"
                    />
                    <input
                      type="search"
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="Search entries, keys, cards, tags…"
                      className="mari-chrome-field h-9 w-full rounded-lg pl-8 pr-3 text-sm md:text-xs"
                    />
                  </div>
                ) : null}
              </div>

              <div className="flex w-full shrink-0 items-center gap-1 overflow-x-auto rounded-lg border border-[var(--border)] p-0.5 sm:w-auto">
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small flex-1 justify-center whitespace-nowrap sm:flex-none"
                  aria-pressed={view === "graph"}
                  onClick={() => void navigateSettings(() => setView("graph"))}
                >
                  <Network aria-hidden="true" size="0.875rem" />
                  Graph
                </button>
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small flex-1 justify-center whitespace-nowrap sm:flex-none"
                  aria-pressed={view === "activity"}
                  onClick={() => void navigateSettings(() => setView("activity"))}
                >
                  <ActivityIcon aria-hidden="true" size="0.875rem" />
                  Activity
                </button>
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small flex-1 justify-center whitespace-nowrap sm:flex-none"
                  aria-pressed={view === "review"}
                  onClick={() => void navigateSettings(() => setView("review"))}
                >
                  <Inbox aria-hidden="true" size="0.875rem" />
                  Review
                  {pendingCount > 0 ? (
                    <span className="rounded-full bg-[var(--primary)] px-1.5 text-[0.625rem] tabular-nums text-[var(--primary-foreground)]">
                      {pendingCount}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small flex-1 justify-center whitespace-nowrap sm:flex-none"
                  aria-pressed={view === "settings"}
                  onClick={() => setView("settings")}
                >
                  <SlidersHorizontal aria-hidden="true" size="0.875rem" />
                  Settings
                </button>
              </div>
            </div>

            {(view === "graph" || (view === "settings" && settingsTab === "simulate")) &&
            payload &&
            (activeCompendium
              ? visibleLorebooks.length > 0 || activeCompendium.lorebookIds.length === 0
              : payload.lorebooks.length > 0) ? (
              <div className="flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-1 sm:flex-wrap sm:overflow-visible sm:pb-0">
                <span className="shrink-0 whitespace-nowrap text-xs font-medium text-[var(--muted-foreground)]">
                  {activeCompendium ? "Compendium scope:" : "Managed lorebooks:"}
                </span>
                {!activeCompendium && payload.lorebooks.length > 1 ? (
                  <button
                    type="button"
                    className="mari-chrome-control mari-chrome-control--small"
                    onClick={() => {
                      if (allBooksManaged) {
                        updateManagedBooks([]);
                      } else {
                        updateManagedBooks(payload.lorebooks.map((book) => book.id));
                      }
                    }}
                  >
                    {allBooksManaged
                      ? `Unload all (${payload.lorebooks.length})`
                      : `Load all (${payload.lorebooks.length})`}
                  </button>
                ) : null}
                {visibleLorebooks.map((book) => {
                  const active = managedSet.has(book.id);
                  const collapsed = collapsedLorebookIds.has(book.id);
                  const bookOverride = activeCompendium?.retrievalSettings.bookTokenBudgets[book.id];
                  return (
                    <div key={book.id} className="inline-flex items-center gap-0.5">
                      {activeCompendium ? (
                        <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--card)]/60 px-2 py-0.5 text-xs">
                          <span>{book.name}</span>
                          <span className="text-[0.6875rem] text-[var(--muted-foreground)]">
                            {book.entryCount}
                            {bookOverride ? ` · ${bookOverride} tok` : ""}
                          </span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="mari-chrome-control mari-chrome-control--small"
                          aria-pressed={active}
                          title={
                            active ? `Click to unload ${book.name}` : `Click to opt ${book.name} into Lorebook Manager`
                          }
                          onClick={() => toggleManagedBook(book.id)}
                        >
                          <span>{book.name}</span>
                          <span className="text-[0.6875rem] text-[var(--muted-foreground)]">{book.entryCount}</span>
                        </button>
                      )}
                      {active ? (
                        <button
                          type="button"
                          className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon"
                          aria-pressed={collapsed}
                          aria-label={collapsed ? `Expand ${book.name} entries` : `Collapse ${book.name} into hub node`}
                          title={collapsed ? `Expand ${book.name} entries` : `Collapse ${book.name} into hub node`}
                          onClick={() => toggleCollapseLorebook(book.id)}
                        >
                          {collapsed ? <Maximize2 size="0.75rem" /> : <Minimize2 size="0.75rem" />}
                        </button>
                      ) : null}
                    </div>
                  );
                })}
                {activeCompendium ? (
                  <span className="text-[0.6875rem] text-[var(--muted-foreground)]">
                    · {activeCompendium.characterIds.length} card{activeCompendium.characterIds.length === 1 ? "" : "s"}{" "}
                    · {activeCompendium.personaIds.length} persona{activeCompendium.personaIds.length === 1 ? "" : "s"}{" "}
                    · {activeCompendium.retrievalSettings.tokenBudget.toLocaleString()} token budget
                  </span>
                ) : managedLorebookIds !== null && managedSet.size === 0 ? (
                  <span className="text-[0.6875rem] text-[var(--muted-foreground)]">
                    · 0 loaded ({totalLibraryEntries} entries available — click a book or create a Compendium)
                  </span>
                ) : null}
              </div>
            ) : null}

            {graphQuery.isLoading ? (
              <div className="rounded-lg border border-[var(--border)] p-6 text-sm text-[var(--muted-foreground)]">
                Loading lorebook graph…
              </div>
            ) : graphQuery.error ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--destructive)]/40 p-4 text-sm"
              >
                <span>
                  {graphQuery.error instanceof Error ? graphQuery.error.message : "Could not load lorebook graph"}
                </span>
                <button
                  type="button"
                  disabled={graphQuery.isFetching}
                  className="mari-chrome-control mari-chrome-control--small"
                  onClick={handleRefresh}
                >
                  Try again
                </button>
              </div>
            ) : payload ? (
              view === "graph" ? (
                <LorebookGraph
                  onEntryTransferred={handleEntryTransferred}
                  compendium={activeCompendium}
                  onLorebooksChanged={notifyLorebooksChanged}
                  payload={payload}
                  selectedLorebookIds={managedSet}
                  collapsedLorebookIds={collapsedLorebookIds}
                  onToggleCollapseLorebook={toggleCollapseLorebook}
                  onOpenLorebook={props.onOpenLorebook}
                  onOpenCharacter={props.onOpenCharacter}
                  onOpenPersona={props.onOpenPersona}
                  search={search}
                  selectedNodeRef={selectedNodeRef}
                  onSelectNodeRef={setSelectedNodeRef}
                  simHighlight={simHighlight}
                  onClearSimHighlight={() => setSimHighlight(null)}
                  onRefresh={handleRefresh}
                  refreshing={graphQuery.isFetching}
                  onCreateEntry={payload.lorebooks.length > 0 ? () => setCreateEntryOpen(true) : undefined}
                  onBackToSimulate={() => {
                    setSettingsSection("world");
                    setSettingsTab("simulate");
                    setView("settings");
                  }}
                  savingRefs={savingRefs}
                  onSaveRelationships={saveRelationships}
                  onBatchSaveRelationships={batchSaveRelationships}
                  onUpdateEntry={updateEntry}
                  onBulkUpdateEntryTag={bulkUpdateEntryTag}
                  onBulkDeleteEntries={bulkDeleteEntries}
                />
              ) : view === "activity" ? (
                <ActivityPanel
                  currentChatId={chatId}
                  liveRetrieval={liveStatusQuery.data?.liveRetrieval}
                  onInspectNode={(ref) => {
                    setSelectedNodeRef(ref);
                    setView("graph");
                  }}
                  entryText={(ref) => loreTextByRef.get(ref) ?? null}
                />
              ) : view === "settings" ? (
                <div className="space-y-3">
                  {settingsNavigation}
                  {settingsSection === "world" &&
                  activeCompendium &&
                  settingsScope === "compendium" &&
                  settingsQuery.data ? (
                    <CompendiumSettingsPanel
                      key={activeCompendium.id}
                      compendium={activeCompendium}
                      compendiums={compendiums}
                      defaults={settingsQuery.data}
                      nodes={payload.nodes}
                      onDirtyChange={setSettingsDirty}
                      onTabChange={setSettingsTab}
                      initialTab={
                        settingsTab === "categories" ||
                        settingsTab === "placement" ||
                        settingsTab === "loresmith" ||
                        settingsTab === "simulate"
                          ? settingsTab
                          : "recall"
                      }
                      simulatePanel={simulation}
                      onSave={async (overrides, expectedRevision) => {
                        const saved = await updateCompendiumApi(activeCompendium.id, { overrides, expectedRevision });
                        queryClient.setQueryData<LmCompendium[]>(lmQueryKeys.compendiums, (previous) =>
                          previous?.map((item) => (item.id === saved.id ? saved : item)),
                        );
                        if (activeCompendiumIdRef.current === saved.id) {
                          setSimHighlight(null);
                        }
                        await Promise.all([
                          queryClient.invalidateQueries({ queryKey: lmQueryKeys.compendiums }),
                          queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-pending"] }),
                          queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-untidied"] }),
                        ]);
                        return saved;
                      }}
                    />
                  ) : (
                    <SettingsPanel
                      key={settingsSection}
                      section={settingsSection}
                      nodes={payload.nodes}
                      compendiums={compendiums}
                      tab={settingsSection === "agent" ? agentSettingsTab : settingsTab}
                      onTabChange={settingsSection === "agent" ? setAgentSettingsTab : setSettingsTab}
                      onDirtyChange={setSettingsDirty}
                      simulatePanel={simulation}
                    />
                  )}
                </div>
              ) : (
                <ReviewPanel
                  draftCache={reviewDraftCache.current}
                  payload={payload}
                  compendium={activeCompendium}
                  onInspectNode={(ref) => {
                    setSelectedNodeRef(ref);
                    setView("graph");
                  }}
                />
              )
            ) : null}
          </>
        )}

        <CompendiumModal
          open={compendiumModal.open}
          compendium={compendiumModal.editing}
          lorebooks={payload?.lorebooks ?? []}
          loadedEntries={modalLoadedEntries}
          characters={modalCharacters}
          personas={modalPersonas}
          saving={savingCompendium}
          onClose={() => setCompendiumModal({ open: false, editing: null })}
          onOpenSettings={() => {
            const editing = compendiumModal.editing;
            if (!editing) return;
            void navigateSettings(() => {
              setCompendiumModal({ open: false, editing: null });
              openCompendiumWorkbench(editing);
              setSettingsScope("compendium");
              setSettingsSection("world");
              setView("settings");
            });
          }}
          onSave={handleSaveCompendium}
          onDelete={handleDeleteCompendium}
          onImported={async (result) => {
            await queryClient.invalidateQueries({ queryKey: lmQueryKeys.compendiums });
            await queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
            await notifyLorebooksChanged();
            setCompendiumModal({ open: false, editing: null });
            openCompendiumWorkbench(result.compendium);
          }}
        />

        <CreateEntryModal
          open={createEntryOpen}
          compendiumId={activeCompendium?.id ?? null}
          graphNodes={payload?.nodes ?? []}
          lorebooks={visibleLorebooks.length > 0 ? visibleLorebooks : (payload?.lorebooks ?? [])}
          defaultLorebookId={visibleLorebooks[0]?.id ?? payload?.lorebooks[0]?.id ?? null}
          placementGroups={effectiveSettings.placement.groups}
          sheetOverrides={effectiveSettings.sheets}
          onClose={() => setCreateEntryOpen(false)}
          onCreated={(entryId) => {
            setSelectedNodeRef(`lore:${entryId}`);
            setView("graph");
            void notifyLorebooksChanged();
            void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
            void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-pending"] });
            toast.success("Entry created");
          }}
        />
      </div>
    </div>
  );
}
