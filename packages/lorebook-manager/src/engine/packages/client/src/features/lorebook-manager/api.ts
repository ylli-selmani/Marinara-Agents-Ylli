import type {
  LmLoresmithBackfillStatus,
  LmLoresmithBackfillJob,
  LmLoresmithOverride,
  LmLoresmithRunRecord,
  LmLoresmithSettings,
  LmChatRuns,
  LmScribeRunRecord,
  LmScribeSettings,
  LmNodeToolMode,
  LmFillOptions,
  LmNodeToolPlan,
  LmNodeToolJob,
  LmLiveStatus,
  LmProposal,
  LmProposalStatus,
  LmChatCompendiumBinding,
  LmCompendium,
  LmCompendiumBackupV1,
  LmCompendiumImportResult,
  LmCompendiumOverrides,
  LmWorldSettings,
  LmGraphPayload,
  LmRecallSettings,
  LmPromptKey,
  LmSettings,
  LorebookFilterMode,
  LmSemanticIndexStatus,
  LmSemanticRunInfo,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";

const CSRF_HEADER = "x-marinara-csrf";
const CSRF_HEADER_VALUE = "1";
const ADMIN_SECRET_STORAGE_KEY = "marinara_admin_secret";

export const API_ROOT = "/api/lorebook-manager";

export const lmQueryKeys = {
  root: ["lorebook-manager"] as const,
  graphRoot: ["lorebook-manager", "graph"] as const,
  graph: (scopeKey: string) => ["lorebook-manager", "graph", scopeKey] as const,
  compendiums: ["lorebook-manager", "compendiums"] as const,
  forbidden: (compendiumId: string) => ["lorebook-manager", "forbidden", compendiumId] as const,
  chatBinding: (chatId: string) => ["lorebook-manager", "chat-binding", chatId] as const,
  status: ["lorebook-manager", "status"] as const,
  connections: ["lorebook-manager", "connections"] as const,
  settings: ["lorebook-manager", "settings"] as const,
  runs: ["lorebook-manager", "runs"] as const,
  loresmithBackfill: (chatId: string) => ["lorebook-manager", "loresmith-backfill", chatId] as const,
  // Under the backfill key, so refreshing a chat's Backfill status refreshes its range estimate too.
  loresmithRange: (chatId: string, from: number, to: number) =>
    ["lorebook-manager", "loresmith-backfill", chatId, "range", from, to] as const,
  loresmithRuns: ["lorebook-manager", "loresmith-runs"] as const,
  scribeRuns: ["lorebook-manager", "scribe-runs"] as const,
  scribePending: (compendiumId: string) => ["lorebook-manager", "scribe-pending", compendiumId] as const,
  scribeUntidied: (scopeKey: string) => ["lorebook-manager", "scribe-untidied", scopeKey] as const,
  proposalsRoot: ["lorebook-manager", "proposals"] as const,
  proposals: (status: LmProposalStatus) => ["lorebook-manager", "proposals", status] as const,
  semanticScores: (scopeKey: string, queryText: string) =>
    ["lorebook-manager", "semantic-scores", scopeKey, queryText] as const,
};

export interface LmEntryPatch {
  position?: number;
  depth?: number;
  role?: "system" | "user" | "assistant";
  outletName?: string;
  order?: number;
  group?: string;
  groupWeight?: number | null;

  name?: string;
  description?: string;
  content?: string;
  keys?: string[];
  secondaryKeys?: string[];
  tag?: string;
  enabled?: boolean;
  constant?: boolean;
  selective?: boolean;
  selectiveLogic?: "and" | "and_all" | "or" | "not" | "not_all";
  characterFilterMode?: LorebookFilterMode;
  characterFilterIds?: string[];
  relationships?: Record<string, string>;
}

export interface LmEntryCreateInput {
  position?: number;
  depth?: number;
  role?: "system" | "user" | "assistant";
  outletName?: string;
  order?: number;
  group?: string;
  groupWeight?: number | null;

  lorebookId: string;
  name: string;
  description?: string;
  content?: string;
  keys?: string[];
  secondaryKeys?: string[];
  tag?: string;
  enabled?: boolean;
  constant?: boolean;
  selective?: boolean;
  selectiveLogic?: "and" | "and_all" | "or" | "not" | "not_all";
}

export interface LmCompendiumSavePayload {
  name: string;
  description: string;
  lorebookIds: string[];
  characterIds: string[];
  personaIds: string[];
  worldMapId?: string | null;
  /** The fields this Compendium sets itself, per group (replaces the stored ones; {} = follows every default). */
  overrides: { recall: Partial<LmRecallSettings>; loresmith: LmLoresmithOverride; world?: LmWorldSettings };
  bookTokenBudgets: Record<string, number>;
  expectedRevision?: number;
}

export interface FetchGraphParams {
  lorebookIds?: readonly string[] | null;
  characterIds?: readonly string[] | null;
  personaIds?: readonly string[] | null;
}

function getAdminSecretHeader(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const secret = window.localStorage.getItem(ADMIN_SECRET_STORAGE_KEY)?.trim();
    return secret ? { "X-Admin-Secret": secret } : {};
  } catch {
    return {};
  }
}

