import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Trash2 } from "lucide-react";
import { LmSelect } from "./LmSelect";
import { getHostComponents, type HostPickerListItem } from "./host-components";
import { compareGroups, tagGroupLabel } from "./tag-options";
import {
  type LmFillCreate,
  type LmFillOptions,
  type LmFillReference,
  type LmGraphNode,
  type LmNodeToolJob,
  type LmProposal,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  applyFieldEdits,
  normalizeFieldEdits,
} from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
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
import { rememberFillSources, savedFillSources, watchFillSources } from "./fill-sources";

// Write with the Scribe (D3b-4), in New entry (creates the entry) and Edit entry (fills the saved one). Same job as
// Fill entry in Node tools, plus what only a person can give: instructions, a draft (New entry's Content) and picked
// references. The result is one suggestion, laid into the form (D3b-4b): Accept saves the form, Redo writes again,
// Discard puts the form back. Left alone, it waits in Review.

const MODEL_ON =
  "The model may add what it knows about this name (a canon character, a real place) and make up details that fit your instructions and the world. It can be wrong; your sources win";
const MODEL_OFF = {
  create: "Off: the Scribe uses only your instructions, the draft, the references and the chat",
  edit: "Off: the Scribe uses only your instructions, the entry, its card, the references and the chat",
};
const REFERENCES_HINT = {
  create:
    "Entries your name, draft or instructions mention, entries that already mention it, and what would come up in play for them are added for you; remove any that don't belong. Always-on entries are read anyway.",
  edit: "The entry's links and mentions (both ways), what your instructions mention, and what would come up in play are added for you; remove any that don't belong. Always-on entries are read anyway.",
};
const FIELD = "mari-chrome-field w-full rounded p-2 text-xs leading-relaxed";
const CONTROL = "mari-chrome-control min-h-11";
const CONTROL_STYLE = { minHeight: 44, paddingInline: 12 };
/** PickerListField's own row, so the grouped list reads as the same field. */
const REFERENCE_ROW =
  "flex items-start gap-2.5 rounded-lg bg-[var(--primary)]/10 px-3 py-2 ring-1 ring-[var(--primary)]/30";
/** An always-on entry: the reader's "Constant (always on)" chip colours (EntryReaderModal), read anyway, not removable. */
const ALWAYS_ON_ROW = "flex items-start gap-2.5 rounded-lg border border-amber-500/45 bg-amber-500/10 px-3 py-2";
const REMOVE_BUTTON =
  "flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[var(--muted-foreground)] transition-colors hover:bg-[var(--destructive)]/15 hover:text-[var(--destructive)] disabled:opacity-50 max-md:-my-2 max-md:h-11 max-md:w-11";

const running = (job: LmNodeToolJob | undefined) => job?.status === "running" || job?.status === "queued";
type SectionTarget = { mode: "create"; create: LmFillCreate; draft: string } | { mode: "edit"; rootRef: string };

/** What the form does with a result: "kept" after the form saved it, "redo" to write again, "discard" to drop it. */
export type ScribeDecision = "kept" | "redo" | "discard";

/** A result waiting in the form. `decide` closes the suggestion; it resolves false when that failed (the section says why). */
export interface ScribeResult {
  proposal: LmProposal;
  /** What the run left out, and why. */
  detail: string | null;
  decide: (decision: ScribeDecision) => Promise<boolean>;
}

const isString = (value: unknown): value is string => typeof value === "string";

/**
 * The form's Content, summary and keys with a suggestion laid in, from the form as it was before: a new entry's text and
 * keys, or an update's lines applied to the entry's text and its keys added.
 */
export function scribeFormValues(
  proposal: LmProposal,
  content: string,
  keys: readonly string[],
): { content: string; description: string | null; keys: string[] } {
  const patch = proposal.patch;
  const description = typeof patch.description === "string" && patch.description.trim() ? patch.description : null;
  if (proposal.kind === "create_entry") {
    const created = Array.isArray(patch.keys) ? patch.keys.filter(isString) : [];
    return {
      content: typeof patch.content === "string" ? patch.content : content,
      description,
      keys: created.length > 0 ? created : [...keys],
    };
  }
  const merged = [...keys];
  for (const key of Array.isArray(patch.addKeys) ? patch.addKeys.filter(isString) : []) {
    if (key.trim() && !merged.some((known) => known.trim().toLowerCase() === key.trim().toLowerCase())) {
      merged.push(key.trim());
    }
  }
  return {
    content:
      typeof patch.content === "string"
        ? patch.content
        : applyFieldEdits(content, normalizeFieldEdits(patch.fieldEdits)),
    description,
    keys: merged,
  };
}

