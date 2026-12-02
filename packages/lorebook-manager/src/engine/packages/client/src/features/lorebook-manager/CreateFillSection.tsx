import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LmSelect } from "./LmSelect";
import type { LmFillCreate, LmNodeToolJob } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { fetchNodeTool, lmQueryKeys, NodeToolJobMissingError, planNodeTool, startNodeTool, stopNodeTool } from "./api";

const MODEL_ON =
  "The model may add what it already knows about this name, e.g. a canon character or a real place. It can be wrong; the sources above win";

// Create & fill (D3b-3) inside New entry: the same sources and job as Fill entry in Node tools (NodeToolsPanel.tsx),
// with the new entry as typed. A new entry has no card and no links, so the chat and outside knowledge are its sources.
const running = (job: LmNodeToolJob | undefined) => job?.status === "running" || job?.status === "queued";
const chatPrefKey = (compendiumId: string) => `lm-fill-sources:${compendiumId}`;
function savedChatId(compendiumId: string): { chat: boolean | null; chatId: string | null } {
  try {
    const raw = JSON.parse(window.localStorage.getItem(chatPrefKey(compendiumId)) ?? "{}") as Record<string, unknown>;
    return {
      chat: typeof raw.chat === "boolean" ? raw.chat : null,
      chatId: typeof raw.chatId === "string" ? raw.chatId : null,
    };
  } catch {
    return { chat: null, chatId: null };
  }
}