function writeHeaders(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    [CSRF_HEADER]: CSRF_HEADER_VALUE,
    ...getAdminSecretHeader(),
  };
}

async function readErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  if (text) {
    try {
      const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error;
      if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message;
    } catch {
      return text;
    }
  }
  return `Request failed (${response.status})`;
}

function appendIdListParam(searchParams: URLSearchParams, key: string, ids: readonly string[] | null | undefined) {
  if (ids == null) return;
  searchParams.set(key, ids.length === 0 ? "__none__" : ids.join(","));
}

export async function fetchLorebookManagerGraph(
  paramsOrIds?: FetchGraphParams | readonly string[] | null,
): Promise<LmGraphPayload> {
  const params: FetchGraphParams =
    Array.isArray(paramsOrIds) || paramsOrIds === null || paramsOrIds === undefined
      ? { lorebookIds: (paramsOrIds as readonly string[] | null | undefined) ?? undefined }
      : (paramsOrIds as FetchGraphParams);
  const searchParams = new URLSearchParams();
  appendIdListParam(searchParams, "lorebookIds", params.lorebookIds);
  appendIdListParam(searchParams, "characterIds", params.characterIds);
  appendIdListParam(searchParams, "personaIds", params.personaIds);
  const qs = searchParams.toString();
  const response = await fetch(`${API_ROOT}/graph${qs ? `?${qs}` : ""}`, {
    credentials: "same-origin",
    headers: getAdminSecretHeader(),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return (await response.json()) as LmGraphPayload;
}

export async function fetchCompendiums(): Promise<LmCompendium[]> {
  const response = await fetch(`${API_ROOT}/compendiums`, {
    credentials: "same-origin",
    headers: getAdminSecretHeader(),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const payload = (await response.json()) as { compendiums?: LmCompendium[] };
  return Array.isArray(payload.compendiums) ? payload.compendiums : [];
}

export async function createCompendiumApi(input: LmCompendiumSavePayload): Promise<LmCompendium> {
  const response = await fetch(`${API_ROOT}/compendiums`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const payload = (await response.json()) as { compendium: LmCompendium };
  return payload.compendium;
}

export type LmCompendiumPatch = Partial<Omit<LmCompendiumSavePayload, "overrides">> & {
  overrides?: { [K in keyof LmCompendiumOverrides]?: LmCompendiumOverrides[K] | null };
};

export async function updateCompendiumApi(id: string, input: LmCompendiumPatch): Promise<LmCompendium> {
  const response = await fetch(`${API_ROOT}/compendiums/${encodeURIComponent(id)}`, {
    method: "PATCH",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const payload = (await response.json()) as { compendium: LmCompendium };
  return payload.compendium;
}

export async function deleteCompendiumApi(id: string, expectedRevision?: number): Promise<void> {
  const query = expectedRevision !== undefined ? `?expectedRevision=${expectedRevision}` : "";
  const response = await fetch(`${API_ROOT}/compendiums/${encodeURIComponent(id)}${query}`, {
    method: "DELETE",
    credentials: "same-origin",
    headers: {
      [CSRF_HEADER]: CSRF_HEADER_VALUE,
      ...getAdminSecretHeader(),
    },
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
}

export async function fetchChatCompendiumBinding(chatId: string): Promise<LmChatCompendiumBinding> {
  const response = await fetch(`${API_ROOT}/chats/${encodeURIComponent(chatId)}/binding`, {
    credentials: "same-origin",
    headers: getAdminSecretHeader(),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const payload = (await response.json()) as { binding: LmChatCompendiumBinding };
  return payload.binding;
}

export async function setChatCompendiumBindingApi(
  chatId: string,
  compendiumId: string | null,
  ifCompendiumId?: string | null,
): Promise<LmChatCompendiumBinding> {
  const response = await fetch(`${API_ROOT}/chats/${encodeURIComponent(chatId)}/binding`, {
    method: "PUT",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify(ifCompendiumId ? { compendiumId, ifCompendiumId } : { compendiumId }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const payload = (await response.json()) as { binding: LmChatCompendiumBinding };
  return payload.binding;
}

async function readJson<T>(path: string): Promise<T> {
  const response = await fetch(`${API_ROOT}${path}`, {
    credentials: "same-origin",
    headers: getAdminSecretHeader(),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return (await response.json()) as T;
}

export async function fetchLiveStatus(): Promise<LmLiveStatus> {
  return readJson<LmLiveStatus>("/status");
}

export async function fetchSettings(): Promise<LmSettings> {
  const response = await fetch(`${API_ROOT}/settings`, { credentials: "same-origin", headers: getAdminSecretHeader() });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return ((await response.json()) as { settings: LmSettings }).settings;
}

export async function saveSettingsApi(input: {
  recall?: Partial<LmRecallSettings>;
  loresmith?: Partial<LmLoresmithSettings>;
  scribe?: Partial<LmScribeSettings>;
  prompts?: Partial<Record<LmPromptKey, string | null>>;
  sheets?: LmSettings["sheets"];
  placement?: LmSettings["placement"];
  expectedRevision?: number;
}): Promise<LmSettings> {
  const response = await fetch(`${API_ROOT}/settings`, {
    method: "PUT",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return ((await response.json()) as { settings: LmSettings }).settings;
}

export async function resetSettingsApi(expectedRevision?: number): Promise<LmSettings> {
  const response = await fetch(`${API_ROOT}/settings/reset`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({ expectedRevision }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return ((await response.json()) as { settings: LmSettings }).settings;
}

export async function clearLiveRunsApi(): Promise<number> {
  // No body, so no JSON content type (Fastify refuses an empty JSON body), as in deleteCompendiumApi.
  const response = await fetch(`${API_ROOT}/runs`, {
    method: "DELETE",
    credentials: "same-origin",
    headers: { [CSRF_HEADER]: CSRF_HEADER_VALUE, ...getAdminSecretHeader() },
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return ((await response.json()) as { cleared?: number }).cleared ?? 0;
}

export async function fetchLoresmithRuns(): Promise<LmLoresmithRunRecord[]> {
  const payload = await readJson<{ runs?: LmLoresmithRunRecord[] }>("/loresmith/runs");
  return Array.isArray(payload.runs) ? payload.runs : [];
}

/** Run now: read the chat's settled messages at once, whatever the mode and interval. */
export async function runLoresmithApi(chatId: string): Promise<{ status: string; run: LmLoresmithRunRecord | null }> {
  const response = await fetch(`${API_ROOT}/loresmith/run`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({ chatId }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return (await response.json()) as { status: string; run: LmLoresmithRunRecord | null };
}

/** With a range, the status also carries its estimate (D3a): messages, model calls, or why it can't start. */
export async function fetchLoresmithBackfill(
  chatId: string,
  range?: { from: number; to: number },
): Promise<LmLoresmithBackfillStatus> {
  const query = range ? `&from=${range.from}&to=${range.to}` : "";
  return readJson<LmLoresmithBackfillStatus>(`/loresmith/backfill?chatId=${encodeURIComponent(chatId)}${query}`);
}

/** Starts Backfill unprocessed, or with a range a re-read of those messages; stop ends whichever runs. */
export async function changeLoresmithBackfill(
  chatId: string,
  stop = false,
  range?: { from: number; to: number },
): Promise<{ job: LmLoresmithBackfillJob | null }> {
  const response = await fetch(`${API_ROOT}/loresmith/backfill${stop ? "/stop" : ""}`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify(!stop && range ? { chatId, ...range } : { chatId }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return (await response.json()) as { job: LmLoresmithBackfillJob | null };
}

export async function fetchScribeRuns(): Promise<LmScribeRunRecord[]> {
  const payload = await readJson<{ runs?: LmScribeRunRecord[] }>("/scribe/runs");
  return Array.isArray(payload.runs) ? payload.runs : [];
}

export interface NodeToolInput {
  compendiumId: string;
  rootRef: string;
  mode: LmNodeToolMode;
  includeNeighbors: boolean;
  neighboursPerCall?: number;
  fill?: LmFillOptions;
}

async function nodeToolWrite<T>(path: string, input: unknown): Promise<T> {
  const response = await fetch(`${API_ROOT}/node-tools/${path}`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return (await response.json()) as T;
}

export async function planNodeTool(input: NodeToolInput): Promise<LmNodeToolPlan> {
  return (await nodeToolWrite<{ plan: LmNodeToolPlan }>("plan", input)).plan;
}

export async function startNodeTool(input: NodeToolInput): Promise<LmNodeToolJob> {
  return (await nodeToolWrite<{ job: LmNodeToolJob }>("start", input)).job;
}

export async function stopNodeTool(jobId: string): Promise<LmNodeToolJob> {
  return (await nodeToolWrite<{ job: LmNodeToolJob }>("stop", { jobId })).job;
}

export async function fetchNodeTool(jobId: string): Promise<LmNodeToolJob> {
  const response = await fetch(`${API_ROOT}/node-tools/job?jobId=${encodeURIComponent(jobId)}`, {
    credentials: "same-origin",
    headers: getAdminSecretHeader(),
  });
  if (!response.ok) {
    const message = await readErrorMessage(response);
    throw response.status === 404 ? new NodeToolJobMissingError(message) : new Error(message);
  }
  return ((await response.json()) as { job: LmNodeToolJob }).job;
}

/** Only an expired or restarted job may be forgotten; a transient status failure must retain its Stop handle. */
export class NodeToolJobMissingError extends Error {}

export async function fetchActiveNodeTool(): Promise<LmNodeToolJob | null> {
  return (await readJson<{ job: LmNodeToolJob | null }>("/node-tools/active")).job;
}

/** Tidy entries: one Scribe & Weaver batch over a Compendium's books. */
export async function runScribeApi(
  compendiumId: string,
  options?: { force?: boolean },
): Promise<{ status: string; run: LmScribeRunRecord | null; detail?: string | null }> {
  const response = await fetch(`${API_ROOT}/scribe/run`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({ compendiumId, ...(options?.force ? { force: true } : {}) }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return (await response.json()) as { status: string; run: LmScribeRunRecord | null; detail?: string | null };
}

/** Stops the Tidy entries or Redo batch running for this Compendium; its run answers "stopped". */
export async function stopScribeApi(compendiumId: string): Promise<{ stopped: boolean }> {
  const response = await fetch(`${API_ROOT}/scribe/stop`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({ compendiumId }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return (await response.json()) as { stopped: boolean };
}

export async function resetScribeApi(compendiumId: string): Promise<{ cleared: number }> {
  const response = await fetch(`${API_ROOT}/scribe/reset`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({ compendiumId }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return (await response.json()) as { cleared: number };
}

/** Redo last batch: dismisses its waiting suggestions and asks the model again about its entries. */
export async function redoScribeApi(
  compendiumId: string,
): Promise<{ status: string; run: LmScribeRunRecord | null; detail: string | null }> {
  const response = await fetch(`${API_ROOT}/scribe/redo`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({ compendiumId }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return (await response.json()) as { status: string; run: LmScribeRunRecord | null; detail: string | null };
}

/** Entry ids of these books that no Compendium has tidied yet (the Graph's "Not tidied" marker). */
export async function fetchUntidiedEntryIds(lorebookIds: readonly string[], compendiumId?: string): Promise<string[]> {
  const payload = await readJson<{ entryIds?: unknown }>(
    `/scribe/untidied?lorebookIds=${encodeURIComponent(lorebookIds.join(","))}${compendiumId ? `&compendiumId=${encodeURIComponent(compendiumId)}` : ""}`,
  );
  return Array.isArray(payload.entryIds) ? payload.entryIds.filter((id): id is string => typeof id === "string") : [];
}

export async function fetchScribePending(compendiumId: string): Promise<number> {
  const payload = await readJson<{ remaining?: number }>(
    `/scribe/pending?compendiumId=${encodeURIComponent(compendiumId)}`,
  );
  return typeof payload.remaining === "number" ? payload.remaining : 0;
}

export async function fetchLiveRuns(): Promise<LmChatRuns[]> {
  const payload = await readJson<{ chats?: LmChatRuns[] }>("/runs");
  return Array.isArray(payload.chats) ? payload.chats : [];
}

/** Vectorize the given books' missing entries for meaning match, and report what is indexed. */
export interface LmConnectionSummary {
  id: string;
  name: string;
  provider: string;
  model?: string | null;
  embeddingModel?: string | null;
  embeddingBaseUrl?: string | null;
}

/** Providers that can't answer a chat completion (the Librarian's picker leaves them out, like Saucelings'). */
const NON_TEXT_PROVIDERS = new Set(["image_generation", "video_generation", "audio", "audio_generation", "decision"]);

function isEmbeddingOnlyConnection(row: LmConnectionSummary): boolean {
  const hasEmbedding = Boolean(row.embeddingModel?.trim() || row.embeddingBaseUrl?.trim());
  const hasChatModel = Boolean(row.model?.trim());
  return hasEmbedding && !hasChatModel;
}

/** The user's text connections, for the Librarian's connection picker. */
export async function fetchTextConnections(): Promise<LmConnectionSummary[]> {
  const response = await fetch("/api/connections", { credentials: "same-origin", headers: getAdminSecretHeader() });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const rows = (await response.json()) as LmConnectionSummary[];
  return Array.isArray(rows)
    ? rows.filter((row) => !NON_TEXT_PROVIDERS.has(row.provider) && !isEmbeddingOnlyConnection(row))
    : [];
}

export async function indexSemanticApi(lorebookIds: string[]): Promise<LmSemanticIndexStatus> {
  const response = await fetch(`${API_ROOT}/semantic/index`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({ lorebookIds }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return ((await response.json()) as { status: LmSemanticIndexStatus }).status;
}

/** Simulate's meaning match: each entry's similarity to the query, as a live turn computes it. */
export async function fetchSemanticScores(
  lorebookIds: string[],
  queryText: string,
): Promise<{ scores: Record<string, number>; info: LmSemanticRunInfo }> {
  const response = await fetch(`${API_ROOT}/semantic/scores`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({ lorebookIds, queryText }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return (await response.json()) as { scores: Record<string, number>; info: LmSemanticRunInfo };
}

export async function fetchProposals(status?: LmProposalStatus): Promise<LmProposal[]> {
  const payload = await readJson<{ proposals?: LmProposal[] }>(`/proposals${status ? `?status=${status}` : ""}`);
  return Array.isArray(payload.proposals) ? payload.proposals : [];
}

export async function forbidProposal(id: string): Promise<LmProposal> {
  return decideProposalApi(id, "forbid");
}

export async function fetchForbidden(compendiumId: string): Promise<string[]> {
  const payload = await readJson<{ names?: string[] }>(`/compendiums/${encodeURIComponent(compendiumId)}/forbidden`);
  return Array.isArray(payload.names) ? payload.names : [];
}

export async function unforbidName(compendiumId: string, name: string): Promise<string[]> {
  const response = await fetch(`${API_ROOT}/compendiums/${encodeURIComponent(compendiumId)}/forbidden/remove`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({ name }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return ((await response.json()) as { names: string[] }).names;
}

/** `patch`: the suggestion as trimmed in Review (Apply only); the server takes only less of it. */
export async function decideProposalApi(
  id: string,
  decision: "apply" | "dismiss" | "undo" | "forbid",
  patch?: Record<string, unknown>,
  /** The revision the patch and extra links were edited on. */
  revision?: number,
  extraLinks?: readonly { key: string; relation: string; direction?: "out" | "in" | "both" }[],
): Promise<LmProposal> {
  const response = await fetch(`${API_ROOT}/proposals/${encodeURIComponent(id)}/${decision}`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify(decision === "apply" ? { patch, extraLinks, revision } : {}),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return ((await response.json()) as { proposal: LmProposal }).proposal;
}

export async function patchLorebookEntry(lorebookId: string, entryId: string, patch: LmEntryPatch): Promise<void> {
  const response = await fetch(
    `/api/lorebooks/${encodeURIComponent(lorebookId)}/entries/${encodeURIComponent(entryId)}`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: writeHeaders(),
      body: JSON.stringify(patch),
    },
  );
  if (!response.ok) throw new Error(await readErrorMessage(response));
}

export async function transferLorebookEntryApi(input: {
  sourceLorebookId: string;
  targetLorebookId: string;
  entryId: string;
  operation: "move" | "copy";
}): Promise<{ createdId: string | null }> {
  const response = await fetch(`/api/lorebooks/${encodeURIComponent(input.sourceLorebookId)}/entries/transfer`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({
      targetLorebookId: input.targetLorebookId,
      entryIds: [input.entryId],
      operation: input.operation,
    }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const payload = (await response.json()) as { created?: Array<{ id?: unknown }> };
  const id = payload.created?.[0]?.id;
  return { createdId: typeof id === "string" ? id : null };
}

export async function remapMovedEntryLinksApi(
  oldEntryId: string,
  newEntryId: string,
): Promise<{ remapped: number; skippedLocked: number }> {
  const response = await fetch(`${API_ROOT}/entries/remap-links`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({ oldEntryId, newEntryId }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return (await response.json()) as { remapped: number; skippedLocked: number };
}

export async function patchEntryRelationships(
  lorebookId: string,
  entryId: string,
  relationships: Record<string, string>,
): Promise<void> {
  await patchLorebookEntry(lorebookId, entryId, { relationships });
}

export async function deleteLorebookEntry(lorebookId: string, entryId: string): Promise<void> {
  const response = await fetch(
    `/api/lorebooks/${encodeURIComponent(lorebookId)}/entries/${encodeURIComponent(entryId)}`,
    {
      method: "DELETE",
      credentials: "same-origin",
      headers: {
        [CSRF_HEADER]: CSRF_HEADER_VALUE,
        ...getAdminSecretHeader(),
      },
    },
  );
  if (!response.ok) throw new Error(await readErrorMessage(response));
}

export async function createLinkedEntryApi(input: {
  compendiumId: string;
  characterId?: string;
  personaId?: string;
  lorebookId: string;
}): Promise<string> {
  const response = await fetch(`${API_ROOT}/linked-entries`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const payload = (await response.json()) as { entry: { id: string } };
  return payload.entry.id;
}

export async function createEntryApi(input: LmEntryCreateInput): Promise<string> {
  const response = await fetch(`${API_ROOT}/entries`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const payload = (await response.json()) as { entry: { id: string } };
  return payload.entry.id;
}

export async function exportCompendiumBackupApi(compendiumId: string): Promise<LmCompendiumBackupV1> {
  const response = await fetch(`${API_ROOT}/compendiums/${encodeURIComponent(compendiumId)}/export`, {
    credentials: "same-origin",
    headers: getAdminSecretHeader(),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const payload = (await response.json()) as { backup: LmCompendiumBackupV1 };
  return payload.backup;
}

export async function importCompendiumBackupApi(
  backup: unknown,
  targetCompendiumId?: string,
): Promise<LmCompendiumImportResult> {
  const response = await fetch(`${API_ROOT}/compendiums/import`, {
    method: "POST",
    credentials: "same-origin",
    headers: writeHeaders(),
    body: JSON.stringify({ backup, ...(targetCompendiumId ? { targetCompendiumId } : {}) }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const payload = (await response.json()) as { result: LmCompendiumImportResult };
  return payload.result;
}
