import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Network } from "lucide-react";
import type { LmLiveRunRecord } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { fetchLiveRuns, lmQueryKeys } from "./api";
import { useCompactViewport } from "./useCompactViewport";
import { useFillHeight } from "./useFillHeight";
import { LoresmithActivity } from "./LoresmithActivity";
import { REASON_BADGE_STYLE, TIER_LABEL, linksCountLabel } from "./SimulatePanel";

export interface ActivityPanelProps {
  /** The chat the agent page was opened from, preselected when it has runs. */
  currentChatId: string | null;
  /** False on Engines without Capability API 1.850: live retrieval is off there. */
  liveRetrieval: boolean | undefined;
  onInspectNode: (ref: string) => void;
  /** An entry's text from the open graph, for the rows whose sent text was the entry as stored. */
  entryText?: (ref: string) => string | null;
}

function formatWhen(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const seconds = Math.round((Date.now() - at.getTime()) / 1000);
  if (seconds < 45) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} h ago`;
  return at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

const SEMANTIC_STATUS_LABEL: Record<NonNullable<LmLiveRunRecord["semantic"]>["status"], string> = {
  off: "",
  used: "Meaning match",
  no_vectors: "Meaning match: no vectors yet, using keywords, shared words, and links",
  timeout: "Meaning match: timed out, using keywords, shared words, and links",
  error: "Meaning match failed, using keywords, shared words, and links",
};

const GATE_MODE_LABEL: Record<NonNullable<LmLiveRunRecord["gate"]>["mode"], string> = {
  decision: "Decision model",
  librarian: "Librarian",
};

/** One line on what the Stage 2 gate did this turn. */
function gateLine(gate: NonNullable<LmLiveRunRecord["gate"]>): string {
  const mode = GATE_MODE_LABEL[gate.mode];
  const dropped = gate.dropped.length;
  switch (gate.status) {
    case "used":
    case "cached": {
      const kept = gate.checked - dropped;
      const how = gate.status === "cached" ? "same answer as before" : `${gate.ms} ms`;
      const orphaned = gate.orphaned ?? [];
      const names =
        (dropped > 0 ? ` (dropped ${gate.dropped.map((item) => item.name).join(", ")})` : "") +
        (orphaned.length > 0
          ? `; also left out, linked only through those: ${orphaned.map((item) => item.name).join(", ")}`
          : "");
      return `${mode} kept ${kept} of ${gate.checked} loose matches${names} · ${how}`;
    }
    case "nothing_to_check":
      return `${mode}: no loose matches to check`;
    case "unavailable":
      return `${mode} unavailable, kept all${gate.detail ? `: ${gate.detail}` : ""}`;
    case "timeout":
      return `${mode} timed out after ${gate.ms} ms, kept all`;
    case "skipped":
      return `${mode} skipped, no time left this turn`;
    default:
      return `${mode} failed, kept all`;
  }
}

function RunCard({
  run,
  onInspectNode,
  entryText,
}: {
  run: LmLiveRunRecord;
  onInspectNode: (ref: string) => void;
  entryText?: (ref: string) => string | null;
}) {
  const semantic = run.semantic && run.semantic.status !== "off" ? run.semantic : null;
  // Past the Engine's 5 s contributor limit the Engine scanned the books itself, so this run's lore wasn't used.
  const overLimit = run.totalMs !== undefined && run.totalMs > 5000;
  const gateWarns = run.gate ? run.gate.status === "error" || run.gate.status === "timeout" : false;
  const gateDetail = run.gate ? (
    <p
      className={gateWarns ? "text-amber-400" : undefined}
      title={[run.gate.model, run.gate.detail].filter(Boolean).join(" · ") || undefined}
    >
      {gateLine(run.gate)}
    </p>
  ) : null;
  return (
    <div className="space-y-1.5 rounded border border-[var(--border)] bg-[var(--background)]/40 px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium">{formatWhen(run.at)}</span>
          <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
            {run.compendiumName}
          </span>
        </div>
        <div className="flex items-center gap-2 text-[0.6875rem] tabular-nums text-[var(--muted-foreground)]">
          <span>
            {run.activated.length} {run.activated.length === 1 ? "entry" : "entries"}
          </span>
          <span>
            ~{run.totalTokens.toLocaleString()} / {run.tokenBudget.toLocaleString()} tokens
          </span>
          {run.linkNameCount || run.relatedSummaryCount ? (
            <span>
              {linksCountLabel(run.linkNameCount ?? 0, run.relatedSummaryCount ?? 0, run.relatedSummaryTokens ?? 0)}
            </span>
          ) : null}
          {overLimit ? (
            <span
              className="text-amber-400"
              title={`Over the Engine's 5 s limit: the Engine used its own lorebook scan this turn (Stage 1 ${run.durationMs} ms)`}
            >
              {run.totalMs} ms
            </span>
          ) : null}
        </div>
      </div>
      {run.reused ? (
        <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
          Same moment as the run before (a swipe, or the send after Peek): the same lore, nothing ran again.
        </p>
      ) : null}
      {gateWarns ? <div className="text-[0.6875rem]">{gateDetail}</div> : null}
      {/* Precedent: SimulatePanel's "Heading / content preview" fold. */}
      <details className="text-[0.6875rem] text-[var(--muted-foreground)]">
        <summary className="cursor-pointer">Details</summary>
        <div className="mt-1 space-y-1">
          {run.totalMs !== undefined ? (
            <p className="tabular-nums">
              Stage 1 {run.durationMs} ms, whole turn {run.totalMs} ms
            </p>
          ) : (
            <p className="tabular-nums">{run.durationMs} ms</p>
          )}
          {semantic ? (
            <p title={semantic.detail ?? undefined}>
              {semantic.status === "no_vectors" && semantic.detail
                ? `Meaning match: ${semantic.detail}`
                : SEMANTIC_STATUS_LABEL[semantic.status]}
              {semantic.status === "used" || semantic.status === "timeout" ? ` · ${semantic.embedMs} ms` : ""}
              {semantic.vectorCount > 0 ? ` · ${semantic.vectorCount} vectors` : ""}
              {semantic.missingCount > 0 ? ` · ${semantic.missingCount} still vectorizing` : ""}
            </p>
          ) : null}
          {gateWarns ? null : gateDetail}
        </div>
      </details>
      {run.location ? (
        <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
          {run.location.source === "world_maps" ? "World Maps" : "World State"}: {run.location.text || "unnamed place"}
          {run.location.source === "world_maps"
            ? ` · ${run.location.linkedEntryCount} linked ${run.location.linkedEntryCount === 1 ? "entry" : "entries"}`
            : ""}
        </p>
      ) : null}
      {run.activated.length === 0 ? (
        <p className="text-[var(--muted-foreground)]">
          {run.skipped?.length
            ? "Entries matched, but none fit the budget. See what was skipped."
            : `Nothing matched the last ${run.queryMessageCount} ${run.queryMessageCount === 1 ? "message" : "messages"}.`}
        </p>
      ) : (
        <div className="space-y-1">
          {run.activated.map((item) => (
            <EntryRow
              key={item.ref}
              item={item}
              text={item.injectedContent ?? entryText?.(item.ref) ?? null}
              onInspectNode={onInspectNode}
            />
          ))}
        </div>
      )}
      {run.primed?.length ? (
        <PrimedFold primed={run.primed} primedMore={run.primedMore} onInspectNode={onInspectNode} />
      ) : null}
      {run.skipped?.length ? (
        // Precedent: SimulatePanel's "Suppressed / Skipped" rows (dashed), in RunCard's Details fold.
        <details className="text-[0.6875rem]">
          <summary className="cursor-pointer text-[var(--muted-foreground)]">
            Skipped by budget ({run.skipped.length + (run.skippedMore ?? 0)})
          </summary>
          <div className="mt-1 space-y-1">
            {run.skipped.map((item) => (
              <div
                key={`skip-${item.ref}`}
                className="flex items-center justify-between gap-2 rounded border border-dashed border-[var(--border)] px-2.5 py-1.5"
              >
                <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
                <span className="shrink-0 text-[var(--muted-foreground)]">
                  {item.detail} · ~{item.tokens.toLocaleString()} tokens
                </span>
                <button
                  type="button"
                  title="Show in Graph"
                  aria-label={`Show ${item.name} in Graph`}
                  onClick={() => onInspectNode(item.ref)}
                  className="shrink-0 p-0.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                >
                  <Network size="0.75rem" />
                </button>
              </div>
            ))}
            {run.skippedMore ? <p className="text-[var(--muted-foreground)]">and {run.skippedMore} more</p> : null}
          </div>
        </details>
      ) : null}
    </div>
  );
}

