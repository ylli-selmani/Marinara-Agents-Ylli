import assert from "node:assert/strict";
import {
  fetchForbidden,
  forbidProposal as forbidProposalApi,
  unforbidName as unforbidNameApi,
} from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/api.js";
import {
  CompendiumStoreError,
  createCompendium,
  deleteCompendium,
  LOREBOOK_MANAGER_PACKAGE_ID,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/compendiums-store.js";
import {
  forbidName,
  forbidProposal,
  listForbidden,
  unforbidName,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/forbid-store.js";
import {
  createProposal,
  dismissProposal,
  listProposals,
  pruneDecidedProposals,
  PROPOSAL_DOC_KIND,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/proposals-store.js";
import type {
  LorebookManagerDocumentRecord,
  LorebookManagerDocumentStore,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import type { LmProposalInput } from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";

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

const badRequest = (error: unknown) => error instanceof CompendiumStoreError && error.statusCode === 400;

async function main() {
  const { documents, docs } = memoryDocuments();
  const compendium = await createCompendium(documents, { name: "Vale", lorebookIds: ["vale"] });
  assert.deepEqual(await listForbidden(documents, compendium.id), []);
  assert.deepEqual(await forbidName(documents, compendium.id, "  Old Mill  "), ["Old Mill"]);
  assert.deepEqual(await forbidName(documents, compendium.id, "OLD MILL"), ["Old Mill"], "first spelling stays");
  assert.deepEqual(await listForbidden(documents, "other"), [], "names belong to one Compendium");
  assert.deepEqual(await unforbidName(documents, compendium.id, "old mill"), []);
  await assert.rejects(forbidName(documents, compendium.id, "  "), badRequest);
  assert.deepEqual(await forbidName(documents, compendium.id, "A".repeat(90)), ["A".repeat(80)]);
  await unforbidName(documents, compendium.id, "A".repeat(90));

  // Concurrent first writes and revision conflicts merge both names.
  await Promise.all([forbidName(documents, "race", "First"), forbidName(documents, "race", "Second")]);
  assert.deepEqual((await listForbidden(documents, "race")).sort(), ["First", "Second"]);
  await Promise.all([forbidName(documents, "race", "Third"), forbidName(documents, "race", "Fourth")]);
  assert.equal((await listForbidden(documents, "race")).length, 4);
  const alwaysConflicts = { ...documents, update: async () => null };
  await assert.rejects(
    forbidName(alwaysConflicts, "race", "Fifth"),
    (error: unknown) => error instanceof CompendiumStoreError && error.statusCode === 409,
  );
  const raceDoc = docs.get("loresmith_forbid:race")!;
  raceDoc.data = { names: Array.from({ length: 500 }, (_, i) => `Name ${i}`) };
  await assert.rejects(forbidName(documents, "race", "Overflow"), badRequest);
  assert.equal((await listForbidden(documents, "race")).length, 500);
  await unforbidName(documents, "race", "Name 0");
  assert.equal((await forbidName(documents, "race", "Overflow")).length, 500);

  const input: LmProposalInput = {
    kind: "create_entry",
    lorebookId: "vale",
    entryName: "Thorn Warden",
    patch: { content: "Role: Guard" },
    source: "loresmith",
    compendiumId: compendium.id,
  };
  for (const invalid of [
    { source: "scribe_weaver" as const },
    { kind: "update_entry" as const, targetEntryId: "existing" },
    { kind: "update_book" as const },
    { compendiumId: null },
  ]) {
    const proposal = await createProposal(documents, { ...input, ...invalid });
    await assert.rejects(forbidProposal(documents, proposal.id), badRequest);
    assert.equal((await listProposals(documents)).find((p) => p.id === proposal.id)!.status, "pending");
  }
  const valid = await createProposal(documents, input);
  assert.equal((await forbidProposal(documents, valid.id)).status, "dismissed");
  assert.deepEqual(await listForbidden(documents, compendium.id), ["Thorn Warden"]);
  await assert.rejects(forbidProposal(documents, valid.id), badRequest);

  const locked = await createProposal(documents, { ...input, entryName: "Racing Warden" });
  const concurrent = await Promise.allSettled([
    forbidProposal(documents, locked.id),
    dismissProposal(documents, locked.id),
  ]);
  assert.equal(concurrent.filter((result) => result.status === "fulfilled").length, 1, "decision lock holds");

  const stored = docs.get(valid.id)!;
  stored.data = { ...(stored.data as object), dismissedBefore: true };
  assert.ok(!("dismissedBefore" in (await listProposals(documents)).find((proposal) => proposal.id === valid.id)!));
  await deleteCompendium(documents, compendium.id);
  assert.deepEqual(await listForbidden(documents, compendium.id), []);
  assert.ok(!docs.has(`loresmith_forbid:${compendium.id}`));

  // The client sends valid JSON with its JSON content type and uses POST for removal.
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return new Response(
      JSON.stringify(String(url).includes("/proposals/") ? { proposal: valid } : { names: ["Mill"] }),
      {
        headers: { "Content-Type": "application/json" },
      },
    );
  };
  try {
    await forbidProposalApi("proposal:a/b");
    assert.equal(requests[0]!.url, "/api/lorebook-manager/proposals/proposal%3Aa%2Fb/forbid");
    assert.equal(requests[0]!.init?.method, "POST");
    assert.deepEqual(JSON.parse(String(requests[0]!.init?.body)), {});
    assert.deepEqual(await fetchForbidden("world/a"), ["Mill"]);
    assert.equal(requests[1]!.url, "/api/lorebook-manager/compendiums/world%2Fa/forbidden");
    assert.deepEqual(await unforbidNameApi("world/a", "Mill"), ["Mill"]);
    assert.equal(requests[2]!.init?.method, "POST");
    assert.deepEqual(JSON.parse(String(requests[2]!.init?.body)), { name: "Mill" });
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Cleanup runs once per 25 decisions; a failed listing never fails the decision.
  const cadence = memoryDocuments();
  let listings = 0;
  const counting = {
    ...cadence.documents,
    async list(packageId: string, kind: string) {
      listings++;
      if (listings === 1) throw new Error("listing unavailable");
      return cadence.documents.list(packageId, kind);
    },
  };
  for (let i = 0; i < 50; i++) {
    const proposal = await createProposal(counting, input);
    assert.equal((await dismissProposal(counting, proposal.id)).status, "dismissed");
  }
  assert.equal(listings, 2);

  // Seed 510 decisions directly so the periodic cleanup cannot prune before this assertion.
  const history = memoryDocuments();
  const base = Date.parse("2026-01-01T00:00:00Z");
  const statuses = ["applied", "dismissed", "undone"] as const;
  for (let i = 0; i < 510; i++) {
    const proposal = await createProposal(history.documents, input, new Date(base - i * 1000).toISOString());
    const doc = history.docs.get(proposal.id)!;
    doc.data = {
      ...(doc.data as object),
      status: statuses[i % 3],
      decidedAt: i === 0 ? null : new Date(base + i * 1000).toISOString(),
    };
  }
  for (let i = 0; i < 3; i++) await createProposal(history.documents, input);
  let removed = 0;
  const removing = {
    ...history.documents,
    async remove(packageId: string, id: string, revision: number) {
      assert.equal(history.docs.get(id)!.revision, revision, "prune uses the stored revision");
      removed++;
      return history.documents.remove(packageId, id, revision);
    },
  };
  await pruneDecidedProposals(removing, 500);
  assert.equal(removed, 10);
  const remaining = await listProposals(history.documents);
  assert.equal(remaining.filter((p) => p.status === "pending").length, 3);
  const decided = remaining.filter((p) => p.status !== "pending");
  assert.equal(decided.length, 500);
  assert.ok(
    decided.every((p) => Date.parse(p.decidedAt!) >= base + 10_000),
    "only the 500 newest decisions remain",
  );

  // Failed removals do not stop cleanup of the other decisions.
  const failed = memoryDocuments();
  for (let i = 0; i < 3; i++) {
    const proposal = await createProposal(failed.documents, input);
    const doc = failed.docs.get(proposal.id)!;
    doc.data = { ...(doc.data as object), status: "dismissed" };
  }
  let calls = 0;
  await pruneDecidedProposals(
    {
      ...failed.documents,
      async remove(packageId, id, revision) {
        if (++calls === 1) throw new Error("unavailable");
        return failed.documents.remove(packageId, id, revision);
      },
    },
    0,
  );
  assert.equal(calls, 3);
  assert.equal((await failed.documents.list(LOREBOOK_MANAGER_PACKAGE_ID, PROPOSAL_DOC_KIND)).length, 1);
  console.log("lorebook-manager forbid and pruning regressions passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
