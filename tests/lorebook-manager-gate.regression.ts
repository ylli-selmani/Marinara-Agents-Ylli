/**
 * Slice 3c-2: the Stage 2 gate. Only meaning-only picks are checked, by the Decision model or the Librarian, at most
 * one call, and the gate fails open: whatever goes wrong, the entry stays. Fakes copy the real host shapes
 * (`CapabilityDecisionResult`, `CapabilityLanguageModelCompletion`), the 3a lesson.
 */
import assert from "node:assert/strict";
import { finalizeRelatedSummaries } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/related-summaries.js";
import type {
  LmEntryNode,
  LmRetrievalActivatedItem,
  LmRetrievalResult,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";
import { normalizeCompendiumRetrievalSettings } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/compendium-helpers.js";
import {
  createCompendium,
  setChatCompendiumBinding,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/compendiums-store.js";
import { refreshLiveClaims } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/live-claims.js";
import {
  provideLiveLore,
  type LiveLorebookProviderRequest,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/live-retrieval.js";
import {
  configureLorebookManagerRuntime,
  type LorebookManagerDecisionHost,
  type LorebookManagerDocumentRecord,
  type LorebookManagerDocumentStore,
  type LorebookManagerLanguageModelHost,
  type LorebookManagerMessageRecord,
  type LorebookManagerRuntimeHost,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import {
  resetSemanticIndexState,
  settleBackgroundIndexing,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/semantic-index.js";
import {
  GATE_MAX_DECISION_QUESTIONS,
  gateCandidates,
  resetGateVerdicts,
  runStage2Gate,
  type GateContext,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/stage2-gate.js";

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

function entry(id: string, name: string, description = ""): LmEntryNode {
  return {
    nodeType: "lore",
    ref: `lore:${id}`,
    id,
    lorebookId: "book",
    lorebookName: "Book",
    lorebookCategory: "world",
    name,
    description,
    content: `${name} content.`,
    keys: [name.toLowerCase()],
    secondaryKeys: [],
    tag: "lore",
    family: "lore",
    secondaryFamilies: [],
    inferredFamily: null,
    enabled: true,
    constant: false,
    locked: false,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {},
  } as LmEntryNode;
}

function item(id: string, name: string, kinds: string[], tokens = 10): LmRetrievalActivatedItem {
  return {
    entry: entry(id, name, `${name} summary`),
    tokens,
    score: 1,
    tier: "direct",
    reasons: kinds.map((kind) => ({ kind, detail: kind })) as LmRetrievalActivatedItem["reasons"],
    viaRefs: [],
  };
}

function stage1(items: LmRetrievalActivatedItem[]): LmRetrievalResult {
  return {
    activated: items,
    suppressed: [],
    totalTokens: items.reduce((sum, row) => sum + row.tokens, 0),
    tokenBudget: 2000,
    durationMs: 1,
    cardInheritedSeedRefs: [],
  };
}

const context = (overrides: Partial<GateContext> = {}): GateContext => ({
  chatId: "chat",
  mode: "roleplay",
  queryMessages: [
    { role: "user", content: "We walk to the harbor." },
    { role: "assistant", content: "Gulls cry over the boats." },
  ],
  chatConnectionId: "chat-conn",
  startedAt: Date.now(),
  ...overrides,
});

const decision = { stage2Gate: "decision" as const, librarianConnectionId: null };
const librarian = { stage2Gate: "librarian" as const, librarianConnectionId: "lib-conn" };

function baseRuntime(extra: Partial<LorebookManagerRuntimeHost> = {}): LorebookManagerRuntimeHost {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    persistence: { documents: makeMemoryDocStore() },
    resources: {
      async listLorebooks() {
        return [];
      },
      async listCharacters() {
        return [];
      },
      async listPersonas() {
        return [];
      },
    },
    ...extra,
  };
}

async function unitCases() {
  // Settings: off by default, unknown values fall back, the connection is trimmed.
  const defaults = normalizeCompendiumRetrievalSettings({});
  assert.equal(defaults.stage2Gate, "instant");
  assert.equal(defaults.librarianConnectionId, null);
  assert.equal(normalizeCompendiumRetrievalSettings({ stage2Gate: "oracle" }).stage2Gate, "instant");
  assert.equal(normalizeCompendiumRetrievalSettings({ librarianConnectionId: "  c1 " }).librarianConnectionId, "c1");

  const mixed = stage1([
    item("oath", "Oath", ["constant"]),
    item("harbor", "Harbor", ["keyword"]),
    item("gull", "Gull", ["semantic"]),
    item("boat", "Boat", ["semantic", "keyword"]),
    item("kraken", "Kraken", ["semantic"], 40),
  ]);
  assert.deepEqual(
    gateCandidates(mixed).map((row) => row.entry.ref),
    ["lore:gull", "lore:kraken"],
    "only loose picks are checked; a keyword hit is trusted even when it also matched by meaning",
  );
  assert.deepEqual(
    gateCandidates(stage1([item("susanoo", "Susanoo", ["bm25"]), item("sasuke", "Sasuke", ["bm25", "semantic"])])).map(
      (row) => row.entry.ref,
    ),
    ["lore:susanoo", "lore:sasuke"],
    "shared-word hits are loose too (the noise Ylli saw: 'blue', 'eyes', 'user')",
  );

  // Instant never asks anything.
  const instant = await runStage2Gate({ stage2Gate: "instant", librarianConnectionId: null }, mixed, context());
  assert.equal(instant.info, null);
  assert.equal(instant.result, mixed);

  // Decision: the model's own threshold decides; a missing answer keeps the entry; tokens are recomputed.
  resetGateVerdicts();
  const asked: Array<Parameters<LorebookManagerDecisionHost["evaluate"]>[0]> = [];
  let release = configureLorebookManagerRuntime(
    baseRuntime({
      decisions: {
        async evaluate(request) {
          asked.push(request);
          // e1 = Gull (yes), e2 = Kraken (no). Threshold 0.6, as a calibrated model might report.
          return { model: "noul-small", answers: { e1: 0.9, e2: 0.2 }, choices: {}, threshold: 0.6 };
        },
      },
    }),
  );
  try {
    const out = await runStage2Gate(decision, mixed, context());
    assert.equal(out.info?.status, "used");
    assert.equal(out.info?.checked, 2);
    assert.deepEqual(out.info?.dropped, [{ ref: "lore:kraken", name: "Kraken" }]);
    assert.equal(out.info?.model, "noul-small");
    assert.deepEqual(
      out.result.activated.map((row) => row.entry.name),
      ["Oath", "Harbor", "Gull", "Boat"],
    );
    assert.equal(out.result.totalTokens, 40, "Kraken's 40 tokens are gone from the total");
    assert.equal(asked.length, 1, "one batched call");
    assert.deepEqual(
      asked[0]!.questions.map((q) => q.id),
      ["e1", "e2"],
    );
    assert.ok(asked[0]!.questions.every((q) => q.question.length <= 500));
    assert.deepEqual(
      asked[0]!.messages.map((m) => m.role),
      ["user", "assistant"],
      "the scene keeps its roles",
    );

    // Same chat, same messages, same candidates (Peek, then the turn, then a swipe): the cached verdict, no call.
    const again = await runStage2Gate(decision, mixed, context());
    assert.equal(again.info?.status, "cached");
    assert.deepEqual(
      again.info?.dropped.map((row) => row.name),
      ["Kraken"],
    );
    assert.equal(asked.length, 1, "no second call");
    // New messages ask again.
    await runStage2Gate(decision, mixed, context({ queryMessages: [{ role: "user", content: "Something else." }] }));
    assert.equal(asked.length, 2);

    // More candidates than the cap: the first 16 are asked, the rest stay unchecked.
    resetGateVerdicts();
    const many = stage1(Array.from({ length: 20 }, (_v, i) => item(`m${i}`, `M${i}`, ["semantic"])));
    await runStage2Gate(decision, many, context());
    assert.equal(asked.at(-1)!.questions.length, GATE_MAX_DECISION_QUESTIONS);
  } finally {
    release();
  }

  // A 1-hop entry reached only through a turned-down seed goes with it; one with another seed stays.
  resetGateVerdicts();
  release = configureLorebookManagerRuntime(
    baseRuntime({
      decisions: {
        evaluate: async () => ({ model: "noul-small", answers: { e1: 0.1 }, choices: {}, threshold: 0.5 }),
      },
    }),
  );
  try {
    for (const kind of ["constant", "keyword"]) {
      resetGateVerdicts();
      const prerequisite = item("a", "Loose A", ["bm25"]);
      const dependent = item("b", "Trusted B", [kind]);
      dependent.entry.relationships = { a: "needs" };
      const descendant = item("c", "Trusted C", ["constant"]);
      descendant.entry.relationships = { b: "needs" };
      const gated = await runStage2Gate(decision, stage1([descendant, dependent, prerequisite]), context());
      assert.deepEqual(gated.result.activated, []);
      assert.deepEqual(gated.info?.orphaned?.map((row) => row.ref).sort(), ["lore:b", "lore:c"]);
      assert.equal(gated.result.totalTokens, 0);
    }
    resetGateVerdicts();
    for (const contextKind of ["card_sheet", "card_inherited", "explicit"] as const) {
      resetGateVerdicts();
      const loose = item("a", "Loose A", ["bm25"]);
      const gate = item("b", "Gate B", ["constant"]);
      gate.entry.relationships = { a: "needs_any", "persona:fel": "needs_any" };
      const stub = item("stub", "Fel Stub", [contextKind === "explicit" ? "keyword" : contextKind]);
      stub.entry.relationships = { "persona:fel": "represents" };
      const result = stage1(contextKind === "explicit" ? [loose, gate] : [loose, gate, stub]);
      if (contextKind === "explicit") result.needsActiveRefs = ["persona:fel"];
      const out = await runStage2Gate(decision, result, context());
      assert.ok(
        out.result.activated.some((row) => row.entry.ref === gate.entry.ref),
        "OR gate retains active persona context",
      );
    }
    resetGateVerdicts();
    const withHop = stage1([
      item("harbor", "Harbor", ["keyword"]),
      item("susanoo", "Susanoo", ["bm25"], 30),
      { ...item("uchiha", "Uchiha", ["graph_1hop"], 20), viaRefs: ["lore:susanoo"] },
      {
        ...item("akatsuki", "Akatsuki", ["graph_1hop"]),
        viaRefs: ["lore:susanoo", "lore:harbor"],
        reasons: [
          { kind: "graph_1hop" as const, detail: "1-hop member_of → Susanoo", score: 1, fromRef: "lore:susanoo" },
          { kind: "graph_1hop" as const, detail: "1-hop located_in → Harbor", score: 1, fromRef: "lore:harbor" },
        ],
      },
    ]);
    const out = await runStage2Gate(decision, withHop, context({ chatId: "hop" }));
    assert.deepEqual(
      out.result.activated.map((row) => row.entry.name),
      ["Harbor", "Akatsuki"],
    );
    // "Kept N of M" reads checked minus dropped, so dropped holds only what the gate turned down (round 3: "-1 of 5").
    assert.deepEqual(
      out.info?.dropped.map((row) => row.name),
      ["Susanoo"],
    );
    assert.deepEqual(
      out.info?.orphaned?.map((row) => row.name),
      ["Uchiha"],
    );
    // Akatsuki stays through Harbor, and no longer claims a link to the dropped Susanoo.
    const akatsuki = out.result.activated.find((row) => row.entry.name === "Akatsuki")!;
    assert.deepEqual(akatsuki.viaRefs, ["lore:harbor"]);
    assert.deepEqual(
      akatsuki.reasons.map((reason) => reason.detail),
      ["1-hop located_in → Harbor"],
    );
    assert.equal(out.result.totalTokens, 20, "Harbor 10 + Akatsuki 10");

    // R1 S3: a card's linked entry (seed) whose gate only a loose pick opened closes with it, and so does what its card
    // link pulled; a second, independent seed keeps the child.
    const cardLink = (fromRef: string) => ({
      kind: "card_inherited" as const,
      detail: `Card link ${fromRef}`,
      score: 1,
      fromRef,
      relation: "family_of",
    });
    const cardChild = (seeds: string[]): LmRetrievalActivatedItem => ({
      ...item("fam", "Mina's Family", []),
      tier: "graph_1hop",
      reasons: seeds.map(cardLink),
      viaRefs: seeds,
    });
    const gatedSeed = (child: LmRetrievalActivatedItem, seeds: string[]): LmRetrievalResult => ({
      ...stage1([item("a", "Loose A", ["bm25"]), child]),
      cardInheritedSeedRefs: seeds,
      needsActiveRefs: ["char:mina", "char:kiri", ...seeds],
      cardSeedGates: [{ ref: "lore:mina", targets: ["lore:a"], mode: "all" }],
    });
    resetGateVerdicts();
    const closed = await runStage2Gate(decision, gatedSeed(cardChild(["lore:mina"]), ["lore:mina"]), context());
    assert.deepEqual(
      closed.result.activated.map((row) => row.entry.name),
      [],
      "the family leaves with the seed the rejected pick had opened",
    );
    assert.deepEqual(
      closed.info?.orphaned?.map((row) => row.name),
      ["Mina's Family"],
    );
    resetGateVerdicts();
    const twoSeeds = await runStage2Gate(
      decision,
      gatedSeed(cardChild(["lore:mina", "lore:kiri"]), ["lore:mina", "lore:kiri"]),
      context(),
    );
    const family = twoSeeds.result.activated.find((row) => row.entry.name === "Mina's Family");
    assert.ok(family, "an independent seed keeps the child");
    assert.deepEqual(family.viaRefs, ["lore:kiri"]);
    assert.deepEqual(
      family.reasons.map((reason) => reason.fromRef),
      ["lore:kiri"],
    );
    // A seed whose own entry the gate turned down still seeds: its card is in the scene.
    resetGateVerdicts();
    const seedItem = item("mina", "Mina's Entry", ["bm25"]);
    const ungated = await runStage2Gate(
      decision,
      {
        ...stage1([seedItem, cardChild(["lore:mina"])]),
        cardInheritedSeedRefs: ["lore:mina"],
        needsActiveRefs: ["char:mina", "lore:mina"],
      },
      context(),
    );
    assert.deepEqual(
      ungated.result.activated.map((row) => row.entry.name),
      ["Mina's Family"],
    );
    assert.deepEqual(ungated.result.activated[0]!.viaRefs, ["lore:mina"]);
  } finally {
    release();
  }

  // Decision model not set up (host answers null), or an Engine without the host: keep everything.
  resetGateVerdicts();
  release = configureLorebookManagerRuntime(baseRuntime({ decisions: { evaluate: async () => null } }));
  try {
    const out = await runStage2Gate(decision, mixed, context());
    assert.equal(out.info?.status, "unavailable");
    assert.equal(out.result.activated.length, 5);
  } finally {
    release();
  }
  release = configureLorebookManagerRuntime(baseRuntime());
  try {
    assert.equal((await runStage2Gate(decision, mixed, context())).info?.status, "unavailable");
    // Nothing meaning-only: nothing to ask, and no host needed.
    const plain = stage1([item("harbor", "Harbor", ["keyword"])]);
    assert.equal((await runStage2Gate(decision, plain, context())).info?.status, "nothing_to_check");
  } finally {
    release();
  }

  // A throwing host is an error, kept all; a hanging one times out inside the gate's own deadline.
  resetGateVerdicts();
  let seenSignal: AbortSignal | undefined;
  release = configureLorebookManagerRuntime(
    baseRuntime({
      decisions: {
        async evaluate(request) {
          if (request.messages[0]?.content === "boom") throw new Error("limit exceeded");
          seenSignal = request.signal;
          return new Promise(() => {});
        },
      },
    }),
  );
  try {
    const failed = await runStage2Gate(
      decision,
      mixed,
      context({ queryMessages: [{ role: "user", content: "boom" }] }),
    );
    assert.equal(failed.info?.status, "error");
    assert.match(failed.info?.detail ?? "", /limit exceeded/u);
    assert.equal(failed.result.activated.length, 5);
    // 4 s already spent: 4.5 s - 4 s = 0.5 s left for the gate.
    const before = Date.now();
    const slow = await runStage2Gate(decision, mixed, context({ startedAt: Date.now() - 4_000 }));
    assert.equal(slow.info?.status, "timeout");
    assert.ok(Date.now() - before < 1_500, "the gate's deadline, not the Engine's 5 s");
    assert.equal(seenSignal?.aborted, true, "the host call is aborted");
    assert.equal(slow.result.activated.length, 5);
    // 4.3 s spent: too little left to ask at all.
    const late = await runStage2Gate(decision, mixed, context({ startedAt: Date.now() - 4_300, chatId: "late" }));
    assert.equal(late.info?.status, "skipped");
  } finally {
    release();
  }

  // Librarian: one completion over compact rows; only listed ids count; the Compendium's connection, then the chat's.
  resetGateVerdicts();
  const resolved: Array<Parameters<LorebookManagerLanguageModelHost["resolveForRequest"]>[0]> = [];
  const prompts: string[] = [];
  let reply: string | null = '{"drop": ["e2", "e9"]}';
  release = configureLorebookManagerRuntime(
    baseRuntime({
      languageModels: {
        async resolveForRequest(request) {
          resolved.push(request);
          return {
            connectionId: request.connectionId ?? "agents-default",
            model: "tiny-librarian",
            async chatComplete(messages, options) {
              prompts.push(messages.map((m) => m.content).join("\n"));
              assert.equal(options?.temperature, 0);
              assert.ok(options?.signal instanceof AbortSignal);
              return { content: reply, finishReason: "stop" };
            },
          };
        },
      },
      json: { parseJsonish: (raw) => JSON.parse(raw) },
    }),
  );
  try {
    const out = await runStage2Gate(librarian, mixed, context());
    assert.equal(out.info?.status, "used");
    assert.equal(out.info?.mode, "librarian");
    assert.deepEqual(
      out.info?.dropped.map((row) => row.name),
      ["Kraken"],
      "e9 names nothing and is ignored; Kraken (e2) dropped, Gull (e1) kept",
    );
    assert.deepEqual(resolved[0], { connectionId: "lib-conn", chatConnectionId: "chat-conn" });
    assert.match(prompts[0]!, /e1 \| Gull \| lore \| gull \| Gull summary/u);
    assert.doesNotMatch(prompts[0]!, /Harbor \|/u, "trusted hits are not sent");
    assert.match(prompts[0]!, /Gulls cry over the boats\./u, "the scene is sent");

    // A card stub's placeholder summary is no summary: its row shows the entry's text. A cut row never splits an emoji.
    const wren = item("wren", "Wren", ["semantic"]);
    wren.entry = {
      ...wren.entry,
      description: "Linked lore entry for the Wren card",
      content: "Wren keeps the lighthouse.",
    };
    const long = item("long", "Long", ["semantic"]);
    long.entry = { ...long.entry, description: `${"a".repeat(238)}😀 and more` };
    const sentBefore = prompts.length;
    await runStage2Gate(librarian, stage1([wren, long]), context({ chatId: "stub-rows" }));
    const rows = prompts[sentBefore]!;
    assert.match(rows, /e1 \| Wren \| lore \| wren \| Wren keeps the lighthouse\./u);
    assert.ok(!rows.includes("Linked lore entry"), "the placeholder isn't sent");
    assert.ok(!/[\uD800-\uDBFF]/u.test(rows), "no half emoji");
    assert.match(rows, /e2 \| Long \| lore \| long \| a{238}…/u, "cut before the emoji");

    // Legacy keep format with an unknown ID or non-string element fails open rather than dropping everything.
    reply = '{"keep": ["e1", "e9"]}';
    const legacyUnknown = await runStage2Gate(librarian, mixed, context({ chatId: "legacy-unknown" }));
    assert.equal(legacyUnknown.info?.status, "error");
    assert.equal(legacyUnknown.result.activated.length, 5);

    reply = '{"keep": [1, "e1"]}';
    const legacyNonString = await runStage2Gate(librarian, mixed, context({ chatId: "legacy-nonstring" }));
    assert.equal(legacyNonString.info?.status, "error");
    assert.equal(legacyNonString.result.activated.length, 5);

    reply = "I think they are all fine!";
    const unreadable = await runStage2Gate(librarian, mixed, context({ chatId: "other" }));
    assert.equal(unreadable.info?.status, "error");
    assert.equal(unreadable.result.activated.length, 5, "an unreadable reply drops nothing");

    // Truncated Librarian reply fails open instead of dropping entries.
    const truncRelease = configureLorebookManagerRuntime(
      baseRuntime({
        languageModels: {
          async resolveForRequest() {
            return {
              connectionId: "lib-conn",
              model: "tiny-librarian",
              async chatComplete() {
                return { content: '{"keep": ["e1"]', finishReason: "length" };
              },
            };
          },
        },
        json: { parseJsonish: (raw) => JSON.parse(raw) },
      }),
    );
    try {
      const truncated = await runStage2Gate(librarian, mixed, context({ chatId: "trunc" }));
      assert.equal(truncated.info?.status, "error");
      assert.equal(truncated.result.activated.length, 5);
    } finally {
      truncRelease();
    }
  } finally {
    release();
  }

  // Decision mode reports exact checked count (<= GATE_MAX_DECISION_QUESTIONS = 16).
  resetGateVerdicts();
  const largeResult = stage1(Array.from({ length: 18 }, (_v, i) => item(`d${i}`, `Loose ${i}`, ["bm25"])));
  const decisionCapRelease = configureLorebookManagerRuntime(
    baseRuntime({
      decisions: {
        async evaluate(req) {
          assert.equal(req.questions.length, GATE_MAX_DECISION_QUESTIONS);
          return { answers: {}, threshold: 0.5, model: "sys1" };
        },
      },
    }),
  );
  try {
    const capped = await runStage2Gate(
      { stage2Gate: "decision", librarianConnectionId: null },
      largeResult,
      context({ chatId: "cap16" }),
    );
    assert.equal(capped.info?.checked, GATE_MAX_DECISION_QUESTIONS);
  } finally {
    decisionCapRelease();
  }
}

// ── Live: a Compendium with a Decision gate drops a meaning-only pick, and the run says so. ──

const CONCEPTS: Array<RegExp> = [/storm|tempest|gale/u, /sea|wave|water|ocean/u, /ship|sail|boat/u, /fire|flame/u];
const conceptVector = (text: string) => {
  const words = text.toLowerCase().match(/[a-z]+/gu) ?? [];
  return CONCEPTS.map((pattern) => words.filter((word) => pattern.test(word)).length);
};

async function liveCase() {
  resetGateVerdicts();
  resetSemanticIndexState();
  const documents = makeMemoryDocStore();
  const books = [
    {
      id: "coast",
      data: { name: "Coast", category: "world" },
      entries: [
        { id: "gale", name: "Gale Sea", content: "Gales churn the grey ocean." },
        { id: "anchor", name: "Anchor", keys: ["anchor"], content: "The anchor holds." },
      ] as Array<Record<string, unknown>>,
    },
  ];
  let messages: LorebookManagerMessageRecord[] = [];
  let decisionCalls = 0;
  let verdict = 0.1;
  const runtime: LorebookManagerRuntimeHost = {
    ...baseRuntime(),
    async resolveEmbeddings() {
      return {
        spaceId: "remote:test",
        label: "Test",
        async embed(texts) {
          return texts.map(conceptVector);
        },
      };
    },
    decisions: {
      async evaluate() {
        decisionCalls++;
        return { model: "noul-small", answers: { e1: verdict }, choices: {}, threshold: 0.5 };
      },
    },
    persistence: {
      documents,
      async listMessages() {
        return messages;
      },
      async getChat(chatId) {
        return { id: chatId, name: "Sea", characterIds: [], personaId: null, connectionId: null };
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
    },
  };
  const release = configureLorebookManagerRuntime(runtime);
  try {
    const compendium = await createCompendium(documents, {
      name: "Coast",
      lorebookIds: ["coast"],
      retrievalSettings: { semanticEnabled: true, queryMessageCount: 1, stage2Gate: "decision" },
    });
    assert.equal(compendium.retrievalSettings.stage2Gate, "decision");
    await setChatCompendiumBinding(documents, "sea", compendium.id);
    await refreshLiveClaims();
    const request = {
      chatId: "sea",
      chatMeta: { enableAgents: true, activeAgentIds: ["lorebook-manager"] },
      mode: "roleplay",
    };
    messages = [
      {
        id: "1",
        role: "user",
        content: "A tempest rises over the waves, drop the anchor.",
        extra: "{}",
        createdAt: "2026-11-26T00:00:01Z",
      },
    ];
    // The first turn may lack vectors (they index in the background); settle, then run the turn that counts.
    await provideLoreText({ ...request, previewOnly: true });
    await settleBackgroundIndexing();
    resetGateVerdicts();
    decisionCalls = 0;

    // Peek first: it asks once and records nothing.
    const peek = await provideLoreText({ ...request, previewOnly: true });
    assert.doesNotMatch(peek ?? "", /Gales churn/u, "the Decision model turned the meaning-only pick down");
    assert.match(peek ?? "", /The anchor holds\./u, "a keyword hit is never checked");
    assert.equal(decisionCalls, 1);
    // The real turn reuses Peek's run (turn reuse), so Peek showed exactly what is sent.
    const lore = await provideLoreText(request);
    assert.equal(lore, peek);
    assert.equal(decisionCalls, 1, "no second call for the same scene");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reusedRun = (documents.docs.get("live_run:sea")?.data as { runs?: Array<Record<string, any>> })?.runs?.[0];
    assert.equal(reusedRun?.reused, true);
    assert.equal(reusedRun?.gate?.ms, 0, "reused run reports 0 ms for gate");
    assert.equal(reusedRun?.semantic?.embedMs, 0, "reused run reports 0 ms for semantic");
    // A swipe of that reply: the same messages before it, so the same lore and still no call (round 3: swipes differed).
    messages = [
      ...messages,
      {
        id: "r1",
        role: "assistant",
        content: "The gale tears the sails.",
        extra: "{}",
        createdAt: "2026-11-26T00:00:01Z",
      },
    ];
    assert.equal(await provideLoreText({ ...request, regenerateMessageId: "r1" }), peek);
    assert.equal(decisionCalls, 1, "a swipe runs nothing again");
    messages = messages.slice(0, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const run = (documents.docs.get("live_run:sea")?.data as { runs?: Array<Record<string, any>> })?.runs?.[0];
    assert.equal(run?.gate?.mode, "decision");
    assert.equal(run?.reused, undefined, "regenerateMessageId invalidates the placement turn cache");
    assert.equal(run?.gate?.status, "cached", "the unchanged scene still reuses the gate verdict");
    assert.deepEqual(run?.gate?.dropped, [{ ref: "lore:gale", name: "Gale Sea" }]);
    assert.equal(typeof run?.totalMs, "number");
    assert.ok(run!.totalMs >= run!.durationMs - 1, "the whole turn includes Stage 1");
    assert.ok(!run?.activated.some((row: { ref: string }) => row.ref === "lore:gale"));

    // A yes keeps it.
    verdict = 0.9;
    messages = [
      {
        id: "2",
        role: "user",
        content: "The tempest grows over the waves.",
        extra: "{}",
        createdAt: "2026-11-26T00:00:02Z",
      },
    ];
    assert.match((await provideLoreText(request)) ?? "", /Gales churn/u);
  } finally {
    await settleBackgroundIndexing();
    release();
  }
}

async function summaryRefundFallbackCase() {
  resetGateVerdicts();
  const release = configureLorebookManagerRuntime(
    baseRuntime({
      decisions: {
        async evaluate() {
          return { model: "fake", answers: { e1: 0, e2: 0 }, choices: {}, threshold: 0.6 };
        },
      },
    }),
  );
  try {
    const parent = item("parent", "Parent", ["constant"], 60);
    parent.injectedContent = parent.entry.content + "\nRelated entries: hidden child";
    const winner = item("winner", "Winner", ["semantic"], 30);
    winner.entry.group = "choice";
    const fallback = item("fallback", "Fallback", ["keyword"], 55);
    fallback.entry.group = "choice";
    const child = entry("child", "Child", "Hidden child");
    child.relationships = { winner: "needs" };
    const result = stage1([parent, winner]);
    result.tokenBudget = 100;
    result.bookTokenBudgets = { book: 100 };
    result.relatedSummaries = {
      allocatedTokens: 20,
      usedTokens: 20,
      parents: [
        {
          parentRef: parent.entry.ref,
          baseTokens: 40,
          tokens: 60,
          lines: [
            {
              childRef: child.ref,
              name: child.name,
              kind: "summary" as const,
              relation: "located_in",
              direction: "in" as const,
              description: child.description,
            },
          ],
        },
      ],
    };
    result.suppressed = [
      { entry: fallback.entry, tokens: 55, reason: "group_excluded", detail: "winner", candidate: fallback },
    ];
    const payload = {
      nodes: [parent.entry, winner.entry, fallback.entry, child],
      lorebooks: [],
      explicitEdges: [],
      mentionEdges: [],
      danglingRelationshipCount: 0,
    };
    const outcome = await runStage2Gate(decision, result, context({ chatId: "summary-refund" }), (value) =>
      finalizeRelatedSummaries(value, payload),
    );
    assert.deepEqual(
      outcome.result.activated.map((row) => row.entry.id),
      ["parent", "fallback"],
      "invalid summaries release total and book space before group fallback selection",
    );
    assert.equal(outcome.result.totalTokens, 95);
    assert.equal(outcome.result.relatedSummaries?.usedTokens, 0);
    winner.entry.relationships = { "char:hero": "represents" };
    const sibling = item("sibling", "Sibling", ["keyword"], 5);
    sibling.entry.relationships = { "char:hero": "represents" };
    const aliasResult = {
      ...result,
      activated: [parent, winner, sibling],
      suppressed: [],
      tokenBudget: 200,
      totalTokens: 95,
      summaryAliasGroups: [
        { stubRef: winner.entry.ref, entityRefs: ["char:hero"] },
        { stubRef: sibling.entry.ref, entityRefs: ["char:hero"] },
      ],
    };
    const aliasOutcome = await runStage2Gate(
      decision,
      aliasResult,
      context({ chatId: "summary-alias-drop" }),
      (value) => finalizeRelatedSummaries(value, { ...payload, nodes: [...payload.nodes, sibling.entry] }),
    );
    assert.equal(
      aliasOutcome.result.relatedSummaries?.usedTokens,
      0,
      "a retained sibling alias cannot resurrect a prerequisite explicitly rejected by the Librarian",
    );
    child.relationships = { "char:hero": "needs" };
    fallback.entry.relationships = { "char:hero": "represents" };
    const restoredResult = {
      ...result,
      tokenBudget: 200,
      bookTokenBudgets: { book: 200 },
      summaryAliasGroups: [
        { stubRef: winner.entry.ref, entityRefs: ["char:hero"] },
        { stubRef: fallback.entry.ref, entityRefs: ["char:hero"] },
      ],
    };
    const restored = await runStage2Gate(
      decision,
      restoredResult,
      context({ chatId: "summary-fallback-restores" }),
      (value) => finalizeRelatedSummaries(value, payload),
    );
    assert.equal(
      restored.result.relatedSummaries?.usedTokens,
      20,
      "a selected fallback can retain an originally planned line whose card prerequisite is valid again",
    );
    assert.match(restored.result.activated[0]!.injectedContent ?? "", /hidden child/u);
    assert.equal(restored.result.totalTokens, 115);
    fallback.entry.relationships = {};
    fallback.score = 10;
    const trigger = item("trigger", "Trigger", ["semantic"], 20);
    trigger.entry.group = "unlock";
    trigger.entry.lorebookId = "other";
    const unlock = item("unlock", "Unlock", ["keyword"], 5);
    unlock.entry.group = "unlock";
    unlock.entry.lorebookId = "other";
    unlock.entry.relationships = { "char:hero": "represents" };
    const crossBook = {
      ...result,
      activated: [parent, winner, trigger],
      tokenBudget: 200,
      bookTokenBudgets: { book: 100, other: 100 },
      summaryAliasGroups: [
        { stubRef: winner.entry.ref, entityRefs: ["char:hero"] },
        { stubRef: unlock.entry.ref, entityRefs: ["char:hero"] },
      ],
      suppressed: [
        ...result.suppressed,
        { entry: unlock.entry, tokens: 5, reason: "group_excluded" as const, detail: "trigger", candidate: unlock },
      ],
    };
    const capped = await runStage2Gate(decision, crossBook, context({ chatId: "summary-fallback-book-cap" }), (value) =>
      finalizeRelatedSummaries(value, { ...payload, nodes: [...payload.nodes, trigger.entry, unlock.entry] }),
    );
    assert.ok(
      !capped.result.activated.some((row) => row.entry.id === "unlock"),
      "restoring a summary in another book must recheck that book's cap too",
    );
    assert.equal(capped.result.totalTokens, 95);
  } finally {
    release();
    resetGateVerdicts();
  }
}

/** A parent a loose pick pulled in reads lines now; when the gate turns that pick down, the lines leave with it. */
async function pulledParentLinesCase() {
  resetGateVerdicts();
  const release = configureLorebookManagerRuntime(
    baseRuntime({
      decisions: {
        async evaluate() {
          return { model: "fake", answers: { e1: 0 }, choices: {}, threshold: 0.6 };
        },
      },
    }),
  );
  try {
    const seed = item("seed", "Seed", ["semantic"], 20);
    const hall = {
      ...item("hall", "Hall", [], 40),
      tier: "graph_1hop" as const,
      reasons: [
        {
          kind: "graph_1hop" as const,
          detail: "1-hop part_of → Seed",
          fromRef: seed.entry.ref,
          pull: "default" as const,
        },
      ],
      viaRefs: [seed.entry.ref],
    };
    hall.injectedContent = `${hall.entry.content}\nRelated entries: Guard`;
    const harbor = item("harbor", "Harbor", ["keyword"], 10);
    const guard = entry("guard", "Guard", "Guard");
    const result = stage1([harbor, seed, hall]);
    result.relatedSummaries = {
      allocatedTokens: 30,
      usedTokens: 10,
      parents: [
        {
          parentRef: hall.entry.ref,
          baseTokens: 30,
          tokens: 40,
          lines: [
            {
              childRef: guard.ref,
              name: guard.name,
              kind: "summary" as const,
              relation: "member_of",
              direction: "in" as const,
              description: "Guard",
            },
          ],
        },
      ],
    };
    const payload = {
      nodes: [harbor.entry, seed.entry, hall.entry, guard],
      lorebooks: [],
      explicitEdges: [],
      mentionEdges: [],
      danglingRelationshipCount: 0,
    };
    const outcome = await runStage2Gate(decision, result, context({ chatId: "pulled-parent-lines" }), (value) =>
      finalizeRelatedSummaries(value, payload),
    );
    assert.deepEqual(
      outcome.result.activated.map((row) => row.entry.id),
      ["harbor"],
      "a pulled parent leaves with the loose pick that pulled it",
    );
    assert.equal(outcome.result.relatedSummaries?.parents.length, 0, "its lines leave with it");
    assert.equal(outcome.result.relatedSummaries?.usedTokens, 0);
    assert.equal(outcome.result.totalTokens, 10, "and so do its tokens");
  } finally {
    release();
    resetGateVerdicts();
  }
}

// A card's Links-only fragment shares a group with a loose pick Stage 2 drops. The fragment holds no entry, so the
// group's next member still takes the place, and the remaining member names it, not the fragment.
async function fragmentHoldsNoGroupCase() {
  resetGateVerdicts();
  const release = configureLorebookManagerRuntime(
    baseRuntime({
      decisions: {
        async evaluate() {
          return { model: "fake", answers: { e1: 0, e2: 0 }, choices: {}, threshold: 0.6 };
        },
      },
    }),
  );
  try {
    const frag = item("frag", "Mina", ["card_sheet"], 10);
    frag.tier = "card";
    frag.entry.group = "choice";
    frag.injectedContent = "Mina's links:\n- Family: Mother";
    const winner = item("winner", "Winner", ["semantic"], 30);
    winner.entry.group = "choice";
    const fallback = item("fallback", "Fallback", ["keyword"], 20);
    fallback.entry.group = "choice";
    const tooBig = item("toobig", "Too Big", ["keyword"], 200);
    tooBig.entry.group = "choice";
    const result = stage1([frag, winner]);
    result.tokenBudget = 100;
    result.relatedSummaries = {
      allocatedTokens: 10,
      usedTokens: 10,
      parents: [{ parentRef: frag.entry.ref, baseTokens: 0, tokens: 10, summaryOnly: true, lines: [] }],
    };
    result.suppressed = [
      { entry: fallback.entry, tokens: 20, reason: "group_excluded", detail: "winner", candidate: fallback },
      { entry: tooBig.entry, tokens: 200, reason: "group_excluded", detail: "winner", candidate: tooBig },
    ];
    const outcome = await runStage2Gate(decision, result, context({ chatId: "fragment-group" }), (value) => value);
    assert.deepEqual(
      outcome.result.activated.map((row) => row.entry.id),
      ["frag", "fallback"],
      "the group's next member replaces the dropped winner beside a fragment",
    );
    assert.equal(
      outcome.result.suppressed.find((row) => row.entry.id === "toobig")?.detail,
      'Replaced by "Fallback" in group "choice"',
      "the fragment is never named as the group's winner",
    );
  } finally {
    release();
    resetGateVerdicts();
  }
}

async function gateScopeCases() {
  const looseSeed = item("loose", "Loose", ["bm25"]);
  const kwSeed = item("kw", "Keyword", ["keyword"]);
  const hopFromLoose: LmRetrievalActivatedItem = {
    entry: entry("hop-loose", "HopLoose", "Loose neighbor"),
    tokens: 15,
    score: 2,
    tier: "graph_1hop",
    reasons: [{ kind: "graph_1hop", detail: "1-hop", score: 2, fromRef: looseSeed.entry.ref }],
    viaRefs: [looseSeed.entry.ref],
  };
  const hopFromKw: LmRetrievalActivatedItem = {
    entry: entry("hop-kw", "HopKw", "Keyword neighbor"),
    tokens: 15,
    score: 2,
    tier: "graph_1hop",
    reasons: [{ kind: "graph_1hop", detail: "1-hop", score: 2, fromRef: kwSeed.entry.ref }],
    viaRefs: [kwSeed.entry.ref],
  };
  const hopFromBoth: LmRetrievalActivatedItem = {
    entry: entry("hop-both", "HopBoth", "Shared neighbor"),
    tokens: 15,
    score: 2,
    tier: "graph_1hop",
    reasons: [
      { kind: "graph_1hop", detail: "1-hop", score: 2, fromRef: looseSeed.entry.ref },
      { kind: "graph_1hop", detail: "1-hop", score: 2, fromRef: kwSeed.entry.ref },
    ],
    viaRefs: [looseSeed.entry.ref, kwSeed.entry.ref],
  };
  const pinnedSection: LmRetrievalActivatedItem = {
    entry: entry("pinned-sec", "PinnedSection", "Split section"),
    tokens: 15,
    score: 1.8,
    tier: "graph_1hop",
    reasons: [
      {
        kind: "graph_1hop",
        detail: "2-hop part_of (Pin) → HopLoose",
        score: 1.8,
        fromRef: hopFromLoose.entry.ref,
        relation: "part_of",
        pull: "pin",
      },
    ],
    viaRefs: [hopFromLoose.entry.ref],
  };

  const scoped = stage1([looseSeed, kwSeed, hopFromLoose, hopFromKw, hopFromBoth, pinnedSection]);
  assert.deepEqual(
    gateCandidates(scoped, "loose").map((i) => i.entry.ref),
    ["lore:loose"],
  );
  assert.deepEqual(
    gateCandidates(scoped, "loose_and_their_1hop").map((i) => i.entry.ref),
    ["lore:loose", "lore:hop-loose"],
    "loose_and_their_1hop includes only 1-hop pulled solely by loose hits (excluding dual/keyword/pinned)",
  );
  assert.deepEqual(
    gateCandidates(scoped, "loose_and_all_1hop").map((i) => i.entry.ref),
    ["lore:loose", "lore:hop-loose", "lore:hop-kw", "lore:hop-both"],
    "loose_and_all_1hop checks all non-pinned 1-hop neighbors while leaving pinned sections tied to parent",
  );

  // stage2MaxChecks overrides the default 16 cap (e.g. 2 or 20).
  resetGateVerdicts();
  const askedCounts: number[] = [];
  const release = configureLorebookManagerRuntime(
    baseRuntime({
      decisions: {
        async evaluate(request) {
          askedCounts.push(request.questions.length);
          const answers: Record<string, number> = {};
          request.questions.forEach((q, idx) => {
            // Reject the 2nd checked entry (hop-loose when scope = loose_and_their_1hop).
            answers[q.id] = idx === 1 ? 0.1 : 0.9;
          });
          return { model: "noul-small", answers, choices: {}, threshold: 0.5 };
        },
      },
    }),
  );
  try {
    const scopeRun = await runStage2Gate(
      { ...decision, stage2GateScope: "loose_and_their_1hop", stage2MaxChecks: 10 },
      scoped,
      context({ chatId: "scope-check" }),
    );
    assert.equal(scopeRun.info?.checked, 2);
    assert.deepEqual(scopeRun.info?.dropped, [{ ref: "lore:hop-loose", name: "HopLoose" }]);
    assert.ok(
      !scopeRun.result.activated.some((row) => row.entry.ref === "lore:hop-loose"),
      "rejected 1-hop entry is dropped",
    );
    assert.ok(
      !scopeRun.result.activated.some((row) => row.entry.ref === "lore:pinned-sec"),
      "pinned section orphaned when its rejected 1-hop parent drops",
    );
    assert.ok(
      scopeRun.result.activated.some((row) => row.entry.ref === "lore:loose"),
      "surviving loose parent stays",
    );

    resetGateVerdicts();
    const many = stage1(Array.from({ length: 22 }, (_v, i) => item(`m${i}`, `M${i}`, ["semantic"])));
    await runStage2Gate({ ...decision, stage2MaxChecks: 20 }, many, context({ chatId: "cap-20" }));
    assert.equal(askedCounts.at(-1), 20, "stage2MaxChecks=20 sends 20 checks instead of 16");
  } finally {
    release();
    resetGateVerdicts();
  }
}

async function main() {
  await summaryRefundFallbackCase();
  await fragmentHoldsNoGroupCase();
  await pulledParentLinesCase();
  await gateScopeCases();
  await unitCases();
  await liveCase();
  console.log("lorebook-manager gate regression passed");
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
