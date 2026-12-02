import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LmSelect } from "./LmSelect";
import { getHostComponents, type HostPickerListItem } from "./host-components";
import type {
  LmFillCreate,
  LmFillOptions,
  LmGraphNode,
  LmNodeToolJob,
  LmProposal,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  decideProposalApi,
  fetchNodeTool,
  fetchProposals,
  lmQueryKeys,
  NodeToolJobMissingError,
  planNodeTool,
  startNodeTool,
  stopNodeTool,
} from "./api";

// Write with the Scribe (D3b-4), in New entry (creates the entry) and Edit entry (fills the saved one). Same job as
// Fill entry in Node tools, plus what only a person can give: instructions, a draft (New entry's Content) and picked
// references. The result is one suggestion shown here with Accept / Redo / Discard; left alone, it waits in Review.

const MODEL_ON =
  "The model may add what it knows about this name (a canon character, a real place) and make up details that fit your instructions and the world. It can be wrong; your sources win";
const MODEL_OFF = {
  create: "Off: only what your instructions, draft, references and the chat state",
  edit: "Off: only what your instructions, the entry, its card and links, references and the chat state",
};
const REFERENCES_HINT = {
  create: "Entries your name, draft or instructions mention are added for you; remove any that don't belong.",
  edit: "Entries the entry or your instructions mention are added for you; remove any that don't belong.",
};
const FIELD = "mari-chrome-field w-full rounded p-2 text-xs leading-relaxed";
const CONTROL = "mari-chrome-control min-h-11";
const CONTROL_STYLE = { minHeight: 44, paddingInline: 12 };

