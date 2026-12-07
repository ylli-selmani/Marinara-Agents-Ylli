import { parseModelJson } from "./writer-helpers.js";
import {
  compareMutexCandidates,
  countsAgainstHopCap,
} from "../../../../shared/src/features/agents/lorebook-manager/retrieval.js";
import {
  entryNeedsGates,
  representedEntityRefs,
  type LmNeedsMode,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import { createHash } from "node:crypto";
import type {
  LmCompendiumRetrievalSettings,
  LmGateRunInfo,
  LmRetrievalActivatedItem,
  LmRetrievalReason,
  LmRetrievalResult,
  LmStage2GateScope,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { getLorebookManagerRuntime } from "./package-runtime.js";
import { getSettings } from "./settings-store.js";
import { composePrompt } from "../../../../shared/src/features/agents/lorebook-manager/prompts.js";
import { summaryText, truncateText } from "../../../../shared/src/features/agents/lorebook-manager/text-helpers.js";

/** What the package asks the Engine for (its cap). The gate keeps well inside it with its own deadline. */
export const LIVE_CONTRIBUTOR_TIMEOUT_MS = 5_000;
/** The gate's own deadline. It must always fire before the Engine's, or the Engine rescans and hides the package. */
export const GATE_DEADLINE_MS = 3_500;
/** Room left for Stage 1, formatting and the Engine's own work after the gate. */
const GATE_DEADLINE_MARGIN_MS = 500;
/** Too little time left to ask anything: skip the gate and keep Stage 1. */
const GATE_MIN_BUDGET_MS = 300;
/** Half the user's default per-turn Decision limit (32): the host rejects a request above the user's limit. */
export const GATE_MAX_DECISION_QUESTIONS = 16;
const MAX_QUESTION_CHARS = 500;
const SUMMARY_CHARS = 240;
const VERDICT_TTL_MS = 10 * 60_000;
const VERDICT_CACHE_MAX = 100;

export interface GateQueryMessage {
  role: "user" | "assistant";
  content: string;
}

export interface GateContext {
  chatId: string;
  mode: string;
  /** The same messages Stage 1 matched, oldest first. */
  queryMessages: readonly GateQueryMessage[];
  chatConnectionId: string | null;
  /** When the contributor started (`Date.now()`), so the gate's deadline counts the time already spent. */
  startedAt: number;
}

export interface GateOutcome {
  result: LmRetrievalResult;
  info: LmGateRunInfo | null;
}

/** Shared words (BM25), meaning (similarity) and primed text boosts are guesses; keys, constants, location and links are not. */
const LOOSE_REASONS = new Set(["bm25", "semantic", "primed"]);

/**
 * The uncertain tail: entries found only by shared words or by meaning, nothing stronger. Keyword, constant, location
 * and card hits are trusted and never checked. (3c-2 first checked meaning-only picks, but almost every meaning match
 * also shares a word, so the gate never had anything to check; the noise Ylli saw was shared-word hits.)
 */
/**
 * Entries evaluated by Stage 2: always includes loose picks (shared words / meaning only), plus optionally 1-hop
 * neighbors (`countsAgainstHopCap`, so pinned `part_of` sections are never checked separately from their parent).
 */
export function gateCandidates(
  result: LmRetrievalResult,
  scope: LmStage2GateScope = "loose",
): LmRetrievalActivatedItem[] {
  const looseItems = result.activated.filter(
    (item) => item.reasons.length > 0 && item.reasons.every((reason) => LOOSE_REASONS.has(reason.kind)),
  );
  if (scope === "loose") return looseItems;
  const looseRefs = new Set(looseItems.map((item) => item.entry.ref));
  const hopItems = result.activated.filter((item) => {
    if (looseRefs.has(item.entry.ref) || !countsAgainstHopCap(item)) return false;
    if (scope === "loose_and_all_1hop") return true;
    return (
      item.reasons.length > 0 &&
      item.reasons.every(
        (reason) => reason.kind === "graph_1hop" && reason.fromRef !== undefined && looseRefs.has(reason.fromRef),
      )
    );
  });
  return [...looseItems, ...hopItems];
}

/** Reasons that only say a link brought the entry in. */
const LINK_REASONS = new Set(["graph_1hop", "card_inherited"]);

interface RejectionFallout {
  /** Entries in the prompt that go with the rejected ones. */
  orphans: string[];
  /** Card-linked entries (seeds) whose `needs` gate a rejected pick had opened: they stop seeding. */
  closedSeeds: string[];
}

/** A card link lives as long as its seed; a 1-hop or 2-hop link as long as the entry it came from. */
function linkSourceGone(
  reason: LmRetrievalReason,
  viaRefs: readonly string[],
  dropped: ReadonlySet<string>,
  closedSeeds: ReadonlySet<string>,
): boolean {
  const refs = reason.fromRef !== undefined ? [reason.fromRef] : viaRefs;
  const gone = reason.kind === "card_inherited" ? closedSeeds : dropped;
  return refs.length > 0 && refs.every((ref) => gone.has(ref));
}

function gateHolds(ref: string, targets: readonly string[], mode: LmNeedsMode, active: ReadonlySet<string>): boolean {
  const on = (target: string) => target !== ref && active.has(target);
  return targets.length === 0 || (mode === "any" ? targets.some(on) : targets.every(on));
}

/**
 * What else leaves when the gate turns entries down, to a fixed point: an entry whose `needs` gate no longer holds; a
 * card's linked entry (seed) whose gate a rejected pick had opened, which stops seeding; and an entry only links brought
 * in, once each of them came from something gone (a dropped entry, or a closed seed for a card link). A seed whose own
 * entry the gate rejected keeps seeding: its card is still in the scene.
 */
function rejectionFallout(result: LmRetrievalResult, rejected: ReadonlySet<string>): RejectionFallout {
  const dropped = new Set(rejected);
  const orphans: string[] = [];
  const closedSeeds = new Set<string>();
  const seedGates = new Map((result.cardSeedGates ?? []).map((gate) => [gate.ref, gate]));
  // The active cards and personas, and their linked entries without a gate of their own, hold whatever happens.
  const contextRefs = [...new Set([...(result.needsActiveRefs ?? []), ...result.cardInheritedSeedRefs])].filter(
    (ref) => !seedGates.has(ref),
  );
  const entries = [
    ...result.activated.map((item) => item.entry),
    ...result.suppressed.filter((item) => item.reason !== "disabled").map((item) => item.entry),
  ].filter((entry) => entry.enabled);
  const equivalents = new Map<string, Set<string>>();
  for (const entry of entries) {
    for (const entity of representedEntityRefs(entry.relationships)) {
      if (!equivalents.has(entry.ref)) equivalents.set(entry.ref, new Set());
      if (!equivalents.has(entity.ref)) equivalents.set(entity.ref, new Set());
      equivalents.get(entry.ref)!.add(entity.ref);
      equivalents.get(entity.ref)!.add(entry.ref);
    }
  }
  let changed = true;
  while (changed) {
    const activeAfterDrop = new Set(contextRefs);
    for (const ref of seedGates.keys()) if (!closedSeeds.has(ref)) activeAfterDrop.add(ref);
    for (const item of result.activated) {
      if (dropped.has(item.entry.ref)) continue;
      activeAfterDrop.add(item.entry.ref);
      for (const entity of representedEntityRefs(item.entry.relationships)) activeAfterDrop.add(entity.ref);
    }
    // Close over represented pairs, including stubs suppressed while their card/persona is active, but never back to a
    // closed seed (Stage 1 leaves deferred seeds out the same way).
    for (const ref of activeAfterDrop) {
      for (const equivalent of equivalents.get(ref) ?? []) {
        if (!closedSeeds.has(equivalent)) activeAfterDrop.add(equivalent);
      }
    }
    changed = false;
    for (const [ref, gate] of seedGates) {
      if (closedSeeds.has(ref) || gateHolds(ref, gate.targets, gate.mode, activeAfterDrop)) continue;
      closedSeeds.add(ref);
      changed = true;
    }
    for (const item of result.activated) {
      if (dropped.has(item.entry.ref)) continue;
      const { targets, mode } = entryNeedsGates(item.entry.relationships);
      const linksGone =
        item.reasons.length > 0 &&
        item.reasons.every(
          (reason) => LINK_REASONS.has(reason.kind) && linkSourceGone(reason, item.viaRefs, dropped, closedSeeds),
        );
      if (linksGone || !gateHolds(item.entry.ref, targets, mode, activeAfterDrop)) {
        dropped.add(item.entry.ref);
        orphans.push(item.entry.ref);
        changed = true;
      }
    }
  }
  return { orphans, closedSeeds: [...closedSeeds] };
}

/** The entry's own summary, else its text; a card stub's placeholder summary counts as none. */
function summaryOf(item: LmRetrievalActivatedItem): string {
  const text = (summaryText(item.entry.description) || item.entry.content.trim()).replace(/\s+/gu, " ");
  return text.length > SUMMARY_CHARS ? `${truncateText(text, SUMMARY_CHARS - 1)}…` : text;
}

// ── Verdict cache: Peek, the turn after it and every swipe of the same query get the same answer. ──

interface CachedVerdict {
  at: number;
  rejected: string[];
  model: string | null;
}

const verdicts = new Map<string, CachedVerdict>();

function verdictKey(
  context: GateContext,
  mode: LmCompendiumRetrievalSettings["stage2Gate"],
  connectionId: string | null,
  refs: readonly string[],
  promptText?: string,
): string {
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify([
      context.chatId,
      context.mode,
      mode,
      connectionId,
      context.queryMessages,
      [...refs].sort(),
      promptText ?? null,
    ]),
  );
  return hash.digest("hex");
}

function readVerdict(key: string, now: number): CachedVerdict | null {
  const hit = verdicts.get(key);
  if (!hit) return null;
  if (now - hit.at > VERDICT_TTL_MS) {
    verdicts.delete(key);
    return null;
  }
  return hit;
}

function writeVerdict(key: string, verdict: CachedVerdict): void {
  verdicts.delete(key);
  verdicts.set(key, verdict);
  while (verdicts.size > VERDICT_CACHE_MAX) {
    const oldest = verdicts.keys().next().value;
    if (oldest === undefined) break;
    verdicts.delete(oldest);
  }
}

let verdictGeneration = 0;

export function resetGateVerdicts(): void {
  verdictGeneration++;
  verdicts.clear();
}

// ── The two checkers. Each returns the refs to drop; anything it can't judge stays. ──

class GateTimeout extends Error {}

function withGateDeadline<T>(work: (signal: AbortSignal) => Promise<T>, budgetMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new GateTimeout(`gate exceeded ${budgetMs} ms`));
    }, budgetMs);
  });
  return Promise.race([work(controller.signal), deadline]).finally(() => clearTimeout(timer));
}

