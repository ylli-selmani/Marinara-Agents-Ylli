/**
 * Fill entry (D3b-2): sources (card allowlist, one bound chat, linked entries, outside knowledge), the plan step's
 * all-empty stop, the card (fill flag, template order, grounding, Replace filled lines, overlay), Apply's stale guards,
 * Stop, and Re-tidy all leaving fill cards alone. A fake model host answers; no model is called for real.
 * Run: npx tsx --tsconfig tests/tsconfig.regressions.json tests/lorebook-manager-fill-entry.regression.ts
 */
import assert from "node:assert/strict";
import {
  CHAT_BINDING_DOC_KIND,
  LOREBOOK_MANAGER_PACKAGE_ID,
  createCompendium,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/compendiums-store.js";
import {
  cardSourceText,
  chatExcerpt,
  mentionMatcher,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/fill-entry.js";
import {
  getNodeToolJob,
  planNodeTool,
  startNodeToolJob,
  stopNodeToolJob,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/node-tools.js";
import {
  applyProposal,
  createProposal,
  listProposals,
  stubPlaceholderDescription,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/proposals-store.js";
import { runInBackgroundQueue } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/loresmith.js";
import {
  listScribeRuns,
  redoLastScribe,
  runScribeWeaver,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/scribe-weaver.js";
import {
  configureLorebookManagerRuntime,
  type LorebookManagerDocumentRecord,
  type LorebookManagerDocumentStore,
  type LorebookManagerMessageRecord,
  type LorebookManagerRuntimeHost,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import { saveSettings } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/settings-store.js";
import type {
  LmFillOptions,
  LmNodeToolJob,
  LmProposal,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";

function makeMemoryDocStore(): LorebookManagerDocumentStore {
  const docs = new Map<string, LorebookManagerDocumentRecord>();
  return {
    async list(packageId, kind) {
      return [...docs.values()].filter((doc) => doc.packageId === packageId && doc.kind === kind);
    },
    async getById(packageId, id) {
      const doc = docs.get(id);
      return doc && doc.packageId === packageId ? { ...doc } : null;
    },
    async create(input) {
      const record: LorebookManagerDocumentRecord = { ...input, revision: 1 };
      docs.set(record.id, record);
      return { ...record };
    },
    async update(input) {
      const existing = docs.get(input.id);
      if (!existing || existing.revision !== input.expectedRevision) return null;
      const next = { ...existing, ...input, revision: existing.revision + 1 };
      docs.set(next.id, next);
      return { ...next };
    },
    async remove(_packageId, id) {
      return docs.delete(id);
    },
  };
}

const SENTINEL = "SENTINEL-NEVER-SENT";
const entries: Array<Record<string, unknown>> = [
  {
    id: "wren",
    name: "Wren",
    keys: ["Wren"],
    description: stubPlaceholderDescription("Wren", "card"),
    content: "",
    relationships: { "char:wren": "represents", mill: "located_in" },
  },
  {
    id: "mill",
    name: "Old Mill",
    keys: ["Old Mill"],
    tag: "location",
    description: "A water mill on the river.",
    content: "Type: Mill\nRegion: Lowvale",
  },
  {
    id: "brannoc",
    name: "Brannoc",
    keys: ["Brannoc"],
    tag: "character",
    description: "A smith.",
    content: "Role: Smith\nAge: 40",
    relationships: { mill: "located_in" },
  },
  {
    id: "oath",
    name: "River Oath",
    keys: ["River Oath"],
    tag: "lore",
    description: "An old custom.",
    content: "The river remembers every oath.",
    relationships: { mill: "related_to" },
  },
  {
    id: "hermit",
    name: "Lonely Hermit",
    keys: ["Hermit"],
    tag: "character",
    description: "A recluse.",
    content: "Role: Hermit",
  },
  { id: "sealed", name: "Sealed Gate", keys: ["Sealed Gate"], locked: true, content: "Type: Gate" },
];
const books = [{ id: "vale", data: { name: "Lowvale", category: "world", enabled: true }, entries }];
const entry = (id: string) => entries.find((candidate) => candidate.id === id)!;

const v2Card = {
  spec: "chara_card_v2",
  spec_version: "2.0",
  data: {
    name: "Wren",
    description: "A young miller with auburn hair.",
    personality: "Brave and quiet",
    scenario: "Lowvale at harvest",
    system_prompt: SENTINEL,
    post_history_instructions: SENTINEL,
    creator_notes: SENTINEL,
    first_mes: SENTINEL,
    alternate_greetings: [SENTINEL],
    mes_example: SENTINEL,
    character_book: { entries: [{ content: SENTINEL }] },
    extensions: { appearance: "Freckles", backstory: "Raised at the mill", depth_prompt: { prompt: SENTINEL } },
  },
};

const message = (id: string, role: "user" | "assistant", content: string): LorebookManagerMessageRecord => ({
  id,
  role,
  content,
  extra: {},
  createdAt: `2026-12-02T10:0${id.slice(-1)}:00.000Z`,
});
const chatMessages: Record<string, LorebookManagerMessageRecord[]> = {
  c1: [
    message("m0", "user", "Bring the Wrench, please."),
    message("m1", "assistant", "Wren works at the Old Mill; she is 19 and keeps her auburn hair tied back."),
    message("m2", "user", "Where is Wren now?"),
    // Read Behind 1: the newest reply may still be swiped and is never read.
    message("m3", "assistant", "Wren walks to the river at dusk."),
  ],
  c2: [message("x1", "assistant", "Wren is a spy.")],
};

async function waitForJob(jobId: string): Promise<LmNodeToolJob> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const job = getNodeToolJob(jobId);
    if (job && job.status !== "queued" && job.status !== "running") return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${jobId}`);
}

async function main() {
  // ── Pure helpers ──
  const v2 = cardSourceText(v2Card, "char");
  assert.match(v2, /Personality: Brave and quiet/u);
  assert.match(v2, /Appearance: Freckles/u);
  assert.match(v2, /Backstory: Raised at the mill/u);
  assert.match(v2, /Scenario: Lowvale at harvest/u);
  assert.equal(v2.includes(SENTINEL), false, "system prompt, notes, greetings, examples and the card's book stay out");
  assert.equal(cardSourceText(JSON.stringify(v2Card), "char"), v2, "a card fetched by id arrives as JSON text");
  assert.equal(cardSourceText("{not json", "char"), "");
  const v1 = cardSourceText(
    { name: "Ilsa", description: "A ferrywoman.", personality: "Wry", system_prompt: SENTINEL, first_mes: SENTINEL },
    "char",
  );
  assert.equal(v1, "Name: Ilsa\nDescription: A ferrywoman.\nPersonality: Wry", "a V1 card reads its top-level fields");
  assert.equal(cardSourceText({ data: { name: "Only A Name" } }, "char"), "", "a card with only a name says nothing");
  assert.equal(
    cardSourceText({ name: "Top", description: SENTINEL, data: { name: "Inner", personality: "Kind" } }, "char"),
    "Name: Inner\nPersonality: Kind",
    "a V2 card reads only its data block",
  );
  assert.equal(
    cardSourceText({ description: SENTINEL, data: { name: "Only A Name" } }, "char"),
    "",
    "no fallback to a V2 card's top-level fields",
  );
  assert.equal(
    cardSourceText({ data: { personality: "Kind" } }, "char"),
    "Personality: Kind",
    "anything beyond a name counts, also without a name",
  );
  assert.equal(
    cardSourceText({ name: "Me", description: "The player.", appearance: "Tall", comment: SENTINEL }, "persona"),
    "Name: Me\nDescription: The player.\nAppearance: Tall",
  );
  const wrenMention = mentionMatcher(["Wren"]);
  assert.equal(wrenMention("Bring the Wrench."), false, "whole words only");
  assert.equal(wrenMention("Ask Kwren."), false, "whole words on both sides");
  assert.equal(wrenMention("Ask wren."), true, "case does not matter");
  assert.equal(mentionMatcher(["ウィレン"])("昨日ウィレンが来た"), true, "no word gaps: matched anywhere");
  assert.equal(mentionMatcher(["林"])("昨日林が来た"), true, "a one-character CJK name is a term");
  assert.equal(mentionMatcher(["A"])("A cat"), false, "a one-letter Latin term is not");
  const excerpt = chatExcerpt(chatMessages.c1!.slice(0, 3), wrenMention, 10_000);
  assert.equal(excerpt.mentionCount, 2);
  assert.match(excerpt.text, /^User: Bring the Wrench/u, "a mention brings the message before it");
  const tight = chatExcerpt(chatMessages.c1!.slice(0, 3), wrenMention, 30);
  assert.match(tight.text, /Where is Wren now\?/u, "the newest mention comes first when the budget is short");
  assert.equal(tight.text.includes("Bring the Wrench"), false);
  const oversized = chatExcerpt(
    [message("o1", "user", "Wren a"), message("o2", "assistant", "x".repeat(500)), message("o3", "user", "Wren b")],
    wrenMention,
    100,
  );
  assert.equal(
    oversized.text,
    "User: Wren a\n\nUser: Wren b",
    "an oversized neighbour is skipped, older mentions still fit",
  );

  // ── Runtime ──
  const documents = makeMemoryDocStore();
  const prompts: string[] = [];
  const systems: string[] = [];
  let fillAnswer: (prompt: string) => Record<string, unknown> = () => ({});
  let blockNext = false;
  const isFill = (system: string) => system.startsWith("You complete one roleplay lorebook entry");
  const runtime: LorebookManagerRuntimeHost = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    persistence: {
      documents,
      async listMessages(chatId) {
        return chatMessages[chatId] ?? [];
      },
      async getChat(chatId) {
        return chatId === "gone"
          ? null
          : ({
              id: chatId,
              name: chatId === "c1" ? "Harvest chat" : "Other chat",
              characterIds: [],
              personaId: null,
            } as never);
      },
    },
    languageModels: {
      async resolveForRequest() {
        return {
          connectionId: "fake",
          model: "fake-model",
          async chatComplete(chat, options) {
            const system = chat.find((item) => item.role === "system")?.content ?? "";
            const prompt = chat.find((item) => item.role === "user")?.content ?? "";
            systems.push(system);
            prompts.push(prompt);
            if (blockNext) {
              blockNext = false;
              await new Promise<void>((_resolve, reject) => {
                options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
              });
            }
            if (isFill(system)) return { content: JSON.stringify(fillAnswer(prompt)), finishReason: "stop" };
            // Scribe / Weaver (Re-tidy all): answer every entry with nothing.
            const ids = [...prompt.matchAll(/\[(e\d+)\]/gu)].map((match) => ({ id: match[1], links: [] }));
            return { content: JSON.stringify({ entries: ids }), finishReason: "stop" };
          },
        };
      },
    },
    resources: {
      async listLorebooks(ids) {
        return ids ? books.filter((book) => ids.includes(book.id)) : books;
      },
      async listCharacters(ids) {
        const all = [{ id: "wren", data: v2Card, comment: "" }];
        return ids ? all.filter((row) => ids.includes(row.id)) : all;
      },
      async listPersonas() {
        return [];
      },
      async createLorebookEntry() {
        throw new Error("Fill entry never creates an entry");
      },
      async updateLorebookEntry(entryId, patch) {
        const target = entries.find((candidate) => candidate.id === entryId);
        if (!target) return null;
        Object.assign(target, patch);
        return { id: entryId, lorebookId: "vale", data: target };
      },
    },
  };
  const release = configureLorebookManagerRuntime(runtime);
  try {
    await saveSettings(documents, { loresmith: { readBehind: 1 } });
    const compendium = await createCompendium(documents, { name: "Lowvale", lorebookIds: ["vale"] });
    const now = new Date().toISOString();
    for (const chatId of ["c1", "gone"]) {
      await documents.create({
        id: `chat_binding:${chatId}`,
        packageId: LOREBOOK_MANAGER_PACKAGE_ID,
        kind: CHAT_BINDING_DOC_KIND,
        name: chatId,
        description: "",
        data: { chatId, compendiumId: compendium.id },
        createdAt: now,
        updatedAt: now,
      });
    }
    const options = (overrides: Partial<LmFillOptions> = {}): LmFillOptions => ({
      card: false,
      chatId: null,
      model: false,
      replaceFilled: false,
      ...overrides,
    });
    const plan = (rootRef: string, fill: LmFillOptions) =>
      planNodeTool({ compendiumId: compendium.id, rootRef, mode: "fill", includeNeighbors: true, fill });
    const runJob = async (rootRef: string, fill: LmFillOptions) =>
      waitForJob(
        (await startNodeToolJob({ compendiumId: compendium.id, rootRef, mode: "fill", includeNeighbors: false, fill }))
          .id,
      );
    const pendingFor = async (entryId: string) =>
      (await listProposals(documents, "pending")).filter((proposal) => proposal.targetEntryId === entryId);

    // ── Plan step: no model call; the card resolves to its entry; sources and the sheet are reported. ──
    const wrenPlan = await plan("char:wren", options({ card: true, chatId: "c1" }));
    assert.equal(prompts.length, 0, "the plan step never calls a model");
    assert.equal(wrenPlan.rootRef, "lore:wren", "a card resolves to its linked entry");
    assert.equal(wrenPlan.includeNeighbors, false, "a fill never takes neighbours");
    assert.deepEqual(
      wrenPlan.entries.map((item) => item.id),
      ["wren"],
    );
    assert.equal(wrenPlan.estimatedCalls, 1);
    const wrenFill = wrenPlan.fill!;
    assert.equal(wrenFill.sheet, "stub");
    assert.equal(wrenFill.isStub, true);
    assert.equal(wrenFill.missingFields[0], "Aliases", "an empty stub lists its whole sheet");
    assert.deepEqual(
      wrenFill.chats.map((chat) => chat.id),
      ["c1"],
      "bound chats that still exist; a deleted chat is dropped",
    );
    const source = (key: string) => wrenFill.sources.find((item) => item.key === key)!;
    assert.equal(source("card").detail, "From Wren");
    assert.equal(
      source("chat").detail,
      "2 messages mention it in “Harvest chat”",
      "the unread newest reply is not read",
    );
    assert.equal(source("linked").detail, "1 linked entry");
    assert.equal(wrenFill.blocked, null);
    await assert.rejects(plan("lore:wren", options({ chatId: "c2" })), /isn't bound to this Compendium/u);
    await assert.rejects(plan("lore:sealed", options({ model: true })), /"Sealed Gate" is locked/u);

    // All selected sources empty: the plan says which ones, and Start refuses before any call.
    const hermitPlan = await plan("lore:hermit", options({ card: true, chatId: "c1" }));
    assert.equal(
      hermitPlan.fill!.blocked,
      "Nothing to fill from: Not linked to a card or persona; Not mentioned in “Harvest chat”; No linked entries",
    );
    assert.equal(hermitPlan.estimatedCalls, 0);
    await assert.rejects(
      startNodeToolJob({
        compendiumId: compendium.id,
        rootRef: "lore:hermit",
        mode: "fill",
        includeNeighbors: false,
        fill: options({ chatId: "c1" }),
      }),
      /Nothing to fill from/u,
    );
    assert.equal(prompts.length, 0);
    assert.equal(
      (await plan("lore:hermit", options({ model: true }))).fill!.blocked,
      null,
      "outside knowledge alone runs",
    );

    // ── Stub fill from the card and the chat: template order, grounding, placeholder summary replaced. ──
    fillAnswer = () => ({
      description: "A young miller of Lowvale.",
      fields: [
        { field: "Personality", value: "Brave and quiet" },
        { field: "Age", value: "19" },
        { field: "Role", value: "Royal spy" },
        { field: "Appearance", value: "Auburn hair, freckles" },
      ],
      addKeys: ["Wrenna", "Wren"],
    });
    const wrenJob = await runJob("char:wren", options({ card: true, chatId: "c1" }));
    assert.equal(wrenJob.status, "done", wrenJob.detail ?? "");
    assert.equal(wrenJob.proposalCount, 1);
    const fillPrompt = prompts.at(-1)!;
    assert.ok(isFill(systems.at(-1)!), "the fill prompt is used");
    assert.match(fillPrompt, /<card>\nName: Wren/u);
    assert.match(fillPrompt, /<chat>\nUser: Bring the Wrench/u);
    assert.equal(fillPrompt.includes("walks to the river"), false, "Read Behind's unread reply stays out");
    assert.match(fillPrompt, /<linked>\n- Wren located in Old Mill: A water mill on the river\./u);
    assert.match(fillPrompt, /<outside knowledge>not allowed/u);
    assert.match(fillPrompt, /description: \(none\)/u, "the stub placeholder is no summary");
    assert.equal(fillPrompt.includes(SENTINEL), false, "nothing outside the allowlist reaches the model");
    const [wrenCard] = await pendingFor("wren");
    assert.ok(wrenCard);
    assert.equal(wrenCard.fill, true);
    assert.equal(wrenCard.source, "scribe_weaver");
    assert.equal(wrenCard.status, "pending", "a fill is never applied by itself");
    assert.equal(wrenCard.chatId, null);
    assert.equal(wrenCard.reason, "Fill entry, from Wren's card, the chat “Harvest chat”, 1 linked entry");
    assert.deepEqual(wrenCard.patch.fieldEdits, [
      { field: "Age", from: null, to: "19" },
      { field: "Appearance", from: null, to: "Auburn hair, freckles" },
      { field: "Personality", from: null, to: "Brave and quiet" },
    ]);
    assert.equal(wrenCard.patch.description, "A young miller of Lowvale.");
    assert.equal(wrenCard.patch.addKeys, undefined, "a key the sources never use is left out");
    const fillRun = (await listScribeRuns())[0]!;
    assert.equal(fillRun.tool, "fill", "the run is recorded as a fill, so Redo last batch skips it");
    assert.deepEqual(
      fillRun.skipped.map((item) => `${item.name}: ${item.why}`),
      ["Role: not in the sources", "key Wrenna: not in the sources"],
    );
    const redo = await redoLastScribe(compendium.id);
    assert.deepEqual([redo.status, redo.detail], ["nothing_to_do", "No batch to redo yet"], "Redo skips fill runs");
    const applied = await applyProposal(runtime, wrenCard.id);
    assert.equal(applied.status, "applied");
    assert.equal(entry("wren").content, "Age: 19\nAppearance: Auburn hair, freckles\nPersonality: Brave and quiet");
    assert.equal(entry("wren").description, "A young miller of Lowvale.", "a fill replaces the stub placeholder");

    // The card unticked: the plan still says what it holds, but its text never reaches the model.
    const unticked = await plan("lore:wren", options({ chatId: "c1" }));
    const untickedCard = unticked.fill!.sources.find((item) => item.key === "card")!;
    assert.deepEqual([untickedCard.selected, untickedCard.detail], [false, "From Wren"]);
    fillAnswer = () => ({});
    assert.equal((await runJob("lore:wren", options({ chatId: "c1" }))).proposalCount, 0);
    assert.equal(prompts.at(-1)!.includes("<card>"), false, "an unticked card is not sent");

    // ── Replace filled lines off: a filled line is left out; a new one grounded in the links stays. ──
    fillAnswer = () => ({
      description: "A blacksmith.",
      fields: [
        { field: "Role", value: "Smith of the Old Mill" },
        { field: "Affiliation", value: "Old Mill" },
      ],
      addKeys: ["Smith"],
    });
    assert.equal((await runJob("lore:brannoc", options())).status, "done");
    const [plain] = await pendingFor("brannoc");
    assert.deepEqual(plain!.patch.fieldEdits, [{ field: "Affiliation", from: null, to: "Old Mill" }]);
    assert.equal(plain!.patch.description, undefined, "a written summary stays without Replace filled lines");
    assert.deepEqual(plain!.patch.addKeys, ["Smith"], "a key the entry's own text uses is kept");

    // ── Replace filled lines on, outside knowledge on: `from` is the stored value; the waiting line isn't repeated. ──
    const brannocPlan = await plan("lore:brannoc", options({ model: true, replaceFilled: true }));
    assert.equal(brannocPlan.fill!.waiting, 1, "the waiting card is counted");
    fillAnswer = (prompt) => {
      assert.match(prompt, /Affiliation: Old Mill/u, "waiting suggestions are laid over the text the model reads");
      assert.match(prompt, /keys: Brannoc, Smith/u, "waiting keys are laid over too");
      return {
        description: "Master smith of Lowvale.",
        fields: [
          { field: "Age", value: "41" },
          { field: "Role", value: "Master smith" },
          { field: "Affiliation", value: "Old Mill" },
          { field: "Currently", value: "Unknown" },
        ],
      };
    };
    assert.equal((await runJob("lore:brannoc", options({ model: true, replaceFilled: true }))).status, "done");
    assert.match(prompts.at(-1)!, /<outside knowledge>allowed/u);
    const replacing = (await pendingFor("brannoc")).find((proposal) => proposal.id !== plain!.id)!;
    assert.deepEqual(replacing.patch.fieldEdits, [
      { field: "Role", from: "Smith", to: "Master smith" },
      { field: "Age", from: "40", to: "41" },
    ]);
    assert.equal(replacing.patch.description, "Master smith of Lowvale.");
    assert.equal(replacing.reason, "Fill entry, from 1 linked entry, what the model knows");

    // Re-tidy all replaces ordinary Scribe cards, never a fill card: an entry with one waiting stays out of the batch
    // like any entry with a Scribe card waiting.
    const ordinary = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "vale",
      targetEntryId: "hermit",
      entryName: "Lonely Hermit",
      patch: { tag: "hermit" },
      source: "scribe_weaver",
      compendiumId: compendium.id,
    });
    const retidy = await runScribeWeaver(compendium.id, { force: true, entryIds: ["hermit", "brannoc"] });
    assert.equal(retidy.status, "done", retidy.run?.detail ?? "");
    assert.deepEqual(retidy.run?.entryIds, ["hermit"], "the entry with a fill card waiting is left out");
    const afterRetidy = new Map((await listProposals(documents)).map((proposal) => [proposal.id, proposal.status]));
    assert.equal(afterRetidy.get(ordinary.id), "dismissed", "Re-tidy all replaces the ordinary card");
    assert.equal(afterRetidy.get(plain!.id), "pending", "a fill card stays");
    assert.equal(afterRetidy.get(replacing.id), "pending", "a fill card stays");

    // A line edited by hand since the card was made is refused by name; the rest applies.
    entry("brannoc").content = "Role: Smith\nAge: 42";
    entry("brannoc").description = "A smith, edited by hand.";
    await assert.rejects(
      applyProposal(
        runtime,
        replacing.id,
        { fieldEdits: [{ field: "Role", from: "Smith", to: "Master smith" }], description: "Master smith of Lowvale." },
        replacing.revision,
      ),
      /summary changed since this suggestion was made/u,
    );
    entry("brannoc").description = "A smith.";
    await assert.rejects(applyProposal(runtime, replacing.id), /“Age” changed since this suggestion was made/u);
    const kept = await applyProposal(
      runtime,
      replacing.id,
      { fieldEdits: [{ field: "Role", from: "Smith", to: "Master smith" }], description: "Master smith of Lowvale." },
      replacing.revision,
    );
    assert.equal(kept.status, "applied");
    assert.equal(entry("brannoc").content, "Role: Master smith\nAge: 42");
    assert.equal(entry("brannoc").description, "Master smith of Lowvale.", "a fill may replace a written summary");

    // ── A free-text entry gets one rewrite, refused once the text changed. ──
    const oathPlan = await plan("lore:oath", options({ model: true }));
    assert.equal(oathPlan.fill!.sheet, "prose");
    fillAnswer = () => ({
      content: "The river remembers every oath.\nOaths sworn at the Old Mill are binding.",
      fields: [{ field: "Type", value: "Custom" }],
    });
    assert.equal((await runJob("lore:oath", options({ model: true }))).status, "done");
    const [rewrite] = await pendingFor("oath");
    assert.equal(rewrite!.patch.content, "The river remembers every oath.\nOaths sworn at the Old Mill are binding.");
    assert.equal(rewrite!.patch.fieldEdits, undefined, "a rewrite never carries line edits as well");
    assert.equal(typeof rewrite!.fillBase, "string");
    entry("oath").content = "The river remembers every oath. Even yours.";
    await assert.rejects(
      applyProposal(runtime, rewrite!.id),
      /The entry's text changed since this suggestion was made/u,
    );
    entry("oath").content = "The river remembers every oath.\r\n";
    const rewritten = await applyProposal(runtime, rewrite!.id);
    assert.equal(rewritten.status, "applied", "line endings and outer whitespace are no change");
    assert.equal(entry("oath").content, "The river remembers every oath.\nOaths sworn at the Old Mill are binding.");

    // A rewrite that drops a {{macro}} is left out and recorded.
    entry("oath").content = "{{char}} swears by the river.";
    fillAnswer = () => ({ content: "Wren swears by the river at the Old Mill." });
    const dropped = await runJob("lore:oath", options({ model: true }));
    assert.equal(dropped.proposalCount, 0);
    assert.equal(
      dropped.detail,
      "Nothing new to suggest for “River Oath”; left out text (the rewrite dropped {{char}})",
    );
    assert.deepEqual((await listScribeRuns())[0]!.skipped, [{ name: "text", why: "the rewrite dropped {{char}}" }]);

    // Nothing new: no card, and the job says so.
    fillAnswer = () => ({ fields: [{ field: "Role", value: "Master smith" }] });
    const nothing = await runJob("lore:brannoc", options({ model: true, replaceFilled: true }));
    assert.equal(nothing.status, "done");
    assert.equal(nothing.proposalCount, 0);
    assert.match(nothing.detail ?? "", /Nothing new to suggest for “Brannoc”/u);

    // Locked after planning: the job re-checks right before its call.
    entry("hermit").locked = true;
    const callsBefore = prompts.length;
    const lockedJob = await runJob("lore:hermit", options({ model: true })).catch((error: Error) => error);
    assert.ok(lockedJob instanceof Error && /is locked/u.test(lockedJob.message), "a locked entry is refused");
    assert.equal(prompts.length, callsBefore);
    entry("hermit").locked = false;

    // Stop during the call: nothing is saved.
    blockNext = true;
    const before = (await pendingFor("hermit")).length;
    const started = await startNodeToolJob({
      compendiumId: compendium.id,
      rootRef: "lore:hermit",
      mode: "fill",
      includeNeighbors: false,
      fill: options({ model: true }),
    });
    const deadline = Date.now() + 5_000;
    while (prompts.length === callsBefore && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    stopNodeToolJob(started.id);
    const stopped = await waitForJob(started.id);
    assert.equal(stopped.status, "cancelled");
    assert.equal((await pendingFor("hermit")).length, before, "a stopped fill saves nothing");

    // Locked while the job waited in the queue: refused before the call, nothing saved.
    let releaseQueue!: () => void;
    const held = runInBackgroundQueue(() => new Promise<void>((resolve) => (releaseQueue = resolve)));
    const queued = await startNodeToolJob({
      compendiumId: compendium.id,
      rootRef: "lore:hermit",
      mode: "fill",
      includeNeighbors: false,
      fill: options({ model: true }),
    });
    entry("hermit").locked = true;
    const callsQueued = prompts.length;
    releaseQueue();
    await held;
    const queuedJob = await waitForJob(queued.id);
    assert.equal(queuedJob.status, "failed");
    assert.match(queuedJob.detail ?? "", /is locked/u, "the lock is checked again right before the call");
    assert.deepEqual([queuedJob.skippedEntries, prompts.length], [1, callsQueued]);
    entry("hermit").locked = false;

    // Several waiting cards: laid over oldest first, so the newest value is what the model reads.
    for (const [region, keys] of [
      ["Upper Lowvale", []],
      ["Lower Lowvale", ["Watermill"]],
    ] as const) {
      await createProposal(documents, {
        kind: "update_entry",
        lorebookId: "vale",
        targetEntryId: "mill",
        entryName: "Old Mill",
        patch: { fieldEdits: [{ field: "Region", from: "Lowvale", to: region }], addKeys: [...keys] },
        source: "loresmith",
        compendiumId: compendium.id,
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    fillAnswer = (prompt) => {
      assert.match(prompt, /Region: Lower Lowvale/u, "the newest waiting value wins");
      assert.match(prompt, /keys: Old Mill, Watermill/u);
      return {};
    };
    assert.equal((await runJob("lore:mill", options({ model: true }))).status, "done");

    // Bound chats: the one Loresmith read last for this Compendium comes first; another Compendium's read doesn't count.
    for (const chatId of ["c3"]) {
      await documents.create({
        id: `chat_binding:${chatId}`,
        packageId: LOREBOOK_MANAGER_PACKAGE_ID,
        kind: CHAT_BINDING_DOC_KIND,
        name: chatId,
        description: "",
        data: { chatId, compendiumId: compendium.id },
        createdAt: now,
        updatedAt: now,
      });
    }
    await documents.create({
      id: "loresmith_run:test",
      packageId: LOREBOOK_MANAGER_PACKAGE_ID,
      kind: "loresmith_run",
      name: "runs",
      description: "",
      data: {
        runs: [
          { chatId: "c1", compendiumId: "compendium:other", at: "2026-12-02T12:00:00.000Z" },
          { chatId: "c3", compendiumId: compendium.id, at: "2026-12-02T11:00:00.000Z" },
        ],
      },
      createdAt: now,
      updatedAt: now,
    });
    const ordered = (await plan("lore:mill", options({ model: true }))).fill!.chats;
    assert.deepEqual(
      ordered.map((chat) => [chat.id, chat.lastReadAt]),
      [
        ["c3", "2026-12-02T11:00:00.000Z"],
        ["c1", null],
      ],
    );

    const allPending: LmProposal[] = await listProposals(documents, "pending");
    assert.ok(
      allPending.filter((proposal) => proposal.fill).every((proposal) => proposal.appliedBy === null),
      "fill cards wait for a person",
    );
  } finally {
    release();
  }
  console.log("lorebook-manager fill-entry regression: ok");
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
