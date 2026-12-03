import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { LmSelect } from "./LmSelect";
import type {
  LmFillPlan,
  LmFillSourceKey,
  LmNodeToolJob,
  LmNodeToolMode,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  fetchActiveNodeTool,
  fetchNodeTool,
  lmQueryKeys,
  NodeToolJobMissingError,
  planNodeTool,
  startNodeTool,
  stopNodeTool,
} from "./api";

// Inspector actions and LoresmithActivity's job card supply the existing chrome and progress pattern.
const running = (job: LmNodeToolJob | undefined) => job?.status === "running" || job?.status === "queued";
const storageKey = (compendiumId: string) => `lm-node-tool:${compendiumId}`;
function savedJob(compendiumId: string): string | null {
  try {
    return sessionStorage.getItem(storageKey(compendiumId));
  } catch {
    return null;
  }
}
function rememberJob(compendiumId: string, id: string | null): void {
  try {
    if (id) sessionStorage.setItem(storageKey(compendiumId), id);
    else sessionStorage.removeItem(storageKey(compendiumId));
  } catch {
    /* The current mounted panel still tracks its job when storage is unavailable. */
  }
}

const TOOL_LABELS: Record<LmNodeToolMode, string> = {
  weaver: "Find links",
  duo: "Tidy & link",
  fill: "Fill entry",
};

// Fill entry's source choices per Compendium, like LinkedEntryModal's remembered book. Outside knowledge and Replace
// filled lines are asked per run and never remembered.
interface FillPrefs {
  card: boolean | null;
  chat: boolean | null;
  chatId: string | null;
}
const fillPrefsKey = (compendiumId: string) => `lm-fill-sources:${compendiumId}`;
function savedFillPrefs(compendiumId: string): FillPrefs {
  try {
    const raw = JSON.parse(window.localStorage.getItem(fillPrefsKey(compendiumId)) ?? "{}") as Partial<FillPrefs>;
    return {
      card: typeof raw.card === "boolean" ? raw.card : null,
      chat: typeof raw.chat === "boolean" ? raw.chat : null,
      chatId: typeof raw.chatId === "string" ? raw.chatId : null,
    };
  } catch {
    return { card: null, chat: null, chatId: null };
  }
}
function rememberFillPrefs(compendiumId: string, prefs: FillPrefs): void {
  try {
    window.localStorage.setItem(fillPrefsKey(compendiumId), JSON.stringify(prefs));
  } catch {
    /* The choice still holds while the panel is open. */
  }
}

const SOURCE_LABELS: Record<LmFillSourceKey, string> = {
  card: "Card / Persona data",
  chat: "A chat",
  linked: "Linked entries",
  model: "What the model knows",
};

function fillSummary(plan: LmFillPlan): string {
  const parts = [
    plan.sheet === "prose"
      ? "free text: rewritten whole"
      : plan.missingFields.length > 0
        ? `${plan.missingFields.length} missing sheet ${plan.missingFields.length === 1 ? "line" : "lines"}`
        : "every sheet line has a value",
    ...(plan.waiting > 0
      ? [`${plan.waiting} ${plan.waiting === 1 ? "suggestion" : "suggestions"} already waiting`]
      : []),
  ];
  return parts.join(" · ");
}