function sceneText(context: GateContext): string {
  return context.queryMessages
    .map((message) => `${message.role === "user" ? "User" : "Story"}: ${message.content}`)
    .join("\n\n");
}

async function decisionRejects(
  candidates: readonly LmRetrievalActivatedItem[],
  context: GateContext,
  signal: AbortSignal,
): Promise<{ rejected: string[]; model: string | null } | "unavailable"> {
  const decisions = getLorebookManagerRuntime().decisions;
  if (!decisions) return "unavailable";
  const questions = candidates.map((item, index) => {
    const question = `Would the lore entry "${item.entry.name}" meaningfully help write the next reply for what is happening right now? Entry: ${summaryOf(item)}`;
    return {
      id: `e${index + 1}`,
      question: question.length > MAX_QUESTION_CHARS ? `${question.slice(0, MAX_QUESTION_CHARS - 1)}…` : question,
    };
  });
  const result = await decisions.evaluate({
    messages: context.queryMessages.map((message) => ({ role: message.role, content: message.content })),
    questions,
    signal,
  });
  if (!result) return "unavailable";
  const rejected: string[] = [];
  candidates.forEach((item, index) => {
    const answer = result.answers[`e${index + 1}`];
    // A missing answer keeps the entry: the gate only removes what the model actually turned down.
    if (typeof answer === "number" && answer < result.threshold) rejected.push(item.entry.ref);
  });
  return { rejected, model: result.model };
}

