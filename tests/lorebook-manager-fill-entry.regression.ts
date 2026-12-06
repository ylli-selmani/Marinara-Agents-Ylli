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
  chatMentionTerms,
  fillPatch,
  mentionFinder,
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
  fillContentHash,
  listProposals,
  stubPlaceholderDescription,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/proposals-store.js";
import { clipText } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/chat-excerpts.js";
import { normalizeFieldEdits } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/sheets.js";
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
  LmGraphNode,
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
    cardSourceText(
      { name: "Me", description: "The player.", extensions: { appearance: "Tall" }, comment: SENTINEL },
      "persona",
    ),
    "Name: Me\nDescription: The player.\nAppearance: Tall",
  );
  const mentionMatcher = (terms: string[]) => {
    const find = mentionFinder(terms);
    return (text: string) => find(text) >= 0;
  };
  const wrenMention = mentionMatcher(["Wren"]);
  const findWren = mentionFinder(["Wren"]);
  assert.equal(findWren("Ask Wren, then wren."), 4, "the first mention's position");
  assert.equal(wrenMention("Bring the Wrench."), false, "whole words only");
  assert.equal(wrenMention("Ask Kwren."), false, "whole words on both sides");
  assert.equal(wrenMention("Ask wren."), true, "case does not matter");
  assert.equal(mentionMatcher(["ウィレン"])("昨日ウィレンが来た"), true, "no word gaps: matched anywhere");
  assert.equal(mentionMatcher(["林"])("昨日林が来た"), true, "a one-character CJK name is a term");
  assert.equal(mentionMatcher(["A"])("A cat"), false, "a one-letter Latin term is not");
  // The graph's compiler with the chat's lengths (H2-5.1): two letters count here, never in the graph.
  assert.equal(mentionMatcher(["Li"])("Li came back."), true, "two letters are a chat term");
  assert.equal(wrenMention("Meet at Wren_Hall."), false, "_ joins a word, as in Stage 1 and the graph");
  assert.equal(mentionMatcher(["/wren.*/i"])("The /wren.*/i sign."), false, "a regex key is not text");
  assert.equal(mentionMatcher(["Wren", "/wren.*/i"])("Ask Wren."), true, "the other terms still count");
  // "Marla - Dwarf" is found as Marla, never as Dwarf; a head another entry is called stays out (D3b-6).
  const lore = (ref: string, name: string, keys: string[] = []) =>
    ({ nodeType: "lore", ref, name, keys }) as unknown as LmGraphNode;
  const marla = { ref: "lore:marla", name: "Marla - Dwarf", keys: ["Marla - Dwarf"] };
  assert.deepEqual(chatMentionTerms(marla, [lore("lore:marla", marla.name)]), [
    "Marla - Dwarf",
    "Marla - Dwarf",
    "Marla",
  ]);
  const north = { ref: "lore:north", name: "Great Forest - North", keys: [] };
  assert.deepEqual(
    chatMentionTerms(north, [lore("lore:forest", "Forest", ["Great Forest"])]),
    ["Great Forest - North"],
    "another entry's key",
  );
  assert.deepEqual(chatMentionTerms({ ref: "lore:wren", name: "Wren", keys: ["Wren"] }, []), ["Wren", "Wren"]);
  assert.deepEqual(chatMentionTerms({ ref: "lore:x", name: "Sally - spirit dog - pet", keys: [] }, []), [
    "Sally - spirit dog - pet",
    "Sally",
  ]);
  const excerpt = chatExcerpt(chatMessages.c1!.slice(0, 3), findWren, 10_000);
  assert.equal(excerpt.mentionCount, 2);
  assert.match(excerpt.text, /^User: Bring the Wrench/u, "a mention brings the message before it");
  const tight = chatExcerpt(chatMessages.c1!.slice(0, 3), findWren, 30);
  assert.match(tight.text, /Where is Wren now\?/u, "the newest mention comes first when the budget is short");
  assert.equal(tight.text.includes("Bring the Wrench"), false);
  const oversized = chatExcerpt(
    [message("o1", "user", "Wren a"), message("o2", "assistant", "x".repeat(500)), message("o3", "user", "Wren b")],
    findWren,
    100,
  );
  assert.equal(
    oversized.text,
    "User: Wren a\n\nUser: Wren b",
    "an oversized neighbour is skipped, older mentions still fit",
  );
  // A mention past the message cut (H2-5.8): only the first 4,000 characters were searched, so a long reply that names
  // Wren late was never read. Now the whole message is searched and the excerpt is the text around the mention.
  const late = chatExcerpt(
    [message("l1", "assistant", "x ".repeat(2_250) + "Wren waits by the gate. " + "y ".repeat(1_000))],
    findWren,
  );
  assert.equal(late.mentionCount, 1, "a mention past 4,000 characters counts");
  assert.match(late.text, /^Assistant: …(?:x )+Wren waits by the gate. (?:y )+y?…$/u, "the text around it is shown");
  assert.ok(late.text.length <= "Assistant: ".length + 4_000, "within the message's share");
  assert.equal(clipText("🙂".repeat(10), 7, 14), "…🙂🙂…", "a window never splits an emoji at either end");
  assert.equal(clipText("abcdefghij", 6, 2), "abcdef", "a mention in the first half keeps the start");
  assert.equal(clipText("abcdefghij", 6, 9), "…fghij", "a mention at the end keeps the end");

  // What Fill checks against its sources (H2-5.8; architecture.md, "Which writer checks what"): sheet lines and keys,
  // against the entry and every source it was given, not only the entry; never the summary or a free-text rewrite. With
  // outside knowledge allowed there is nothing to check against, and only a placeholder answer is refused.
  const sheetSubject = {
    name: "Wren",
    content: "Role: \nHome: ",
    description: "",
    keys: ["Wren"],
    template: ["Role", "Home"],
  };
  const fillOf = (answer: Record<string, unknown>, groundText: string | null, subject = sheetSubject) =>
    fillPatch({
      subject,
      storedContent: subject.content,
      storedDescription: "",
      answer,
      replaceFilled: false,
      groundText,
    });
  const whySkipped = (result: ReturnType<typeof fillPatch>) =>
    result.skipped.map((item) => `${item.name}: ${item.why}`);
  const checked = fillOf(
    {
      summary: "A smith the ballads forgot.",
      fields: [
        { field: "Role", value: "Oakvale smith" },
        { field: "Home", value: "Mars" },
      ],
      addKeys: ["Oakvale smith", "Comet"],
    },
    "Wren\nRole: \nHome: \nUser: Wren is the Oakvale smith.",
  );
  assert.deepEqual(
    normalizeFieldEdits(checked.patch.fieldEdits).map((edit) => `${edit.field}: ${edit.to}`),
    ["Role: Oakvale smith"],
    "a line only the chat source backs stands",
  );
  assert.deepEqual(checked.patch.addKeys, ["Oakvale smith"]);
  assert.equal(checked.patch.description, "A smith the ballads forgot.", "the summary isn't checked");
  assert.deepEqual(whySkipped(checked), ["Home: not in the sources", "key Comet: not in the sources"]);
  const rewrite = fillOf({ content: "Wren once sailed to Mars." }, "Wren\nWren mills grain.", {
    ...sheetSubject,
    content: "Wren mills grain.",
    template: [],
  });
  assert.equal(rewrite.patch.content, "Wren once sailed to Mars.", "a free-text rewrite isn't checked");
  const outside = fillOf(
    {
      fields: [
        { field: "Role", value: "N/A" },
        { field: "Home", value: "Mars" },
      ],
      addKeys: ["Unknown", "Comet"],
    },
    null,
  );
  assert.deepEqual(
    normalizeFieldEdits(outside.patch.fieldEdits).map((edit) => `${edit.field}: ${edit.to}`),
    ["Home: Mars"],
    "outside knowledge: an unbacked line stands",
  );
  assert.deepEqual(outside.patch.addKeys, ["Comet"]);
  assert.deepEqual(
    whySkipped(outside),
    ["Role: no real value", "key Unknown: no real value"],
    "placeholders are refused",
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
      async createLorebookEntry(lorebookId, data) {
        const id = `created${entries.length}`;
        entries.push({ id, ...data });
        return { id, lorebookId, data: { id, ...data } };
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
    assert.equal(wrenFill.missingFields[0], "Description", "an empty stub lists its whole sheet, Description first");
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
      "Nothing to fill from: Not linked to a card or persona; Not mentioned in “Harvest chat”; No linked entries; or write Instructions",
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
      summary: "A young miller of Lowvale.",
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
    assert.match(fillPrompt, /summary: \(none\)/u, "the stub placeholder is no summary");
    assert.equal(fillPrompt.includes(SENTINEL), false, "nothing outside the allowlist reaches the model");
    const [wrenCard] = await pendingFor("wren");
    assert.ok(wrenCard);
    assert.equal(wrenCard.fill, true);
    assert.equal(wrenCard.source, "scribe_weaver");
    assert.equal(wrenCard.status, "pending", "a fill is never applied by itself");
    assert.equal(wrenCard.chatId, null);
    // R1: summary lines always run, and Old Mill (pulled in by Wren's located_in) lists who else is there; Fill reads
    // what the narrator would get.
    assert.equal(
      wrenCard.reason,
      "Fill entry, from 2 references, Wren's card, the chat “Harvest chat”, 1 linked entry",
    );
    assert.match(fillPrompt, /Brannoc/u);
    assert.match(fillPrompt, /River Oath/u);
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
      summary: "A blacksmith.",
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
        summary: "Master smith of Lowvale.",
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
    assert.equal(replacing.reason, "Fill entry, from 2 references, 1 linked entry, what the model knows");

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

    // ── Create & fill (D3b-3): a new entry from the chat or the model, as one create card. ──
    chatMessages.c1!.splice(
      3,
      0,
      message("m4", "user", "The Ferry Inn by the river is run by Ilsa; it has three rooms."),
    );
    const create = (name: string, extra: Partial<NonNullable<LmFillOptions["create"]>> = {}) => ({
      lorebookId: "vale",
      name,
      tag: "location",
      keys: [] as string[],
      description: "",
      ...extra,
    });
    const createPlan = (fill: LmFillOptions) =>
      planNodeTool({ compendiumId: compendium.id, rootRef: "new", mode: "fill", includeNeighbors: false, fill });
    const createJob = async (fill: LmFillOptions) =>
      waitForJob(
        (
          await startNodeToolJob({
            compendiumId: compendium.id,
            rootRef: "new",
            mode: "fill",
            includeNeighbors: false,
            fill,
          })
        ).id,
      );
    const pendingCreates = async () =>
      (await listProposals(documents, "pending")).filter((proposal) => proposal.kind === "create_entry");

    const inn = await createPlan(options({ chatId: "c1", create: create("Ferry Inn", { keys: ["Inn"] }) }));
    assert.equal(inn.rootRef, "new");
    assert.deepEqual(inn.entries, [{ id: "", ref: "lore:", name: "Ferry Inn" }]);
    const innFill = inn.fill!;
    assert.equal(innFill.blocked, null);
    assert.equal(innFill.sheet, "sheet", "a location gets its sheet");
    const template = innFill.missingFields;
    assert.ok(template.length >= 3, "a new entry misses its whole sheet");
    assert.deepEqual(
      innFill.sources.map((item) => item.detail),
      ["A new entry has no card", "1 message mentions it in “Harvest chat”", "A new entry has no links yet", "Off"],
    );
    // The same name as an entry, a key of one, or a typed key naming one is a "Did you mean" note, never a block (D3b-4).
    const callsBeforeCreate = prompts.length;
    const oldMill = (await createPlan(options({ model: true, create: create("old mill") }))).fill!;
    assert.deepEqual([oldMill.blocked, oldMill.similar], [null, ["“Old Mill” in Lowvale"]]);
    assert.deepEqual(
      (await createPlan(options({ model: true, create: create("Mill House", { keys: ["Old Mill"] }) }))).fill!.similar,
      ["“Old Mill” in Lowvale"],
    );
    // A key counts only when it is the whole name: "Hermit" is Lonely Hermit's key, "Hermit Crab" is something else.
    assert.deepEqual((await createPlan(options({ model: true, create: create("Hermit") }))).fill!.similar, [
      "“Lonely Hermit” in Lowvale",
    ]);
    assert.deepEqual((await createPlan(options({ model: true, create: create("Hermit Crab") }))).fill!.similar, []);
    assert.deepEqual((await createPlan(options({ model: true, create: create("Wren") }))).fill!.similar, [
      "“Wren” in Lowvale",
    ]);
    await assert.rejects(
      createPlan(options({ model: true, create: create("Ferry Inn", { lorebookId: "elsewhere" }) })),
      /isn't in this Compendium/u,
    );
    await assert.rejects(
      planNodeTool({
        compendiumId: compendium.id,
        rootRef: "new",
        mode: "fill",
        includeNeighbors: false,
        fill: options(),
      }),
      /needs a name and a lorebook/u,
    );
    await assert.rejects(
      planNodeTool({ compendiumId: compendium.id, rootRef: "new", mode: "duo", includeNeighbors: false }),
      /Only Fill entry can create an entry/u,
    );
    assert.equal(
      (await createPlan(options({ create: create("Ferry Inn") }))).fill!.blocked,
      "Nothing to fill from: say what it should be in Instructions, add a reference or a draft, pick a chat that mentions it, or let the model add details",
      "no chat and no outside knowledge: nothing to fill from",
    );
    assert.equal(prompts.length, callsBeforeCreate, "plans never call the model");

    // The card: grounded lines in template order, typed keys first, the summary from the fill.
    fillAnswer = () => ({
      summary: "An inn by the river, run by Ilsa.",
      fields: [
        { field: template[2], value: "Dragons" },
        { field: template[1], value: "Ilsa" },
        { field: template[0], value: "Inn" },
      ],
      addKeys: ["Ferry Inn", "Riverside Inn"],
    });
    const innJob = await createJob(options({ chatId: "c1", create: create("Ferry Inn", { keys: ["Inn"] }) }));
    assert.equal(innJob.status, "done", innJob.detail ?? "");
    assert.equal(innJob.proposalCount, 1);
    assert.match(innJob.detail ?? "", new RegExp(`left out ${template[2]} \\(not in the sources\\)`, "u"));
    const innPrompt = prompts.at(-1)!;
    assert.match(innPrompt, /name: Ferry Inn\nsummary: \(none\)\nkeys: Ferry Inn, Inn/u);
    assert.match(innPrompt, /<chat>[\s\S]*The Ferry Inn by the river is run by Ilsa/u);
    assert.equal(/<card>|<linked>/u.test(innPrompt), false, "a new entry sends no card and no links");
    const [innCard] = await pendingCreates();
    assert.ok(innCard);
    assert.deepEqual(
      [innCard.kind, innCard.source, innCard.fill, innCard.lorebookId, innCard.entryName, innCard.targetEntryId],
      ["create_entry", "scribe_weaver", true, "vale", "Ferry Inn", null],
    );
    assert.deepEqual(innCard.patch, {
      content: `${template[0]}: Inn\n${template[1]}: Ilsa`,
      keys: ["Ferry Inn", "Inn"],
      tag: "location",
      description: "An inn by the river, run by Ilsa.",
    });
    assert.equal(innCard.reason, "Create & fill, from the chat “Harvest chat”");
    assert.deepEqual((await listScribeRuns())[0]!.entryIds, [], "no entry id until Apply");
    assert.equal(
      entries.some((item) => item.name === "Ferry Inn"),
      false,
      "nothing is written before Apply",
    );
    // A create waiting in Review is a note for a second one of the same name.
    const secondInn = (await createPlan(options({ model: true, create: create("The Ferry Inn") }))).fill!;
    assert.deepEqual([secondInn.blocked, secondInn.similar], [null, ["“Ferry Inn”, waiting in Review"]]);

    // Typed keys and summary stay as typed; nothing grounded makes no card.
    fillAnswer = () => ({ summary: "Something else.", fields: [{ field: template[0], value: "Cave" }] });
    await createJob(
      options({ model: true, create: create("Smugglers Cave", { keys: ["Cave"], description: "Typed summary." }) }),
    );
    const cave = (await pendingCreates()).find((proposal) => proposal.entryName === "Smugglers Cave")!;
    assert.deepEqual([cave.patch.description, cave.patch.keys], ["Typed summary.", ["Smugglers Cave", "Cave"]]);
    assert.equal(cave.reason, "Create & fill, from what the model knows");
    fillAnswer = () => ({ fields: [{ field: template[0], value: "Unknown" }] });
    const empty = await createJob(options({ model: true, create: create("Hidden Grotto") }));
    assert.deepEqual([empty.status, empty.proposalCount], ["done", 0]);
    assert.match(empty.detail ?? "", /^Nothing to write for “Hidden Grotto” from the sources; no card made/u);

    // A same-name create waiting in Review no longer stops a run.
    await createProposal(documents, {
      kind: "create_entry",
      lorebookId: "vale",
      entryName: "Bell Tower",
      patch: { content: "Type: Tower", keys: ["Bell Tower"] },
      source: "loresmith",
      compendiumId: compendium.id,
    });
    const callsBell = prompts.length;
    const bellJob = await createJob(options({ model: true, create: create("Bell Tower") }));
    assert.deepEqual([bellJob.status, prompts.length], ["done", callsBell + 1]);

    // Free text: one rewrite as the content; a key the fill adds joins the typed ones.
    fillAnswer = () => ({ content: "Crossing costs three coppers; Ilsa keeps the purse.", addKeys: ["Toll"] });
    const toll = await createJob(options({ model: true, create: create("Ferry Toll", { tag: "lore" }) }));
    assert.equal(toll.proposalCount, 1, toll.detail ?? "");
    const tollCard = (await pendingCreates()).find((proposal) => proposal.entryName === "Ferry Toll")!;
    assert.deepEqual(tollCard.patch, {
      content: "Crossing costs three coppers; Ilsa keeps the purse.",
      keys: ["Ferry Toll", "Toll"],
      tag: "lore",
    });
    // A waiting create named by a typed key is a note too.
    assert.deepEqual(
      (await createPlan(options({ model: true, create: create("Bridge Fee", { keys: ["Ferry Toll"] }) }))).fill!
        .similar,
      ["“Ferry Toll”, waiting in Review"],
    );

    // An entry of the same name, or one a typed key names, marks the card a possible duplicate (Review links to it), as
    // Loresmith's creates are; a name that only holds another one ("Mill" in "Old Mill") stays a note (H2-5.3).
    fillAnswer = () => ({ fields: [{ field: template[0], value: "Watermill" }] });
    for (const [name, keys] of [
      ["old mill!", []],
      ["Grain Store", ["Old Mill"]],
      ["Mill", []],
    ] as const) {
      const job = await createJob(options({ model: true, create: create(name, { keys: [...keys] }) }));
      assert.equal(job.proposalCount, 1, job.detail ?? "");
    }
    const duplicateOf = new Map((await pendingCreates()).map((card) => [card.entryName, card.duplicateOfEntryId]));
    assert.deepEqual(
      ["old mill!", "Grain Store", "Mill", "Ferry Inn"].map((name) => duplicateOf.get(name)),
      ["mill", "mill", null, null],
    );
    // The notes list exact matches first: an entry a card will flag is always among the three shown.
    const crowd = ["Old Mill Road", "Old Mill Dam", "Old Mill Bridge"].map((name, index) => ({
      id: `crowd-${index}`,
      name,
      keys: [name],
      tag: "location",
      description: "",
      content: "Near the mill.",
    }));
    entries.unshift(...crowd);
    const crowded = (await createPlan(options({ model: true, create: create("Old Mill") }))).fill!.similar;
    entries.splice(0, crowd.length);
    assert.equal(crowded.length, 3);
    assert.match(crowded[0]!, /^“Old Mill” in /u, "the exact match comes first");

    // Apply writes the entry.
    const created = await applyProposal(runtime, innCard.id);
    assert.equal(created.status, "applied");
    const innEntry = entries.find((item) => item.name === "Ferry Inn")!;
    assert.deepEqual(
      [innEntry.content, innEntry.tag, innEntry.keys],
      [innCard.patch.content, "location", ["Ferry Inn", "Inn"]],
    );

    // ── Create & fill v2 (D3b-4): instructions, a draft, references, world lore. ──
    entries.push({
      id: "law",
      name: "Vale Law",
      keys: ["Vale Law"],
      tag: "lore",
      constant: true,
      description: "Lowvale is ruled by a council of millers.",
      content: "The council of millers rules Lowvale.",
    });
    const tommyOptions = options({
      create: create("Tommy", { tag: "character" }),
      instructions: "Tommy is Brannoc's apprentice at the Old Mill. He is 12.",
    });
    const tommy = (await createPlan(tommyOptions)).fill!;
    assert.equal(tommy.blocked, null, "instructions alone are enough");
    // R1: summary lines always run, so Old Mill (a keyword hit) brings who and what is there, as the narrator gets them.
    assert.deepEqual(tommy.references.map((reference) => [reference.ref, reference.name, reference.auto]).sort(), [
      ["lore:brannoc", "Brannoc", true],
      ["lore:mill", "Old Mill", true],
      ["lore:oath", "River Oath", true],
      ["lore:wren", "Wren", true],
    ]);
    assert.deepEqual(tommy.similar, []);
    const sheet = tommy.missingFields;
    assert.ok(sheet.length >= 3, "a character gets its sheet");
    // A removed auto reference stays out, and its summary lines with it; a picked one joins; one outside the
    // Compendium is ignored.
    const repicked = (
      await createPlan({ ...tommyOptions, skipReferences: ["lore:mill"], references: ["lore:hermit", "lore:nowhere"] })
    ).fill!;
    assert.deepEqual(
      repicked.references.map((reference) => [reference.name, reference.auto]),
      [
        ["Brannoc", true],
        ["Lonely Hermit", false],
      ],
    );

    // The run: instructions, references and world lore reach the prompt; instructions ground what they state.
    fillAnswer = () => ({
      summary: "Brannoc's young apprentice.",
      fields: [
        { field: sheet[0], value: "Apprentice" },
        { field: sheet[1], value: "12" },
        { field: sheet[2], value: "Cheerful" },
      ],
    });
    const tommyJob = await createJob(tommyOptions);
    assert.equal(tommyJob.proposalCount, 1, tommyJob.detail ?? "");
    assert.match(tommyJob.detail ?? "", new RegExp(`left out ${sheet[2]} \\(not in the sources\\)`, "u"));
    const tommyPrompt = prompts.at(-1)!;
    assert.match(
      tommyPrompt,
      /new entry: yes\ntext \(the user's draft: notes to shape, not final wording\):\n\(empty\)/u,
    );
    assert.match(
      tommyPrompt,
      /<instructions>\nTommy is Brannoc's apprentice at the Old Mill\. He is 12\.\n<\/instructions>/u,
    );
    assert.match(tommyPrompt, /<references>\n[\s\S]*- Old Mill \(location\): A water mill on the river\./u);
    assert.match(tommyPrompt, /<world>\n- Vale Law: Lowvale is ruled by a council of millers\.\n<\/world>/u);
    const tommyCard = (await pendingCreates()).find((proposal) => proposal.entryName === "Tommy")!;
    assert.equal(tommyCard.patch.content, `${sheet[0]}: Apprentice\n${sheet[1]}: 12`);
    assert.equal(tommyCard.reason, "Create & fill, from your instructions, 4 references");

    // A draft's sheet lines are kept as typed (never "left out"); the model fills the rest.
    const drafted = await createJob(
      options({
        create: create("Tomas", { tag: "character" }),
        instructions: tommyOptions.instructions,
        draft: `${sheet[1]}: 13`,
      }),
    );
    assert.equal(drafted.proposalCount, 1, drafted.detail ?? "");
    assert.equal(/already filled/u.test(drafted.detail ?? ""), false, "draft lines aren't news");
    const tomasContent = String(
      (await pendingCreates()).find((proposal) => proposal.entryName === "Tomas")!.patch.content,
    );
    assert.match(tomasContent, new RegExp(`${sheet[1]}: 13`, "u"));
    assert.match(tomasContent, new RegExp(`${sheet[0]}: Apprentice`, "u"));
    assert.equal(/: 12$/mu.test(tomasContent), false, "the draft's value wins");
    // A draft without sheet lines is read as notes; the card is the lines the model fills. Notes aren't lines: every
    // sheet line is still missing, the Description included, and a Description that echoes the notes is kept.
    assert.equal(sheet[0], "Description");
    const notedOptions = options({
      create: create("Tam", { tag: "character" }),
      draft: "Tam sweeps the Old Mill floor; he is 12 and an apprentice.",
    });
    assert.deepEqual((await createPlan(notedOptions)).fill!.missingFields, sheet);
    const noted = await createJob(notedOptions);
    assert.equal(noted.proposalCount, 1, noted.detail ?? "");
    assert.match(
      prompts.at(-1)!,
      /text \(the user's draft: notes to shape, not final wording\):\nTam sweeps the Old Mill floor/u,
    );
    assert.match(prompts.at(-1)!, new RegExp(`missing sheet lines: ${sheet.join(", ")}\n`, "u"));
    assert.equal(
      (await pendingCreates()).find((proposal) => proposal.entryName === "Tam")!.patch.content,
      `${sheet[0]}: Apprentice\n${sheet[1]}: 12`,
    );
    const tamsinNotes = "Tamsin sweeps the Old Mill floor; she is 12 and an apprentice.";
    const answerBefore = fillAnswer;
    fillAnswer = () => ({ summary: "The mill's sweeper.", fields: [{ field: sheet[0], value: tamsinNotes }] });
    const echoed = await createJob(options({ create: create("Tamsin", { tag: "character" }), draft: tamsinNotes }));
    fillAnswer = answerBefore;
    assert.equal(echoed.proposalCount, 1, echoed.detail ?? "");
    assert.equal(
      (await pendingCreates()).find((proposal) => proposal.entryName === "Tamsin")!.patch.content,
      `${sheet[0]}: ${tamsinNotes}`,
    );

    // The job names its suggestion, for the result card.
    assert.equal(tommyJob.proposalId, tommyCard.id);

    // "Fill character sheet"'s blank lines alone are no input; filled, the lines nobody filled are dropped.
    const blankSheet = sheet.map((field) => `${field}: `).join("\n");
    assert.match(
      (await createPlan(options({ create: create("Odo", { tag: "character" }), draft: blankSheet }))).fill!.blocked ??
        "",
      /^Nothing to fill from: say what it should be in Instructions/u,
    );
    fillAnswer = () => ({
      fields: [
        { field: sheet[0], value: "Apprentice" },
        { field: sheet[1], value: "12" },
      ],
    });
    const odo = await createJob(
      options({
        create: create("Odo", { tag: "character" }),
        draft: blankSheet,
        instructions: "Odo is Brannoc's apprentice. He is 12.",
      }),
    );
    assert.equal(odo.proposalCount, 1, odo.detail ?? "");
    assert.equal(
      (await pendingCreates()).find((proposal) => proposal.entryName === "Odo")!.patch.content,
      `${sheet[0]}: Apprentice\n${sheet[1]}: 12`,
    );

    // <world> is background: a value only it states is not grounded.
    fillAnswer = () => ({ fields: [{ field: sheet[0], value: "Council of millers" }] });
    const edda = await createJob(
      options({ create: create("Edda", { tag: "character" }), instructions: "Edda lives at the Old Mill." }),
    );
    assert.match(edda.detail ?? "", new RegExp(`left out ${sheet[0]} \\(not in the sources\\)`, "u"));

    // Edit mode (an existing entry): instructions are enough; a draft is only for a new entry.
    const hermitEdit = (await plan("lore:hermit", options({ instructions: "The hermit once served Brannoc." }))).fill!;
    assert.equal(hermitEdit.blocked, null);
    assert.deepEqual(
      hermitEdit.references.map((reference) => [reference.name, reference.relation, reference.relationLabels.join()]),
      [
        ["Brannoc", "mentions", ""],
        ["Old Mill", "matched", "1-hop from Brannoc"],
        // R1: the pulled mill lists who and what is there (Max per pulled parent), never Brannoc who pulled it.
        ["Wren", "matched", "summary under Old Mill"],
        ["River Oath", "matched", "summary under Old Mill"],
      ],
      "what the narrator would get for the instructions is its own group: Brannoc pulls his mill",
    );
    assert.equal(hermitEdit.references.find((reference) => reference.name === "Old Mill")!.category, "location");
    // Always-on entries are listed apart, as <world> reads them; picking one adds nothing, removing a match drops it.
    assert.deepEqual(
      hermitEdit.alwaysOn.map((reference) => [reference.name, reference.relation]),
      [["Vale Law", "always_on"]],
    );
    const hermitTrimmed = (
      await plan(
        "lore:hermit",
        options({
          instructions: "The hermit once served Brannoc.",
          references: ["lore:law"],
          skipReferences: ["lore:mill"],
        }),
      )
    ).fill!;
    assert.deepEqual(
      hermitTrimmed.references.map((reference) => reference.name),
      ["Brannoc"],
      "a picked constant is read as world only; a removed match stays out",
    );
    // An always-on entry with an id link is read once (D3b-6): as a linked reference with its relation, marked always
    // on, not again under <world>.
    entries.push({
      id: "reeve",
      name: "Reeve Hal",
      keys: ["Reeve Hal"],
      tag: "character",
      description: "The council's reeve.",
      content: "Hal enforces the council's rule.",
      relationships: { law: "member_of" },
    });
    const reeve = (await plan("lore:reeve", options({ instructions: "Hal is strict." }))).fill!;
    assert.deepEqual(reeve.alwaysOn, [], "not listed apart");
    const reeveLaw = reeve.references.find((reference) => reference.name === "Vale Law")!;
    assert.deepEqual(
      [reeveLaw.relation, reeveLaw.relationLabels, reeveLaw.alwaysOn],
      ["links_to", ["member of"], true],
    );
    fillAnswer = () => ({ fields: [{ field: "Role", value: "Reeve" }] });
    assert.equal((await runJob("lore:reeve", options({ instructions: "Hal is strict." }))).status, "done");
    const reevePrompt = prompts.at(-1)!;
    assert.match(reevePrompt, /<linked>\n- Reeve Hal member of Vale Law: Lowvale is ruled/u);
    assert.doesNotMatch(reevePrompt, /<world>/u, "its only constant is linked, so no world block");
    // R1: a relation the package doesn't know (an owns from before R1) is inert, so Fill doesn't read it either.
    const baronEntry = {
      id: "baron",
      name: "Baron Ott",
      keys: ["Baron Ott"],
      tag: "character",
      description: "A landholder.",
      content: "Ott holds land.",
      relationships: { mill: "owns", law: "member_of" },
    };
    entries.push(baronEntry);
    const baron = (await plan("lore:baron", options({ instructions: "Ott is greedy." }))).fill!;
    assert.ok(!baron.references.some((reference) => reference.ref === "lore:mill"), "an owns link is no reference");
    assert.ok(
      baron.references.some((reference) => reference.ref === "lore:law"),
      "a known relation still is",
    );
    entries.splice(entries.indexOf(baronEntry), 1);
    // Past the world lines' cap (8), an always-on entry isn't read unless picked, so it can be (D3b-6 review); a
    // disabled constant isn't always on, so it isn't marked so.
    const rules = Array.from({ length: 8 }, (_, index) => ({
      id: `rule${index + 1}`,
      name: `Rule ${index + 1}`,
      keys: [`Rule ${index + 1}`],
      tag: "lore",
      constant: true,
      description: `Lowvale rule ${index + 1}.`,
      content: `Lowvale rule ${index + 1}.`,
    }));
    const oldLaw = {
      id: "oldlaw",
      name: "Old Law",
      keys: ["Old Law"],
      tag: "lore",
      constant: true,
      enabled: false,
      description: "A repealed law.",
      content: "A repealed law.",
    };
    entries.push(...rules, oldLaw);
    const capped = (
      await plan(
        "lore:hermit",
        options({ instructions: "The hermit once served Brannoc.", references: ["lore:rule8", "lore:oldlaw"] }),
      )
    ).fill!;
    assert.deepEqual(
      capped.alwaysOn.map((reference) => reference.name),
      ["Vale Law", ...rules.slice(0, 7).map((rule) => rule.name)],
      "the world lines' cap",
    );
    assert.deepEqual(
      capped.references
        .filter((reference) => reference.relation === "picked")
        .map((reference) => [reference.name, reference.alwaysOn ?? false]),
      [
        ["Rule 8", true],
        ["Old Law", false],
      ],
    );
    entries.splice(entries.length - rules.length - 1);

    // D3b-4b: references are the graph's own neighbours. Id links both ways, with their relation, summary and category.
    const millEdit = (await plan("lore:mill", options({}))).fill!;
    const millRefs = new Map(millEdit.references.map((reference) => [reference.name, reference] as const));
    assert.deepEqual(
      ["Brannoc", "River Oath"].map((name) => {
        const reference = millRefs.get(name)!;
        return [name, reference.relation, reference.relationLabels, reference.auto];
      }),
      [
        ["Brannoc", "linked_from", ["located in"], true],
        ["River Oath", "linked_from", ["related to"], true],
      ],
    );
    const brannocEdit = (await plan("lore:brannoc", options({}))).fill!;
    const toMill = brannocEdit.references.find((reference) => reference.name === "Old Mill")!;
    assert.deepEqual(
      [toMill.relation, toMill.relationLabels, toMill.family, toMill.summary],
      ["links_to", ["located in"], "location", "A water mill on the river."],
    );
    // Removing a linked one keeps it out of the run, too.
    assert.equal(
      (await plan("lore:brannoc", options({ skipReferences: ["lore:mill"] }))).fill!.references.some(
        (reference) => reference.ref === "lore:mill",
      ),
      false,
    );
    // A new entry: entries whose text already names it come in as "mentioned by".
    entries.push({
      id: "ledger",
      name: "Mill Ledger",
      keys: ["Mill Ledger"],
      tag: "item",
      description: "Who owes what.",
      content: "Pip owes two sacks of flour.",
    });
    const pip = (await createPlan(options({ create: create("Pip", { tag: "character" }) }))).fill!;
    assert.deepEqual(
      pip.references.map((reference) => [reference.name, reference.relation]),
      [["Mill Ledger", "mentioned_by"]],
    );
    assert.equal(pip.blocked, null, "a mention is something to fill from");

    entries.push({
      id: "blank-fill",
      name: "Nora",
      keys: ["Nora"],
      tag: "character",
      description: "A guard",
      content: "Nora is 30 years old.\nAge:   \nRole: —",
    });
    fillAnswer = () => ({
      fields: [
        { field: "Age", value: "30" },
        { field: "Role", value: "Guard" },
      ],
    });
    const blankPlan = await plan("lore:blank-fill", options({ model: true }));
    assert.ok(blankPlan.fill!.missingFields.includes("Age"));
    assert.ok(blankPlan.fill!.missingFields.includes("Role"));
    assert.equal((await runJob("lore:blank-fill", options({ model: true }))).status, "done");
    assert.deepEqual((await pendingFor("blank-fill"))[0]!.patch.fieldEdits, [
      { field: "Role", from: "—", to: "Guard" },
      { field: "Age", from: "", to: "30" },
    ]);

    entries.push({
      id: "overlay-prose",
      name: "Harbor Law",
      keys: ["Harbor Law"],
      tag: "lore",
      description: "Harbor rules",
      content: "Old harbor law.",
    });
    await createProposal(
      documents,
      {
        kind: "update_entry",
        lorebookId: "vale",
        targetEntryId: "overlay-prose",
        entryName: "Harbor Law",
        source: "scribe_weaver",
        fill: true,
        patch: { content: "New harbor law.", description: "Harbor rules, waiting." },
      },
      "2026-12-01T10:00:00.000Z",
    );
    await createProposal(
      documents,
      {
        kind: "update_entry",
        lorebookId: "vale",
        targetEntryId: "overlay-prose",
        entryName: "Harbor Law",
        source: "loresmith",
        patch: { newFacts: ["No boats after dusk."] },
      },
      "2026-12-01T10:00:01.000Z",
    );
    fillAnswer = (prompt) => {
      assert.match(prompt, /New harbor law\./);
      assert.match(prompt, /No boats after dusk\./);
      assert.doesNotMatch(prompt, /Old harbor law\./);
      assert.match(prompt, /summary: Harbor rules, waiting\./u, "a waiting summary is laid over too");
      return { content: "Harbor law, rewritten.", summary: "Harbor law in short." };
    };
    const overlayJob = await runJob("lore:overlay-prose", options({ model: true, replaceFilled: true }));
    assert.equal(overlayJob.status, "done", overlayJob.detail ?? "");
    // The overlay is the prompt's view only: the card's baselines are what the entry stores (H2-5.4).
    const proseRewrite = (await pendingFor("overlay-prose")).find(
      (proposal) => proposal.patch.content === "Harbor law, rewritten.",
    )!;
    assert.equal(proseRewrite.fillBase, fillContentHash("Old harbor law."), "a rewrite's baseline is the stored text");
    assert.equal(proseRewrite.patch.description, "Harbor law in short.");
    assert.equal(proseRewrite.fillDescriptionBase, fillContentHash("Harbor rules"), "and the stored summary");
    assert.equal(proseRewrite.entryName, "Harbor Law");

    // A key waiting to be removed is shown as such and never suggested again (the 12-key limit: primitives).
    entries.push({
      id: "overlay-keys",
      name: "Salt Road",
      keys: ["Salt Road", "Toll", "Tollgate"],
      tag: "lore",
      description: "",
      content: "The salt road and its toll.",
    });
    await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "vale",
      targetEntryId: "overlay-keys",
      entryName: "Salt Road",
      source: "scribe_weaver",
      patch: { removeKeys: ["Toll", "Salt Road"], addKeys: ["Toll Bridge"] },
    });
    fillAnswer = (prompt) => {
      assert.match(prompt, /keys: Salt Road, Tollgate, Toll Bridge\n/u, "a waiting removal is laid over too");
      assert.match(prompt, /keys waiting to be removed: Toll\n/u, "never the entry's name");
      return { addKeys: ["toll", "Salt Way"] };
    };
    const keysJob = await runJob("lore:overlay-keys", options({ model: true }));
    assert.equal(keysJob.status, "done", keysJob.detail ?? "");
    const keysCard = (await pendingFor("overlay-keys")).find((proposal) => proposal.fill)!;
    assert.deepEqual(keysCard.patch.addKeys, ["Salt Way"], "a key waiting to be removed is not suggested again");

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
