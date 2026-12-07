import * as placementHelpers from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/placement.js";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import * as settingsHelpers from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/settings-helpers.js";
import { relatedSummarySettingsFromRecall } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/summary-settings.js";
import { countBlockLinks } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/related-summaries.js";
import {
  cardStateFields,
  normalizeSheetOverrides,
  LM_SHEET_TEMPLATES,
  sheetFields,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/sheets.js";
import { ENTITY_FAMILIES } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";
/**
 * Settings hub (A1): one global settings document, Compendiums that store only their overrides, a lazy migration of
 * pre-hub Compendiums, and the words-to-skip / strictness knobs for shared-word matching.
 */
import assert from "node:assert/strict";
import {
  bm25FloorFor,
  normalizeStopwordList,
  simulateLorebookRetrieval,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/retrieval.js";
import {
  DEFAULT_RECALL_SETTINGS,
  migrateLegacyRetrievalSettings,
  diffRecallSettings,
  normalizeCompendiumOverrides,
  normalizeRecallSettings,
  normalizeWorldSettings,
  resolveCompendiumSettings,
  resolveRetrievalSettings,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/settings-helpers.js";
import type {
  LmEntryNode,
  LmGraphPayload,
  LmLiveRunRecord,
  LmRetrievalInput,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";
import {
  COMPENDIUM_DOC_KIND,
  CompendiumStoreError,
  LOREBOOK_MANAGER_PACKAGE_ID,
  createCompendium,
  getCompendium,
  listCompendiums,
  setChatCompendiumBinding,
  updateCompendium,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/compendiums-store.js";
import {
  refreshLiveClaims,
  resetLiveClaims,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/live-claims.js";
import {
  provideLiveLore,
  type LiveLorebookProviderRequest,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/live-retrieval.js";
import {
  configureLorebookManagerRuntime,
  type LorebookManagerDocumentRecord,
  type LorebookManagerDocumentStore,
  type LorebookManagerMessageRecord,
  type LorebookManagerRuntimeHost,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import {
  composePrompt,
  LM_PROMPT_MAX_CHARS,
  promptDefinition,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/prompts.js";
import {
  getSettings,
  resetSettings,
  saveSettings,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/settings-store.js";

function makeMemoryDocStore(): LorebookManagerDocumentStore & { docs: Map<string, LorebookManagerDocumentRecord> } {
  const docs = new Map<string, LorebookManagerDocumentRecord>();
  return {
    docs,
    async list(packageId, kind) {
      return [...docs.values()].filter((d) => d.packageId === packageId && d.kind === kind).map((d) => ({ ...d }));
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

function lore(id: string, name: string, extra: Partial<LmEntryNode> = {}): LmEntryNode {
  return {
    nodeType: "lore",
    ref: `lore:${id}`,
    id,
    lorebookId: "book",
    lorebookName: "Book",
    lorebookCategory: "world",
    name,
    description: "",
    content: `${name} lore.`,
    keys: [],
    secondaryKeys: [],
    tag: "",
    family: "concept",
    secondaryFamilies: [],
    inferredFamily: false,
    enabled: true,
    constant: false,
    locked: false,
    selective: false,
    selectiveLogic: "and",
    useRegex: false,
    matchWholeWords: true,
    caseSensitive: false,
    order: 100,
    characterFilterMode: "any",
    characterFilterIds: [],
    relationships: {},
    ...extra,
  } as LmEntryNode;
}

function payloadOf(entries: LmEntryNode[]): LmGraphPayload {
  return {
    nodes: entries,
    lorebooks: [
      {
        id: "book",
        name: "Book",
        description: "",
        category: "world",
        enabled: true,
        entryCount: entries.length,
        tokenBudget: null,
        imagePath: null,
        imageCrop: null,
        characterIds: [],
        personaIds: [],
        loaded: true,
      },
    ],
  } as unknown as LmGraphPayload;
}

const message = (id: string, role: string, content: string): LorebookManagerMessageRecord => ({
  id,
  role,
  content,
  extra: "{}",
  createdAt: `2026-11-27T00:00:0${id}Z`,
});

function pureHelpers() {
  assert.deepEqual(
    normalizeSheetOverrides({
      character: [" Rank ", "rank", "", 5, "Role"],
      lore: ["No"],
      "invalid key!": ["No"],
      relationships: ["Bond"],
    }),
    { character: ["Rank", "Role"], relationships: ["Bond"] },
  );
  assert.deepEqual(normalizeSheetOverrides({ character: [...LM_SHEET_TEMPLATES.character] }), {});
  // Trimmed default templates omit pure-topology fields handled by Links:.
  assert.ok(!LM_SHEET_TEMPLATES.location.includes("Region") && !LM_SHEET_TEMPLATES.location.includes("Type"));
  assert.ok(!LM_SHEET_TEMPLATES.faction.includes("Leader") && !LM_SHEET_TEMPLATES.faction.includes("Headquarters"));
  assert.equal(settingsHelpers.DEFAULT_SCRIBE_SETTINGS.proseMode, "keep_prose");
  assert.equal(
    settingsHelpers.normalizeScribeSettings({ proseMode: "convert_to_sheet" }).proseMode,
    "convert_to_sheet",
  );
  assert.equal(settingsHelpers.normalizeScribeSettings({ proseMode: "unknown" }).proseMode, "keep_prose");
  assert.deepEqual(
    normalizeSheetOverrides({ notes: [] }),
    { notes: [] },
    "an explicit empty custom template means free text",
  );
  assert.deepEqual(sheetFields("notes", { notes: [] }), []);
  const bounded = normalizeSheetOverrides({
    character: Array.from({ length: 30 }, (_, i) => `${i} ${"x".repeat(60)}`),
  }).character!;
  assert.equal(bounded.length, 20);
  assert.ok(bounded.every((field) => field.length === 40));
  // Overrides keep only the fields given; everything else follows the defaults.
  const overrides = normalizeCompendiumOverrides({ recall: { tokenBudget: "4000", bogus: 1 }, loresmith: {} });
  assert.deepEqual(overrides, { recall: { tokenBudget: 4000 } }, "only given fields, empty groups dropped");

  const pinnedWorld = normalizeWorldSettings({
    placement: { headingMode: "always", defaultSlot: "after" },
    sheets: { character: ["Rank"], notes: [] },
  });
  assert.equal(pinnedWorld.placement.headingMode, "always");
  assert.deepEqual(pinnedWorld.sheets, { character: ["Rank"], notes: [] });
  assert.deepEqual(
    normalizeCompendiumOverrides({ world: { sheets: {} } }).world?.sheets,
    {},
    "an explicit empty sheet map survives normalization",
  );

  const globalDefaults = settingsHelpers.defaultSettings();
  globalDefaults.sheets = { item: ["Owner"] };
  const resolvedWorld = resolveCompendiumSettings(globalDefaults, {
    world: pinnedWorld,
    recall: { maxTextHits: 2 },
    loresmith: { mode: "suggest" },
  });
  assert.equal(resolvedWorld.placement.headingMode, "always");
  assert.deepEqual(resolvedWorld.sheets, { character: ["Rank"], notes: [] });
  assert.equal(resolvedWorld.recall.maxTextHits, 2);
  assert.equal(resolvedWorld.recall.tokenBudget, globalDefaults.recall.tokenBudget, "Recall still inherits");
  assert.equal(resolvedWorld.loresmith.mode, "suggest");
  assert.equal(resolvedWorld.loresmith.everyNTurns, globalDefaults.loresmith.everyNTurns);
  assert.deepEqual(
    resolveCompendiumSettings(globalDefaults, {}).sheets,
    { item: ["Owner"] },
    "without a snapshot the defaults' sheets inherit",
  );

  // Editing a resolved copy leaves the defaults and the pinned snapshot alone.
  resolvedWorld.placement.groups[0]!.label = "Edited";
  resolvedWorld.sheets.character!.push("Extra");
  resolvedWorld.recall.extraStopwords.push("edited");
  assert.notEqual(resolvedWorld.placement, pinnedWorld.placement);
  assert.notEqual(resolvedWorld.sheets.character, pinnedWorld.sheets.character);
  assert.equal(pinnedWorld.placement.groups[0]!.label === "Edited", false);
  assert.deepEqual(pinnedWorld.sheets, { character: ["Rank"], notes: [] });
  assert.deepEqual(globalDefaults.sheets, { item: ["Owner"] });
  assert.deepEqual(globalDefaults.recall.extraStopwords, []);
  assert.equal(resolveCompendiumSettings(globalDefaults, { world: pinnedWorld }).placement.headingMode, "always");

  // A global placement/template change reaches inheritors but not the pinned snapshot.
  const movedDefaults = {
    ...globalDefaults,
    placement: placementHelpers.normalizePlacementSettings({ headingMode: "never", defaultSlot: "before" }),
    sheets: { item: ["Owner"], location: ["Region"] },
  };
  const inheritor = resolveCompendiumSettings(movedDefaults, { recall: { maxTextHits: 4 } });
  const pinned = resolveCompendiumSettings(movedDefaults, { world: pinnedWorld, recall: { maxTextHits: 4 } });
  assert.equal(inheritor.placement.headingMode, "never");
  assert.deepEqual(inheritor.sheets, { item: ["Owner"], location: ["Region"] });
  assert.equal(pinned.placement.headingMode, "always");
  assert.deepEqual(pinned.sheets, { character: ["Rank"], notes: [] });
  assert.equal(pinned.recall.maxTextHits, 4, "Recall overrides remain independent of the world snapshot");
  // Include character context is on by default, and a Compendium from before it follows the default (round 5).
  assert.equal(DEFAULT_RECALL_SETTINGS.meaningIncludeReplies, true);
  // A lorebook's own budget is off by default (Ylli, 2026-12-05); a Compendium that set it keeps its value.
  assert.equal(DEFAULT_RECALL_SETTINGS.respectBookBudgets, false);
  assert.equal(normalizeRecallSettings({ respectBookBudgets: true }).respectBookBudgets, true);
  assert.equal(
    migrateLegacyRetrievalSettings({ tokenBudget: 4000, semanticEnabled: true }).overrides.recall
      ?.meaningIncludeReplies,
    undefined,
  );
  assert.equal(normalizeRecallSettings({ meaningIncludeReplies: false }).meaningIncludeReplies, false);
  const defaults = normalizeRecallSettings({ ...DEFAULT_RECALL_SETTINGS, tokenBudget: 3000, maxTextHits: 8 });
  const resolved = resolveRetrievalSettings(defaults, overrides, { mha: 1200 });
  assert.equal(resolved.tokenBudget, 4000, "an override wins");
  assert.equal(resolved.maxTextHits, 8, "an absent field follows the default");
  assert.deepEqual(resolved.bookTokenBudgets, { mha: 1200 });
  assert.deepEqual(diffRecallSettings(defaults, { ...defaults, maxOneHop: 2 }), { maxOneHop: 2 });
  assert.deepEqual(diffRecallSettings(defaults, { ...defaults, extraStopwords: [] }), {}, "arrays compare by value");

  // Words to skip are cleaned the way BM25 reads words.
  assert.deepEqual(normalizeStopwordList(["Blue, fire", "  uchiha EYES ", "a", 7]), ["blue", "fire", "uchiha", "eyes"]);

  // Strictness moves the shared-word floor; a one-word query keeps a low fixed floor.
  for (const [count, top] of [
    [1, 3],
    [5, 6],
    [5, 20],
  ] as const) {
    const loose = bm25FloorFor(count, top, "loose");
    const normal = bm25FloorFor(count, top, "normal");
    const strict = bm25FloorFor(count, top, "strict");
    assert.ok(loose < normal && normal < strict, `loose < normal < strict for ${count} words, top ${top}`);
  }
  assert.equal(bm25FloorFor(5, 20), Math.max(4.0, 20 * 0.45), "normal is the floor from before the hub");
}

function sharedWordKnobs() {
  const payload = payloadOf([
    lore("susanoo", "Susanoo", { content: "Blue fire burns in the eyes of the Uchiha." }),
    lore("market", "Market", { content: "Spices and silk." }),
    lore("dock", "Dock", { content: "Ropes and tar." }),
    lore("forge", "Forge", { content: "Fire burns in the hearth, blue sparks." }),
    lore("garden", "Garden", { content: "Roses climb the wall." }),
    lore("tower", "Tower", { content: "Stone and wind." }),
    lore("road", "Road", { content: "Dust and mud." }),
    lore("well", "Well", { content: "Cold water, deep stone." }),
  ]);
  const input: LmRetrievalInput = {
    queryText: "Blue fire burns in the Uchiha eyes.",
    activeCharacterIds: [],
    tokenBudget: 4000,
    maxOneHop: 0,
    maxTextHits: 5,
  };
  const bm25 = (result: ReturnType<typeof simulateLorebookRetrieval>, ref: string) =>
    result.activated.find((item) => item.entry.ref === ref)?.reasons.find((reason) => reason.kind === "bm25");
  assert.ok(bm25(simulateLorebookRetrieval(payload, input), "lore:susanoo"), "shared words match by default");
  const skipped = simulateLorebookRetrieval(payload, {
    ...input,
    extraStopwords: ["Blue, fire", "burns uchiha eyes"],
  });
  assert.equal(bm25(skipped, "lore:susanoo"), undefined, "skipped words never count as shared");

  const hits = (strictness: "loose" | "normal" | "strict") =>
    simulateLorebookRetrieval(payload, { ...input, bm25Strictness: strictness }).activated.filter((item) =>
      item.reasons.some((reason) => reason.kind === "bm25"),
    ).length;
  assert.ok(hits("loose") >= hits("normal") && hits("normal") >= hits("strict"), "stricter never lets in more");
  // Forge shares three words but scores about half of Susanoo: in on Loose, out on Normal (probed 2026-11-27).
  assert.equal(hits("loose"), 2, "Loose lets the weaker Forge hit in");
  assert.equal(hits("normal"), 1, "Normal keeps only Susanoo");
}

async function storeAndLivePath() {
  const documents = makeMemoryDocStore();
  let messages: LorebookManagerMessageRecord[] = [];
  const books = [
    {
      id: "court",
      data: { name: "Fae Court", category: "world" },
      entries: [
        { id: "unseelie", name: "Unseelie Court", keys: ["Unseelie Court"], content: "The Unseelie Court rules." },
        { id: "syliveera", name: "Syliveera", keys: ["Syliveera"], content: "Syliveera greets the guest coldly." },
      ],
    },
  ];
  const runtime: LorebookManagerRuntimeHost = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    persistence: {
      documents,
      async listMessages() {
        return messages;
      },
      async getChat(chatId) {
        return { id: chatId, name: "Fae night", characterIds: [], personaId: null };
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
    // Settings: factory defaults until saved, groups merge, a stale revision is refused.
    const fresh = await getSettings(documents);
    assert.equal(fresh.revision, 0);
    assert.equal(fresh.recall.tokenBudget, DEFAULT_RECALL_SETTINGS.tokenBudget);
    assert.equal(fresh.loresmith.mode, "off", "Loresmith starts off");
    const saved = await saveSettings(documents, { recall: { tokenBudget: 3000 }, expectedRevision: 0 });
    assert.equal(saved.revision, 1);
    assert.equal(saved.recall.tokenBudget, 3000);
    assert.equal(saved.recall.maxTextHits, DEFAULT_RECALL_SETTINGS.maxTextHits, "other fields stay");
    await assert.rejects(
      saveSettings(documents, { recall: { tokenBudget: 1 }, expectedRevision: 0 }),
      (error: unknown) => error instanceof CompendiumStoreError && error.statusCode === 409,
    );

    // Inheritance: a Compendium that sets nothing follows the defaults, one that sets a field keeps it.
    const plain = await createCompendium(documents, { name: "Plain", lorebookIds: ["court"] });
    const own = await createCompendium(documents, {
      name: "Own",
      lorebookIds: ["court"],
      overrides: { recall: { tokenBudget: 4000 } },
    });
    assert.deepEqual(plain.overrides, {});
    assert.equal(plain.retrievalSettings.tokenBudget, 3000);
    await saveSettings(documents, { recall: { tokenBudget: 2500 } });
    const [ownNow, plainNow] = await listCompendiums(documents);
    assert.equal(plainNow!.retrievalSettings.tokenBudget, 2500, "a default change reaches an inheriting Compendium");
    assert.equal(ownNow!.retrievalSettings.tokenBudget, 4000, "and not one that set its own");

    // A pre-hub client sends the whole resolved object on every save: only what it changed becomes an override.
    const legacySave = await updateCompendium(documents, plain.id, {
      name: "Plain renamed",
      retrievalSettings: { ...plainNow!.retrievalSettings, maxOneHop: 2 },
    });
    assert.deepEqual(legacySave.overrides, { recall: { maxOneHop: 2 } }, "a rename doesn't pin every field");
    await saveSettings(documents, { recall: { tokenBudget: 2200 } });
    assert.equal((await getCompendium(documents, plain.id))!.retrievalSettings.tokenBudget, 2200, "still inherits");
    // The overrides input replaces a group; null clears it.
    const cleared = await updateCompendium(documents, plain.id, { overrides: { recall: null } });
    assert.deepEqual(cleared.overrides, {});
    assert.equal(cleared.retrievalSettings.maxOneHop, DEFAULT_RECALL_SETTINGS.maxOneHop);
    const replaced = await updateCompendium(documents, own.id, { overrides: { recall: { maxTextHits: 9 } } });
    assert.deepEqual(replaced.overrides, { recall: { maxTextHits: 9 } }, "a given group replaces the stored one");

    // World bundle: Categories, placement and templates pin together, replace wholesale, and clear back to inheriting.
    const worldSnapshot = normalizeWorldSettings({
      placement: { headingMode: "always", defaultSlot: "after" },
      sheets: { character: ["Rank"], notes: [] },
    });
    const pinnedWorld = await createCompendium(documents, {
      name: "Pinned world",
      lorebookIds: ["court"],
      overrides: { world: worldSnapshot },
    });
    assert.deepEqual(pinnedWorld.overrides, { world: worldSnapshot });
    await assert.rejects(
      updateCompendium(documents, pinnedWorld.id, { overrides: { world: {} as never } }),
      (error: unknown) => error instanceof CompendiumStoreError && error.statusCode === 400,
      "partial bundles cannot silently replace a world's configuration",
    );
    assert.deepEqual((await getCompendium(documents, pinnedWorld.id))!.overrides.world, worldSnapshot);
    assert.equal(pinnedWorld.retrievalSettings.tokenBudget, 2200, "a world snapshot leaves Recall inheriting");

    await saveSettings(documents, {
      placement: placementHelpers.normalizePlacementSettings({ headingMode: "never", defaultSlot: "before" }),
      sheets: { item: ["Owner"] },
    });
    const globalsNow = await getSettings(documents);
    const pinnedNow = (await getCompendium(documents, pinnedWorld.id))!;
    const plainInheritor = (await getCompendium(documents, plain.id))!;
    assert.deepEqual(pinnedNow.overrides.world, worldSnapshot, "a default change leaves the pinned snapshot alone");
    assert.equal(resolveCompendiumSettings(globalsNow, pinnedNow.overrides).placement.headingMode, "always");
    assert.deepEqual(resolveCompendiumSettings(globalsNow, pinnedNow.overrides).sheets, {
      character: ["Rank"],
      notes: [],
    });
    assert.equal(resolveCompendiumSettings(globalsNow, plainInheritor.overrides).placement.headingMode, "never");
    assert.deepEqual(resolveCompendiumSettings(globalsNow, plainInheritor.overrides).sheets, { item: ["Owner"] });

    const omittedWorld = await updateCompendium(documents, pinnedWorld.id, { name: "Pinned world renamed" });
    assert.deepEqual(omittedWorld.overrides, { world: worldSnapshot }, "omitting world preserves it");
    const replacementWorld = normalizeWorldSettings({ placement: { headingMode: "when_missing" }, sheets: {} });
    const replacedWorld = await updateCompendium(documents, pinnedWorld.id, {
      overrides: { world: replacementWorld },
    });
    assert.deepEqual(replacedWorld.overrides, { world: replacementWorld }, "an object replaces the whole bundle");
    const clearedWorld = await updateCompendium(documents, pinnedWorld.id, { overrides: { world: null } });
    assert.deepEqual(clearedWorld.overrides, {}, "null clears the bundle");
    assert.equal(
      resolveCompendiumSettings(await getSettings(documents), clearedWorld.overrides).placement.headingMode,
      "never",
      "clearing returns the Compendium to the current defaults",
    );
    await saveSettings(documents, { placement: saved.placement, sheets: saved.sheets });

    // The old graph-regression shape (partial retrievalSettings) keeps the per-book budgets.
    const budgets = await updateCompendium(documents, own.id, {
      retrievalSettings: { bookTokenBudgets: { court: 900 } },
    });
    const merged = await updateCompendium(documents, own.id, { retrievalSettings: { maxTextHits: 3 } });
    assert.deepEqual(budgets.retrievalSettings.bookTokenBudgets, { court: 900 });
    assert.deepEqual(merged.retrievalSettings.bookTokenBudgets, { court: 900 }, "budgets survive an unrelated save");
    assert.equal(merged.retrievalSettings.maxTextHits, 3);

    // Migration: a Compendium saved before the hub holds a full retrievalSettings object.
    const now = new Date().toISOString();
    await documents.create({
      id: "compendium:legacy",
      packageId: LOREBOOK_MANAGER_PACKAGE_ID,
      kind: COMPENDIUM_DOC_KIND,
      name: "Legacy",
      description: "",
      data: {
        lorebookIds: ["court"],
        characterIds: [],
        personaIds: [],
        worldMapId: null,
        retrievalSettings: {
          tokenBudget: 2000,
          queryMessageCount: 2,
          maxOneHop: 6,
          maxTextHits: 9,
          respectBookBudgets: true,
          bookTokenBudgets: { court: 500 },
          semanticEnabled: true,
          semanticThreshold: 0.15,
          stage2Gate: "decision",
          librarianConnectionId: null,
        },
      },
      createdAt: now,
      updatedAt: now,
    });
    const legacy = (await getCompendium(documents, "compendium:legacy"))!;
    assert.deepEqual(
      legacy.overrides,
      { recall: { maxTextHits: 9, semanticEnabled: true, stage2Gate: "decision" } },
      "only the values that differ from the pre-hub defaults become overrides",
    );
    assert.equal(legacy.retrievalSettings.tokenBudget, 2200, "an unchanged pre-hub value follows today's default");
    assert.deepEqual(legacy.retrievalSettings.bookTokenBudgets, { court: 500 });
    await updateCompendium(documents, legacy.id, { name: "Legacy saved" });
    const written = documents.docs.get("compendium:legacy")!.data as Record<string, unknown>;
    assert.equal(written.retrievalSettings, undefined, "the next save writes the new shape");
    assert.deepEqual(written.overrides, legacy.overrides);
    assert.deepEqual(written.bookTokenBudgets, { court: 500 });

    // The live path reads the resolved settings: a default change reaches the turn after the claims refresh.
    const window = [
      message("1", "user", "Syliveera waits."),
      message("2", "assistant", "We walk on."),
      message("3", "user", "We reach the Unseelie Court."),
    ];
    messages = window;
    await setChatCompendiumBinding(documents, "chat-1", plain.id);
    await saveSettings(documents, { recall: { queryMessageCount: 3 } });
    await refreshLiveClaims();
    const added = { enableAgents: true, activeAgentIds: ["lorebook-manager"] };
    const request = { chatId: "chat-1", chatMeta: added, mode: "roleplay" };
    const wide = await provideLoreText(request);
    assert.match(wide!, /Syliveera greets/, "3 messages to match, from the defaults");
    await updateCompendium(documents, plain.id, { overrides: { recall: { queryMessageCount: 2 } } });
    await refreshLiveClaims();
    const narrow = await provideLoreText(request);
    assert.doesNotMatch(narrow!, /Syliveera greets/, "the Compendium's own 2 wins");
    const runs = (documents.docs.get("live_run:chat-1")?.data as { runs: LmLiveRunRecord[] }).runs;
    assert.deepEqual(
      runs.map((run) => run.queryMessageCount),
      [2, 3],
    );

    // Prompts (round 3): an edit is stored; blank or the built-in text clears it; a missing key stays as it is.
    const scribeBuiltIn = promptDefinition("scribe").instructions;
    let withPrompts = await saveSettings(documents, {
      prompts: {
        scribe: "Tidy gently.",
        weaver: `  ${promptDefinition("weaver").instructions}\n`,
        loresmith: "Facts only.",
      },
    });
    assert.deepEqual(
      withPrompts.prompts,
      { scribe: "Tidy gently.", loresmith: "Facts only." },
      "built-in text = no edit",
    );
    assert.deepEqual((await getSettings(documents)).prompts, withPrompts.prompts, "read back as saved");
    withPrompts = await saveSettings(documents, { prompts: { loresmith: null, scribe: "" } });
    assert.deepEqual(withPrompts.prompts, {}, "null and blank go back to the built-in text");
    withPrompts = await saveSettings(documents, { prompts: { librarian: "x".repeat(LM_PROMPT_MAX_CHARS + 50) } });
    assert.equal(withPrompts.prompts.librarian!.length, LM_PROMPT_MAX_CHARS, "capped");
    assert.equal(composePrompt("scribe"), `${scribeBuiltIn}\n\n${promptDefinition("scribe").format}`);
    assert.ok(
      composePrompt("scribe", { scribe: "Mine." }).startsWith("Mine.\n\n"),
      "an edit replaces the instructions",
    );
    assert.ok(
      composePrompt("scribe", { scribe: "Mine." }).endsWith(promptDefinition("scribe").format),
      "the format stays",
    );
    assert.match(composePrompt("weaver", { weaver: "Use:\n{{relations}}" }), /Use:\n- is_a: /, "variables filled");
    assert.ok(!composePrompt("loresmith").includes("{{"), "the built-in prompts have no unfilled variables");
    // R1 slice 6: the Weaver hears the one-link-per-pair rule and where leads and places point.
    const weaverPrompt = composePrompt("weaver");
    for (const hint of ["Two entries hold one link", "pick the main one", "leads goes from the person", "is near"]) {
      assert.ok(weaverPrompt.includes(hint), `the Weaver prompt says "${hint}"`);
    }
    // R1 slice 8: stored links are corrected only by id, and an old owns / has is always wrong.
    for (const hint of ["Leave a right link alone", "(owns, has) is from an older version", '"corrections"']) {
      assert.ok(weaverPrompt.includes(hint), `the Weaver prompt says "${hint}"`);
    }

    const withSheets = await saveSettings(documents, {
      sheets: { character: [" Rank ", "rank", "", "Role"], location: ["Region"], cardState: ["Status", "Mood"] },
    });
    assert.deepEqual(withSheets.sheets, {
      character: ["Rank", "Role"],
      location: ["Region"],
      cardState: ["Status", "Mood"],
    });
    assert.deepEqual((await getSettings(documents)).sheets, withSheets.sheets);
    assert.deepEqual(
      (await saveSettings(documents, { sheets: { item: ["Owner"] } })).sheets,
      { item: ["Owner"] },
      "saved map replaces previous overrides",
    );
    assert.deepEqual((await saveSettings(documents, { sheets: {} })).sheets, {});
    await saveSettings(documents, { sheets: { character: ["Rank"] } });
    // Reset: factory defaults again (edited prompts too); Compendium overrides stay.
    const placementDraft = placementHelpers.normalizePlacementSettings({
      headingMode: "always",
      defaultSlot: "after",
      entryGroups: { " unseelie ": "ABILITY", missing: "deleted-group" },
      groups: [
        {
          id: "ability",
          slot: "outlet_only",
          outletName: "memory_fragments",
          wrapTag: "powers",
          masterEntryId: "unseelie",
          color: "#8b5cf6",
        },
      ],
    });
    const beforePlacement = await getSettings(documents);
    const placed = await saveSettings(documents, {
      placement: placementDraft,
      expectedRevision: beforePlacement.revision,
    });
    assert.deepEqual(placed.placement, placementDraft);
    assert.deepEqual((await getSettings(documents)).placement, placementDraft);
    assert.deepEqual(placed.placement.entryGroups, { unseelie: "ability" });
    assert.equal(placed.placement.groups[0]!.color, "#8b5cf6");
    await saveSettings(documents, { recall: { tokenBudget: 1234 } });
    assert.deepEqual((await getSettings(documents)).placement, placementDraft, "unrelated saves retain placement");
    const reset = await resetSettings(documents);
    assert.deepEqual(reset.prompts, {});
    assert.deepEqual(reset.sheets, {});
    assert.deepEqual(reset.placement, placementHelpers.normalizePlacementSettings(undefined));
    assert.equal(reset.recall.tokenBudget, DEFAULT_RECALL_SETTINGS.tokenBudget);
    assert.equal(reset.recall.queryMessageCount, DEFAULT_RECALL_SETTINGS.queryMessageCount);
    assert.deepEqual((await getCompendium(documents, plain.id))!.overrides, { recall: { queryMessageCount: 2 } });

    // Live summary enrichment uses the same scoped settings as Simulate, without fully activating a child.
    Object.assign(books[0]!.entries[0]!, { tag: "location" });
    Object.assign(books[0]!.entries[1]!, {
      tag: "character",
      description: "Syliveera guards the Court gate.",
      relationships: { unseelie: "located_in" },
    });
    messages = [message("summary-turn", "user", "We reach the Unseelie Court.")];
    const summaryWorld = await updateCompendium(documents, plain.id, {
      overrides: {
        recall: {
          queryMessageCount: 1,
          maxTextHits: 0,
          maxOneHop: 0,
          stage2Gate: "instant",
        },
      },
    });
    await refreshLiveClaims();
    const summarized = await provideLoreText(request);
    assert.match(
      summarized,
      /Syliveera: Syliveera guards the Court gate\./,
      "child descriptions ride inside the selected parent",
    );
    assert.doesNotMatch(summarized, /Syliveera greets the guest/, "the child's full sheet is not activated");
    const summaryRun = (documents.docs.get("live_run:chat-1")!.data as { runs: LmLiveRunRecord[] }).runs[0]!;
    assert.equal(summaryRun.relatedSummaryCount, 1);
    assert.equal(summaryRun.linkNameCount, 0);
    assert.ok((summaryRun.relatedSummaryTokens ?? 0) > 0);
    assert.ok(summaryRun.totalTokens <= summaryRun.tokenBudget);
    assert.ok(!summaryRun.activated.some((item) => item.ref === "lore:syliveera"));
    // R2: the run stores the links block, not the court's text again.
    const court = summaryRun.activated.find((item) => item.ref === "lore:unseelie");
    assert.equal(court?.linksBlock, "Links:\n- In it:\n  - Syliveera: Syliveera guards the Court gate.");
    assert.equal(court?.injectedContent, undefined);
    await updateCompendium(documents, plain.id, {
      // Summaries at 0% (R3: the names keep their own share, so the child is still named).
      overrides: { recall: { ...summaryWorld.overrides.recall, relatedSummariesBudgetPercent: 0 } },
    });
    await refreshLiveClaims();
    const namesOnly = await provideLoreText(request);
    assert.doesNotMatch(namesOnly, /Syliveera guards/, "turn reuse follows a changed summary setting");
    assert.match(namesOnly, /- In it: Syliveera/, "the name stays");
  } finally {
    resetLiveClaims();
    release();
  }
}

// Render the maintained TSX with the same lightweight host substitutes as the picker regressions.
async function settingsNavigationCases() {
  type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };
  const hooks: unknown[] = [];
  let hookIndex = 0;
  let effects: Array<() => void> = [];
  const react = {
    useState(initial: unknown) {
      const index = hookIndex++;
      if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
      return [hooks[index], (next: unknown) => (hooks[index] = typeof next === "function" ? next(hooks[index]) : next)];
    },
    useEffect: (effect: () => void) => effects.push(effect),
    useMemo: (compute: () => unknown) => compute(),
    useCallback: (callback: unknown) => callback,
    useRef: (current: unknown) => {
      const index = hookIndex++;
      if (!(index in hooks)) hooks[index] = { current };
      return hooks[index];
    },
  };
  const createElement = (type: unknown, props: Record<string, unknown>, ...children: unknown[]): Element => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity),
  });
  const load = (file: string, dependencies: Record<string, unknown>) => {
    const module = { exports: {} as Record<string, (props: Record<string, unknown>) => Element> };
    const { code } = transformSync(
      readFileSync(
        `packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/${file}.tsx`,
        "utf8",
      ),
      { loader: "tsx", format: "cjs", jsxFactory: "createElement", jsxFragment: '"fragment"' },
    );
    new Function("require", "module", "exports", "createElement", code)(
      (name: string) => (name === "react" ? react : (dependencies[name] ?? {})),
      module,
      module.exports,
      createElement,
    );
    return (props: Record<string, unknown>) => {
      hookIndex = 0;
      effects = [];
      return module.exports[file]!(props);
    };
  };
  const all = (element: Element): Element[] => [
    element,
    ...element.children.flatMap((child) =>
      child && typeof child === "object" && "props" in child ? all(child as Element) : [],
    ),
  ];
  const find = (tree: Element, key: string, value: unknown) => {
    const element = all(tree).find((element) => element.props[key] === value);
    assert.ok(element, `Rendered ${key}=${value}`);
    return element;
  };
  const click = (element: Element) => (element.props.onClick as () => void)();
  let saved = {
    ...settingsHelpers.defaultSettings(),
    recall: DEFAULT_RECALL_SETTINGS,
    loresmith: settingsHelpers.DEFAULT_LORESMITH_SETTINGS,
    scribe: settingsHelpers.DEFAULT_SCRIBE_SETTINGS,
    prompts: {},
    sheets: {},
  };
  const savedInputs: unknown[] = [];
  const settings = load("SettingsPanel", {
    "@tanstack/react-query": {
      useQuery: () => ({ data: saved }),
      useQueryClient: () => ({
        setQueryData: (_key: unknown, next: typeof saved) => {
          saved = next;
        },
        invalidateQueries() {},
      }),
    },
    "./api": {
      lmQueryKeys: { settings: ["settings"] },
      saveSettingsApi: async (input: { placement: typeof saved.placement }) => {
        savedInputs.push(input);
        return { ...saved, placement: input.placement, revision: saved.revision + 1 };
      },
      resetSettingsApi: async () => ({ ...settingsHelpers.defaultSettings(), revision: saved.revision + 1 }),
    },
    "./CategoriesFields": { CategoriesFields: "categories-fields" },
    "./PlacementFields": { PlacementFields: "placement-fields" },
    "./useCompactViewport": { useCompactViewport: () => false },
    "./host-components": { confirmWithHostOrBrowser: async () => true },
    sonner: {
      toast: {
        success() {},
        error(message: string) {
          throw new Error(message);
        },
      },
    },
    "./useFillHeight": { useFillHeight: () => () => {} },
    "../../../../shared/src/features/agents/lorebook-manager/placement.js": placementHelpers,
    "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js": settingsHelpers,
    "../../../../shared/src/features/agents/lorebook-manager/sheets.js": { normalizeSheetOverrides },
    "../../../../shared/src/features/agents/lorebook-manager/prompts.js": {
      normalizePromptOverrides: (value: unknown) => value,
    },
  });
  const changes: string[] = [];
  const props = { compendiums: [], onTabChange: (tab: string) => changes.push(tab) };
  settings(props);
  effects.forEach((effect) => effect());
  let tree = settings(props);
  const tabIds = () =>
    all(tree)
      .filter((element) => element.props.role === "tab")
      .map((element) => element.props.id);
  const globalTabs = ["recall", "categories", "placement", "loresmith", "scribe", "prompts", "troubleshooting"].map(
    (id) => `lm-settings-tab-${id}`,
  );
  assert.deepEqual(tabIds(), globalTabs);
  const simulatePanel = createElement("scene", {});
  tree = settings({ ...props, tab: "simulate", simulatePanel });
  assert.deepEqual(tabIds(), [...globalTabs.slice(0, -1), "lm-settings-tab-simulate", globalTabs.at(-1)]);
  assert.equal(find(tree, "id", "lm-settings-tab-simulate").props["aria-selected"], true);
  assert.equal(find(tree, "id", "lm-settings-panel-simulate").props.hidden, false);
  assert.equal(find(tree, "data-lm-settings-reassurance", true).props.hidden, true);
  assert.ok(find(tree, "id", "lm-settings-panel-simulate").children.includes(simulatePanel));
  tree = settings({ ...props, tab: "recall", simulatePanel });
  assert.ok(
    !find(tree, "id", "lm-settings-panel-simulate").children.includes(simulatePanel),
    "hidden Simulate tab does not mount SimulatePanel in the background",
  );
  tree = settings({ ...props, tab: "simulate", simulatePanel });
  click(find(tree, "id", "lm-settings-tab-scribe"));
  assert.deepEqual(changes, ["scribe"]);
  tree = settings({ ...props, tab: "simulate", simulatePanel });
  assert.equal(
    find(tree, "id", "lm-settings-tab-simulate").props["aria-selected"],
    true,
    "controlled tab wins over clicks",
  );
  tree = settings(props);
  assert.equal(
    find(tree, "id", "lm-settings-tab-scribe").props["aria-selected"],
    true,
    "clicks also update internal state",
  );
  tree = settings({ ...props, tab: "simulate" });
  assert.equal(
    find(tree, "id", "lm-settings-tab-recall").props["aria-selected"],
    true,
    "missing scene falls back to Recall",
  );
  assert.equal(find(tree, "data-lm-settings-reassurance", true).props.hidden, false);
  tree = settings({ ...props, simulatePanel });
  click(find(tree, "id", "lm-settings-tab-simulate"));
  tree = settings(props);
  assert.deepEqual(tabIds(), globalTabs, "removing the scene removes its tab");
  assert.equal(
    find(tree, "id", "lm-settings-panel-recall").props.hidden,
    false,
    "uncontrolled Simulate also falls back",
  );

  const buttonWithText = (tree: Element, text: string) => {
    const button = all(tree).find((e) => e.type === "button" && e.children.includes(text));
    assert.ok(button, text);
    return button;
  };
  tree = settings({ ...props, tab: "placement" });
  assert.equal(find(tree, "id", "lm-settings-panel-placement").props.hidden, false);
  const editPlacement = () => {
    const fields = all(tree).find((e) => e.type === "placement-fields")!;
    (fields.props.onChange as (value: unknown) => void)({ ...saved.placement, headingMode: "always" });
    tree = settings({ ...props, tab: "placement" });
    assert.equal(find(tree, "data-lm-save-state", "dirty").props.role, "status");
  };
  editPlacement();
  click(buttonWithText(tree, "Discard changes"));
  tree = settings({ ...props, tab: "placement" });
  find(tree, "data-lm-save-state", "clean");
  editPlacement();
  click(buttonWithText(tree, "Save settings"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal((savedInputs[0] as { placement: { headingMode: string } }).placement.headingMode, "always");
  tree = settings({ ...props, tab: "placement" });
  find(tree, "data-lm-save-state", "saved");
  click(buttonWithText(tree, "Reset to defaults"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(saved.placement, placementHelpers.normalizePlacementSettings(undefined));

  hooks.length = 0;
  let boardValue = placementHelpers.normalizePlacementSettings(undefined);
  const openedCategories: string[] = [];
  const lucideStub = new Proxy(
    {},
    {
      get(_target, prop) {
        return typeof prop === "string" ? prop : "icon";
      },
    },
  );
  const categoryIconsStub = {
    CATEGORY_COLOR_SWATCHES: ["#3b82f6", "#f43f5e"],
    DEFAULT_FAMILY_ICON_KEY: { character: "user", lore: "book-open" },
    DEFAULT_FAMILY_COLOR_HEX: { character: "#3b82f6", lore: "#64748b" },
    categoryColorHex: () => "#64748b",
    categoryIconComponent: () => "cat-icon",
  };
  const board = load("PlacementFields", {
    "lucide-react": lucideStub,
    "./LmSelect": { LmSelect: "lm-select" },
    "./category-icons": categoryIconsStub,
    "../../../../shared/src/features/agents/lorebook-manager/placement.js": placementHelpers,
    "../../../../shared/src/features/agents/lorebook-manager/schema.js": { ENTITY_FAMILIES },
  });
  const boardEntry = { ...lore("memory", "Memory"), tag: "Memories" };
  const boardProps = (customNodes: unknown[] = [boardEntry]) => ({
    value: boardValue,
    nodes: customNodes,
    onChange: (next: typeof boardValue) => {
      boardValue = next;
    },
    onOpenCategory: (id: string) => openedCategories.push(id),
  });
  tree = board(boardProps([]));
  assert.ok(
    !all(tree).some(
      (element) =>
        element.type === "span" &&
        typeof element.props.title === "string" &&
        String(element.props.title).includes("entry"),
    ),
    "global Settings hides zero entry count chips",
  );
  tree = board(boardProps());
  assert.ok(
    !all(tree).some((element) => element.props["aria-label"] === "Expand Memories"),
    "unclaimed custom tags do not auto-spawn placement rows",
  );
  boardValue = placementHelpers.normalizePlacementSettings({
    ...boardValue,
    groups: [...boardValue.groups, { id: "memories", label: "Memories", custom: true, tags: ["memories"] }],
  });
  tree = board(boardProps());
  assert.equal(find(tree, "aria-label", "Expand Memories").props["aria-expanded"], false, "rows start collapsed");
  assert.ok(!all(tree).some((element) => element.props.label === "Lead entry for Memories"));
  const headerBar =
    find(tree, "aria-label", "Expand Memories").parentElement ??
    all(tree).find((element) => Boolean(element.props.draggable));
  assert.ok(
    all(tree).some(
      (element) =>
        element.props.draggable === true &&
        element.type === "div" &&
        String(element.props.className).includes("px-2 py-1.5"),
    ),
    "only the header bar is draggable so expanded inputs stay text-selectable",
  );
  void headerBar;
  click(find(tree, "aria-label", "Expand Memories"));
  tree = board(boardProps());
  const expandedRowCard = all(tree).find(
    (element) =>
      element.type === "div" && all(element).some((child) => child.props.label === "Lead entry for Memories"),
  );
  assert.ok(expandedRowCard && !expandedRowCard.props.draggable, "row card itself is not draggable");
  const master = find(tree, "label", "Lead entry for Memories");
  assert.ok(
    (master.props.options as Array<{ value: string }>).some((o) => o.value === "memory"),
    "discovered tags populate lead entry choices",
  );
  (find(tree, "label", "Move Memories to").props.onChange as (value: string) => void)("after");
  tree = board(boardProps());
  assert.equal(boardValue.groups.find((g) => g.id === "memories")?.slot, "after");
  (find(tree, "label", "Move Memories to").props.onChange as (value: string) => void)("before");
  tree = board(boardProps());
  click(find(tree, "aria-label", "Move Memories up"));
  assert.equal(boardValue.groups.at(-2)?.id, "memories", "keyboard controls reorder groups");
  tree = board(boardProps());
  click(find(tree, "aria-label", "Move Memories down"));
  assert.equal(boardValue.groups.at(-1)?.id, "memories");

  click(buttonWithText(tree, "Edit category (name, icon, color, wrapper, sheet) →"));
  assert.deepEqual(openedCategories, ["memories"]);

  tree = board(boardProps());
  (find(tree, "aria-label", "Search entries for Memories").props.onChange as (event: unknown) => void)({
    target: { value: "missing" },
  });
  tree = board(boardProps());
  assert.equal((find(tree, "label", "Assign entry to Memories").props.options as unknown[]).length, 1);
  (find(tree, "aria-label", "Search entries for Memories").props.onChange as (event: unknown) => void)({
    target: { value: "Memory" },
  });
  tree = board(boardProps());
  (find(tree, "label", "Assign entry to Memories").props.onChange as (id: string) => void)("memory");
  assert.deepEqual(boardValue.entryGroups, { memory: "memories" });
  tree = board(boardProps());
  click(find(tree, "aria-label", "Remove override for Memory"));
  assert.ok(!boardValue.entryGroups, "removing the last chip omits the assignment map");
  tree = board(boardProps());
  (find(tree, "label", "Assign entry to Memories").props.onChange as (id: string) => void)("memory");
  tree = board(boardProps());
  click(buttonWithText(tree, "Delete custom group"));
  assert.ok(!boardValue.entryGroups, "deleting a custom group prunes its assignments");

  hooks.length = 0;
  let catPlacement = placementHelpers.normalizePlacementSettings(undefined);
  let catSheets: Record<string, string[] | undefined> = {};
  const categories = load("CategoriesFields", {
    "lucide-react": lucideStub,
    "./category-icons": categoryIconsStub,
    "../../../../shared/src/features/agents/lorebook-manager/placement.js": placementHelpers,
    "../../../../shared/src/features/agents/lorebook-manager/schema.js": { ENTITY_FAMILIES },
    "../../../../shared/src/features/agents/lorebook-manager/sheets.js": {
      cardStateFields,
      normalizeSheetOverrides,
      sheetFields,
    },
  });
  const catProps = () => ({
    placement: catPlacement,
    sheets: catSheets,
    nodes: [boardEntry],
    onChangePlacement: (next: typeof catPlacement) => {
      catPlacement = next;
    },
    onChangeSheets: (next: typeof catSheets) => {
      catSheets = next;
    },
  });
  tree = categories(catProps());
  assert.equal(find(tree, "aria-label", "Expand category Character").props["aria-expanded"], false);
  click(find(tree, "aria-label", "Expand category Character"));
  tree = categories(catProps());
  click(find(tree, "aria-label", "Character icon crown"));
  assert.equal(catPlacement.groups.find((g) => g.id === "character")?.icon, "crown");
  tree = categories(catProps());
  click(find(tree, "aria-label", "Character color #f43f5e"));
  assert.equal(catPlacement.groups.find((g) => g.id === "character")?.color, "#f43f5e");
  tree = categories(catProps());
  const frameCheckbox = all(tree).find((e) => e.type === "input" && e.props.type === "checkbox")!;
  (frameCheckbox.props.onChange as (event: unknown) => void)({ target: { checked: true } });
  assert.equal(catPlacement.groups.find((g) => g.id === "character")?.showFrame, true);
  tree = categories(catProps());
  const tagInput = find(tree, "aria-label", "Add matched tag for Character");
  (tagInput.props.onChange as (event: unknown) => void)({ target: { value: "npc, hero," } });
  assert.deepEqual(catPlacement.groups.find((g) => g.id === "character")?.tags, ["npc", "hero"]);
  tree = categories(catProps());
  click(find(tree, "aria-label", "Remove matched tag hero from Character"));
  assert.deepEqual(catPlacement.groups.find((g) => g.id === "character")?.tags, ["npc"]);
  tree = categories(catProps());
  click(buttonWithText(tree, "Add category"));
  tree = categories(catProps());
  assert.ok(catPlacement.groups.some((g) => g.id === "custom-1" && g.custom));
  click(buttonWithText(tree, "Delete category"));
  assert.ok(!catPlacement.groups.some((g) => g.id === "custom-1"));

  hooks.length = 0;
  const graphRequests: unknown[] = [];
  const scopes: string[] = [];
  const invalidations: unknown[] = [];
  let refreshes = 0;
  let detailWorlds: unknown[] = [];
  let confirmSettingsExit = true;
  let settingsExitPrompts = 0;
  const graphPayload = payloadOf([lore("entry", "Entry")]);
  const detail = load("LorebookManagerDetail", {
    "@tanstack/react-query": {
      useQuery: ({ queryKey, queryFn }: { queryKey: string; queryFn: () => unknown }) => {
        if (queryKey === "graph") {
          queryFn();
          return { data: graphPayload, isFetching: true, refetch: () => refreshes++ };
        }
        return { data: queryKey === "settings" ? saved : queryKey === "compendiums" ? detailWorlds : undefined };
      },
      useQueryClient: () => ({ invalidateQueries: (query: unknown) => invalidations.push(query) }),
    },
    "./api": {
      lmQueryKeys: {
        settings: "settings",
        compendiums: "compendiums",
        runs: "runs",
        proposalsRoot: "proposals-root",
        proposals: () => "proposals",
        chatBinding: () => "binding",
        graph: (scope: string) => {
          scopes.push(scope);
          return "graph";
        },
      },
      fetchLorebookManagerGraph: (params: unknown) => graphRequests.push(params),
    },
    "./host-components": {
      getHostComponents: () => ({}),
      confirmWithHostOrBrowser: async () => {
        settingsExitPrompts++;
        return confirmSettingsExit;
      },
    },
    "./useEntryMutations": { useEntryMutations: () => ({ savingRefs: new Set() }) },
    "../../../../shared/src/features/agents/lorebook-manager/placement.js": placementHelpers,
    "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js": settingsHelpers,
    "./SettingsPanel": { SettingsPanel: "settings-panel" },
    "./CompendiumSettingsPanel": { CompendiumSettingsPanel: "compendium-settings-panel" },
    "./LorebookGraph": { LorebookGraph: "graph-panel" },
    "./SimulatePanel": { SimulatePanel: "simulate-panel" },
    "./useCompactViewport": { useCompactViewport: () => false },
  });
  const detailProps = { props: { engineHeader: true } };
  tree = detail(detailProps);
  const libraryRequest = graphRequests.at(-1);
  const button = (label: string) => {
    const element = all(tree).find((element) => element.type === "button" && element.children.includes(label));
    assert.ok(element, `Rendered button ${label}`);
    return element;
  };
  click(button("Settings"));
  tree = detail(detailProps);
  assert.equal(scopes.at(-1), "__library_meta__");
  assert.deepEqual(graphRequests.at(-1), libraryRequest, "global Settings keeps the Library graph request");
  assert.deepEqual((libraryRequest as { lorebookIds: string[] }).lorebookIds, []);
  assert.equal(all(tree).find((element) => element.type === "settings-panel")!.props.simulatePanel, undefined);
  click(button("Compendiums"));
  tree = detail(detailProps);
  click(button("Browse library"));
  tree = detail(detailProps);
  assert.ok(find(tree, "title", "All Compendiums"));
  const viewButtons = find(
    tree,
    "className",
    "flex w-full shrink-0 items-center gap-1 overflow-x-auto rounded-lg border border-[var(--border)] p-0.5 sm:w-auto",
  ).children as Element[];
  assert.deepEqual(
    viewButtons.map((element) => element.children.find((child) => typeof child === "string")),
    ["Graph", "Activity", "Review", "Settings"],
  );
  assert.ok(find(tree, "type", "search"));
  const hasScope = () => all(tree).some((element) => element.children.includes("Managed lorebooks:"));
  assert.equal(hasScope(), true);
  const graph = all(tree).find((element) => element.type === "graph-panel")!;
  assert.equal(graph.props.refreshing, true);
  (graph.props.onRefresh as () => void)();
  assert.equal(refreshes, 1);
  assert.deepEqual(invalidations, [{ queryKey: "runs" }, { queryKey: "proposals-root" }]);
  (graph.props.onBackToSimulate as () => void)();
  tree = detail(detailProps);
  const workbenchSettings = all(tree).find((element) => element.type === "settings-panel")!;
  assert.equal(workbenchSettings.props.tab, "simulate");
  assert.equal((workbenchSettings.props.simulatePanel as Element).props.embedded, true);
  assert.equal(hasScope(), true, "Simulate keeps the scene scope visible");
  (workbenchSettings.props.onTabChange as (tab: string) => void)("recall");
  tree = detail(detailProps);
  assert.equal(hasScope(), false, "global defaults hide the scene scope");
  for (const label of ["Activity", "Review", "Settings"]) {
    click(button(label));
    tree = detail(detailProps);
    assert.ok(!all(tree).some((element) => element.props.type === "search"));
    assert.equal(hasScope(), false, `${label} hides the scene scope`);
    click(find(tree, "title", "Back to graph"));
    tree = detail(detailProps);
    assert.ok(
      all(tree).some((element) => element.type === "graph-panel"),
      `${label} returns to the graph hub`,
    );
  }

  const inheritedWorld = {
    id: "compendium:inherited",
    name: "Inherited",
    revision: 1,
    lorebookIds: [],
    characterIds: [],
    personaIds: [],
    overrides: {},
    retrievalSettings: { ...saved.recall, bookTokenBudgets: {} },
  };
  detailWorlds = [inheritedWorld, { ...inheritedWorld, id: "compendium:other", name: "Other" }];
  tree = detail(detailProps);
  (find(tree, "aria-label", "Compendium scope").props.onChange as (event: unknown) => void)({
    target: { value: inheritedWorld.id },
  });
  tree = detail(detailProps);
  effects.forEach((effect) => effect());
  tree = detail(detailProps);
  click(button("Settings"));
  tree = detail(detailProps);
  const scopedSimulation = () =>
    all(tree).find((element) => element.type === "compendium-settings-panel")!.props.simulatePanel as Element;
  const simulationConfig = () => scopedSimulation().props.config as { tokenBudget: number; maxTextHits: number };
  assert.equal(simulationConfig().maxTextHits, saved.recall.maxTextHits);
  (scopedSimulation().props.onChangeConfig as (next: unknown) => void)({ ...simulationConfig(), tokenBudget: 123 });
  saved = { ...saved, recall: { ...saved.recall, tokenBudget: 4321, maxTextHits: 9 } };
  tree = detail(detailProps);
  effects.forEach((effect) => effect());
  tree = detail(detailProps);
  assert.equal(simulationConfig().tokenBudget, 123, "saved Recall refresh preserves an explicit simulation-only edit");
  assert.equal(simulationConfig().maxTextHits, 9, "unedited simulation values follow refreshed inherited defaults");
  (find(tree, "aria-label", "Compendium scope").props.onChange as (event: unknown) => void)({
    target: { value: "compendium:other" },
  });
  tree = detail(detailProps);
  effects.forEach((effect) => effect());
  tree = detail(detailProps);
  assert.equal(
    simulationConfig().tokenBudget,
    4321,
    "switching worlds clears simulation-only edits and resolves current defaults",
  );
  const graphKeyBeforeSettingsSave = scopes.at(-1);
  detailWorlds = detailWorlds.map((world) => ({ ...(world as typeof inheritedWorld), revision: 2 }));
  tree = detail(detailProps);
  assert.equal(
    scopes.at(-1),
    graphKeyBeforeSettingsSave,
    "a settings revision does not remount the graph or settings page",
  );
  assert.ok(
    !all(tree).some((element) => element.props.label === "Settings scope"),
    "only the top picker chooses a world",
  );
  const scopedPage = all(tree).find((element) => element.type === "compendium-settings-panel")!;
  (scopedPage.props.onTabChange as (tab: string) => void)("placement");
  click(button("Defaults"));
  tree = detail(detailProps);
  let settingsPage = all(tree).find((element) => element.type === "settings-panel")!;
  assert.equal(settingsPage.props.section, "world");
  assert.equal(settingsPage.props.tab, "placement", "Defaults comparison preserves the selected world tab");
  (settingsPage.props.onDirtyChange as (dirty: boolean) => void)(true);
  tree = detail(detailProps);
  confirmSettingsExit = false;
  click(button("Agent settings"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  tree = detail(detailProps);
  assert.equal(
    all(tree).find((element) => element.type === "settings-panel")!.props.section,
    "world",
    "cancel keeps the world draft visible",
  );
  confirmSettingsExit = true;
  click(button("Agent settings"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  tree = detail(detailProps);
  settingsPage = all(tree).find((element) => element.type === "settings-panel")!;
  assert.equal(settingsPage.props.section, "agent", "shared controls have an always-visible destination");
  assert.ok(
    !all(tree).some((element) => element.children.includes("This Compendium")),
    "agent settings have no world/default toggle",
  );
  (settingsPage.props.onDirtyChange as (dirty: boolean) => void)(true);
  tree = detail(detailProps);
  const promptsBefore = settingsExitPrompts;
  click(button("Agent settings"));
  assert.equal(settingsExitPrompts, promptsBefore, "clicking the selected section does not discard its draft");
  (settingsPage.props.onDirtyChange as (dirty: boolean) => void)(false);
  tree = detail(detailProps);
  click(find(tree, "title", "Back to graph"));
  tree = detail(detailProps);
  click(button("Compendiums"));
  tree = detail(detailProps);
  click(button("Settings"));
  tree = detail(detailProps);
  click(button("World settings"));
  tree = detail(detailProps);
  assert.equal(all(tree).find((element) => element.type === "settings-panel")!.props.section, "world");
  assert.ok(
    !all(tree).some((element) => element.props["aria-label"] === "World settings scope"),
    "library settings only edit defaults even if a previous world remains selected",
  );

  hooks.length = 0;
  const heightEnabled: boolean[] = [];
  const simulate = load("SimulatePanel", {
    "../../../../shared/src/features/agents/lorebook-manager/summary-settings.js": { relatedSummarySettingsFromRecall },
    "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js": settingsHelpers,
    "@tanstack/react-query": { useQuery: () => ({ data: saved }) },
    "./api": { lmQueryKeys: { semanticScores: () => "scores" } },
    "./useCompactViewport": { useCompactViewport: () => false },
    "./useFillHeight": { useFillHeight: ({ enabled }: { enabled: boolean }) => heightEnabled.push(enabled) },
    "../../../../shared/src/features/agents/lorebook-manager/placement.js": placementHelpers,
    "../../../../shared/src/features/agents/lorebook-manager/retrieval.js": { simulateLorebookRetrieval },
    "../../../../shared/src/features/agents/lorebook-manager/related-summaries.js": { countBlockLinks },
    "../../../../shared/src/features/agents/lorebook-manager/sheets.js": { cardStateFields },
  });
  const simulationProps = {
    payload: graphPayload,
    managedLorebookIds: new Set(["book"]),
    config: { queryText: "", activeCharacterIds: [], tokenBudget: 2000 },
  };
  for (const embedded of [undefined, true, false]) {
    tree = simulate({ ...simulationProps, embedded });
    const results = find(tree, "data-lm-sim-results", true);
    assert.equal(heightEnabled.at(-1), !embedded, "embedded results use the Settings viewport height");
    assert.equal(
      String(results.props.className).includes("overflow-y-auto"),
      !embedded,
      "only standalone results scroll internally",
    );
  }

  // Exercise the new page's state transitions, not a second implementation of its resolver.
  hooks.length = 0;
  const worldDefaults = settingsHelpers.defaultSettings();
  const targetWorld = {
    id: "compendium:target",
    name: "Harbor",
    revision: 1,
    overrides: { recall: { maxTextHits: 4 } },
  };
  const foreignConfig = settingsHelpers.normalizeWorldSettings({
    placement: {
      groups: [{ id: "fleet", label: "Fleet", masterEntryId: "foreign", tags: ["ship"] }],
      entryGroups: { foreign: "fleet" },
    },
    sheets: { fleet: ["Class"], notes: [] },
  });
  const sourceWorld = { id: "compendium:source", name: "Stars", revision: 1, overrides: { world: foreignConfig } };
  const writes: Array<{ overrides: unknown; revision: number }> = [];
  let reloadConfirmed = false;
  let reloadFails = false;
  const reloadedWorld = { ...targetWorld, revision: 3, overrides: { recall: { maxTextHits: 8 } } };
  const scoped = load("CompendiumSettingsPanel", {
    "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js": settingsHelpers,
    "./CategoriesFields": { CategoriesFields: "category-fields" },
    "./PlacementFields": { PlacementFields: "placement-fields" },
    "./RecallFields": { RecallFields: "recall-fields" },
    "./AgentFields": { LoresmithOverrideFields: "loresmith-fields" },
    "./ForbiddenNames": { ForbiddenNames: "forbidden-names" },
    "./LmSelect": { LmSelect: "lm-select" },
    "./useCompactViewport": { useCompactViewport: () => false },
    "./useFillHeight": { useFillHeight: () => undefined },
    "./api": {
      fetchCompendiums: async () => {
        if (reloadFails) throw new Error("Unavailable");
        return [reloadedWorld];
      },
    },
    "./host-components": { confirmWithHostOrBrowser: async () => reloadConfirmed },
    sonner: { toast: { success() {}, error() {} } },
  });
  let scopedProps = {
    compendium: targetWorld,
    compendiums: [targetWorld, sourceWorld],
    defaults: worldDefaults,
    initialTab: "categories",
    onSave: async (overrides: unknown, revision: number) => {
      writes.push({ overrides, revision });
      throw new Error("Changed elsewhere");
    },
  };
  tree = scoped(scopedProps);
  assert.equal(find(tree, "id", "lm-compendium-settings-tab-categories").props.tabIndex, 0);
  assert.equal(find(tree, "id", "lm-compendium-settings-tab-recall").props.tabIndex, -1);
  let focused = false;
  (find(tree, "id", "lm-compendium-settings-tab-placement").props.ref as (node: unknown) => void)({
    focus() {
      focused = true;
    },
  });
  (find(tree, "id", "lm-compendium-settings-tab-categories").props.onKeyDown as (event: unknown) => void)({
    key: "ArrowRight",
    preventDefault() {},
  });
  assert.equal(focused, true, "arrow navigation moves focus to the next tab");
  tree = scoped(scopedProps);
  assert.equal(find(tree, "id", "lm-compendium-settings-tab-placement").props["aria-selected"], true);
  click(find(tree, "id", "lm-compendium-settings-tab-categories"));
  tree = scoped(scopedProps);
  const categoryFields = () => all(tree).find((element) => element.type === "category-fields")!;
  (categoryFields().props.onChangeSheets as (value: unknown) => void)({ character: ["Name", ""] });
  tree = scoped(scopedProps);
  assert.deepEqual(
    (categoryFields().props.sheets as Record<string, string[]>).character,
    ["Name", ""],
    "a trailing newline stays editable until Save",
  );
  scopedProps = { ...scopedProps, compendium: { ...targetWorld, revision: 2 } };
  tree = scoped(scopedProps);
  effects.forEach((effect) => effect());
  tree = scoped(scopedProps);
  assert.equal(
    find(tree, "id", "lm-compendium-settings-tab-categories").props["aria-selected"],
    true,
    "a refreshed revision keeps the current settings tab",
  );
  click(all(tree).find((element) => element.type === "button" && element.children.includes("Save settings"))!);
  assert.equal(writes[0]!.revision, 1, "a dirty draft keeps its original revision after an external refresh");
  await Promise.resolve();
  await Promise.resolve();
  tree = scoped(scopedProps);
  click(buttonWithText(tree, "Reload saved settings"));
  await Promise.resolve();
  tree = scoped(scopedProps);
  assert.deepEqual(
    (categoryFields().props.sheets as Record<string, string[]>).character,
    ["Name", ""],
    "declining reload keeps the conflicted draft",
  );
  reloadConfirmed = true;
  reloadFails = true;
  click(buttonWithText(tree, "Reload saved settings"));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  tree = scoped(scopedProps);
  assert.deepEqual(
    (categoryFields().props.sheets as Record<string, string[]>).character,
    ["Name", ""],
    "failed reload preserves the draft",
  );
  reloadFails = false;
  click(buttonWithText(tree, "Reload saved settings"));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  tree = scoped(scopedProps);
  assert.equal(
    (all(tree).find((element) => element.type === "recall-fields")!.props.value as { maxTextHits: number }).maxTextHits,
    8,
    "successful reload uses the latest saved settings",
  );
  (categoryFields().props.onChangeSheets as (value: unknown) => void)({ character: ["Updated"] });
  tree = scoped(scopedProps);
  click(buttonWithText(tree, "Save settings"));
  assert.equal(writes.at(-1)!.revision, 3, "retry after reload uses the refreshed baseline revision");
  await Promise.resolve();
  await Promise.resolve();
  tree = scoped(scopedProps);
  const copySelect = all(tree).find((element) => element.props.label === "Compendium to copy from")!;
  (copySelect.props.onChange as (id: string) => void)(sourceWorld.id);
  tree = scoped(scopedProps);
  click(all(tree).find((element) => element.type === "button" && element.children.includes("Copy configuration"))!);
  tree = scoped(scopedProps);
  const copied = categoryFields().props.placement as typeof foreignConfig.placement;
  assert.equal(copied.entryGroups, undefined);
  assert.ok(copied.groups.every((group) => group.masterEntryId === null));
  assert.equal(foreignConfig.placement.entryGroups?.foreign, "fleet", "copy leaves its source unchanged");
  const recallFields = all(tree).find((element) => element.type === "recall-fields")!;
  assert.equal(
    (recallFields.props.value as { maxTextHits: number }).maxTextHits,
    8,
    "copy retains the target's Recall overrides",
  );
  click(all(tree).find((element) => element.type === "button" && element.children.includes("Use world defaults"))!);
  tree = scoped(scopedProps);
  assert.deepEqual(
    categoryFields().props.sheets,
    worldDefaults.sheets,
    "reset returns the page to inherited templates",
  );

  hooks.length = 0;
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: {} });
  let openedSettings = 0;
  let modalConfirmations = 0;
  let modalConfirmed = false;
  const modal = load("CompendiumModal", {
    "../../../../shared/src/features/agents/lorebook-manager/compendium-helpers.js": {
      normalizeBookTokenBudgets: (value: unknown) => value,
    },
    "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js": settingsHelpers,
    "./host-components": {
      getHostComponents: () => ({ Modal: "host-modal" }),
      confirmWithHostOrBrowser: async () => {
        modalConfirmations++;
        return modalConfirmed;
      },
    },
  });
  const modalProps = {
    open: true,
    compendium: {
      ...targetWorld,
      description: "",
      lorebookIds: [],
      characterIds: [],
      personaIds: [],
      retrievalSettings: { bookTokenBudgets: {} },
    },
    lorebooks: [],
    loadedEntries: [],
    characters: [],
    personas: [],
    saving: false,
    onClose() {},
    onSave: async () => {},
    onOpenSettings() {
      openedSettings++;
    },
  };
  try {
    modal(modalProps);
    effects.forEach((effect) => effect());
    tree = modal(modalProps);
    click(buttonWithText(tree, "Open settings"));
    assert.equal(openedSettings, 1, "clean metadata opens settings directly");
    assert.equal(modalConfirmations, 0);
    const nameInput = all(tree).find((element) => element.type === "input" && element.props.required)!;
    (nameInput.props.onChange as (event: unknown) => void)({ target: { value: "Unsaved world" } });
    tree = modal(modalProps);
    click(buttonWithText(tree, "Open settings"));
    await Promise.resolve();
    assert.equal(openedSettings, 1, "declining keeps metadata edits in the modal");
    assert.equal(
      all(tree).find((element) => element.type === "input" && element.props.required)!.props.value,
      "Unsaved world",
    );
    modalConfirmed = true;
    click(buttonWithText(tree, "Open settings"));
    await Promise.resolve();
    assert.equal(openedSettings, 2, "confirmed discard opens settings");
  } finally {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
}

async function clientConnectionFilterCase() {
  const mod = { exports: {} as { fetchTextConnections: () => Promise<Array<{ id: string }>> } };
  const { code } = transformSync(
    readFileSync("packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/api.ts", "utf8"),
    { loader: "tsx", format: "cjs" },
  );
  new Function("require", "module", "exports", code)(() => ({}), mod, mod.exports);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify([
        { id: "c-chat", name: "Chat", provider: "openai", model: "gpt-4o-mini" },
        { id: "c-both", name: "Dual", provider: "custom", model: "llama-3", embeddingModel: "nomic" },
        { id: "c-embed-model", name: "EmbedOnly1", provider: "custom", model: "", embeddingModel: "nomic" },
        {
          id: "c-embed-url",
          name: "EmbedOnly2",
          provider: "custom",
          model: null,
          embeddingBaseUrl: "http://127.0.0.1:11434",
        },
        { id: "c-audio-gen", name: "Music", provider: "audio_generation", model: "music-1" },
        { id: "c-decision", name: "Decider", provider: "decision", model: "d1" },
      ]),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;
  try {
    const filtered = await mod.exports.fetchTextConnections();
    assert.deepEqual(
      filtered.map((c) => c.id),
      ["c-chat", "c-both"],
      "fetchTextConnections keeps chat/dual connections and filters out embedding-only and audio_generation",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function main() {
  await settingsNavigationCases();
  pureHelpers();
  sharedWordKnobs();
  await clientConnectionFilterCase();
  await storeAndLivePath();
}

main()
  .then(() => console.log("lorebook-manager-settings.regression: all assertions passed"))
  .catch((error) => {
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
