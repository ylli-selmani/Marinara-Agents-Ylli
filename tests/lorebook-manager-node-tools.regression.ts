/**
 * Node tools: plan a selected, already-tidied root and optionally its frozen one-hop neighbourhood, then run
 * Weaver-only or Scribe + Weaver on it. A fake model host answers; no model is called for real.
 * Run: npx tsx --tsconfig tests/tsconfig.regressions.json tests/lorebook-manager-node-tools.regression.ts
 */
import assert from "node:assert/strict";
import {
  fetchNodeTool,
  NodeToolJobMissingError,
} from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/api.js";
import {
  rememberFillSources,
  savedFillSources,
} from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/fill-sources.js";
import {
  CompendiumStoreError,
  LOREBOOK_MANAGER_PACKAGE_ID,
  createCompendium,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/compendiums-store.js";
import {
  WEAVER_SYSTEM,
  listScribeRuns,
  redoLastScribe,
  runScribeWeaver,
  scribeHash,
  stopScribeWeaver,
  untidiedEntryIds,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/scribe-weaver.js";
import {
  getNodeToolJob,
  getActiveNodeToolJob,
  planNodeTool,
  startNodeToolJob,
  stopNodeToolJob,
  stopNodeTools,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/node-tools.js";
import { lorebookManagerRoutes } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/routes.js";
import { runInBackgroundQueue } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/loresmith.js";
import {
  createProposal,
  listProposals,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/proposals-store.js";
import {
  configureLorebookManagerRuntime,
  type LorebookManagerDocumentRecord,
  type LorebookManagerDocumentStore,
  type LorebookManagerRuntimeHost,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import { saveSettings } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/settings-store.js";
import type {
  LmNodeToolJob,
  LmNodeToolPlan,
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

interface FakeBook {
  id: string;
  data: Record<string, unknown>;
  entries: Array<Record<string, unknown>>;
}

const books: FakeBook[] = [
  {
    id: "court",
    data: { name: "Ashen Court", category: "world", enabled: true },
    entries: [
      {
        id: "root",
        name: "Ashen Crown",
        keys: ["Ashen Crown"],
        tag: "item",
        description: "An old crown.",
        content: "The Ashen Crown waits in the vault. Hollow Knight guards the hall.",
        relationships: {
          "vault-keeper": "owns",
          guard: "owns",
          scribe: "owns",
          witness: "owns",
          sealed: "located_in",
        },
      },
      {
        id: "vault-keeper",
        name: "Vault Keeper",
        keys: ["Vault Keeper"],
        tag: "character",
        description: "Keeps the vault.",
        content: "The Vault Keeper guards the door.",
      },
      {
        id: "chronicler",
        name: "Chronicler",
        keys: ["Chronicler"],
        description: "",
        content: "The Chronicler writes about the Ashen Crown every night.",
      },
      {
        id: "ledger",
        name: "Ledger",
        keys: ["Ledger"],
        description: "A record of debts.",
        content: "Names and amounts fill the ledger.",
        relationships: { root: "related_to" },
      },
      {
        id: "hollow-knight",
        name: "Hollow Knight",
        keys: ["Hollow Knight"],
        description: "A silent knight.",
        content: "The Hollow Knight serves the crown's bearer.",
      },
      {
        id: "guard",
        name: "Wall Guard",
        keys: ["Wall Guard"],
        description: "A guard.",
        content: "The Wall Guard stands watch.",
      },
      {
        id: "scribe",
        name: "Court Scribe",
        keys: ["Court Scribe"],
        description: "Writes the court's letters.",
        content: "The Court Scribe keeps the rolls.",
      },
      {
        id: "witness",
        name: "Witness",
        keys: ["Witness"],
        description: "Saw the vault open.",
        content: "The Witness says little.",
      },
      {
        id: "sealed",
        name: "Sealed Door",
        keys: ["Sealed Door"],
        locked: true,
        description: "A locked door.",
        content: "The Sealed Door never opens.",
      },
      {
        id: "far",
        name: "Distant Star",
        keys: ["Distant Star"],
        description: "Far away.",
        content: "Nothing near the court.",
      },
    ],
  },
];

const entry = (id: string) => books[0]!.entries.find((item) => item.id === id)!;
const isLinksPrompt = (prompt: string) => prompt.includes("\ntargets:\n");
const shortFor = (prompt: string, name: string) => new RegExp(`\\[(e\\d+)\\] ${name}\\n`).exec(prompt)?.[1] ?? "e?";
const linkAnswer = (prompt: string) =>
  JSON.stringify({
    entries: prompt.split("\n\n").flatMap((block) => {
      const id = /\[(e\d+)\]/.exec(block)?.[1];
      if (!id) return [];
      const target = /- (t\d+) /.exec(block)?.[1];
      return [{ id, links: target ? [{ from: id, to: target, relation: "ally_of" }] : [] }];
    }),
  });

async function waitForJob(jobId: string, matches: (job: LmNodeToolJob) => boolean): Promise<LmNodeToolJob> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const job = getNodeToolJob(jobId);
    if (job && matches(job)) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for node tools job ${jobId}`);
}

function captureRoutes() {
  type FakeHandler = (request: { body?: unknown; query?: unknown }, reply: unknown) => Promise<unknown>;
  interface FakeReply {
    statusCode: number;
    code(status: number): FakeReply;
    send(payload: unknown): { statusCode: number; body: unknown };
  }
  const handlers = new Map<string, FakeHandler>();
  const app: Record<string, unknown> = {};
  for (const method of ["get", "post", "put", "patch", "delete"] as const) {
    app[method] = (path: string, handler: FakeHandler) => {
      handlers.set(`${method.toUpperCase()} ${path}`, handler);
    };
  }
  const makeReply = (): FakeReply => {
    const reply: FakeReply = {
      statusCode: 200,
      code(status: number) {
        reply.statusCode = status;
        return reply;
      },
      send(payload: unknown) {
        return { statusCode: reply.statusCode, body: payload };
      },
    };
    return reply;
  };
  const call = async (
    method: string,
    path: string,
    request: { body?: unknown; query?: unknown } = {},
  ): Promise<unknown> => {
    const handler = handlers.get(`${method} ${path}`);
    if (!handler) throw new Error(`No fake route ${method} ${path}`);
    return await handler(request, makeReply() as never);
  };
  return { app, call };
}

// Fill entry (card, chat) and the Scribe (chat) keep their source choices in one place per Compendium (H2-5.5): each
// write keeps what the other saved, so picking a chat in the Scribe never forgets Fill entry's card choice.
function fillSourceChoices() {
  const store = new Map<string, string>();
  const changed: string[] = [];
  let blocked = false;
  const host = globalThis as { window?: unknown };
  host.window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (blocked) throw new Error("QuotaExceededError");
        store.set(key, value);
      },
    },
    dispatchEvent: (event: Event) => {
      changed.push(String((event as CustomEvent<unknown>).detail));
      return true;
    },
  };
  try {
    assert.deepEqual(savedFillSources("c1"), { card: null, chat: null, chatId: null }, "nothing saved yet");
    rememberFillSources("c1", { card: false });
    assert.deepEqual(rememberFillSources("c1", { chat: true, chatId: "chat-2" }), {
      card: false,
      chat: true,
      chatId: "chat-2",
    });
    rememberFillSources("c1", { chat: false });
    assert.deepEqual(
      savedFillSources("c1"),
      { card: false, chat: false, chatId: "chat-2" },
      "only the choice given changes",
    );
    assert.deepEqual(savedFillSources("c2"), { card: null, chat: null, chatId: null }, "per Compendium");
    store.set("lm-fill-sources:c3", "{not json");
    assert.deepEqual(
      rememberFillSources("c3", { card: true }),
      { card: true, chat: null, chatId: null },
      "a broken save",
    );
    // What is saved wins over what a panel showed, since the Scribe may have saved since (H2-5.5 review).
    assert.deepEqual(
      savedFillSources("c1", { card: true, chat: true, chatId: "chat-9" }),
      { card: false, chat: false, chatId: "chat-2" },
      "saved choices win",
    );
    // Each save tells the open panels, so Fill entry follows a chat picked in the Scribe.
    assert.deepEqual(changed, ["c1", "c1", "c1", "c3"], "every save is announced");
    // Storage that refuses the write keeps the panel's earlier choices instead of the defaults.
    store.clear();
    blocked = true;
    assert.deepEqual(
      rememberFillSources("c4", { chat: false }, { card: false, chat: null, chatId: null }),
      { card: false, chat: false, chatId: null },
      "blocked storage keeps the panel's choices",
    );
  } finally {
    delete host.window;
  }
}

async function main() {
  fillSourceChoices();
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('{"error":"Temporary failure"}', { status: 503 });
    await assert.rejects(
      fetchNodeTool("running-job"),
      (error) => error instanceof Error && !(error instanceof NodeToolJobMissingError),
      "transient status failures must not permit forgetting the running job",
    );
    globalThis.fetch = async () => new Response('{"error":"Job not found"}', { status: 404 });
    await assert.rejects(fetchNodeTool("expired-job"), NodeToolJobMissingError, "only an unknown job can be dismissed");
  } finally {
    globalThis.fetch = originalFetch;
  }
  const documents = makeMemoryDocStore();
  const prompts: string[] = [];
  const systems: string[] = [];
  let answer: (prompt: string) => string = () => '{"entries": []}';
  let blockNext = false;
  let beforeAnswer: (() => Promise<void>) | null = null;
  const characters = [{ id: "hero", data: { name: "Hero", description: "The card." }, comment: "" }];
  const runtime: LorebookManagerRuntimeHost = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    persistence: { documents },
    languageModels: {
      async resolveForRequest() {
        return {
          connectionId: "fake-connection",
          model: "fake-model",
          async chatComplete(chat, options) {
            const before = beforeAnswer;
            beforeAnswer = null;
            await before?.();
            const prompt = chat.find((message) => message.role === "user")?.content ?? "";
            prompts.push(prompt);
            systems.push(chat.find((message) => message.role === "system")?.content ?? "");
            if (blockNext) {
              blockNext = false;
              await new Promise<void>((_resolve, reject) => {
                const signal = options?.signal;
                if (signal?.aborted) {
                  reject(new Error("aborted"));
                  return;
                }
                signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
              });
            }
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
        return characters;
      },
      async listPersonas() {
        return [];
      },
    },
  };
  const release = configureLorebookManagerRuntime(runtime);
  try {
    await saveSettings(documents, { scribe: { batchSize: 5 } });
    const compendium = await createCompendium(documents, { name: "Ashen Court", lorebookIds: ["court"] });

    // Tidy the root first with an ordinary run, so Node tools are acting on an already-tidied entry.
    answer = (prompt) => {
      const id = shortFor(prompt, "Ashen Crown");
      return isLinksPrompt(prompt)
        ? JSON.stringify({ entries: id === "e?" ? [] : [{ id, links: [] }] })
        : JSON.stringify({ entries: id === "e?" ? [] : [{ id }] });
    };
    assert.equal((await runScribeWeaver(compendium.id, { entryIds: ["root"] })).status, "done");
    assert.equal((await untidiedEntryIds(["court"], compendium.id)).includes("root"), false, "the root is tidied");
    const stateDocId = `scribe_state:${compendium.id}`;
    const stateBefore = structuredClone((await documents.getById(LOREBOOK_MANAGER_PACKAGE_ID, stateDocId))!.data);
    const oldPending = await createProposal(documents, {
      kind: "update_entry",
      lorebookId: "court",
      targetEntryId: "root",
      entryName: "Ashen Crown",
      patch: { description: "An earlier suggestion." },
      source: "scribe_weaver",
      compendiumId: compendium.id,
    });
    const hashBefore = scribeHash({
      id: "root",
      name: "Ashen Crown",
      content: String(entry("root").content),
      description: String(entry("root").description),
      tag: String(entry("root").tag),
      keys: entry("root").keys as string[],
      relationships: entry("root").relationships as Record<string, string>,
    });

    // Plan: no model call, root first, one-hop explicit + mention neighbours both ways, locked and far entries out.
    const callsBeforePlan = prompts.length;
    const plan = await planNodeTool({
      compendiumId: compendium.id,
      rootRef: "lore:root",
      mode: "weaver",
      includeNeighbors: true,
    });
    assert.equal(prompts.length, callsBeforePlan, "building a plan never calls a model");
    assert.equal(plan.entries[0]!.id, "root", "the root is first");
    assert.deepEqual(
      plan.entries.map((item) => item.id),
      ["root", "vault-keeper", "chronicler", "ledger", "hollow-knight", "guard", "scribe", "witness"],
      "explicit neighbours either way and non-roster incoming/outgoing mentions; locked and unrelated entries are out",
    );
    assert.equal(plan.batchSize, 5);
    assert.equal(plan.estimatedCalls, 3, "root gets its own call, then two neighbour batches of five");
    assert.equal(plan.truncated, false);
    const rootOnly = await planNodeTool({
      compendiumId: compendium.id,
      rootRef: "lore:root",
      mode: "weaver",
      includeNeighbors: false,
    });
    assert.deepEqual(
      rootOnly.entries.map((item) => item.id),
      ["root"],
    );
    assert.equal(rootOnly.estimatedCalls, 1);
    const planWith = (neighboursPerCall: number) =>
      planNodeTool({
        compendiumId: compendium.id,
        rootRef: "lore:root",
        mode: "duo",
        includeNeighbors: true,
        neighboursPerCall,
      });
    const onePerCall = await planWith(1);
    assert.equal(onePerCall.batchSize, 1);
    assert.equal(onePerCall.estimatedCalls, 16, "seven neighbours one per call, plus the root, Scribe and Weaver each");
    assert.equal((await planWith(3)).estimatedCalls, 8, "root + three batches (3, 3, 1), two calls each");
    assert.equal((await planWith(0)).batchSize, 1, "below 1 counts as 1");
    assert.equal((await planWith(99)).batchSize, 20, "above the neighbour cap counts as 20");

    // Start freezes the frontier: a neighbour added after start never joins this job.
    answer = linkAnswer;
    const promptStart = prompts.length;
    const started = await startNodeToolJob({
      compendiumId: compendium.id,
      rootRef: "lore:root",
      mode: "weaver",
      includeNeighbors: true,
    });
    const frozenIds = started.entries.map((item) => item.id);
    books[0]!.entries.push({
      id: "late-neighbour",
      name: "Late Neighbour",
      keys: ["Late Neighbour"],
      description: "Arrived after start.",
      content: "Late to the party.",
    });
    (entry("root").relationships as Record<string, string>)["late-neighbour"] = "ally_of";
    assert.deepEqual(
      started.entries.map((item) => item.id),
      frozenIds,
      "the start snapshot is frozen",
    );
    const done = await waitForJob(started.id, (job) => job.status === "done");
    books[0]!.entries.pop();
    delete (entry("root").relationships as Record<string, string>)["late-neighbour"];
    assert.equal(done.completedEntries, 8);
    // The root links to its four owned neighbours and the Ledger links to it: linked either way, never offered (D3b-5).
    assert.equal(done.proposalCount, 3, "links suggestions only for root, Chronicler and Hollow Knight (mentions)");
    assert.equal(done.currentEntryNames.length, 0);
    assert.ok(done.finishedAt);
    assert.equal(
      done.entries.some((item) => item.id === "late-neighbour"),
      false,
      "a late neighbour is not a source",
    );
    assert.equal(
      done.entries.some((item) => item.id === "sealed"),
      false,
      "a locked entry is not a source",
    );

    const jobPrompts = prompts.slice(promptStart).filter(isLinksPrompt);
    const jobSystems = systems.slice(promptStart);
    assert.equal(jobPrompts.length, 2, "Weaver-only makes one call per batch with a target, no Scribe call");
    assert.ok(
      jobSystems.every((system) => system === WEAVER_SYSTEM),
      "only the Weaver prompt is sent",
    );
    assert.match(jobPrompts[0]!, /\[e1\] Ashen Crown/, "the root is alone in its first call");
    // R1 slice 8: the chosen entry's stored links are listed for correction, both ways; its neighbours' are not.
    assert.match(
      jobPrompts[0]!,
      /\] Ashen Crown\n[^[]*stored links:\n- l1 Ashen Crown owns Vault Keeper\n[^[]*- l\d+ Ledger related_to Ashen Crown\n/,
    );
    assert.ok(!jobPrompts.slice(1).some((prompt) => prompt.includes("stored links:")), "not the neighbours'");
    assert.ok(!jobPrompts[0]!.includes("[e2]"), "neighbours wait for their own batches");
    assert.match(
      jobPrompts[0]!,
      /- t\d+ Chronicler: \(excerpt\) The Chronicler writes about the Ashen Crown/,
      "an incoming mention with no summary gets a bounded content excerpt",
    );
    assert.match(jobPrompts[0]!, /- t\d+ Hollow Knight: A silent knight\./, "an existing summary is reused");
    assert.ok(!/- t\d+ (Ledger|Vault Keeper)/.test(jobPrompts[0]!), "an entry linked either way isn't offered (D3b-5)");
    assert.match(jobPrompts[1]!, /\] Chronicler\n[\s\S]*\] Hollow Knight\n/, "the neighbours with a target follow");
    assert.ok(
      !jobPrompts.some((prompt) => /\] Vault Keeper\n/.test(prompt)),
      "Vault Keeper has no target: the root links to it",
    );

    assert.deepEqual(
      structuredClone((await documents.getById(LOREBOOK_MANAGER_PACKAGE_ID, stateDocId))!.data),
      stateBefore,
      "Weaver-only never changes Scribe's fingerprints",
    );
    assert.equal(
      scribeHash({
        id: "root",
        name: "Ashen Crown",
        content: String(entry("root").content),
        description: String(entry("root").description),
        tag: String(entry("root").tag),
        keys: entry("root").keys as string[],
        relationships: entry("root").relationships as Record<string, string>,
      }),
      hashBefore,
    );
    const pendingAfterWeaver = await listProposals(documents, "pending");
    assert.equal(
      pendingAfterWeaver.find((proposal) => proposal.id === oldPending.id)?.status,
      "pending",
      "the old suggestion survives the new mode",
    );
    const weaverRuns = (await listScribeRuns()).filter((run) => run.tool === "weaver");
    assert.equal(weaverRuns.length, 3);
    assert.ok(weaverRuns.every((run) => run.status === "done"));
    assert.equal(
      weaverRuns.filter((run) => run.model === "fake-model").length,
      2,
      "the batch with no target asks no model",
    );

    // A failed Weaver call leaves every waiting suggestion untouched and records the tool mode.
    answer = () => {
      throw new Error("weaver down");
    };
    const pendingBeforeFailure = (await listProposals(documents, "pending")).length;
    const failed = await runScribeWeaver(compendium.id, {
      entryIds: ["root"],
      targeted: true,
      mode: "weaver",
    });
    assert.equal(failed.status, "failed");
    assert.equal(failed.run?.tool, "weaver");
    assert.equal((await listProposals(documents, "pending")).length, pendingBeforeFailure, "nothing was dismissed");
    assert.equal(
      (await listProposals(documents, "pending")).find((proposal) => proposal.id === oldPending.id)?.status,
      "pending",
    );

    // Stop while a model call is in flight: status stays running with the stop request visible, then settles cancelled.
    answer = linkAnswer;
    blockNext = true;
    const running = await startNodeToolJob({
      compendiumId: compendium.id,
      rootRef: "lore:root",
      mode: "duo",
      includeNeighbors: false,
    });
    await waitForJob(running.id, (job) => job.currentEntryNames.length === 1);
    assert.equal(
      getActiveNodeToolJob()?.id,
      running.id,
      "the active job is discoverable without its Compendium or tab storage",
    );
    const liveRoutes = captureRoutes();
    await lorebookManagerRoutes(liveRoutes.app as never);
    const discovered = (await liveRoutes.call("GET", "/node-tools/active")) as { job: LmNodeToolJob };
    assert.equal(discovered.job.id, running.id);
    await assert.rejects(
      startNodeToolJob({
        compendiumId: compendium.id,
        rootRef: "lore:root",
        mode: "weaver",
        includeNeighbors: false,
      }),
      (error: unknown) => error instanceof CompendiumStoreError && error.statusCode === 409,
      "one active job per package",
    );
    const stopRequested = stopNodeToolJob(running.id);
    assert.ok(stopRequested.status === "running" || stopRequested.status === "queued");
    assert.match(stopRequested.detail ?? "", /Stop requested/);
    const cancelled = await waitForJob(running.id, (job) => job.status === "cancelled");
    assert.equal(cancelled.currentEntryNames.length, 0);
    const stoppedAgain = stopNodeToolJob(running.id);
    assert.equal(stoppedAgain.status, "cancelled", "stop is idempotent on a terminal job");
    assert.equal(stoppedAgain.finishedAt, cancelled.finishedAt);
    assert.equal(getActiveNodeToolJob(), null);
    assert.equal(
      (await listProposals(documents, "pending")).find((proposal) => proposal.id === oldPending.id)?.status,
      "pending",
      "a stopped run does not dismiss the old suggestion",
    );
    blockNext = false;

    // Routes validate and return snapshots; the terminal stop route is a no-op.
    const harness = captureRoutes();
    await lorebookManagerRoutes(harness.app as never);
    const planResponse = (await harness.call("POST", "/node-tools/plan", {
      body: { compendiumId: compendium.id, rootRef: "lore:root", mode: "weaver", includeNeighbors: false },
    })) as { plan: LmNodeToolPlan };
    assert.equal(planResponse.plan.entries.length, 1);
    const badMode = (await harness.call("POST", "/node-tools/plan", {
      body: { compendiumId: compendium.id, rootRef: "lore:root", mode: "scribe", includeNeighbors: false },
    })) as { statusCode: number; body: { error: string } };
    assert.equal(badMode.statusCode, 400);
    assert.match(badMode.body.error, /mode/);
    const unknownJob = (await harness.call("GET", "/node-tools/job", {
      query: { jobId: "missing" },
    })) as { statusCode: number };
    assert.equal(unknownJob.statusCode, 404);
    const startedRoute = (await harness.call("POST", "/node-tools/start", {
      body: { compendiumId: compendium.id, rootRef: "lore:root", mode: "weaver", includeNeighbors: false },
    })) as { job: LmNodeToolJob };
    const routeDone = await waitForJob(startedRoute.job.id, (job) => job.status === "done");
    const readRoute = (await harness.call("GET", "/node-tools/job", {
      query: { jobId: routeDone.id },
    })) as { job: LmNodeToolJob };
    assert.equal(readRoute.job.status, "done");
    const stopRoute = (await harness.call("POST", "/node-tools/stop", {
      body: { jobId: routeDone.id },
    })) as { job: LmNodeToolJob };
    assert.equal(stopRoute.job.status, "done");
    const routePlan = (await harness.call("POST", "/node-tools/plan", {
      body: {
        compendiumId: compendium.id,
        rootRef: "lore:root",
        mode: "duo",
        includeNeighbors: true,
        neighboursPerCall: 1,
      },
    })) as { plan: LmNodeToolPlan };
    assert.equal(routePlan.plan.batchSize, 1, "the route forwards neighbours per call");
    const textCount = (await harness.call("POST", "/node-tools/plan", {
      body: {
        compendiumId: compendium.id,
        rootRef: "lore:root",
        mode: "duo",
        includeNeighbors: true,
        neighboursPerCall: "3",
      },
    })) as { statusCode: number };
    assert.equal(textCount.statusCode, 400, "a non-number neighbours per call is refused, not silently defaulted");

    // Tidy entries from Review: one run per Compendium, Stop answers "stopped" with nothing saved.
    const settle = async (done: () => boolean) => {
      for (let i = 0; i < 400 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.ok(done(), "condition reached");
    };
    await harness.call("POST", "/scribe/reset", { body: { compendiumId: compendium.id } });
    const pendingBeforeTidy = (await listProposals(documents, "pending")).length;
    const promptsBeforeTidy = prompts.length;
    answer = linkAnswer;
    blockNext = true;
    const tidyCall = harness.call("POST", "/scribe/run", { body: { compendiumId: compendium.id } }) as Promise<{
      status: string;
      run: unknown;
      detail: string | null;
    }>;
    await settle(() => prompts.length > promptsBeforeTidy);
    const secondTidy = (await harness.call("POST", "/scribe/run", { body: { compendiumId: compendium.id } })) as {
      statusCode: number;
    };
    assert.equal(secondTidy.statusCode, 409, "a second manual run for the same Compendium is refused");
    const resetWhileRunning = (await harness.call("POST", "/scribe/reset", {
      body: { compendiumId: compendium.id },
    })) as { statusCode: number };
    assert.equal(resetWhileRunning.statusCode, 409, "Re-tidy all's reset waits for the running batch");
    assert.deepEqual(await harness.call("POST", "/scribe/stop", { body: { compendiumId: compendium.id } }), {
      stopped: true,
    });
    const tidyStopped = await tidyCall;
    assert.equal(tidyStopped.status, "stopped");
    assert.equal(tidyStopped.run, null);
    assert.match(tidyStopped.detail ?? "", /Nothing from this batch was saved/u);
    assert.equal(
      (await listProposals(documents, "pending")).length,
      pendingBeforeTidy,
      "a stopped batch saves nothing",
    );
    assert.deepEqual(await harness.call("POST", "/scribe/stop", { body: { compendiumId: compendium.id } }), {
      stopped: false,
    });

    // Stopped while still waiting behind another job: answers at once, and never reaches the model.
    let openQueue: () => void = () => undefined;
    const blocker = runInBackgroundQueue(() => new Promise<void>((resolve) => (openQueue = resolve)));
    const promptsBeforeQueued = prompts.length;
    const queuedTidy = harness.call("POST", "/scribe/run", { body: { compendiumId: compendium.id } }) as Promise<{
      status: string;
    }>;
    await new Promise((resolve) => setTimeout(resolve, 10));
    await harness.call("POST", "/scribe/stop", { body: { compendiumId: compendium.id } });
    assert.equal((await queuedTidy).status, "stopped", "a queued run stops without waiting for the queue");
    openQueue();
    await blocker;
    await runInBackgroundQueue(async () => undefined);
    assert.equal(prompts.length, promptsBeforeQueued, "the skipped turn made no model call");

    // A Character Card root resolves through its representing lore entry; a missing link tells the user what to do.
    books.push({
      id: "cast",
      data: { name: "Cast", category: "world", enabled: true },
      entries: [
        {
          id: "linked-hero",
          name: "Linked Hero",
          keys: ["Linked Hero"],
          description: "The card's entry.",
          content: "Hero stands ready.",
          relationships: { "char:hero": "represents" },
        },
        {
          id: "friend",
          name: "Friend",
          keys: ["Friend"],
          description: "An ally",
          content: "An ally.",
          relationships: { "char:hero": "ally_of" },
        },
      ],
    });
    const castCompendium = await createCompendium(documents, {
      name: "Cast",
      lorebookIds: ["cast"],
      characterIds: ["hero"],
    });
    const cardPlan = await planNodeTool({
      compendiumId: castCompendium.id,
      rootRef: "char:hero",
      mode: "duo",
      includeNeighbors: false,
    });
    assert.equal(cardPlan.rootRef, "lore:linked-hero");
    const cardRootNeighbors = await planNodeTool({
      compendiumId: castCompendium.id,
      rootRef: "char:hero",
      mode: "weaver",
      includeNeighbors: true,
    });
    assert.deepEqual(
      cardRootNeighbors.entries.map((item) => item.id),
      ["linked-hero", "friend"],
      "card roots retain edges incident to the represented card",
    );
    const cardNeighborPlan = await planNodeTool({
      compendiumId: castCompendium.id,
      rootRef: "lore:friend",
      mode: "weaver",
      includeNeighbors: true,
    });
    assert.deepEqual(
      cardNeighborPlan.entries.map((item) => item.id),
      ["friend", "linked-hero"],
      "card neighbors resolve to their in-scope linked lore entries",
    );
    await assert.rejects(
      planNodeTool({
        compendiumId: castCompendium.id,
        rootRef: "char:missing",
        mode: "weaver",
        includeNeighbors: false,
      }),
      /Create a linked entry first/,
    );
    await assert.rejects(
      planNodeTool({
        compendiumId: compendium.id,
        rootRef: "lore:sealed",
        mode: "weaver",
        includeNeighbors: false,
      }),
      /locked/,
    );

    // The cap is 20 neighbours beside the root; truncated says more existed, and the plan stays model-free.
    const leaves = Array.from({ length: 25 }, (_, index) => ({
      id: `hub-leaf-${index}`,
      name: `Hub Leaf ${index}`,
      keys: [`Hub Leaf ${index}`],
      description: `Leaf ${index}.`,
      content: `Leaf ${index} hangs from the hub.`,
    }));
    books.push({
      id: "hub",
      data: { name: "Hub", category: "world", enabled: true },
      entries: [
        {
          id: "hub-root",
          name: "Hub Root",
          keys: ["Hub Root"],
          description: "The hub.",
          content: "Everything connects here.",
          relationships: Object.fromEntries(leaves.map((leaf) => [leaf.id, "related_to"])),
        },
        ...leaves,
      ],
    });
    const hubCompendium = await createCompendium(documents, { name: "Hub", lorebookIds: ["hub"] });
    const callsBeforeHub = prompts.length;
    const hubPlan = await planNodeTool({
      compendiumId: hubCompendium.id,
      rootRef: "lore:hub-root",
      mode: "weaver",
      includeNeighbors: true,
    });
    assert.equal(hubPlan.entries.length, 21, "root plus the twenty-neighbour cap");
    assert.equal(hubPlan.entries.filter((item) => item.id.startsWith("hub-leaf-")).length, 20);
    assert.equal(hubPlan.truncated, true);
    assert.equal(hubPlan.estimatedCalls, 5);
    assert.equal(prompts.length, callsBeforeHub, "the capped plan still calls no model");

    const hubJob = await startNodeToolJob({
      compendiumId: hubCompendium.id,
      rootRef: "lore:hub-root",
      mode: "weaver",
      includeNeighbors: false,
    });
    await waitForJob(hubJob.id, (job) => job.status === "done");
    const redo = await redoLastScribe(hubCompendium.id);
    assert.equal(redo.status, "nothing_to_do");
    assert.equal(redo.detail, "No batch to redo yet", "ordinary Redo never converts a node tool into a full tidy run");
    let releaseQueue!: () => void;
    const heldQueue = runInBackgroundQueue(
      () =>
        new Promise<void>((resolve) => {
          releaseQueue = resolve;
        }),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const lockedAfterPlan = await startNodeToolJob({
      compendiumId: compendium.id,
      rootRef: "lore:root",
      mode: "weaver",
      includeNeighbors: false,
    });
    entry("root").locked = true;
    releaseQueue();
    await heldQueue;
    const skippedJob = await waitForJob(lockedAfterPlan.id, (job) => job.status === "done");
    entry("root").locked = false;
    assert.equal(skippedJob.completedEntries, 0, "a source locked after planning is not reported as processed");
    assert.equal(skippedJob.skippedEntries, 1);
    assert.match(skippedJob.detail ?? "", /Skipped 1/u);
    const savedCreate = documents.create;
    let stopAfterSaving = true;
    documents.create = async (input) => {
      const created = await savedCreate(input);
      if (stopAfterSaving && input.kind === "proposal") {
        stopAfterSaving = false;
        stopNodeToolJob(getActiveNodeToolJob()!.id);
      }
      return created;
    };
    answer = linkAnswer;
    const saveRace = await startNodeToolJob({
      compendiumId: compendium.id,
      rootRef: "lore:root",
      mode: "weaver",
      includeNeighbors: false,
    });
    const savedThenStopped = await waitForJob(saveRace.id, (job) => job.status === "cancelled");
    documents.create = savedCreate;
    assert.equal(savedThenStopped.proposalCount, 1, "Stop during persistence still reports saved suggestions");
    assert.equal(savedThenStopped.completedEntries, 1);
    // Tidy's batch size differs from the job's neighbours per call (and changes mid-job): only the latter counts.
    await saveSettings(documents, { scribe: { batchSize: 5 } });
    beforeAnswer = () => saveSettings(documents, { scribe: { batchSize: 3 } }).then(() => undefined);
    const frozenStart = prompts.length;
    answer = linkAnswer;
    // The root links to Witness, so the root is no target of it; a mention gives the last neighbour one of its own.
    const witnessContent = entry("witness").content;
    entry("witness").content = "The Witness saw the Distant Star fall.";
    const frozenBatch = await startNodeToolJob({
      compendiumId: compendium.id,
      rootRef: "lore:root",
      mode: "weaver",
      includeNeighbors: true,
      neighboursPerCall: 20,
    });
    await waitForJob(frozenBatch.id, (job) => job.status === "done");
    entry("witness").content = witnessContent;
    const frozenPrompts = prompts.slice(frozenStart).filter(isLinksPrompt);
    assert.equal(frozenPrompts.length, 2);
    assert.deepEqual(
      [...frozenPrompts[1]!.matchAll(/\[(e\d+)\] ([^\n]+)/gu)].map((match) => `${match[1]} ${match[2]}`),
      ["e2 Chronicler", "e4 Hollow Knight", "e7 Witness"],
      "the job's neighbours per call is frozen at start (all seven in one call); Tidy's batch size never changes it",
    );
    assert.match(
      frozenPrompts[1]!,
      /\[e7\] Witness/u,
      "the final neighbor is still processed; a source with no unlinked targets needs no model block",
    );
    console.log("lorebook-manager node tools regression: ok");
  } finally {
    blockNext = false;
    stopNodeTools();
    stopScribeWeaver();
    release();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