/** The built-in prompt as sent (its text is in shared prompts.ts; Settings → Prompts can edit the instructions). */
export const LIBRARIAN_SYSTEM = composePrompt("librarian");

/** The edited Librarian prompt, if any; a settings read that fails keeps the built-in one. */
async function librarianSystem(): Promise<string> {
  try {
    return composePrompt("librarian", (await getSettings(getLorebookManagerRuntime().persistence.documents)).prompts);
  } catch {
    return LIBRARIAN_SYSTEM;
  }
}

async function librarianRejects(
  candidates: readonly LmRetrievalActivatedItem[],
  context: GateContext,
  connectionId: string | null,
  signal: AbortSignal,
  systemPrompt: string,
): Promise<{ rejected: string[]; model: string | null } | "unavailable" | "unreadable"> {
  const runtime = getLorebookManagerRuntime();
  const languageModels = runtime.languageModels;
  if (!languageModels) return "unavailable";
  const model = await languageModels.resolveForRequest({
    connectionId,
    chatConnectionId: context.chatConnectionId,
  });
  const rows = candidates.map((item, index) => {
    const keys = item.entry.keys.slice(0, 6).join(", ");
    return `e${index + 1} | ${item.entry.name} | ${item.entry.tag || "-"} | ${keys || "-"} | ${summaryOf(item)}`;
  });
  const completion = await model.chatComplete(
    [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: `<scene>\n${sceneText(context)}\n</scene>\n\n<candidates>\nid | name | tag | keys | summary\n${rows.join("\n")}\n</candidates>`,
      },
    ],
    { temperature: 0, maxTokens: 600, signal },
  );
  if (completion.finishReason === "length") return "unreadable";
  const parsed = completion.content ? parseModelJson(completion.content) : null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unreadable";
  const allowedIds = new Set(candidates.map((_item, index) => `e${index + 1}`));
  const record = parsed as { drop?: unknown; keep?: unknown };
  if (Array.isArray(record.drop)) {
    const droppedIds = new Set(
      record.drop
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter((id) => allowedIds.has(id)),
    );
    return {
      rejected: candidates.filter((_item, index) => droppedIds.has(`e${index + 1}`)).map((item) => item.entry.ref),
      model: model.model,
    };
  }
  if (!Array.isArray(record.keep) || record.keep.some((id) => typeof id !== "string")) return "unreadable";
  const rawKeep = record.keep.map((id) => (id as string).trim());
  // Fail open if a custom keep-format response references unrecognized IDs rather than dropping every candidate.
  if (rawKeep.some((id) => !allowedIds.has(id))) return "unreadable";
  const kept = new Set(rawKeep);
  return {
    rejected: candidates.filter((_item, index) => !kept.has(`e${index + 1}`)).map((item) => item.entry.ref),
    model: model.model,
  };
}