const running = (job: LmNodeToolJob | undefined) => job?.status === "running" || job?.status === "queued";
const chatPrefKey = (compendiumId: string) => `lm-fill-sources:${compendiumId}`;
function savedChat(compendiumId: string): { chat: boolean | null; chatId: string | null } {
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

type SectionTarget =
  { mode: "create"; create: LmFillCreate; draft: string } | { mode: "edit"; rootRef: string; formDirty: boolean };

/** The suggestion's text as it would read once applied: a new entry's content, or an update's lines and summary. */
function resultLines(proposal: LmProposal): { text: string; keys: string[]; summary: string } {
  const patch = proposal.patch;
  const summary = typeof patch.description === "string" ? patch.description : "";
  if (proposal.kind === "create_entry") {
    return {
      text: typeof patch.content === "string" ? patch.content : "",
      keys: Array.isArray(patch.keys) ? patch.keys.filter((key): key is string => typeof key === "string") : [],
      summary,
    };
  }
  const edits = Array.isArray(patch.fieldEdits) ? patch.fieldEdits : [];
  const lines = edits.flatMap((edit) => {
    const record = edit && typeof edit === "object" ? (edit as Record<string, unknown>) : {};
    return typeof record.field === "string" && typeof record.to === "string" ? [`${record.field}: ${record.to}`] : [];
  });
  return {
    text: typeof patch.content === "string" ? patch.content : lines.join("\n"),
    keys: Array.isArray(patch.addKeys) ? patch.addKeys.filter((key): key is string => typeof key === "string") : [],
    summary,
  };
}

export function ScribeFillSection({
  compendiumId,
  target,
  graphNodes,
  onBusyChange,
  onResultChange,
  onAccepted,
}: {
  compendiumId: string;
  target: SectionTarget;
  /** The Compendium's graph nodes, for the references picker. */
  graphNodes: readonly LmGraphNode[];
  onBusyChange: (busy: boolean) => void;
  /** Whether a result card is showing (New entry holds Create entry back meanwhile). */
  onResultChange?: (showing: boolean) => void;
  /** After Accept: a new entry's id (create) or the updated entry's (edit). */
  onAccepted: (proposal: LmProposal) => void;
}) {
  const queryClient = useQueryClient();
  const PickerListField = getHostComponents().PickerListField;
  const [saved] = useState(() => savedChat(compendiumId));
  const [useChat, setUseChat] = useState(saved.chat !== false);
  const [pickedChatId, setPickedChatId] = useState<string | null>(saved.chatId);
  const [useModel, setUseModel] = useState(false);
  const [instructions, setInstructions] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [jobId, setJobId] = useState<string | null>(null);
  const [resultId, setResultId] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chats, setChats] = useState<Array<{ id: string; name: string }>>([]);
  const chatId =
    useChat && chats.length > 0 ? (chats.find((chat) => chat.id === pickedChatId)?.id ?? chats[0]!.id) : null;

  // Plans read the whole graph: wait until typing pauses.
  const rootRef = target.mode === "create" ? "new" : target.rootRef;
  const typedKey = JSON.stringify(
    target.mode === "create" ? { create: target.create, draft: target.draft, instructions } : { instructions },
  );
  const [settledKey, setSettledKey] = useState(typedKey);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettledKey(typedKey), 400);
    return () => window.clearTimeout(timer);
  }, [typedKey]);
  const settled = JSON.parse(settledKey) as { create?: LmFillCreate; draft?: string; instructions: string };
  const ready =
    settledKey === typedKey && (target.mode === "edit" || Boolean(settled.create?.name && settled.create.lorebookId));
  const fill: LmFillOptions = {
    card: target.mode === "edit",
    chatId,
    model: useModel,
    replaceFilled: false,
    ...(settled.create ? { create: settled.create } : {}),
    ...(settled.draft ? { draft: settled.draft } : {}),
    ...(settled.instructions.trim() ? { instructions: settled.instructions } : {}),
    ...(picked.length > 0 ? { references: picked } : {}),
    ...(skipped.length > 0 ? { skipReferences: skipped } : {}),
  };
  const input = { compendiumId, rootRef, mode: "fill" as const, includeNeighbors: false, fill };

  const jobQuery = useQuery({
    queryKey: ["lorebook-manager", "node-tool-job", jobId],
    queryFn: () => fetchNodeTool(jobId!),
    enabled: Boolean(jobId),
    refetchInterval: (query) => (query.state.error || !running(query.state.data) ? false : 1500),
    retry: false,
  });
  const job = jobQuery.data;
  const jobRunning = running(job) && !jobQuery.isError;
  const busy = jobRunning || changing;
  const showingResult = Boolean(resultId);
  const planQuery = useQuery({
    queryKey: [
      "lorebook-manager",
      "scribe-fill-plan",
      compendiumId,
      rootRef,
      settledKey,
      chatId,
      useModel,
      picked,
      skipped,
    ],
    queryFn: () => planNodeTool(input),
    enabled: ready && !busy,
    staleTime: 0,
    retry: false,
    placeholderData: (previous) => previous,
  });
  const typing = settledKey !== typedKey;
  const plannable = target.mode === "edit" || Boolean(target.create.name.trim() && target.create.lorebookId);
  const plan = ready || (typing && plannable) ? planQuery.data?.fill : undefined;
  // The first plan lists the bound chats; until the chat is chosen from it, "nothing to fill from" is premature.
  const awaitingChat = useChat && chats.length === 0 && (plan?.chats.length ?? 0) > 0;
  useEffect(() => {
    if (plan) setChats(plan.chats.map((chat) => ({ id: chat.id, name: chat.name })));
  }, [plan]);
  useEffect(() => onBusyChange(busy), [busy, onBusyChange]);
  useEffect(() => () => onBusyChange(false), [onBusyChange]);
  useEffect(() => onResultChange?.(showingResult), [showingResult, onResultChange]);
  useEffect(() => () => onResultChange?.(false), [onResultChange]);

  // A finished job: its suggestion becomes the result card here. Outside knowledge is asked for again next time, once
  // the result is decided (Redo repeats the run as it was).
  const finished = useRef<string | null>(null);
  useEffect(() => {
    if (!job || running(job) || finished.current === job.id) return;
    finished.current = job.id;
    if (job.status === "done" && job.proposalId) setResultId(job.proposalId);
    else setUseModel(false);
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.scribeRuns });
  }, [job, queryClient]);
  const resultQuery = useQuery({
    queryKey: ["lorebook-manager", "scribe-fill-result", resultId],
    queryFn: async () => (await fetchProposals("pending")).find((proposal) => proposal.id === resultId) ?? null,
    enabled: Boolean(resultId),
    staleTime: 0,
  });
  const result = resultQuery.data ?? null;
  const jobGone = jobQuery.error instanceof NodeToolJobMissingError;
  const source = (key: "chat" | "model") => plan?.sources.find((item) => item.key === key);

  // References: the auto-found ones (a removal is remembered) and the picked ones, in the host's several-items field.
  const autoRefs = (plan?.references ?? []).filter((reference) => reference.auto).map((reference) => reference.ref);
  const pickerItems = useMemo<HostPickerListItem[]>(
    () =>
      graphNodes.flatMap((node): HostPickerListItem[] => {
        if (node.ref === rootRef) return [];
        if (node.nodeType === "lore") {
          return [
            {
              id: node.ref,
              label: node.name,
              subtitle: node.tag || null,
              group: node.lorebookName,
              searchText: node.keys.join(" "),
            },
          ];
        }
        if (node.nodeType === "character" || node.nodeType === "persona") {
          return [
            { id: node.ref, label: node.name, group: node.nodeType === "persona" ? "Personas" : "Character cards" },
          ];
        }
        return [];
      }),
    [graphNodes, rootRef],
  );
  // A card or persona says so, so "Mina Ashido" the entry and "Mina Ashido" the card are told apart.
  const referenceItems = pickerItems.map((item) => {
    const kind = item.group === "Personas" ? "persona" : item.group === "Character cards" ? "card" : null;
    const text = [autoRefs.includes(item.id) ? "mentioned" : null, kind].filter(Boolean).join(" · ");
    return text
      ? { ...item, badge: <span className="text-[0.625rem] text-[var(--muted-foreground)]">{text}</span> }
      : item;
  });
  const selectedRefs = [...autoRefs, ...picked.filter((ref) => !autoRefs.includes(ref))];
  const toggleReference = (ref: string) => {
    if (selectedRefs.includes(ref)) {
      setPicked(picked.filter((other) => other !== ref));
      if (!skipped.includes(ref)) setSkipped([...skipped, ref]);
    } else addReferences([ref]);
  };
  const addReferences = (refs: string[]) => {
    setSkipped(skipped.filter((other) => !refs.includes(other)));
    setPicked([...picked, ...refs.filter((ref) => !picked.includes(ref))]);
  };

  const start = async () => {
    setChanging(true);
    setError(null);
    try {
      const next = await startNodeTool(input);
      queryClient.setQueryData(["lorebook-manager", "node-tool-job", next.id], next);
      setResultId(null);
      setJobId(next.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not start the Scribe");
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
      setError(failure instanceof Error ? failure.message : "Could not stop the Scribe");
    } finally {
      setChanging(false);
    }
  };
  const decide = async (decision: "accept" | "redo" | "discard") => {
    if (!resultId) return;
    setChanging(true);
    setError(null);
    try {
      if (decision === "accept") {
        const applied = await decideProposalApi(resultId, "apply");
        setResultId(null);
        setJobId(null);
        setUseModel(false);
        void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
        void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-pending"] });
        void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-untidied"] });
        await queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
        onAccepted(applied);
        return;
      }
      await decideProposalApi(resultId, "dismiss");
      setResultId(null);
      setJobId(null);
      if (decision === "discard") setUseModel(false);
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
      // The plan's "Did you mean" named the suggestion just dismissed.
      if (decision === "discard") void planQuery.refetch();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not do that");
      void resultQuery.refetch();
      return;
    } finally {
      setChanging(false);
    }
    if (decision === "redo") await start();
  };

  const formDirty = target.mode === "edit" && target.formDirty;
  const canRun =
    ready && !busy && !formDirty && Boolean(plan) && !awaitingChat && !plan?.blocked && !planQuery.isFetching;
  const shown = result ? resultLines(result) : null;

  return (
    <div className="space-y-2 rounded border border-[var(--border)] p-3">
      <fieldset className="space-y-2" disabled={busy || showingResult}>
        <legend className="px-1 font-medium">
          {target.mode === "create" ? "Write with the Scribe" : "Fill this entry"}
        </legend>
        <p className="text-[var(--muted-foreground)]">
          {target.mode === "create"
            ? "Say what this entry should be; the Scribe writes its sheet. Content above is used as your draft. Nothing is created until you accept."
            : "Say what to add; the Scribe fills the saved entry. Nothing changes until you accept."}
        </p>
        {plan && plan.similar.length > 0 && !showingResult ? (
          <p className="text-[var(--muted-foreground)]">Did you mean {plan.similar.join(", ")}?</p>
        ) : null}
        <label className="block space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Instructions</span>
          <textarea
            rows={3}
            value={instructions}
            maxLength={1200}
            placeholder="e.g. Tommy, Mina's little brother. Twelve, loves bugs, lives at the dorms."
            onChange={(event) => setInstructions(event.target.value)}
            className={FIELD}
          />
        </label>
        <div className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">References</span>
          {PickerListField ? (
            <PickerListField
              items={referenceItems}
              selectedIds={selectedRefs}
              onToggle={toggleReference}
              onAdd={addReferences}
              title="References"
              triggerLabel="Add entries the Scribe should use"
              triggerClassName="mari-chrome-field min-h-11 w-full rounded px-2 text-xs"
              removeLabel={(name) => `Remove ${name}`}
              searchLabel="Search entries, cards and personas"
              emptyLabel="No entries in this Compendium"
              noMatchesLabel="No match"
              disabled={busy || showingResult}
            />
          ) : (
            <ul className="space-y-1">
              {selectedRefs.map((ref) => (
                <li key={ref} className="flex items-center justify-between gap-2">
                  <span className="truncate">{pickerItems.find((item) => item.id === ref)?.label ?? ref}</span>
                  <button type="button" className={CONTROL} style={CONTROL_STYLE} onClick={() => toggleReference(ref)}>
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="text-[var(--muted-foreground)]">{REFERENCES_HINT[target.mode]}</p>
        </div>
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
              disabled={busy || showingResult}
              value={chatId}
              onChange={setPickedChatId}
              className="mari-chrome-field min-h-11 rounded px-2 text-base"
              options={chats.map((chat) => ({ value: chat.id, label: chat.name }))}
            />
          </div>
        ) : null}
        <label className="flex min-h-11 items-center gap-2">
          <input type="checkbox" checked={useModel} onChange={(event) => setUseModel(event.target.checked)} />
          Let the model add details
        </label>
        <p className="break-words pl-6 text-[var(--muted-foreground)]">
          {useModel ? MODEL_ON : MODEL_OFF[target.mode]}
        </p>
      </fieldset>

      {formDirty ? <p role="alert">Save or undo your changes first: the Scribe fills the saved entry.</p> : null}
      {plan && !awaitingChat && !busy && !showingResult ? (
        plan.blocked ? (
          <p role="alert">{plan.blocked}</p>
        ) : (
          <p>
            {plan.entryName} ·{" "}
            {plan.sheet === "prose" ? "free text" : `${plan.missingFields.length} sheet lines to fill`} · one model call
          </p>
        )
      ) : null}
      {planQuery.isError && ready ? <p role="alert">{planQuery.error.message}</p> : null}
      {jobQuery.isError ? (
        <p role="alert">
          {jobGone
            ? "The server no longer knows this job (it restarted?). Anything it made is in Review."
            : `Could not check the job: ${jobQuery.error.message}`}
        </p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}

      {result && shown ? (
        <div className="space-y-2 rounded border border-[var(--border)] p-2" aria-label="The Scribe's suggestion">
          <p className="font-medium">{result.entryName}</p>
          {shown.summary ? <p className="text-[var(--muted-foreground)]">{shown.summary}</p> : null}
          {shown.keys.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {shown.keys.map((key) => (
                <span
                  key={key}
                  className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]"
                >
                  {key}
                </span>
              ))}
            </div>
          ) : null}
          {shown.text ? (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs leading-relaxed">
              {shown.text}
            </pre>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={CONTROL}
              style={CONTROL_STYLE}
              disabled={changing || formDirty}
              onClick={() => void decide("accept")}
            >
              {target.mode === "create" ? "Accept and create" : "Accept"}
            </button>
            <button
              type="button"
              className={CONTROL}
              style={CONTROL_STYLE}
              disabled={changing || formDirty}
              onClick={() => void decide("redo")}
            >
              Redo
            </button>
            <button
              type="button"
              className={CONTROL}
              style={CONTROL_STYLE}
              disabled={changing}
              onClick={() => void decide("discard")}
            >
              Discard
            </button>
          </div>
          {job?.detail && job.detail !== "Stopped" ? (
            <p className="text-[var(--muted-foreground)]">{job.detail}</p>
          ) : null}
          <p className="text-[var(--muted-foreground)]">Left alone, it waits in Review.</p>
        </div>
      ) : resultId && (resultQuery.isError || (resultQuery.isSuccess && !result)) ? (
        <div className="flex flex-wrap items-center gap-2" role="status">
          <span>
            {resultQuery.isError
              ? `Could not load the suggestion: ${resultQuery.error.message}. It waits in Review.`
              : "This suggestion was already handled in Review."}
          </span>
          <button
            type="button"
            className={CONTROL}
            style={CONTROL_STYLE}
            onClick={() => {
              setResultId(null);
              setJobId(null);
              setUseModel(false);
            }}
          >
            Start over
          </button>
        </div>
      ) : resultId && resultQuery.isPending ? (
        <p role="status">Loading the suggestion…</p>
      ) : null}

      {jobRunning ? (
        <div className="flex flex-wrap items-center gap-2" role="status" aria-live="polite">
          <span>{job!.status === "queued" ? "Queued" : "Writing"}…</span>
          <button
            type="button"
            className={CONTROL}
            style={CONTROL_STYLE}
            disabled={changing}
            onClick={() => void stop()}
          >
            Stop
          </button>
        </div>
      ) : !showingResult ? (
        <button type="button" className={CONTROL} style={CONTROL_STYLE} disabled={!canRun} onClick={() => void start()}>
          {changing ? "Starting…" : target.mode === "create" ? "Write it" : "Fill entry"}
        </button>
      ) : null}
      {job && !running(job) && !jobQuery.isError && !showingResult ? (
        <p role="status">
          {job.status === "done" ? "Finished" : job.status === "cancelled" ? "Stopped" : "Failed"}
          {job.proposalCount === 1 ? "" : ": no suggestion made"}
          {job.detail && job.detail !== "Stopped" ? `. ${job.detail}` : ""}
        </p>
      ) : null}
    </div>
  );
}