export function CreateFillSection({
  compendiumId,
  create,
  contentTyped,
  onBusyChange,
}: {
  compendiumId: string;
  create: LmFillCreate;
  /** Text typed in Content: Create & fill writes the text itself, so it waits until Content is empty. */
  contentTyped: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [saved] = useState(() => savedChatId(compendiumId));
  const [useChat, setUseChat] = useState(saved.chat !== false);
  const [pickedChatId, setPickedChatId] = useState<string | null>(saved.chatId);
  const [useModel, setUseModel] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chats, setChats] = useState<Array<{ id: string; name: string }>>([]);
  const chatId =
    useChat && chats.length > 0 ? (chats.find((chat) => chat.id === pickedChatId)?.id ?? chats[0]!.id) : null;
  // Plans read the whole graph: wait until typing pauses.
  const createKey = JSON.stringify(create);
  const [settled, setSettled] = useState(create);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(JSON.parse(createKey) as LmFillCreate), 400);
    return () => window.clearTimeout(timer);
  }, [createKey]);
  const ready = Boolean(settled.name && settled.lorebookId) && JSON.stringify(settled) === createKey;
  const input = {
    compendiumId,
    rootRef: "new",
    mode: "fill" as const,
    includeNeighbors: false,
    fill: { card: false, chatId, model: useModel, replaceFilled: false, create: settled },
  };
  const jobQuery = useQuery({
    queryKey: ["lorebook-manager", "node-tool-job", jobId],
    queryFn: () => fetchNodeTool(jobId!),
    enabled: Boolean(jobId),
    refetchInterval: (query) => (query.state.error || !running(query.state.data) ? false : 1500),
    retry: false,
  });
  const job = jobQuery.data;
  // A job the server no longer knows (restart) is over for this section; its card, if any, is in Review.
  const jobRunning = running(job) && !jobQuery.isError;
  const busy = jobRunning || changing;
  const planQuery = useQuery({
    queryKey: ["lorebook-manager", "create-fill-plan", compendiumId, settled, chatId, useModel],
    queryFn: () => planNodeTool(input),
    enabled: ready && !busy && !contentTyped,
    staleTime: 0,
    retry: false,
    placeholderData: (previous) => (ready ? previous : undefined),
  });
  const plan = ready && !contentTyped ? planQuery.data?.fill : undefined;
  // The first plan lists the bound chats; until the chat is chosen from it, "nothing to fill from" is premature.
  const awaitingChat = useChat && chats.length === 0 && (plan?.chats.length ?? 0) > 0;
  useEffect(() => {
    if (plan) setChats(plan.chats.map((chat) => ({ id: chat.id, name: chat.name })));
  }, [plan]);
  useEffect(() => onBusyChange(busy), [busy, onBusyChange]);
  useEffect(() => () => onBusyChange(false), [onBusyChange]);
  const finished = useRef<string | null>(null);
  useEffect(() => {
    if (!job || running(job) || finished.current === job.id) return;
    finished.current = job.id;
    setUseModel(false);
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.scribeRuns });
  }, [job, queryClient]);
  const jobGone = jobQuery.error instanceof NodeToolJobMissingError;
  const source = (key: "chat" | "model") => plan?.sources.find((item) => item.key === key);

  const start = async () => {
    setChanging(true);
    setError(null);
    try {
      const next = await startNodeTool(input);
      queryClient.setQueryData(["lorebook-manager", "node-tool-job", next.id], next);
      setJobId(next.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not start Create & fill");
      void planQuery.refetch();
    } finally {
      setChanging(false);
    }
  };
  const stop = async () => {
    if (!jobId) return;
    setChanging(true);
    try {
      queryClient.setQueryData(["lorebook-manager", "node-tool-job", jobId], await stopNodeTool(jobId));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not stop Create & fill");
    } finally {
      setChanging(false);
    }
  };

  return (
    <div className="space-y-2 rounded border border-[var(--border)] p-3">
      <fieldset className="space-y-2" disabled={busy}>
        <legend className="px-1 font-medium">Create &amp; fill</legend>
        <p className="text-[var(--muted-foreground)]">
          The Scribe writes this entry's sheet from the sources below; the new entry waits in Review and nothing is
          created until you apply it. Name, category, lorebook, keys and summary are used as typed; placement keeps its
          defaults.
        </p>
        {contentTyped ? (
          <p role="alert">Create &amp; fill writes the text itself: clear Content, or use Create entry.</p>
        ) : null}
        <label className="flex min-h-11 items-center gap-2">
          <input
            type="checkbox"
            checked={chatId !== null}
            disabled={chats.length === 0}
            onChange={(event) => setUseChat(event.target.checked)}
          />
          A chat
        </label>
        {source("chat") ? (
          <p className="break-words pl-6 text-[var(--muted-foreground)]">{source("chat")!.detail}</p>
        ) : null}
        {chatId !== null && chats.length > 1 ? (
          <div className="flex min-h-11 flex-wrap items-center gap-2 pl-6" data-lm-fill-chat>
            <style>{`[data-lm-fill-chat] [role="combobox"], [data-lm-fill-chat] select { min-height: 44px !important; font-size: 16px !important; }`}</style>
            <LmSelect
              label="Chat to read"
              disabled={busy}
              value={chatId}
              onChange={setPickedChatId}
              className="mari-chrome-field min-h-11 rounded px-2 text-base"
              options={chats.map((chat) => ({ value: chat.id, label: chat.name }))}
            />
          </div>
        ) : null}
        <label className="flex min-h-11 items-center gap-2">
          <input type="checkbox" checked={useModel} onChange={(event) => setUseModel(event.target.checked)} />
          What the model knows
        </label>
        <p className="break-words pl-6 text-[var(--muted-foreground)]">
          {useModel ? (source("model")?.detail ?? MODEL_ON) : "Off: the model uses only the chat"}
        </p>
      </fieldset>
      {plan && !awaitingChat && !busy ? (
        plan.blocked ? (
          <p role="alert">{plan.blocked}</p>
        ) : (
          <p>
            {settled.name} · {plan.sheet === "prose" ? "free text" : `${plan.missingFields.length} sheet lines to fill`}{" "}
            · one model call
          </p>
        )
      ) : null}
      {planQuery.isError && ready && !contentTyped ? <p role="alert">{planQuery.error.message}</p> : null}
      {jobQuery.isError ? (
        <p role="alert">
          {jobGone
            ? "The server no longer knows this job (it restarted?). Anything it made is in Review."
            : `Could not check the job: ${jobQuery.error.message}`}
        </p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
      {jobRunning ? (
        <div className="flex flex-wrap items-center gap-2" role="status" aria-live="polite">
          <span>{job!.status === "queued" ? "Queued" : "Working"}…</span>
          <button
            type="button"
            className="mari-chrome-control min-h-11"
            style={{ minHeight: 44, paddingInline: 12 }}
            disabled={changing}
            onClick={() => void stop()}
          >
            Stop
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="mari-chrome-control min-h-11"
          style={{ minHeight: 44, paddingInline: 12 }}
          disabled={
            !ready ||
            contentTyped ||
            busy ||
            !plan ||
            awaitingChat ||
            Boolean(plan.blocked) ||
            planQuery.isFetching ||
            planQuery.isError
          }
          onClick={() => void start()}
        >
          {changing ? "Starting…" : "Create & fill"}
        </button>
      )}
      {job && !running(job) && !jobQuery.isError ? (
        <p role="status">
          {job.status === "done" ? "Finished" : job.status === "cancelled" ? "Stopped" : "Failed"}:{" "}
          {job.proposalCount === 1 ? "the new entry waits in Review" : "no suggestion made"}
          {job.detail && job.detail !== "Stopped" ? `. ${job.detail}` : ""}
        </p>
      ) : null}
    </div>
  );
}
