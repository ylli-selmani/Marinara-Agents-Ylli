import type { FastifyPluginAsync, FastifyReply } from "fastify";
import {
  formatEntityRef,
  isImpliedMutualLink,
  parseEntityRef,
  parseRelationshipValue,
  representedCardIds,
  representedPersonaIds,
  toRelationshipKey,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import {
  classifyEntryWithFallback,
  extractMentionEdges,
} from "../../../../shared/src/features/agents/lorebook-manager/graph-model.js";
import type {
  LmEntityNode,
  LmEntryNode,
  LmGraphEdge,
  LmGraphNode,
  LmGraphPayload,
  LmLorebookSummary,
  LorebookFilterMode,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  CompendiumStoreError,
  createCompendium,
  deleteCompendium,
  getChatCompendiumBinding,
  getCompendium,
  listCompendiums,
  setChatCompendiumBinding,
  updateCompendium,
  type CreateCompendiumInput,
  type UpdateCompendiumInput,
} from "./compendiums-store.js";
import {
  getLoresmithBackfillStatus,
  listLoresmithRuns,
  runInBackgroundQueue,
  runLoresmith,
  startLoresmithBackfill,
  startLoresmithRange,
  stopLoresmithBackfill,
} from "./loresmith.js";
import {
  countUntidied,
  listScribeRuns,
  manualScribeRuns,
  redoLastScribe,
  type ScribeWeaverOutcome,
  resetScribeState,
  runScribeWeaver,
  scribeAfterLoresmith,
  untidiedEntryIds,
} from "./scribe-weaver.js";
import { refreshLiveClaimsSafely } from "./live-claims.js";
import { clearLiveRuns, listLiveRuns } from "./live-retrieval.js";
import { normalizeFillOptions } from "./fill-entry.js";
import { getActiveNodeToolJob, getNodeToolJob, planNodeTool, startNodeToolJob, stopNodeToolJob } from "./node-tools.js";
import {
  applyProposal,
  dismissProposal,
  listProposals,
  stubPlaceholderDescription,
  undoProposal,
} from "./proposals-store.js";
import { getLorebookManagerRuntime } from "./package-runtime.js";
import { forbidProposal, listForbidden, unforbidName } from "./forbid-store.js";
import { getSettings, resetSettings, saveSettings, type SaveSettingsInput } from "./settings-store.js";
import { entryVectorSource, indexLorebooks, semanticScoresFor, type EntryVectorSource } from "./semantic-index.js";

function asJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((s) => s.trim());
}

function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return asStringArray(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return asStringArray(parsed);
    } catch {
      return trimmed
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
    }
  }
  return [];
}

function parseFilterMode(value: unknown): LorebookFilterMode {
  return value === "include" || value === "exclude" ? value : "any";
}

export function parseSelectiveLogic(value: unknown): "andAny" | "andAll" | "orAny" | "notAny" | "notAll" {
  if (value === "andAll" || value === "and_all") return "andAll";
  if (value === "orAny" || value === "or") return "orAny";
  if (value === "notAny" || value === "not") return "notAny";
  if (value === "notAll" || value === "not_all") return "notAll";
  return "andAny";
}

function uniqueNonEmpty(single: unknown, list: unknown): string[] {
  const result = new Set<string>();
  const one = asString(single).trim();
  if (one) result.add(one);
  for (const item of asStringArray(list)) {
    const trimmed = item.trim();
    if (trimmed) result.add(trimmed);
  }
  return [...result];
}

function parseRelationships(value: unknown): Record<string, string> {
  const record = asJsonRecord(value);
  const result: Record<string, string> = {};
  for (const [key, rel] of Object.entries(record)) {
    if (key.trim() && typeof rel === "string" && rel.trim()) {
      result[key] = rel.trim();
    }
  }
  return result;
}

function extractCharacterFields(rawData: unknown): {
  name: string;
  description: string;
  aliases: string[];
  scanText: string;
} {
  const top = asJsonRecord(rawData);
  const inner = asJsonRecord(top.data);
  const source = Object.keys(inner).length > 0 ? inner : top;
  const extensions = asJsonRecord(source.extensions ?? top.extensions);
  const name = asString(source.name, asString(top.name, "Unnamed character")).trim() || "Unnamed character";
  const description = asString(source.description, asString(top.description)).trim();
  const aliases = [
    ...parseStringArray(source.nameAliases),
    ...parseStringArray(top.nameAliases),
    ...parseStringArray(extensions.nameAliases),
  ];
  const scanText = [
    description,
    asString(source.personality),
    asString(source.scenario),
    asString(extensions.backstory),
    asString(extensions.appearance),
  ]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n");
  return { name, description, aliases: [...new Set(aliases)], scanText };
}

function extractPersonaFields(rawData: unknown): {
  name: string;
  description: string;
  aliases: string[];
  scanText: string;
} {
  const source = asJsonRecord(rawData);
  const name = asString(source.name, "Unnamed persona").trim() || "Unnamed persona";
  const description = asString(source.description).trim();
  const aliases = parseStringArray(source.nameAliases);
  const scanText = [description, asString(source.appearance), asString(source.comment)]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n");
  return { name, description, aliases: [...new Set(aliases)], scanText };
}