/** An always-on entry listed by its id link: read anyway (removing it would only move it into the world lines). */
const linkedAlwaysOn = (reference: LmFillReference) =>
  Boolean(reference.alwaysOn) && (reference.relation === "links_to" || reference.relation === "linked_from");

/** How a reference is related, as its row says it. */
function relationText(reference: LmFillReference): string {
  const labels = reference.relationLabels.join(", ");
  const how =
    reference.relation === "links_to"
      ? `linked${labels ? `: ${labels}` : ""}`
      : reference.relation === "linked_from"
        ? `links here${labels ? `: ${labels}` : ""}`
        : reference.relation === "mentions"
          ? "mentioned"
          : reference.relation === "mentioned_by"
            ? "mentions this"
            : reference.relation === "matched"
              ? `would come up${labels ? `: ${labels}` : ""}`
              : reference.relation === "always_on"
                ? "always on"
                : "added by you";
  return reference.kind === "lore" ? how : `${how} · ${reference.kind === "persona" ? "persona" : "card"}`;
}

/** A reference group with more entries than this starts folded (Gate 3: Edit had become an endless scroll). */
const OPEN_UP_TO = 6;

/** One reference group, folded like the Scribe fold: a drawn chevron, since a flex `<summary>` loses the marker. */
function ReferenceGroup({
  heading,
  count,
  amber = false,
  action,
  children,
}: {
  heading: string;
  count: number;
  amber?: boolean;
  action?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(count <= OPEN_UP_TO);
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary
        className={`flex min-h-8 cursor-pointer items-center gap-1.5 pt-1 text-[0.6875rem] font-medium max-md:min-h-11 ${amber ? "text-amber-500" : "text-[var(--muted-foreground)]"}`}
      >
        <ChevronRight
          size={12}
          aria-hidden="true"
          className="shrink-0"
          style={{ transform: open ? "rotate(90deg)" : undefined, transition: "transform 150ms ease" }}
        />
        <span className="min-w-0 flex-1">
          {heading} · {count}
        </span>
        {action}
      </summary>
      <div className="space-y-1">{children}</div>
    </details>
  );
}

/** The run button as the form's footer shows it while the Scribe fold is open (D3b-5: Write it leads there). */
export interface ScribeRunner {
  label: string;
  canRun: boolean;
  run: () => void;
}

const CARDS_GROUP = "Cards & personas";
const byReferenceGroup = compareGroups([], [CARDS_GROUP]);
const byPickerGroup = compareGroups(["Character cards", "Personas"]);

