import { randomUUID } from "node:crypto";
import {
  parseEntityRef,
  representedEntityRefs,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import type {
  LmEntryNode,
  LmFillCreate,
  LmFillOptions,
  LmNodeToolJob,
  LmNodeToolMode,
  LmNodeToolPlan,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { resolveCompendiumSettings } from "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js";
import { CompendiumStoreError, getCompendium } from "./compendiums-store.js";
import { createFillRoot, gatherFill, normalizeFillOptions, runFill, type FillContext } from "./fill-entry.js";
import { runInBackgroundQueue } from "./loresmith.js";
import { getLorebookManagerRuntime } from "./package-runtime.js";
import { compendiumGraph, compendiumGraphParts, runScribeWeaver } from "./scribe-weaver.js";
import { getSettings } from "./settings-store.js";

// ── Node tools (D2): Weaver-only or Scribe + Weaver on one selected entry, optionally its immediate neighbours. ──
// Plans and frontiers are built from the fresh compendium graph without a model call. A job freezes that frontier,
// then runs one root call and neighbour batches through runScribeWeaver's targeted mode. Jobs stay in memory and are
// deliberately capped: this is an on-demand tool, not a persistent queue.

/** Neighbours beside the root, so a dense hub cannot turn one click into hundreds of calls. */
const MAX_NEIGHBOURS = 20;
/** Neighbours per model call when the job doesn't say: small batches keep each call's links focused. */
export const DEFAULT_NEIGHBOURS_PER_CALL = 5;
const MAX_NEIGHBOURS_PER_CALL = MAX_NEIGHBOURS;
/** Create & fill's root: the entry doesn't exist yet. */
export const CREATE_ROOT_REF = "new";
/** Terminal jobs kept for GET /job; the active one is never pruned. */
const MAX_TERMINAL_JOBS = 20;

export interface NodeToolInput {
  compendiumId: string;
  rootRef: string;
  mode: LmNodeToolMode;
  includeNeighbors: boolean;
  /** 1–20; defaults to DEFAULT_NEIGHBOURS_PER_CALL. */
  neighboursPerCall?: number;
  /** Fill entry's sources and Replace filled lines. */
  fill?: LmFillOptions;
}

interface NodeToolJobState {
  job: LmNodeToolJob;
  controller: AbortController;
  stopRequested: boolean;
}

const jobs = new Map<string, NodeToolJobState>();
const terminalOrder: string[] = [];

const isActive = (status: LmNodeToolJob["status"]) => status === "queued" || status === "running";

function cloneJob(job: LmNodeToolJob): LmNodeToolJob {
  return {
    ...job,
    entries: job.entries.map((entry) => ({ ...entry })),
    currentEntryNames: [...job.currentEntryNames],
  };
}

function activeJob(): NodeToolJobState | null {
  for (const state of jobs.values()) if (isActive(state.job.status)) return state;
  return null;
}

function rememberTerminal(id: string): void {
  if (!terminalOrder.includes(id)) terminalOrder.push(id);
  while (terminalOrder.length > MAX_TERMINAL_JOBS) {
    const oldest = terminalOrder.shift();
    if (oldest) jobs.delete(oldest);
  }
}

function settle(state: NodeToolJobState, status: "done" | "cancelled" | "failed", detail: string | null): void {
  if (!isActive(state.job.status)) return;
  state.job.status = status;
  state.job.detail = detail;
  state.job.currentEntryNames = [];
  state.job.finishedAt = new Date().toISOString();
  rememberTerminal(state.job.id);
}

function planEntries(entries: readonly LmEntryNode[]): LmNodeToolPlan["entries"] {
  return entries.map((entry) => ({ id: entry.id, ref: entry.ref, name: entry.name }));
}

function eligibleSource(
  entry: LmEntryNode,
  compendiumBooks: ReadonlySet<string>,
  enabledBooks: ReadonlySet<string>,
): boolean {
  return compendiumBooks.has(entry.lorebookId) && enabledBooks.has(entry.lorebookId) && entry.enabled && !entry.locked;
}

function disabledReason(entry: LmEntryNode): string {
  return entry.enabled ? `The lorebook "${entry.lorebookName}" is disabled` : `"${entry.name}" is disabled`;
}

/** Resolve a lore entry, or the lore entry representing a card/persona, inside the Compendium's enabled books. */
function resolveRoot(
  payload: Awaited<ReturnType<typeof compendiumGraph>>,
  compendiumBooks: ReadonlySet<string>,
  enabledBooks: ReadonlySet<string>,
  rootRef: string,
): LmEntryNode {
  const parsed = parseEntityRef(rootRef);
  if (!parsed || (parsed.kind !== "lore" && parsed.kind !== "char" && parsed.kind !== "persona")) {
    throw new CompendiumStoreError("rootRef must be a lore, character or persona reference", 400);
  }
  const entries = payload.nodes.filter(
    (node): node is LmEntryNode => node.nodeType === "lore" && compendiumBooks.has(node.lorebookId),
  );
  const candidates =
    parsed.kind === "lore"
      ? entries.filter((entry) => entry.ref === parsed.ref)
      : entries.filter((entry) =>
          representedEntityRefs(entry.relationships).some((represented) => represented.ref === parsed.ref),
        );
  if (candidates.length === 0) {
    if (parsed.kind !== "lore") {
      throw new CompendiumStoreError(
        `This ${parsed.kind === "char" ? "card" : "persona"} has no linked lore entry in the Compendium. Create a linked entry first.`,
        400,
      );
    }
    throw new CompendiumStoreError("That lore entry isn't in this Compendium", 400);
  }
  const entry = candidates.find((candidate) => eligibleSource(candidate, compendiumBooks, enabledBooks));
  if (!entry) {
    const first = candidates[0]!;
    throw new CompendiumStoreError(first.locked ? `"${first.name}" is locked` : disabledReason(first), 400);
  }
  return entry;
}

function neighbourEntries(
  payload: Awaited<ReturnType<typeof compendiumGraph>>,
  root: LmEntryNode,
  compendiumBooks: ReadonlySet<string>,
  enabledBooks: ReadonlySet<string>,
): LmEntryNode[] {
  const connected = new Set<string>();
  const rootRefs = new Set([root.ref, ...representedEntityRefs(root.relationships).map((entity) => entity.ref)]);
  for (const edge of [...payload.explicitEdges, ...payload.mentionEdges]) {
    if (rootRefs.has(edge.sourceRef) && !rootRefs.has(edge.targetRef)) connected.add(edge.targetRef);
    if (rootRefs.has(edge.targetRef) && !rootRefs.has(edge.sourceRef)) connected.add(edge.sourceRef);
  }
  // A card/persona neighbor is processed through its linked lore entry, just like a card/persona root.
  for (const node of payload.nodes) {
    if (node.nodeType !== "lore" || !eligibleSource(node, compendiumBooks, enabledBooks)) continue;
    if (representedEntityRefs(node.relationships).some((entity) => connected.has(entity.ref))) connected.add(node.ref);
  }
  return payload.nodes.filter(
    (node): node is LmEntryNode =>
      node.nodeType === "lore" &&
      node.ref !== root.ref &&
      connected.has(node.ref) &&
      eligibleSource(node, compendiumBooks, enabledBooks),
  );
}

function checkedInput(input: NodeToolInput): NodeToolInput {
  const compendiumId = input.compendiumId.trim();
  const rootRef = input.rootRef.trim();
  if (!compendiumId) throw new CompendiumStoreError("compendiumId is required", 400);
  if (!rootRef) throw new CompendiumStoreError("rootRef is required", 400);
  if (input.mode !== "weaver" && input.mode !== "duo" && input.mode !== "fill") {
    throw new CompendiumStoreError('mode must be "weaver", "duo" or "fill"', 400);
  }
  if (input.mode === "fill") {
    // One entry, one call: neighbours never join a fill.
    const fill = normalizeFillOptions(input.fill);
    if (rootRef === CREATE_ROOT_REF && !fill.create) {
      throw new CompendiumStoreError("Create & fill needs a name and a lorebook", 400);
    }
    if (rootRef !== CREATE_ROOT_REF) {
      delete fill.create;
      delete fill.draft;
    }
    return { compendiumId, rootRef, mode: "fill", includeNeighbors: false, fill };
  }
  const perCall = Number(input.neighboursPerCall ?? DEFAULT_NEIGHBOURS_PER_CALL);
  const neighboursPerCall = Number.isFinite(perCall)
    ? Math.min(MAX_NEIGHBOURS_PER_CALL, Math.max(1, Math.floor(perCall)))
    : DEFAULT_NEIGHBOURS_PER_CALL;
  return { ...input, compendiumId, rootRef, neighboursPerCall };
}

/** The fresh graph, the Compendium's settings and the checked entry: lock, existence and enabled state as they are now. */
async function fillContext(
  compendiumId: string,
  rootRef: string,
  create?: LmFillCreate | null,
  draft = "",
  withMentions = false,
): Promise<FillContext> {
  const documents = getLorebookManagerRuntime().persistence.documents;
  const compendium = await getCompendium(documents, compendiumId);
  if (!compendium) throw new CompendiumStoreError("Compendium not found", 404);
  if (compendium.lorebookIds.length === 0) {
    throw new CompendiumStoreError("This Compendium has no lorebooks", 400);
  }
  // A fill scans its own entry's mentions (`mentionEdgesOf`, O(n)); only the neighbour search needs every pair's (O(n²),
  // 1.2 s at 1,000 entries, measured).
  const [{ payload, scanTextByRef }, globalSettings] = await Promise.all([
    compendiumGraphParts(compendium, withMentions),
    getSettings(documents),
  ]);
  const compendiumBooks = new Set(compendium.lorebookIds);
  const enabledBooks = new Set(payload.lorebooks.filter((book) => book.enabled).map((book) => book.id));
  const settings = resolveCompendiumSettings(globalSettings, compendium.overrides);
  if (rootRef === CREATE_ROOT_REF && create) {
    const book = payload.lorebooks.find((candidate) => candidate.id === create.lorebookId);
    if (!book || !compendiumBooks.has(book.id)) {
      throw new CompendiumStoreError("That lorebook isn't in this Compendium", 400);
    }
    if (!enabledBooks.has(book.id)) throw new CompendiumStoreError(`The lorebook "${book.name}" is disabled`, 400);
    return { compendium, payload, scanTextByRef, root: createFillRoot(create, book, draft), settings, create };
  }
  const root = resolveRoot(payload, compendiumBooks, enabledBooks, rootRef);
  return { compendium, payload, scanTextByRef, root, settings };
}

/** What a job would do, from the compendium graph as it is now; no model call. */
export async function planNodeTool(input: NodeToolInput): Promise<LmNodeToolPlan> {
  const { compendiumId, rootRef, mode, includeNeighbors, neighboursPerCall, fill } = checkedInput(input);
  if (mode === "fill") {
    const ctx = await fillContext(compendiumId, rootRef, fill!.create, fill!.draft);
    const { plan } = await gatherFill(ctx, fill!);
    return {
      compendiumId: ctx.compendium.id,
      rootRef: ctx.create ? CREATE_ROOT_REF : ctx.root.ref,
      mode,
      includeNeighbors: false,
      entries: planEntries([ctx.root]),
      estimatedCalls: plan.blocked ? 0 : 1,
      batchSize: 1,
      truncated: false,
      fill: plan,
    };
  }
  if (rootRef === CREATE_ROOT_REF) throw new CompendiumStoreError("Only Fill entry can create an entry", 400);
  const { compendium, payload, root } = await fillContext(compendiumId, rootRef, null, "", includeNeighbors);
  const compendiumBooks = new Set(compendium.lorebookIds);
  const enabledBooks = new Set(payload.lorebooks.filter((book) => book.enabled).map((book) => book.id));
  const allNeighbours = includeNeighbors ? neighbourEntries(payload, root, compendiumBooks, enabledBooks) : [];
  const neighbours = allNeighbours.slice(0, MAX_NEIGHBOURS);
  const batchSize = neighboursPerCall ?? DEFAULT_NEIGHBOURS_PER_CALL;
  const batches = 1 + (neighbours.length > 0 ? Math.ceil(neighbours.length / batchSize) : 0);
  return {
    compendiumId: compendium.id,
    rootRef: root.ref,
    mode,
    includeNeighbors,
    entries: planEntries([root, ...neighbours]),
    estimatedCalls: batches * (mode === "weaver" ? 1 : 2),
    batchSize,
    truncated: includeNeighbors && allNeighbours.length > MAX_NEIGHBOURS,
  };
}

function batchesOf(plan: LmNodeToolPlan): LmNodeToolPlan["entries"][] {
  const [root, ...rest] = plan.entries;
  if (!root) return [];
  const batches: LmNodeToolPlan["entries"][] = [[root]];
  for (let start = 0; start < rest.length; start += plan.batchSize) {
    batches.push(rest.slice(start, start + plan.batchSize));
  }
  return batches;
}

/** Fill entry: the entry and its sources are read again right before the one call. */
async function executeFill(state: NodeToolJobState, rootRef: string, options: LmFillOptions): Promise<void> {
  const job = state.job;
  const stopped = () => state.stopRequested || state.controller.signal.aborted;
  let ctx: FillContext;
  let gathered: Awaited<ReturnType<typeof gatherFill>>;
  try {
    ctx = await fillContext(job.compendiumId, rootRef, options.create, options.draft);
    gathered = await gatherFill(ctx, options);
  } catch (error) {
    if (stopped()) {
      settle(state, "cancelled", "Stopped");
      return;
    }
    job.skippedEntries = 1;
    settle(state, "failed", error instanceof Error ? error.message : String(error));
    return;
  }
  if (stopped()) {
    settle(state, "cancelled", "Stopped");
    return;
  }
  if (gathered.plan.blocked) {
    job.skippedEntries = 1;
    settle(state, "failed", gathered.plan.blocked);
    return;
  }
  job.currentEntryNames = [ctx.root.name];
  const outcome = await runFill(ctx, gathered, options, state.controller.signal);
  if (outcome.proposalId) {
    job.proposalCount = 1;
    job.proposalId = outcome.proposalId;
  }
  if (outcome.status === "stopped" || (stopped() && !outcome.proposalId)) {
    settle(state, "cancelled", "Stopped");
    return;
  }
  if (outcome.status === "failed") {
    job.skippedEntries = 1;
    settle(state, "failed", outcome.detail);
    return;
  }
  job.completedEntries = 1;
  const savedBeforeStop = stopped() && outcome.proposalId ? "The suggestion was saved before Stop" : null;
  settle(state, "done", [outcome.detail, savedBeforeStop].filter(Boolean).join(". ") || null);
}

async function executeJob(state: NodeToolJobState, plan: LmNodeToolPlan, fill?: LmFillOptions): Promise<void> {
  const job = state.job;
  if (state.stopRequested || state.controller.signal.aborted) {
    settle(state, "cancelled", "Cancelled before it started");
    return;
  }
  job.status = "running";
  if (job.mode === "fill") {
    await executeFill(state, plan.rootRef, fill!);
    return;
  }
  for (const batch of batchesOf(plan)) {
    if (state.stopRequested || state.controller.signal.aborted) {
      settle(state, "cancelled", "Stopped");
      return;
    }
    job.currentEntryNames = batch.map((entry) => entry.name);
    const outcome = await runScribeWeaver(job.compendiumId, {
      entryIds: batch.map((entry) => entry.id),
      trigger: "manual",
      targeted: true,
      mode: job.mode,
      // Corrections are for the chosen entry's links, not its neighbours' (R1 Part 2).
      correctLinksOf: plan.entries[0] ? [plan.entries[0].id] : [],
      signal: state.controller.signal,
    });
    // A Stop arriving during persistence must still report the batch whose suggestions were saved.
    if (outcome.status === "done" || outcome.status === "nothing_to_do") {
      const processed = outcome.run?.entryCount ?? 0;
      job.completedEntries += processed;
      job.skippedEntries += Math.max(0, batch.length - processed);
      job.proposalCount += outcome.run?.proposals ?? 0;
    }
    if (state.stopRequested || state.controller.signal.aborted) {
      settle(state, "cancelled", "Stopped");
      return;
    }
    if (outcome.status === "failed" || outcome.status === "unavailable" || outcome.status === "not_found") {
      settle(state, "failed", outcome.run?.detail ?? `The run ended ${outcome.status}`);
      return;
    }
  }
  settle(
    state,
    "done",
    job.skippedEntries > 0 ? `Skipped ${job.skippedEntries} entries that became unavailable` : null,
  );
}

/** Freeze a fresh plan as a job and return its first snapshot immediately; the queue does the model work. */
export async function startNodeToolJob(input: NodeToolInput): Promise<LmNodeToolJob> {
  const checked = checkedInput(input);
  if (activeJob()) throw new CompendiumStoreError("Node tools already have a job running", 409);
  // Build the frontier from the graph as it is at start, not from the client's earlier plan.
  const plan = await planNodeTool(checked);
  if (plan.fill?.blocked) throw new CompendiumStoreError(plan.fill.blocked, 400);
  if (activeJob()) throw new CompendiumStoreError("Node tools already have a job running", 409);
  const now = new Date().toISOString();
  const job: LmNodeToolJob = {
    id: `node-tool:${randomUUID()}`,
    compendiumId: plan.compendiumId,
    rootRef: plan.rootRef,
    mode: plan.mode,
    status: "queued",
    entries: plan.entries,
    completedEntries: 0,
    skippedEntries: 0,
    proposalCount: 0,
    currentEntryNames: [],
    detail: null,
    startedAt: now,
    finishedAt: null,
  };
  const state: NodeToolJobState = { job, controller: new AbortController(), stopRequested: false };
  jobs.set(job.id, state);
  runInBackgroundQueue(() => executeJob(state, plan, checked.fill)).catch((error: unknown) => {
    settle(
      state,
      state.stopRequested ? "cancelled" : "failed",
      state.stopRequested ? "Stopped" : error instanceof Error ? error.message.slice(0, 200) : String(error),
    );
  });
  return cloneJob(job);
}

/** One job snapshot, or null for an id this process does not know (or already pruned). */
export function getNodeToolJob(jobId: string): LmNodeToolJob | null {
  const state = jobs.get(jobId.trim());
  return state ? cloneJob(state.job) : null;
}

/** Global discovery keeps the single active job stoppable across tabs and Compendiums. */
export function getActiveNodeToolJob(): LmNodeToolJob | null {
  const state = activeJob();
  return state ? cloneJob(state.job) : null;
}

/**
 * Ask a job to stop. The status stays queued/running until the current call settles, so the route never pretends the
 * model work already stopped. A terminal job is returned unchanged.
 */
export function stopNodeToolJob(jobId: string): LmNodeToolJob {
  const state = jobs.get(jobId.trim());
  if (!state) throw new CompendiumStoreError("Node tools job not found", 404);
  if (isActive(state.job.status) && !state.stopRequested) {
    state.stopRequested = true;
    state.job.detail =
      state.job.status === "queued"
        ? "Stop requested; the job has not started"
        : "Stop requested; finishing the current call";
    state.controller.abort();
  }
  return cloneJob(state.job);
}

/** Package deactivation: abort every live job; execution settles its own status when the call returns. */
export function stopNodeTools(): void {
  for (const state of jobs.values()) {
    if (!isActive(state.job.status) || state.stopRequested) continue;
    state.stopRequested = true;
    state.job.detail = "Stop requested; the package is stopping";
    state.controller.abort();
  }
}