function parseLorebookIdsQuery(rawQuery: unknown): ReadonlySet<string> | null {
  if (typeof rawQuery !== "string") return null;
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;
  if (trimmed === "__none__") return new Set();
  const ids = trimmed
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return ids.length > 0 ? new Set(ids) : new Set();
}

export interface BuildGraphOptions {
  lorebookIds?: ReadonlySet<string> | null;
  characterIds?: ReadonlySet<string> | null;
  personaIds?: ReadonlySet<string> | null;
  /** Live retrieval: fetch only the requested books, cards and personas (an absent or empty set loads none). */
  onlyRequested?: boolean;
  /** Live retrieval doesn't read mention edges, so skip computing them. */
  skipMentions?: boolean;
  /**
   * Meaning match: filled with each loaded entry's embedding text and Engine vector. Kept beside the payload, never
   * in it, because the payload goes to the client.
   */
  vectorSources?: EntryVectorSource[];
}

export async function buildLorebookManagerGraphPayload(
  requestedOrOptions?: ReadonlySet<string> | BuildGraphOptions | null,
  runtime = getLorebookManagerRuntime(),
): Promise<LmGraphPayload> {
  return (await buildLorebookManagerGraph(requestedOrOptions, runtime)).payload;
}

/**
 * The graph plus the cards' and personas' full text the mention scan reads (`mentionHaystack`). The text stays on the
 * server: a fill scans one entry's mentions itself (`mentionEdgesOf`) instead of paying for the whole graph's.
 */
