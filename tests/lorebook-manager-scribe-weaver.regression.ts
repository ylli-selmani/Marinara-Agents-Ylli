/**
 * Scribe & Weaver: one model call fills in a missing summary and tag, adds keywords, and Weaver links mentioned
 * entries; suggestions go to Review and merge into the entry as it is at Apply. A fake model host answers; no model
 * is called for real.
 * Run: npx tsx --tsconfig tests/tsconfig.regressions.json tests/lorebook-manager-scribe-weaver.regression.ts
 */
import assert from "node:assert/strict";
import { mock } from "node:test";
import {
  CompendiumStoreError,
  createCompendium,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/compendiums-store.js";
import {
  WEAVER_SYSTEM,
  SCRIBE_SYSTEM,
  countUntidied,
  scribeAfterLoresmith,
  scribeHash,
  scribeSettingsForProposal,
  scribeUserPrompt,
  groundedSheetValue,
  isPlaceholderEntryTitle,
  listScribeRuns,
  redoLastScribe,
  resetScribeState,
  runScribeWeaver,
  stopScribeWeaver,
  untidiedEntryIds,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/scribe-weaver.js";
import { resetLiveClaims } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/live-claims.js";
import {
  applyProposal,
  createProposal,
  dismissProposal,
  listProposals,
  narrowPatch,
  stubPlaceholderDescription,
  undoProposal,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/proposals-store.js";
import {
  configureLorebookManagerRuntime,
  type LorebookManagerDocumentRecord,
  type LorebookManagerDocumentStore,
  type LorebookManagerRuntimeHost,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import {
  getSettings,
  saveSettings,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/settings-store.js";
import {
  applyFieldEdits,
  isPopulatedSheetValue,
  missingSheetFields,
  missingSheetLines,
  sheetFieldEdits,
  withBlankSheetLines,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/sheets.js";
import type { LmEntryNode } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";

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

const books = [
  {
    id: "court",
    data: { name: "Fae Court", category: "world" },
    entries: [
      {
        id: "unseelie",
        name: "Unseelie Court",
        keys: ["Unseelie Court", "Unseelie"],
        tag: "faction",
        content: "The Unseelie Court rules the night.",
      },
      {
        id: "syliveera",
        name: "Syliveera",
        keys: ["Syliveera", "Thorns"],
        constant: true,
        description: "",
        tag: "",
        content: "Syliveera serves the Unseelie Court and guards the Thorn Gate.",
        relationships: { gate: "related_to" },
      },
      { id: "gate", name: "Thorn Gate", keys: ["Thorn Gate"], locked: true, content: "The Thorn Gate never opens." },
    ] as Array<Record<string, unknown>>,
  },
];
const entry = (id: string) => books[0]!.entries.find((item) => item.id === id)!;

type Answer = (prompt: string) => string | Error;

async function main() {
  assert.equal(scribeHash({ name: "A", content: "x" }), scribeHash({ name: "A", content: "x" }));
  assert.notEqual(scribeHash({ name: "A", content: "x" }), scribeHash({ name: "A", content: "y" }));
  const unfinishedSheet = { name: "Pilot", content: "Role: pilot", tag: "character", family: "character" as const };
  assert.notEqual(
    scribeHash(unfinishedSheet, { character: ["Role", "Ship"] }),
    scribeHash(unfinishedSheet, { character: ["Role", "Rank"] }),
    "changing a world's missing fields invalidates its checked fingerprint",
  );
  assert.equal(
    scribeHash(unfinishedSheet, { character: ["Role"] }),
    scribeHash(unfinishedSheet, { character: [] }),
    "completed templates preserve the existing no-gap fingerprint",
  );
  for (const system of [SCRIBE_SYSTEM, WEAVER_SYSTEM]) {
    assert.ok(!system.includes("represents"), "Scribe & Weaver never writes represents links");
    assert.ok(!system.includes("related_to"), "Scribe & Weaver never writes related_to links");
  }
  assert.match(WEAVER_SYSTEM, /member_of: Belongs to a group/, "each relation comes with the UI's hint");
  assert.ok(!/member_of|links/.test(SCRIBE_SYSTEM), "links have their own call");

  const documents = makeMemoryDocStore();
  const prompts: string[] = [];
  const systems: string[] = [];
  let answer: Answer = () => '{"entries": []}';
  let extraCharacters: Array<Record<string, unknown>> = [];
  const runtime: LorebookManagerRuntimeHost = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    persistence: {
      documents,
      async getChat(chatId) {
        return { id: chatId, name: "Fae night", characterIds: [], personaId: null, connectionId: "conn-chat" };
      },
    },
    languageModels: {
      async resolveForRequest(request) {
        return {
          connectionId: request.connectionId ?? request.chatConnectionId ?? "default",
          model: "fake-model",
          async chatComplete(chat) {
            const prompt = chat.find((m) => m.role === "user")?.content ?? "";
            prompts.push(prompt);
            systems.push(chat.find((m) => m.role === "system")?.content ?? "");
            const reply = answer(prompt);
            if (reply instanceof Error) throw reply;
            return { content: reply, finishReason: "stop" };
          },
        };
      },
    },
    resources: {
      async listLorebooks(ids) {
        return ids ? books.filter((book) => ids.includes(book.id)) : books;
      },
      async listCharacters() {
        return extraCharacters;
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
        if (target.locked === true) throw new Error("This entry is locked");
        Object.assign(target, patch);
        return { id: entryId, lorebookId: "court", data: target };
      },
    },
  };
  let release = configureLorebookManagerRuntime(runtime);
  const shortId = (prompt: string, name: string) => new RegExp(`\\[(e\\d+)\\] ${name}\\n`).exec(prompt)?.[1] ?? "e?";
  const isLinks = (prompt: string) => prompt.includes("\ntargets:\n");
  const tidyPrompt = () => prompts.filter((p) => !isLinks(p)).at(-1)!;
  const linksPrompt = () => prompts.filter(isLinks).at(-1)!;
  try {
    const compendium = await createCompendium(documents, { name: "Fae", lorebookIds: ["court"] });

    // ── Locked entries are never tidied; the rest wait. ──
    assert.equal(await countUntidied(compendium.id), 2);

    // ── A batch: gaps first, targets from mentions, unknown ids / targets / relations left out. ──
    answer = (prompt) => {
      const syl = shortId(prompt, "Syliveera");
      const court = shortId(prompt, "Unseelie Court");
      const target = /- (t\d+) Unseelie Court/.exec(prompt)?.[1] ?? "t?";
      return JSON.stringify({
        entries: [
          {
            id: syl,
            summary: "A fae knight of the Unseelie Court.",
            tag: "Character",
            keys: ["Syl", "syliveera", "Knight of Thorns", "Lady Syl"],
            removeKeys: ["thorns", "Syliveera", "Nonexistent"],
            constant: false,
            links: [
              { from: syl, to: target, relation: "member_of" },
              { from: syl, to: "t99", relation: "ally_of" },
              { from: syl, to: target, relation: "represents" },
              { from: syl, to: target, relation: "related_to" },
            ],
          },
          { id: court, summary: "The night court of the fae.", tag: "faction", keys: [] },
          { id: "e99", summary: "Nobody" },
        ],
      });
    };
    const first = await runScribeWeaver(compendium.id);
    assert.equal(first.status, "done");
    const prompt = tidyPrompt();
    const links = linksPrompt();
    assert.equal(prompts.length, 2, "one call for summaries and keys, one for links");
    assert.ok(!prompt.includes("Thorn Gate never opens"), "a locked entry isn't sent");
    assert.ok(!links.includes("Thorn Gate never opens"), "a locked entry isn't sent");
    assert.ok(prompt.indexOf("Syliveera") < prompt.indexOf("Unseelie Court rules"), "missing summary and tag first");
    assert.ok(!prompt.includes("targets:"), "the first call has no link targets");
    assert.match(prompt, /\[e1\] Syliveera\n[^[]*links: \(none\)/, "a related_to link isn't shown (round 3)");
    assert.match(
      links,
      /targets:\n- t\d+ Unseelie Court \(faction\): \(draft summary\) The night court of the fae\./,
      "the entry's mentions are its link targets, each with its summary (a fresh one from the first call too)",
    );
    assert.match(links, /\[e1\] Syliveera\nsummary: A fae knight of the Unseelie Court\./, "the new summary");
    assert.ok(!/- t\d+ Thorn Gate/.test(links), "an existing link isn't offered again");
    assert.ok(!links.includes("[e2] Unseelie Court"), "an entry without targets isn't in the links call");
    assert.equal(first.run!.entryCount, 2);
    assert.equal(first.run!.proposals, 2);
    assert.deepEqual(
      first.run!.skipped.map((item) => item.why).sort(),
      ["not a listed target", "unknown entry", 'unknown relation "represents"', 'unknown relation "related_to"'].sort(),
    );

    const pending = (await listProposals(documents, "pending")).filter((p) => p.source === "scribe_weaver");
    const sylProposal = pending.find((p) => p.targetEntryId === "syliveera")!;
    assert.ok(prompt.includes("always on: yes"), "a constant entry says so");
    assert.deepEqual(
      sylProposal.patch,
      {
        description: "A fae knight of the Unseelie Court.",
        tag: "character",
        removeKeys: ["Thorns"],
        constant: false,
        addKeys: ["Syl", "Knight of Thorns"],
        addLinks: [{ key: "unseelie", relation: "member_of", name: "Unseelie Court" }],
      },
      "at most 2 keys; the own name and unknown keys are never removed; related_to is refused",
    );
    // Unseelie Court has a tag but no summary: Scribe fills only the summary. Nothing touches its content.
    const courtProposal = pending.find((p) => p.targetEntryId === "unseelie")!;
    assert.deepEqual(courtProposal.patch, { description: "The night court of the fae." }, "its tag is set already");

    // ── Tidied (seen, or waiting in Review): nothing left; Tidy entries says so and doesn't call the model. ──
    assert.equal(await countUntidied(compendium.id), 0);
    const calls = prompts.length;
    const empty = await runScribeWeaver(compendium.id);
    assert.equal(empty.status, "nothing_to_do");
    assert.equal(prompts.length, calls);

    // ── Apply merges into the entry as it is now: a key and a link added meanwhile survive. ──
    // Trimmed in Review: one key and the summary left out, the tag reworded. The edit can't add a key or a link.
    (entry("syliveera").keys as string[]).push("Lady of Thorns");
    (entry("syliveera").relationships as Record<string, string>).unseelie = "leads";
    const applied = await applyProposal(runtime, sylProposal.id, {
      tag: "Knight",
      removeKeys: ["Thorns"],
      constant: false,
      addKeys: ["Syl", "Invented Key"],
      addLinks: [
        { key: "unseelie", relation: "leads", name: "Unseelie Court" },
        { key: "gate", relation: "member_of", name: "Thorn Gate" },
      ],
    });
    assert.deepEqual(
      applied.patch,
      {
        tag: "knight",
        removeKeys: ["Thorns"],
        constant: false,
        addKeys: ["Syl"],
        addLinks: [{ key: "unseelie", relation: "leads", name: "Unseelie Court" }],
      },
      "the applied suggestion keeps the trimmed version",
    );
    assert.deepEqual(entry("syliveera").keys, ["Syliveera", "Lady of Thorns", "Syl"], "Thorns out, Syl in");
    assert.equal(entry("syliveera").constant, false);
    assert.deepEqual(entry("syliveera").relationships, { gate: "related_to", unseelie: "leads" }, "never replaces");
    assert.equal(entry("syliveera").description, "", "a left-out summary isn't written");
    assert.equal(entry("syliveera").tag, "knight");
    assert.ok(
      !["addKeys", "addLinks", "removeKeys"].some((field) => field in entry("syliveera")),
      "no raw patch fields",
    );
    // The pair already holds that link, so the relationships aren't written, and Undo leaves them alone.
    assert.deepEqual(applied.before, {
      tag: "",
      constant: true,
      keys: ["Syliveera", "Thorns", "Lady of Thorns"],
    });
    await assert.rejects(
      applyProposal(runtime, courtProposal.id, { addKeys: ["Unseelie"] }),
      /Nothing is left to apply/,
      "an edit that leaves nothing is refused",
    );
    await assert.rejects(
      applyProposal(runtime, courtProposal.id, { description: "Edited." }, courtProposal.revision + 1),
      /changed while you edited/,
      "an edit made on an older version is refused, not cut",
    );

    // ── A content change makes an entry untidied again, once nothing from Scribe & Weaver waits for it. ──
    await dismissProposal(documents, courtProposal.id);
    assert.equal(await countUntidied(compendium.id), 0, "content unchanged: still tidied");
    entry("unseelie").content = "The Unseelie Court rules the night. Its queen is Mab.";
    assert.equal(await countUntidied(compendium.id), 1);

    // ── A failed run marks nothing tidied. ──
    answer = () => new Error("rate limited");
    const failed = await runScribeWeaver(compendium.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.run!.detail, "rate limited");
    assert.equal(await countUntidied(compendium.id), 1);
    answer = () => "not json at all";
    assert.equal((await runScribeWeaver(compendium.id)).status, "failed");
    assert.equal(await countUntidied(compendium.id), 1);

    // ── After an applied Loresmith change: only that entry, in the background, with the chat's connection. ──
    await saveSettings(documents, { scribe: { trigger: "on_demand" } });
    const archived = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "court",
      targetEntryId: "syliveera",
      entryName: "Syliveera",
      patch: { newFacts: ["Syliveera now serves the Seelie Queen."] },
      source: "loresmith",
      chatId: "chat-1",
    });
    const archivedApplied = await applyProposal(runtime, archived.id);
    assert.equal(await scribeAfterLoresmith(archivedApplied, { waitMs: 0 }), null, "on demand: no run after Loresmith");
    assert.equal(await countUntidied(compendium.id), 2, "Loresmith's fact made Syliveera untidied");

    await saveSettings(documents, { scribe: { trigger: "after_loresmith" } });
    answer = (text) => JSON.stringify({ entries: [{ id: shortId(text, "Syliveera"), keys: ["Seelie Envoy"] }] });
    const after = await scribeAfterLoresmith(archivedApplied, { waitMs: 0 });
    assert.equal(after?.status, "done");
    assert.equal(after!.run!.trigger, "after_loresmith");
    assert.equal(after!.run!.entryCount, 1, "only the changed entry");
    assert.ok(!prompts.at(-1)!.includes("Its queen is Mab"), "the other untidied entry waits for Tidy entries");
    assert.equal(await countUntidied(compendium.id), 1);
    assert.equal(
      await scribeAfterLoresmith({ ...archivedApplied, source: "scribe_weaver" }, { waitMs: 0 }),
      null,
      "only Loresmith changes",
    );

    // ── An entry the model leaves out stays untidied for the next run. ──
    answer = () => '{"entries": []}';
    const leftOut = await runScribeWeaver(compendium.id);
    assert.equal(leftOut.status, "done");
    assert.ok(leftOut.run!.skipped.some((item) => item.why.startsWith("not answered")));
    assert.equal(leftOut.run!.remaining, 1);
    assert.equal(await countUntidied(compendium.id), 1);

    // ── A summary written while the suggestion waited stays; the blank tag is filled. ──
    answer = (text) =>
      JSON.stringify({
        entries: [{ id: shortId(text, "Unseelie Court"), summary: "Fae night court.", tag: "faction" }],
      });
    await runScribeWeaver(compendium.id);
    const courtAgain = (await listProposals(documents, "pending")).find(
      (p) => p.source === "scribe_weaver" && p.targetEntryId === "unseelie",
    )!;
    entry("unseelie").description = "Written by hand.";
    await applyProposal(runtime, courtAgain.id);
    assert.equal(entry("unseelie").description, "Written by hand.");
    assert.equal(entry("unseelie").tag, "faction");

    // ── Applies close together share one run: clicking through Review's stack is one call. ──
    for (const waiting of (await listProposals(documents, "pending")).filter((p) => p.source === "scribe_weaver")) {
      await dismissProposal(documents, waiting.id);
    }
    entry("syliveera").content = "Syliveera serves the Seelie Queen now.";
    entry("unseelie").content = "The Unseelie Court rules the night. Mab is gone.";
    const callsBefore = prompts.length;
    answer = () => '{"entries": []}';
    const [firstApply, secondApply] = await Promise.all([
      scribeAfterLoresmith(archivedApplied, { waitMs: 30 }),
      scribeAfterLoresmith(
        { ...archivedApplied, appliedEntryId: "unseelie", targetEntryId: "unseelie" },
        { waitMs: 30 },
      ),
    ]);
    assert.equal(prompts.length, callsBefore + 1, "one model call for both");
    assert.equal(firstApply, secondApply, "both Applies share the run");
    assert.equal(firstApply!.run!.entryCount, 2);

    // ── Apply checks removals again: never the entry's current name. ──
    const strip = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "court",
      targetEntryId: "syliveera",
      entryName: "Syliveera",
      patch: { removeKeys: [...(entry("syliveera").keys as string[])] },
      source: "scribe_weaver",
    });
    await applyProposal(runtime, strip.id);
    assert.deepEqual(entry("syliveera").keys, ["Syliveera"], "the entry's own name stays a key");

    // ── A failed links call keeps the first call's suggestions and says so. ──
    for (const waiting of (await listProposals(documents, "pending")).filter((p) => p.source === "scribe_weaver")) {
      await dismissProposal(documents, waiting.id);
    }
    entry("unseelie").content = "The Unseelie Court rules the night beyond the Thorn Gate.";
    answer = (text) =>
      isLinks(text)
        ? "not json"
        : JSON.stringify({
            entries: [{ id: shortId(text, "Unseelie Court"), addKeys: ["Night Court", "Moonless Host"] }],
          });
    // An edited Scribe prompt is what the first call sends (Settings → Prompts); Weaver keeps its built-in text.
    await saveSettings(documents, { prompts: { scribe: "Tidy the Fae books gently." } });
    const linksFailed = await runScribeWeaver(compendium.id);
    assert.ok(systems.at(-2)!.startsWith("Tidy the Fae books gently.\n\nAnswer with JSON only"), systems.at(-2));
    assert.equal(systems.at(-1), WEAVER_SYSTEM);
    await saveSettings(documents, { prompts: { scribe: null } });
    assert.equal(linksFailed.status, "done");
    assert.ok(
      linksFailed.run!.skipped.some(
        (item) => item.name === "Links" && item.why === "not checked: The model's answer wasn't readable",
      ),
      "the failed links call is named",
    );
    const keysKept = (await listProposals(documents, "pending")).find(
      (p) => p.source === "scribe_weaver" && p.targetEntryId === "unseelie",
    )!;
    // Keys aren't checked against the entry's text, only asked for in the prompt (H2-5.8; architecture.md, "Which
    // writer checks what"): "Moonless Host" is nowhere in it and stands.
    assert.deepEqual(keysKept.patch, { addKeys: ["Night Court", "Moonless Host"] }, "the keys stand without the links");
    // Its links were never asked, so it isn't tidied: once the suggestion is decided, the next run asks again.
    await dismissProposal(documents, keysKept.id);
    answer = () => JSON.stringify({ entries: [] });
    await runScribeWeaver(compendium.id);
    assert.match(tidyPrompt(), /\[e\d+\] Unseelie Court\n/, "asked again after a failed links call");

    const runs = await listScribeRuns();
    assert.ok(runs.length >= 6 && runs.some((run) => run.trigger === "after_loresmith"), "runs recorded");
    assert.ok(runs[0]!.at >= runs.at(-1)!.at, "newest first");
    assert.ok(
      runs.every((run) => run.trigger === "manual" || run.status === "done"),
      "an after-Loresmith run with nothing to do isn't recorded",
    );

    // Sheet fills use only the entry's text and remain tidied after Apply.
    const prose = "Kakashi is the leader of Team 7 and a jōnin of the Leaf.";
    assert.ok(groundedSheetValue("jonin", prose.normalize("NFD")), "NFD and accent-free values match");
    assert.ok(groundedSheetValue("leader of Team 7", prose));
    assert.ok(!groundedSheetValue("leader of Team 9", prose), "numbers must match whole tokens");
    assert.ok(!groundedSheetValue("7", "Team 70"));
    assert.ok(!groundedSheetValue("leaf", "Leaflet"), "words must match whole tokens");
    assert.ok(groundedSheetValue("leader skilled jonin", prose), "two thirds of the words suffice");
    assert.ok(!groundedSheetValue("leader skilled veteran", prose));
    assert.ok(!groundedSheetValue("the and of", prose));
    for (const placeholder of ["Unknown", "none", "n/a", "unspecified", "unstated", "-", "—"]) {
      assert.ok(!groundedSheetValue(placeholder, placeholder), `placeholder ${placeholder} is refused`);
    }
    assert.ok(groundedSheetValue("木ノ葉の忍", "彼は木ノ葉の忍です。"));
    assert.ok(!groundedSheetValue("砂の忍", "彼は木ノ葉の忍です。"));
    assert.ok(missingSheetFields("rOlE: \nAge: 30", "character").includes("Role"));
    for (const value of [null, undefined, "", "  ", "-", "—", "?"]) assert.equal(isPopulatedSheetValue(value), false);
    for (const value of ["30", "木ノ葉", "Jōnin"]) assert.equal(isPopulatedSheetValue(value), true);
    assert.deepEqual(missingSheetFields(prose, "lore", { lore: ["Role"] }), []);
    assert.deepEqual(missingSheetFields("role: leader", "character", { character: ["Role", "Rank"] }), ["Rank"]);

    // ── The Description lead: the prose an entry opens with is its Description. ──
    const lead = ["Description", "Role", "Currently"];
    const opening = "Mira is a ferrywoman.\nShe rows at night.\n\nRole: ferrywoman\nCurrently: rowing";
    assert.deepEqual(missingSheetLines(opening, lead), [], "opening prose counts as the Description");
    assert.deepEqual(missingSheetLines("Role: ferrywoman", lead), ["Description", "Currently"]);
    assert.equal(
      withBlankSheetLines("Role: ferrywoman\nCurrently: rowing", ["Description", "Role", "Age", "Currently"]),
      "Description: \nRole: ferrywoman\nAge: \nCurrently: rowing",
      "Fill sheet puts the Description on top and new lines before Currently",
    );
    // D3b-6: Fill labels the opening prose as the Description line, words unchanged, and fills the rest.
    assert.equal(
      withBlankSheetLines(opening, [...lead, "Age"]),
      "Description: Mira is a ferrywoman. She rows at night.\n\nRole: ferrywoman\nAge: \nCurrently: rowing",
    );
    assert.equal(
      withBlankSheetLines("[Mallow is an owl imp.]\nDescription: \nAge: 19", lead),
      "Description: [Mallow is an owl imp.]\nAge: 19\nRole: \nCurrently: ",
      "prose above a blank Description line moves into it",
    );
    const keptProse = "Mira is a ferrywoman.\nDescription: Mira rows.\nRole: ferrywoman\nCurrently: rowing";
    assert.equal(withBlankSheetLines(keptProse, lead), keptProse, "a filled Description leaves the prose as text");
    assert.equal(withBlankSheetLines(opening, []), opening, "free text has no sheet");
    // A Description: line, even blank, is the line edits write, so the prose above it doesn't count; a rule isn't prose.
    const blankLead = "Mira is a ferrywoman.\nDescription: \nRole: ferrywoman\nCurrently: rowing";
    assert.deepEqual(missingSheetLines(blankLead, lead), ["Description"]);
    assert.deepEqual(
      sheetFieldEdits(blankLead, lead, [{ field: "Description", value: "Mira rows the night ferry." }]),
      [{ field: "Description", from: "", to: "Mira rows the night ferry." }],
    );
    assert.deepEqual(missingSheetLines("---\nRole: ferrywoman\nCurrently: rowing", lead), ["Description"]);
    assert.equal(
      applyFieldEdits("---\nRole: ferrywoman", [{ field: "Description", from: null, to: "Mira rows." }]),
      "Description: Mira rows.\n---\nRole: ferrywoman",
      "a rule stays; the Description goes on top",
    );
    const leadEdit = sheetFieldEdits(opening, lead, [{ field: "Description", value: "Mira rows the night ferry." }]);
    assert.deepEqual(
      leadEdit,
      [{ field: "Description", from: "Mira is a ferrywoman. She rows at night.", to: "Mira rows the night ferry." }],
      "an edit to the Description shows the prose it replaces",
    );
    assert.equal(
      applyFieldEdits(opening, leadEdit),
      "Description: Mira rows the night ferry.\n\nRole: ferrywoman\nCurrently: rowing",
      "a new Description replaces the opening paragraph only",
    );
    assert.equal(
      applyFieldEdits("Role: ferrywoman", [{ field: "Description", from: null, to: "Mira rows the night ferry." }]),
      "Description: Mira rows the night ferry.\nRole: ferrywoman",
    );

    const sheetEntries: Array<Record<string, unknown>> = [
      { id: "kakashi", name: "Kakashi", tag: "character", content: prose },
      { id: "cjk", name: "忍者", tag: "character", content: "彼は木ノ葉の忍です。" },
      { id: "half", name: "Veteran", tag: "character", content: "A jōnin.\nrOlE: teacher" },
      { id: "lore", name: "History", tag: "lore", content: "A history of the village." },
    ].map((item) => ({ ...item, description: "Already summarized.", keys: [item.name], matchWholeWords: true }));
    books.push({ id: "sheets", data: { name: "Sheets", category: "world" }, entries: sheetEntries });
    const sheetEntry = (id: string) => sheetEntries.find((item) => item.id === id)!;
    const sheets = { character: ["Role", "Rank", "Affiliation", "Age", "Status"] };
    await saveSettings(documents, { sheets, scribe: { proseMode: "convert_to_sheet" } });
    await createCompendium(documents, { name: "Other sheet owner", lorebookIds: ["sheets"] });
    const sheetCompendium = await createCompendium(documents, { name: "Sheets", lorebookIds: ["sheets"] });
    const fills: Record<string, Array<{ field: string; value: string }>> = {
      Kakashi: [
        { field: "Role", value: "leader of Team 7" },
        { field: "Rank", value: "jonin" },
        { field: "Affiliation", value: "Team 9" },
        { field: "Age", value: "30" },
        { field: "Status", value: "Unknown" },
      ],
      忍者: [
        { field: "Role", value: "木ノ葉の忍" },
        { field: "Rank", value: "木ノ葉" },
        { field: "Affiliation", value: "砂の忍" },
      ],
      Veteran: [
        { field: "Role", value: "jonin" },
        { field: "Rank", value: "jonin" },
      ],
      History: [{ field: "Role", value: "history" }],
    };
    answer = (text) =>
      JSON.stringify({
        entries: [...text.matchAll(/^\[(e\d+)\] (.+)$/gm)].map((match) => ({
          id: match[1],
          ...(isLinks(text) ? {} : { fields: fills[match[2]!] ?? [] }),
        })),
      });
    const filled = await runScribeWeaver(sheetCompendium.id);
    assert.equal(filled.status, "done");
    const blocks = tidyPrompt().split(/\n\n/u);
    assert.match(
      blocks.find((block) => block.includes("] Kakashi\n"))!,
      /tag: character\nconvert prose to sheet: yes\nmissing sheet lines: Role, Rank, Affiliation, Age, Status\n/,
    );
    assert.match(
      blocks.find((block) => block.includes("] Veteran\n"))!,
      /missing sheet lines: Rank, Affiliation, Age, Status\n/,
    );
    assert.ok(!blocks.find((block) => block.includes("] History\n"))!.includes("missing sheet lines:"));
    assert.deepEqual(
      filled.run!.skipped,
      [
        { name: "Kakashi's Affiliation", why: "not in the entry's text" },
        { name: "Kakashi's Age", why: "not in the entry's text" },
        { name: "Kakashi's Status", why: "not in the entry's text" },
        { name: "忍者's Affiliation", why: "not in the entry's text" },
      ],
      "invented values and placeholders are reported",
    );
    const sheetPending = async () =>
      (await listProposals(documents, "pending")).filter((p) => p.lorebookId === "sheets");
    const kakashiProposal = (await sheetPending()).find((p) => p.targetEntryId === "kakashi")!;
    assert.deepEqual(
      kakashiProposal.patch,
      {
        fieldEdits: [
          { field: "Role", from: null, to: "leader of Team 7" },
          { field: "Rank", from: null, to: "jonin" },
        ],
      },
      "a proposal containing only field edits is kept",
    );
    const redone = await redoLastScribe(sheetCompendium.id);
    assert.equal(redone.status, "done");
    assert.equal((await listProposals(documents)).find((p) => p.id === kakashiProposal.id)!.status, "dismissed");
    const replacement = (await sheetPending()).find((p) => p.targetEntryId === "kakashi")!;
    assert.notEqual(replacement.id, kakashiProposal.id);
    assert.deepEqual(replacement.patch, kakashiProposal.patch, "Redo replaces a pending fieldEdits proposal");
    await applyProposal(runtime, replacement.id);
    assert.equal(sheetEntry("kakashi").content, `${prose}\nRole: leader of Team 7\nRank: jonin`);
    assert.equal(await countUntidied(sheetCompendium.id), 0, "Scribe fills stay tidied after Apply");
    assert.deepEqual(await untidiedEntryIds(["sheets"]), []);

    // A hand-filled line stays; another missing line can still be applied, but the edit needs another tidy pass.
    const halfProposal = (await sheetPending()).find((p) => p.targetEntryId === "half")!;
    sheetEntry("half").content += "\nRANK: written by hand";
    await assert.rejects(applyProposal(runtime, halfProposal.id), /Nothing is left to apply/);
    assert.match(String(sheetEntry("half").content), /RANK: written by hand$/);
    await dismissProposal(documents, halfProposal.id);
    const cjkProposal = (await sheetPending()).find((p) => p.targetEntryId === "cjk")!;
    sheetEntry("cjk").content += "\nRole: written by hand";
    const cjkApplied = await applyProposal(runtime, cjkProposal.id);
    assert.match(String(sheetEntry("cjk").content), /Role: written by hand\nRank: 木ノ葉$/);
    assert.deepEqual(cjkApplied.patch.fieldEdits, [{ field: "Rank", from: null, to: "木ノ葉" }]);
    assert.equal(await countUntidied(sheetCompendium.id), 2, "a concurrent content edit still untidies the entry");
    assert.deepEqual((await untidiedEntryIds(["sheets"])).sort(), ["cjk", "half"]);

    const graphEntry = (content: string, family: LmEntryNode["family"]) => ({ name: "Hash", content, family });
    const legacyHash = (name: string, content: string) => {
      let hash = 0x811c9dc5;
      for (const char of `4\n${name}\n${content}`) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
      return (hash >>> 0).toString(36);
    };
    assert.equal(scribeHash(graphEntry(prose, "lore"), sheets), legacyHash("Hash", prose), "lore stays on version 4");
    assert.equal(
      scribeHash(graphEntry("Role: leader", "character"), { character: ["Role"] }),
      legacyHash("Hash", "Role: leader"),
    );
    assert.equal(
      scribeHash(graphEntry(prose, "character"), sheets, undefined, "keep_prose"),
      legacyHash("Hash", prose),
      "keep_prose keeps prose-only entries free of sheet gaps",
    );
    assert.notEqual(
      scribeHash(graphEntry(prose, "character"), sheets, undefined, "convert_to_sheet"),
      legacyHash("Hash", prose),
      "convert_to_sheet exposes sheet gaps on a prose entry",
    );
    assert.equal(
      scribeHash({ ...graphEntry(prose, "lore"), inferredFamily: "character" }, sheets, undefined, "convert_to_sheet"),
      scribeHash(graphEntry(prose, "character"), sheets, undefined, "convert_to_sheet"),
    );
    const stateOnlyStub = {
      ...graphEntry(
        "Role: scout\nAffiliation: camp\nRelationships: friends\nStatus: healing\nCurrently: resting",
        "lore",
      ),
      relationships: { "char:scout": "represents" },
    };
    assert.notEqual(
      scribeHash(stateOnlyStub),
      legacyHash(stateOnlyStub.name, stateOnlyStub.content),
      "a linked entry with all five state lines still has character sheet gaps and advances to version 5",
    );
    const versionHash = (version: number, name: string, content: string) => {
      let hash = 0x811c9dc5;
      for (const char of `${version}
${name}
${content}`)
        hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
      return (hash >>> 0).toString(36);
    };
    const partialStub = { ...graphEntry("Status: healing", "lore"), relationships: { "char:scout": "represents" } };
    assert.notEqual(
      scribeHash(partialStub),
      versionHash(6, partialStub.name, partialStub.content),
      "older sheet fingerprints are rechecked with the required field names included",
    );
    const completeNode = {
      ...sheetEntry("half"),
      family: "character",
      inferredFamily: null,
      keys: [],
      relationships: {},
    } as unknown as LmEntryNode;
    assert.ok(
      !scribeUserPrompt([completeNode], (ref) => ref, new Map(), { character: ["Role", "Rank"] }).includes(
        "missing sheet lines:",
      ),
    );

    // The six-fill cap runs after grounding, so rejected values do not consume places.
    await saveSettings(documents, { sheets: { character: [] } });
    fills.Veteran = [{ field: "Status", value: "teacher" }];
    const noTemplate = await runScribeWeaver(sheetCompendium.id, { entryIds: ["half"] });
    assert.equal(noTemplate.run!.proposals, 0, "fields are ignored when the entry misses nothing");
    await saveSettings(documents, {
      sheets: { character: ["Bad", "One", "Two", "Three", "Four", "Five", "Six", "Seven"] },
    });
    fills.Veteran = ["Bad", "One", "Two", "Three", "Four", "Five", "Six", "Seven"].map((field) => ({
      field,
      value: field === "Bad" ? "invented" : "teacher",
    }));
    const capped = await runScribeWeaver(sheetCompendium.id, { entryIds: ["half"] });
    assert.deepEqual(capped.run!.skipped, [{ name: "Veteran's Bad", why: "not in the entry's text" }]);
    const cappedProposal = (await sheetPending()).find((p) => p.targetEntryId === "half")!;
    assert.equal((cappedProposal.patch.fieldEdits as unknown[]).length, 6);
    await applyProposal(runtime, cappedProposal.id);
    assert.equal(
      await countUntidied(sheetCompendium.id),
      2,
      "other entries with newly changed required fields are rechecked",
    );
    assert.ok(
      !(await untidiedEntryIds(["sheets"], sheetCompendium.id)).includes("half"),
      "fills advance this world's pre- and post-apply hashes",
    );
    await saveSettings(documents, { sheets: { character: ["Role"] } });
    sheetEntries.push({
      id: "complete",
      name: "Teacher",
      tag: "character",
      description: "Already summarized.",
      keys: ["Teacher"],
      matchWholeWords: true,
      content: "An instructor.\nCurrently: teaching",
    });
    fills.Teacher = [{ field: "Role", value: "instructor" }];
    await runScribeWeaver(sheetCompendium.id, { entryIds: ["complete"] });
    const completeProposal = (await sheetPending()).find((p) => p.targetEntryId === "complete")!;
    await applyProposal(runtime, completeProposal.id);
    assert.ok(
      !(await untidiedEntryIds(["sheets"])).includes("complete"),
      "finishing a sheet advances its hash from version 5 to 4",
    );
    await saveSettings(documents, { sheets: { character: ["Role", "Age"] }, scribe: { proseMode: "keep_prose" } });
    sheetEntries.push({
      id: "stub",
      name: "Stub",
      tag: "character",
      description: "Already summarized.",
      keys: ["Stub"],
      matchWholeWords: true,
      content:
        "A scout, 30 years old, is healing.\nRole: scout\nAffiliation: camp\nRelationships: friends\nCurrently: resting",
      relationships: { "char:scout": "represents" },
    });
    fills.Stub = [{ field: "Age", value: "30" }];
    await runScribeWeaver(sheetCompendium.id, { entryIds: ["stub"] });
    const stubFill = (await sheetPending()).find((proposal) => proposal.targetEntryId === "stub")!;
    assert.deepEqual(stubFill.patch.fieldEdits, [{ field: "Age", from: null, to: "30" }]);
    await applyProposal(runtime, stubFill.id);
    assert.match(
      String(sheetEntry("stub").content),
      /Age: 30\nCurrently: resting$/,
      "a new line goes before Currently",
    );
    assert.ok(
      !(await untidiedEntryIds(["sheets"])).includes("stub"),
      "a Scribe fill on a linked entry stays tidied after Apply",
    );

    // D3 Review links: narrowPatch keeps dropping unknown keys, while permitting direction cycling on known links.
    const narrowed = narrowPatch(
      {
        addLinks: [
          { key: "complete", relation: "ally_of", name: "Teacher" },
          { key: "half", relation: "uses", name: "Veteran" },
        ],
      },
      {
        addLinks: [
          { key: "complete", relation: "ally_of", name: "Teacher", direction: "in" },
          { key: "half", relation: "uses", name: "Veteran", direction: "both" },
          { key: "unknown", relation: "member_of", name: "Unknown" },
        ],
      },
    );
    assert.deepEqual(narrowed.addLinks, [
      { key: "complete", relation: "ally_of", name: "Teacher", direction: "in" },
      { key: "half", relation: "uses", name: "Veteran", direction: "both" },
    ]);
    // 3-arg narrowPatch with sourceRef permits swapping a Review link target to another valid entity, while blocking self or card<-in.
    const swapped = narrowPatch(
      { addLinks: [{ key: "complete", relation: "ally_of", name: "Teacher" }] },
      {
        addLinks: [{ key: "half", relation: "leads", name: "Veteran", direction: "both" }],
      },
      "lore:stub",
    );
    assert.deepEqual(swapped.addLinks, [{ key: "half", relation: "leads", name: "Veteran", direction: "both" }]);
    const blockedSelfAndCardIn = narrowPatch(
      { addLinks: [{ key: "complete", relation: "ally_of", name: "Teacher" }] },
      {
        addLinks: [
          { key: "stub", relation: "ally_of", name: "Self" },
          { key: "char:hero", relation: "ally_of", name: "Hero", direction: "in" },
        ],
      },
      "lore:stub",
    );
    assert.equal(blockedSelfAndCardIn.addLinks, undefined);
    const reviewLinkProposal = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "sheets",
      targetEntryId: "stub",
      entryName: "Stub",
      patch: {
        addLinks: [
          { key: "complete", relation: "ally_of", name: "Teacher" },
          { key: "half", relation: "uses", name: "Veteran" },
        ],
      },
      source: "scribe_weaver",
    });
    await applyProposal(runtime, reviewLinkProposal.id, narrowed, reviewLinkProposal.revision);
    const stubRels = sheetEntry("stub").relationships as Record<string, string>;
    const completeRels = sheetEntry("complete").relationships as Record<string, string>;
    const halfRels = sheetEntry("half").relationships as Record<string, string> | undefined;
    assert.equal(stubRels.half, "uses", "an old both-way link writes this entry's link");
    assert.equal(stubRels.complete, undefined, "flipped incoming-only link does not write on source entry");
    assert.equal(completeRels.stub, "ally_of", "flipped incoming link writes onto target lore entry");
    assert.equal(halfRels?.stub, undefined, "and no second link back: a pair holds one link");

    // In-only Review proposal (flipped from outgoing to incoming with no other fields) applies cleanly without 400.
    const inOnlyProposal = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "sheets",
      targetEntryId: "half",
      entryName: "Veteran",
      patch: { addLinks: [{ key: "complete", relation: "leads", name: "Teacher" }] },
      source: "scribe_weaver",
    });
    await applyProposal(
      runtime,
      inOnlyProposal.id,
      { addLinks: [{ key: "complete", relation: "leads", name: "Teacher", direction: "in" }] },
      inOnlyProposal.revision,
    );
    assert.equal((sheetEntry("complete").relationships as Record<string, string>).half, "leads");

    // D4 Weaver target routing: mentions of a linked card redirect to its linked lore entry; unlinked raw cards are omitted.
    extraCharacters = [
      { id: "scout", data: { name: "Scout Card", description: "Field scout." } },
      { id: "ghost", data: { name: "Ghost Card", description: "No stub yet." } },
    ];
    const cardRouteCompendium = await createCompendium(documents, {
      name: "Card Routing",
      lorebookIds: ["sheets"],
      characterIds: ["scout", "ghost"],
    });
    books
      .find((book) => book.id === "sheets")!
      .entries.push({
        id: "watcher",
        name: "Watcher",
        keys: ["Watcher"],
        description: "",
        tag: "",
        content: "Watcher tracks Scout Card and Ghost Card across the border.",
        relationships: {},
      });
    const prevPromptCount = prompts.length;
    answer = (text) => {
      if (text.includes("targets:")) return '{"entries": []}';
      return JSON.stringify({
        entries: [{ id: shortId(text, "Watcher"), summary: "Border observer.", tag: "lore" }],
      });
    };
    await runScribeWeaver(cardRouteCompendium.id, { entryIds: ["watcher"] });
    const watcherLinksPrompt = prompts.slice(prevPromptCount).find((p) => p.includes("targets:")) ?? "";
    const targetLines = watcherLinksPrompt
      .split("\n")
      .filter((line) => /^- t\d+\s/.test(line))
      .join("\n");
    assert.ok(targetLines.includes("Stub"), "links prompt redirects Scout Card mention to its stub");
    assert.ok(!targetLines.includes("Scout Card"), "links prompt does not offer raw Scout Card");
    assert.ok(!targetLines.includes("Ghost Card"), "links prompt omits unstubbed raw card");

    // CR fixes [25, 22, 32]: flipping direction:"both" back to "out" clears stored direction; Undo restores reverse links.
    const clearedOut = narrowPatch(
      { addLinks: [{ key: "complete", relation: "ally_of", name: "Teacher", direction: "both" }] },
      { addLinks: [{ key: "complete", relation: "ally_of", name: "Teacher", direction: "out" }] },
    );
    assert.deepEqual(clearedOut.addLinks, [{ key: "complete", relation: "ally_of", name: "Teacher" }]);

    delete (sheetEntry("stub").relationships as Record<string, string>).complete;
    delete (sheetEntry("complete").relationships as Record<string, string>).stub;
    const bothUndoProposal = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "sheets",
      targetEntryId: "stub",
      entryName: "Stub",
      patch: { addLinks: [{ key: "complete", relation: "ally_of", name: "Teacher", direction: "both" }] },
      source: "scribe_weaver",
    });
    const appliedBothUndo = await applyProposal(runtime, bothUndoProposal.id);
    // A pair holds one link (Ylli, 2026-12-05): an old suggestion's "both" writes this entry's link only.
    assert.equal((sheetEntry("stub").relationships as Record<string, string>).complete, "ally_of");
    assert.equal((sheetEntry("complete").relationships as Record<string, string>).stub, undefined);
    assert.equal(appliedBothUndo.reverseLinks, undefined);
    await undoProposal(runtime, appliedBothUndo.id);
    assert.equal((sheetEntry("stub").relationships as Record<string, string>).complete, undefined);
    assert.equal((sheetEntry("complete").relationships as Record<string, string>).stub, undefined);
    // Extra links are applied with edited fields or on their own, and Undo restores both ends exactly.
    books[0]!.entries.push(
      {
        id: "slice-source",
        name: "Slice source",
        content: "Original",
        description: "Original",
        relationships: { gate: "located_in" },
      },
      { id: "slice-target", name: "Slice target", content: "Target", relationships: { gate: "part_of" } },
    );
    const source = entry("slice-source");
    const target = entry("slice-target");
    const makeSliceProposal = () =>
      createProposal(documents, {
        kind: "update_entry",
        lorebookId: "court",
        targetEntryId: "slice-source",
        entryName: "Slice source",
        patch: { description: "Suggested" },
        source: "loresmith",
      });
    const extraLinks = [
      { key: "lore:slice-target", relation: "ally_of", direction: "both" },
      { key: "slice-target", relation: "rival_of", direction: "in" },
      { key: "char:scout", relation: "family_of", direction: "both" },
    ];
    for (const edits of [{ description: "Edited" }, {}, { description: "Incoming only" }]) {
      const proposal = await makeSliceProposal();
      const beforeSource = structuredClone(source);
      const beforeTarget = structuredClone(target);
      const incoming = edits.description === "Incoming only";
      const applied = await applyProposal(
        runtime,
        proposal.id,
        edits,
        proposal.revision,
        "manual",
        incoming ? [{ key: "slice-target", relation: "leads", direction: "in" }] : extraLinks,
      );
      assert.equal(applied.status, "applied");
      assert.equal((target.relationships as Record<string, string>)["slice-source"], incoming ? "leads" : undefined);
      assert.equal((source.relationships as Record<string, string>)["slice-target"], incoming ? undefined : "ally_of");
      assert.equal(applied.reverseLinks?.length ?? 0, incoming ? 1 : 0);
      assert.ok(applied.before && applied.after);
      if (!incoming) {
        assert.equal((source.relationships as Record<string, string>)["char:scout"], "family_of");
        assert.equal((applied.patch.addLinks as unknown[]).length, 2, "typed and bare targets deduplicate");
      }
      await undoProposal(runtime, applied.id);
      assert.deepEqual(source, beforeSource);
      assert.deepEqual(target, beforeTarget);
    }
    const duplicate = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "court",
      targetEntryId: "slice-source",
      entryName: "Slice source",
      patch: { addLinks: [{ key: "slice-target", relation: "uses" }] },
      source: "loresmith",
    });
    const deduped = await applyProposal(runtime, duplicate.id, undefined, duplicate.revision, "manual", extraLinks);
    assert.equal((source.relationships as Record<string, string>)["slice-target"], "uses");
    assert.equal((target.relationships as Record<string, string>)["slice-source"], undefined);
    await undoProposal(runtime, deduped.id);
    // A pair holds one link, stored on either entry: a suggested link to an entry that already links back (any relation,
    // or through its card) is left out at Apply, and one with nothing else left is refused. A gate back is not a link.
    for (const [back, expectStatus] of [
      ["part_of", 409],
      ["ally_of, pin", 409],
      ["needs", 200],
    ] as const) {
      (target.relationships as Record<string, string>)["slice-source"] = back;
      const pairProposal = await createProposal(documents, {
        kind: "update_entry",
        lorebookId: "court",
        targetEntryId: "slice-source",
        entryName: "Slice source",
        patch: { addLinks: [{ key: "slice-target", relation: "leads", name: "Slice target" }] },
        source: "scribe_weaver",
      });
      if (expectStatus === 409) {
        await assert.rejects(applyProposal(runtime, pairProposal.id), { statusCode: 409 });
        assert.equal((source.relationships as Record<string, string>)["slice-target"], undefined);
        const mixed = await createProposal(documents, {
          kind: "update_entry",
          lorebookId: "court",
          targetEntryId: "slice-source",
          entryName: "Slice source",
          patch: {
            description: "Mixed",
            addLinks: [{ key: "slice-target", relation: "near", name: "Slice target", direction: "in" }],
          },
          source: "loresmith",
        });
        const mixedApplied = await applyProposal(runtime, mixed.id);
        assert.equal(source.description, "Mixed");
        assert.equal((target.relationships as Record<string, string>)["slice-source"], back, "the pair's link stays");
        assert.equal(mixedApplied.reverseLinks, undefined, "the refused link is not written");
        await undoProposal(runtime, mixedApplied.id);
      } else {
        const gated = await applyProposal(runtime, pairProposal.id);
        assert.equal((source.relationships as Record<string, string>)["slice-target"], "leads");
        await undoProposal(runtime, gated.id);
      }
      delete (target.relationships as Record<string, string>)["slice-source"];
    }
    // A gate this entry holds takes the suggested relation and keeps the gate; Undo puts the gate back. An `in` link
    // onto an entry holding a gate toward this one isn't written (that writer never replaces a value), so alone it's 409.
    (source.relationships as Record<string, string>)["slice-target"] = "needs_any";
    const gateMerge = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "court",
      targetEntryId: "slice-source",
      entryName: "Slice source",
      patch: { addLinks: [{ key: "slice-target", relation: "leads", name: "Slice target" }] },
      source: "scribe_weaver",
    });
    const merged = await applyProposal(runtime, gateMerge.id);
    assert.equal((source.relationships as Record<string, string>)["slice-target"], "leads, needs_any");
    await undoProposal(runtime, merged.id);
    assert.equal((source.relationships as Record<string, string>)["slice-target"], "needs_any");
    delete (source.relationships as Record<string, string>)["slice-target"];
    (target.relationships as Record<string, string>)["slice-source"] = "needs";
    const inOntoGate = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "court",
      targetEntryId: "slice-source",
      entryName: "Slice source",
      patch: { addLinks: [{ key: "slice-target", relation: "leads", name: "Slice target", direction: "in" }] },
      source: "loresmith",
    });
    await assert.rejects(applyProposal(runtime, inOntoGate.id), { statusCode: 409 });
    assert.equal((target.relationships as Record<string, string>)["slice-source"], "needs");
    delete (target.relationships as Record<string, string>)["slice-source"];
    // A Scribe summary that was written meanwhile drops out; with the only link refused too, nothing is written (409).
    (target.relationships as Record<string, string>)["slice-source"] = "part_of";
    const emptied = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "court",
      targetEntryId: "slice-source",
      entryName: "Slice source",
      patch: {
        description: "Suggested",
        addLinks: [{ key: "slice-target", relation: "ally_of", name: "Slice target" }],
      },
      source: "scribe_weaver",
    });
    await assert.rejects(applyProposal(runtime, emptied.id), { statusCode: 409 });
    assert.equal(source.description, "Original");
    delete (target.relationships as Record<string, string>)["slice-source"];
    const invalid = await makeSliceProposal();
    for (const bad of [
      null,
      [{ key: "", relation: "ally_of" }],
      [{ key: "slice-source", relation: "ally_of" }],
      [{ key: "slice-target", relation: "represents" }],
      [{ key: "slice-target", relation: "ally_of", direction: "bad" }],
      [{ key: "char:scout", relation: "ally_of", direction: "in" }],
      [{ key: "persona:p", relation: "ally_of", direction: "in" }],
    ]) {
      await assert.rejects(applyProposal(runtime, invalid.id, {}, invalid.revision, "manual", bad), {
        statusCode: 400,
      });
    }

    // All three decision paths own the same lock, even while awaiting persistence.
    const getDocument = documents.getById;
    for (const owner of ["apply", "dismiss", "undo"] as const) {
      const proposal = await makeSliceProposal();
      if (owner === "undo") await applyProposal(runtime, proposal.id);
      let unblock!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      documents.getById = async (packageId, id) => {
        if (id === proposal.id) {
          entered();
          await gate;
        }
        return getDocument(packageId, id);
      };
      const decision =
        owner === "apply"
          ? applyProposal(runtime, proposal.id)
          : owner === "dismiss"
            ? dismissProposal(documents, proposal.id)
            : undoProposal(runtime, proposal.id);
      await reading;
      try {
        for (const request of [
          () => applyProposal(runtime, proposal.id),
          () => dismissProposal(documents, proposal.id),
          () => undoProposal(runtime, proposal.id),
        ]) {
          await assert.rejects(request(), { statusCode: 409 });
        }
      } finally {
        unblock();
        documents.getById = getDocument;
      }
      await decision;
      if (owner === "apply") await undoProposal(runtime, proposal.id);
    }

    // A decision CAS failure rolls back all Engine writes; retry is safe after releasing the lock.
    const updateDocument = documents.update;
    for (const throws of [false, true]) {
      const proposal = await makeSliceProposal();
      const beforeSource = structuredClone(source);
      const beforeTarget = structuredClone(target);
      documents.update = async (input) => {
        if (input.id === proposal.id) {
          if (throws) throw new CompendiumStoreError("CAS conflict", 409);
          return null;
        }
        return updateDocument(input);
      };
      try {
        await assert.rejects(applyProposal(runtime, proposal.id, undefined, undefined, "manual", extraLinks), {
          statusCode: 409,
        });
        assert.deepEqual(source, beforeSource);
        assert.deepEqual(target, beforeTarget);
        assert.equal((await listProposals(documents)).find((p) => p.id === proposal.id)!.status, "pending");
      } finally {
        documents.update = updateDocument;
      }
      await applyProposal(runtime, proposal.id);
      await undoProposal(runtime, proposal.id);
    }
    runtime.resources.removeLorebookEntry = async (id) => {
      books[0]!.entries = books[0]!.entries.filter((e) => e.id !== id);
    };
    const createConflict = await createProposal(documents, {
      kind: "create_entry",
      lorebookId: "court",
      entryName: "CAS create",
      patch: { content: "New" },
      source: "loresmith",
    });
    documents.update = async (input) => (input.id === createConflict.id ? null : updateDocument(input));
    try {
      await assert.rejects(applyProposal(runtime, createConflict.id), { statusCode: 409 });
      assert.ok(!books[0]!.entries.some((e) => e.name === "CAS create"));
    } finally {
      documents.update = updateDocument;
    }

    // D5: Recheck batch clears both tidied hashes and failed-attempt hashes without changing applied edits.
    books.push({
      id: "reset-book",
      data: { name: "Reset", category: "world" },
      entries: [
        { id: "reset-a", name: "Reset Alpha", keys: ["Reset Alpha"], content: "Alpha's applied edits.", tag: "lore" },
        { id: "reset-b", name: "Reset Beta", keys: ["Reset Beta"], content: "Beta's existing prose.", tag: "lore" },
      ],
    });
    const resetCompendium = await createCompendium(documents, { name: "Reset", lorebookIds: ["reset-book"] });
    assert.deepEqual(await resetScribeState(resetCompendium.id), { cleared: 0 }, "no stored state is a no-op");
    await saveSettings(documents, { scribe: { batchSize: 10 } });
    answer = (prompt) =>
      JSON.stringify({ entries: [{ id: shortId(prompt, "Reset Alpha"), summary: "Alpha's summary." }] });
    await runScribeWeaver(resetCompendium.id);
    const resetProposal = (await listProposals(documents, "pending")).find((p) => p.targetEntryId === "reset-a")!;
    await dismissProposal(documents, resetProposal.id);
    assert.equal(await countUntidied(resetCompendium.id), 1);
    const stateId = `scribe_state:${resetCompendium.id}`;
    const stateBefore = await documents.getById("lorebook-manager", stateId);
    const beforeData = stateBefore!.data as { tidied: Record<string, string>; attempts: Record<string, unknown> };
    assert.ok(beforeData.tidied["reset-a"]);
    assert.ok(beforeData.attempts["reset-b"]);
    const resetEntries = structuredClone(books.at(-1)!.entries);
    documents.update = async (input) => (input.id === stateId ? null : updateDocument(input));
    try {
      await assert.rejects(resetScribeState(resetCompendium.id), { statusCode: 409 });
      assert.deepEqual(
        (await documents.getById("lorebook-manager", stateId))!.data,
        stateBefore!.data,
        "an exhausted reset preserves stored progress and reports failure",
      );
    } finally {
      documents.update = updateDocument;
    }
    // A CAS conflict must re-read and clear the latest hashes too.
    let resetWrites = 0;
    documents.update = async (input) => {
      if (input.id === stateId && resetWrites++ === 0) return null;
      return updateDocument(input);
    };
    try {
      assert.deepEqual(await resetScribeState(resetCompendium.id), { cleared: 2 });
      assert.equal(resetWrites, 2);
    } finally {
      documents.update = updateDocument;
    }
    const stateAfter = await documents.getById("lorebook-manager", stateId);
    assert.deepEqual(stateAfter!.data, { compendiumId: resetCompendium.id, tidied: {}, attempts: {} });
    assert.equal(await countUntidied(resetCompendium.id), 2);
    assert.deepEqual((await untidiedEntryIds(["reset-book"])).sort(), ["reset-a", "reset-b"]);
    assert.deepEqual(books.at(-1)!.entries, resetEntries, "Recheck batch preserves applied content");
    assert.deepEqual(await resetScribeState(resetCompendium.id), { cleared: 0 }, "reset is idempotent");
    answer = (prompt) =>
      JSON.stringify({
        entries: ["Reset Alpha", "Reset Beta"].map((name) => ({
          id: shortId(prompt, name),
          summary: `${name} summary.`,
        })),
      });
    const fresh = await runScribeWeaver(resetCompendium.id);
    assert.equal(fresh.status, "done");
    assert.deepEqual(fresh.run!.entryIds!.sort(), ["reset-a", "reset-b"]);
    assert.equal(await countUntidied(resetCompendium.id), 0);
    // Recheck batch runs even when every entry already has a pending suggestion, replacing the old cards.
    const pendingBeforeForce = (await listProposals(documents, "pending"))
      .filter((proposal) => proposal.lorebookId === "reset-book")
      .map((proposal) => proposal.id);
    assert.equal(pendingBeforeForce.length, 2);
    await resetScribeState(resetCompendium.id);
    const forced = await runScribeWeaver(resetCompendium.id, { force: true });
    assert.equal(forced.status, "done");
    assert.deepEqual(forced.run!.entryIds!.sort(), ["reset-a", "reset-b"]);
    const pendingAfterForce = (await listProposals(documents, "pending")).filter(
      (proposal) => proposal.lorebookId === "reset-book",
    );
    assert.equal(pendingAfterForce.length, 2);
    for (const staleId of pendingBeforeForce) {
      const stored = (await listProposals(documents, "dismissed")).find((proposal) => proposal.id === staleId);
      assert.ok(stored, `Recheck batch must supersede replaced pending suggestion ${staleId}`);
    }

    // Deactivation clears every pending debounce timer and resolves all callers with the runtime unbound.
    await saveSettings(documents, { scribe: { trigger: "after_loresmith" } });
    const timerSpy = mock.method(globalThis, "setTimeout");
    const clearSpy = mock.method(globalThis, "clearTimeout");
    const pendingScribes = [
      scribeAfterLoresmith(archivedApplied, { waitMs: 60_000 }),
      scribeAfterLoresmith({ ...archivedApplied, lorebookId: "sheets", appliedEntryId: "stub" }, { waitMs: 60_000 }),
    ];
    await new Promise<void>((resolve) => setImmediate(resolve));
    const timers = timerSpy.mock.calls.map((call) => call.result);
    assert.equal(timers.length, 2);
    release();
    try {
      assert.doesNotThrow(stopScribeWeaver);
      assert.deepEqual(await Promise.all(pendingScribes), [null, null]);
      for (const timer of timers) assert.ok(clearSpy.mock.calls.some((call) => call.arguments[0] === timer));
      assert.doesNotThrow(stopScribeWeaver);
    } finally {
      stopScribeWeaver();
      timerSpy.mock.restore();
      clearSpy.mock.restore();
      release = configureLorebookManagerRuntime(runtime);
    }
    // A timer already dequeued when the runtime is unbound still settles its caller after the queue rejects.
    const unbound = scribeAfterLoresmith(archivedApplied, { waitMs: 60 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    assert.equal(await unbound, null);
    release = configureLorebookManagerRuntime(runtime);

    // Slice C1: placeholder renames (re-qualify, collision, manual-rename preservation, Undo), sparse abstention,
    // incoming location/faction & key-title target lookup, and malformed non-array links rejection.
    assert.equal(isPlaceholderEntryTitle("Entry 27"), true);
    assert.equal(isPlaceholderEntryTitle("Untitled #4"), true);
    assert.equal(isPlaceholderEntryTitle("Syliveera"), false);
    books.push({
      id: "c1-book",
      data: { name: "Harbor", category: "world" },
      entries: [
        {
          id: "c1-placeholder",
          name: "Entry 27",
          keys: ["Harbor Gate"],
          description: "Northern harbor gatehouse.",
          tag: "location",
          content: "Harbor Gatehouse watches incoming vessels from the north seawall.",
        },
        {
          id: "c1-sparse",
          name: "Tiny Note",
          keys: ["Tiny Note"],
          description: "",
          tag: "lore",
          content: "Brief.",
        },
        {
          id: "c1-guard",
          name: "Night Guard",
          keys: ["Harbor Gatehouse", "Night Guard"],
          description: "Watches the northern pier.",
          tag: "character",
          content: "Walks the seawall at dusk.",
        },
        {
          id: "c1-visitor",
          name: "Ferry Pilot",
          keys: ["Ferry Pilot"],
          description: "Steers the harbor ferry.",
          tag: "character",
          content: "Knows every shoal in the bay.",
        },
        {
          id: "c1-cafeteria",
          name: "Harbor Pier",
          keys: ["Harbor Pier"],
          description: "Busy ferry dock.",
          tag: "location",
          content: "Regular visitors include the Ferry Pilot and dockworkers.",
        },
      ],
    });
    const c1Compendium = await createCompendium(documents, { name: "C1 Harbor", lorebookIds: ["c1-book"] });
    // Even if Entry 27 already had an older crawlHash stored without placeholder version 7, it re-qualifies.
    assert.ok((await countUntidied(c1Compendium.id)) >= 4);
    answer = (prompt) => {
      if (!isLinks(prompt)) {
        const entries: Array<Record<string, unknown>> = [];
        for (const match of prompt.matchAll(/\[(e\d+)\] ([^\n]+)\n/g)) {
          const [, id, entryTitle] = match;
          if (entryTitle === "Entry 27") {
            entries.push({ id, name: "Harbor Gatehouse" });
          } else if (entryTitle === "Tiny Note") {
            // Explicit sparse abstention returns ID only.
            entries.push({ id });
          } else {
            entries.push({ id });
          }
        }
        return JSON.stringify({ entries });
      }
      const placeholderId = shortId(prompt, "Harbor Gatehouse");
      const guardId = shortId(prompt, "Night Guard");
      const visitorId = shortId(prompt, "Ferry Pilot");
      const pierId = shortId(prompt, "Harbor Pier");
      const gateTarget = /- (t\d+) Harbor Gatehouse/.exec(prompt)?.[1];
      const pierTarget = /- (t\d+) Harbor Pier/.exec(prompt)?.[1];
      return JSON.stringify({
        entries: [
          ...(placeholderId !== "e?" ? [{ id: placeholderId, links: [] }] : []),
          ...(guardId !== "e?" && gateTarget
            ? [{ id: guardId, links: [{ from: guardId, to: gateTarget, relation: "located_in" }] }]
            : []),
          ...(visitorId !== "e?" && pierTarget
            ? [{ id: visitorId, links: [{ from: visitorId, to: pierTarget, relation: "located_in" }] }]
            : []),
          ...(pierId !== "e?" ? [{ id: pierId, links: [] }] : []),
        ],
      });
    };
    const c1Run = await runScribeWeaver(c1Compendium.id);
    assert.equal(c1Run.status, "done");
    const c1Tidy = tidyPrompt();
    assert.match(c1Tidy, /\[e\d+\] Entry 27\nplaceholder title: yes/);
    const c1Links = linksPrompt();
    assert.match(
      c1Links,
      /\[e\d+\] Night Guard[\s\S]*?- t\d+ Harbor Gatehouse \(location\)/,
      "key matches target name",
    );
    assert.match(c1Links, /\[e\d+\] Ferry Pilot[\s\S]*?- t\d+ Harbor Pier \(location\)/, "location roster offers Pier");
    const c1Pending = (await listProposals(documents, "pending")).filter((p) => p.lorebookId === "c1-book");
    const renameProp = c1Pending.find((p) => p.targetEntryId === "c1-placeholder")!;
    assert.equal(renameProp.patch.name, "Harbor Gatehouse");
    assert.equal(await countUntidied(c1Compendium.id), 0, "sparse abstention marks Tiny Note tidied without retries");
    assert.deepEqual(narrowPatch(renameProp.patch, { name: "  North Gatehouse  " }), { name: "North Gatehouse" });
    // Apply rename + undo back to Entry 27.
    const appliedRename = await applyProposal(runtime, renameProp.id);
    const placeholderEntry = books.at(-1)!.entries.find((e) => e.id === "c1-placeholder")!;
    assert.equal(placeholderEntry.name, "Harbor Gatehouse");
    assert.ok(
      !(await untidiedEntryIds(["c1-book"], c1Compendium.id)).includes("c1-placeholder"),
      "a rename-only Apply stays tidied",
    );
    await undoProposal(runtime, appliedRename.id);
    assert.equal(placeholderEntry.name, "Entry 27");
    // Collision & manual rename guards at Apply time.
    const collisionProp = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "c1-book",
      targetEntryId: "c1-placeholder",
      entryName: "Entry 27",
      patch: { name: "Night Guard" },
      source: "scribe_weaver",
    });
    await assert.rejects(
      () => applyProposal(runtime, collisionProp.id),
      /Another entry in this lorebook already has that title/,
    );
    // A title a waiting card will give, another entry's rename or a new entry in the same book, is taken too: two
    // cards in Review can't both end up with one title (H2-5.3).
    await dismissProposal(documents, collisionProp.id);
    answer = (prompt) =>
      isLinks(prompt)
        ? JSON.stringify({ entries: [] })
        : JSON.stringify({
            entries: [...prompt.matchAll(/\[(e\d+)\] ([^\n]+)\n/g)].map((m) => ({
              id: m[1],
              ...(m[2] === "Entry 27" ? { name: "North Gatehouse" } : {}),
            })),
          });
    const sparseRename = {
      kind: "update_entry",
      targetEntryId: "c1-sparse",
      entryName: "Tiny Note",
      patch: { name: "north gatehouse" },
    } as const;
    for (const { waiting, run, taken, why } of [
      { waiting: sparseRename, run: {}, taken: true, why: "another entry's waiting rename" },
      {
        waiting: sparseRename,
        run: { force: true },
        taken: true,
        why: "also when Recheck replaces only batched cards",
      },
      {
        waiting: sparseRename,
        run: { entryIds: ["c1-sparse", "c1-placeholder"], targeted: true },
        taken: true,
        why: "also when its entry is in the same batch",
      },
      {
        waiting: { ...sparseRename, entryName: "Old Note" },
        run: {},
        taken: false,
        why: "not a rename Apply would drop (the entry was renamed meanwhile)",
      },
      {
        waiting: { ...sparseRename, targetEntryId: "c1-placeholder", entryName: "Entry 27" },
        run: { targeted: true },
        taken: false,
        why: "not the entry's own waiting rename",
      },
      {
        waiting: { kind: "create_entry", entryName: "North Gatehouse", patch: { content: "Type: Gatehouse" } },
        run: {},
        taken: true,
        why: "a waiting new entry",
      },
    ] as const) {
      const card = await createProposal(documents, {
        ...waiting,
        lorebookId: "c1-book",
        source: "scribe_weaver",
        compendiumId: c1Compendium.id,
      });
      await resetScribeState(c1Compendium.id);
      const reserved = await runScribeWeaver(c1Compendium.id, { entryIds: ["c1-placeholder"], ...run });
      assert.equal(reserved.status, "done", reserved.detail ?? "");
      assert.deepEqual(
        reserved.run!.skipped.find((item) => item.name.startsWith("Entry 27")),
        taken ? { name: "Entry 27 → North Gatehouse", why: "title already used in lorebook" } : undefined,
        `taken: ${why}`,
      );
      for (const proposal of await listProposals(documents, "pending")) {
        if (proposal.id === card.id || proposal.targetEntryId === "c1-placeholder") {
          await dismissProposal(documents, proposal.id);
        }
      }
    }
    // Malformed non-array `links` leaves entry untidied rather than counting as answered.
    const visitorPending = c1Pending.find((p) => p.targetEntryId === "c1-visitor");
    if (visitorPending) await dismissProposal(documents, visitorPending.id);
    const c1BadLinksEntry = books.at(-1)!.entries.find((e) => e.id === "c1-visitor")!;
    delete c1BadLinksEntry.relationships;
    await saveSettings(documents, {});
    await resetScribeState(c1Compendium.id);
    answer = (prompt) => {
      if (!isLinks(prompt)) {
        return JSON.stringify({
          entries: [...prompt.matchAll(/\[(e\d+)\] ([^\n]+)\n/g)].map((m) => ({
            id: m[1],
            ...(m[2] === "Entry 27" ? { name: "North Gatehouse" } : {}),
          })),
        });
      }
      return JSON.stringify({ entries: [{ id: shortId(prompt, "Ferry Pilot"), links: "not-an-array" }] });
    };
    const badLinksRun = await runScribeWeaver(c1Compendium.id, { entryIds: ["c1-visitor", "c1-cafeteria"] });
    assert.equal(badLinksRun.status, "done");
    assert.ok((await untidiedEntryIds(["c1-book"])).includes("c1-visitor"));
    // The same book can use a different template in a different Compendium's Scribe run.
    const worldSheets = await createCompendium(documents, {
      name: "Different sheets",
      lorebookIds: ["sheets"],
      overrides: {
        world: { placement: (await getSettings(documents)).placement, sheets: { character: ["World-specific field"] } },
      },
    });
    answer = (text) =>
      JSON.stringify({ entries: [...text.matchAll(/^\[(e\d+)\] (.+)$/gm)].map((match) => ({ id: match[1] })) });
    await runScribeWeaver(worldSheets.id, { entryIds: ["kakashi"] });
    assert.match(tidyPrompt(), /missing sheet lines: World-specific field/);
    const detached = await createProposal(documents, {
      kind: "update_entry",
      source: "scribe_weaver",
      compendiumId: worldSheets.id,
      lorebookId: "sheets",
      targetEntryId: "kakashi",
      entryName: "Kakashi",
      patch: { fieldEdits: [] },
    });
    assert.deepEqual(
      (await scribeSettingsForProposal(detached)).sheets.character,
      ["World-specific field"],
      "proposal ownership survives missing or expired run history",
    );
    assert.ok(
      !(await getSettings(documents)).sheets.character?.includes("World-specific field"),
      "scoped Scribe templates never change global defaults",
    );

    // ── D3b-1: Apply for fill cards, the stale check on every apply, stub placeholders, full content in Review. ──
    books[0]!.entries.push({
      id: "fill-target",
      name: "Brannoc",
      keys: ["Brannoc"],
      tag: "character",
      description: "A ferryman",
      content: "Role: Ferryman\nCurrently: At the dock",
    });
    const fillTarget = entry("fill-target");
    const brannocCard = (patch: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      createProposal(documents, {
        kind: "update_entry",
        lorebookId: "court",
        targetEntryId: "fill-target",
        entryName: "Brannoc",
        patch,
        source: "scribe_weaver",
        ...extra,
      });
    // An ordinary Scribe card only fills blanks: a written description and an existing line stay.
    const plainScribe = await brannocCard({
      description: "Brannoc rows the black river",
      fieldEdits: [
        { field: "Currently", from: "At the dock", to: "On the river" },
        { field: "Age", from: null, to: "40" },
      ],
    });
    await applyProposal(runtime, plainScribe.id);
    assert.equal(fillTarget.description, "A ferryman");
    assert.match(String(fillTarget.content), /Currently: At the dock/);
    assert.match(String(fillTarget.content), /Age: 40/);
    // A fill may replace a line it saw and the description; a line written after it was made stays.
    const fillCard = await brannocCard(
      {
        description: "Brannoc rows the black river",
        fieldEdits: [
          { field: "Currently", from: "At the dock", to: "On the river" },
          { field: "Age", from: null, to: "41" },
        ],
      },
      { fill: true },
    );
    assert.equal((await listProposals(documents, "pending")).find((p) => p.id === fillCard.id)!.fill, true);
    await applyProposal(runtime, fillCard.id);
    assert.equal(fillTarget.description, "Brannoc rows the black river");
    assert.match(String(fillTarget.content), /Currently: On the river/);
    assert.match(String(fillTarget.content), /Age: 40/, "a fill never overwrites a line it didn't see");
    // A line that changed since the card was made: refused by name; leaving that line out applies the rest.
    const staleFill = await brannocCard(
      {
        fieldEdits: [
          { field: "Currently", from: "At the dock", to: "Home" },
          { field: "Mood", from: null, to: "Calm" },
        ],
      },
      { fill: true },
    );
    await assert.rejects(
      () => applyProposal(runtime, staleFill.id),
      /“Currently” changed since this suggestion was made/,
    );
    await applyProposal(
      runtime,
      staleFill.id,
      { fieldEdits: [{ field: "Mood", from: null, to: "Calm" }] },
      staleFill.revision,
    );
    assert.match(String(fillTarget.content), /Mood: Calm/);
    assert.match(String(fillTarget.content), /Currently: On the river/);
    // The same check guards a Loresmith card applied by hand.
    const staleLoresmith = await brannocCard(
      { fieldEdits: [{ field: "Currently", from: "At the dock", to: "Asleep" }] },
      { source: "loresmith" },
    );
    await assert.rejects(() => applyProposal(runtime, staleLoresmith.id), /“Currently” changed/);
    await dismissProposal(documents, staleLoresmith.id);
    // A stub's placeholder description counts as blank for ordinary Scribe.
    books[0]!.entries.push({
      id: "stub-target",
      name: "Wren",
      keys: ["Wren"],
      tag: "character",
      description: stubPlaceholderDescription("Wren", "card"),
      content: "",
    });
    const stubScribe = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "court",
      targetEntryId: "stub-target",
      entryName: "Wren",
      patch: { description: "Wren keeps the lighthouse" },
      source: "scribe_weaver",
    });
    await applyProposal(runtime, stubScribe.id);
    assert.equal(entry("stub-target").description, "Wren keeps the lighthouse", "a stub's placeholder counts as blank");
    // …also when Scribe reads the entry: its prompt shows no summary, so Scribe can write one.
    const stubNode = { ...completeNode, description: stubPlaceholderDescription(completeNode.name, "persona") };
    assert.match(
      scribeUserPrompt([stubNode], (ref) => ref),
      /summary: \(none\)/,
    );
    // A field listed twice: edits read and write the first line, so an unchanged first line is not "stale".
    fillTarget.content = "Role: Ferryman\nNote: Owes the Court\nNote: Hates bells";
    const twice = await brannocCard(
      { fieldEdits: [{ field: "Note", from: "Owes the Court", to: "Paid the Court" }] },
      { fill: true },
    );
    await applyProposal(runtime, twice.id);
    assert.match(String(fillTarget.content), /Note: Paid the Court\nNote: Hates bells/);
    // A line deleted since the card was made is a change; so is a symbol-only placeholder that got a value.
    const deletedLine = await brannocCard(
      { fieldEdits: [{ field: "Role", from: "Ferryman", to: "Boatwright" }] },
      { fill: true },
    );
    fillTarget.content = "Note: Paid the Court";
    await assert.rejects(() => applyProposal(runtime, deletedLine.id), /“Role” changed/);
    await dismissProposal(documents, deletedLine.id);
    fillTarget.content = "Role: —";
    const placeholderLine = await brannocCard(
      { fieldEdits: [{ field: "Role", from: "—", to: "Boatwright" }] },
      { fill: true },
    );
    fillTarget.content = "Role: ?";
    await assert.rejects(() => applyProposal(runtime, placeholderLine.id), /“Role” changed/);
    await dismissProposal(documents, placeholderLine.id);
    // A blank line counts as missing: ordinary Scribe fills "Age:" and "Mood: —".
    fillTarget.content = "Role: Ferryman\nAge:\nMood: —";
    const blanks = await brannocCard({
      description: "kept out",
      fieldEdits: [
        { field: "Age", from: "", to: "41" },
        { field: "Mood", from: "—", to: "Calm" },
      ],
    });
    await applyProposal(runtime, blanks.id);
    assert.match(String(fillTarget.content), /Age: 41/);
    assert.match(String(fillTarget.content), /Mood: Calm/);
    for (const extra of [{ fill: true }, { source: "loresmith" }]) {
      fillTarget.content = "Age:   ";
      const staleBlank = await brannocCard({ fieldEdits: [{ field: "Age", from: "", to: "42" }] }, extra);
      fillTarget.content = "Age: 39";
      await assert.rejects(() => applyProposal(runtime, staleBlank.id), /Nothing is left to apply|“Age” changed/);
      assert.equal(fillTarget.content, "Age: 39");
      await dismissProposal(documents, staleBlank.id);
    }
    fillTarget.content = "Age: 41";
    // A card whose line edits all fell away keeps no empty "Field edits" in its record.
    const allDropped = await brannocCard({
      tag: "boatman",
      fieldEdits: [{ field: "Age", from: null, to: "50" }],
    });
    fillTarget.tag = "";
    const droppedRecord = await applyProposal(runtime, allDropped.id);
    assert.equal(fillTarget.tag, "boatman");
    assert.ok(!("fieldEdits" in droppedRecord.patch), "no empty Field edits row on the applied card");
    // Review edits the whole entry text: line breaks stay, ends are trimmed, nothing is cut at 400 characters.
    const longContent = `Role: Smith\n${"Forges blades for the Court. ".repeat(30)}`.trim();
    const createCard = await createProposal(documents, {
      kind: "create_entry",
      lorebookId: "court",
      entryName: "Ilsa",
      patch: { content: longContent, keys: ["Ilsa"], tag: "character" },
      source: "scribe_weaver",
    });
    assert.equal(
      narrowPatch(createCard.patch, { ...createCard.patch, content: "  Role: Smith\nTall.  " }).content,
      "Role: Smith\nTall.",
    );
    assert.equal(narrowPatch(createCard.patch, { ...createCard.patch, content: "   " }).content, undefined);
    await applyProposal(
      runtime,
      createCard.id,
      { ...createCard.patch, content: `${longContent}\nEdited in Review.` },
      createCard.revision,
    );
    const ilsa = books[0]!.entries.find((item) => item.name === "Ilsa")!;
    assert.ok(String(ilsa.content).length > 400 && String(ilsa.content).endsWith("Edited in Review."));
    const blankEntry = {
      id: "blank-age",
      name: "Mara",
      tag: "character",
      description: "A guard",
      keys: ["Mara"],
      content: "Mara is 30 years old.\nAge:   ",
    };
    books.push({ id: "blank-book", data: { name: "Blank sheets" }, entries: [blankEntry] });
    await saveSettings(documents, { sheets: { character: ["Age"] } });
    const blankWorld = await createCompendium(documents, { name: "Blank sheets", lorebookIds: ["blank-book"] });
    answer = (prompt) =>
      JSON.stringify({
        entries: [
          {
            id: shortId(prompt, "Mara"),
            ...(isLinks(prompt) ? { links: [] } : { fields: [{ field: "Age", value: "30" }] }),
          },
        ],
      });
    const blankRun = await runScribeWeaver(blankWorld.id);
    assert.equal(blankRun.status, "done");
    assert.match(tidyPrompt(), /missing sheet lines: Age/);
    const blankCard = (await listProposals(documents, "pending")).find((p) => p.targetEntryId === "blank-age")!;
    assert.deepEqual(blankCard.patch.fieldEdits, [{ field: "Age", from: "", to: "30" }]);
    await applyProposal(runtime, blankCard.id);
    assert.match(blankEntry.content, /Age:\s+30$/);

    // ── D3b-5 item 10: the Weaver names both ends; a backwards answer is saved on its source entry. ──
    const anna: Record<string, unknown> = {
      id: "lk-anna",
      name: "Anabelle",
      keys: ["Anabelle"],
      tag: "character",
      description: "A river guide.",
      content: "Anabelle is a Human who guides boats with Calra.",
    };
    books.push({
      id: "link-book",
      data: { name: "River lore", category: "world" },
      entries: [
        {
          id: "lk-human",
          name: "Human",
          keys: ["Human"],
          tag: "species",
          description: "A people of the river towns.",
          content: "Humans settle the river towns; Anabelle is one of them.",
        },
        anna,
        {
          id: "lk-calra",
          name: "Calra",
          keys: ["Calra"],
          tag: "character",
          description: "A fisher.",
          content: "Calra fishes at dawn.",
        },
        {
          id: "lk-town",
          name: "Riverford",
          keys: ["Riverford"],
          tag: "location",
          description: "A river town.",
          content: "Riverford has a Tavern by the docks, and Anabelle rows past it.",
        },
        {
          id: "lk-tavern",
          name: "Tavern",
          keys: ["Tavern"],
          tag: "location",
          description: "A dockside inn.",
          content: "The Tavern serves fish.",
          relationships: { "lk-town": "located_in" },
        },
      ],
    });
    const linkWorld = await createCompendium(documents, { name: "River lore", lorebookIds: ["link-book"] });
    answer = (prompt) => {
      if (!isLinks(prompt)) {
        return JSON.stringify({ entries: [...prompt.matchAll(/\[(e\d+)\] /g)].map((match) => ({ id: match[1] })) });
      }
      const t = (name: string) => new RegExp(`- (t\\d+) ${name} `).exec(prompt)?.[1] ?? "t?";
      const human = shortId(prompt, "Human");
      const guide = shortId(prompt, "Anabelle");
      const town = shortId(prompt, "Riverford");
      return JSON.stringify({
        entries: [
          // Human's own item names Anabelle as the source: Anabelle is_a Human, saved on Anabelle.
          { id: human, links: [{ from: t("Anabelle"), relation: "is_a", to: human }] },
          {
            id: guide,
            links: [
              { from: guide, relation: "is_a", to: t("Human") },
              { from: t("Calra"), relation: "ally_of", to: guide },
            ],
          },
          { id: town, links: [{ to: t("Anabelle"), relation: "located_in" }] },
        ],
      });
    };
    const linkRun = await runScribeWeaver(linkWorld.id);
    assert.equal(linkRun.status, "done");
    const riverLinks = linksPrompt();
    assert.match(
      riverLinks,
      /\] Riverford\n[^[]*linked from: Tavern \(located_in\)\n/,
      "the prompt shows incoming links",
    );
    assert.ok(!/\] Riverford\n[^[]*- t\d+ Tavern /.test(riverLinks), "an entry linked to it isn't offered again");
    assert.match(riverLinks, /\] Human\n[^[]*linked from: \(none\)\n/);
    assert.deepEqual(
      linkRun.run!.skipped.map(({ name, why }) => `${name}: ${why}`).sort(),
      [
        "Anabelle → Human: already suggested with Human",
        `Riverford: ? → ${/- (t\d+) Anabelle /.exec(riverLinks)?.[1]}: doesn't name this entry at one end`,
      ].sort(),
      "one link per pair in a batch; an answer naming one end has no direction to trust",
    );
    const riverCards = (await listProposals(documents, "pending")).filter((p) => p.lorebookId === "link-book");
    const humanCard = riverCards.find((p) => p.targetEntryId === "lk-human")!;
    assert.deepEqual(humanCard.patch.addLinks, [
      { key: "lk-anna", relation: "is_a", name: "Anabelle", direction: "in" },
    ]);
    assert.deepEqual(
      riverCards.find((p) => p.targetEntryId === "lk-anna")!.patch.addLinks,
      [{ key: "lk-calra", relation: "ally_of", name: "Calra" }],
      "a both-ways relation answered backwards stays on the answering entry",
    );
    assert.ok(!riverCards.some((p) => p.targetEntryId === "lk-town"), "Riverford's one-ended answer made no card");
    const appliedHuman = await applyProposal(runtime, humanCard.id);
    assert.deepEqual(anna.relationships, { "lk-human": "is_a" }, "Apply saves the link on its source, Anabelle");
    const callsBeforeRecheck = prompts.length;
    answer = () => '{"entries": []}';
    const recheck = await runScribeWeaver(linkWorld.id, { entryIds: ["lk-human"], targeted: true, mode: "weaver" });
    assert.equal(recheck.status, "done");
    // Node tools list the stored link for correction (R1 Part 2), so the call is made; Anabelle is no target.
    assert.equal(prompts.length, callsBeforeRecheck + 1, "a stored link to check: the links call is made");
    const recheckPrompt = linksPrompt();
    assert.match(recheckPrompt, /\] Human\nsummary: [^\n]*\ntag: [^\n]*\nstored links:\n- l1 Anabelle is_a Human\n/);
    assert.ok(!/- t\d+ Anabelle /.test(recheckPrompt), "Anabelle now links to Human: not offered to it again");
    assert.equal(recheck.run!.proposals, 0, "no correction answered, no card");
    await undoProposal(runtime, appliedHuman.id);
    assert.deepEqual(anna.relationships ?? {}, {}, "Undo takes the link off Anabelle again");

    // Incoming links and their source: never written on a locked entry; a shortcut beside a rung suggested in the same
    // answer is caught; a bare "needs" gate counts as linked but isn't shown as a link.
    const place = (id: string, name: string, content: string, extra: Record<string, unknown> = {}) => ({
      id,
      name,
      keys: [name],
      tag: "location",
      description: `${name}, a place.`,
      content,
      ...extra,
    });
    books.push({
      id: "realm-book",
      data: { name: "Realm lore", category: "world" },
      entries: [
        place("rk-kingdom", "Kingdom", "The Kingdom holds the District, the Shop, the Vault and the Warden."),
        place("rk-district", "District", "The District lies in the Kingdom."),
        place("rk-shop", "Shop", "The Shop trades across the Kingdom.", {
          relationships: { "rk-district": "located_in" },
        }),
        place("rk-vault", "Vault", "The Vault keeps the Kingdom's gold.", { locked: true }),
        {
          ...place("rk-warden", "Warden", "The Warden guards the Kingdom.", {
            relationships: { "rk-kingdom": "needs" },
          }),
          tag: "character",
        },
      ],
    });
    const realmWorld = await createCompendium(documents, { name: "Realm lore", lorebookIds: ["realm-book"] });
    answer = (prompt) => {
      if (!isLinks(prompt)) {
        return JSON.stringify({ entries: [...prompt.matchAll(/\[(e\d+)\] /g)].map((match) => ({ id: match[1] })) });
      }
      const t = (name: string) => new RegExp(`- (t\\d+) ${name} `).exec(prompt)?.[1] ?? "t?";
      const kingdom = shortId(prompt, "Kingdom");
      return JSON.stringify({
        entries: [
          {
            id: kingdom,
            links: ["District", "Shop", "Vault"].map((name) => ({
              from: t(name),
              relation: "located_in",
              to: kingdom,
            })),
          },
        ],
      });
    };
    const realmRun = await runScribeWeaver(realmWorld.id);
    assert.equal(realmRun.status, "done");
    const realmLinks = linksPrompt();
    assert.match(realmLinks, /\] Kingdom\n[^[]*linked from: \(none\)\n/, "a bare gate isn't shown as a link");
    assert.ok(!/\] Kingdom\n[^[]*- t\d+ Warden /.test(realmLinks), "the gated Warden isn't offered as a target");
    const realmSkipped = realmRun.run!.skipped.map(({ name, why }) => `${name}: ${why}`);
    assert.ok(realmSkipped.includes("Vault → Kingdom: Vault is locked"), realmSkipped.join("; "));
    assert.ok(realmSkipped.includes("Shop → Kingdom: already under District"), realmSkipped.join("; "));
    const kingdomCard = (await listProposals(documents, "pending")).find((p) => p.targetEntryId === "rk-kingdom")!;
    assert.deepEqual(kingdomCard.patch.addLinks, [
      { key: "rk-district", relation: "located_in", name: "District", direction: "in" },
    ]);

    // R1 slice 6: member_of is no ladder (a guard serves the Watch and is sworn to the Order above it too), and a
    // shortcut is never judged through the link in question: in a located_in loop, the Quarter reaches the City only
    // back through the Harbor's own new link, so it is no lower rung.
    books.push({
      id: "watch-book",
      data: { name: "Watch lore", category: "world" },
      entries: [
        { ...place("wt-order", "Order", "The Order commands the Watch."), tag: "faction" },
        {
          ...place("wt-watch", "Watch", "The Watch answers to the Order.", {
            relationships: { "wt-order": "member_of" },
          }),
          tag: "faction",
        },
        {
          ...place("wt-guard", "Guard", "The Guard serves the Watch and is sworn to the Order.", {
            relationships: { "wt-watch": "member_of" },
          }),
          tag: "character",
        },
        place("wt-city", "City", "The City is a great port."),
        place("wt-quarter", "Quarter", "The Quarter lies in the Harbor.", {
          relationships: { "wt-harbor": "located_in" },
        }),
        place("wt-harbor", "Harbor", "The Harbor lies in the Quarter, in the City.", {
          relationships: { "wt-quarter": "located_in" },
        }),
      ],
    });
    const watchWorld = await createCompendium(documents, { name: "Watch lore", lorebookIds: ["watch-book"] });
    answer = (prompt) => {
      if (!isLinks(prompt)) {
        return JSON.stringify({ entries: [...prompt.matchAll(/\[(e\d+)\] /g)].map((match) => ({ id: match[1] })) });
      }
      const t = (name: string) => new RegExp(`- (t\\d+) ${name} `).exec(prompt)?.[1] ?? "t?";
      const linksFor = (own: string, relation: string, to: string) =>
        prompt.includes(`] ${own}\n`)
          ? [{ id: shortId(prompt, own), links: [{ from: shortId(prompt, own), relation, to: t(to) }] }]
          : [];
      return JSON.stringify({
        entries: [...linksFor("Guard", "member_of", "Order"), ...linksFor("Harbor", "located_in", "City")],
      });
    };
    const watchRun = await runScribeWeaver(watchWorld.id);
    assert.equal(watchRun.status, "done");
    const watchSkipped = watchRun.run!.skipped.map(({ name, why }) => `${name}: ${why}`);
    assert.ok(!watchSkipped.some((line) => line.includes("already under")), watchSkipped.join("; "));
    const watchPending = await listProposals(documents, "pending");
    assert.deepEqual(watchPending.find((p) => p.targetEntryId === "wt-guard")?.patch.addLinks, [
      { key: "wt-order", relation: "member_of", name: "Order" },
    ]);
    assert.deepEqual(watchPending.find((p) => p.targetEntryId === "wt-harbor")?.patch.addLinks, [
      { key: "wt-city", relation: "located_in", name: "City" },
    ]);

    // R1 slice 8: Node tools list an entry's stored links both ways, an id on each the Weaver may correct (not
    // part_of, not one a locked entry holds); each correction becomes a change card on the entry that stores the link.
    books.push({
      id: "fix-book",
      data: { name: "Fleet lore", category: "world" },
      entries: [
        {
          ...place("fx-ship", "Ship", "The Ship sails with the Fleet.", {
            relationships: { "fx-fleet": "leads", "fx-dock": "located_in" },
          }),
        },
        {
          ...place("fx-fleet", "Fleet", "The Fleet is based at the Port.", {
            relationships: { "fx-banner": "owns", "fx-rival": "rival_of", "far-isle": "near" },
          }),
          tag: "faction",
        },
        { ...place("fx-banner", "Banner", "The Fleet's banner."), tag: "item" },
        place("fx-port", "Port", "The Port is the Fleet's home.", { relationships: { "fx-fleet": "located_in" } }),
        { ...place("fx-crew", "Crew", "The Crew.", { relationships: { "fx-ship": "ally_of" } }), tag: "faction" },
        place("fx-temple", "Temple", "A shrine aboard.", { relationships: { "fx-ship": "part_of" } }),
        place("fx-vault", "Vault", "The Ship's vault.", { relationships: { "fx-ship": "belongs_to" }, locked: true }),
        place("fx-dock", "Dock", "The Dock.", { locked: true }),
        {
          ...place("fx-rival", "Rival Fleet", "A rival navy.", { relationships: { "fx-fleet": "rival_of" } }),
          tag: "faction",
        },
      ],
    });
    // A book outside the Compendium: a link into it is not shown to the Weaver.
    books.push({
      id: "far-book",
      data: { name: "Far lore", category: "world" },
      entries: [place("far-isle", "Far Isle", "An island.")],
    });
    const fleetWorld = await createCompendium(documents, { name: "Fleet lore", lorebookIds: ["fix-book"] });
    const linkIdOf = (prompt: string, line: string) => new RegExp(`- (l\\d+) ${line}\\n`).exec(prompt)?.[1] ?? "l?";
    answer = (prompt) => {
      if (!isLinks(prompt)) return '{"entries": []}';
      const shipLeads = linkIdOf(prompt, "Ship leads Fleet");
      return JSON.stringify({
        entries: [
          {
            id: shortId(prompt, "Ship"),
            links: [],
            corrections: [
              { link: shipLeads, action: "retype", relation: "member_of" },
              { link: shipLeads, action: "merge" },
              { link: linkIdOf(prompt, "Crew ally_of Ship"), action: "remove" },
              { link: "l99", action: "remove" },
              // Turned around, Dock (locked) would hold the link.
              { link: linkIdOf(prompt, "Ship located_in Dock"), action: "flip" },
            ],
          },
          {
            id: shortId(prompt, "Fleet"),
            links: [],
            corrections: [
              { link: linkIdOf(prompt, "Port located_in Fleet"), action: "flip" },
              { link: shipLeads, action: "flip" },
              // An owns from before R1 does nothing; one flip with its relation turns it into belongs_to.
              { link: linkIdOf(prompt, "Fleet owns Banner"), action: "flip", relation: "belongs_to" },
              // Listed under Ship only, so not Fleet's to correct.
              { link: linkIdOf(prompt, "Crew ally_of Ship"), action: "remove" },
              { link: linkIdOf(prompt, "Fleet rival_of Rival Fleet"), action: "remove" },
            ],
          },
          {
            id: shortId(prompt, "Rival Fleet"),
            links: [],
            corrections: [{ link: linkIdOf(prompt, "Rival Fleet rival_of Fleet"), action: "remove" }],
          },
        ],
      });
    };
    const fixRun = await runScribeWeaver(fleetWorld.id, {
      entryIds: ["fx-ship", "fx-fleet"],
      targeted: true,
      mode: "weaver",
    });
    assert.equal(fixRun.status, "done");
    const fixPrompt = linksPrompt();
    assert.match(
      fixPrompt,
      /\] Ship\n[^[]*stored links:\n- l\d+ Ship leads Fleet\n- l\d+ Ship located_in Dock\n- l\d+ Crew ally_of Ship\n/,
    );
    assert.match(fixPrompt, /\n- Temple part_of Ship\n/, "part_of is listed without an id");
    assert.match(fixPrompt, /\n- Vault belongs_to Ship\n/, "a link a locked entry holds has no id");
    assert.match(fixPrompt, /\] Fleet\n[^[]*stored links:\n[^[]*targets:\n/, "Fleet is listed for its stored links");
    assert.equal(
      linkIdOf(fixPrompt, "Ship leads Fleet"),
      /\] Fleet\n[^[]*- (l\d+) Ship leads Fleet\n/.exec(fixPrompt)?.[1],
      "one id per link, under both entries",
    );
    assert.ok(
      fixRun.run!.skipped.some(({ name, why }) => name === "Ship: l99" && why === "not a listed link"),
      JSON.stringify(fixRun.run!.skipped),
    );
    const crewId = linkIdOf(fixPrompt, "Crew ally_of Ship");
    assert.ok(
      fixRun.run!.skipped.some(({ name, why }) => name === `Fleet: ${crewId}` && why === "not a listed link"),
      JSON.stringify(fixRun.run!.skipped),
    );
    assert.ok(
      fixRun.run!.skipped.some(({ name, why }) => name === "Ship located_in Dock" && why === "Dock is locked"),
      JSON.stringify(fixRun.run!.skipped),
    );
    assert.ok(
      fixRun.run!.skipped.some(({ name, why }) => name === "Ship leads Fleet" && why === 'unknown correction "merge"'),
      JSON.stringify(fixRun.run!.skipped),
    );
    const fixCards = (await listProposals(documents, "pending")).filter((p) => p.kind === "change_links");
    const writesOn = (holder: string, key?: string) =>
      fixCards.find((p) => p.targetEntryId === holder && (!key || (p.patch.change as { key: string }).key === key))
        ?.patch.writes;
    assert.equal(fixCards.length, 5, "the second correction of one link is left out");
    assert.doesNotMatch(fixPrompt, /Far Isle|far-isle/, "a link outside the Compendium isn't listed");
    assert.match(fixPrompt, /\n- l\d+ Fleet rival_of Rival Fleet\n/);
    assert.doesNotMatch(fixPrompt, /Rival Fleet rival_of Fleet/, "an identical lateral copy is listed once");
    assert.deepEqual(writesOn("fx-fleet", "fx-rival"), [
      { entryId: "fx-rival", key: "fx-fleet", from: "rival_of", to: null },
      { entryId: "fx-fleet", key: "fx-rival", from: "rival_of", to: null },
    ]);
    // A waiting change card doesn't keep its entry from ordinary tidying.
    assert.ok((await untidiedEntryIds(["fix-book"], fleetWorld.id)).includes("fx-crew"));
    assert.match(fixPrompt, /\] Fleet\n[^[]*stored links:\n- l\d+ Fleet owns Banner\n/, "an inert owns gets an id");
    assert.deepEqual(writesOn("fx-fleet", "fx-banner"), [
      { entryId: "fx-banner", key: "fx-fleet", from: null, to: "belongs_to" },
      { entryId: "fx-fleet", key: "fx-banner", from: "owns", to: null },
    ]);
    assert.deepEqual(writesOn("fx-ship"), [{ entryId: "fx-ship", key: "fx-fleet", from: "leads", to: "member_of" }]);
    assert.deepEqual(writesOn("fx-crew"), [{ entryId: "fx-crew", key: "fx-ship", from: "ally_of", to: null }]);
    assert.deepEqual(writesOn("fx-port"), [
      { entryId: "fx-fleet", key: "fx-port", from: null, to: "located_in" },
      { entryId: "fx-port", key: "fx-fleet", from: "located_in", to: null },
    ]);
    assert.equal(fixRun.run!.proposals, 5);
    // Asked again, a link whose correction waits isn't corrected twice.
    const again = await runScribeWeaver(fleetWorld.id, { entryIds: ["fx-ship"], targeted: true, mode: "weaver" });
    assert.ok(again.run!.skipped.some(({ why }) => why === "a correction of it already waits in Review"));
    assert.equal(again.run!.proposals, 0);
    // From Rival Fleet, its copy of the rival_of link is the same link: the card waiting on Fleet's copy blocks it.
    const fromRival = await runScribeWeaver(fleetWorld.id, { entryIds: ["fx-rival"], targeted: true, mode: "weaver" });
    assert.match(linksPrompt(), /\] Rival Fleet\n[^[]*stored links:\n- l\d+ Rival Fleet rival_of Fleet\n/);
    assert.ok(
      fromRival.run!.skipped.some(
        ({ name, why }) =>
          name === "Rival Fleet rival_of Fleet" && why === "a correction of it already waits in Review",
      ),
      JSON.stringify(fromRival.run!.skipped),
    );
    assert.equal(fromRival.run!.proposals, 0);
    // A change card applies through Review like any other, and Undo puts the link back.
    const portCard = fixCards.find((p) => p.targetEntryId === "fx-port")!;
    const portApplied = await applyProposal(runtime, portCard.id);
    const fleetEntry = books.find((book) => book.id === "fix-book")!.entries.find((e) => e.id === "fx-fleet")!;
    const portEntry = books.find((book) => book.id === "fix-book")!.entries.find((e) => e.id === "fx-port")!;
    assert.deepEqual(fleetEntry.relationships, {
      "fx-banner": "owns",
      "fx-rival": "rival_of",
      "far-isle": "near",
      "fx-port": "located_in",
    });
    assert.deepEqual(portEntry.relationships, {});
    await undoProposal(runtime, portApplied.id);
    assert.deepEqual(portEntry.relationships, { "fx-fleet": "located_in" });
    assert.deepEqual(fleetEntry.relationships, { "fx-banner": "owns", "fx-rival": "rival_of", "far-isle": "near" });

    // No cap on links per entry (D3b-6): a hub keeps every grounded link the answer names.
    const members = ["Ada", "Bram", "Cole", "Dora", "Esk"];
    books.push({
      id: "guild-book",
      data: { name: "Guild lore", category: "world" },
      entries: [
        place("gd-guild", "Guild", `The Guild's members are ${members.join(", ")}.`, { tag: "faction" }),
        ...members.map((name) => ({
          ...place(`gd-${name.toLowerCase()}`, name, `${name} belongs to the Guild.`),
          tag: "character",
        })),
      ],
    });
    const guildWorld = await createCompendium(documents, { name: "Guild lore", lorebookIds: ["guild-book"] });
    answer = (prompt) => {
      if (!isLinks(prompt)) {
        return JSON.stringify({ entries: [...prompt.matchAll(/\[(e\d+)\] /g)].map((match) => ({ id: match[1] })) });
      }
      const t = (name: string) => new RegExp(`- (t\\d+) ${name} `).exec(prompt)?.[1] ?? "t?";
      const guild = shortId(prompt, "Guild");
      return JSON.stringify({
        entries: [{ id: guild, links: members.map((name) => ({ from: t(name), relation: "member_of", to: guild })) }],
      });
    };
    assert.equal((await runScribeWeaver(guildWorld.id)).status, "done");
    assert.doesNotMatch(WEAVER_SYSTEM, /at most \d+ links/u, "the Weaver's system prompt sets no link cap");
    const guildCard = (await listProposals(documents, "pending")).find((p) => p.targetEntryId === "gd-guild")!;
    assert.deepEqual(
      (guildCard.patch.addLinks as Array<{ name: string }>).map((link) => link.name),
      members,
      "five members, five links",
    );

    // Explicit convert_to_sheet replaces multi-paragraph prose cleanly with Description + sheet lines (no duplicate prose).
    const multiPara = "Vera is a quiet lantern-maker by the east pier.\n\nShe keeps spare oil for the night watch.";
    books.push({
      id: "convert-book",
      data: { name: "Convert lore", category: "world" },
      entries: [
        {
          id: "conv-vera",
          name: "Vera",
          keys: ["Vera"],
          tag: "character",
          description: "Lantern-maker by the east pier.",
          content: multiPara,
        },
      ],
    });
    await saveSettings(documents, {
      sheets: { character: ["Description", "Role"] },
      scribe: { proseMode: "convert_to_sheet" },
    });
    const convertWorld = await createCompendium(documents, { name: "Convert", lorebookIds: ["convert-book"] });
    answer = (prompt) => {
      if (isLinks(prompt)) return JSON.stringify({ entries: [] });
      return JSON.stringify({
        entries: [
          {
            id: shortId(prompt, "Vera"),
            fields: [
              { field: "Description", value: "Vera is a quiet lantern-maker by the east pier." },
              { field: "Role", value: "Lantern-maker" },
            ],
          },
        ],
      });
    };
    const convRun = await runScribeWeaver(convertWorld.id);
    assert.equal(convRun.status, "done");
    const convProposal = (await listProposals(documents, "pending")).find((p) => p.targetEntryId === "conv-vera")!;
    assert.equal(convProposal.patch.replaceProse, true);
    await applyProposal(runtime, convProposal.id);
    assert.equal(
      (books.find((b) => b.id === "convert-book")!.entries[0] as Record<string, unknown>).content,
      "Description: Vera is a quiet lantern-maker by the east pier.\nRole: Lantern-maker",
      "convert_to_sheet replaces multi-paragraph raw prose instead of appending duplicate lines below it",
    );
    assert.equal(await countUntidied(convertWorld.id), 0);

    // Guard against lossy Description-only conversions: if Scribe emits only Description (zero extra sheet lines), leave prose untouched.
    const jungleProse =
      "The southern jungles are a warmer rainforest biome with a distinct ecosystem and different flora, fauna, and monsters.";
    books.push({
      id: "convert-lossy-book",
      data: { name: "Lossy guard lore", category: "world" },
      entries: [
        {
          id: "conv-jungle",
          name: "Great Jungle - South",
          keys: ["Great Jungle"],
          tag: "location",
          description: "Southern rainforest portion of the Great Forest.",
          content: jungleProse,
        },
      ],
    });
    await saveSettings(documents, {
      sheets: { location: ["Description", "Atmosphere"] },
      scribe: { proseMode: "convert_to_sheet" },
    });
    const convertLossyWorld = await createCompendium(documents, {
      name: "Convert Lossy",
      lorebookIds: ["convert-lossy-book"],
    });
    answer = (prompt) => {
      if (isLinks(prompt)) return JSON.stringify({ entries: [] });
      return JSON.stringify({
        entries: [
          {
            id: shortId(prompt, "Great Jungle - South"),
            fields: [{ field: "Description", value: "The southern jungles are a warmer rainforest biome." }],
          },
        ],
      });
    };
    const lossyRun = await runScribeWeaver(convertLossyWorld.id);
    assert.equal(lossyRun.status, "done");
    const lossyProposal = (await listProposals(documents, "pending")).find((p) => p.targetEntryId === "conv-jungle");
    assert.equal(lossyProposal, undefined, "Description-only convert_to_sheet result never drops prose flavor");
    assert.equal(
      (books.find((b) => b.id === "convert-lossy-book")!.entries[0] as Record<string, unknown>).content,
      jungleProse,
    );

    // Default keep_prose leaves prose-only entries untouched (no missing sheet lines or fieldEdits), while filling structured entries.
    books.push({
      id: "keep-prose-book",
      data: { name: "Keep prose lore", category: "world" },
      entries: [
        {
          id: "kp-maren",
          name: "Maren",
          keys: ["Maren"],
          tag: "character",
          description: "Dockmaster at the east pier.",
          content: "Maren is the dockmaster at the east pier. She keeps an iron whistle on a braided cord.",
        },
        {
          id: "kp-bram",
          name: "Bram",
          keys: ["Bram"],
          tag: "character",
          description: "Bram is a harbor pilot.",
          content: "Role: Harbor pilot\nAffiliation: East Pier Guild",
        },
      ],
    });
    await saveSettings(documents, {
      sheets: { character: ["Description", "Role"] },
      scribe: { proseMode: "keep_prose" },
    });
    const keepProseWorld = await createCompendium(documents, { name: "Keep Prose", lorebookIds: ["keep-prose-book"] });
    answer = (prompt) => {
      if (isLinks(prompt)) return JSON.stringify({ entries: [] });
      return JSON.stringify({
        entries: [
          {
            id: shortId(prompt, "Maren"),
            fields: [
              { field: "Description", value: "Dockmaster at the east pier." },
              { field: "Role", value: "Dockmaster" },
            ],
          },
          {
            id: shortId(prompt, "Bram"),
            fields: [{ field: "Description", value: "Harbor pilot for the East Pier Guild." }],
          },
        ],
      });
    };
    const keepProseRun = await runScribeWeaver(keepProseWorld.id);
    assert.equal(keepProseRun.status, "done");
    const kpBlocks = tidyPrompt().split(/\n\n/u);
    assert.ok(
      !kpBlocks.find((block) => block.includes("] Maren\n"))!.includes("missing sheet lines:"),
      "keep_prose never emits missing sheet lines for prose-only entries",
    );
    assert.match(
      kpBlocks.find((block) => block.includes("] Bram\n"))!,
      /missing sheet lines: Description\n/,
      "keep_prose still asks for missing template fields on entries that already use Field: lines",
    );
    const kpPending = (await listProposals(documents, "pending")).filter((p) => p.lorebookId === "keep-prose-book");
    assert.equal(
      kpPending.find((p) => p.targetEntryId === "kp-maren"),
      undefined,
      "keep_prose discards fieldEdits on prose-only entries instead of creating a sheet proposal",
    );
    const bramProposal = kpPending.find((p) => p.targetEntryId === "kp-bram")!;
    assert.deepEqual(bramProposal.patch.fieldEdits, [
      { field: "Description", from: null, to: "Harbor pilot for the East Pier Guild." },
    ]);
  } finally {
    stopScribeWeaver();
    resetLiveClaims();
    release();
  }
}

main()
  .then(() => console.log("lorebook-manager-scribe-weaver.regression: all assertions passed"))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
