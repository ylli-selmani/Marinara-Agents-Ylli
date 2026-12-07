import { asRecord } from "../../../../shared/src/features/agents/lorebook-manager/text-helpers.js";
import type { LmCompendium } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  CHAT_BINDING_DOC_KIND,
  LOREBOOK_MANAGER_PACKAGE_ID,
  getChatCompendiumBinding,
  getCompendium,
  listCompendiums,
} from "./compendiums-store.js";
import { getLorebookManagerRuntime } from "./package-runtime.js";

/**
 * Which Compendium each chat is bound to, held in memory.
 *
 * The Engine asks for lorebook claims synchronously on every prompt scan, so the resolver can't read documents.
 * The cache is filled at activation and refreshed after every Compendium or binding write (the routes await the
 * refresh before they answer, so the next generation already sees the change).
 *
 * `explicitBindings` distinguishes an explicit unbind (`null` stored on a binding doc, which stops branch
 * inheritance) from an unseen chat (absent from the map, which walks `branchParentChatId`).
 */
let explicitBindings = new Map<string, string | null>();
let compendiumsById = new Map<string, LmCompendium>();
const parentChatByChatId = new Map<string, string>();
let refreshGeneration = 0;

export async function refreshLiveClaims(): Promise<void> {
  const generation = ++refreshGeneration;
  const documents = getLorebookManagerRuntime().persistence.documents;
  const [compendiums, bindings] = await Promise.all([
    listCompendiums(documents),
    documents.list(LOREBOOK_MANAGER_PACKAGE_ID, CHAT_BINDING_DOC_KIND),
  ]);
  // A refresh that started later read newer data; don't overwrite it with ours.
  if (generation !== refreshGeneration) return;
  const nextCompendiums = new Map(compendiums.map((compendium) => [compendium.id, compendium]));
  const nextBindings = new Map<string, string | null>();
  for (const binding of bindings) {
    const data = asRecord(binding.data);
    const chatId = typeof data.chatId === "string" ? data.chatId.trim() : "";
    if (!chatId) continue;
    const compendiumId = typeof data.compendiumId === "string" ? data.compendiumId.trim() : "";
    nextBindings.set(chatId, compendiumId && nextCompendiums.has(compendiumId) ? compendiumId : null);
  }
  compendiumsById = nextCompendiums;
  explicitBindings = nextBindings;
}

/** Refresh after a write. A failed refresh keeps the previous cache and is logged, never thrown at the caller. */
export async function refreshLiveClaimsSafely(): Promise<void> {
  try {
    await refreshLiveClaims();
  } catch (error) {
    try {
      getLorebookManagerRuntime().logger.error(error, "[lorebook-manager] Could not refresh chat bindings");
    } catch {
      // Runtime gone (deactivating); nothing to log to.
    }
  }
}

export function resetLiveClaims(): void {
  refreshGeneration += 1;
  explicitBindings = new Map();
  compendiumsById = new Map();
  parentChatByChatId.clear();
}

export function recordChatParent(chatId: string, parentChatId: string | null): void {
  const cleanChatId = chatId.trim();
  const cleanParentId = typeof parentChatId === "string" ? parentChatId.trim() : "";
  if (!cleanChatId) return;
  if (cleanParentId && cleanParentId !== cleanChatId) {
    parentChatByChatId.set(cleanChatId, cleanParentId);
  } else {
    parentChatByChatId.delete(cleanChatId);
  }
}

function parentChatIdFromMeta(chatMeta: unknown): string | null {
  if (!chatMeta) return null;
  let raw: unknown = chatMeta;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const meta = asRecord(raw);
  const parentId = typeof meta.branchParentChatId === "string" ? meta.branchParentChatId.trim() : "";
  return parentId || null;
}

/** The agent id a chat lists in `activeAgentIds` once Lorebook Manager is added to it. */
export const LOREBOOK_MANAGER_AGENT_ID = "lorebook-manager";

/**
 * Is Lorebook Manager added to this chat? The same check as the Engine's Long-Term Memory
 * (`advanced-memory.ts` `longTermMemoryListed`): agents on for the chat, and this agent in its list. A bound
 * Compendium does nothing on its own; without the agent the Engine scans the books as usual.
 */
export function agentAddedToChat(chatMeta: unknown): boolean {
  const meta = asRecord(chatMeta);
  return (
    meta.enableAgents === true &&
    Array.isArray(meta.activeAgentIds) &&
    meta.activeAgentIds.includes(LOREBOOK_MANAGER_AGENT_ID)
  );
}

export function compendiumForChat(chatId: string, chatMeta?: Record<string, unknown>): LmCompendium | null {
  const cleanChatId = chatId.trim();
  if (!cleanChatId) return null;
  const visited = new Set<string>();
  let current: string | null = cleanChatId;
  for (let depth = 0; depth <= 10 && current; depth += 1) {
    if (visited.has(current)) return null;
    visited.add(current);
    if (explicitBindings.has(current)) {
      const compendiumId = explicitBindings.get(current);
      return compendiumId ? (compendiumsById.get(compendiumId) ?? null) : null;
    }
    const metaParent = current === cleanChatId ? parentChatIdFromMeta(chatMeta) : null;
    if (metaParent) recordChatParent(cleanChatId, metaParent);
    current = metaParent ?? parentChatByChatId.get(current) ?? null;
  }
  return null;
}

/**
 * Async fallback when the in-memory parent map hasn't seen a grandparent chain yet: walks `persistence.getChat` via
 * `getChatCompendiumBinding` and warms `parentChatByChatId` so synchronous claims see it afterward.
 */
export async function resolveCompendiumForChat(
  chatId: string,
  chatMeta?: Record<string, unknown>,
): Promise<LmCompendium | null> {
  const cached = compendiumForChat(chatId, chatMeta);
  if (cached) return cached;
  const cleanChatId = chatId.trim();
  if (!cleanChatId || explicitBindings.has(cleanChatId)) return null;
  const runtime = getLorebookManagerRuntime();
  if (typeof runtime.persistence.getChat !== "function") return null;
  const binding = await getChatCompendiumBinding(
    runtime.persistence.documents,
    cleanChatId,
    runtime.persistence.getChat,
    recordChatParent,
  );
  if (!binding.compendiumId) return null;
  const resolved =
    compendiumsById.get(binding.compendiumId) ??
    (await getCompendium(runtime.persistence.documents, binding.compendiumId));
  if (resolved) compendiumsById.set(resolved.id, resolved);
  return resolved;
}

/**
 * The Engine's claim resolver: the bound Compendium's books, which the Engine's own scan then skips. Only while the
 * agent is added to the chat, so removing it hands the books straight back to the Engine.
 */
export function claimLorebooksForChat(request: {
  chatId: string;
  chatMeta?: Record<string, unknown>;
}): string[] | null {
  if (!agentAddedToChat(request.chatMeta)) return null;
  const compendium = compendiumForChat(request.chatId, request.chatMeta);
  return compendium && compendium.lorebookIds.length > 0 ? [...compendium.lorebookIds] : null;
}
