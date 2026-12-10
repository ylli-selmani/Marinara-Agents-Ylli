import { prependRunRecord } from "./writer-helpers.js";
import {
  planLorebookPlacement,
  type LmPlannedPlacementItem,
} from "../../../../shared/src/features/agents/lorebook-manager/placement.js";
import type { LiveLorebookProviderContribution } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
export type { LiveLorebookProviderContribution };
import { createHash } from "node:crypto";
import { cardStateFields } from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
import { getSettings } from "./settings-store.js";
import {
  defaultSettings,
  resolveCompendiumSettings,
} from "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js";
import { simulateLorebookRetrieval } from "../../../../shared/src/features/agents/lorebook-manager/retrieval.js";
import { relatedSummarySettingsFromRecall } from "../../../../shared/src/features/agents/lorebook-manager/summary-settings.js";
import {
  countBlockLinks,
  countLinkLines,
  finalizeRelatedSummaries,
  renderLinksBlock,
} from "../../../../shared/src/features/agents/lorebook-manager/related-summaries.js";
import type {
  LmChatRuns,
  LmCompendium,
  LmGateRunInfo,
  LmGraphPayload,
  LmLiveRunPrimed,
  LmLiveRunRecord,
  LmLiveRunSkip,
  LmLocationRunInfo,
  LmRetrievalResult,
  LmSemanticRunInfo,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { armLoresmith } from "./loresmith.js";
import { LOREBOOK_MANAGER_PACKAGE_ID } from "./compendiums-store.js";
import { agentAddedToChat, resolveCompendiumForChat } from "./live-claims.js";
import {
  getLorebookManagerRuntime,
  type LorebookManagerGameStateRecord,
  type LorebookManagerMessageRecord,
} from "./package-runtime.js";
import { messageBody } from "./chat-excerpts.js";
import { buildLorebookManagerGraphPayload } from "./routes.js";
import { semanticScoresFor, type EntryVectorSource } from "./semantic-index.js";
import { runStage2Gate, type GateQueryMessage } from "./stage2-gate.js";

export const LIVE_RUN_DOC_KIND = "live_run";
const MAX_RECORDED_RUNS = 20;
/** Budget skips kept per run: 20 runs per chat, so the list stays small; the rest is a count. */
const MAX_RECORDED_SKIPS = 30;
/** Primed/related-summary entries kept per run; summarized entries sort first. */
const MAX_RECORDED_PRIMED = 40;

// ── Turn reuse: a swipe (or the send after a Peek) of the same moment gets the same lore. ──
// Like the Engine's own memory recall, retrieval runs again only when something it reads changed: the messages it
// matches (a swipe leaves out the reply it replaces, so they're the same), the lore, the Compendium's settings, the
// cast or the location. Meaning-match timing and the gate's model made swipes differ before (Ylli's test round 3).
const TURN_REUSE_TTL_MS = 30 * 60 * 1000;
const TURN_REUSE_MAX = 50;

interface ReusableTurn {
  at: number;
  result: LiveLorebookProviderResult;
  record: LmLiveRunRecord;
}

let turnReuseGeneration = 0;
const reusableTurns = new Map<string, ReusableTurn>();

export function resetTurnReuse(): void {
  turnReuseGeneration++;
  reusableTurns.clear();
}

function turnKey(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/**
 * What of the lore Stage 1 reads; an edit to any entry starts a fresh run. Matching flags, the family placement and the
 * books' switches and budgets count too: without them a toggle left Peek and swipes on the old lore for up to 30 min
 * (H2-3, 2026-12-03).
 */
function loreFingerprint(payload: LmGraphPayload): string {
  return turnKey([
    payload.lorebooks.map((book) => [book.id, book.enabled, book.tokenBudget ?? null, book.category]),
    ...payload.nodes.map((node) =>
      node.nodeType === "lore"
        ? [
            node.ref,
            node.name,
            node.content,
            node.description,
            node.keys,
            node.secondaryKeys,
            node.tag,
            node.position,
            node.depth,
            node.role,
            node.outletName,
            node.order,
            node.group,
            node.groupWeight,
            node.enabled,
            node.constant,
            node.selective ?? false,
            node.selectiveLogic ?? "andAny",
            node.relationships,
            node.characterFilterMode,
            node.characterFilterIds,
            node.useRegex ?? false,
            node.matchWholeWords ?? null,
            node.caseSensitive ?? false,
            node.family,
            node.inferredFamily,
          ]
        : [node.ref, node.name],
    ),
  ]);
}

function readReusableTurn(key: string, now: number): ReusableTurn | null {
  const hit = reusableTurns.get(key);
  if (!hit) return null;
  if (now - hit.at > TURN_REUSE_TTL_MS) {
    reusableTurns.delete(key);
    return null;
  }
  return hit;
}

function writeReusableTurn(key: string, turn: ReusableTurn): void {
  reusableTurns.delete(key);
  reusableTurns.set(key, turn);
  while (reusableTurns.size > TURN_REUSE_MAX) {
    const oldest = reusableTurns.keys().next().value;
    if (oldest === undefined) break;
    reusableTurns.delete(oldest);
  }
}

/**
 * A run that lost a part to the clock or an error, or ran while vectors were still being made, isn't kept: the next
 * try (a swipe) may get the whole answer.
 */
function degraded(semantic: LmSemanticRunInfo, gate: LmGateRunInfo | null): boolean {
  return (
    semantic.status === "timeout" ||
    semantic.status === "error" ||
    semantic.status === "no_vectors" ||
    semantic.missingCount > 0 ||
    (gate !== null && (gate.status === "timeout" || gate.status === "skipped" || gate.status === "error"))
  );
}

/** Package-owned mirror of Engine Capability API 1.850. */
export interface LiveLorebookProviderRequest {
  chatId?: string;
  chatMeta?: Record<string, unknown>;
  mode?: string;
  regenerateMessageId?: string | null;
  currentLocation?: { locationId: string; path: string; lorebookEntryIds: string[] } | null;
  characterIds: string[];
  personaId?: string | null;
  activeLorebookIds: string[];
  excludedLorebookIds: string[];
  scanMessages: Array<{ role: "user" | "assistant" | "system"; content: string }>;
  presetOutletNames?: string[];
  previewOnly?: boolean;
  generationTriggers?: string[];
}
export interface LiveLorebookProviderResult {
  entries: LiveLorebookProviderContribution[];
  handledLorebookIds?: string[];
  diagnostics?: Record<string, unknown>;
}

/** The location Stage 1 uses this turn: what the retrieval input needs, plus what the run log shows. */
export interface LiveLocation {
  text: string;
  entryRefs: string[];
  locationId: string | null;
  info: LmLocationRunInfo;
}

/**
 * Where the chat is. World Maps first: the Engine passes its resolved location with the entries the map links to
 * it (a claim hides those from the Engine's scan, so they are ours to inject). Otherwise the World State tracker's
 * location text, from the latest message before a swipe's replaced one, which only boosts matching location entries.
 */
export function resolveLiveLocation(
  request: Pick<LiveLorebookProviderRequest, "currentLocation" | "regenerateMessageId">,
  messages: readonly LorebookManagerMessageRecord[],
  gameStates: readonly LorebookManagerGameStateRecord[],
): LiveLocation | null {
  const map = request.currentLocation;
  if (map && typeof map.locationId === "string" && map.locationId.trim()) {
    const entryRefs = [...new Set((map.lorebookEntryIds ?? []).filter((id) => typeof id === "string" && id))].map(
      (id) => `lore:${id}`,
    );
    const text = typeof map.path === "string" ? map.path.trim() : "";
    return {
      text,
      entryRefs,
      locationId: map.locationId.trim(),
      info: { source: "world_maps", text, linkedEntryCount: entryRefs.length },
    };
  }
  const indexById = new Map(messages.map((message, index) => [message.id, index]));
  const end = request.regenerateMessageId
    ? (indexById.get(request.regenerateMessageId) ?? messages.length)
    : messages.length;
  let best: { index: number; text: string } | null = null;
  for (const state of gameStates) {
    const index = indexById.get(state.messageId);
    const text = typeof state.location === "string" ? state.location.trim() : "";
    if (index === undefined || index >= end || !text) continue;
    if (!best || index > best.index) best = { index, text };
  }
  if (!best) return null;
  return {
    text: best.text,
    entryRefs: [],
    locationId: null,
    info: { source: "world_state", text: best.text, linkedEntryCount: 0 },
  };
}

export function parseExtra(extra: unknown): Record<string, unknown> {
  if (extra && typeof extra === "object" && !Array.isArray(extra)) return extra as Record<string, unknown>;
  if (typeof extra !== "string" || !extra.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(extra);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The text Stage 1 matches against: the last `count` user/assistant messages the model can see, oldest first.
 * Messages hidden from the AI and system notes are skipped, like the Engine's own scan. On a regenerate or swipe the
 * replaced message and everything after it are left out too, so every swipe matches the same text.
 */
export function recentQueryText(
  messages: readonly LorebookManagerMessageRecord[],
  count: number,
  regenerateMessageId?: string | null,
): string {
  return recentQueryMessages(messages, count, regenerateMessageId)
    .map((message) => message.content)
    .join("\n\n");
}

/** The same messages as {@link recentQueryText}, with their roles (the Stage 2 gate reads them as a scene). */
export function recentQueryMessages(
  messages: readonly LorebookManagerMessageRecord[],
  count: number,
  regenerateMessageId?: string | null,
): GateQueryMessage[] {
  const regenerateIndex = regenerateMessageId
    ? messages.findIndex((message) => message.id === regenerateMessageId)
    : -1;
  const end = regenerateIndex >= 0 ? regenerateIndex : messages.length;
  const picked: GateQueryMessage[] = [];
  for (let index = end - 1; index >= 0 && picked.length < count; index--) {
    const message = messages[index]!;
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (parseExtra(message.extra).hiddenFromAI === true) continue;
    const text = messageBody(message);
    if (text) picked.push({ role: message.role, content: text });
  }
  return picked.reverse();
}

/**
 * The meaning-match query, the way the Engine's own lorebook vectors build it (`selectLorebookVectorQueryText`): the
 * user's last messages only, because reply prose (and an OOC aside in a short window) drowns a short question. Falls
 * back to every message when the chat has no user message yet.
 */
export function meaningQueryText(
  messages: readonly LorebookManagerMessageRecord[],
  count: number,
  regenerateMessageId?: string | null,
): string {
  const regenerateIndex = regenerateMessageId
    ? messages.findIndex((message) => message.id === regenerateMessageId)
    : -1;
  const before = regenerateIndex >= 0 ? messages.slice(0, regenerateIndex) : messages;
  const userMessages = recentQueryMessages(
    before.filter((message) => message.role === "user"),
    count,
  );
  const picked = userMessages.length > 0 ? userMessages : recentQueryMessages(before, count);
  return picked
    .map((message) => message.content)
    .join("\n")
    .trim();
}

/**
 * The replies' half of meaning match (the Engine's "Include character context"): the last N replies, embedded on
 * their own so long prose can't drown a short question. Empty when there are no replies before the turn.
 */
export function meaningReplyText(
  messages: readonly LorebookManagerMessageRecord[],
  count: number,
  regenerateMessageId?: string | null,
): string {
  const regenerateIndex = regenerateMessageId
    ? messages.findIndex((message) => message.id === regenerateMessageId)
    : -1;
  const before = regenerateIndex >= 0 ? messages.slice(0, regenerateIndex) : messages;
  return recentQueryMessages(
    before.filter((message) => message.role === "assistant"),
    count,
  )
    .map((message) => message.content)
    .join("\n")
    .trim();
}

const SEMANTIC_OFF: LmSemanticRunInfo = {
  status: "off",
  embedMs: 0,
  vectorCount: 0,
  engineVectorCount: 0,
  missingCount: 0,
};

export function toLiveRunRecord(
  compendium: LmCompendium,
  result: LmRetrievalResult,
  at: string,
  semantic?: LmSemanticRunInfo,
  location?: LmLocationRunInfo | null,
  gate?: LmGateRunInfo | null,
  totalMs?: number,
  plannedItems?: readonly LmPlannedPlacementItem[],
): LmLiveRunRecord {
  // The items the run records: an outlet-only entry the placement left out sent no links either.
  const recorded = plannedItems ? plannedItems.filter((p) => !p.omitted).map((p) => p.item) : result.activated;
  const recordedRefs = new Set(recorded.map((item) => item.entry.ref));
  const blocks = new Map(
    (result.relatedSummaries?.parents ?? [])
      .filter((parent) => recordedRefs.has(parent.parentRef))
      .map((parent) => [parent.parentRef, parent] as const),
  );
  const turnLines = countBlockLinks([...blocks.values()]);
  const turnLinkTokens = [...blocks.values()].reduce((sum, parent) => sum + parent.tokens - parent.baseTokens, 0);
  // The links block goes in apart from the text it follows: with names on nearly every entry, storing whole texts
  // again would multiply the run documents. A base that isn't the entry's content (a card's state) is kept.
  const sentText = (item: LmRetrievalResult["activated"][number]) => {
    const parent = blocks.get(item.entry.ref);
    if (!parent) return item.injectedContent === undefined ? {} : { injectedContent: item.injectedContent };
    const { names, summaries } = countLinkLines(parent.lines);
    return {
      ...(parent.baseInjectedContent === undefined ? {} : { injectedContent: parent.baseInjectedContent }),
      linksBlock: renderLinksBlock(parent),
      ...(names > 0 ? { linkNames: names } : {}),
      ...(summaries > 0 ? { relatedSummaryLines: summaries } : {}),
    };
  };
  // What room left out, as Simulate lists it: the budgets and the linked-entry cap, not filters or gates.
  const skips = result.suppressed.filter(
    (item): item is typeof item & { reason: LmLiveRunSkip["reason"] } =>
      item.reason === "over_budget" || item.reason === "hop_limit",
  );
  const summaryByRef = new Map<string, { name: string; relation: string; summary?: string; summaryUnder?: string }>();
  for (const [parentRef, parent] of blocks) {
    const parentName = recorded.find((r) => r.entry.ref === parentRef)?.entry.name;
    for (const line of parent.lines) {
      if (line.kind !== "summary" || recordedRefs.has(line.childRef) || summaryByRef.has(line.childRef)) continue;
      summaryByRef.set(line.childRef, {
        name: line.name,
        relation: line.relation,
        ...(line.description ? { summary: line.description.slice(0, 220) } : {}),
        ...(parentName ? { summaryUnder: parentName } : {}),
      });
    }
  }
  const primedMap = new Map<string, LmLiveRunPrimed>();
  for (const item of result.primed ?? []) {
    if (recordedRefs.has(item.ref)) continue;
    const parentActive =
      recordedRefs.has(item.primedByRef) ||
      item.primedByRef.startsWith("char:") ||
      item.primedByRef.startsWith("persona:");
    const sum = summaryByRef.get(item.ref);
    if (!parentActive && !sum) continue;
    primedMap.set(item.ref, {
      ref: item.ref,
      name: item.name,
      ...(item.lorebookName ? { lorebookName: item.lorebookName } : {}),
      ...(parentActive ? { primedBy: item.primedByName } : {}),
      relation: sum?.relation ?? item.relation,
      ...(sum ? { hasSummary: true } : {}),
      ...(sum?.summary ? { summary: sum.summary } : {}),
      ...(sum?.summaryUnder ? { summaryUnder: sum.summaryUnder } : {}),
    });
  }
  for (const [ref, sum] of summaryByRef) {
    if (primedMap.has(ref)) continue;
    primedMap.set(ref, {
      ref,
      name: sum.name,
      relation: sum.relation,
      hasSummary: true,
      ...(sum.summary ? { summary: sum.summary } : {}),
      ...(sum.summaryUnder ? { summaryUnder: sum.summaryUnder } : {}),
    });
  }
  const primedAll = [...primedMap.values()].sort(
    (a, b) => Number(Boolean(b.hasSummary)) - Number(Boolean(a.hasSummary)) || a.name.localeCompare(b.name),
  );
  return {
    at,
    compendiumId: compendium.id,
    compendiumName: compendium.name,
    queryMessageCount: compendium.retrievalSettings.queryMessageCount,
    durationMs: Math.round(result.durationMs * 10) / 10,
    totalTokens: result.totalTokens,
    tokenBudget: result.tokenBudget,
    ...(result.relatedSummaries
      ? {
          linkNameCount: turnLines.names,
          relatedSummaryCount: turnLines.summaries,
          relatedSummaryTokens: turnLinkTokens,
        }
      : {}),
    activated: recorded.map((item) => {
      const planned = plannedItems?.find((p) => p.item === item);
      return {
        ...(planned
          ? {
              slotLabel: planned.slotLabel,
              outletName: planned.contribution.outletName,
              groupTag: planned.contribution.groupTag,
            }
          : {}),
        ref: item.entry.ref,
        name: item.entry.name,
        lorebookName: item.entry.lorebookName,
        tier: item.tier,
        ...sentText(item),
        tokens: item.tokens,
        ...(typeof item.score === "number" && Number.isFinite(item.score)
          ? { score: Math.round(item.score * 10) / 10 }
          : {}),
        reasons: item.reasons.map((reason) => ({
          kind: reason.kind,
          detail: reason.detail.slice(0, 120),
          ...(typeof reason.score === "number" && Number.isFinite(reason.score)
            ? { score: Math.round(reason.score * 10) / 10 }
            : {}),
          ...(reason.fromRef ? { fromRef: reason.fromRef } : {}),
          ...(reason.relation ? { relation: reason.relation } : {}),
        })),
      };
    }),
    suppressedCount: result.suppressed.length,
    ...(skips.length > 0
      ? {
          skipped: skips.slice(0, MAX_RECORDED_SKIPS).map((item): LmLiveRunSkip => ({
            ref: item.entry.ref,
            name: item.entry.name,
            lorebookName: item.entry.lorebookName,
            tokens: item.tokens,
            reason: item.reason,
            detail: item.detail.slice(0, 120),
          })),
          ...(skips.length > MAX_RECORDED_SKIPS ? { skippedMore: skips.length - MAX_RECORDED_SKIPS } : {}),
        }
      : {}),
    ...(primedAll.length > 0
      ? {
          primed: primedAll.slice(0, MAX_RECORDED_PRIMED),
          ...(primedAll.length > MAX_RECORDED_PRIMED ? { primedMore: primedAll.length - MAX_RECORDED_PRIMED } : {}),
        }
      : {}),
    ...(semantic ? { semantic } : {}),
    ...(location ? { location } : {}),
    ...(gate ? { gate } : {}),
    ...(totalMs !== undefined ? { totalMs: Math.round(totalMs) } : {}),
  };
}

/** The chats with recorded runs, most recent first, for the Activity tab. */
export async function listLiveRuns(limit = 20): Promise<LmChatRuns[]> {
  const runtime = getLorebookManagerRuntime();
  const docs = await runtime.persistence.documents.list(LOREBOOK_MANAGER_PACKAGE_ID, LIVE_RUN_DOC_KIND);
  const chats = docs
    .map((doc) => {
      const data = (doc.data ?? {}) as { chatId?: unknown; runs?: unknown };
      const runs = Array.isArray(data.runs) ? (data.runs as LmLiveRunRecord[]) : [];
      return typeof data.chatId === "string" && runs.length > 0 ? { chatId: data.chatId, runs } : null;
    })
    .filter((row): row is { chatId: string; runs: LmLiveRunRecord[] } => row !== null)
    .sort((a, b) => (b.runs[0]?.at ?? "").localeCompare(a.runs[0]?.at ?? ""))
    .slice(0, limit);
  const { persistence } = runtime;
  return Promise.all(
    chats.map(async (row) => {
      const chat =
        typeof persistence.getChat === "function" ? await persistence.getChat(row.chatId).catch(() => null) : null;
      return { chatId: row.chatId, chatName: chat?.name?.trim() || "Untitled chat", runs: row.runs };
    }),
  );
}

/** Forget every recorded run (Troubleshooting → Clear Activity). Returns how many chats had runs. */
export async function clearLiveRuns(): Promise<number> {
  const documents = getLorebookManagerRuntime().persistence.documents;
  const docs = await documents.list(LOREBOOK_MANAGER_PACKAGE_ID, LIVE_RUN_DOC_KIND);
  let cleared = 0;
  for (const doc of docs) {
    if (doc.kind !== LIVE_RUN_DOC_KIND) continue;
    if (await documents.remove(LOREBOOK_MANAGER_PACKAGE_ID, doc.id, doc.revision)) cleared += 1;
  }
  return cleared;
}

function liveRunDocId(chatId: string): string {
  return `live_run:${chatId}`;
}

/** Keep the chat's last runs for the Activity tab. Best effort: a lost write costs one log line, never the turn. */
async function recordLiveRun(chatId: string, record: LmLiveRunRecord): Promise<void> {
  const documents = getLorebookManagerRuntime().persistence.documents;
  await prependRunRecord(
    documents,
    { id: liveRunDocId(chatId), kind: LIVE_RUN_DOC_KIND, name: `Chat ${chatId} retrieval runs`, owner: { chatId } },
    record,
    MAX_RECORDED_RUNS,
  );
}

/**
 * The per-turn contributor. A chat with the agent added and bound to a Compendium gets Stage 1 retrieval over that Compendium's books (which
 * the Engine's scan skips, because the package claims them). Unbound chats get nothing and the Engine scans as before.
 * Throwing is deliberate on real failures: the Engine then re-scans the claimed books itself, so no lore is lost.
 */
export async function provideLiveLore(request: LiveLorebookProviderRequest): Promise<LiveLorebookProviderResult> {
  const generation = turnReuseGeneration;
  const chatMeta = request.chatMeta ?? {};
  const mode = request.mode ?? "";
  const chatId = request.chatId ?? "";
  if (!chatId || !agentAddedToChat(chatMeta)) return { entries: [] };
  const startedAt = Date.now();
  const compendium = await resolveCompendiumForChat(chatId, chatMeta);
  if (!compendium || compendium.lorebookIds.length === 0) return { entries: [] };
  const excluded = new Set(request.excludedLorebookIds ?? []);
  const lorebookIds = new Set(compendium.lorebookIds.filter((id) => !excluded.has(id)));
  if (lorebookIds.size === 0) return { entries: [] };
  // A real turn (the send after a Peek too, which reuses its lore below) arms Loresmith; a preview never does.
  if (request.previewOnly !== true) armLoresmith(chatId);
  const runtime = getLorebookManagerRuntime();
  const { persistence } = runtime;
  if (typeof persistence.listMessages !== "function") throw new Error("persistence.listMessages is unavailable");

  const needsWorldState = !request.currentLocation && typeof persistence.listGameStates === "function";
  const [messages, chat, gameStates, globalSettings] = await Promise.all([
    persistence.listMessages(chatId),
    typeof persistence.getChat === "function" ? persistence.getChat(chatId) : Promise.resolve(null),
    needsWorldState
      ? persistence.listGameStates!(chatId).catch((error: unknown) => {
          runtime.logger.warn("[lorebook-manager] Could not read World State for chat %s: %s", chatId, error);
          return [] as LorebookManagerGameStateRecord[];
        })
      : Promise.resolve([] as LorebookManagerGameStateRecord[]),
    getSettings(persistence.documents).catch((error: unknown) => {
      runtime.logger.warn("[lorebook-manager] Could not read settings for chat %s: %s", chatId, error);
      return null;
    }),
  ]);
  const packageSettings = resolveCompendiumSettings(globalSettings ?? defaultSettings(), compendium.overrides);
  const location = resolveLiveLocation(request, messages, gameStates);
  // Every card in the chat counts as active, like the Engine's scan; the generation's targets come first so
  // `{{char}}` names the one who speaks.
  const activeCharacterIds = [...new Set([...(request.characterIds ?? []), ...(chat?.characterIds ?? [])])];
  const personaId = request.personaId ?? chat?.personaId ?? null;
  const settings = compendium.retrievalSettings;
  const stateFields = cardStateFields(packageSettings?.sheets);
  const vectorSources: EntryVectorSource[] | undefined = settings.semanticEnabled ? [] : undefined;
  const payload = await buildLorebookManagerGraphPayload({
    lorebookIds,
    characterIds: new Set([...compendium.characterIds, ...activeCharacterIds]),
    personaIds: new Set(personaId ? [personaId] : []),
    onlyRequested: true,
    skipMentions: true,
    vectorSources,
  });
  const queryMessages = recentQueryMessages(messages, settings.queryMessageCount, request.regenerateMessageId);
  const queryText = queryMessages.map((message) => message.content).join("\n\n");
  const meaningText = meaningQueryText(messages, settings.queryMessageCount, request.regenerateMessageId);
  const meaningReplies = settings.meaningIncludeReplies
    ? meaningReplyText(messages, settings.queryMessageCount, request.regenerateMessageId)
    : "";

  const reuseKey = turnKey([
    chatId,
    mode,
    request.regenerateMessageId,
    request.currentLocation,
    request.presetOutletNames,
    packageSettings?.placement,
    compendium.id,
    settings,
    stateFields,
    queryMessages,
    meaningText,
    meaningReplies,
    activeCharacterIds,
    personaId,
    location ? [location.text, location.entryRefs, location.locationId] : null,
    loreFingerprint(payload),
  ]);
  const reused = readReusableTurn(reuseKey, Date.now());
  if (reused) {
    if (request.previewOnly !== true)
      void recordLiveRun(chatId, {
        ...reused.record,
        compendiumName: compendium.name,
        ...(reused.record.semantic ? { semantic: { ...reused.record.semantic, embedMs: 0 } } : {}),
        ...(reused.record.gate ? { gate: { ...reused.record.gate, ms: 0 } } : {}),
        at: new Date().toISOString(),
        reused: true,
        totalMs: Date.now() - startedAt,
      }).catch((error) =>
        runtime.logger.warn("[lorebook-manager] Could not record the retrieval run for chat %s: %s", chatId, error),
      );
    runtime.logger.debug(
      "[lorebook-manager] Chat %s: reused the earlier run (%d entries), %d ms",
      chatId,
      reused.record.activated.length,
      Date.now() - startedAt,
    );
    return reused.result;
  }
  // Meaning match never fails the turn: on a timeout or error Stage 1 runs on text alone, and the run says why.
  const semantic = vectorSources ? await semanticScoresFor(vectorSources, [meaningText, meaningReplies]) : null;
  const stage1 = simulateLorebookRetrieval(
    payload,
    {
      queryText,
      cardStateFields: stateFields,
      ...(semantic?.info.status === "used"
        ? { semanticScores: semantic.scores, semanticThreshold: settings.semanticThreshold }
        : {}),
      activeCharacterIds,
      activePersonaId: personaId,
      ...(location
        ? {
            activeLocationText: location.text,
            currentLocationEntryRefs: location.entryRefs,
            currentLocationId: location.locationId,
          }
        : {}),
      tokenBudget: settings.tokenBudget,
      maxOneHop: settings.maxOneHop,
      looseMatchesPullLinks: settings.looseMatchesPullLinks,
      maxTextHits: settings.maxTextHits,
      maxMeaningOnlyHits: settings.maxMeaningOnlyHits,
      respectBookBudgets: settings.respectBookBudgets,
      bookTokenBudgets: settings.bookTokenBudgets,
      extraStopwords: settings.extraStopwords,
      bm25Strictness: settings.bm25Strictness,
      relatedSummaries: relatedSummarySettingsFromRecall(settings),
    },
    lorebookIds,
  );
  // Stage 2 checks only the loose picks (shared words or meaning), and keeps them whenever it can't answer.
  const finalize = (value: LmRetrievalResult) => finalizeRelatedSummaries(value, payload);
  const gate = await runStage2Gate(
    settings,
    stage1,
    {
      chatId: chatId,
      mode,
      queryMessages,
      chatConnectionId: chat?.connectionId ?? null,
      startedAt,
    },
    finalize,
  );
  const result = finalize(gate.result);
  const planned = planLorebookPlacement(result.activated, packageSettings?.placement, request.presetOutletNames ?? []);

  const semanticInfo = semantic?.info ?? { ...SEMANTIC_OFF };
  const record = toLiveRunRecord(
    compendium,
    result,
    new Date().toISOString(),
    semanticInfo,
    location?.info ?? null,
    gate.info,
    Date.now() - startedAt,
    planned.items,
  );
  if (request.previewOnly !== true)
    void recordLiveRun(chatId, record).catch((error) =>
      runtime.logger.warn("[lorebook-manager] Could not record the retrieval run for chat %s: %s", chatId, error),
    );

  runtime.logger.debug(
    "[lorebook-manager] Chat %s: %d entries, ~%d tok · Stage 1 %d ms · meaning %s %d ms · gate %s%s · %d ms total",
    chatId,
    result.activated.length,
    record.totalTokens,
    record.durationMs,
    semanticInfo.status,
    semanticInfo.embedMs,
    gate.info ? `${gate.info.mode} ${gate.info.status} ${gate.info.ms} ms` : "off",
    gate.info && gate.info.checked > 0
      ? `, kept ${gate.info.checked - gate.info.dropped.length}/${gate.info.checked}`
      : "",
    record.totalMs ?? Date.now() - startedAt,
  );

  const providerResult = { entries: planned.contributions };
  if (generation === turnReuseGeneration && !degraded(semanticInfo, gate.info))
    writeReusableTurn(reuseKey, { at: Date.now(), result: providerResult, record });
  return providerResult;
}
