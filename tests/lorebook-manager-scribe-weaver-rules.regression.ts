/**
 * Scribe & Weaver rules: a summary is required where an entry has none (an answer without one leaves the entry untidied,
 * up to two tries); Redo last batch asks again; links go to the closest rung of a ladder; part_of is a person's call;
 * a broad key can be swapped for the full name. A fake model host answers.
 * Run: npx tsx --tsconfig tests/tsconfig.regressions.json tests/lorebook-manager-scribe-weaver-rules.regression.ts
 */
import assert from "node:assert/strict";
import {
  createCompendium,
  deleteCompendium,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/compendiums-store.js";
import {
  WEAVER_SYSTEM,
  SCRIBE_SYSTEM,
  countUntidied,
  scribeUserPrompt,
  neighbourhoodBatch,
  redoLastScribe,
  runScribeWeaver,
  untidiedEntryIds,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/scribe-weaver.js";
import { resetLiveClaims } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/live-claims.js";
import {
  applyProposal,
  createProposal,
  dismissProposal,
  listProposals,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/proposals-store.js";
import {
  configureLorebookManagerRuntime,
  type LorebookManagerDocumentRecord,
  type LorebookManagerDocumentStore,
  type LorebookManagerRuntimeHost,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import type {
  LmEntryNode,
  LmGraphPayload,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";
import {
  DEFAULT_LORESMITH_SETTINGS,
  DEFAULT_SCRIBE_SETTINGS,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/settings-helpers.js";

function makeMemoryDocStore(): LorebookManagerDocumentStore {
  const docs = new Map<string, LorebookManagerDocumentRecord>();
  return {
    async list(packageId, kind) {
      return [...docs.values()].filter((d) => d.packageId === packageId && d.kind === kind);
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

const off = { matchWholeWords: false };
const books = [
  {
    id: "ninja",
    data: { name: "Ninja World", category: "world" },
    entries: [
      {
        id: "jutsu",
        name: "Jutsu",
        keys: ["Jutsu"],
        description: "Ninja techniques.",
        tag: "concept",
        content: "Jutsu are the techniques of ninja.",
        ...off,
      },
      {
        id: "ninjutsu",
        name: "Ninjutsu",
        keys: ["Ninjutsu"],
        description: "Techniques moulded from chakra.",
        tag: "concept",
        content: "Ninjutsu is one kind of Jutsu.",
        relationships: { jutsu: "is_a" },
        ...off,
      },
      {
        id: "clone",
        name: "Shadow Clone Technique",
        keys: ["Shadow"],
        description: "",
        tag: "ability",
        content: "The Shadow Clone Technique is a Ninjutsu, so a Jutsu too, and the Sharingan can copy it.",
        relationships: { ninjutsu: "is_a" },
        ...off,
      },
      {
        id: "sharingan",
        name: "Sharingan",
        keys: ["Sharingan"],
        description: "An eye.",
        tag: "ability",
        content: "The Sharingan copies techniques.",
        matchWholeWords: true,
      },
      {
        id: "step",
        name: "Shadow Step",
        keys: ["Shadow", "Shadow Step"],
        description: "A quick step.",
        tag: "ability",
        content: "A step through shade.",
        ...off,
      },
      {
        id: "rasengan",
        name: "Rasengan",
        keys: ["螺旋丸"],
        description: "A spinning sphere.",
        tag: "ability",
        content: "A sphere of chakra.",
        ...off,
      },
      {
        id: "pattern",
        name: "Pattern",
        keys: ["sha.*"],
        useRegex: true,
        description: "A regex key.",
        tag: "concept",
        content: "Pattern.",
        ...off,
      },
    ] as Array<Record<string, unknown>>,
  },
];
const entry = (id: string) => books[0]!.entries.find((item) => item.id === id)!;

type Answer = (prompt: string) => string;

async function main() {
  assert.ok(!/part_of/.test(SCRIBE_SYSTEM + WEAVER_SYSTEM), "part_of is a person's call (round 6)");
  assert.match(SCRIBE_SYSTEM, /summary: REQUIRED/, "a missing summary is required, not optional");
  assert.match(WEAVER_SYSTEM, /is_a: A kind, form or instance of/, "a form goes to is_a");
  assert.match(SCRIBE_SYSTEM, /Never remove a proper name, alias or title/, "names stay keys (round 3: Kagetsu)");
  assert.ok(!WEAVER_SYSTEM.includes("{{relations}}"), "the relations are filled in");

  // The shared-key note starts at two other entries: one namesake (two Kagetsu Clans) is no sign of a broad word.
  const node = (id: string, keys: string[]) =>
    ({
      nodeType: "lore",
      ref: `lore:${id}`,
      id,
      name: id,
      description: "",
      tag: "",
      keys,
      content: "",
      constant: false,
      relationships: {},
    }) as unknown as LmEntryNode;
  const shared = scribeUserPrompt(
    [node("Kagetsu Clan", ["Kagetsu"]), node("Team Guy", ["Team"])],
    (ref) => ref,
    new Map([
      ["kagetsu", 2],
      ["team", 4],
    ]),
  );
  assert.match(shared, /keys: Kagetsu\n/, "one namesake: no note");
  assert.match(shared, /keys: Team \(also a key of 3 other entries\)/);

  // Neighbourhood batches: the first entry in order, then what connects to the batch, then the order again.
  const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map((id) => node(id, [id]));
  const graph = {
    mentionEdges: [{ kind: "mention", sourceRef: "lore:c", targetRef: "lore:a", relation: "" }],
    explicitEdges: [{ kind: "explicit", sourceRef: "lore:a", targetRef: "lore:e", relation: "is_a" }],
  } as unknown as LmGraphPayload;
  const ids = (list: LmEntryNode[]) => list.map((item) => item.id).join("");
  assert.equal(ids(neighbourhoodBatch([a!, b!, c!, d!, e!], graph, 3, () => 0)), "ace", "connected either way");
  assert.equal(ids(neighbourhoodBatch([a!, b!, c!, d!, e!], graph, 4, () => 0)), "aceb", "then the order");
  assert.equal(
    ids(neighbourhoodBatch([a!, b!, c!, d!, e!], graph, 3, (item) => (item.id === "e" ? 1 : 0))),
    "acb",
    "a tried entry isn't pulled forward",
  );
  assert.equal(ids(neighbourhoodBatch([a!, b!], graph, 3, () => 0)), "ab");
  assert.equal(DEFAULT_SCRIBE_SETTINGS.temperature, 0.7, "the Engine agents' default temperature");
  assert.equal(DEFAULT_LORESMITH_SETTINGS.temperature, 0.7);

  const documents = makeMemoryDocStore();
  const prompts: string[] = [];
  let answer: Answer = () => '{"entries": []}';
  const runtime: LorebookManagerRuntimeHost = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    persistence: { documents },
    languageModels: {
      async resolveForRequest(request) {
        return {
          connectionId: request.connectionId ?? "default",
          model: "fake-model",
          async chatComplete(chat) {
            const prompt = chat.find((m) => m.role === "user")?.content ?? "";
            prompts.push(prompt);
            return { content: answer(prompt), finishReason: "stop" };
          },
        };
      },
    },
    resources: {
      async listLorebooks(ids) {
        return ids ? books.filter((book) => ids.includes(book.id)) : books;
      },
      async listCharacters() {
        return [];
      },
      async listPersonas() {
        return [];
      },
      async createLorebookEntry(lorebookId, data) {
        const id = `new-${String(data.name)}`;
        books[0]!.entries.push({ ...data, id });
        return { id, lorebookId, data: { ...data, id } };
      },
      async updateLorebookEntry(entryId, patch) {
        const target = books.flatMap((book) => book.entries).find((e) => e.id === entryId);
        if (!target) return null;
        Object.assign(target, patch);
        return { id: entryId, lorebookId: "ninja", data: target };
      },
    },
  };
  const release = configureLorebookManagerRuntime(runtime);
  const shortId = (prompt: string, name: string) => new RegExp(`\\[(e\\d+)\\] ${name}\\n`).exec(prompt)?.[1] ?? "e?";
  const target = (prompt: string, name: string) =>
    new RegExp(`- (t\\d+) ${name}(?: \\(|:|\\n)`).exec(prompt)?.[1] ?? "t?";
  const isLinks = (prompt: string) => prompt.includes("\ntargets:\n");
  // Every other entry has its summary and needs nothing: answered with its id alone.
  const rest = (prompt: string, ...skip: string[]) =>
    [...prompt.matchAll(/\[(e\d+)\] ([^\n]+)\n/g)].filter((m) => !skip.includes(m[2]!)).map((m) => ({ id: m[1] }));
  try {
    const compendium = await createCompendium(documents, { name: "Ninja", lorebookIds: ["ninja"] });

    // ── Run 1: no summary for the clone; a key swap; a ladder link above an existing rung; part_of refused. ──
    answer = (prompt) =>
      JSON.stringify({
        entries: [
          {
            id: shortId(prompt, "Shadow Clone Technique"),
            removeKeys: ["Shadow"],
            addKeys: ["Shadow Clone Technique"],
            links: [
              { from: shortId(prompt, "Shadow Clone Technique"), to: target(prompt, "Jutsu"), relation: "is_a" },
              { from: shortId(prompt, "Shadow Clone Technique"), to: target(prompt, "Sharingan"), relation: "part_of" },
            ],
          },
          { id: shortId(prompt, "Sharingan"), removeKeys: ["Sharingan"] },
          { id: shortId(prompt, "Rasengan"), removeKeys: ["螺旋丸"] },
          ...rest(prompt, "Shadow Clone Technique", "Sharingan", "Rasengan"),
        ],
      });
    const first = await runScribeWeaver(compendium.id);
    assert.equal(first.status, "done");
    const prompt = prompts.filter((p) => !isLinks(p)).at(-1)!;
    assert.match(prompt, /keys: Shadow\n/, "one other entry sharing a key: no note");
    assert.ok(prompts.filter(isLinks).length === 1, "the clone's links have their own call");
    assert.deepEqual(first.run!.entryIds?.length, 7, "the run keeps its entries for Redo");
    const skipped = first.run!.skipped.map((item) => `${item.name}: ${item.why}`);
    assert.ok(skipped.includes("Shadow Clone Technique → Jutsu: already under Ninjutsu"), skipped.join(" | "));
    assert.ok(
      skipped.some((line) => line.includes('unknown relation "part_of"')),
      "part_of is refused",
    );
    assert.ok(skipped.includes("Shadow Clone Technique: no summary; asked again next run"));
    let pending = await listProposals(documents, "pending");
    const clone = pending.find((proposal) => proposal.targetEntryId === "clone")!;
    assert.deepEqual(
      clone.patch,
      { addKeys: ["Shadow Clone Technique"], removeKeys: ["Shadow"] },
      "the swap may replace the only key; no ladder or part_of link",
    );
    assert.ok(!pending.some((proposal) => proposal.targetEntryId === "sharingan"), "never the own name");
    assert.ok(!pending.some((proposal) => proposal.targetEntryId === "rasengan"), "the last key stays without a swap");

    // Whole words auto-suggestion is removed: Tidy entries emits zero update_book cards even when matchWholeWords is false.
    assert.equal(pending.filter((proposal) => proposal.kind === "update_book").length, 0);
    assert.doesNotMatch(first.run!.detail ?? "", /Whole words:/);

    // ── Dismissed, the clone comes back (no summary yet); the second try without one gives up. ──
    assert.equal(await countUntidied(compendium.id), 0, "the clone waits on its suggestion");
    await dismissProposal(documents, clone.id);
    assert.equal(await countUntidied(compendium.id), 1, "tried once without a summary: untidied");
    answer = (p) => JSON.stringify({ entries: [{ id: shortId(p, "Shadow Clone Technique") }] });
    // An edit starts the count over: the new text gets its own two tries.
    const originalContent = String(entry("clone").content);
    entry("clone").content = `${originalContent} Edited.`;
    const afterEdit = await runScribeWeaver(compendium.id);
    assert.ok(
      afterEdit.run!.skipped.some((item) => item.why === "no summary; asked again next run"),
      "an edited entry isn't given up on its first miss",
    );
    entry("clone").content = originalContent;
    const reverted = await runScribeWeaver(compendium.id);
    assert.ok(reverted.run!.skipped.some((item) => item.why === "no summary; asked again next run"));
    const second = await runScribeWeaver(compendium.id);
    assert.equal(second.run!.entryCount, 1);
    assert.ok(second.run!.skipped.some((item) => item.why === "no summary after 2 tries"));
    assert.equal(await countUntidied(compendium.id), 0, "given up after two tries");
    pending = await listProposals(documents, "pending");
    assert.equal(pending.filter((proposal) => proposal.kind === "update_book").length, 0);

    // ── Redo last batch: asks again about the clone, and this time it answers. ──
    answer = (p) =>
      JSON.stringify({
        entries: [
          {
            id: shortId(p, "Shadow Clone Technique"),
            summary: "A Ninjutsu that makes solid copies of the user.",
            removeKeys: ["Shadow"],
            addKeys: ["Shadow Clone Technique"],
          },
        ],
      });
    const redo = await redoLastScribe(compendium.id);
    assert.equal(redo.status, "done");
    assert.match(
      prompts.filter(isLinks).at(-1)!,
      /\[e1\] Shadow Clone Technique\nsummary: A Ninjutsu that makes solid copies of the user\.\n[\s\S]*- t\d+ Jutsu \(concept\): Ninja techniques\./,
      "the links call reads the new summary and each target's own",
    );
    assert.equal(redo.run!.trigger, "redo");
    assert.deepEqual(redo.run!.entryIds, ["clone"]);
    const answered = (await listProposals(documents, "pending")).find(
      (proposal) => proposal.targetEntryId === "clone",
    )!;
    await applyProposal(runtime, answered.id);
    assert.equal(entry("clone").description, "A Ninjutsu that makes solid copies of the user.");
    assert.deepEqual(entry("clone").keys, ["Shadow Clone Technique"], "Shadow swapped for the full name");
    const nothing = await redoLastScribe(compendium.id);
    assert.equal(nothing.status, "nothing_to_do");
    assert.equal(nothing.detail, "Every suggestion from the last batch was applied");

    // A pending suggestion from the batch is dismissed by Redo.
    answer = (p) => JSON.stringify({ entries: [{ id: shortId(p, "Shadow Clone Technique"), summary: "Again." }] });
    // An edit untidies the clone (its summary is gone again); Tidy entries suggests one, which waits.
    entry("clone").description = "";
    entry("clone").content = `${String(entry("clone").content)} It fades when struck.`;
    await runScribeWeaver(compendium.id);
    const waiting = (await listProposals(documents, "pending")).find((proposal) => proposal.targetEntryId === "clone")!;
    assert.equal(waiting.patch.description, "Again.");
    // A Redo whose model call fails dismisses nothing.
    answer = () => "not json";
    assert.equal((await redoLastScribe(compendium.id)).status, "failed");
    assert.equal(
      (await listProposals(documents)).find((proposal) => proposal.id === waiting.id)!.status,
      "pending",
      "a failed Redo keeps the suggestion",
    );
    answer = (p) => JSON.stringify({ entries: [{ id: shortId(p, "Shadow Clone Technique"), summary: "Third." }] });
    await redoLastScribe(compendium.id);
    const redone = await listProposals(documents);
    assert.equal(redone.find((proposal) => proposal.id === waiting.id)!.status, "dismissed", "Redo dismissed it");
    assert.equal(
      redone.find((proposal) => proposal.status === "pending" && proposal.targetEntryId === "clone")!.patch.description,
      "Third.",
    );

    // ── Legacy whole-words card trimmed in Review: existing update_book cards still apply cleanly. ──
    const book = await createProposal(documents, {
      kind: "update_book",
      lorebookId: "ninja",
      entryName: "Ninja World",
      patch: { wholeWords: [{ id: "jutsu" }, { id: "ninjutsu" }, { id: "clone" }, { id: "step" }] },
      reason: "Legacy whole-words test",
      source: "scribe_weaver",
    });
    const applied = await applyProposal(runtime, book.id, {
      wholeWords: [{ id: "jutsu" }, { id: "ninjutsu" }, { id: "nope" }],
    });
    assert.equal(entry("jutsu").matchWholeWords, true);
    assert.equal(entry("ninjutsu").matchWholeWords, true);
    assert.equal(entry("step").matchWholeWords, false, "left out in Review");
    assert.deepEqual(
      (applied.patch.wholeWords as Array<{ id: string }>).map((item) => item.id),
      ["jutsu", "ninjutsu"],
    );
    assert.deepEqual(applied.before, { jutsu: { matchWholeWords: false }, ninjutsu: { matchWholeWords: false } });
    assert.deepEqual(
      (applied.patch.leftOut as Array<{ id: string }>).map((item) => item.id),
      ["clone", "step"],
      "what you left out is kept apart",
    );
    entry("jutsu").content = "Jutsu are the techniques of ninja and samurai.";
    await runScribeWeaver(compendium.id);
    assert.equal(
      (await listProposals(documents)).filter((proposal) => proposal.kind === "update_book").length,
      1,
      "Scribe & Weaver does not emit new whole-words cards",
    );

    // ── Meaning targets: an entry close in meaning is offered though the text never names it. ──
    const space = "test-space";
    Object.assign(entry("clone"), { embedding: [1, 0, 0], embeddingSpaceId: space, content: "Copies of the user." });
    Object.assign(entry("step"), { embedding: [0.95, 0.2, 0], embeddingSpaceId: space });
    Object.assign(entry("rasengan"), { embedding: [0, 1, 0], embeddingSpaceId: space });
    const calibration = [
      [0, 0, 1],
      [0, 1, 0],
      [1, 0, 0],
    ];
    let embeds = 0;
    runtime.embeddings = {
      spaceId: space,
      label: "fake",
      async embed(texts) {
        embeds += 1;
        return texts.map((_, index) => calibration[index % 3]!);
      },
    };
    for (const waiting of (await listProposals(documents, "pending")).filter((p) => p.kind === "update_entry")) {
      await dismissProposal(documents, waiting.id);
    }
    answer = (p) => JSON.stringify({ entries: [{ id: shortId(p, "Shadow Clone Technique"), summary: "Copies." }] });
    const callsBefore = prompts.length;
    await runScribeWeaver(compendium.id);
    const meaning = prompts.slice(callsBefore).find(isLinks) ?? "";
    assert.match(meaning, /\[e\d+\] Shadow Clone Technique\n/, "this run asked for the clone's links");
    assert.match(meaning, /- t\d+ Shadow Step \(ability\): A quick step\./, "close in meaning: a target");
    assert.ok(!/- t\d+ Rasengan/.test(meaning), "far in meaning: not a target");
    assert.equal(embeds, 1, "only the calibration texts are embedded, once");
    delete runtime.embeddings;

    // ── The Graph's "Not tidied" marker: tidied and waiting entries aren't listed; an edit lists one again. ──
    let notTidied = await untidiedEntryIds(["ninja"]);
    assert.ok(!notTidied.includes("sharingan"), "tidied in run 1");
    assert.ok(!notTidied.includes("clone"), "its suggestion waits in Review");
    assert.ok(notTidied.includes("jutsu"), "left out of the last answers");
    entry("sharingan").content = "The Sharingan copies techniques and sees through illusions.";
    notTidied = await untidiedEntryIds(["ninja"]);
    assert.ok(notTidied.includes("sharingan"), "an edit untidies it");
    assert.deepEqual(await untidiedEntryIds([]), []);

    // ── A Redo whose links call fails keeps the suggestions it would replace (they may carry links). ──
    const kept = (await listProposals(documents, "pending")).find((proposal) => proposal.targetEntryId === "clone")!;
    entry("clone").content = "Copies of the user; the Sharingan can copy it.";
    answer = (p) =>
      isLinks(p)
        ? "not json"
        : JSON.stringify({ entries: [{ id: shortId(p, "Shadow Clone Technique"), summary: "Fourth." }] });
    const failedRedo = await redoLastScribe(compendium.id);
    assert.equal(failedRedo.status, "failed");
    assert.match(failedRedo.run!.detail ?? "", /^Links: /);
    assert.equal(
      (await listProposals(documents)).find((proposal) => proposal.id === kept.id)!.status,
      "pending",
      "the old suggestion stays",
    );

    // ── Apply keeps an entry at 12 keys: two cards, each within the limit alone, can't push it past (X11). ──
    const keyCard = (patch: Record<string, unknown>) =>
      createProposal(documents, {
        kind: "update_entry",
        lorebookId: "ninja",
        targetEntryId: "rasengan",
        entryName: "Rasengan",
        patch,
        reason: "Key limit",
        source: "scribe_weaver",
      });
    entry("rasengan").keys = Array.from({ length: 11 }, (_item, index) => `Sphere ${index + 1}`);
    const firstKey = await keyCard({ addKeys: ["Spiralling Sphere"] });
    const secondKey = await keyCard({ addKeys: ["Rasengan"] });
    await applyProposal(runtime, firstKey.id);
    await applyProposal(runtime, secondKey.id);
    assert.equal((entry("rasengan").keys as string[]).length, 12, "the second card's key doesn't fit");
    assert.ok((entry("rasengan").keys as string[]).includes("Spiralling Sphere"));
    assert.ok(!(entry("rasengan").keys as string[]).includes("Rasengan"));
    // Counted after removals: swapping a key at 12 still works.
    const swap = await keyCard({ removeKeys: ["Sphere 1"], addKeys: ["Rasengan"] });
    await applyProposal(runtime, swap.id);
    assert.equal((entry("rasengan").keys as string[]).length, 12);
    assert.ok((entry("rasengan").keys as string[]).includes("Rasengan"), "a removal makes room");
    // An entry past the limit by hand keeps its keys: the limit only stops additions.
    entry("rasengan").keys = Array.from({ length: 14 }, (_item, index) => `Sphere ${index + 1}`);
    const trim = await keyCard({ removeKeys: ["Sphere 1"], addKeys: ["Rasengan"] });
    await applyProposal(runtime, trim.id);
    assert.deepEqual(
      entry("rasengan").keys,
      Array.from({ length: 13 }, (_item, index) => `Sphere ${index + 2}`),
      "one out, none added, none cut",
    );

    // ── Deleting the Compendium takes its Scribe state along (the marker reads every state). ──
    assert.ok(await documents.getById("lorebook-manager", `scribe_state:${compendium.id}`), "state before");
    assert.ok(await documents.getById("lorebook-manager", `scribe_run:${compendium.id}`), "runs before");
    await deleteCompendium(documents, compendium.id);
    assert.equal(await documents.getById("lorebook-manager", `scribe_run:${compendium.id}`), null, "runs gone");
    assert.equal(await documents.getById("lorebook-manager", `scribe_state:${compendium.id}`), null, "state gone");
  } finally {
    resetLiveClaims();
    release();
  }
}

main()
  .then(() => console.log("lorebook-manager-scribe-weaver-rules.regression: all assertions passed"))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