export function NodeToolsPanel({
  compendiumId,
  rootRef,
  locked,
  linkedEntryName = null,
}: {
  compendiumId: string;
  rootRef: string;
  locked: boolean;
  /** Set when the node is a card or persona: the tools run on its linked entry. */
  linkedEntryName?: string | null;
}) {
  const queryClient = useQueryClient();
  const [jobId, setJobId] = useState(() => savedJob(compendiumId));
  const [open, setOpen] = useState(Boolean(jobId));
  const [mode, setMode] = useState<LmNodeToolMode>("weaver");
  const [includeNeighbors, setIncludeNeighbors] = useState(false);
  const [neighboursPerCall, setNeighboursPerCall] = useState(5);
  const [fillPrefs, setFillPrefs] = useState(() => savedFillPrefs(compendiumId));
  const [useModel, setUseModel] = useState(false);
  const [replaceFilled, setReplaceFilled] = useState(false);
  // The last fill plan, for the source defaults; tied to its entry so a late answer for another one is ignored.
  const [lastFill, setLastFill] = useState<{ rootRef: string; plan: LmFillPlan } | null>(null);
  const fillPlan = lastFill?.rootRef === rootRef ? lastFill.plan : null;
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const jobKey = ["lorebook-manager", "node-tool-job", jobId] as const;
  const activeKey = ["lorebook-manager", "node-tool-active"] as const;
  const activeQuery = useQuery({
    queryKey: activeKey,
    queryFn: fetchActiveNodeTool,
    enabled: open,
    // Fast while a job runs, slow otherwise: it only notices a job started from another window.
    refetchInterval: (query) => (!open ? false : running(query.state.data ?? undefined) ? 2500 : 10_000),
    retry: false,
  });
  const jobQuery = useQuery({
    queryKey: jobKey,
    queryFn: () => fetchNodeTool(jobId!),
    enabled: Boolean(jobId),
    refetchInterval: (query) =>
      query.state.error instanceof NodeToolJobMissingError ? false : running(query.state.data) ? 1500 : false,
    retry: false,
  });
  const job =
    activeQuery.data && activeQuery.data.id !== jobQuery.data?.id
      ? activeQuery.data
      : (jobQuery.data ?? activeQuery.data ?? undefined);
  useEffect(() => {
    const active = activeQuery.data;
    if (!active || active.id === jobId) return;
    rememberJob(active.compendiumId, active.id);
    queryClient.setQueryData(["lorebook-manager", "node-tool-job", active.id], active);
    setJobId(active.id);
  }, [activeQuery.data, jobId, queryClient]);
  const busy = running(job);
  const fill = mode === "fill";
  // Defaults come from the last plan: the card for a stub, the most recently read bound chat when there is one.
  const chats = fillPlan?.chats ?? [];
  // An entry that stands for no card or persona has no card to read.
  const useCard = fillPlan?.isStub === false ? false : (fillPrefs.card ?? fillPlan?.isStub ?? false);
  const chatId =
    fillPrefs.chat === false || chats.length === 0
      ? null
      : (chats.find((chat) => chat.id === fillPrefs.chatId)?.id ?? chats[0]!.id);
  const fillOptions = { card: useCard, chatId, model: useModel, replaceFilled };
  const input = fill
    ? { compendiumId, rootRef, mode, includeNeighbors: false, fill: fillOptions }
    : { compendiumId, rootRef, mode, includeNeighbors, neighboursPerCall };
  const planQuery = useQuery({
    queryKey: [
      "lorebook-manager",
      "node-tool-plan",
      compendiumId,
      rootRef,
      mode,
      ...(fill ? [useCard, chatId, useModel, replaceFilled] : [includeNeighbors, neighboursPerCall]),
    ],
    queryFn: () => planNodeTool(input),
    enabled: open && !locked && !busy,
    staleTime: 0,
    retry: false,
    placeholderData: (previous) => (previous?.mode === mode && previous.rootRef === rootRef ? previous : undefined),
  });
  useEffect(() => {
    // The query key holds the panel's root, so its data belongs to it (a card resolves to its entry in the plan).
    if (planQuery.data?.fill) setLastFill({ rootRef, plan: planQuery.data.fill });
  }, [planQuery.data, rootRef]);
  // Outside knowledge and Replace filled lines are asked for per fill, never carried to another entry.
  useEffect(() => {
    setUseModel(false);
    setReplaceFilled(false);
    setError(null); // The last entry's error isn't this one's.
  }, [rootRef]);
  const updateFillPrefs = (next: Partial<FillPrefs>) => {
    const merged = { ...fillPrefs, ...next };
    setFillPrefs(merged);
    rememberFillPrefs(compendiumId, merged);
  };
  const sourceState = (key: LmFillSourceKey) => planQuery.data?.fill?.sources.find((source) => source.key === key);
  const finished = useRef<string | null>(null);
  useEffect(() => {
    if (!job || running(job) || finished.current === job.id) return;
    finished.current = job.id;
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.scribeRuns });
    void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-pending"] });
    void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-untidied"] });
  }, [job, queryClient]);

  const start = async () => {
    setChanging(true);
    setError(null);
    try {
      const next = await startNodeTool(input);
      queryClient.setQueryData(["lorebook-manager", "node-tool-job", next.id], next);
      queryClient.setQueryData(activeKey, next);
      rememberJob(compendiumId, next.id);
      setJobId(next.id);
      setUseModel(false);
      setReplaceFilled(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not start this tool");
      void activeQuery.refetch();
      void planQuery.refetch();
    } finally {
      setChanging(false);
    }
  };
  const stop = async () => {
    const stopId = job?.id ?? jobId;
    if (!stopId) return;
    setChanging(true);
    setError(null);
    try {
      const next = await stopNodeTool(stopId);
      queryClient.setQueryData(["lorebook-manager", "node-tool-job", stopId], next);
      queryClient.setQueryData(activeKey, running(next) ? next : null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not stop this tool");
    } finally {
      setChanging(false);
    }
  };

  return (
    <section className="space-y-2 border-t border-[var(--border)] pt-3 text-sm" aria-label="Entry tools">
      <button
        type="button"
        className="mari-chrome-control min-h-11"
        style={{ minHeight: 44, paddingInline: 12 }}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Sparkles size="1rem" /> Scribe &amp; Weaver
      </button>
      {open ? (
        <div className="space-y-3 rounded border border-[var(--border)] bg-[var(--background)]/40 p-3">
          <p className="text-[var(--muted-foreground)]">
            Revisit this entry even after tidying. Suggestions go to Review; existing suggestions stay there.
          </p>
          {locked ? <p>This entry is locked. Unlock it in the lorebook editor to run these tools.</p> : null}
          {linkedEntryName ? (
            <p className="break-words">These tools work on the linked entry “{linkedEntryName}”.</p>
          ) : null}
          {busy && job ? (
            <p className="break-words font-medium">
              {TOOL_LABELS[job.mode]} for {job.entries[0]?.name ?? "the selected entry"}
              {job.compendiumId !== compendiumId ? " (another Compendium)" : ""}
            </p>
          ) : null}
          {activeQuery.isError ? (
            <div role="alert">
              <p>Could not check running jobs: {activeQuery.error.message}</p>
              <button
                type="button"
                className="mari-chrome-control"
                style={{ minHeight: 44, paddingInline: 12 }}
                onClick={() => void activeQuery.refetch()}
              >
                Find running job
              </button>
            </div>
          ) : null}
          {busy && job ? (
            <div className="space-y-2" role="status" aria-live="polite">
              <p>
                {job.status === "queued" ? "Queued" : "Working"}: {job.completedEntries} of {job.entries.length} entries
                · {job.proposalCount} suggestions
              </p>
              <p className="break-words text-[var(--muted-foreground)]">{job.currentEntryNames.join(", ")}</p>
              {job.detail ? <p>{job.detail}</p> : null}
              <button
                type="button"
                className="mari-chrome-control min-h-11"
                style={{ minHeight: 44, paddingInline: 12 }}
                disabled={changing}
                onClick={() => void stop()}
              >
                {changing ? "Stopping…" : "Stop tool"}
              </button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap gap-2" role="group" aria-label="Entry tool">
                {(
                  [
                    ["weaver", TOOL_LABELS.weaver],
                    ["duo", TOOL_LABELS.duo],
                    ["fill", TOOL_LABELS.fill],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className="mari-chrome-control min-h-11"
                    style={{ minHeight: 44, paddingInline: 12 }}
                    aria-pressed={mode === value}
                    disabled={changing}
                    onClick={() => setMode(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {fill ? (
                <fieldset className="space-y-1" disabled={changing}>
                  <legend className="font-medium">Fill from</legend>
                  {(["card", "chat", "linked", "model"] as const).map((key) => {
                    const state = sourceState(key);
                    const checked =
                      key === "card" ? useCard : key === "chat" ? chatId !== null : key === "linked" ? true : useModel;
                    return (
                      <div key={key}>
                        <label className="flex min-h-11 items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={
                              key === "linked" ||
                              (key === "chat" && chats.length === 0) ||
                              (key === "card" && fillPlan?.isStub === false)
                            }
                            onChange={(event) => {
                              const on = event.target.checked;
                              if (key === "card") updateFillPrefs({ card: on });
                              else if (key === "chat") updateFillPrefs({ chat: on });
                              else if (key === "model") setUseModel(on);
                            }}
                          />
                          {SOURCE_LABELS[key]}
                        </label>
                        {state ? (
                          <p className="break-words pl-6 text-[var(--muted-foreground)]">
                            {key === "model" && !checked
                              ? "Off: the model uses only the entry and the sources above"
                              : state.detail}
                          </p>
                        ) : null}
                        {key === "chat" && chatId !== null && chats.length > 1 ? (
                          <div className="flex min-h-11 flex-wrap items-center gap-2 pl-6" data-lm-fill-chat>
                            <style>{`[data-lm-fill-chat] [role="combobox"], [data-lm-fill-chat] select { min-height: 44px !important; font-size: 16px !important; }`}</style>
                            <LmSelect
                              label="Chat to read"
                              disabled={changing}
                              value={chatId}
                              onChange={(next) => updateFillPrefs({ chat: true, chatId: next })}
                              className="mari-chrome-field min-h-11 rounded px-2 text-base"
                              options={chats.map((chat) => ({ value: chat.id, label: chat.name }))}
                            />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                  <label className="flex min-h-11 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={replaceFilled}
                      onChange={(event) => setReplaceFilled(event.target.checked)}
                    />
                    Replace filled lines
                  </label>
                  <p className="pl-6 text-[var(--muted-foreground)]">
                    {fillPlan?.sheet === "prose"
                      ? "Also suggest a better summary when the entry has one."
                      : "Also suggest better values for lines that have one. Each applies only while the line still reads what it did."}
                  </p>
                </fieldset>
              ) : null}
              {fill ? null : (
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={includeNeighbors}
                    disabled={changing}
                    onChange={(event) => setIncludeNeighbors(event.target.checked)}
                  />
                  Include linked and mentioned neighbors (up to 20)
                </label>
              )}
              {includeNeighbors && !fill ? (
                <div className="flex min-h-11 flex-wrap items-center gap-2" data-lm-neighbours>
                  <style>{`[data-lm-neighbours] [role="combobox"], [data-lm-neighbours] select { min-height: 44px !important; font-size: 16px !important; }`}</style>
                  <span>Neighbors per batch</span>
                  <LmSelect
                    label="Neighbors per batch"
                    disabled={changing}
                    value={String(neighboursPerCall)}
                    onChange={(next) => setNeighboursPerCall(Number(next))}
                    className="mari-chrome-field min-h-11 rounded px-2 text-base"
                    options={[1, 3, 5, 10, 20].map((count) => ({
                      value: String(count),
                      label: String(count),
                      description:
                        count === 1
                          ? "One neighbor per batch: the most focused, the most calls."
                          : count === 20
                            ? "All neighbors in one batch: the fewest calls."
                            : undefined,
                    }))}
                  />
                </div>
              ) : null}
              <p className="text-[var(--muted-foreground)]">
                {fill
                  ? "One model call on the Scribe's connection. The suggestion waits in Review; nothing changes until you apply it."
                  : "The selected entry runs first. Neighbors are fixed when the job starts; new suggestions do not expand the job."}
              </p>
              {planQuery.data?.fill ? (
                <div className="space-y-1">
                  <p className="break-words">
                    {planQuery.data.fill.entryName} · {fillSummary(planQuery.data.fill)}
                  </p>
                  {planQuery.data.fill.blocked ? <p role="alert">{planQuery.data.fill.blocked}</p> : null}
                </div>
              ) : planQuery.data && !fill ? (
                <div className="space-y-1">
                  <p>
                    {planQuery.data.entries.length} {planQuery.data.entries.length === 1 ? "entry" : "entries"} · up to{" "}
                    {planQuery.data.estimatedCalls} model {planQuery.data.estimatedCalls === 1 ? "call" : "calls"}
                    {planQuery.data.truncated ? " · neighborhood capped" : ""}
                  </p>
                  <details>
                    <summary className="min-h-11 cursor-pointer py-3">Planned entries</summary>
                    <ol className="list-inside list-decimal break-words">
                      {planQuery.data.entries.map((entry) => (
                        <li key={entry.ref}>{entry.name}</li>
                      ))}
                    </ol>
                  </details>
                </div>
              ) : null}
              {planQuery.isFetching ? <p role="status">{fill ? "Reading sources…" : "Planning entries…"}</p> : null}
              {planQuery.isError ? (
                <div role="alert">
                  <p>{planQuery.error.message}</p>
                  <button
                    type="button"
                    className="mari-chrome-control"
                    style={{ minHeight: 44, paddingInline: 12 }}
                    onClick={() => void planQuery.refetch()}
                  >
                    Retry plan
                  </button>
                </div>
              ) : null}
              <button
                type="button"
                className="mari-chrome-control min-h-11"
                style={{ minHeight: 44, paddingInline: 12 }}
                disabled={
                  locked ||
                  changing ||
                  !planQuery.data ||
                  planQuery.data.mode !== mode ||
                  Boolean(planQuery.data.fill?.blocked) ||
                  planQuery.isError ||
                  planQuery.isFetching ||
                  Boolean(jobId && (jobQuery.isPending || jobQuery.isError)) ||
                  activeQuery.isPending ||
                  activeQuery.isError
                }
                onClick={() => void start()}
              >
                {changing ? "Starting…" : "Start tool"}
              </button>
            </>
          )}
          {job && !busy ? (
            <p role="status">
              Last run, {TOOL_LABELS[job.mode]} for {job.entries[0]?.name ?? "the selected entry"}
              {job.compendiumId !== compendiumId ? " (another Compendium)" : ""}.{" "}
              {job.status === "done" ? "Finished" : job.status === "cancelled" ? "Stopped" : "Failed"}:{" "}
              {job.completedEntries} of {job.entries.length} entries · {job.proposalCount} suggestions in Review
              {job.detail && job.detail !== "Stopped" ? `. ${job.detail}` : ""}
            </p>
          ) : null}
          {jobQuery.isError ? (
            <div role="alert">
              <p>{jobQuery.error.message}</p>
              <button
                type="button"
                className="mari-chrome-control min-h-11"
                style={{ minHeight: 44, paddingInline: 12 }}
                onClick={() => {
                  if (jobQuery.error instanceof NodeToolJobMissingError) {
                    rememberJob(compendiumId, null);
                    setJobId(null);
                  } else {
                    void jobQuery.refetch();
                  }
                }}
              >
                {jobQuery.error instanceof NodeToolJobMissingError ? "Dismiss status" : "Retry status"}
              </button>
              {!busy && !(jobQuery.error instanceof NodeToolJobMissingError) ? (
                <button
                  type="button"
                  className="mari-chrome-control"
                  style={{ minHeight: 44, paddingInline: 12 }}
                  disabled={changing}
                  onClick={() => void stop()}
                >
                  Stop tool
                </button>
              ) : null}
            </div>
          ) : null}
          {error ? <p role="alert">{error}</p> : null}
        </div>
      ) : null}
    </section>
  );
}