export async function buildLorebookManagerGraph(
  requestedOrOptions?: ReadonlySet<string> | BuildGraphOptions | null,
  runtime = getLorebookManagerRuntime(),
): Promise<{ payload: LmGraphPayload; scanTextByRef: ReadonlyMap<string, string> }> {
  const options: BuildGraphOptions =
    requestedOrOptions instanceof Set
      ? { lorebookIds: requestedOrOptions }
      : requestedOrOptions && typeof requestedOrOptions === "object"
        ? requestedOrOptions
        : {};
  const requestedLorebookIds = options.lorebookIds ?? null;
  const requestedCharacterIds = options.characterIds ?? null;
  const requestedPersonaIds = options.personaIds ?? null;

  const only = options.onlyRequested === true;
  const idsOrNone = (ids: ReadonlySet<string> | null) => (ids && ids.size > 0 ? [...ids] : null);
  const [rawLorebooks, rawCharacters, rawPersonas] = await Promise.all([
    only
      ? idsOrNone(requestedLorebookIds)
        ? runtime.resources.listLorebooks(idsOrNone(requestedLorebookIds)!)
        : Promise.resolve([])
      : runtime.resources.listLorebooks(),
    only
      ? idsOrNone(requestedCharacterIds)
        ? runtime.resources.listCharacters(idsOrNone(requestedCharacterIds)!)
        : Promise.resolve([])
      : runtime.resources.listCharacters(),
    only
      ? idsOrNone(requestedPersonaIds)
        ? runtime.resources.listPersonas(idsOrNone(requestedPersonaIds)!)
        : Promise.resolve([])
      : runtime.resources.listPersonas(),
  ]);

  const lorebooks: LmLorebookSummary[] = [];
  const entryNodes: LmEntryNode[] = [];

  for (const rawBook of rawLorebooks) {
    const bookData = asJsonRecord(rawBook.data);
    const bookName = asString(bookData.name, "Untitled lorebook");
    const bookCategory = asString(bookData.category, "uncategorized");
    const entries = Array.isArray(rawBook.entries) ? rawBook.entries : [];
    const loaded = requestedLorebookIds == null || requestedLorebookIds.has(rawBook.id);

    lorebooks.push({
      id: rawBook.id,
      name: bookName,
      description: asString(bookData.description),
      category: bookCategory,
      enabled: bookData.enabled !== false,
      entryCount: entries.length,
      tokenBudget: typeof bookData.tokenBudget === "number" && bookData.tokenBudget > 0 ? bookData.tokenBudget : null,
      imagePath: asString(bookData.imagePath).trim() || null,
      imageCrop: bookData.imageCrop ?? null,
      characterIds: uniqueNonEmpty(bookData.characterId, bookData.characterIds),
      personaIds: uniqueNonEmpty(bookData.personaId, bookData.personaIds),
      loaded,
      vectorsOff: bookData.excludeFromVectorization === true,
    });

    if (!loaded) continue;

    for (const rawEntry of entries) {
      const entry = asJsonRecord(rawEntry);
      const id = asString(entry.id).trim();
      if (!id) continue;
      if (options.vectorSources) {
        const source = entryVectorSource(rawBook.id, bookData, entry);
        if (source) options.vectorSources.push(source);
      }
      const tag = asString(entry.tag).trim();
      const classification = classifyEntryWithFallback(tag, bookCategory);
      entryNodes.push({
        nodeType: "lore",
        ref: formatEntityRef("lore", id),
        id,
        lorebookId: rawBook.id,
        lorebookName: bookName,
        lorebookCategory: bookCategory,
        name: asString(entry.name, "Untitled entry"),
        description: asString(entry.description),
        content: asString(entry.content),
        keys: asStringArray(entry.keys),
        secondaryKeys: asStringArray(entry.secondaryKeys),
        tag,
        family: classification.family,
        secondaryFamilies: classification.secondaryFamilies,
        inferredFamily: classification.inferredFamily,
        enabled: entry.enabled !== false,
        constant: entry.constant === true,
        locked: entry.locked === true,
        selective: entry.selective === true,
        selectiveLogic: parseSelectiveLogic(entry.selectiveLogic),
        useRegex: entry.useRegex === true,
        matchWholeWords: entry.matchWholeWords === true,
        caseSensitive: entry.caseSensitive === true,
        position: typeof entry.position === "number" ? entry.position : 0,
        depth: typeof entry.depth === "number" ? entry.depth : 4,
        role: entry.role === "user" || entry.role === "assistant" ? entry.role : "system",
        outletName: asString(entry.outletName),
        group: asString(entry.group),
        groupWeight: typeof entry.groupWeight === "number" ? entry.groupWeight : null,
        order: typeof entry.order === "number" ? entry.order : 100,
        characterFilterMode: parseFilterMode(entry.characterFilterMode),
        characterFilterIds: parseStringArray(entry.characterFilterIds),
        relationships: parseRelationships(entry.relationships),
      });
    }
  }

  const extraScanTextByRef = new Map<string, string>();
  const characterNodes: LmEntityNode[] = rawCharacters
    .filter((row) => requestedCharacterIds == null || requestedCharacterIds.has(row.id))
    .map((row) => {
      const fields = extractCharacterFields(row.data);
      const ref = formatEntityRef("char", row.id);
      if (fields.scanText) extraScanTextByRef.set(ref, fields.scanText);
      return {
        nodeType: "character",
        ref,
        id: row.id,
        name: fields.name,
        description: fields.description,
        aliases: fields.aliases,
        family: "character",
      };
    });

  const personaNodes: LmEntityNode[] = rawPersonas
    .filter((row) => requestedPersonaIds == null || requestedPersonaIds.has(row.id))
    .map((row) => {
      const fields = extractPersonaFields(row.data);
      const ref = formatEntityRef("persona", row.id);
      if (fields.scanText) extraScanTextByRef.set(ref, fields.scanText);
      return {
        nodeType: "persona",
        ref,
        id: row.id,
        name: fields.name,
        description: fields.description,
        aliases: fields.aliases,
        family: "character",
      };
    });

  const nodes: LmGraphNode[] = [...entryNodes, ...characterNodes, ...personaNodes];
  const nodeRefs = new Set(nodes.map((node) => node.ref));

  const explicitEdges: LmGraphEdge[] = [];
  let danglingRelationshipCount = 0;

  for (const entry of entryNodes) {
    for (const [rawTarget, relation] of Object.entries(entry.relationships)) {
      const parsed = parseEntityRef(rawTarget);
      if (!parsed || !nodeRefs.has(parsed.ref)) {
        danglingRelationshipCount += 1;
        continue;
      }
      const relationship = parseRelationshipValue(relation);
      explicitEdges.push({
        kind: "explicit",
        sourceRef: entry.ref,
        targetRef: parsed.ref,
        relation: relationship.relation ?? "needs",
        ...(relationship.needs
          ? { hasNeeds: true, needsMode: relationship.needs, needsDirection: "out" as const }
          : {}),
        ...(isImpliedMutualLink(parsed.ref, relation) ? { bidirectional: true } : {}),
      });
    }
  }

  const mentionEdges = options.skipMentions ? [] : extractMentionEdges(nodes, explicitEdges, extraScanTextByRef);

  return {
    payload: {
      lorebooks,
      nodes,
      explicitEdges,
      mentionEdges,
      danglingRelationshipCount,
    },
    scanTextByRef: extraScanTextByRef,
  };
}

function parseExpectedRevision(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new CompendiumStoreError("expectedRevision must be a whole number", 400);
  }
  return value;
}

function nodeToolInput(body: Record<string, unknown>) {
  const compendiumId = asString(body.compendiumId).trim();
  const rootRef = asString(body.rootRef).trim();
  const mode = body.mode;
  if (!compendiumId) throw new CompendiumStoreError("compendiumId is required", 400);
  if (!rootRef) throw new CompendiumStoreError("rootRef is required", 400);
  if (mode !== "weaver" && mode !== "duo" && mode !== "fill") {
    throw new CompendiumStoreError('mode must be "weaver", "duo" or "fill"', 400);
  }
  return {
    compendiumId,
    rootRef,
    mode,
    includeNeighbors: body.includeNeighbors === true,
    ...(mode === "fill" ? { fill: normalizeFillOptions(body.fill) } : {}),
    ...neighboursPerCallOf(body.neighboursPerCall),
  };
}