/**
 * Drop the turned-down entries and the 1-hop entries that came only through them. A 1-hop entry that stays through
 * another seed loses the reasons and links that pointed at a dropped one, so Activity never explains an entry by
 * something that isn't in the prompt (for example, "member_of → Harbor Watch" after the
 * gate dropped it).
 */
function withoutRejected(
  result: LmRetrievalResult,
  rejected: ReadonlySet<string>,
  finalize: (result: LmRetrievalResult) => LmRetrievalResult,
): LmRetrievalResult {
  if (rejected.size === 0) return result;
  const fallout = rejectionFallout(result, rejected);
  const closedSeeds = new Set(fallout.closedSeeds);
  const gone = new Set([...rejected, ...fallout.orphans, ...fallout.closedSeeds]);
  // A card link goes with a closed seed only; any other link with the entry it came from.
  const lost = (reason: LmRetrievalReason) =>
    reason.fromRef !== undefined && (reason.kind === "card_inherited" ? closedSeeds : gone).has(reason.fromRef);
  let activated = result.activated
    .filter((item) => !gone.has(item.entry.ref))
    .map((item) => {
      const reasons = item.reasons.filter((reason) => !lost(reason));
      const viaRefs = item.viaRefs.filter((ref) =>
        item.reasons.some((reason) => reason.fromRef === ref)
          ? reasons.some((reason) => reason.fromRef === ref)
          : !gone.has(ref),
      );
      return reasons.length === item.reasons.length && viaRefs.length === item.viaRefs.length
        ? item
        : { ...item, reasons, viaRefs };
    });
  // A card's fragment holds only links, never the entry: it is no group's winner.
  const fragmentRefs = new Set(
    (result.relatedSummaries?.parents ?? []).filter((parent) => parent.summaryOnly).map((parent) => parent.parentRef),
  );
  const groupKey = (item: LmRetrievalActivatedItem) =>
    fragmentRefs.has(item.entry.ref) ? undefined : item.entry.group?.trim().toLowerCase();
  const droppedGroups = new Set(
    result.activated
      .filter((item) => gone.has(item.entry.ref))
      .map(groupKey)
      .filter(Boolean),
  );
  const blocked = new Set([
    ...gone,
    ...result.suppressed.filter((item) => item.reason !== "group_excluded").map((item) => item.entry.ref),
  ]);
  const fallbacks = result.suppressed
    .filter((item) => item.reason === "group_excluded" && item.candidate)
    .map((item) => item.candidate!)
    .sort(compareMutexCandidates);
  const plannedParents = new Set(result.relatedSummaries?.parents.map((parent) => parent.parentRef) ?? []);
  const originalParents = new Map(
    result.activated.filter((item) => plannedParents.has(item.entry.ref)).map((item) => [item.entry.ref, item]),
  );
  // Every preview starts from the original bounded plan. A fallback may make an existing line valid again.
  const preview = (items: LmRetrievalActivatedItem[]) =>
    finalize({
      ...result,
      activated: items.map((item) => {
        const original = originalParents.get(item.entry.ref);
        if (!original) return item;
        const restored = { ...item, tokens: original.tokens };
        if (original.injectedContent !== undefined) restored.injectedContent = original.injectedContent;
        else delete restored.injectedContent;
        return restored;
      }),
      ...(result.relatedSummaries
        ? { summaryRejectedRefs: [...new Set([...(result.summaryRejectedRefs ?? []), ...gone])] }
        : {}),
    });
  let retained = preview(activated);
  activated = retained.activated;
  for (const fallback of fallbacks) {
    const group = groupKey(fallback);
    if (
      !group ||
      !droppedGroups.has(group) ||
      blocked.has(fallback.entry.ref) ||
      activated.some((item) => groupKey(item) === group)
    )
      continue;
    const withFallback = preview([...activated, fallback]);
    if (withFallback.activated.reduce((sum, item) => sum + item.tokens, 0) > result.tokenBudget) continue;
    const bookUsed = new Map<string, number>();
    for (const item of withFallback.activated)
      bookUsed.set(item.entry.lorebookId, (bookUsed.get(item.entry.lorebookId) ?? 0) + item.tokens);
    if (Object.entries(result.bookTokenBudgets ?? {}).some(([id, cap]) => (bookUsed.get(id) ?? 0) > cap)) continue;
    if (
      countsAgainstHopCap(fallback) &&
      result.maxOneHop !== undefined &&
      activated.filter(countsAgainstHopCap).length >= result.maxOneHop
    )
      continue;
    if (rejectionFallout(withFallback, gone).orphans.includes(fallback.entry.ref)) continue;
    retained = withFallback;
    activated = retained.activated;
  }
  const activeRefs = new Set(activated.map((item) => item.entry.ref));
  return {
    ...retained,
    activated,
    suppressed: result.suppressed
      .filter((item) => !activeRefs.has(item.entry.ref))
      .map((item) => {
        if (item.reason !== "group_excluded") return item;
        const winner = activated.find((active) => groupKey(active) === item.entry.group?.trim().toLowerCase());
        return winner
          ? { ...item, detail: `Replaced by "${winner.entry.name}" in group "${winner.entry.group}"` }
          : item;
      }),
    totalTokens: activated.reduce((sum, item) => sum + item.tokens, 0),
  };
}

