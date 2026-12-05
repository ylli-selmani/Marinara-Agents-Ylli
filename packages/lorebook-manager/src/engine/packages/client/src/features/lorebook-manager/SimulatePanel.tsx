import { planLorebookPlacement } from "../../../../shared/src/features/agents/lorebook-manager/placement.js";
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, FileText, Network, RotateCcw, Sparkles } from "lucide-react";
import { cardStateFields } from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
import { simulateLorebookRetrieval } from "../../../../shared/src/features/agents/lorebook-manager/retrieval.js";
import { relatedSummarySettingsFromRecall } from "../../../../shared/src/features/agents/lorebook-manager/summary-settings.js";
import type {
  LmEntityNode,
  LmEntryNode,
  LmGraphPayload,
  LmRetrievalActivatedItem,
  LmRetrievalInput,
  LmCompendium,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { countBlockLinks } from "../../../../shared/src/features/agents/lorebook-manager/related-summaries.js";
import { fetchSettings, fetchSemanticScores, lmQueryKeys, type LmEntryPatch } from "./api";
import { LmSelect } from "./LmSelect";
import { useCompactViewport } from "./useCompactViewport";
import { useFillHeight } from "./useFillHeight";
import { EntryReaderModal, type EntryReaderModalProps } from "./EntryReaderModal";
import { resolveCompendiumSettings } from "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js";

export type SimGraphHighlight = {
  directRefs: ReadonlySet<string>;
  oneHopRefs: ReadonlySet<string>;
  suppressedRefs: ReadonlySet<string>;
  seedRefs: ReadonlySet<string>;
  summary: string;
};

export interface SimulatePanelProps {
  compendium?: LmCompendium | null;
  embedded?: boolean;
  payload: LmGraphPayload;
  managedLorebookIds: ReadonlySet<string>;
  config: LmRetrievalInput;
  onChangeConfig: (next: LmRetrievalInput) => void;
  savingRefs: ReadonlySet<string>;
  onOpenLorebook?: (lorebookId: string, entryId?: string) => void;
  onUpdateEntry: (entry: LmEntryNode, patch: LmEntryPatch) => Promise<void>;
  onHighlightOnGraph: (highlight: SimGraphHighlight) => void;
  onInspectNode: (ref: string) => void;
  /** The Compendium's meaning-match switch; Simulate then asks the server for the same similarities a turn uses. */
  semanticEnabled?: boolean;
  onEntryTransferred?: EntryReaderModalProps["onEntryTransferred"];
  compendiumLorebookIds?: readonly string[];
}

const SIM_STYLE = `
[data-lm-sim-grid] {
  display: grid;
  gap: 0.875rem;
}
@media (min-width: 64rem) {
  [data-lm-sim-grid] {
    grid-template-columns: minmax(19rem, 25rem) minmax(0, 1fr);
    align-items: start;
  }
}
`;

/** "12 link names, 4 related summaries (~310 tokens)": names and summaries apart, also when one of them is 0 (R2). */
export function linksCountLabel(names: number, summaries: number, tokens?: number): string {
  const parts = [
    ...(names > 0 ? [`${names} link ${names === 1 ? "name" : "names"}`] : []),
    ...(summaries > 0 ? [`${summaries} related ${summaries === 1 ? "summary" : "summaries"}`] : []),
  ];
  return `${parts.join(", ")}${tokens === undefined ? "" : ` (~${tokens.toLocaleString()} tokens)`}`;
}

export const TIER_LABEL: Record<LmRetrievalActivatedItem["tier"], string> = {
  constant: "Constant",
  location: "Location",
  card: "Card state",
  direct: "Direct",
  graph_1hop: "Linked",
};

export const REASON_BADGE_STYLE: Record<string, { border: string; text: string }> = {
  constant: { border: "var(--border)", text: "var(--foreground)" },
  keyword: { border: "#22c55e", text: "#22c55e" },
  location: { border: "#14b8a6", text: "#14b8a6" },
  bm25: { border: "#3b82f6", text: "#60a5fa" },
  semantic: { border: "#f59e0b", text: "#fbbf24" },
  graph_1hop: { border: "#a855f7", text: "#c084fc" },
  primed: { border: "#38bdf8", text: "#7dd3fc" },
  card_sheet: { border: "#06b6d4", text: "#22d3ee" },
  card_inherited: { border: "#06b6d4", text: "#22d3ee" },
};

/** Number input that clamps on commit (blur/Enter) instead of every keystroke, so "1500" can be typed. */
function ClampedNumberInput({
  value,
  min,
  max,
  step,
  ariaLabel,
  className,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  ariaLabel: string;
  className: string;
  onCommit: (next: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const next = Number(draft);
    setDraft(null);
    if (draft.trim() !== "" && Number.isFinite(next)) onCommit(Math.max(min, Math.min(max, next)));
  };
  return (
    <input
      type="number"
      aria-label={ariaLabel}
      min={min}
      max={max}
      step={step}
      value={draft ?? value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
      className={className}
    />
  );
}

export function SimulatePanel({
  compendium,
  embedded = false,
  onEntryTransferred,
  compendiumLorebookIds,
  payload,
  managedLorebookIds,
  config,
  onChangeConfig,
  savingRefs,
  onOpenLorebook,
  onUpdateEntry,
  onHighlightOnGraph,
  onInspectNode,
  semanticEnabled = false,
}: SimulatePanelProps) {
  const compact = useCompactViewport();
  const fillRef = useFillHeight<HTMLDivElement>({ enabled: !embedded && !compact });
  const settingsQuery = useQuery({ queryKey: lmQueryKeys.settings, queryFn: fetchSettings });
  const effectiveSettings = useMemo(
    () => (settingsQuery.data ? resolveCompendiumSettings(settingsQuery.data, compendium?.overrides) : null),
    [settingsQuery.data, compendium?.overrides],
  );
  const [presetOutlets, setPresetOutlets] = useState("");
  const [placementView, setPlacementView] = useState(false);
  const [showSuppressed, setShowSuppressed] = useState(true);
  // The entry window owns its own Escape (EntryReaderModal's useGuardedClose).
  const [readerState, setReaderState] = useState<{ ref: string; mode: "read" | "edit" } | null>(null);

  const characterCards = useMemo(
    () =>
      payload.nodes
        .filter((node): node is LmEntityNode => node.nodeType === "character")
        .sort((a, b) => a.name.localeCompare(b.name)),
    [payload.nodes],
  );
  const personas = useMemo(
    () =>
      payload.nodes
        .filter((node): node is LmEntityNode => node.nodeType === "persona")
        .sort((a, b) => a.name.localeCompare(b.name)),
    [payload.nodes],
  );

  const loadedEntryCount = useMemo(
    () =>
      payload.nodes.filter(
        (node) =>
          node.nodeType === "lore" && (managedLorebookIds.size === 0 || managedLorebookIds.has(node.lorebookId)),
      ).length,
    [payload.nodes, managedLorebookIds],
  );

  // Wait for a pause in typing before embedding the scene text.
  const [settledQuery, setSettledQuery] = useState(config.queryText);
  useEffect(() => {
    const timer = setTimeout(() => setSettledQuery(config.queryText), 500);
    return () => clearTimeout(timer);
  }, [config.queryText]);
  const semanticBookIds = useMemo(() => [...managedLorebookIds].sort(), [managedLorebookIds]);
  const semanticQuery = useQuery({
    queryKey: lmQueryKeys.semanticScores(semanticBookIds.join(","), settledQuery.trim()),
    queryFn: () => fetchSemanticScores(semanticBookIds, settledQuery),
    enabled: semanticEnabled && semanticBookIds.length > 0 && settledQuery.trim().length > 0,
    staleTime: 60_000,
  });
  const semanticInfo = semanticEnabled ? semanticQuery.data?.info : undefined;

  const result = useMemo(
    () =>
      simulateLorebookRetrieval(
        payload,
        {
          ...config,
          ...(semanticInfo?.status === "used" ? { semanticScores: semanticQuery.data!.scores } : {}),
          cardStateFields: cardStateFields(effectiveSettings?.sheets),
          ...(effectiveSettings
            ? {
                relatedSummaries: relatedSummarySettingsFromRecall(effectiveSettings.recall),
              }
            : {}),
        },
        managedLorebookIds,
      ),
    [payload, config, managedLorebookIds, semanticInfo, semanticQuery.data, effectiveSettings],
  );

  const planned = useMemo(
    () =>
      planLorebookPlacement(
        result.activated,
        effectiveSettings?.placement,
        presetOutlets
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean),
      ),
    [result.activated, effectiveSettings?.placement, presetOutlets],
  );
  const displayItems = placementView
    ? [...planned.items].sort(
        (a, b) =>
          a.slotLabel.localeCompare(b.slotLabel) || (a.contribution.order ?? 100) - (b.contribution.order ?? 100),
      )
    : planned.items;

  const activeCardSet = useMemo(() => new Set(config.activeCharacterIds), [config.activeCharacterIds]);
  const nodesByRef = useMemo(() => new Map(payload.nodes.map((node) => [node.ref, node])), [payload.nodes]);

  const toggleCharacter = (id: string) => {
    const next = activeCardSet.has(id)
      ? config.activeCharacterIds.filter((item) => item !== id)
      : [...config.activeCharacterIds, id];
    onChangeConfig({ ...config, activeCharacterIds: next });
  };

  const budgetPercent = Math.min(100, Math.round((result.totalTokens / Math.max(1, result.tokenBudget)) * 100));
  const linkLines = countBlockLinks(result.relatedSummaries?.parents ?? []);
  const simulatedLinks = linksCountLabel(
    linkLines.names,
    linkLines.summaries,
    result.relatedSummaries?.usedTokens ?? 0,
  );

  const buildHighlight = (): SimGraphHighlight => {
    const directRefs = new Set<string>();
    const oneHopRefs = new Set<string>();
    for (const item of result.activated) {
      if (item.tier === "graph_1hop") oneHopRefs.add(item.entry.ref);
      else directRefs.add(item.entry.ref);
    }
    const suppressedRefs = new Set(
      result.suppressed
        .filter(
          (item) =>
            item.reason === "excluded_by_card" ||
            item.reason === "needs" ||
            item.reason === "over_budget" ||
            item.reason === "hop_limit",
        )
        .map((item) => item.entry.ref),
    );
    const seedRefs = new Set([...result.cardInheritedSeedRefs, ...config.activeCharacterIds.map((id) => `char:${id}`)]);
    return {
      directRefs,
      oneHopRefs,
      suppressedRefs,
      seedRefs,
      summary: `${directRefs.size} direct · ${oneHopRefs.size} linked · ~${result.totalTokens}/${result.tokenBudget} tok`,
    };
  };

  // Only clears the scene fields; budgets and per-book caps (possibly from a Compendium) stay as configured.
  const resetInputs = () =>
    onChangeConfig({
      ...config,
      queryText: "",
      activeCharacterIds: [],
      activePersonaId: null,
      activeLocationText: "",
    });

  const readerNode = readerState ? (nodesByRef.get(readerState.ref) ?? null) : null;

  return (
    <div data-lm-sim-grid>
      <style>{SIM_STYLE}</style>

      {/* Left column: test scene & simulation parameters */}
      <div className="space-y-3 rounded-lg border border-[var(--border)] bg-[var(--card)]/70 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Simulate Retrieval (Stage 1 pure code)</h2>
            <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
              Instant local pass across {loadedEntryCount} loaded entries — 0 LLM calls.
            </p>
          </div>
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            onClick={resetInputs}
            title="Clear simulation inputs"
          >
            <RotateCcw size="0.75rem" />
            Reset
          </button>
        </div>

        <label className="block space-y-1 text-xs">
          <span className="font-medium text-[var(--muted-foreground)]">Sample scene / recent chat messages</span>
          <textarea
            rows={5}
            value={config.queryText}
            onChange={(event) => onChangeConfig({ ...config, queryText: event.target.value })}
            placeholder="Paste 1–5 recent messages or scene cues (e.g. Maren meets the harbor pilot at North Wharf before the night ferry departs...)"
            className="mari-chrome-field w-full rounded-lg p-2.5 text-xs leading-relaxed"
          />
        </label>

        {characterCards.length > 0 ? (
          <div className="space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-medium text-[var(--muted-foreground)]">Active Character Cards in chat</span>
              <span className="text-[0.6875rem] text-[var(--muted-foreground)]">
                {config.activeCharacterIds.length} active
              </span>
            </div>
            <div className="flex flex-wrap gap-1">
              {characterCards.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  aria-pressed={activeCardSet.has(card.id)}
                  onClick={() => toggleCharacter(card.id)}
                  className="mari-chrome-control mari-chrome-control--small text-xs"
                >
                  <span
                    aria-hidden="true"
                    className="inline-block size-2 rounded-sm"
                    style={{ background: "var(--lm-graph-card, #06b6d4)" }}
                  />
                  {card.name}
                </button>
              ))}
            </div>
            <p className="text-[0.65rem] text-[var(--muted-foreground)]">
              Active cards send only the configured, populated state lines of their excluded <code>represents</code>{" "}
              linked entries and inherit their links. Other excluded entries stay suppressed.
            </p>
          </div>
        ) : null}

        {personas.length > 0 ? (
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-[var(--muted-foreground)]">Active Persona (optional)</span>
            <LmSelect
              label="Active Persona"
              value={config.activePersonaId ?? ""}
              onChange={(nextValue) => onChangeConfig({ ...config, activePersonaId: nextValue || null })}
              className="mari-chrome-field h-8 w-full rounded px-2 text-xs"
              options={[
                { value: "", label: "None" },
                ...personas.map((persona) => ({ value: persona.id, label: persona.name })),
              ]}
            />
          </label>
        ) : null}

        <label className="block space-y-1 text-xs">
          <span className="font-medium text-[var(--muted-foreground)]">
            Active preset outlets (comma-separated, optional)
          </span>
          <input
            className="mari-chrome-field w-full rounded p-2 text-xs"
            value={presetOutlets}
            placeholder="memory_fragments, character"
            onChange={(event) => setPresetOutlets(event.target.value)}
          />
        </label>
        <label className="block space-y-1 text-xs">
          <span className="font-medium text-[var(--muted-foreground)]">Simulated active location (optional)</span>
          <input
            type="text"
            value={config.activeLocationText ?? ""}
            onChange={(event) => onChangeConfig({ ...config, activeLocationText: event.target.value })}
            placeholder="e.g. North Harbor"
            className="mari-chrome-field h-8 w-full rounded px-2.5 text-xs"
          />
        </label>

        <div className="flex flex-wrap items-center gap-4 text-xs">
          <label className="flex items-center gap-2">
            <span className="font-medium text-[var(--muted-foreground)]">Token budget</span>
            <ClampedNumberInput
              ariaLabel="Simulation token budget"
              min={100}
              max={32000}
              step={1}
              value={config.tokenBudget}
              onCommit={(next) => onChangeConfig({ ...config, tokenBudget: next })}
              className="mari-chrome-field h-8 w-24 rounded px-2 text-xs tabular-nums"
            />
          </label>

          <label
            className="flex items-center gap-2"
            title="Maximum linked neighbor entries pulled in past direct hits (0 disables link pulls)"
          >
            <span className="font-medium text-[var(--muted-foreground)]">Extra linked entries</span>
            <ClampedNumberInput
              ariaLabel="Extra linked entries"
              min={0}
              max={25}
              step={1}
              value={config.maxOneHop}
              onCommit={(next) => onChangeConfig({ ...config, maxOneHop: next })}
              className="mari-chrome-field h-8 w-16 rounded px-2 text-xs tabular-nums"
            />
          </label>

          <label
            className="flex items-center gap-2"
            title="Cap on non-keyword entries matched by shared wording and meaning (0 disables shared-word and meaning search)"
          >
            <span className="font-medium text-[var(--muted-foreground)]">Shared-word matches</span>
            <ClampedNumberInput
              ariaLabel="Shared-word matches"
              min={0}
              max={25}
              step={1}
              value={config.maxTextHits ?? 5}
              onCommit={(next) => onChangeConfig({ ...config, maxTextHits: next })}
              className="mari-chrome-field h-8 w-16 rounded px-2 text-xs tabular-nums"
            />
          </label>
        </div>

        <label className="flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
          <input
            type="checkbox"
            checked={config.respectBookBudgets !== false}
            onChange={(event) => onChangeConfig({ ...config, respectBookBudgets: event.target.checked })}
          />
          <span>Respect individual lorebook token budgets when set</span>
        </label>

        {config.bookTokenBudgets && Object.keys(config.bookTokenBudgets).length > 0 ? (
          <div className="rounded border border-[var(--border)] bg-[var(--background)]/40 px-2.5 py-1.5 text-[0.6875rem] text-[var(--muted-foreground)]">
            Compendium per-book caps:{" "}
            {Object.entries(config.bookTokenBudgets)
              .map(([bookId, cap]) => {
                const name = payload.lorebooks.find((book) => book.id === bookId)?.name ?? bookId;
                return `${name} (${cap} tok)`;
              })
              .join(", ")}
          </div>
        ) : null}
      </div>

      {/* Right column: activation results & provenance */}
      <div
        ref={fillRef}
        data-lm-sim-results
        className={`space-y-3 rounded-lg border border-[var(--border)] bg-[var(--card)]/70 p-3.5 ${embedded ? "" : "overflow-y-auto"}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              <span>Activated ({result.activated.length})</span>
              <span className="text-xs font-normal text-[var(--muted-foreground)]">
                ~{result.totalTokens} / {result.tokenBudget} tokens ({budgetPercent}%) · {result.durationMs.toFixed(1)}{" "}
                ms
                {result.relatedSummaries?.usedTokens ? ` · ${simulatedLinks}` : ""}
              </span>
            </div>
            <div className="h-1.5 w-56 max-w-full overflow-hidden rounded-full bg-[var(--border)]">
              <div
                className="h-full rounded-full bg-[var(--primary)] transition-all"
                style={{ width: `${budgetPercent}%` }}
              />
            </div>
          </div>

          <label className="flex items-center gap-1.5 text-xs">
            <input
              type="checkbox"
              checked={placementView}
              onChange={(event) => setPlacementView(event.target.checked)}
            />{" "}
            Sort by placement
          </label>
          <button
            type="button"
            disabled={result.activated.length === 0 && result.suppressed.length === 0}
            onClick={() => onHighlightOnGraph(buildHighlight())}
            className="mari-chrome-control mari-chrome-control--small disabled:opacity-45"
          >
            <Network size="0.875rem" />
            Highlight on Graph
          </button>
        </div>

        {result.cardInheritedSeedRefs.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 rounded border border-cyan-500/35 bg-cyan-500/10 px-2.5 py-1.5 text-xs">
            <Sparkles size="0.8rem" className="shrink-0 text-cyan-400" />
            <span>
              Inherited links from{" "}
              {result.cardInheritedSeedRefs.map((ref) => nodesByRef.get(ref)?.name ?? ref).join(", ")} while active
              card(s) are in context.
            </span>
          </div>
        ) : null}

        {loadedEntryCount === 0 ? (
          <div className="rounded border border-[var(--border)] p-4 text-xs text-[var(--muted-foreground)]">
            No lorebooks loaded yet. Opt a lorebook in above to test Stage 1 retrieval against its entries.
          </div>
        ) : result.activated.length === 0 && result.suppressed.length > 0 ? (
          <div className="rounded border border-[var(--border)] p-4 text-xs text-[var(--muted-foreground)]">
            Entries matched, but none were activated (token budgets or filters suppressed them). See the suppressed list
            below.
          </div>
        ) : result.activated.length === 0 ? (
          <div className="rounded border border-[var(--border)] p-4 text-xs text-[var(--muted-foreground)]">
            No entries matched yet. Enter keywords, story cues, or toggle an active Character Card or location to test
            activation and linked graph expansion.
          </div>
        ) : (
          <div className="space-y-1.5">
            {displayItems.map((plannedItem) => {
              const item = plannedItem.item;
              // An active card's linked entry with no current-state lines sends only its links (R1, R2).
              const block = result.relatedSummaries?.parents.find((parent) => parent.parentRef === item.entry.ref);
              const summaryOnly = block?.summaryOnly;
              // What goes before the links block: the entry text, or a card's state that replaces it.
              const sentBase = block ? block.baseInjectedContent : item.injectedContent;
              return (
                <div
                  key={item.entry.ref}
                  className="space-y-1 rounded border border-[var(--border)] bg-[var(--background)]/40 px-2.5 py-2 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setReaderState({ ref: item.entry.ref, mode: "read" })}
                          className="truncate text-left font-medium hover:underline"
                        >
                          {item.entry.name}
                        </button>
                        <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
                          {item.entry.lorebookName} · {TIER_LABEL[item.tier]}
                        </span>
                        {summaryOnly ? (
                          <span
                            className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]"
                            title="This card's linked entry has no current-state lines, so only its links are sent, never its own text."
                          >
                            Links only
                          </span>
                        ) : null}
                        <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
                          {plannedItem.slotLabel}{" "}
                          {plannedItem.contribution.groupTag ? `<${plannedItem.contribution.groupTag}>` : ""}
                        </span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 text-[0.6875rem] text-[var(--muted-foreground)]">
                      <span className="tabular-nums">~{item.tokens} tok</span>
                      <button
                        type="button"
                        title="Read or edit inline"
                        aria-label={`Read ${item.entry.name}`}
                        onClick={() => setReaderState({ ref: item.entry.ref, mode: "read" })}
                        className="p-0.5 hover:text-[var(--foreground)]"
                      >
                        <FileText size="0.8rem" />
                      </button>
                      <button
                        type="button"
                        title="Show in Graph"
                        aria-label={`Show ${item.entry.name} in Graph`}
                        onClick={() => onInspectNode(item.entry.ref)}
                        className="p-0.5 hover:text-[var(--foreground)]"
                      >
                        <Network size="0.8rem" />
                      </button>
                    </div>
                  </div>
                  <details>
                    <summary className="cursor-pointer text-[var(--muted-foreground)]">
                      Heading / content preview
                    </summary>
                    <pre className="whitespace-pre-wrap break-words text-xs">{plannedItem.content}</pre>
                  </details>
                  {/* Card/persona state replaces the entry text: show it without opening the preview. The links block
                      only follows it, and the preview above already holds it. */}
                  {!summaryOnly && sentBase !== undefined && sentBase !== item.entry.content ? (
                    <p className="whitespace-pre-wrap">Sends: {sentBase}</p>
                  ) : null}
                  <div className="flex flex-wrap gap-1">
                    {item.reasons.map((reason, idx) => {
                      const palette = REASON_BADGE_STYLE[reason.kind] ?? {
                        border: "var(--border)",
                        text: "var(--muted-foreground)",
                      };
                      return (
                        <span
                          key={`${item.entry.ref}-r-${idx}`}
                          style={{ borderColor: palette.border, color: palette.text }}
                          className="rounded border px-1.5 py-0.5 text-[0.625rem]"
                        >
                          {reason.detail}
                        </span>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {result.suppressed.length > 0 ? (
          <div className="space-y-1.5 border-t border-[var(--border)] pt-2">
            <button
              type="button"
              aria-expanded={showSuppressed}
              onClick={() => setShowSuppressed((v) => !v)}
              className="flex w-full items-center justify-between rounded px-1 py-0.5 text-xs font-medium text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
            >
              <span className="flex items-center gap-1">
                {showSuppressed ? <ChevronDown size="0.8rem" /> : <ChevronRight size="0.8rem" />}
                <span>Suppressed / Skipped ({result.suppressed.length})</span>
              </span>
            </button>
            {showSuppressed ? (
              <div className="space-y-1">
                {result.suppressed.map((item) => (
                  <div
                    key={`sup-${item.entry.ref}`}
                    className="flex items-center justify-between gap-2 rounded border border-dashed border-[var(--border)] px-2.5 py-1.5 text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => setReaderState({ ref: item.entry.ref, mode: "read" })}
                      className="min-w-0 flex-1 truncate text-left font-medium hover:underline"
                    >
                      {item.entry.name}
                    </button>
                    <span className="shrink-0 text-[0.6875rem] text-[var(--muted-foreground)]">
                      {item.reason === "group_excluded" ? "Exclusive group: " : ""}
                      {item.detail}
                    </span>
                    <button
                      type="button"
                      title="Show in Graph"
                      aria-label={`Show ${item.entry.name} in Graph`}
                      onClick={() => onInspectNode(item.entry.ref)}
                      className="shrink-0 p-0.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                    >
                      <Network size="0.75rem" />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <EntryReaderModal
        placementGroups={effectiveSettings?.placement.groups}
        sheetOverrides={effectiveSettings?.sheets}
        lorebooks={payload.lorebooks}
        compendiumLorebookIds={compendiumLorebookIds}
        onEntryTransferred={onEntryTransferred}
        node={readerNode}
        initialMode={readerState?.mode ?? "read"}
        saving={Boolean(readerNode && savingRefs.has(readerNode.ref))}
        onClose={() => setReaderState(null)}
        onOpenLorebook={onOpenLorebook}
        onUpdateEntry={onUpdateEntry}
      />
    </div>
  );
}