function neighboursPerCallOf(value: unknown): { neighboursPerCall?: number } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new CompendiumStoreError("neighboursPerCall must be a number", 400);
  return { neighboursPerCall: value };
}

/** D3a range numbers: both or neither, whole message numbers (query strings or JSON numbers). */
function messageRangeOf(from: unknown, to: unknown): { from: number; to: number } | undefined {
  if ((from === undefined || from === null) && (to === undefined || to === null)) return undefined;
  const whole = (value: unknown) =>
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/u.test(value.trim())
        ? Number(value.trim())
        : Number.NaN;
  const range = { from: whole(from), to: whole(to) };
  if (!Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to))
    throw new CompendiumStoreError("from and to must be whole message numbers", 400);
  return range;
}

function sendRouteError(reply: FastifyReply, error: unknown) {
  if (error instanceof CompendiumStoreError) {
    return reply.code(error.statusCode).send({ error: error.message });
  }
  try {
    getLorebookManagerRuntime().logger.error(error, "[lorebook-manager] Unexpected route error");
  } catch {
    // Runtime not available; nothing to log to.
  }
  return reply.code(500).send({ error: "Unexpected server error" });
}

/** Set by the server entry once claims and the contributor are registered (Capability API 1.839). */
let liveRetrievalRegistered = false;
export function setLiveRetrievalRegistered(value: boolean): void {
  liveRetrievalRegistered = value;
}

const creatingLinkedEntries = new Set<string>();

