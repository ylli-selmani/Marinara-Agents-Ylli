import {
  planLorebookPlacement,
  normalizePlacementSettings,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/placement.js";
import assert from "node:assert/strict";
import {
  representedCardIds,
  representedPersonaIds,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/entity-ref.js";
import {
  LM_CARD_STATE_FIELDS,
  LM_SHEET_TEMPLATES,
  cardStateFields,
  normalizeSheetOverrides,
  stubSheetFields,
  stubSheetLines,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/sheets.js";
import {
  simulateLorebookRetrieval,
  estimateEntryTokens,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/retrieval.js";
import {
  buildLorebookGraph,
  drawnRadius,
  layoutGraph,
  nodeAtPoint,
  seatedStubCards,
  seatStubPositions,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/graph-model.js";
import type {
  LmEntryNode,
  LmGraphPayload,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";
import {
  provideLiveLore,
  type LiveLorebookProviderRequest,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/live-retrieval.js";
import { gateCandidates } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/stage2-gate.js";
import { scribeUserPrompt } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/scribe-weaver.js";
import { runLoresmith } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/loresmith.js";
import {
  createCompendium,
  setChatCompendiumBinding,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/compendiums-store.js";
import { listProposals } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/proposals-store.js";
import {
  refreshLiveClaims,
  resetLiveClaims,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/live-claims.js";
import {
  buildLorebookManagerGraphPayload,
  lorebookManagerRoutes,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/routes.js";
import { saveSettings } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/settings-store.js";
import {
  configureLorebookManagerRuntime,
  type LorebookManagerDocumentRecord,
  type LorebookManagerDocumentStore,
  type LorebookManagerRuntimeHost,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";

const stub: LmEntryNode = {
  nodeType: "lore",
  ref: "lore:stub",
  id: "stub",
  lorebookId: "cast",
  lorebookName: "Cast",
  lorebookCategory: "character",
  name: "Aster",
  description: "Stub",
  content:
    "Repeated card prose.\nNote: stray prose\nStatus: Wounded\nCurrently: Resting\nAge: 30\nAppearance: Tall\nRole: ",
  keys: ["Aster"],
  secondaryKeys: [],
  tag: "character",
  family: "character",
  secondaryFamilies: [],
  inferredFamily: null,
  enabled: true,
  constant: false,
  locked: false,
  characterFilterMode: "exclude",
  characterFilterIds: ["aster"],
  relationships: { "char:aster": "represents" },
};
const card = {
  nodeType: "character" as const,
  ref: "char:aster",
  id: "aster",
  name: "Aster",
  description: "Card prose",
  aliases: [],
  family: "character" as const,
};
const payload: LmGraphPayload = {
  lorebooks: [
    {
      id: "cast",
      name: "Cast",
      description: "",
      category: "character",
      enabled: true,
      loaded: true,
      entryCount: 1,
      characterIds: [],
      personaIds: [],
    },
  ],
  nodes: [stub, card],
  explicitEdges: [{ sourceRef: stub.ref, targetRef: card.ref, relation: "represents", kind: "explicit" }],
  mentionEdges: [],
  danglingRelationshipCount: 0,
};
const input = {
  queryText: "Aster repeated card prose",
  activeCharacterIds: ["aster"],
  tokenBudget: 2000,
  maxOneHop: 0,
  maxTextHits: 10,
  semanticScores: { [stub.ref]: 1 },
};
const run = (entry: LmEntryNode, activeCharacterIds = input.activeCharacterIds) =>
  simulateLorebookRetrieval({ ...payload, nodes: [entry, card] }, { ...input, activeCharacterIds });
assert.deepEqual(stubSheetLines(stub.content), ["Currently: Resting"]);
assert.deepEqual(stubSheetLines("currently: Fine\nhttps://x: y\nNote: no\nRole: "), ["currently: Fine"]);
assert.deepEqual(normalizeSheetOverrides({ cardState: [...LM_CARD_STATE_FIELDS] }), {});
assert.deepEqual(normalizeSheetOverrides({ cardState: [" Status ", "status", "Mood", "Bad: name"] }), {
  cardState: ["Status", "Mood"],
});
assert.deepEqual(normalizeSheetOverrides({ cardState: [] }), { cardState: [] });
assert.equal(
  normalizeSheetOverrides({ cardState: Array.from({ length: 25 }, (_, i) => `Field ${i}`) }).cardState?.length,
  20,
);
assert.deepEqual(cardStateFields({ cardState: [] }), []);
assert.deepEqual(stubSheetFields({ character: ["status", "Age"], cardState: ["Status", "Mood"] }), [
  "status",
  "Age",
  "Mood",
]);
assert.deepEqual(stubSheetLines("Age: 30\naffiliation: Guild\nAppearance: Tall\nCurrently: Resting\nRole: "), [
  "affiliation: Guild",
  "Currently: Resting",
]);
const customState = simulateLorebookRetrieval(payload, { ...input, cardStateFields: ["Status"] });
assert.equal(
  customState.activated[0]?.injectedContent,
  "Aster, current state:\nStatus: Wounded",
  "custom card-state fields are honored",
);
const noState = simulateLorebookRetrieval(payload, { ...input, cardStateFields: [] });
assert.equal(noState.activated.length, 0);
assert.equal(noState.suppressed[0]?.reason, "excluded_by_card");
assert.equal(
  run({ ...stub, content: "Appearance: Tall\nCurrently: Resting" }).activated[0]?.injectedContent,
  "Aster, current state:\nCurrently: Resting",
  "default card-state fields exclude Appearance",
);
assert.deepEqual(representedCardIds({ "persona:p": "represents" }), []);
const result = run(stub);
const item = result.activated[0]!;
assert.ok(item, "active stub must activate via its sheet-only branch");
assert.equal(item.tier, "card");
assert.deepEqual(
  item.reasons.map((reason) => reason.kind),
  ["card_sheet"],
  "no BM25, keyword or semantic score for a seated card sheet",
);
assert.equal(item.injectedContent, "Aster, current state:\nCurrently: Resting");
assert.equal(
  run({ ...stub, characterFilterIds: ["aster", "aster"] }).activated[0]?.injectedContent,
  item.injectedContent,
);
// A non-represents link targeting char:<id> mirrors onto that card's representing stub during retrieval.
const guildEntry: LmEntryNode = {
  ...stub,
  ref: "lore:guild",
  id: "guild",
  name: "Silver Guild",
  description: "Guild hall",
  content: "Faction hall.",
  keys: ["Silver Guild"],
  tag: "faction",
  family: "faction",
  characterFilterMode: "any",
  characterFilterIds: [],
  relationships: { "char:aster": "member_of" },
};
const mirrorSim = simulateLorebookRetrieval(
  { ...payload, nodes: [stub, guildEntry, card] },
  {
    queryText: "Visiting the Silver Guild today.",
    activeCharacterIds: [],
    tokenBudget: 2000,
    maxOneHop: 4,
    maxTextHits: 0,
    respectBookBudgets: false,
  },
);
assert.ok(
  mirrorSim.activated.some(
    (item) => item.entry.ref === stub.ref && item.reasons.some((reason) => reason.kind === "graph_1hop"),
  ),
  "member_of char:aster mirrors onto Aster's representing stub for 1-hop retrieval",
);
const sameNameCards = simulateLorebookRetrieval(
  {
    ...payload,
    nodes: [
      {
        ...stub,
        characterFilterIds: ["aster", "twin", "aster"],
        relationships: { "char:aster": "represents", "char:twin": "represents" },
      },
      card,
      { ...card, id: "twin", ref: "char:twin" },
    ],
  },
  { ...input, activeCharacterIds: ["aster", "twin"] },
);
assert.equal(sameNameCards.activated[0]?.injectedContent, item.injectedContent);
assert.equal(item.tokens, estimateEntryTokens({ name: stub.name, content: item.injectedContent! }));
assert.equal(gateCandidates(result).length, 0);
assert.equal(
  planLorebookPlacement(result.activated, normalizePlacementSettings({ headingMode: "never" })).contributions[0]
    ?.content,
  item.injectedContent,
);
for (const content of ["Status: ", "Repeated card prose.", "Note: this is not a sheet", "Age: 30\nAppearance: Tall"]) {
  const suppressed = run({ ...stub, content });
  assert.equal(suppressed.activated.length, 0);
  assert.equal(suppressed.suppressed[0]?.reason, "excluded_by_card");
}
assert.equal(
  run({ ...stub, characterFilterIds: ["aster", "other"] }, ["aster", "other"]).suppressed[0]?.reason,
  "excluded_by_card",
);
const inactive = run(stub, []);
assert.ok(inactive.activated[0]?.reasons.some((reason) => reason.kind === "keyword"));
assert.equal(inactive.activated[0]?.injectedContent, undefined);
assert.equal(
  planLorebookPlacement(inactive.activated, normalizePlacementSettings({ headingMode: "always" })).contributions[0]
    ?.content,
  `<${stub.name}>:\n${stub.content}`,
);
for (const change of [
  { enabled: false },
  { characterFilterMode: "exclude" as const, characterFilterIds: ["aster", "other"] },
]) {
  assert.equal(run({ ...stub, ...change }, ["aster", "other"]).activated.length, 0);
}
assert.equal(
  simulateLorebookRetrieval(
    { ...payload, lorebooks: payload.lorebooks.map((book) => ({ ...book, enabled: false })) },
    input,
  ).activated.length,
  0,
);
// A huge excluded stub must not alter BM25 scores of the eligible corpus.
const neighbour = {
  ...stub,
  ref: "lore:neighbour",
  id: "neighbour",
  name: "Neighbour",
  content: "violet harbour ship",
  keys: [],
  characterFilterMode: "any" as const,
  relationships: {},
};
const background = Array.from({ length: 12 }, (_, i) => ({
  ...neighbour,
  ref: `lore:background-${i}`,
  id: `background-${i}`,
  content: "remote mountain orchard",
}));
const bm25 = (nodes: LmGraphPayload["nodes"]) =>
  simulateLorebookRetrieval({ ...payload, nodes: [...nodes, ...background] }, { ...input, queryText: "violet harbour" })
    .activated.find((hit) => hit.entry.ref === neighbour.ref)
    ?.reasons.find((reason) => reason.kind === "bm25")?.score;
assert.equal(
  bm25([neighbour, card, { ...stub, content: stub.content + "\n" + "violet ".repeat(1000) }]),
  bm25([neighbour, card]),
);
assert.ok(bm25([neighbour, card])! > 0);
const ordered = simulateLorebookRetrieval(
  {
    ...payload,
    nodes: [
      stub,
      card,
      { ...neighbour, ref: "lore:constant", constant: true },
      { ...neighbour, ref: "lore:location" },
      { ...neighbour, ref: "lore:direct", keys: ["Aster"] },
    ],
  },
  { ...input, currentLocationEntryRefs: ["lore:location"] },
);
assert.deepEqual(
  ordered.activated.map((hit) => hit.tier),
  ["constant", "location", "card", "direct"],
);

const graph = buildLorebookGraph(payload, { hideOrphans: true });
const seats = seatedStubCards(graph);
assert.equal(seats.get(stub.ref), card.ref);
assert.equal(graph.edges.length, 1, "represents edge remains available to graph filters and focus");
const drawnStub = graph.nodes.find((node) => node.ref === stub.ref)!;
const drawnCard = graph.nodes.find((node) => node.ref === card.ref)!;
assert.equal(drawnRadius(drawnStub, true), drawnRadius(drawnStub) * 0.6);
assert.equal(layoutGraph(graph).positions.has(stub.ref), false);
const normalizedSeatOffset = (zoom: number) => {
  const scale = Math.min(1.3, Math.max(0.6, zoom));
  const point = seatStubPositions(graph, new Map([[card.ref, { x: 0, y: 0 }]]), scale / zoom).get(stub.ref)!;
  return (point.y * zoom) / scale;
};
assert.ok(
  Math.abs(normalizedSeatOffset(0.25) - normalizedSeatOffset(3)) < 1e-9,
  "stub seat offset must follow screen scale at both zooms",
);
for (const zoom of [0.25, 3]) {
  // A well-connected stub is large enough for its overlap to extend past the centers' midpoint.
  const overlapStub = { ...drawnStub, degree: 8 };
  const overlapGraph = { ...graph, nodes: graph.nodes.map((node) => (node.ref === stub.ref ? overlapStub : node)) };
  const screenScale = Math.min(1.3, Math.max(0.6, zoom));
  const edgeScale = screenScale / zoom;
  const cardPoint = { x: 240, y: 300 };
  const positions = seatStubPositions(
    overlapGraph,
    new Map([
      [card.ref, cardPoint],
      [stub.ref, { x: -999, y: -999 }],
    ]),
    edgeScale,
  );
  const position = positions.get(stub.ref)!;
  const offset = ((position.y - cardPoint.y) * zoom) / screenScale;
  assert.ok(Math.abs(offset + drawnRadius(drawnCard) + 1) < 1e-9);
  const radiusOf = (ref: string) => drawnRadius(ref === stub.ref ? overlapStub : drawnCard, seats.has(ref)) * edgeScale;
  // This point lies in both shapes and nearer the card: the stub still owns the overlap.
  const overlap = { x: position.x * zoom, y: (position.y + drawnRadius(overlapStub, true) * edgeScale * 0.98) * zoom };
  assert.ok(Math.hypot(overlap.x - position.x * zoom, overlap.y - position.y * zoom) < radiusOf(stub.ref) * zoom);
  assert.ok(
    Math.hypot(overlap.x - cardPoint.x * zoom, overlap.y - cardPoint.y * zoom) <
      Math.hypot(overlap.x - position.x * zoom, overlap.y - position.y * zoom),
    "overlap point must be strictly nearer the card center",
  );
  assert.equal(nodeAtPoint(positions, radiusOf, { k: zoom, x: 0, y: 0 }, overlap, 44, seats), stub.ref);
  assert.equal(
    nodeAtPoint(
      positions,
      radiusOf,
      { k: zoom, x: 0, y: 0 },
      { x: cardPoint.x * zoom, y: cardPoint.y * zoom },
      44,
      seats,
    ),
    card.ref,
  );
  const moved = seatStubPositions(graph, new Map([[card.ref, { x: 270, y: 360 }]]), edgeScale).get(stub.ref)!;
  assert.equal(moved.x - position.x, 30);
  assert.equal(moved.y - position.y, 60);
}
const fannedGraph = {
  ...graph,
  nodes: [...graph.nodes, { ...drawnStub, ref: "lore:second" }, { ...drawnStub, ref: "lore:third" }],
};
const fanned = seatStubPositions(fannedGraph, new Map([[card.ref, { x: 0, y: 0 }]]), 1);
assert.notEqual(fanned.get(stub.ref)?.x, fanned.get("lore:second")?.x);
assert.deepEqual(
  [...fanned.keys()].filter((ref) => ref !== card.ref),
  fannedGraph.nodes.filter((node) => node.nodeType === "lore").map((node) => node.ref),
);
const fanSeats = seatedStubCards(fannedGraph);
const firstFan = fanned.get(stub.ref)!;
const middleFan = fanned.get("lore:second")!;
const fanOverlap = { x: firstFan.x * 0.55 + middleFan.x * 0.45, y: firstFan.y * 0.55 + middleFan.y * 0.45 };
assert.ok(Math.hypot(fanOverlap.x - firstFan.x, fanOverlap.y - firstFan.y) < drawnRadius(drawnStub, true));
assert.ok(Math.hypot(fanOverlap.x - middleFan.x, fanOverlap.y - middleFan.y) < drawnRadius(drawnStub, true));
assert.equal(
  nodeAtPoint(fanned, () => drawnRadius(drawnStub, true), { k: 1, x: 0, y: 0 }, fanOverlap, 44, fanSeats),
  stub.ref,
  "nearest overlapping fanned stub wins",
);
const withoutCard = { ...graph, nodes: [drawnStub], edges: [] };
assert.equal(seatedStubCards(withoutCard).size, 0);
assert.ok(layoutGraph(withoutCard).positions.has(stub.ref));
const linkedGraph = {
  ...graph,
  nodes: [...graph.nodes, { ...neighbour, degree: 1 }],
  edges: [
    ...graph.edges,
    { sourceRef: stub.ref, targetRef: neighbour.ref, relation: "ally_of", kind: "explicit" as const },
  ],
};
const remappedGraph = {
  ...linkedGraph,
  nodes: linkedGraph.nodes.filter((node) => node.ref !== stub.ref),
  edges: [{ sourceRef: card.ref, targetRef: neighbour.ref, relation: "ally_of", kind: "explicit" as const }],
};
assert.deepEqual(layoutGraph(linkedGraph).positions, layoutGraph(remappedGraph).positions);
assert.ok(!scribeUserPrompt([{ ...stub, content: "" }], (ref) => ref).includes("missing sheet lines"));
assert.ok(
  !scribeUserPrompt([{ ...stub, relationships: {}, content: "" }], (ref) => ref).includes("missing sheet lines"),
);
assert.ok(
  scribeUserPrompt([{ ...stub, family: "lore", content: "Role: Resting" }], (ref) => ref).includes(
    `missing sheet lines: ${LM_SHEET_TEMPLATES.character.filter((field) => field !== "Role").join(", ")}`,
  ),
);

assert.ok(
  scribeUserPrompt([{ ...stub, content: "Role: Resting" }], (ref) => ref, new Map(), {
    cardState: ["Mood"],
  }).includes(
    `missing sheet lines: ${[...LM_SHEET_TEMPLATES.character.filter((field) => field !== "Role"), "Mood"].join(", ")}`,
  ),
);

function memoryDocuments(): LorebookManagerDocumentStore {
  const docs = new Map<string, LorebookManagerDocumentRecord>();
  return {
    async list(packageId, kind) {
      return [...docs.values()].filter((doc) => doc.packageId === packageId && doc.kind === kind);
    },
    async getById(packageId, id) {
      const doc = docs.get(id);
      return doc?.packageId === packageId ? doc : null;
    },
    async create(input) {
      const doc = { ...input, revision: 1 };
      docs.set(doc.id, doc);
      return doc;
    },
    async update(input) {
      const doc = docs.get(input.id);
      if (!doc || doc.revision !== input.expectedRevision) return null;
      const next = { ...doc, ...input, revision: doc.revision + 1 };
      docs.set(next.id, next);
      return next;
    },
    async remove(_packageId, id) {
      return docs.delete(id);
    },
  };
}
async function main() {
  const documents = memoryDocuments();
  const names = ["Aster", "Beryl", "Cedar", "Dorian", "Elowen", "Farren", "Galen", "Nerissa"];
  const cards = names.map((name) => ({
    id: name.toLowerCase(),
    data: { data: { name, nameAliases: ["Star", "Dawn", "Light", "Fourth"] } },
    comment: "",
  }));
  const books = [
    {
      id: "cast",
      data: { name: "Cast", category: "character", enabled: true },
      entries: [] as Record<string, unknown>[],
    },
    {
      id: "world",
      data: { name: "World", category: "world", enabled: true },
      entries: [] as Record<string, unknown>[],
    },
    {
      id: "off",
      data: { name: "Disabled", category: "npc", enabled: false },
      entries: [] as Record<string, unknown>[],
    },
  ];
  let sequence = 0;
  let beforeWrite: (() => Promise<void>) | undefined;
  let prompt = "";
  let creates: Array<Record<string, unknown>> = [
    { name: "Aster", category: "character", fields: [{ field: "Role", value: "Scout" }] },
    { name: "Nerissa", category: "character", fields: [{ field: "Role", value: "Scout" }] },
  ];
  const runtime: LorebookManagerRuntimeHost = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    persistence: {
      documents,
      async getChat(id) {
        return { id, characterIds: cards.map((card) => card.id), personaId: null };
      },
      async listMessages() {
        return [
          { id: "u", role: "user", content: "Aster rests.", extra: {}, createdAt: "2026-11-27T00:00:00Z" },
          { id: "a", role: "assistant", content: "Aster is healing.", extra: {}, createdAt: "2026-11-27T00:00:01Z" },
        ];
      },
    },
    resources: {
      async listCharacters(ids) {
        return cards.filter((card) => !ids || ids.includes(card.id));
      },
      async listPersonas(ids) {
        const list = [{ id: "fel", data: { name: "Fel", description: "Mage persona" }, comment: "" }];
        return ids ? list.filter((p) => ids.includes(p.id)) : list;
      },
      async listLorebooks(ids) {
        return books.filter((book) => !ids || ids.includes(book.id));
      },
      async createLorebookEntry(lorebookId, data) {
        await beforeWrite?.();
        const id = `stub-${++sequence}`;
        books.find((book) => book.id === lorebookId)!.entries.push({ ...data, id });
        return { id, lorebookId, data };
      },
    },
    languageModels: {
      async resolveForRequest() {
        return {
          connectionId: "fake",
          model: "fake",
          async chatComplete(messages) {
            prompt = messages.find((message) => message.role === "user")!.content;
            const id = /\[(c\d+)\] Aster /.exec(prompt)?.[1];
            return {
              finishReason: "stop",
              content: JSON.stringify({
                updates: [
                  {
                    id,
                    fields: [
                      { field: "Currently", value: "Healing" },
                      { field: "Age", value: "31" },
                      { field: "Appearance", value: "Tall" },
                      { field: "Mood", value: "Hopeful" },
                    ],
                  },
                ],
                creates,
              }),
            };
          },
        };
      },
    },
  };
  const release = configureLorebookManagerRuntime(runtime);
  try {
    const compendium = await createCompendium(documents, { name: "Test", lorebookIds: ["cast", "world", "off"] });
    type Reply = { code(status: number): Reply; send(body: unknown): unknown };
    type Handler = (request: { body: unknown }, reply: Reply) => Promise<unknown>;
    const posts = new Map<string, Handler>();
    const gets = new Map<string, Handler>();
    await lorebookManagerRoutes(
      {
        get(path: string, handler: Handler) {
          gets.set(path, handler);
        },
        post(path: string, handler: Handler) {
          posts.set(path, handler);
        },
        put() {},
        patch() {},
        delete() {},
      } as never,
      {},
    );
    const post = async (body: unknown, path = "/linked-entries") => {
      let status = 200;
      const reply: Reply = {
        code(value) {
          status = value;
          return this;
        },
        send(body) {
          return body;
        },
      };
      const data = await posts.get(path)!({ body }, reply);
      return { status, data };
    };
    const body = { compendiumId: compendium.id, characterId: "aster", lorebookId: "world" };
    assert.equal((await post({ ...body, compendiumId: "unknown" })).status, 404);
    assert.equal((await post({ ...body, lorebookId: "outside" })).status, 400);
    assert.equal((await post({ ...body, characterId: "missing" })).status, 404);
    const missingBook = books.pop()!;
    assert.equal((await post({ ...body, lorebookId: missingBook.id })).status, 404);
    books.push(missingBook);
    const created = await post(body);
    assert.equal(created.status, 200);
    const entry = books[1]!.entries[0]!;
    assert.deepEqual(entry, {
      id: "stub-1",
      name: "Aster",
      keys: ["Aster", "Star", "Dawn", "Light"],
      tag: "character",
      description: "Linked lore entry for the Aster card",
      content: "",
      matchWholeWords: false,
      relationships: { "char:aster": "represents" },
      characterFilterMode: "exclude",
      characterFilterIds: ["aster"],
    });
    assert.equal(
      (await post({ ...body, lorebookId: "cast" })).status,
      409,
      "duplicates checked across all Compendium books",
    );
    const writer = runtime.resources.createLorebookEntry;
    delete runtime.resources.createLorebookEntry;
    assert.equal((await post({ ...body, characterId: "beryl" })).status, 501);
    for (const message of ["content must not be empty", "storage unavailable"]) {
      runtime.resources.createLorebookEntry = async () => {
        throw new Error(message);
      };
      const refused = await post({ ...body, characterId: "beryl" });
      assert.equal(refused.status, 502);
      assert.deepEqual(refused.data, { error: `The Engine refused to create the linked lore entry: ${message}` });
    }
    runtime.resources.createLorebookEntry = writer;
    let started!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    beforeWrite = async () => {
      started();
      await pending;
    };
    const first = post({ ...body, characterId: "beryl" });
    await entered;
    assert.equal((await post({ ...body, characterId: "beryl" })).status, 409);
    finish();
    assert.equal((await first).status, 200);
    assert.equal(sequence, 2, "concurrent double-create writes exactly one entry");
    beforeWrite = undefined;
    // Five active stubs maximum, including Stage 1 card sheets, and all count toward the candidate cap.
    Object.assign(entry, { content: "Age: 30\nCurrently: Wounded" });
    for (const name of names.slice(2, 7)) await post({ ...body, characterId: name.toLowerCase() });
    books[1]!.entries.find((entry) => entry.id === "stub-6")!.content = "Currently: Ready";
    books[0]!.entries.push({
      id: "disabled-entry",
      name: "Disabled entry",
      enabled: false,
      content: "",
      relationships: { "char:aster": "represents" },
    });
    books[2]!.entries.push({
      id: "disabled-book",
      name: "Disabled book entry",
      content: "",
      relationships: { "char:aster": "represents" },
    });
    for (let index = 0; index < 30; index++)
      books[0]!.entries.push({
        id: `constant-${index}`,
        name: `Constant ${index}`,
        constant: true,
        content: "Constant lore",
      });
    await setChatCompendiumBinding(documents, "chat", compendium.id);
    await saveSettings(documents, {
      loresmith: { mode: "suggest", readBehind: 0 },
      sheets: { cardState: ["Status", "Mood"] },
    });
    await refreshLiveClaims();
    const outcome = await runLoresmith("chat", { force: true });
    assert.equal(outcome.status, "done");
    assert.equal(outcome.run?.candidateCount, 25);
    const entriesBlock = /<entries>([\s\S]*?)<\/entries>/.exec(prompt)![1]!;
    assert.equal((entriesBlock.match(/linked lore entry of the /g) ?? []).length, 5);
    assert.ok(!entriesBlock.includes("] Farren "), "sixth active card sheet cannot bypass the stub cap");
    assert.equal((entriesBlock.match(/\] Aster /g) ?? []).length, 1, "Stage 1 stub deduped");
    assert.ok(!entriesBlock.includes("Disabled entry") && !entriesBlock.includes("Disabled book entry"));
    assert.ok(prompt.includes(`c1 sheet: ${[...LM_SHEET_TEMPLATES.character, "Status", "Mood"].join(", ")}`));
    assert.ok(
      entriesBlock.includes(
        "linked lore entry of the Aster card: Aster's lore entry for when they are only mentioned; keep its sheet current, and never create a separate entry for Aster",
      ),
    );
    assert.equal(outcome.run?.updates, 1);
    assert.equal(outcome.run?.creates, 0);
    assert.deepEqual(
      outcome.run?.skipped.filter((skip) => skip.why.startsWith("card has")).map((skip) => skip.why),
      ["card has a linked lore entry", "card has no linked lore entry yet"],
    );
    const proposals = await listProposals(documents, "pending");
    const update = proposals.find((proposal) => proposal.targetEntryId === entry.id)!;
    assert.ok(update, "Loresmith update targets the active card linked entry");
    assert.deepEqual(
      update.patch.fieldEdits,
      [
        { field: "Currently", from: "Wounded", to: "Healing" },
        { field: "Age", from: "30", to: "31" },
        { field: "Appearance", from: null, to: "Tall" },
        { field: "Mood", from: null, to: "Hopeful" },
      ],
      "the stub's full character sheet and custom card-state fields can be edited",
    );
    const livePayload = await buildLorebookManagerGraphPayload({
      lorebookIds: new Set(["world"]),
      characterIds: new Set(["aster"]),
      onlyRequested: true,
    });
    const liveResult = simulateLorebookRetrieval(livePayload, input);
    assert.ok(
      planLorebookPlacement(liveResult.activated, undefined).contributions[0]?.content?.includes(
        "Aster, current state:",
      ),
    );
    const originalContent = entry.content;
    entry.content = "Appearance: Tall\nStatus: Wounded\nCurrently: Resting\nMood: Hopeful";
    const liveRequest = {
      chatId: "chat",
      chatMeta: { enableAgents: true, activeAgentIds: ["lorebook-manager"] },
      mode: "roleplay",
      previewOnly: true,
    };
    const provided = await provideLiveLore({
      characterIds: [],
      activeLorebookIds: [],
      excludedLorebookIds: [],
      scanMessages: [],
      ...liveRequest,
    });
    const cardContribution = provided.entries.find((e) => e.id?.startsWith("card-state:"));
    assert.ok(cardContribution, "active stub emits an inline card-state contribution");
    assert.equal(
      Object.hasOwn(cardContribution, "entryId"),
      false,
      "the stub's DB exclude filter must not hide inline card state",
    );
    const customLive = await provideLoreText(liveRequest);
    assert.match(customLive!, /Aster, current state:\nStatus: Wounded\nMood: Hopeful/);
    assert.doesNotMatch(customLive!, /Appearance:|Currently:/);
    await saveSettings(documents, { sheets: { cardState: [] } });
    const emptyLive = await provideLoreText(liveRequest);
    assert.ok(emptyLive, "an empty card-state list still sends the other lore");
    assert.doesNotMatch(
      emptyLive ?? "",
      /Aster, current state:/,
      "changing card-state settings invalidates turn reuse",
    );
    entry.content = originalContent;
    await saveSettings(documents, { sheets: {} });
    // Leave room after the five selected stubs so Stage 1 could otherwise re-add the sixth card sheet.
    books[0]!.entries = books[0]!.entries.filter((entry) => !entry.constant);
    await setChatCompendiumBinding(documents, "stub-cap", compendium.id);
    await refreshLiveClaims();
    const capped = await runLoresmith("stub-cap", { force: true });
    assert.equal(capped.run?.candidateCount, 5, "Stage 1 card sheets cannot bypass the five-stub cap");
    const cappedEntries = /<entries>([\s\S]*?)<\/entries>/.exec(prompt)![1]!;
    assert.ok(!cappedEntries.includes("] Farren "));
    const legitimateCreates = [
      ["Aster's Sword", "item"],
      ["Aster's Tavern", "location"],
      ["Team Aster", "faction"],
      ["Saving Aster", "event"],
      ["Aster's Mother", "character"],
    ];
    for (const [index, [name, category]] of legitimateCreates.entries()) {
      creates = [
        {
          name: name!,
          category: category!,
          fields: [
            {
              field:
                category === "event"
                  ? "Goal"
                  : category === "character"
                    ? "Role"
                    : category === "item"
                      ? "Properties"
                      : category === "location"
                        ? "Atmosphere"
                        : "Goals",
              value: "Scout",
            },
          ],
        },
      ];
      const chatId = `create-${index}`;
      await setChatCompendiumBinding(documents, chatId, compendium.id);
      await refreshLiveClaims();
      const created = await runLoresmith(chatId, { force: true });
      assert.equal(created.run?.creates, 1, `${name} must survive the active-card guard`);
      assert.ok((await listProposals(documents, "pending")).some((proposal) => proposal.entryName === name));
    }
    creates = ["  aStEr  ", "  sTaR  "].map((name) => ({
      name,
      category: "character",
      fields: [{ field: "Role", value: "Scout" }],
    }));
    await setChatCompendiumBinding(documents, "exact-card-names", compendium.id);
    await refreshLiveClaims();
    const exact = await runLoresmith("exact-card-names", { force: true });
    assert.equal(exact.run?.creates, 0);
    assert.equal(exact.run?.skipped.filter((skip) => skip.why === "card has a linked lore entry").length, 2);

    // D3 Persona linked entries: POST /linked-entries supports personaId, seats onto Persona node, injects card sheet & inherits links.
    const personaStubRes = await post({ compendiumId: compendium.id, personaId: "fel", lorebookId: "cast" });
    assert.equal(personaStubRes.status, 200);
    const felEntry = books[0]!.entries.find((e) =>
      representedPersonaIds((e.relationships ?? {}) as Record<string, string>).includes("fel"),
    );
    assert.ok(felEntry, "POST /linked-entries creates a linked entry representing persona:fel");
    assert.deepEqual(representedCardIds((felEntry!.relationships ?? {}) as Record<string, string>), []);
    assert.deepEqual(representedPersonaIds((felEntry!.relationships ?? {}) as Record<string, string>), ["fel"]);
    const felPayload = await buildLorebookManagerGraphPayload({
      lorebookIds: new Set(["cast"]),
      personaIds: new Set(["fel"]),
      onlyRequested: true,
    });
    const felGraph = buildLorebookGraph(felPayload);
    assert.equal(seatedStubCards(felGraph).get(`lore:${felEntry!.id}`), "persona:fel");
    const felNode: LmEntryNode = {
      ...(felPayload.nodes.find((n) => n.ref === `lore:${felEntry!.id}`) as LmEntryNode),
      content: "Role: Mage\nCurrently: Concentrating",
    };
    const felHouse: LmEntryNode = {
      ...stub,
      ref: "lore:house",
      id: "house",
      lorebookId: "cast",
      name: "Fel's House",
      keys: ["Fel's House"],
      secondaryKeys: ["hearth"],
      selective: true,
      selectiveLogic: "andAny",
      content: "Quiet cottage.",
      characterFilterMode: "any",
      characterFilterIds: [],
      relationships: { [felEntry!.id]: "belongs_to" },
    };
    const personaSim = simulateLorebookRetrieval(
      { ...felPayload, nodes: [...felPayload.nodes.filter((n) => n.ref !== felNode.ref), felNode, felHouse] },
      {
        queryText: "Warming hands by the hearth.",
        activeCharacterIds: [],
        activePersonaId: "fel",
        tokenBudget: 2000,
        maxOneHop: 6,
        maxTextHits: 0,
      },
    );
    const felState = personaSim.activated.find((a) => a.entry.ref === felNode.ref);
    assert.equal(felState?.tier, "card");
    assert.equal(felState?.injectedContent, "Fel, current state:\nRole: Mage\nCurrently: Concentrating");
    assert.ok(
      personaSim.activated.some((a) => a.entry.ref === felHouse.ref && a.reasons.some((r) => r.kind === "primed")),
      "active Persona stub primes linked secondary keys cleanly",
    );
    // D6.1: moving an entry repairs ID links across the entire library.
    const remap = (body: unknown) => post(body, "/entries/remap-links");
    for (const invalid of [
      undefined,
      null,
      {},
      { oldEntryId: "old" },
      { oldEntryId: 1, newEntryId: "new" },
      { oldEntryId: "old", newEntryId: " " },
      { oldEntryId: " same ", newEntryId: "same" },
    ]) {
      assert.equal((await remap(invalid)).status, 400);
    }
    assert.equal((await remap({ oldEntryId: "old", newEntryId: "new" })).status, 501);
    const remapBooks = [
      {
        id: "first",
        data: {},
        entries: [
          { id: "bare", relationships: { old: "part_of, needs", "char:old": "represents", other: "owns" } },
          { id: "prefixed", data: { relationships: { "lore:old": "needs_any" } } },
          { id: "collision", relationships: { old: "needs", "lore:old": "owns", new: "ally_of, needs_any" } },
          { id: "old", relationships: { old: "needs" } },
          { id: "new", relationships: { old: "needs" } },
          { id: "locked", relationships: { old: "part_of" } },
        ],
      },
      {
        id: "second",
        data: {},
        entries: [
          { id: "missing", relationships: { old: "owns" } },
          { id: "after-lock", relationships: { "lore:old": "part_of, needs_any" } },
          { id: "unlinked", relationships: { elsewhere: "related_to" } },
          { id: "empty" },
        ],
      },
    ];
    const writes: Array<{ id: string; relationships: unknown }> = [];
    const warnings: unknown[] = [];
    runtime.resources.listLorebooks = async (ids?: string[]) =>
      ids ? remapBooks.filter((book) => ids.includes(book.id)) : remapBooks;
    runtime.logger.warn = (...args) => {
      warnings.push(args);
    };
    runtime.resources.updateLorebookEntry = async (id, patch) => {
      if (id === "bare") {
        // Simulate a concurrent edit landing on another book before the loop reaches it.
        (remapBooks[1]!.entries[1]!.relationships as Record<string, string>).concurrent = "ally_of";
      }
      if (id === "locked") throw new Error("Entry is locked");
      if (id === "missing") return null;
      writes.push({ id, relationships: patch.relationships });
      return { id, lorebookId: "first", data: patch };
    };
    assert.deepEqual(await remap({ oldEntryId: " old ", newEntryId: " new " }), {
      status: 200,
      data: { remapped: 4, skippedLocked: 2 },
    });
    assert.deepEqual(writes, [
      { id: "bare", relationships: { "char:old": "represents", other: "owns", new: "part_of, needs" } },
      { id: "prefixed", relationships: { new: "needs_any" } },
      { id: "collision", relationships: { new: "ally_of, needs_any" } },
      { id: "after-lock", relationships: { concurrent: "ally_of", new: "part_of, needs_any" } },
    ]);
    assert.equal(warnings.length, 1);
    assert.deepEqual(
      remapBooks[0]!.entries[0]!.relationships,
      { old: "part_of, needs", "char:old": "represents", other: "owns" },
      "does not mutate resource snapshots",
    );
    const statusBody = (await gets.get("/status")!(
      { body: undefined },
      { code: () => ({}) as Reply, send: (b) => b },
    )) as { canUpdateEntries?: boolean };
    assert.equal(statusBody.canUpdateEntries, true);
  } finally {
    resetLiveClaims();
    release();
  }
  console.log("lorebook-manager-stubs.regression: all assertions passed");
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function provideLoreText(request: Partial<LiveLorebookProviderRequest>): Promise<string> {
  const result = await provideLiveLore({
    characterIds: [],
    activeLorebookIds: [],
    excludedLorebookIds: [],
    scanMessages: [],
    ...request,
  });
  return result.entries.map((entry) => entry.content ?? entry.name ?? "").join("\n\n");
}