export function ScribeFillSection({
  compendiumId,
  target,
  graphNodes,
  onBusyChange,
  onResult,
  beforeRun,
  onRunnerChange,
}: {
  compendiumId: string;
  target: SectionTarget;
  /** The Compendium's graph nodes, for the references picker. */
  graphNodes: readonly LmGraphNode[];
  onBusyChange: (busy: boolean) => void;
  /** The result to lay into the form, or null when there is none (any more): the form then puts back what it had. */
  onResult: (result: ScribeResult | null) => void;
  /** Edit entry: save the form before a run, since the Scribe fills the saved entry. False stops the run. */
  beforeRun?: () => Promise<boolean>;
  /** The run button for the form's footer, or null while a job runs or a result shows. */
  onRunnerChange?: (runner: ScribeRunner | null) => void;
}) {
  const queryClient = useQueryClient();
  const PickerListField = getHostComponents().PickerListField;
  const [saved] = useState(() => savedFillSources(compendiumId));
  const [useChat, setUseChat] = useState(saved.chat !== false);
  const [pickedChatId, setPickedChatId] = useState<string | null>(saved.chatId);
  // New entry stays mounted between opens: a chat choice saved in Fill entry meanwhile shows here too.
  useEffect(
    () =>
      watchFillSources(compendiumId, () => {
        const now = savedFillSources(compendiumId);
        setUseChat(now.chat !== false);
        setPickedChatId(now.chatId);
      }),
    [compendiumId],
  );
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
    // The form is yours to read before it saves: the Scribe may rewrite any line your instructions ask it to.
    replaceFilled: true,
    ...(settled.create ? { create: settled.create } : {}),
    ...(settled.draft ? { draft: settled.draft } : {}),
    ...(settled.instructions.trim() ? { instructions: settled.instructions } : {}),
    ...(picked.length > 0 ? { references: picked } : {}),
    ...(skipped.length > 0 ? { skipReferences: skipped } : {}),
  };
  const input = { compendiumId, rootRef, mode: "fill" as const, includeNeighbors: false, fill };
  // Redo repeats the last run as it was, whatever the form holds now (the result itself, while it shows).
  const lastInput = useRef(input);

  const jobQuery = useQuery({
    queryKey: ["lorebook-manager", "node-tool-job", jobId],
    queryFn: () => fetchNodeTool(jobId!),
    enabled: Boolean(jobId),
    // A failed check (a network blip) keeps polling and keeps Stop; only a job the server no longer knows ends it, as in
    // NodeToolsPanel. Stopping on any error re-enabled the run button while the server still wrote (H2-2).
    refetchInterval: (query) =>
      query.state.error instanceof NodeToolJobMissingError
        ? false
        : !query.state.data || running(query.state.data)
          ? 1500
          : false,
    retry: false,
  });
  const job = jobQuery.data;
  const jobGone = jobQuery.error instanceof NodeToolJobMissingError;
  const jobRunning = running(job) && !jobGone;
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
    // While a result shows, the form holds the result, not the user's draft: no plan from it.
    enabled: ready && !busy && !showingResult,
    staleTime: 0,
    retry: false,
    placeholderData: (previous) => previous,
  });
  const typing = settledKey !== typedKey;
  const plannable = target.mode === "edit" || Boolean(target.create.name.trim() && target.create.lorebookId);
  const plan = ready || (typing && plannable) || showingResult ? planQuery.data?.fill : undefined;
  // The first plan lists the bound chats; until the chat is chosen from it, "nothing to fill from" is premature.
  const awaitingChat = useChat && chats.length === 0 && (plan?.chats.length ?? 0) > 0;
  useEffect(() => {
    if (plan) setChats(plan.chats.map((chat) => ({ id: chat.id, name: chat.name })));
  }, [plan]);
  useEffect(() => onBusyChange(busy), [busy, onBusyChange]);
  useEffect(() => () => onBusyChange(false), [onBusyChange]);

  // A finished job: its suggestion becomes the result in the form. Outside knowledge is asked for again next time, once
  // the result is decided (Redo repeats the run as it was).
  const finished = useRef<string | null>(null);
  useEffect(() => {
    if (!job || running(job) || finished.current === job.id) return;
    finished.current = job.id;
    if (job.status === "done" && job.proposalId) setResultId(job.proposalId);
    else setUseModel(false);
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.scribeRuns });
    // As NodeToolsPanel does: a fill changes what the Graph counts as waiting and as not tidied.
    void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-pending"] });
    void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-untidied"] });
  }, [job, queryClient]);
  const resultQuery = useQuery({
    queryKey: ["lorebook-manager", "scribe-fill-result", resultId],
    queryFn: async () => (await fetchProposals("pending")).find((proposal) => proposal.id === resultId) ?? null,
    enabled: Boolean(resultId),
    staleTime: 0,
  });
  const result = resultQuery.data ?? null;
  const source = (key: "chat" | "model") => plan?.sources.find((item) => item.key === key);

  const start = async (runInput = input, redo = false) => {
    setChanging(true);
    setError(null);
    try {
      if (!redo && beforeRun && !(await beforeRun())) return;
      const next = await startNodeTool(runInput);
      lastInput.current = runInput;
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
  // Every decision dismisses the suggestion: "kept" because the form wrote it already (applying it would write twice).
  const decide = async (decision: ScribeDecision): Promise<boolean> => {
    if (!resultId) return false;
    setChanging(true);
    setError(null);
    try {
      await decideProposalApi(resultId, "dismiss");
    } catch (failure) {
      // Kept: the form saved it; a suggestion that is gone from Review meanwhile is no error then.
      if (decision !== "kept") {
        setError(failure instanceof Error ? failure.message : "Could not do that");
        void resultQuery.refetch();
        setChanging(false);
        return false;
      }
    }
    setResultId(null);
    setJobId(null);
    if (decision !== "redo") setUseModel(false);
    void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
    void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-pending"] });
    void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-untidied"] });
    setChanging(false);
    // The plan's "Did you mean" named the suggestion just dismissed.
    if (decision === "discard") void planQuery.refetch();
    if (decision === "redo") await start(lastInput.current, true);
    return true;
  };

  // Hand the result to the form once it loads, and null once it is gone; latest callbacks, so the form reads its state
  // as it is then.
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;
  const decideRef = useRef(decide);
  decideRef.current = decide;
  const sentId = useRef<string | null>(null);
  useEffect(() => {
    const id = result?.id ?? null;
    if (id === sentId.current) return;
    // Loading, or handled elsewhere: wait until the card is cleared ("Start over").
    if (!id && resultId) return;
    sentId.current = id;
    onResultRef.current(
      result
        ? {
            proposal: result,
            detail: job?.detail && job.detail !== "Stopped" ? job.detail : null,
            decide: (decision) => decideRef.current(decision),
          }
        : null,
    );
  }, [result, resultId, job]);

  // References: the plan's (the entry's neighbours, auto-found; a removal is remembered) and the picked ones, grouped
  // by category, each with its summary and how it is related.
  const references = plan?.references ?? [];
  const alwaysOn = useMemo(() => plan?.alwaysOn ?? [], [plan]);
  const autoRefs = references.filter((reference) => reference.auto).map((reference) => reference.ref);
  // Grouped by category (the first tag), like the Link target picker; an always-on entry is read anyway.
  const pickerItems = useMemo<HostPickerListItem[]>(() => {
    // The world lines and the linked always-on entries; one past the lines' cap isn't read unless picked.
    const readAnyway = new Set(
      [...alwaysOn, ...(plan?.references ?? []).filter(linkedAlwaysOn)].map((reference) => reference.ref),
    );
    return graphNodes
      .flatMap((node): HostPickerListItem[] => {
        if (node.ref === rootRef) return [];
        if (node.nodeType === "lore") {
          return [
            {
              id: node.ref,
              label: node.name,
              subtitle: node.lorebookName,
              group: tagGroupLabel(node.tag),
              searchText: [node.tag, ...node.keys].join(" "),
              ...(readAnyway.has(node.ref) ? { disabledReason: "Always on: the Scribe reads it anyway" } : {}),
            },
          ];
        }
        if (node.nodeType === "character" || node.nodeType === "persona") {
          return [
            { id: node.ref, label: node.name, group: node.nodeType === "persona" ? "Personas" : "Character cards" },
          ];
        }
        return [];
      })
      .sort((a, b) => byPickerGroup(a.group!, b.group!) || a.label.localeCompare(b.label));
  }, [graphNodes, rootRef, alwaysOn, plan]);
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
  // A just-picked one isn't in the plan until it refreshes: shown from the graph meanwhile.
  const shownReferences = selectedRefs.flatMap((ref): LmFillReference[] => {
    const known = references.find((reference) => reference.ref === ref);
    if (known) return [known];
    const node = graphNodes.find((candidate) => candidate.ref === ref);
    if (!node || node.nodeType === "lorebook") return [];
    return [
      {
        ref,
        name: node.name,
        kind: node.nodeType === "lore" ? "lore" : node.nodeType,
        detail: "",
        auto: false,
        relation: "picked",
        relationLabels: [],
        family: node.family,
        category: node.nodeType === "lore" ? (node.tag.split(",")[0] ?? "").trim().toLowerCase() : "",
        summary: "",
      },
    ];
  });
  // What would come up in play is its own group, removable at once; the rest by category, cards and personas last.
  const matched = shownReferences.filter((reference) => reference.relation === "matched");
  const byCategory = new Map<string, LmFillReference[]>();
  for (const reference of shownReferences) {
    if (reference.relation === "matched") continue;
    const group = reference.kind === "lore" ? tagGroupLabel(reference.category) : CARDS_GROUP;
    byCategory.set(group, [...(byCategory.get(group) ?? []), reference]);
  }
  const groups = [...byCategory.entries()]
    .sort(([a], [b]) => byReferenceGroup(a, b))
    .map(([group, items]) => ({ group, items }));
  // Like removing each row: one you picked as well goes too, instead of coming back as "added by you".
  const removeMatched = () => {
    const refs = matched.map((reference) => reference.ref);
    setPicked(picked.filter((ref) => !refs.includes(ref)));
    setSkipped([...skipped, ...refs.filter((ref) => !skipped.includes(ref))]);
  };
  const referenceRow = (reference: LmFillReference) => (
    <div key={reference.ref} className={reference.relation === "always_on" ? ALWAYS_ON_ROW : REFERENCE_ROW}>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <span className="min-w-0 truncate text-xs">{reference.name}</span>
          <span
            className={`shrink-0 text-[0.625rem] ${reference.relation === "always_on" ? "text-amber-500" : "text-[var(--muted-foreground)]"}`}
          >
            {relationText(reference)}
            {reference.alwaysOn ? <span className="text-amber-500"> · always on</span> : null}
          </span>
        </div>
        {reference.summary ? (
          <p className="line-clamp-2 text-[0.6875rem] text-[var(--muted-foreground)]">{reference.summary}</p>
        ) : null}
      </div>
      {reference.relation === "always_on" || linkedAlwaysOn(reference) ? null : (
        <button
          type="button"
          disabled={busy || showingResult}
          onClick={() => toggleReference(reference.ref)}
          className={REMOVE_BUTTON}
          title="Remove"
          aria-label={`Remove ${reference.name}`}
        >
          <Trash2 size="0.6875rem" />
        </button>
      )}
    </div>
  );

  const canRun = ready && !busy && Boolean(plan) && !awaitingChat && !plan?.blocked && !planQuery.isFetching;
  const runLabel = changing ? "Starting…" : target.mode === "create" ? "Write it" : "Rewrite it";
  const showsRun = !jobRunning && !showingResult;
  const resultGone = showingResult && (resultQuery.isError || (resultQuery.isSuccess && !result));
  const resultLoading = showingResult && resultQuery.isPending;
  const startOver = () => {
    setResultId(null);
    setJobId(null);
    setUseModel(false);
  };

  // The footer's main button runs the same start, with what the section holds when it is pressed. While the result
  // loads it says so, and a result handled elsewhere offers Start over there too: never a dead grey button.
  const startRef = useRef(start);
  startRef.current = start;
  const startOverRef = useRef(startOver);
  startOverRef.current = startOver;
  const onRunnerRef = useRef(onRunnerChange);
  onRunnerRef.current = onRunnerChange;
  useEffect(() => {
    onRunnerRef.current?.(
      showsRun
        ? { label: runLabel, canRun, run: () => void startRef.current() }
        : resultGone
          ? { label: "Start over", canRun: true, run: () => startOverRef.current() }
          : resultLoading
            ? { label: "Loading…", canRun: false, run: () => undefined }
            : null,
    );
  }, [showsRun, runLabel, canRun, resultGone, resultLoading]);
  useEffect(() => () => onRunnerRef.current?.(null), []);

  return (
    <div className="space-y-2 rounded border border-[var(--border)] p-3">
      {/* Titled by the "Write with the Scribe" fold around it (EntryReaderModal's ScribeFold). */}
      <fieldset className="min-w-0 space-y-2" disabled={busy || showingResult}>
        <p className="text-[var(--muted-foreground)]">
          {target.mode === "create"
            ? "Say what this entry should be; the Scribe writes its sheet into the form. Content above is used as your draft. Nothing is created until you accept."
            : "Say what to add; the Scribe rewrites the entry in the form. Rewrite it saves your changes first. Nothing more is saved until you accept."}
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
        <label className="flex min-h-11 items-center gap-2">
          <input
            type="checkbox"
            checked={chatId !== null}
            disabled={chats.length === 0}
            onChange={(event) => {
              setUseChat(event.target.checked);
              rememberFillSources(compendiumId, { chat: event.target.checked });
            }}
          />
          Find in a chat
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
              onChange={(next) => {
                setPickedChatId(next);
                rememberFillSources(compendiumId, { chat: true, chatId: next });
              }}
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

      {/* Gate 3: the run sits right under the boxes, above References, so Edit doesn't scroll to it. */}
      {plan && !awaitingChat && !busy && !showingResult ? (
        plan.blocked ? (
          <p role="alert">{plan.blocked}</p>
        ) : (
          <p>
            {plan.entryName} ·{" "}
            {plan.sheet === "prose"
              ? "free text"
              : `${plan.missingFields.length} sheet lines to fill, others rewritten where asked`}{" "}
            · one model call
          </p>
        )
      ) : null}
      {planQuery.isError && ready ? <p role="alert">{planQuery.error.message}</p> : null}
      {jobQuery.isError ? (
        <p role="alert">
          {jobGone
            ? "The server no longer knows this job (it restarted?). Anything it made is in Review."
            : `Could not check the job (${jobQuery.error.message}); still trying.`}
        </p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}

      {result ? (
        <p role="status">
          The Scribe's version is in the form above: Accept, Redo or Discard it under Content. Left alone, it waits in
          Review.
          {job?.detail && job.detail !== "Stopped" ? ` ${job.detail}.` : ""}
        </p>
      ) : resultGone ? (
        <div className="flex flex-wrap items-center gap-2" role="status">
          <span>
            {resultQuery.isError
              ? `Could not load the suggestion: ${resultQuery.error.message}. It waits in Review.`
              : "This suggestion was already handled in Review."}
          </span>
          <button type="button" className={CONTROL} style={CONTROL_STYLE} onClick={startOver}>
            Start over
          </button>
        </div>
      ) : resultLoading ? (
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
      ) : showsRun ? (
        <button type="button" className={CONTROL} style={CONTROL_STYLE} disabled={!canRun} onClick={() => void start()}>
          {runLabel}
        </button>
      ) : null}
      {job && !running(job) && !jobQuery.isError && !showingResult ? (
        <p role="status">
          {job.status === "done" ? "Finished" : job.status === "cancelled" ? "Stopped" : "Failed"}
          {job.proposalCount === 1 ? "" : ": no suggestion made"}
          {job.detail && job.detail !== "Stopped" ? `. ${job.detail}` : ""}
        </p>
      ) : null}

      <fieldset className="min-w-0 space-y-2" disabled={busy || showingResult}>
        <div className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">References</span>
          {PickerListField ? (
            // The field's own flat list is hidden: the grouped list below shows the same picks with more to read.
            <div data-lm-refs-picker>
              <style>{`[data-lm-refs-picker] > div > div.flex-col { display: none; }`}</style>
              <PickerListField
                items={pickerItems}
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
            </div>
          ) : null}
          {alwaysOn.length > 0 ? (
            <ReferenceGroup heading="Always on" count={alwaysOn.length} amber>
              {alwaysOn.map(referenceRow)}
            </ReferenceGroup>
          ) : null}
          {matched.length > 0 ? (
            <ReferenceGroup
              heading="Would come up in play"
              count={matched.length}
              action={
                <button
                  type="button"
                  disabled={busy || showingResult}
                  onClick={(event) => {
                    // Inside the summary: removing must not fold the group too.
                    event.preventDefault();
                    removeMatched();
                  }}
                  className="mari-chrome-control mari-chrome-control--small"
                >
                  Remove all
                </button>
              }
            >
              {matched.map(referenceRow)}
            </ReferenceGroup>
          ) : null}
          {groups.map((group) => (
            <ReferenceGroup key={group.group} heading={group.group} count={group.items.length}>
              {group.items.map(referenceRow)}
            </ReferenceGroup>
          ))}
          <p className="text-[var(--muted-foreground)]">{REFERENCES_HINT[target.mode]}</p>
        </div>
      </fieldset>
    </div>
  );
}
