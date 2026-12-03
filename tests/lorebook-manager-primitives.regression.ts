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
import type { LmScribeRunRecord } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";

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

async function main() {
  await runRecordsKeepTheNewest();
  console.log("lorebook-manager primitives regression passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
