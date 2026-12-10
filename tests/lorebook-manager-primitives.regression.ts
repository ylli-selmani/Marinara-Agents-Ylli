/**
 * Shared primitives (H2-5, items 6 and 7): the capped run records, model-answer parsing and text helpers that the
 * Loresmith, Scribe & Weaver, Fill and live-retrieval writers share. Pinned before they moved into shared modules.
 */
import assert from "node:assert/strict";
import {
  recordRun,
  SCRIBE_RUN_DOC_KIND,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/scribe-weaver.js";
import type {
  LorebookManagerDocumentRecord,
  LorebookManagerDocumentStore,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import {
  overlayWaitingCards,
  waitingCardsFor,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/pending-overlay.js";
import type {
  LmEntityNode,
  LmProposal,
  LmScribeRunRecord,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";
import { buildLorebookManagerGraph } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/routes.js";
import { cardFields } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/card-fields.js";
import { cardSourceText } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/fill-entry.js";
import type { LorebookManagerRuntimeHost } from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import {
  asRecord,
  cleanText,
  isStubPlaceholderDescription,
  stubPlaceholderDescription,
  summaryText,
  truncateText,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/text-helpers.js";

function memoryDocuments() {
  const docs = new Map<string, LorebookManagerDocumentRecord>();
  const documents: LorebookManagerDocumentStore = {
    async list(packageId, kind) {
      return [...docs.values()].filter((doc) => doc.packageId === packageId && doc.kind === kind);
    },
    async getById(packageId, id) {
      const doc = docs.get(id);
      return doc?.packageId === packageId ? { ...doc } : null;
    },
    async create(input) {
      if (docs.has(input.id)) throw new Error("Document already exists");
      const doc = { ...input, revision: 1 };
      docs.set(doc.id, doc);
      return { ...doc };
    },
    async update(input) {
      const existing = docs.get(input.id);
      if (existing?.packageId !== input.packageId || existing.revision !== input.expectedRevision) return null;
      const doc = { ...existing, ...input, revision: existing.revision + 1 };
      docs.set(doc.id, doc);
      return { ...doc };
    },
    async remove(packageId, id, revision) {
      const doc = docs.get(id);
      return doc?.packageId === packageId && doc.revision === revision ? docs.delete(id) : false;
    },
  };
  return { documents, docs };
}

function scribeRun(index: number): LmScribeRunRecord {
  return {
    at: new Date(Date.UTC(2026, 11, 3, 0, index)).toISOString(),
    compendiumId: "vale",
    compendiumName: "Vale",
    status: "ok",
    trigger: "manual",
    entryCount: index,
    proposals: 0,
    remaining: 0,
    skipped: [],
    proposalIds: [],
    model: null,
    ms: 1,
  } as unknown as LmScribeRunRecord;
}

async function runRecordsKeepTheNewest() {
  const { documents, docs } = memoryDocuments();
  for (let index = 1; index <= 21; index += 1) await recordRun(documents, scribeRun(index));
  const stored = [...docs.values()].filter((doc) => doc.kind === SCRIBE_RUN_DOC_KIND);
  assert.equal(stored.length, 1, "one run document per Compendium");
  const doc = stored[0]!;
  const data = doc.data as { compendiumId: string; runs: LmScribeRunRecord[] };
  assert.equal(data.compendiumId, "vale");
  assert.equal(data.runs.length, 20, "Scribe keeps its last 20 runs");
  assert.deepEqual(
    data.runs.map((run) => run.entryCount),
    Array.from({ length: 20 }, (_item, index) => 21 - index),
    "newest first; the oldest one dropped",
  );
  assert.equal(doc.name, "Compendium vale Scribe & Weaver runs");
  assert.equal(doc.revision, 21, "the first write creates, every later one updates");
  assert.equal(doc.createdAt, scribeRun(1).at);
  assert.equal(doc.updatedAt, scribeRun(21).at);
}

function textHelpers() {
  const record = { a: 1 };
  assert.equal(asRecord(record), record);
  assert.deepEqual(asRecord(["a"]), {}, "an array is not a record");
  assert.deepEqual(asRecord(null), {});

  assert.equal(truncateText("abc", 5), "abc");
  assert.equal(truncateText("abcdef", 3), "abc");
  assert.equal(truncateText("ab😀", 3), "ab", "never half an emoji");
  assert.equal(truncateText("ab😀", 4), "ab😀");
  assert.equal(cleanText("  a \n\t b  ", 10), "a b");
  assert.equal(cleanText(`${"x".repeat(9)}😀`, 10), "x".repeat(9), "model text is cut the same way");
  assert.equal(cleanText(5, 3), "");

  const stub = stubPlaceholderDescription("Wren", "card");
  assert.equal(stub, "Linked lore entry for the Wren card");
  assert.ok(isStubPlaceholderDescription(`  ${stubPlaceholderDescription("Ash", "persona")} `));
  assert.ok(!isStubPlaceholderDescription("Linked lore entry for the Wren card, now written by hand."));
  assert.equal(summaryText(stub), "", "a placeholder counts as no summary");
  assert.equal(summaryText("  Keeps the lighthouse.  "), "Keeps the lighthouse.");
}

// The graph and Fill read a card one way (H2-5.5): a V2 card's data block only (its top level is a V1 copy the card
// editor never shows, D3b-2), names and aliases from anywhere, and a persona's comment for mentions only.
async function cardsReadOneWay() {
  const wren = {
    description: "TOP COPY",
    extensions: { backstory: "TOP BACKSTORY" },
    nameAliases: ["Wrenna"],
    data: { name: "Wren", personality: "Kind", extensions: { appearance: "Freckles", nameAliases: ["Little Wren"] } },
  };
  const ilsa = JSON.stringify({ name: "Ilsa", description: "A ferrywoman.", nameAliases: "Ils, Ferry" });
  const me = { name: "Me", description: "The player.", extensions: { appearance: "Tall" } };
  const runtime = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    resources: {
      async listLorebooks() {
        return [];
      },
      async listCharacters() {
        return [
          { id: "wren", data: wren },
          { id: "ilsa", data: ilsa },
        ];
      },
      async listPersonas() {
        return [{ id: "me", data: me, comment: "Main persona" }];
      },
    },
  } as unknown as LorebookManagerRuntimeHost;
  const { payload, scanTextByRef } = await buildLorebookManagerGraph({}, runtime);
  const node = (ref: string) => payload.nodes.find((item) => item.ref === ref) as LmEntityNode;

  assert.equal(node("char:wren").name, "Wren");
  assert.equal(node("char:wren").description, "", "the V1 copy's summary is not the card's");
  assert.deepEqual([...node("char:wren").aliases].sort(), ["Little Wren", "Wrenna"]);
  assert.equal(scanTextByRef.get("char:wren"), "Kind\nFreckles", "the graph scans what a fill reads");
  assert.equal(cardSourceText(wren, "char"), "Name: Wren\nPersonality: Kind\nAppearance: Freckles");

  assert.equal(node("char:ilsa").description, "A ferrywoman.", "a flat card as JSON text");
  assert.deepEqual(node("char:ilsa").aliases, ["Ils", "Ferry"]);

  assert.equal(scanTextByRef.get("persona:me"), "The player.\nTall\nMain persona", "a comment helps find mentions");
  assert.equal(cardSourceText(me, "persona"), "Name: Me\nDescription: The player.\nAppearance: Tall", "never sent");

  const fullPersona = JSON.stringify({
    name: "Wren Tallow",
    description: "D-rank rogue out of Aprida.",
    personality: "Quick and mouthy.",
    scenario: "Adventurers Guild hall.",
    extensions: {
      appearance: "Wiry, chipped front tooth.",
      backstory: "Third daughter of a chandler.",
      aboutMe: "Call me Magpie.",
    },
  });
  assert.equal(
    cardSourceText(fullPersona, "persona"),
    [
      "Name: Wren Tallow",
      "Description: D-rank rogue out of Aprida.",
      "Personality: Quick and mouthy.",
      "Scenario: Adventurers Guild hall.",
      "Appearance: Wiry, chipped front tooth.",
      "Backstory: Third daughter of a chandler.",
      "About me: Call me Magpie.",
    ].join("\n"),
    "unified persona cards pass all allowlisted fields to Fill without leaking comment",
  );
  assert.equal(
    cardFields(fullPersona, "persona", "Guild note").scanText,
    [
      "D-rank rogue out of Aprida.",
      "Quick and mouthy.",
      "Adventurers Guild hall.",
      "Wiry, chipped front tooth.",
      "Third daughter of a chandler.",
      "Call me Magpie.",
      "Guild note",
    ].join("\n"),
  );
}

function card(fields: Partial<LmProposal> & { patch: Record<string, unknown> }): LmProposal {
  return {
    id: "p1",
    status: "pending",
    kind: "update_entry",
    lorebookId: "vale",
    targetEntryId: "e1",
    entryName: "Entry 27",
    source: "loresmith",
    createdAt: "2026-12-03T10:00:00.000Z",
    ...fields,
  } as LmProposal;
}

// Waiting cards are laid over with Apply's rules (H2-5.4), so a prompt never shows what Apply would leave out.
function waitingOverlay() {
  const entry = {
    name: "Entry 27",
    description: "Kept summary",
    tag: "location",
    content: "Role: Gate\nAge:",
    keys: ["Entry 27", "Harbor Gate"],
  };
  const scribe = { source: "scribe_weaver" as const };
  const blanks = overlayWaitingCards(entry, [
    card({
      ...scribe,
      patch: {
        description: "Scribe summary",
        tag: "lore",
        fieldEdits: [
          { field: "Role", from: null, to: "Tower" },
          { field: "Age", from: null, to: "40" },
        ],
      },
    }),
  ]);
  assert.deepEqual(
    [blanks.description, blanks.tag],
    ["Kept summary", "location"],
    "Scribe fills only a blank summary and tag",
  );
  assert.match(blanks.content, /Role: Gate/u, "and only missing lines");
  assert.match(blanks.content, /Age: 40/u);
  const fill = overlayWaitingCards(entry, [
    card({
      ...scribe,
      fill: true,
      patch: { description: "Fill summary", fieldEdits: [{ field: "Role", from: "Gate", to: "Gatehouse" }] },
    }),
  ]);
  assert.equal(fill.description, "Fill summary", "a fill may replace the summary");
  assert.match(fill.content, /Role: Gatehouse/u, "and a line it saw");

  const renamed = overlayWaitingCards(entry, [
    card({ ...scribe, patch: { name: "  Harbor   Gatehouse ", removeKeys: ["Entry 27"] } }),
  ]);
  assert.equal(renamed.name, "Harbor Gatehouse");
  assert.deepEqual(renamed.keys, ["Entry 27", "Harbor Gate"], "keys read the name the entry has before the card");
  assert.deepEqual(renamed.removedKeys, []);
  const stale = overlayWaitingCards(entry, [card({ ...scribe, entryName: "Entry 9", patch: { name: "Watch" } })]);
  assert.equal(stale.name, "Entry 27", "a rename of an entry named otherwise meanwhile is left out, as at Apply");

  const both = overlayWaitingCards(entry, [
    card({ patch: { content: "Rewritten.", newFacts: ["Ships pay a toll."] } }),
  ]);
  assert.match(both.content, /^Role: Gate[\s\S]*Ships pay a toll\.$/u, "facts go on the text as it is");
  assert.doesNotMatch(both.content, /Rewritten/u, "Apply ignores a rewrite next to facts");

  const eleven = Array.from({ length: 11 }, (_item, index) => `k${index + 1}`);
  const capped = overlayWaitingCards({ ...entry, keys: eleven }, [card({ patch: { addKeys: ["k12", "k13"] } })]);
  assert.equal(capped.keys.length, 12, "waiting additions stop at 12");
  const readded = overlayWaitingCards(entry, [
    card({ id: "p1", patch: { removeKeys: ["Harbor Gate"] } }),
    card({ id: "p2", patch: { addKeys: ["harbor gate"] } }),
  ]);
  assert.deepEqual([readded.keys, readded.removedKeys], [["Entry 27", "harbor gate"], []], "added back, not going");

  const ordered = waitingCardsFor(
    [
      card({ id: "late", createdAt: "2026-12-01T10:00:00.500Z", patch: {} }),
      card({ id: "early", createdAt: "2026-12-01T10:00:00Z", patch: {} }),
      card({ id: "done", status: "dismissed", patch: {} }),
      card({ id: "other", targetEntryId: "e2", patch: {} }),
    ],
    "e1",
  );
  assert.deepEqual(
    ordered.map((item) => item.id),
    ["early", "late"],
    "by instant, not by text; pending only",
  );
  assert.deepEqual(waitingCardsFor([card({ targetEntryId: "", patch: {} })], ""), [], "a new entry has no cards");
}

async function main() {
  textHelpers();
  waitingOverlay();
  await cardsReadOneWay();
  await runRecordsKeepTheNewest();
  console.log("lorebook-manager primitives regression passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
