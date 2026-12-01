import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import type { LmNodeToolJob, LmNodeToolMode } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { fetchNodeTool, lmQueryKeys, NodeToolJobMissingError, planNodeTool, startNodeTool, stopNodeTool } from "./api";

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

export function NodeToolsPanel({
  compendiumId,
  rootRef,
  locked,
}: {
  compendiumId: string;
  rootRef: string;
  locked: boolean;
}) {
  const queryClient = useQueryClient();
  const [jobId, setJobId] = useState(() => savedJob(compendiumId));
  const [open, setOpen] = useState(Boolean(jobId));
  const [mode, setMode] = useState<LmNodeToolMode>("weaver");
  const [includeNeighbors, setIncludeNeighbors] = useState(false);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const jobKey = ["lorebook-manager", "node-tool-job", jobId] as const;
  const jobQuery = useQuery({
    queryKey: jobKey,
    queryFn: () => fetchNodeTool(jobId!),
    enabled: Boolean(jobId),
    refetchInterval: (query) =>
      query.state.error instanceof NodeToolJobMissingError ? false : running(query.state.data) ? 1500 : false,
    retry: false,
  });
  const job = jobQuery.data;
  const busy = running(job);
  const input = { compendiumId, rootRef, mode, includeNeighbors };
  const planQuery = useQuery({
    queryKey: ["lorebook-manager", "node-tool-plan", compendiumId, rootRef, mode, includeNeighbors],
    queryFn: () => planNodeTool(input),
    enabled: open && !locked && !busy,
    staleTime: 0,
    retry: false,
  });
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
      rememberJob(compendiumId, next.id);
      setJobId(next.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not start this tool");
    } finally {
      setChanging(false);
    }
  };
  const stop = async () => {
    if (!jobId) return;
    setChanging(true);
    setError(null);
    try {
      queryClient.setQueryData(jobKey, await stopNodeTool(jobId));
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
                    ["weaver", "Find links"],
                    ["duo", "Tidy & link"],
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
              <label className="flex min-h-11 items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeNeighbors}
                  disabled={changing}
                  onChange={(event) => setIncludeNeighbors(event.target.checked)}
                />
                Include linked and mentioned neighbors (up to 20)
              </label>
              <p className="text-[var(--muted-foreground)]">
                The selected entry runs first. Neighbors are fixed when the job starts; new suggestions do not expand
                the job.
              </p>
              {planQuery.data ? (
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
              {planQuery.isFetching ? <p role="status">Planning entries…</p> : null}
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
                  planQuery.isError ||
                  planQuery.isFetching ||
                  Boolean(jobId && (jobQuery.isPending || jobQuery.isError))
                }
                onClick={() => void start()}
              >
                {changing ? "Starting…" : "Start tool"}
              </button>
            </>
          )}
          {job && !busy ? (
            <p role="status">
              {job.status === "done" ? "Finished" : job.status === "cancelled" ? "Stopped" : "Failed"}:{" "}
              {job.completedEntries} of {job.entries.length} entries · {job.proposalCount} suggestions in Review
              {job.detail ? `. ${job.detail}` : ""}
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