/**
 * Stage 2: check the loose picks (shared words or meaning only) with the Compendium's gate, at most one model call. Fails open: whatever goes
 * wrong, the entry stays, so the gate can cost noise but never lore.
 */
export async function runStage2Gate(
  settings: Pick<LmCompendiumRetrievalSettings, "stage2Gate" | "librarianConnectionId"> &
    Partial<Pick<LmCompendiumRetrievalSettings, "stage2GateScope" | "stage2MaxChecks">>,
  result: LmRetrievalResult,
  context: GateContext,
  finalize: (result: LmRetrievalResult) => LmRetrievalResult = (value) => value,
): Promise<GateOutcome> {
  const generation = verdictGeneration;
  const mode = settings.stage2Gate;
  if (mode === "instant") return { result, info: null };
  const scope = settings.stage2GateScope ?? "loose";
  const maxChecks = Math.max(1, Math.min(32, Math.round(settings.stage2MaxChecks ?? GATE_MAX_DECISION_QUESTIONS)));
  const candidates = gateCandidates(result, scope);
  const checked = Math.min(candidates.length, maxChecks);
  const asked = candidates.slice(0, checked);
  const base = { mode, checked, dropped: [] as LmGateRunInfo["dropped"], ms: 0 };
  if (candidates.length === 0) return { result, info: { ...base, status: "nothing_to_check" } };

  const connectionId = mode === "librarian" ? settings.librarianConnectionId : null;
  const refs = asked.map((item) => item.entry.ref);
  const librarianPrompt = mode === "librarian" ? await librarianSystem() : undefined;
  const key = verdictKey(context, mode, connectionId, refs, librarianPrompt);
  const started = Date.now();
  const finish = (
    status: LmGateRunInfo["status"],
    rejectedRefs: readonly string[] = [],
    extra: Partial<LmGateRunInfo> = {},
  ): GateOutcome => {
    const rejected = new Set(rejectedRefs);
    const orphans = new Set(rejectionFallout(result, rejected).orphans);
    return {
      result: withoutRejected(result, rejected, finalize),
      info: {
        ...base,
        status,
        ms: Date.now() - started,
        // Only what the gate turned down; "kept N of M" is checked minus these.
        dropped: result.activated
          .filter((item) => rejected.has(item.entry.ref))
          .map((item) => ({ ref: item.entry.ref, name: item.entry.name })),
        ...(orphans.size > 0
          ? {
              orphaned: result.activated
                .filter((item) => orphans.has(item.entry.ref))
                .map((item) => ({ ref: item.entry.ref, name: item.entry.name })),
            }
          : {}),
        ...extra,
      },
    };
  };

  const cached = readVerdict(key, started);
  if (cached) return finish("cached", cached.rejected, cached.model ? { model: cached.model } : {});

  const budget = Math.min(
    GATE_DEADLINE_MS,
    LIVE_CONTRIBUTOR_TIMEOUT_MS - GATE_DEADLINE_MARGIN_MS - (started - context.startedAt),
  );
  if (budget < GATE_MIN_BUDGET_MS) return finish("skipped", [], { detail: "No time left this turn" });

  try {
    const answer = await withGateDeadline(
      (signal) =>
        mode === "decision"
          ? decisionRejects(asked, context, signal)
          : librarianRejects(asked, context, connectionId, signal, librarianPrompt!),
      budget,
    );
    if (answer === "unavailable")
      return finish("unavailable", [], {
        detail: mode === "decision" ? "No Decision model is set up" : "This Engine has no language model host",
      });
    if (answer === "unreadable") return finish("error", [], { detail: "The Librarian's reply wasn't readable" });
    if (generation === verdictGeneration)
      writeVerdict(key, { at: Date.now(), rejected: answer.rejected, model: answer.model });
    return finish("used", answer.rejected, answer.model ? { model: answer.model } : {});
  } catch (error) {
    if (error instanceof GateTimeout) return finish("timeout");
    const detail = error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160);
    getLorebookManagerRuntime().logger.warn("[lorebook-manager] Stage 2 gate (%s) failed: %s", mode, detail);
    return finish("error", [], { detail });
  }
}