function PrimedFold({
  primed,
  primedMore,
  onInspectNode,
}: {
  primed: NonNullable<LmLiveRunRecord["primed"]>;
  primedMore?: number;
  onInspectNode: (ref: string) => void;
}) {
  const total = primed.length + (primedMore ?? 0);
  const summaryCount = primed.filter((item) => item.hasSummary).length;
  return (
    <details className="text-[0.6875rem]">
      <summary className="cursor-pointer text-[var(--muted-foreground)]">
        Primed &amp; related summaries ({total}
        {summaryCount > 0 ? ` · ${summaryCount} with summary` : ""})
      </summary>
      <div className="mt-1 space-y-1">
        {primed.map((item) => {
          const provenance = item.summaryUnder
            ? `Summary under ${item.summaryUnder} (${item.relation})`
            : item.primedBy
              ? `Primed by ${item.primedBy} (${item.relation})`
              : item.relation;
          return (
            <div
              key={`primed-${item.ref}`}
              className="space-y-0.5 rounded border border-dashed border-[var(--border)] px-2.5 py-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="truncate font-medium">{item.name}</span>
                  <span
                    style={
                      item.hasSummary
                        ? { borderColor: "#38bdf8", color: "#7dd3fc" }
                        : { borderColor: "var(--border)", color: "var(--muted-foreground)" }
                    }
                    className="rounded border px-1.5 py-0.5 text-[0.625rem]"
                  >
                    {item.hasSummary ? "Summary sent" : "Primed"}
                  </span>
                  {item.lorebookName ? (
                    <span className="text-[0.625rem] text-[var(--muted-foreground)]">{item.lorebookName}</span>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1.5 text-[var(--muted-foreground)]">
                  <span className="max-w-[16rem] truncate text-[0.625rem]" title={provenance}>
                    {provenance}
                  </span>
                  <button
                    type="button"
                    title="Show in Graph"
                    aria-label={`Show ${item.name} in Graph`}
                    onClick={() => onInspectNode(item.ref)}
                    className="shrink-0 p-0.5 hover:text-[var(--foreground)]"
                  >
                    <Network size="0.75rem" />
                  </button>
                </div>
              </div>
              {item.summary ? <p className="text-[0.625rem] text-[var(--muted-foreground)]">{item.summary}</p> : null}
            </div>
          );
        })}
        {primedMore ? <p className="text-[var(--muted-foreground)]">and {primedMore} more</p> : null}
      </div>
    </details>
  );
}

/**
 * One entry the turn sent. Every row opens to its text (Gate 2: only rows with related summaries opened, since only
 * their sent text differed from the entry); the sent text when it differed, else the entry as the open graph has it,
 * then its links block (R2: stored apart from the text).
 */
function EntryRow({
  item,
  text,
  onInspectNode,
}: {
  item: LmLiveRunRecord["activated"][number];
  text: string | null;
  onInspectNode: (ref: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const links =
    item.linkNames || item.relatedSummaryLines
      ? linksCountLabel(item.linkNames ?? 0, item.relatedSummaryLines ?? 0)
      : "";
  const showBreakdown =
    item.score !== undefined || item.reasons.some((reason) => reason.score !== undefined || Boolean(reason.fromRef));
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="space-y-1 border-t border-[var(--border)] pt-1 first:border-t-0 first:pt-0"
    >
      <summary className="cursor-pointer list-none space-y-1 [&::-webkit-details-marker]:hidden">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <ChevronRight
              size={12}
              aria-hidden="true"
              className="shrink-0 text-[var(--muted-foreground)]"
              style={{ transform: open ? "rotate(90deg)" : undefined, transition: "transform 150ms ease" }}
            />
            <span className="truncate font-medium">{item.name}</span>
            {item.slotLabel ? (
              <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
                {item.slotLabel}
                {item.groupTag ? ` · <${item.groupTag}>` : ""}
              </span>
            ) : null}
            <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
              {item.lorebookName} · {TIER_LABEL[item.tier] ?? item.tier}
            </span>
            {links ? (
              <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
                + {links}
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5 text-[0.6875rem] text-[var(--muted-foreground)]">
            <span className="tabular-nums">~{item.tokens.toLocaleString()} tokens</span>
            <button
              type="button"
              title="Show in Graph"
              aria-label={`Show ${item.name} in Graph`}
              onClick={(event) => {
                // Inside the summary: show the entry without folding the row.
                event.preventDefault();
                onInspectNode(item.ref);
              }}
              className="p-0.5 hover:text-[var(--foreground)]"
            >
              <Network size="0.8rem" />
            </button>
          </div>
        </div>
        {item.reasons.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {item.reasons.map((reason, index) => {
              const palette = REASON_BADGE_STYLE[reason.kind] ?? {
                border: "var(--border)",
                text: "var(--muted-foreground)",
              };
              return (
                <span
                  key={`${item.ref}-r-${index}`}
                  style={{ borderColor: palette.border, color: palette.text }}
                  className="rounded border px-1.5 py-0.5 text-[0.625rem]"
                >
                  {reason.detail}
                </span>
              );
            })}
          </div>
        ) : null}
      </summary>
      {showBreakdown ? (
        <div className="space-y-1 rounded border border-[var(--border)] bg-[var(--background)]/60 px-2 py-1.5 text-[0.6875rem]">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[var(--muted-foreground)]">
            <span className="font-medium text-[var(--foreground)]">Match breakdown</span>
            <span className="tabular-nums">
              {item.score !== undefined ? `Total score: ${item.score} · ` : ""}Tier:{" "}
              {TIER_LABEL[item.tier] ?? item.tier}
            </span>
          </div>
          {item.reasons.length > 0 ? (
            <div className="space-y-0.5">
              {item.reasons.map((reason, index) => {
                const palette = REASON_BADGE_STYLE[reason.kind] ?? {
                  border: "var(--border)",
                  text: "var(--muted-foreground)",
                };
                return (
                  <div key={`${item.ref}-bd-${index}`} className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        style={{ borderColor: palette.border, color: palette.text }}
                        className="shrink-0 rounded border px-1 py-0 text-[0.5625rem] uppercase"
                      >
                        {reason.kind.replace(/_/gu, " ")}
                      </span>
                      <span className="truncate">{reason.detail}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 tabular-nums text-[var(--muted-foreground)]">
                      {reason.score !== undefined ? <span>+{reason.score}</span> : null}
                      {reason.fromRef ? (
                        <button
                          type="button"
                          title="Show boosting entry in Graph"
                          aria-label={`Show source for ${reason.detail} in Graph`}
                          onClick={(event) => {
                            event.stopPropagation();
                            onInspectNode(reason.fromRef!);
                          }}
                          className="p-0.5 hover:text-[var(--foreground)]"
                        >
                          <Network size="0.7rem" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
      {text === null ? (
        <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
          This entry isn&apos;t in the open graph. Open its Compendium to read it here.
        </p>
      ) : text ? (
        <p className="whitespace-pre-wrap">{text}</p>
      ) : null}
      {item.linksBlock ? <p className="whitespace-pre-wrap">{item.linksBlock}</p> : null}
    </details>
  );
}

/** What live retrieval put into each chat's recent turns. Precedent: the Simulate results list in this package. */
export function ActivityPanel({ currentChatId, liveRetrieval, onInspectNode, entryText }: ActivityPanelProps) {
  const compact = useCompactViewport();
  const fillRef = useFillHeight<HTMLDivElement>({ enabled: !compact });
  const runsQuery = useQuery({ queryKey: lmQueryKeys.runs, queryFn: fetchLiveRuns, refetchInterval: 15_000 });
  const chats = useMemo(() => runsQuery.data ?? [], [runsQuery.data]);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  // A chat button clicked: the Loresmith strip follows it instead of the open chat.
  const [pickedChat, setPickedChat] = useState(false);

  useEffect(() => {
    if (selectedChatId && chats.some((chat) => chat.chatId === selectedChatId)) return;
    const preferred = chats.find((chat) => chat.chatId === currentChatId) ?? chats[0];
    setSelectedChatId(preferred?.chatId ?? null);
  }, [chats, currentChatId, selectedChatId]);

  // Until a chat button is clicked, the list follows the open chat: switching chats moves it along (it stuck on the
  // old chat when both had runs).
  useEffect(() => {
    if (pickedChat || !currentChatId || !chats.some((chat) => chat.chatId === currentChatId)) return;
    setSelectedChatId(currentChatId);
  }, [chats, currentChatId, pickedChat]);

  const selected = chats.find((chat) => chat.chatId === selectedChatId) ?? null;

  return (
    <div className="space-y-3 pr-1" ref={fillRef} style={compact ? undefined : { overflowY: "auto" }}>
      {liveRetrieval === false ? (
        <div className="rounded border border-[var(--border)] p-3 text-xs text-[var(--muted-foreground)]">
          Live retrieval needs a newer Marinara Engine (Capability API 1.850). Until then the Engine injects your
          lorebooks itself, and Simulate shows what Lorebook Manager would pick.
        </div>
      ) : null}

      {/* The open chat even before it has retrieval runs; else the chat picked below. */}
      <LoresmithActivity
        showBackfill
        chatId={
          !pickedChat && currentChatId && !chats.some((chat) => chat.chatId === currentChatId)
            ? currentChatId
            : (selectedChatId ?? currentChatId)
        }
      />

      {chats.length > 0 ? (
        <div
          role="group"
          aria-label="Chat"
          className="flex flex-nowrap items-center gap-1 overflow-x-auto pb-1 sm:flex-wrap sm:overflow-visible sm:pb-0"
        >
          <span className="shrink-0 pr-0.5 text-[0.6875rem] text-[var(--muted-foreground)]">Chat:</span>
          {chats.map((chat) => (
            <button
              key={chat.chatId}
              type="button"
              className="mari-chrome-control mari-chrome-control--small shrink-0 whitespace-nowrap"
              aria-pressed={chat.chatId === selectedChatId}
              onClick={() => {
                setSelectedChatId(chat.chatId);
                setPickedChat(true);
              }}
            >
              {chat.chatName}
            </button>
          ))}
        </div>
      ) : null}

      {runsQuery.error ? (
        <div role="alert" className="rounded-lg border border-[var(--destructive)]/40 p-4 text-sm">
          {runsQuery.error instanceof Error ? runsQuery.error.message : "Could not load activity"}
        </div>
      ) : runsQuery.isLoading ? null : !selected ? (
        <div className="rounded border border-[var(--border)] p-4 text-xs text-[var(--muted-foreground)]">
          No retrieval runs yet. Bind a Compendium to a chat and send a message: each turn&apos;s picks show up here,
          with why each entry was chosen.
        </div>
      ) : (
        <div className="space-y-1.5">
          {selected.runs.map((run) => (
            <RunCard key={run.at} run={run} onInspectNode={onInspectNode} entryText={entryText} />
          ))}
        </div>
      )}
    </div>
  );
}