export const lorebookManagerRoutes: FastifyPluginAsync = async (app) => {
  app.post("/entries/remap-links", async (request, reply) => {
    try {
      const body = asJsonRecord(request.body);
      const oldEntryId = asString(body.oldEntryId).trim();
      const newEntryId = asString(body.newEntryId).trim();
      if (!oldEntryId || !newEntryId || oldEntryId === newEntryId) {
        throw new CompendiumStoreError("Distinct oldEntryId and newEntryId are required", 400);
      }
      const runtime = getLorebookManagerRuntime();
      if (!runtime.resources.updateLorebookEntry) {
        throw new CompendiumStoreError("Updating entries needs a newer Marinara Engine (Capability API 1.839)", 501);
      }
      const books = await runtime.resources.listLorebooks();
      const candidates: Array<{ bookId: string; id: string }> = [];
      for (const book of books) {
        for (const rawEntry of book.entries) {
          const entry = asJsonRecord(rawEntry);
          const id = asString(entry.id);
          if (!id || id === oldEntryId || id === newEntryId) continue;
          const data = entry.data === undefined ? entry : asJsonRecord(entry.data);
          const relationships = asJsonRecord(data.relationships);
          if (
            Object.keys(relationships).some((key) => {
              const ref = parseEntityRef(key);
              return ref?.kind === "lore" && ref.id === oldEntryId;
            })
          ) {
            candidates.push({ bookId: book.id, id });
          }
        }
      }
      let remapped = 0;
      let skippedLocked = 0;
      const newKey = toRelationshipKey(`lore:${newEntryId}`);
      for (const { bookId, id } of candidates) {
        // Re-read just before patching so an unrelated edit made mid-loop stays intact.
        const freshBooks = await runtime.resources.listLorebooks([bookId]);
        const freshBook = freshBooks.find((book) => book.id === bookId) ?? freshBooks[0];
        const freshRaw = freshBook?.entries.find((rawEntry) => asString(asJsonRecord(rawEntry).id) === id);
        if (!freshRaw) continue;
        const freshEntry = asJsonRecord(freshRaw);
        const freshData = freshEntry.data === undefined ? freshEntry : asJsonRecord(freshEntry.data);
        const relationships = asJsonRecord(freshData.relationships);
        const keys = Object.keys(relationships).filter((key) => {
          const ref = parseEntityRef(key);
          return ref?.kind === "lore" && ref.id === oldEntryId;
        });
        if (!keys.length) continue;
        const nextRelationships = { ...relationships };
        const hasTargetKey = Object.keys(nextRelationships).some((existingKey) => {
          const existingRef = parseEntityRef(existingKey);
          return existingRef?.kind === "lore" && existingRef.id === newEntryId;
        });
        for (const key of keys) {
          if (!hasTargetKey && !Object.hasOwn(nextRelationships, newKey)) {
            nextRelationships[newKey] = relationships[key];
          }
          delete nextRelationships[key];
        }
        try {
          const updated = await runtime.resources.updateLorebookEntry(id, { relationships: nextRelationships });
          if (updated) remapped++;
          else skippedLocked++;
        } catch (error) {
          skippedLocked++;
          runtime.logger?.warn("[lorebook-manager] Could not remap entry links for %s: %s", id, error);
        }
      }
      return { remapped, skippedLocked };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/graph", async (request) => {
    const query = request.query as { lorebookIds?: unknown; characterIds?: unknown; personaIds?: unknown } | undefined;
    return buildLorebookManagerGraphPayload({
      lorebookIds: parseLorebookIdsQuery(query?.lorebookIds),
      characterIds: parseLorebookIdsQuery(query?.characterIds),
      personaIds: parseLorebookIdsQuery(query?.personaIds),
    });
  });

  app.post("/entries", async (request, reply) => {
    try {
      const body = asJsonRecord(request.body);
      const lorebookId = asString(body.lorebookId).trim();
      const name = asString(body.name).trim();
      if (!lorebookId || !name) throw new CompendiumStoreError("lorebookId and name are required", 400);
      const runtime = getLorebookManagerRuntime();
      if (!runtime.resources.createLorebookEntry) {
        throw new CompendiumStoreError("Creating entries needs a newer Marinara Engine (Capability API 1.839)", 501);
      }
      const patch: Record<string, unknown> = {
        name,
        keys: asStringArray(body.keys),
        secondaryKeys: asStringArray(body.secondaryKeys),
        description: asString(body.description),
        content: asString(body.content),
        tag: asString(body.tag).trim(),
        enabled: body.enabled !== false,
        constant: body.constant === true,
        matchWholeWords: body.matchWholeWords === true,
        selective: body.selective === true,
      };
      if (typeof body.selectiveLogic === "string" && body.selectiveLogic.trim()) {
        patch.selectiveLogic = body.selectiveLogic.trim();
      }
      for (const key of ["position", "depth", "order", "groupWeight"] as const) {
        if (typeof body[key] === "number" && Number.isFinite(body[key])) patch[key] = body[key];
      }
      if (body.groupWeight === null) patch.groupWeight = null;
      if (body.role === "system" || body.role === "user" || body.role === "assistant") patch.role = body.role;
      for (const key of ["outletName", "group"] as const)
        if (typeof body[key] === "string") patch[key] = body[key].trim();
      const entry = await runtime.resources.createLorebookEntry(lorebookId, patch);
      return { entry };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/linked-entries", async (request, reply) => {
    try {
      const body = asJsonRecord(request.body);
      const compendiumId = asString(body.compendiumId).trim();
      const characterId = asString(body.characterId).trim();
      const personaId = asString(body.personaId).trim();
      const lorebookId = asString(body.lorebookId).trim();
      if (!compendiumId || (!characterId && !personaId) || !lorebookId)
        throw new CompendiumStoreError("compendiumId, characterId or personaId, and lorebookId are required", 400);
      const entityKind = personaId ? "persona" : "character";
      const entityId = personaId || characterId;
      const key = JSON.stringify([compendiumId, entityKind, entityId]);
      if (creatingLinkedEntries.has(key))
        throw new CompendiumStoreError("A linked lore entry for this cast member is already being created", 409);
      creatingLinkedEntries.add(key);
      try {
        const runtime = getLorebookManagerRuntime();
        const compendium = await getCompendium(runtime.persistence.documents, compendiumId);
        if (!compendium) throw new CompendiumStoreError("Compendium not found", 404);
        if (!compendium.lorebookIds.includes(lorebookId))
          throw new CompendiumStoreError("The book is not in this Compendium", 400);
        const payload = await buildLorebookManagerGraphPayload(
          {
            lorebookIds: new Set(compendium.lorebookIds),
            ...(entityKind === "character"
              ? { characterIds: new Set([entityId]) }
              : { personaIds: new Set([entityId]) }),
            onlyRequested: true,
            skipMentions: true,
          },
          runtime,
        );
        const target = payload.nodes.find((node) => node.nodeType === entityKind && node.id === entityId);
        if (!payload.lorebooks.some((book) => book.id === lorebookId))
          throw new CompendiumStoreError("Lorebook not found", 404);
        if (!target || target.nodeType !== entityKind)
          throw new CompendiumStoreError(
            entityKind === "persona" ? "Persona not found" : "Character Card not found",
            404,
          );
        if (
          payload.nodes.some(
            (node) =>
              node.nodeType === "lore" &&
              (entityKind === "persona"
                ? representedPersonaIds(node.relationships).includes(entityId)
                : representedCardIds(node.relationships).includes(entityId)),
          )
        )
          throw new CompendiumStoreError(`This ${entityKind} already has a linked lore entry in the Compendium`, 409);
        if (!runtime.resources.createLorebookEntry)
          throw new CompendiumStoreError(
            "Creating linked lore entries needs a newer Marinara Engine (Capability API 1.839)",
            501,
          );
        try {
          const entry = await runtime.resources.createLorebookEntry(lorebookId, {
            name: target.name,
            keys: [...new Set([target.name, ...target.aliases])].slice(0, 4),
            tag: "character",
            description: stubPlaceholderDescription(target.name, entityKind === "persona" ? "persona" : "card"),
            content: "",
            matchWholeWords: false,
            relationships: { [target.ref]: "represents" },
            ...(entityKind === "character" ? { characterFilterMode: "exclude", characterFilterIds: [entityId] } : {}),
          });
          return { entry };
        } catch (error) {
          throw new CompendiumStoreError(
            `The Engine refused to create the linked lore entry: ${error instanceof Error ? error.message : String(error)}`,
            502,
          );
        }
      } finally {
        creatingLinkedEntries.delete(key);
      }
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/status", async () => {
    const resources = getLorebookManagerRuntime().resources;
    const canUpdateEntries = typeof resources.updateLorebookEntry === "function";
    return {
      liveRetrieval: liveRetrievalRegistered && canUpdateEntries,
      canUpdateEntries,
    };
  });

  // Meaning match. Index now embeds every missing vector of the given books in this request.
  app.post("/semantic/index", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as { lorebookIds?: unknown };
      const lorebookIds = Array.isArray(body.lorebookIds)
        ? body.lorebookIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
      if (lorebookIds.length === 0) throw new CompendiumStoreError("Pick at least one lorebook to index", 400);
      return { status: await indexLorebooks(lorebookIds) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Simulate's meaning match: the same similarities a live turn computes, with a longer deadline (not on a turn).
  app.post("/semantic/scores", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as { lorebookIds?: unknown; queryText?: unknown };
      const lorebookIds = Array.isArray(body.lorebookIds)
        ? body.lorebookIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
      const queryText = typeof body.queryText === "string" ? body.queryText : "";
      const vectorSources: EntryVectorSource[] = [];
      if (lorebookIds.length > 0) {
        await buildLorebookManagerGraphPayload({
          lorebookIds: new Set(lorebookIds),
          onlyRequested: true,
          skipMentions: true,
          vectorSources,
        });
      }
      return await semanticScoresFor(vectorSources, queryText, { timeoutMs: 5000 });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/runs", async (_request, reply) => {
    try {
      return { chats: await listLiveRuns() };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Troubleshooting: forget every recorded turn (Activity starts empty again). Lore and settings stay.
  app.delete("/runs", async (_request, reply) => {
    try {
      return { cleared: await clearLiveRuns() };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Loresmith: Run now reads the chat's settled messages past its watermark at once (any mode, any interval).
  app.post("/loresmith/run", async (request, reply) => {
    try {
      const chatId = asJsonRecord(request.body).chatId;
      if (typeof chatId !== "string" || !chatId) throw new CompendiumStoreError("chatId is required", 400);
      const outcome = await runInBackgroundQueue(() => runLoresmith(chatId, { force: true }));
      return { status: outcome.status, run: outcome.run };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/loresmith/backfill", async (request, reply) => {
    try {
      const query = (request.query ?? {}) as { chatId?: unknown; from?: unknown; to?: unknown };
      const chatId = query.chatId;
      if (typeof chatId !== "string" || !chatId) throw new CompendiumStoreError("chatId is required", 400);
      return await getLoresmithBackfillStatus(chatId, messageRangeOf(query.from, query.to));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/loresmith/backfill", async (request, reply) => {
    try {
      const body = asJsonRecord(request.body);
      const chatId = body.chatId;
      if (typeof chatId !== "string" || !chatId) throw new CompendiumStoreError("chatId is required", 400);
      const range = messageRangeOf(body.from, body.to);
      return reply
        .code(202)
        .send({ job: range ? await startLoresmithRange(chatId, range) : startLoresmithBackfill(chatId) });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/loresmith/backfill/stop", async (request, reply) => {
    try {
      const chatId = asJsonRecord(request.body).chatId;
      if (typeof chatId !== "string" || !chatId) throw new CompendiumStoreError("chatId is required", 400);
      return { job: stopLoresmithBackfill(chatId) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Scribe & Weaver: checks one batch over a Compendium's books; pending says how many are left.
  // Tidy entries and Redo answer when their batch is done; Stop aborts the one running for that Compendium.
  const withManualScribeRun = async (
    compendiumId: string,
    run: (signal: AbortSignal) => Promise<ScribeWeaverOutcome>,
  ): Promise<ScribeWeaverOutcome | { status: "stopped"; run: null; detail: string }> => {
    if (manualScribeRuns.has(compendiumId)) {
      throw new CompendiumStoreError("Scribe & Weaver is already tidying this Compendium", 409);
    }
    const controller = new AbortController();
    manualScribeRuns.set(compendiumId, controller);
    const stopped = { status: "stopped" as const, run: null, detail: "Stopped. Nothing from this batch was saved." };
    try {
      // Still waiting behind another job: Stop answers at once, and the queued turn is skipped when it comes up.
      let started = false;
      const queued = runInBackgroundQueue(async () => {
        if (controller.signal.aborted) return null;
        started = true;
        return run(controller.signal);
      });
      const stoppedWhileQueued = new Promise<null>((resolve) =>
        controller.signal.addEventListener("abort", () => (started ? undefined : resolve(null)), { once: true }),
      );
      const outcome = await Promise.race([queued, stoppedWhileQueued]);
      if (!outcome) return stopped;
      if (!controller.signal.aborted) return outcome;
      // Stop came after the model answered and the batch was saved: say so rather than "nothing saved".
      return outcome.run ? { ...outcome, detail: "Stop came too late: this batch had already been saved." } : stopped;
    } finally {
      if (manualScribeRuns.get(compendiumId) === controller) manualScribeRuns.delete(compendiumId);
    }
  };

  app.post("/scribe/run", async (request, reply) => {
    try {
      const body = asJsonRecord(request.body);
      const compendiumId = body.compendiumId;
      if (typeof compendiumId !== "string" || !compendiumId)
        throw new CompendiumStoreError("compendiumId is required", 400);
      const force = body.force === true;
      const outcome = await withManualScribeRun(compendiumId, (signal) =>
        runScribeWeaver(compendiumId, { trigger: "manual", signal, ...(force ? { force: true } : {}) }),
      );
      if (outcome.status === "not_found") throw new CompendiumStoreError("Compendium not found", 404);
      return { status: outcome.status, run: outcome.run, detail: "detail" in outcome ? outcome.detail : null };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/scribe/stop", async (request, reply) => {
    try {
      const compendiumId = asJsonRecord(request.body).compendiumId;
      if (typeof compendiumId !== "string" || !compendiumId)
        throw new CompendiumStoreError("compendiumId is required", 400);
      const controller = manualScribeRuns.get(compendiumId);
      controller?.abort();
      return { stopped: Boolean(controller) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Redo last batch: the newest finished batch's waiting suggestions are dismissed and its entries asked again.
  app.post("/scribe/redo", async (request, reply) => {
    try {
      const compendiumId = asJsonRecord(request.body).compendiumId;
      if (typeof compendiumId !== "string" || !compendiumId)
        throw new CompendiumStoreError("compendiumId is required", 400);
      const outcome = await withManualScribeRun(compendiumId, (signal) => redoLastScribe(compendiumId, { signal }));
      if (outcome.status === "not_found") throw new CompendiumStoreError("Compendium not found", 404);
      return { status: outcome.status, run: outcome.run, detail: outcome.detail ?? null };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/scribe/reset", async (request, reply) => {
    try {
      const compendiumId = asJsonRecord(request.body).compendiumId;
      if (typeof compendiumId !== "string" || !compendiumId.trim())
        throw new CompendiumStoreError("compendiumId is required", 400);
      if (!(await getCompendium(getLorebookManagerRuntime().persistence.documents, compendiumId)))
        throw new CompendiumStoreError("Compendium not found", 404);
      if (manualScribeRuns.has(compendiumId))
        throw new CompendiumStoreError("Scribe & Weaver is tidying this Compendium; stop it first", 409);
      return await resetScribeState(compendiumId);
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/scribe/runs", async (_request, reply) => {
    try {
      return { runs: await listScribeRuns() };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // The Graph's "Not checked" marker, for the books it shows.
  app.get("/scribe/untidied", async (request, reply) => {
    try {
      const raw = (request.query as { lorebookIds?: unknown } | undefined)?.lorebookIds;
      const lorebookIds =
        typeof raw === "string"
          ? raw
              .split(",")
              .map((id) => id.trim())
              .filter(Boolean)
          : [];
      const compendiumId = asString(asJsonRecord(request.query).compendiumId).trim() || undefined;
      return { entryIds: await untidiedEntryIds(lorebookIds, compendiumId) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/scribe/pending", async (request, reply) => {
    try {
      const compendiumId = (request.query as { compendiumId?: unknown } | undefined)?.compendiumId;
      if (typeof compendiumId !== "string" || !compendiumId)
        throw new CompendiumStoreError("compendiumId is required", 400);
      return { remaining: await countUntidied(compendiumId) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Node tools: plan a selected root (and optionally its frozen one-hop neighbourhood), then run it in the queue.
  app.post("/node-tools/plan", async (request, reply) => {
    try {
      return { plan: await planNodeTool(nodeToolInput(asJsonRecord(request.body))) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/node-tools/start", async (request, reply) => {
    try {
      return { job: await startNodeToolJob(nodeToolInput(asJsonRecord(request.body))) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/node-tools/job", async (request, reply) => {
    try {
      const jobId = asString((request.query as { jobId?: unknown } | undefined)?.jobId).trim();
      if (!jobId) throw new CompendiumStoreError("jobId is required", 400);
      const job = getNodeToolJob(jobId);
      if (!job) throw new CompendiumStoreError("Node tools job not found", 404);
      return { job };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/node-tools/active", async (_request, reply) => {
    try {
      return { job: getActiveNodeToolJob() };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/node-tools/stop", async (request, reply) => {
    try {
      const jobId = asString(asJsonRecord(request.body).jobId).trim();
      if (!jobId) throw new CompendiumStoreError("jobId is required", 400);
      return { job: stopNodeToolJob(jobId) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/loresmith/runs", async (_request, reply) => {
    try {
      return { runs: await listLoresmithRuns() };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // The settings hub. Every write refreshes the live claims, whose cached Compendiums hold the resolved settings.
  app.get("/settings", async (_request, reply) => {
    try {
      return { settings: await getSettings(getLorebookManagerRuntime().persistence.documents) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.put("/settings", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as SaveSettingsInput;
      const settings = await saveSettings(getLorebookManagerRuntime().persistence.documents, {
        recall: body.recall,
        loresmith: body.loresmith,
        scribe: body.scribe,
        prompts: body.prompts,
        sheets: body.sheets,
        placement: body.placement,
        expectedRevision: parseExpectedRevision(body.expectedRevision),
      });
      await refreshLiveClaimsSafely();
      return { settings };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/settings/reset", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as { expectedRevision?: unknown };
      const settings = await resetSettings(
        getLorebookManagerRuntime().persistence.documents,
        parseExpectedRevision(body.expectedRevision),
      );
      await refreshLiveClaimsSafely();
      return { settings };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/proposals", async (request, reply) => {
    try {
      const status = (request.query as { status?: unknown } | undefined)?.status;
      const filter =
        status === "pending" || status === "applied" || status === "dismissed" || status === "undone"
          ? status
          : undefined;
      return { proposals: await listProposals(getLorebookManagerRuntime().persistence.documents, filter) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/proposals/:id/apply", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { patch?: unknown; extraLinks?: unknown; revision?: unknown };
      const revision = typeof body.revision === "number" && Number.isFinite(body.revision) ? body.revision : undefined;
      if ((body.patch !== undefined || body.extraLinks !== undefined) && revision === undefined) {
        throw new CompendiumStoreError("Edited suggestions need a finite revision", 400);
      }
      const proposal = await applyProposal(
        getLorebookManagerRuntime(),
        id,
        body.patch,
        revision,
        "manual",
        body.extraLinks,
      );
      // An applied Loresmith change is queued for Scribe & Weaver when automatic follow-up is enabled.
      void scribeAfterLoresmith(proposal);
      return { proposal };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/proposals/:id/dismiss", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return { proposal: await dismissProposal(getLorebookManagerRuntime().persistence.documents, id) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/proposals/:id/forbid", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return { proposal: await forbidProposal(getLorebookManagerRuntime().persistence.documents, id) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/compendiums/:id/forbidden", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return { names: await listForbidden(getLorebookManagerRuntime().persistence.documents, id) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/compendiums/:id/forbidden/remove", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const { name } = (request.body ?? {}) as { name?: unknown };
      if (typeof name !== "string") throw new CompendiumStoreError("A name is required", 400);
      return { names: await unforbidName(getLorebookManagerRuntime().persistence.documents, id, name) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/proposals/:id/undo", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return { proposal: await undoProposal(getLorebookManagerRuntime(), id) };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/compendiums", async (_request, reply) => {
    try {
      const compendiums = await listCompendiums(getLorebookManagerRuntime().persistence.documents);
      return { compendiums };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.post("/compendiums", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as CreateCompendiumInput;
      const compendium = await createCompendium(getLorebookManagerRuntime().persistence.documents, body);
      await refreshLiveClaimsSafely();
      return reply.code(201).send({ compendium });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.patch("/compendiums/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as UpdateCompendiumInput;
      const compendium = await updateCompendium(getLorebookManagerRuntime().persistence.documents, id, body);
      await refreshLiveClaimsSafely();
      return { compendium };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.delete("/compendiums/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const query = request.query as { expectedRevision?: unknown } | undefined;
      const revRaw = query?.expectedRevision;
      let expectedRevision: number | undefined;
      if (revRaw !== undefined && !(typeof revRaw === "string" && !revRaw.trim())) {
        expectedRevision = typeof revRaw === "string" ? Number(revRaw) : Number.NaN;
        if (!Number.isInteger(expectedRevision)) {
          throw new CompendiumStoreError("expectedRevision must be an integer", 400);
        }
      }
      await deleteCompendium(getLorebookManagerRuntime().persistence.documents, id, expectedRevision);
      await refreshLiveClaimsSafely();
      return { deleted: true };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/chats/:chatId/binding", async (request, reply) => {
    try {
      const { chatId } = request.params as { chatId: string };
      const binding = await getChatCompendiumBinding(getLorebookManagerRuntime().persistence.documents, chatId);
      return { binding };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.put("/chats/:chatId/binding", async (request, reply) => {
    try {
      const { chatId } = request.params as { chatId: string };
      const body = (request.body ?? {}) as { compendiumId?: string | null; ifCompendiumId?: string | null };
      const binding = await setChatCompendiumBinding(
        getLorebookManagerRuntime().persistence.documents,
        chatId,
        body.compendiumId ?? null,
        typeof body.ifCompendiumId === "string" ? body.ifCompendiumId : null,
      );
      await refreshLiveClaimsSafely();
      return { binding };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
};
