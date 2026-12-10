import { activate } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/server-entry.js";
import { LIVE_CONTRIBUTOR_TIMEOUT_MS } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/stage2-gate.js";
import { saveSettings } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/settings-store.js";
import {
  exportCompendiumBackup,
  importCompendiumBackup,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/compendium-backup.js";
import { normalizePlacementSettings } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/placement.js";
import { simulateLorebookRetrieval } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/retrieval.js";
/**
 * Slice 3a: live Stage 1 retrieval. A chat bound to a Compendium claims that Compendium's books (so the Engine's
 * scan skips them) and gets them through the package's prompt-context contributor instead.
 * Slice 3b: the Activity listing of those runs, and the Review store (apply / dismiss suggested entry changes).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { LmLiveRunRecord } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";
import {
  createCompendium,
  getChatCompendiumBinding,
  updateCompendium,
  setChatCompendiumBinding,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/compendiums-store.js";
import {
  claimLorebooksForChat,
  refreshLiveClaims,
  resetLiveClaims,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/live-claims.js";
import {
  provideLiveLore,
  type LiveLorebookProviderRequest,
  type LiveLorebookProviderResult,
  listLiveRuns,
  meaningQueryText,
  meaningReplyText,
  recentQueryText,
  resolveLiveLocation,
  toLiveRunRecord,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/live-retrieval.js";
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
  type LorebookManagerGameStateRecord,
  type LorebookManagerMessageRecord,
  type LorebookManagerRuntimeHost,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";

function makeMemoryDocStore(): LorebookManagerDocumentStore & { docs: Map<string, LorebookManagerDocumentRecord> } {
  const docs = new Map<string, LorebookManagerDocumentRecord>();
  return {
    docs,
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

const message = (id: string, role: string, content: string, extra: unknown = "{}"): LorebookManagerMessageRecord => ({
  id,
  role,
  content,
  extra,
  createdAt: `2026-11-26T00:00:0${id}Z`,
});

const books = [
  {
    id: "court",
    data: { name: "Fae Court", category: "world" },
    entries: [
      {
        id: "unseelie",
        name: "Unseelie Court",
        keys: ["Unseelie Court"],
        content: "The Unseelie Court rules the night.",
      },
      { id: "syliveera", name: "Syliveera", keys: ["Syliveera"], content: "Syliveera greets {{user}} coldly." },
      { id: "oath", name: "Oath", constant: true, content: "Every fae keeps their word." },
      { id: "hall", name: "Moon Hall", tag: "location", keys: ["xyzzy"], content: "Silver light fills the Moon Hall." },
      {
        id: "well",
        name: "Old Well",
        keys: ["qqqq"],
        content: "An old well.",
        relationships: { "loc:map-moon": "located_in" },
      },
    ],
  },
  {
    id: "rain",
    data: { name: "Weather", category: "world" },
    entries: [{ id: "rain-entry", name: "Rain", keys: ["court"], content: "Rain lore." }],
  },
];

const providerText = (result: LiveLorebookProviderResult) =>
  result.entries.map((entry) => entry.content ?? entry.name ?? "").join("\n\n");

async function main() {
  const entrySource = readFileSync(
    "packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/server-entry.ts",
    "utf8",
  );
  assert.match(entrySource, /api.registerLorebookProvider\(provideLiveLore/u);
  assert.doesNotMatch(entrySource, /registerPromptContext|world_info/u);
  assert.equal(
    JSON.parse(readFileSync("packages/lorebook-manager/engine-boundary.json", "utf8")).capabilityApi.minor,
    850,
  );
  const documents = makeMemoryDocStore();
  const lorebookCalls: Array<string[] | undefined> = [];
  let messages: LorebookManagerMessageRecord[] = [];
  let gameStates: LorebookManagerGameStateRecord[] = [];
  const runtime: LorebookManagerRuntimeHost = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    persistence: {
      documents,
      // The real host puts chat reads on persistence; a fake that put them on resources hid a live bug in 3a.
      async listMessages() {
        return messages;
      },
      async getChat(chatId) {
        return { id: chatId, name: "Fae night", characterIds: ["ash"], personaId: "ylva" };
      },
      async listGameStates() {
        return gameStates;
      },
    },
    resources: {
      async listLorebooks(ids) {
        lorebookCalls.push(ids);
        return ids ? books.filter((book) => ids.includes(book.id)) : books;
      },
      async listCharacters(ids) {
        return [{ id: "ash", data: { name: "Ash" }, comment: "" }].filter((row) => !ids || ids.includes(row.id));
      },
      async listPersonas(ids) {
        return [{ id: "ylva", data: { name: "Ylva" } }].filter((row) => !ids || ids.includes(row.id));
      },
      async createLorebookEntry(lorebookId, entry) {
        const id = `new-${writes.length}`;
        writes.push({ op: "create", id: lorebookId, fields: entry });
        return { id, lorebookId, data: { ...entry, id } };
      },
      async updateLorebookEntry(entryId, patch) {
        const entry = books
          .flatMap((book) => book.entries as Array<Record<string, unknown>>)
          .find((e) => e.id === entryId);
        if (!entry) return null;
        if (entry.locked === true) throw new Error("This entry is locked");
        writes.push({ op: "update", id: entryId, fields: patch });
        Object.assign(entry, patch);
        return { id: entryId, lorebookId: "court", data: entry };
      },
    },
  };
  const writes: Array<{ op: string; id: string; fields: Record<string, unknown> }> = [];
  let providerRegistrations = 0;
  let claimsRegistered = false;
  const release = await activate({
    api: {
      runtime,
      async registerPrivilegedRoutes(_routes, options) {
        assert.equal(options.prefix, "/api/lorebook-manager");
        return () => {};
      },
      registerLorebookClaims() {
        claimsRegistered = true;
        return () => {
          claimsRegistered = false;
        };
      },
      registerLorebookProvider(handler, options) {
        assert.equal(claimsRegistered, true);
        assert.equal(handler, provideLiveLore);
        assert.equal(options?.timeoutMs, LIVE_CONTRIBUTOR_TIMEOUT_MS);
        providerRegistrations++;
        return () => {
          providerRegistrations--;
        };
      },
    },
  });
  assert.equal(providerRegistrations, 1);
  try {
    // Query window: the last N visible user/assistant messages, oldest first.
    const window = [
      message("1", "user", "Syliveera waits."),
      message("2", "assistant", "We walk on."),
      message("3", "system", "A note."),
      message("4", "user", "Hidden aside.", JSON.stringify({ hiddenFromAI: true })),
      message("5", "user", "We reach the Unseelie Court."),
    ];
    assert.equal(recentQueryText(window, 2), "We walk on.\n\nWe reach the Unseelie Court.");
    assert.equal(recentQueryText(window, 3), "Syliveera waits.\n\nWe walk on.\n\nWe reach the Unseelie Court.");
    // A swipe of message 2 matches what came before it, never the text of the swipe it replaces.
    assert.equal(recentQueryText(window, 2, "2"), "Syliveera waits.");
    assert.equal(recentQueryText(window, 2, "missing"), recentQueryText(window, 2), "an unknown id changes nothing");
    // Meaning match asks with the user's own last messages only, like the Engine's lorebook vectors (round 4).
    assert.equal(meaningQueryText(window, 2), "Syliveera waits.\nWe reach the Unseelie Court.");
    assert.equal(meaningQueryText(window, 1), "We reach the Unseelie Court.");
    assert.equal(meaningQueryText(window, 2, "2"), "Syliveera waits.", "a swipe asks with what came before it");
    assert.equal(
      meaningQueryText([message("a", "assistant", "The bell rings.")], 2),
      "The bell rings.",
      "without a user message it falls back to the replies",
    );
    // Include character context: the replies on their own (round 5).
    assert.equal(meaningReplyText(window, 2), "We walk on.");
    assert.equal(meaningReplyText(window, 2, "2"), "", "a swipe of the only reply has no reply before it");

    const compendium = await createCompendium(documents, {
      name: "Fae",
      lorebookIds: ["court"],
      retrievalSettings: { queryMessageCount: 2 },
    });
    assert.equal(compendium.retrievalSettings.queryMessageCount, 2);
    await setChatCompendiumBinding(documents, "chat-1", compendium.id);
    await refreshLiveClaims();

    // Like Long-Term Memory: only while the agent is added to the chat (agents on, and in activeAgentIds).
    const added = { enableAgents: true, activeAgentIds: ["lorebook-manager"] };
    assert.deepEqual(claimLorebooksForChat({ chatId: "chat-1", chatMeta: added }), ["court"]);
    assert.equal(claimLorebooksForChat({ chatId: "chat-2", chatMeta: added }), null, "an unbound chat claims nothing");
    for (const chatMeta of [{}, { enableAgents: true, activeAgentIds: [] }, { ...added, enableAgents: false }]) {
      assert.equal(
        claimLorebooksForChat({ chatId: "chat-1", chatMeta }),
        null,
        `a bound chat without the agent claims nothing: ${JSON.stringify(chatMeta)}`,
      );
      messages = window;
      assert.deepEqual(
        await provideLiveLore({
          characterIds: [],
          activeLorebookIds: [],
          excludedLorebookIds: [],
          scanMessages: [],
          chatId: "chat-1",
          chatMeta,
          mode: "roleplay",
        }),
        { entries: [] },
        `a bound chat without the agent gets no package lore: ${JSON.stringify(chatMeta)}`,
      );
    }
    assert.equal(documents.docs.get("live_run:chat-1"), undefined, "no run is recorded without the agent");

    messages = window;
    const request: LiveLorebookProviderRequest = {
      characterIds: [],
      activeLorebookIds: [],
      excludedLorebookIds: [],
      scanMessages: [],
      chatId: "chat-1",
      chatMeta: added,
      mode: "roleplay",
    };
    const text = await provideLiveLore(request);
    assert.ok(text.entries.some((entry) => entry.entryId === "unseelie"));
    assert.match(providerText(text), /The Unseelie Court rules the night\./);
    assert.match(providerText(text), /Every fae keeps their word\./, "constants come along");
    assert.doesNotMatch(
      providerText(text),
      /Syliveera greets/,
      "a name three messages back is outside a 2-message window",
    );
    assert.doesNotMatch(providerText(text), /Rain lore/, "only the bound Compendium's books");
    assert.ok(
      lorebookCalls.every((ids) => Array.isArray(ids) && ids.length === 1 && ids[0] === "court"),
      `live retrieval fetches only the Compendium's books: ${JSON.stringify(lorebookCalls)}`,
    );

    messages = [...window, message("6", "assistant", "Syliveera rises.")];
    const withName = await provideLiveLore(request);
    assert.match(
      providerText(withName),
      /Syliveera greets \{\{user\}\} coldly\./,
      "Engine resolves macros in raw entry templates",
    );
    // Peek Prompt: the same lore, and no Activity record (the run count below stays at three).
    assert.deepEqual(
      await provideLiveLore({ ...request, previewOnly: true }),
      withName,
      "a preview shows the turn's lore",
    );
    const swipe = await provideLiveLore({ ...request, regenerateMessageId: "6" });
    assert.doesNotMatch(
      providerText(swipe),
      /Syliveera greets/,
      "a swipe of message 6 doesn't match the swipe it replaces",
    );

    assert.deepEqual(
      await provideLiveLore({ ...request, chatId: "chat-2" }),
      { entries: [] },
      "unbound chats get nothing",
    );

    // The run log for the Activity tab is written in the background.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const runs = (documents.docs.get("live_run:chat-1")?.data as { runs?: Array<{ activated: unknown[] }> })?.runs;
    assert.equal(runs?.length, 3, "every run is recorded, newest first");

    // Activity: chats with runs, named, newest first, reasons carry their detail.
    const activity = await listLiveRuns();
    assert.equal(activity.length, 1);
    assert.equal(activity[0]!.chatName, "Fae night");
    const unseelie = activity[0]!.runs[2]!.activated.find((item) => item.ref === "lore:unseelie");
    assert.ok(unseelie?.reasons.some((reason) => reason.kind === "keyword" && reason.detail.length > 0));

    // D3b-5 item 13: a run says which rows carried related summaries, and what budget or the 1-hop cap left out (capped).
    const entryOf = (id: string) => ({ ref: `lore:${id}`, name: id, lorebookName: "Court" });
    const skipOf = (id: string, reason: string) => ({
      entry: entryOf(id),
      tokens: 40,
      reason,
      detail: `${reason} ${id}`,
    });
    const recordInput = {
      durationMs: 3,
      totalTokens: 100,
      tokenBudget: 120,
      activated: [
        {
          entry: { ...entryOf("hall"), content: "Hall." },
          tier: "direct",
          tokens: 60,
          reasons: [],
          injectedContent: "Hall.\n\nLinks:\n- Members: gate\n  - Guard: a guard.",
        },
        { entry: entryOf("gate"), tier: "direct", tokens: 40, reasons: [] },
        {
          entry: { ...entryOf("stub"), content: "STUB BODY." },
          tier: "card",
          tokens: 20,
          reasons: [],
          injectedContent: "Mina, current state:\nRole: Hero\n\nLinks:\n- Family: gate",
        },
      ],
      suppressed: [
        skipOf("cellar", "over_budget"),
        skipOf("tower", "hop_limit"),
        skipOf("crypt", "disabled"),
        ...Array.from({ length: 31 }, (_, index) => skipOf(`room-${index}`, "over_budget")),
      ],
      relatedSummaries: {
        allocatedTokens: 20,
        usedTokens: 15,
        parents: [
          {
            parentRef: "lore:hall",
            baseTokens: 50,
            tokens: 60,
            lines: [
              { childRef: "lore:gate", name: "gate", kind: "in_prompt", relation: "member_of", direction: "in" },
              {
                childRef: "lore:guard",
                name: "Guard",
                kind: "summary",
                relation: "member_of",
                direction: "in",
                description: "a guard.",
              },
            ],
          },
          {
            parentRef: "lore:stub",
            baseTokens: 15,
            baseInjectedContent: "Mina, current state:\nRole: Hero",
            tokens: 20,
            lines: [
              { childRef: "lore:gate", name: "gate", kind: "in_prompt", relation: "family_of", direction: "both" },
            ],
          },
        ],
      },
    } as unknown as Parameters<typeof toLiveRunRecord>[1];
    const record = toLiveRunRecord(compendium, recordInput, new Date().toISOString());
    // R2: the links block is stored apart, counted as names and summaries; the entry's own text isn't stored again.
    const recordOf = (ref: string) => record.activated.find((item) => item.ref === ref);
    assert.deepEqual([record.linkNameCount, record.relatedSummaryCount, record.relatedSummaryTokens], [2, 1, 15]);
    // Neon R2 review: an outlet-only item the placement left out sent no links, so the run doesn't count its block.
    const placed = toLiveRunRecord(
      compendium,
      recordInput,
      new Date().toISOString(),
      undefined,
      null,
      null,
      undefined,
      recordInput.activated.map(
        (item) =>
          ({
            item,
            omitted: item.entry.ref === "lore:stub",
            slotLabel: "Lore",
            contribution: { outletName: "Lore", groupTag: "" },
          }) as unknown as NonNullable<Parameters<typeof toLiveRunRecord>[7]>[number],
      ),
    );
    assert.deepEqual(
      [placed.linkNameCount, placed.relatedSummaryCount, placed.relatedSummaryTokens],
      [1, 1, 10],
      "the stub's block isn't counted",
    );
    assert.deepEqual(
      placed.activated.map((item) => item.ref),
      ["lore:hall", "lore:gate"],
    );
    assert.deepEqual(
      recordOf("lore:hall"),
      {
        ref: "lore:hall",
        name: "hall",
        lorebookName: "Court",
        tier: "direct",
        linksBlock: "Links:\n- Members: gate\n  - Guard: a guard.",
        linkNames: 1,
        relatedSummaryLines: 1,
        tokens: 60,
        reasons: [],
      },
      "no injectedContent: the entry's own content was sent",
    );
    assert.equal(recordOf("lore:stub")?.injectedContent, "Mina, current state:\nRole: Hero", "a card's state is kept");
    assert.equal(recordOf("lore:stub")?.linksBlock, "Links:\n- Family: gate");
    assert.equal(recordOf("lore:stub")?.relatedSummaryLines, undefined, "names only: no summary count");
    assert.equal(recordOf("lore:gate")?.linksBlock, undefined);
    assert.equal(recordOf("lore:gate")?.linkNames, undefined);
    assert.deepEqual(
      record.skipped?.slice(0, 2).map((item) => `${item.name} ${item.reason}`),
      ["cellar over_budget", "tower hop_limit"],
      "budget and the linked-entry cap; a disabled entry isn't a budget skip",
    );
    assert.equal(record.skipped?.length, 30, "the list is capped");
    assert.equal(record.skippedMore, 3, "the rest is a count");
    assert.equal(record.suppressedCount, 34);
    assert.deepEqual(
      record.primed,
      [
        {
          ref: "lore:guard",
          name: "Guard",
          relation: "member_of",
          hasSummary: true,
          summary: "a guard.",
          summaryUnder: "hall",
        },
      ],
      "entries receiving related summaries appear in primed even without stage1 primedByRef",
    );

    // Primed list + score breakdown via real simulateLorebookRetrieval -> toLiveRunRecord:
    const primePayload = {
      lorebooks: [{ id: "court", name: "Court" }],
      nodes: [
        {
          nodeType: "lore",
          ref: "lore:aprida",
          id: "aprida",
          lorebookId: "court",
          lorebookName: "Court",
          name: "Aprida",
          tag: "location",
          family: "location",
          category: "location",
          content: "Walled city on the river.",
          description: "Walled city on the river.",
          keys: ["Aprida"],
          secondaryKeys: [],
          selective: false,
          selectiveLogic: "andAny",
          enabled: true,
          constant: false,
          matchWholeWords: true,
          caseSensitive: false,
          useRegex: false,
          excludeRecursion: false,
          preventRecursion: false,
          relationships: {
            "lore:market": "near",
            ...Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`lore:p${i}`, "related_to"])),
          },
          tokens: 30,
        },
        {
          nodeType: "lore",
          ref: "lore:market",
          id: "market",
          lorebookId: "court",
          lorebookName: "Court",
          name: "Market Square",
          tag: "location",
          family: "location",
          category: "location",
          content: "Lantern-lit stalls.",
          description: "Bustling market district.",
          keys: ["Market Square"],
          secondaryKeys: [],
          selective: false,
          selectiveLogic: "andAny",
          enabled: true,
          constant: false,
          matchWholeWords: true,
          caseSensitive: false,
          useRegex: false,
          excludeRecursion: false,
          preventRecursion: false,
          relationships: {},
          tokens: 30,
        },
        ...Array.from({ length: 45 }, (_, i) => ({
          nodeType: "lore" as const,
          ref: `lore:p${i}`,
          id: `p${i}`,
          lorebookId: "court",
          lorebookName: "Court",
          name: `Primed ${String(i).padStart(2, "0")}`,
          tag: "character",
          family: "character",
          category: "character",
          content: `Resident ${i}.`,
          description: `Resident ${i}.`,
          keys: [`ResidentXYZ${i}`],
          secondaryKeys: [],
          selective: false,
          selectiveLogic: "andAny" as const,
          enabled: true,
          constant: false,
          matchWholeWords: true,
          caseSensitive: false,
          useRegex: false,
          excludeRecursion: false,
          preventRecursion: false,
          relationships: {},
          tokens: 20,
        })),
      ],
      edges: [],
    } as unknown as Parameters<typeof simulateLorebookRetrieval>[0];
    const simResult = simulateLorebookRetrieval(primePayload, {
      queryText: "We arrived at Aprida before dusk.",
      activeCharacterIds: [],
      tokenBudget: 1000,
      maxOneHop: 0,
      maxTextHits: 0,
      relatedSummaries: {
        budgetMode: "leftover",
        budgetPercent: 25,
        namesBudgetPercent: 10,
        maxPerParent: 4,
        maxPerPulledParent: 0,
        maxChars: 140,
        optionalRelations: ["near"],
      },
    });
    assert.ok((simResult.primed?.length ?? 0) >= 45, "simulate exposes unactivated primed entries");
    const simRecord = toLiveRunRecord(compendium, simResult, new Date().toISOString());
    const apridaRow = simRecord.activated.find((item) => item.ref === "lore:aprida")!;
    assert.ok(typeof apridaRow.score === "number" && apridaRow.score > 0, "activated row records numeric score");
    assert.ok(typeof apridaRow.reasons[0]?.score === "number", "reasons preserve numeric score");
    assert.equal(simRecord.primed?.length, 40, "primed list is capped at 40");
    assert.ok((simRecord.primedMore ?? 0) >= 5, "overflow primed count is recorded");
    assert.equal(simRecord.primed![0]!.name, "Market Square", "summarized entries sort ahead of primed-only entries");
    assert.equal(simRecord.primed![0]!.hasSummary, true);
    assert.equal(simRecord.primed![0]!.summaryUnder, "Aprida");
    assert.equal(simRecord.primed![0]!.summary, "Bustling market district.");

    // Review: dismiss, apply an update (with an Undo snapshot), apply a create, refuse a locked entry.
    const toDismiss = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "court",
      targetEntryId: "unseelie",
      entryName: "Unseelie Court",
      patch: { description: "Wrong." },
      source: "loresmith",
    });
    await dismissProposal(documents, toDismiss.id);
    await assert.rejects(() => applyProposal(runtime, toDismiss.id), /already handled/u);

    const update = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "court",
      targetEntryId: "syliveera",
      entryName: "Syliveera",
      patch: { description: "Queen of the night court." },
      reason: "Named queen in the last reply.",
      source: "loresmith",
      chatId: "chat-1",
      sourceMessageRefs: [{ messageId: "6", swipeIndex: 0 }],
    });
    assert.equal((await listProposals(documents, "pending")).length, 1);
    const applied = await applyProposal(runtime, update.id);
    assert.equal(applied.status, "applied");
    assert.deepEqual(applied.before, { description: null }, "the old value is kept for Undo");
    assert.deepEqual(writes.at(-1), {
      op: "update",
      id: "syliveera",
      fields: { description: "Queen of the night court." },
    });

    const create = await createProposal(documents, {
      kind: "create_entry",
      lorebookId: "court",
      entryName: "Moonlit Hall",
      patch: { content: "A hall of silver light.", keys: ["Moonlit Hall"] },
      source: "scribe_weaver",
    });
    const created = await applyProposal(runtime, create.id);
    assert.equal(created.appliedEntryId, "new-1");
    assert.deepEqual(writes.at(-1)?.fields, {
      name: "Moonlit Hall",
      content: "A hall of silver light.",
      keys: ["Moonlit Hall"],
    });

    (books[0]!.entries[2] as Record<string, unknown>).locked = true;
    const locked = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "court",
      targetEntryId: "oath",
      entryName: "Oath",
      patch: { content: "Changed." },
      source: "loresmith",
    });
    await assert.rejects(() => applyProposal(runtime, locked.id), /locked/u);
    assert.equal(
      (await listProposals(documents, "pending")).map((proposal) => proposal.id).join(),
      locked.id,
      "a refused change stays pending",
    );

    const oldEngine = { ...runtime, resources: { ...runtime.resources, updateLorebookEntry: undefined } };
    await assert.rejects(() => applyProposal(oldEngine, locked.id), /Capability API 1.849/u);

    // Location. World Maps first: the entries the map links to the current place (and `loc:` links to it) join
    // the Location tier, though nothing in the chat names them.
    const atMoon = {
      locationId: "map-moon",
      path: "Faerie > Moon Hall",
      lorebookEntryIds: ["hall", "hall", "elsewhere"],
    };
    assert.deepEqual(resolveLiveLocation({ currentLocation: atMoon }, [], []), {
      text: "Faerie > Moon Hall",
      entryRefs: ["lore:hall", "lore:elsewhere"],
      locationId: "map-moon",
      info: { source: "world_maps", text: "Faerie > Moon Hall", linkedEntryCount: 2 },
    });
    messages = [message("7", "user", "We rest."), message("8", "assistant", "The night is quiet.")];
    gameStates = [
      { messageId: "7", swipeIndex: 0, location: "Moon Hall" },
      { messageId: "8", swipeIndex: 0, location: "  " },
      { messageId: "gone", swipeIndex: 0, location: "Elsewhere" },
    ];
    const plain = await provideLiveLore({ ...request, regenerateMessageId: "7" });
    assert.doesNotMatch(
      providerText(plain),
      /Moon Hall|old well/u,
      "no location before the swiped message: nothing extra",
    );
    const mapped = await provideLiveLore({ ...request, currentLocation: atMoon });
    assert.match(
      providerText(mapped),
      /Silver light fills the Moon Hall\./,
      "the entry the map links to the current place",
    );
    assert.match(providerText(mapped), /An old well\./, "an entry with a loc: link to the current place");
    assert.ok(
      providerText(mapped).indexOf("Every fae keeps") < providerText(mapped).indexOf("Silver light"),
      "location entries come right after constants",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const mappedRun = (documents.docs.get("live_run:chat-1")?.data as { runs: LmLiveRunRecord[] }).runs[0]!;
    assert.deepEqual(mappedRun.location, { source: "world_maps", text: "Faerie > Moon Hall", linkedEntryCount: 2 });
    assert.equal(mappedRun.activated.find((item) => item.ref === "lore:hall")?.tier, "location");

    // No map: the World State tracker's location boosts matching location entries (the newest non-empty one).
    assert.equal(resolveLiveLocation({}, messages, gameStates)?.text, "Moon Hall");
    assert.equal(resolveLiveLocation({ regenerateMessageId: "7" }, messages, gameStates), null);
    const tracked = await provideLiveLore(request);
    assert.match(
      providerText(tracked),
      /Silver light fills the Moon Hall\./,
      "World State's location picks the place's entry",
    );
    assert.doesNotMatch(providerText(tracked), /An old well\./, "a loc: link needs the map's location id");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const trackedRun = (documents.docs.get("live_run:chat-1")?.data as { runs: LmLiveRunRecord[] }).runs[0]!;
    assert.deepEqual(trackedRun.location, { source: "world_state", text: "Moon Hall", linkedEntryCount: 0 });
    assert.equal(trackedRun.activated.find((item) => item.ref === "lore:hall")?.tier, "direct");
    gameStates = [];

    const previewRequest = { ...request, previewOnly: true };
    assert.deepEqual(await provideLiveLore({ ...previewRequest, chatId: undefined }), { entries: [] });
    assert.deepEqual(await provideLiveLore({ ...previewRequest, excludedLorebookIds: ["court"] }), { entries: [] });
    await saveSettings(documents, {
      placement: normalizePlacementSettings({
        headingMode: "never",
        groups: [{ id: "lore", slot: "after", outletName: "memory_fragments", wrapTag: "lore" }],
      }),
    });
    const native = await provideLiveLore(previewRequest);
    assert.ok(native.entries.length > 0);
    assert.ok(
      native.entries.every((e) => e.entryId && !Object.hasOwn(e, "content")),
      "native DB entries keep includes and macros on the Engine path",
    );
    assert.ok(native.entries.every((e) => e.position === "after"));
    const routed = await provideLiveLore({ ...previewRequest, presetOutletNames: ["Memory_Fragments"] });
    assert.ok(
      routed.entries.every((e) => e.position === "outlet" && e.outletName === "Memory_Fragments"),
      "preset outlets invalidate reuse and override the board",
    );
    assert.ok(routed.entries.every((e) => e.groupTag === "lore"));
    await saveSettings(documents, {
      placement: normalizePlacementSettings({
        headingMode: "always",
        groups: [
          { id: "lore", slot: "before" },
          { id: "selected", slot: "after" },
        ],
      }),
    });
    const headed = await provideLiveLore(previewRequest);
    assert.ok(
      headed.entries.every((e) => e.position === "before" && e.content?.startsWith(`<${e.name}>:`)),
      "placement settings invalidate turn reuse",
    );
    const beforeAssignment = structuredClone(books);
    await saveSettings(documents, {
      placement: normalizePlacementSettings({
        headingMode: "always",
        groups: [
          { id: "lore", slot: "before" },
          { id: "selected", slot: "after" },
        ],
        entryGroups: { oath: "selected" },
      }),
    });
    const assigned = await provideLiveLore(previewRequest);
    assert.equal(
      assigned.entries.find((entry) => entry.entryId === "oath")!.position,
      "after",
      "entry assignments invalidate turn reuse",
    );
    assert.deepEqual(books, beforeAssignment, "live placement assignments do not write Engine lorebooks");
    const oath = books[0]!.entries.find((e) => e.id === "oath")! as Record<string, unknown>;
    Object.assign(oath, { position: 2, depth: 9, role: "user", order: 7, group: "oath", groupWeight: 101 });
    const edited = await provideLiveLore(previewRequest);
    const placedOath = edited.entries.find((e) => e.entryId === "oath")!;
    assert.equal(placedOath.position, "depth", "DB placement edits invalidate turn reuse");
    assert.equal(placedOath.depth, 9);
    assert.equal(placedOath.role, "user");
    assert.equal(placedOath.order, 7);

    // The book's own switch counts too (H2-3): before, it was left out of the fingerprint and a swipe reused old lore.
    const courtData = books[0]!.data as Record<string, unknown>;
    assert.ok(
      edited.entries.some((e) => e.entryId === "oath"),
      "precondition: the constant Oath is in",
    );
    courtData.enabled = false;
    const bookOff = await provideLiveLore(previewRequest);
    delete courtData.enabled;
    assert.ok(!bookOff.entries.some((e) => e.entryId === "oath"), "turning a book off invalidates turn reuse");

    // Two worlds can route the same Engine entry differently without modifying it.
    delete oath.position;
    await updateCompendium(documents, compendium.id, {
      overrides: {
        world: {
          placement: normalizePlacementSettings({ groups: [{ id: "lore", slot: "after", wrapTag: "world_a" }] }),
          sheets: { cardState: [] },
        },
      },
    });
    await refreshLiveClaims();
    const worldA = await provideLiveLore(previewRequest);
    assert.equal(worldA.entries.find((entry) => entry.entryId === "oath")!.position, "after");
    assert.equal(worldA.entries.find((entry) => entry.entryId === "oath")!.groupTag, "world_a");
    const readDocument = documents.getById.bind(documents);
    documents.getById = async (packageId, id) => {
      if (id === "settings:global") throw new Error("Temporary settings read failure");
      return readDocument(packageId, id);
    };
    try {
      const degraded = await provideLiveLore({ ...previewRequest, presetOutletNames: ["invalidate-reuse"] });
      assert.equal(
        degraded.entries.find((entry) => entry.entryId === "oath")!.groupTag,
        "world_a",
        "a pinned world survives a failed global settings read",
      );
    } finally {
      documents.getById = readDocument;
    }
    const worldBCompendium = await createCompendium(documents, {
      name: "Different routing, same books",
      lorebookIds: compendium.lorebookIds,
      overrides: {
        world: {
          placement: normalizePlacementSettings({ groups: [{ id: "lore", slot: "before", wrapTag: "world_b" }] }),
          sheets: {},
        },
      },
    });
    await setChatCompendiumBinding(documents, "chat-1", worldBCompendium.id);
    await refreshLiveClaims();
    const worldB = await provideLiveLore(previewRequest);
    assert.equal(worldB.entries.find((entry) => entry.entryId === "oath")!.position, "before");
    assert.equal(worldB.entries.find((entry) => entry.entryId === "oath")!.groupTag, "world_b");
    await updateCompendium(documents, worldBCompendium.id, { overrides: { world: null } });
    await refreshLiveClaims();
    const inherited = await provideLiveLore(previewRequest);
    assert.equal(
      inherited.entries.find((entry) => entry.entryId === "oath")!.position,
      "after",
      "clearing a world's bundle restores the global entry assignment",
    );

    const cachedBeforeStop = await provideLiveLore(previewRequest);
    assert.equal(await provideLiveLore(previewRequest), cachedBeforeStop, "the turn was cached before deactivation");
    release();
    const releaseAgain = await activate({
      api: {
        runtime,
        async registerPrivilegedRoutes() {
          return () => {};
        },
      },
    });
    try {
      assert.notEqual(
        await provideLiveLore(previewRequest),
        cachedBeforeStop,
        "reactivation cannot reuse the previous activation's turn",
      );
    } finally {
      releaseAgain();
    }
    // Rebind the test runtime for the remaining binding checks.
    const restoreRuntime = configureLorebookManagerRuntime(runtime);
    await setChatCompendiumBinding(documents, "chat-1", null);
    await refreshLiveClaims();
    assert.equal(claimLorebooksForChat({ chatId: "chat-1", chatMeta: added }), null, "unbinding releases the claim");

    // Branched chats inherit parent Compendium bindings unless explicitly rebound or unbound.
    await setChatCompendiumBinding(documents, "parent-chat", worldBCompendium.id);
    await refreshLiveClaims();
    const branchChats: Record<string, { id: string; parentId?: string }> = {
      "parent-chat": { id: "parent-chat" },
      "branch-1": { id: "branch-1", parentId: "parent-chat" },
      "branch-2": { id: "branch-2", parentId: "branch-1" },
    };
    const lookupBranchChat = async (id: string) => {
      const rec = branchChats[id];
      return rec
        ? {
            id: rec.id,
            name: rec.id,
            characterIds: ["ash"],
            personaId: "ylva",
            branch: rec.parentId ? { parentChatId: rec.parentId } : null,
          }
        : null;
    };
    const b1 = await getChatCompendiumBinding(documents, "branch-1", lookupBranchChat);
    assert.equal(b1.compendiumId, worldBCompendium.id);
    assert.equal(b1.inheritedFromChatId, "parent-chat");
    const b2 = await getChatCompendiumBinding(documents, "branch-2", lookupBranchChat);
    assert.equal(b2.compendiumId, worldBCompendium.id);
    assert.equal(b2.inheritedFromChatId, "parent-chat");
    const branchRuntimeRelease = configureLorebookManagerRuntime({
      ...runtime,
      persistence: { ...runtime.persistence, getChat: lookupBranchChat },
    });
    try {
      const branchLore = await provideLiveLore({
        ...previewRequest,
        chatId: "branch-2",
        chatMeta: added,
      });
      assert.ok(
        branchLore.entries.some((entry) => entry.entryId === "oath"),
        "provideLiveLore inherits Compendium binding across branch hops",
      );
      assert.deepEqual(
        claimLorebooksForChat({
          chatId: "branch-1",
          chatMeta: { enableAgents: true, activeAgentIds: ["lorebook-manager"], branchParentChatId: "parent-chat" },
        }),
        ["court"],
        "claimLorebooksForChat inherits immediately via chatMeta.branchParentChatId",
      );
      await setChatCompendiumBinding(documents, "branch-1", null);
      await refreshLiveClaims();
      const b1Unbound = await getChatCompendiumBinding(documents, "branch-1", lookupBranchChat);
      assert.equal(b1Unbound.compendiumId, null);
      assert.equal(b1Unbound.inheritedFromChatId, null);
      assert.equal(
        claimLorebooksForChat({
          chatId: "branch-1",
          chatMeta: { enableAgents: true, activeAgentIds: ["lorebook-manager"], branchParentChatId: "parent-chat" },
        }),
        null,
        "explicit null unbind on a branch stops inheritance",
      );
    } finally {
      branchRuntimeRelease();
      restoreRuntime();
    }

    // Compendium export & cross-install import round-trip (remapping book/entry/persona IDs by name and skipping locked entries):
    const backup = await exportCompendiumBackup(runtime, compendium.id);
    assert.equal(backup.format, "marinara-lorebook-manager-compendium");
    assert.equal(backup.schemaVersion, 1);
    const hallBackup = backup.entries.find((item) => item.id === "hall")!;
    assert.ok(hallBackup, "export includes compendium entries with relations/tags/descriptions");

    const freshUpdated = new Map<string, Record<string, unknown>>();
    const freshDocs = makeMemoryDocStore();
    const freshRuntime = {
      persistence: { documents: freshDocs },
      resources: {
        async listCharacters() {
          return [{ id: "new-ash", data: JSON.stringify({ name: "Ash" }), comment: "" }];
        },
        async listPersonas() {
          return [{ id: "new-ylva", data: JSON.stringify({ name: "Ylva" }), comment: "" }];
        },
        async listLorebooks() {
          return [
            {
              id: "new-court",
              data: { name: "Fae Court" },
              entries: [
                {
                  id: "new-hall",
                  name: "Moon Hall",
                  tag: "",
                  description: "",
                  locked: false,
                  relationships: {},
                },
                {
                  id: "new-well",
                  name: "Old Well",
                  tag: "",
                  description: "",
                  locked: true,
                  relationships: {},
                },
              ],
            },
          ];
        },
        async updateLorebookEntry(entryId: string, patch: Record<string, unknown>) {
          freshUpdated.set(entryId, patch);
          return null;
        },
      },
    } as unknown as Parameters<typeof importCompendiumBackup>[0];
    // Give the source entry an explicit relation to Old Well and Ylva so import verifies target remapping too.
    hallBackup.relationships = { "lore:well": "near", "persona:ylva": "represents" };
    hallBackup.targetNames = {
      "lore:well": { kind: "lore", name: "Old Well", lorebookName: "Fae Court" },
      "persona:ylva": { kind: "persona", name: "Ylva" },
    };
    const imported = await importCompendiumBackup(freshRuntime, backup);
    assert.equal(imported.created, true);
    assert.equal(imported.matchedLorebooks, 1);
    assert.deepEqual(imported.compendium.lorebookIds, ["new-court"]);
    assert.equal(imported.updatedEntries, 1);
    assert.equal(imported.skippedLocked, 1, "locked entries are never overwritten on restore");
    assert.equal(imported.restoredLinks, 2);
    assert.deepEqual(freshUpdated.get("new-hall")?.relationships, {
      "lore:new-well": "near",
      "persona:new-ylva": "represents",
    });
  } finally {
    resetLiveClaims();
    release();
    assert.equal(providerRegistrations, 0);
    assert.equal(claimsRegistered, false);
  }
}

main()
  .then(() => console.log("lorebook-manager-live.regression: all assertions passed"))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
