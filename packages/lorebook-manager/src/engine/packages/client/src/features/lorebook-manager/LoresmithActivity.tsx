import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import type {
  LmLoresmithRunRecord,
  LmLoresmithRunStatus,
  LmProposal,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { confirmWithHostOrBrowser } from "./host-components";
import { useCompactViewport } from "./useCompactViewport";
import {
  fetchLoresmithBackfill,
  changeLoresmithBackfill,
  decideProposalApi,
  fetchLoresmithRuns,
  fetchProposals,
  lmQueryKeys,
  runLoresmithApi,
} from "./api";

// Loresmith's recent runs for one chat, above the retrieval runs. Precedent: the gate line and RunCard in
// ActivityPanel (same card border, same muted one-liners).

const STATUS_TEXT: Record<LmLoresmithRunStatus, string> = {
  done: "Read the chat",
  failed: "Failed",
  unavailable: "No model connection",
  off: "Off for this chat",
  not_bound: "No Compendium on this chat",
  reply_pending: "Waiting for the reply to settle",
  cooling_down: "Paused after a failure",
  nothing_new: "Nothing new to read",
  not_due: "Not due yet",
};

function runLine(run: LmLoresmithRunRecord, proposals: readonly LmProposal[]): string {
  if (run.status !== "done") return run.detail ? `${STATUS_TEXT[run.status]}: ${run.detail}` : STATUS_TEXT[run.status];
  const parts = [`${run.messageCount} ${run.messageCount === 1 ? "message" : "messages"}`];
  const made = run.updates + run.creates;
  const applied = run.proposalIds.filter((id) =>
    proposals.some((proposal) => proposal.id === id && proposal.appliedBy === "automatic"),
  ).length;
  parts.push(
    made === 0
      ? "nothing to suggest"
      : applied > 0
        ? `${applied} applied automatically${made > applied ? `, ${made - applied} to Review` : ""}`
        : `${run.updates} ${run.updates === 1 ? "update" : "updates"}, ${run.creates} new ${run.creates === 1 ? "entry" : "entries"} to Review`,
  );
  if (run.skipped.length > 0) parts.push(`${run.skipped.length} left out`);
  if (run.trigger === "range" && run.detail) parts.unshift(run.detail);
  return parts.join(" · ");
}

function AutomaticChange({ proposal }: { proposal: LmProposal }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [undone, setUndone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isUndone = undone || proposal.status === "undone";
  const summary =
    proposal.kind === "create_entry"
      ? String(proposal.patch.content ?? "")
      : Array.isArray(proposal.patch.newFacts)
        ? proposal.patch.newFacts.join(" ")
        : proposal.reason;
  const undo = async () => {
    setBusy(true);
    setError(null);
    try {
      await decideProposalApi(proposal.id, "undo");
      setUndone(true);
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not undo this change");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1.5 rounded border border-[var(--border)] bg-[var(--background)]/40 px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">Applied automatically: {proposal.entryName}</span>
        <button
          type="button"
          disabled={busy || isUndone}
          onClick={() => void undo()}
          className="mari-chrome-control mari-chrome-control--small disabled:opacity-45"
        >
          {isUndone ? "Undone" : "Undo"}
        </button>
      </div>
      <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
        {summary.length > 200 ? `${summary.slice(0, 200)}…` : summary}
      </p>
      {error ? (
        <p role="alert" className="text-[var(--destructive)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Activity and the narrow chat card may both be mounted; either can keep the icon busy.
const busyOwners = new Map<string, Set<object>>();

/** Lights the chat's Agent activity icon while a run is in flight (Capability API 1.820; older Engines leave it out). */
function setBusy(chatId: string, busy: boolean) {
  const host = (
    globalThis as {
      __MARINARA_HOST__?: {
        stores?: {
          agent?: {
            getState?: () => { setPackageActivity?: (id: string, chat: string, s: { busy: boolean }) => void };
          };
        };
      };
    }
  ).__MARINARA_HOST__;
  host?.stores?.agent?.getState?.().setPackageActivity?.("lorebook-manager", chatId, { busy });
}

export function LoresmithActivity({
  chatId,
  title = "Loresmith",
  showBackfill = false,
}: {
  chatId: string | null;
  title?: string;
  showBackfill?: boolean;
}) {
  const queryClient = useQueryClient();
  const runsQuery = useQuery({
    queryKey: lmQueryKeys.loresmithRuns,
    queryFn: fetchLoresmithRuns,
    refetchInterval: 15_000,
  });
  const [running, setRunning] = useState<string | null>(null);
  const [changingBackfill, setChangingBackfill] = useState(false);
  // Read a range… (D3a): typed message numbers; the estimate follows them. The form belongs to the chat it was opened
  // for, so switching chats closes it.
  const [rangeChat, setRangeChat] = useState<string | null>(null);
  const rangeOpen = rangeChat !== null && rangeChat === chatId;
  const [rangeFrom, setRangeFrom] = useState("");
  const [rangeTo, setRangeTo] = useState("");
  const fromId = useId();
  const toId = useId();
  const compact = useCompactViewport();
  const tapStyle = compact ? { minHeight: 44 } : undefined;
  const fieldStyle = compact ? { minHeight: 44, fontSize: 16 } : undefined;
  const typedRange =
    /^\d+$/u.test(rangeFrom.trim()) && /^\d+$/u.test(rangeTo.trim())
      ? { from: Number(rangeFrom.trim()), to: Number(rangeTo.trim()) }
      : null;
  const proposalsQuery = useQuery({
    queryKey: lmQueryKeys.proposalsRoot,
    queryFn: () => fetchProposals(),
    refetchInterval: 15_000,
  });
  const backfillQuery = useQuery({
    queryKey: lmQueryKeys.loresmithBackfill(chatId ?? ""),
    queryFn: () => fetchLoresmithBackfill(chatId!),
    enabled: Boolean(chatId),
    refetchInterval: (query) =>
      query.state.status !== "error" && query.state.data?.job?.status === "running" ? 2_000 : 15_000,
  });
  const backfill = backfillQuery.isError ? undefined : backfillQuery.data;
  const rangeQuery = useQuery({
    queryKey: lmQueryKeys.loresmithRange(chatId ?? "", typedRange?.from ?? 0, typedRange?.to ?? 0),
    queryFn: () => fetchLoresmithBackfill(chatId!, typedRange!),
    enabled: Boolean(chatId && rangeOpen && typedRange),
  });
  // Only an estimate for exactly the typed numbers, and not one being re-checked, can enable Read again.
  const loadedEstimate = rangeQuery.data?.rangeEstimate;
  const rangeEstimate =
    loadedEstimate &&
    typedRange &&
    loadedEstimate.from === typedRange.from &&
    loadedEstimate.to === typedRange.to &&
    !rangeQuery.isFetching
      ? loadedEstimate
      : undefined;
  const job = backfill?.job;
  const backfilling = job?.status === "running";
  useEffect(() => {
    const busyChats = new Set([running, backfilling ? chatId : null]);
    busyChats.delete(null);
    const owner = {};
    for (const id of busyChats) {
      if (!id) continue;
      const owners = busyOwners.get(id) ?? new Set<object>();
      owners.add(owner);
      busyOwners.set(id, owners);
      setBusy(id, true);
    }
    return () => {
      for (const id of busyChats) {
        if (!id) continue;
        const owners = busyOwners.get(id)!;
        owners.delete(owner);
        if (owners.size === 0) {
          busyOwners.delete(id);
          setBusy(id, false);
        }
      }
    };
  }, [chatId, running, backfilling]);
  const previousBackfill = useRef<{
    chatId: string | null;
    startedAt: string;
    windowsDone: number;
    status: string;
  } | null>(null);
  useEffect(() => {
    const previous = previousBackfill.current;
    previousBackfill.current = job
      ? { chatId, startedAt: job.startedAt, windowsDone: job.windowsDone, status: job.status }
      : null;
    if (
      !job ||
      previous?.chatId !== chatId ||
      previous?.startedAt !== job.startedAt ||
      (previous.windowsDone === job.windowsDone && previous.status === job.status)
    )
      return;
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.loresmithRuns });
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
  }, [queryClient, chatId, job?.startedAt, job?.windowsDone, job?.status]);
  if (!chatId) return null;
  const proposals = proposalsQuery.data ?? [];
  const automatic = proposals
    .filter(
      (proposal) =>
        proposal.chatId === chatId &&
        proposal.source === "loresmith" &&
        proposal.appliedBy === "automatic" &&
        (proposal.status === "applied" || proposal.status === "undone"),
    )
    .sort((a, b) => (b.decidedAt ?? b.createdAt).localeCompare(a.decidedAt ?? a.createdAt))
    .slice(0, 10);
  const runs = (runsQuery.data ?? []).filter((run) => run.chatId === chatId).slice(0, 3);

  const runNow = async () => {
    setRunning(chatId);
    try {
      const outcome = await runLoresmithApi(chatId);
      if (outcome.run?.status === "done") {
        const made = outcome.run.updates + outcome.run.creates;
        const latest = made > 0 ? await fetchProposals() : [];
        toast.success(
          made === 0
            ? "Loresmith found nothing new"
            : latest.some(
                  (proposal) => outcome.run!.proposalIds.includes(proposal.id) && proposal.appliedBy === "automatic",
                )
              ? runLine(outcome.run, latest)
              : `${made} suggestions are waiting in Review`,
        );
      } else {
        toast(
          outcome.run
            ? runLine(outcome.run, proposals)
            : (STATUS_TEXT[outcome.status as LmLoresmithRunStatus] ?? "Done"),
        );
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Loresmith could not run");
    } finally {
      setRunning(null);
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.loresmithBackfill(chatId) });
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.loresmithRuns });
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
    }
  };

  const startRange = async () => {
    if (!typedRange) return;
    setChangingBackfill(true);
    try {
      const result = await changeLoresmithBackfill(chatId, false, typedRange);
      queryClient.setQueryData(lmQueryKeys.loresmithBackfill(chatId), (old: typeof backfill) =>
        old ? { ...old, job: result.job } : old,
      );
      setRangeChat(null);
      void backfillQuery.refetch();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not read that range");
    } finally {
      setChangingBackfill(false);
    }
  };
  const openRange = () => {
    const start = backfill?.rangeDefault;
    setRangeFrom(start ? String(start.from) : "1");
    setRangeTo(start ? String(start.to) : String(backfill?.settledCount ?? 1));
    setRangeChat(chatId);
  };
  const rangeProblem = !typedRange
    ? "Type the first and last message number"
    : (rangeEstimate?.error ?? (rangeQuery.isError ? "Could not check this range" : null));
  const settledCount = backfill?.settledCount ?? 0;

  const changeBackfill = async (stop = false) => {
    setChangingBackfill(true);
    try {
      if (
        !stop &&
        !(await confirmWithHostOrBrowser({
          title: "Backfill unprocessed?",
          message: `Reads ${backfill?.olderUnread ?? 0} older messages in about ${backfill?.windowsEstimated ?? 0} model calls, oldest first. Suggestions go to Review (Automatic applies them as usual).`,
          confirmLabel: "Backfill",
        }))
      )
        return;
      if (!stop) setRangeChat(null);
      const result = await changeLoresmithBackfill(chatId, stop);
      queryClient.setQueryData(lmQueryKeys.loresmithBackfill(chatId), (old: typeof backfill) =>
        old ? { ...old, job: result.job } : old,
      );
      void backfillQuery.refetch();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Backfill could not run");
    } finally {
      setChangingBackfill(false);
    }
  };

  return (
    <div className="space-y-1.5 rounded border border-[var(--border)] p-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-[var(--foreground)]">{title}</span>
        <button
          type="button"
          disabled={Boolean(running)}
          onClick={() => void runNow()}
          title="Reads this chat's settled messages now, whatever the mode and interval."
          className="mari-chrome-control mari-chrome-control--small inline-flex items-center gap-1 disabled:opacity-45"
        >
          {running === chatId ? <Loader2 size="0.75rem" className="animate-spin" /> : null}
          Run now
        </button>
      </div>
      {showBackfill && backfill && (job || backfill.olderUnread > 0 || settledCount > 0) ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[0.6875rem] text-[var(--muted-foreground)]">
            {backfilling
              ? job.range
                ? `Reading ${job.range.from}–${job.range.to}: ${job.windowsDone} of ${job.windowsTotal ?? "?"}`
                : `Backfilling: ${job.windowsDone} of ~${job.windowsDone + backfill.windowsEstimated}`
              : job?.status === "failed"
                ? job.detail || (job.range ? "Reading the range failed" : "Backfill failed")
                : job?.status === "stopped"
                  ? "Stopped"
                  : job?.status === "done"
                    ? job.detail || (job.range ? `Read ${job.range.from}–${job.range.to} again` : "Backfill done")
                    : null}
            {!backfilling && backfill.olderUnread > 0
              ? `${job ? " · " : ""}${backfill.olderUnread} older message${backfill.olderUnread === 1 ? "" : "s"} not read yet`
              : null}
          </span>
          <span className="flex flex-wrap items-center gap-1.5">
            {backfilling || backfill.olderUnread > 0 ? (
              <button
                type="button"
                disabled={changingBackfill}
                onClick={() => void changeBackfill(backfilling)}
                className="mari-chrome-control mari-chrome-control--small inline-flex items-center gap-1 disabled:opacity-45"
                style={tapStyle}
              >
                {backfilling ? "Stop" : "Backfill unprocessed"}
              </button>
            ) : null}
            {!backfilling && settledCount > 0 ? (
              <button
                type="button"
                aria-expanded={rangeOpen}
                disabled={changingBackfill}
                onClick={() => (rangeOpen ? setRangeChat(null) : openRange())}
                className="mari-chrome-control mari-chrome-control--small inline-flex items-center gap-1 disabled:opacity-45"
                style={tapStyle}
              >
                Read a range…
              </button>
            ) : null}
          </span>
        </div>
      ) : null}
      {showBackfill && backfill && rangeOpen && !backfilling && settledCount > 0 ? (
        <div className="space-y-1.5 rounded border border-[var(--border)] p-2">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={fromId}>From message</label>
            <input
              id={fromId}
              type="number"
              inputMode="numeric"
              min={1}
              max={settledCount || undefined}
              value={rangeFrom}
              onChange={(event) => setRangeFrom(event.target.value)}
              className="mari-chrome-field w-20 rounded px-2 py-1 text-base md:text-xs"
              style={fieldStyle}
            />
            <label htmlFor={toId}>to</label>
            <input
              id={toId}
              type="number"
              inputMode="numeric"
              min={1}
              max={settledCount || undefined}
              value={rangeTo}
              onChange={(event) => setRangeTo(event.target.value)}
              className="mari-chrome-field w-20 rounded px-2 py-1 text-base md:text-xs"
              style={fieldStyle}
            />
            <span className="text-[var(--muted-foreground)]">of {rangeQuery.data?.settledCount ?? settledCount}</span>
          </div>
          <p className={rangeProblem ? "text-[var(--destructive)]" : "text-[var(--muted-foreground)]"} role="status">
            {rangeProblem ??
              (rangeEstimate
                ? `${rangeEstimate.messages} ${rangeEstimate.messages === 1 ? "message" : "messages"} in about ${rangeEstimate.windows} model ${rangeEstimate.windows === 1 ? "call" : "calls"}${rangeEstimate.capped ? " · one run stops after 40 calls; read the rest as a new range" : ""}`
                : "Checking…")}
          </p>
          <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
            Reads these messages again, also ones read before. What's marked as read stays as it is. Suggestions always
            wait in Review, also in Automatic mode. Messages are numbered as the Loresmith sees them (hidden and empty
            ones left out); the newest replies inside Read Behind can't be chosen yet.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={changingBackfill || Boolean(rangeProblem) || !rangeEstimate}
              onClick={() => void startRange()}
              className="mari-chrome-control mari-chrome-control--small inline-flex items-center gap-1 disabled:opacity-45"
              style={tapStyle}
            >
              Read again
            </button>
            <button
              type="button"
              onClick={() => setRangeChat(null)}
              className="mari-chrome-control mari-chrome-control--small"
              style={tapStyle}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      {runs.length === 0 ? (
        <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
          No Loresmith runs for this chat yet. It reads the chat after every few replies once its mode is on.
        </p>
      ) : (
        // Each run opens to its model, time and what it left out (a hover title before: out of reach on a phone).
        // Precedent: RunCard's "Details" fold in ActivityPanel.
        runs.map((run) => (
          <details key={run.at} className="text-[0.6875rem] text-[var(--muted-foreground)]">
            <summary className="cursor-pointer">
              <span className="tabular-nums">{new Date(run.at).toLocaleTimeString()}</span>
              {run.trigger === "manual"
                ? " · Run now"
                : run.trigger === "backfill"
                  ? " · Backfill"
                  : run.trigger === "range"
                    ? " · Read again"
                    : ""}{" "}
              · {runLine(run, proposals)}
            </summary>
            <div className="mt-1 space-y-0.5 pl-3">
              <p className="tabular-nums">{[run.model, `${run.ms} ms`].filter(Boolean).join(" · ")}</p>
              {run.skipped.length > 0 ? (
                run.skipped.map((item, index) => (
                  <p key={`${run.at}-s-${index}`}>
                    Left out {item.name}: {item.why}
                  </p>
                ))
              ) : run.status === "done" ? (
                <p>Nothing left out.</p>
              ) : null}
            </div>
          </details>
        ))
      )}
      {backfillQuery.isError ? (
        <p role="alert" className="text-[var(--destructive)]">
          Could not load Backfill status
        </p>
      ) : null}
      {proposalsQuery.error ? (
        <p role="alert" className="text-[var(--destructive)]">
          Could not load automatic changes
        </p>
      ) : null}
      {automatic.map((proposal) => (
        <AutomaticChange key={proposal.id} proposal={proposal} />
      ))}
    </div>
  );
}
