/**
 * Link change cards (R1 Part 2, slice 7): a Weaver correction retypes, flips or removes one stored link as exact
 * writes on both entries. Gates stay with their owner, the pull setting stays with the link, a lateral copy follows, a
 * pair never ends with two links, Apply refuses anything stale or locked and puts back a half-made change, and Undo
 * restores only what still reads as Apply left it.
 * Run: npx tsx --tsconfig tests/tsconfig.regressions.json tests/lorebook-manager-link-changes.regression.ts
 */
import assert from "node:assert/strict";
import {
  buildLinkChange,
  pairLinkCount,
  type LinkChangeEnd,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/link-changes.js";
import {
  computeEditedLinkUpdates,
  computeFlippedLinkUpdates,
} from "../packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/link-edit-helpers.js";
import {
  applyProposal,
  createProposal,
  listProposals,
  undoProposal,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/proposals-store.js";
import type {
  LorebookManagerDocumentRecord,
  LorebookManagerDocumentStore,
  LorebookManagerRuntimeHost,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";
import type {
  LmEntryNode,
  LmLinkWrite,
} from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/schema.js";

const end = (id: string, relationships: Record<string, string> = {}): LinkChangeEnd => ({
  id,
  name: id,
  relationships,
});

function writesOf(result: ReturnType<typeof buildLinkChange>): LmLinkWrite[] {
  if ("error" in result) throw new Error(`unexpected refusal: ${result.error}`);
  return result.writes;
}
function errorOf(result: ReturnType<typeof buildLinkChange>): string {
  assert.ok("error" in result, `expected a refusal, got ${JSON.stringify(result)}`);
  return result.error;
}

function builderCases() {
  // Retype: the relation changes, the gate and the pull stay.
  assert.deepEqual(
    writesOf(
      buildLinkChange({
        action: "retype",
        holder: end("a", { b: "is_a, pin, needs" }),
        key: "b",
        other: end("b"),
        relation: "member_of",
      }),
    ),
    [{ entryId: "a", key: "b", from: "is_a, pin, needs", to: "member_of, pin, needs" }],
  );
  // Remove keeps the key's gate; a plain link's key goes.
  assert.deepEqual(
    writesOf(
      buildLinkChange({ action: "remove", holder: end("a", { b: "located_in, needs" }), key: "b", other: end("b") }),
    ),
    [{ entryId: "a", key: "b", from: "located_in, needs", to: "needs" }],
    "remove on located_in, needs leaves needs",
  );
  assert.deepEqual(
    writesOf(buildLinkChange({ action: "remove", holder: end("a", { b: "located_in" }), key: "b", other: end("b") })),
    [{ entryId: "a", key: "b", from: "located_in", to: null }],
  );

  // A lateral copy follows (cleared first, so a failed second write still leaves one link); Pin on the copy only stays.
  const copied = buildLinkChange({
    action: "retype",
    holder: end("a", { b: "ally_of" }),
    key: "b",
    other: end("b", { a: "ally_of, pin, needs" }),
    relation: "rival_of",
  });
  assert.deepEqual(writesOf(copied), [
    { entryId: "b", key: "a", from: "ally_of, pin, needs", to: "needs" },
    { entryId: "a", key: "b", from: "ally_of", to: "rival_of, pin" },
  ]);
  assert.equal(
    pairLinkCount(end("a", { b: "ally_of" }), end("b", { a: "ally_of" }), "lore:b"),
    1,
    "a copy is one link",
  );

  // Weak on a lateral falls back to Default and says so; Review may pick Pin, never Weak.
  const weak = buildLinkChange({
    action: "retype",
    holder: end("a", { b: "located_in, weak" }),
    key: "b",
    other: end("b"),
    relation: "near",
  });
  assert.ok(!("error" in weak) && weak.change.weakDropped === true && weak.change.pull === null);
  assert.deepEqual(writesOf(weak), [{ entryId: "a", key: "b", from: "located_in, weak", to: "near" }]);
  const pinned = buildLinkChange({
    action: "retype",
    holder: end("a", { b: "located_in, weak" }),
    key: "b",
    other: end("b"),
    relation: "near",
    pull: "pin",
  });
  assert.ok(!("error" in pinned) && pinned.change.weakDropped === undefined);
  assert.deepEqual(writesOf(pinned)[0]!.to, "near, pin");
  assert.match(
    errorOf(
      buildLinkChange({
        action: "retype",
        holder: end("a", { b: "is_a" }),
        key: "b",
        other: end("b"),
        relation: "near",
        pull: "weak",
      }),
    ),
    /can't be Weak/,
  );

  // Flip: the other entry first (a failed second write leaves a duplicate, never none); gates stay where they are.
  assert.deepEqual(
    writesOf(
      buildLinkChange({
        action: "flip",
        holder: end("a", { b: "member_of, needs" }),
        key: "b",
        other: end("b", { a: "needs_any" }),
      }),
    ),
    [
      { entryId: "b", key: "a", from: "needs_any", to: "member_of, needs_any" },
      { entryId: "a", key: "b", from: "member_of, needs", to: "needs" },
    ],
  );
  // A flip may retype too (an old owns becomes belongs_to the other way), and keeps the pull.
  assert.deepEqual(
    writesOf(
      buildLinkChange({
        action: "flip",
        holder: end("o", { i: "owns, pin" }),
        key: "i",
        other: end("i"),
        relation: "belongs_to",
      }),
    ),
    [
      { entryId: "i", key: "o", from: null, to: "belongs_to, pin" },
      { entryId: "o", key: "i", from: "owns, pin", to: null },
    ],
  );
  // A link stored under a card key flips onto the card's linked entry, under its own key toward the holder.
  const stub = end("stub", { "char:c1": "represents" });
  assert.deepEqual(
    writesOf(
      buildLinkChange({ action: "flip", holder: end("h", { "char:c1": "member_of" }), key: "char:c1", other: stub }),
    ),
    [
      { entryId: "stub", key: "h", from: null, to: "member_of" },
      { entryId: "h", key: "char:c1", from: "member_of", to: null },
    ],
  );
  // Two entries bound to one card: the other's binding is not a key toward the holder, so a flip never lands on it.
  assert.deepEqual(
    writesOf(
      buildLinkChange({
        action: "flip",
        holder: end("h", { "char:c1": "represents", stub: "leads" }),
        key: "stub",
        other: stub,
      }),
    ),
    [
      { entryId: "stub", key: "h", from: null, to: "leads" },
      { entryId: "h", key: "stub", from: "leads", to: null },
    ],
  );
  assert.match(
    errorOf(
      buildLinkChange({
        action: "flip",
        holder: end("h", { "char:c9": "member_of" }),
        key: "char:c9",
        other: null,
        otherName: "Mira",
      }),
    ),
    /Mira has no linked entry/,
  );
  // A retype or remove of a link to a card with no entry works on the holder alone.
  assert.deepEqual(
    writesOf(
      buildLinkChange({
        action: "retype",
        holder: end("h", { "char:c9": "member_of" }),
        key: "char:c9",
        other: null,
        relation: "ally_of",
      }),
    ),
    [{ entryId: "h", key: "char:c9", from: "member_of", to: "ally_of" }],
  );

  // Never corrected, never set.
  assert.match(
    errorOf(buildLinkChange({ action: "remove", holder: end("a", { b: "part_of" }), key: "b", other: end("b") })),
    /part_of links are never corrected/,
  );
  assert.match(
    errorOf(
      buildLinkChange({ action: "remove", holder: end("a", { "char:c1": "represents" }), key: "char:c1", other: null }),
    ),
    /represents/,
  );
  assert.match(
    errorOf(buildLinkChange({ action: "remove", holder: end("a", { b: "needs" }), key: "b", other: end("b") })),
    /gate is not a link/,
  );
  assert.match(
    errorOf(
      buildLinkChange({
        action: "retype",
        holder: end("a", { b: "is_a" }),
        key: "b",
        other: end("b"),
        relation: "related_to",
      }),
    ),
    /not a relation/,
  );
  assert.match(
    errorOf(
      buildLinkChange({
        action: "retype",
        holder: end("a", { b: "is_a" }),
        key: "b",
        other: end("b"),
        relation: "is_a",
      }),
    ),
    /is_a already/,
  );
  assert.match(
    errorOf(buildLinkChange({ action: "flip", holder: end("a", { b: "ally_of" }), key: "b", other: end("b") })),
    /nothing to flip/,
  );
  assert.match(
    errorOf(buildLinkChange({ action: "remove", holder: end("a", {}), key: "b", other: end("b") })),
    /changed or was removed/,
  );

  // An old two-link pair (Sizzlani / Grillina) takes a remove only, and so does a pair linked by id and by card.
  const sizzlani = end("s", { g: "ally_of" });
  const grillina = end("g", { s: "rival_of" });
  assert.match(
    errorOf(buildLinkChange({ action: "retype", holder: sizzlani, key: "g", other: grillina, relation: "family_of" })),
    /more than one link/,
  );
  assert.match(
    errorOf(buildLinkChange({ action: "flip", holder: end("s", { g: "leads" }), key: "g", other: grillina })),
    /more than one link/,
  );
  const tidy = buildLinkChange({ action: "remove", holder: sizzlani, key: "g", other: grillina });
  assert.ok(!("error" in tidy) && tidy.change.pairLinks === 2);
  assert.deepEqual(writesOf(tidy), [{ entryId: "s", key: "g", from: "ally_of", to: null }]);
  const byCard = end("x", { y: "is_a", "char:cy": "ally_of" });
  const why = end("y", { "char:cy": "represents" });
  assert.match(
    errorOf(buildLinkChange({ action: "retype", holder: byCard, key: "y", other: why, relation: "member_of" })),
    /more than one link/,
  );

  // Parity with the link editor where both cover a case: lore to lore, no gate, no card, no copy.
  const node = (id: string, relationships: Record<string, string>) =>
    ({ id, ref: `lore:${id}`, name: id, relationships }) as unknown as LmEntryNode;
  const diff = (updates: Array<{ entry: LmEntryNode; relationships: Record<string, string> }>) =>
    updates
      .flatMap(({ entry, relationships }) =>
        [...new Set([...Object.keys(entry.relationships), ...Object.keys(relationships)])].flatMap((key) => {
          const from = entry.relationships[key] ?? null;
          const to = relationships[key] ?? null;
          return from === to ? [] : [{ entryId: entry.id, key, from, to }];
        }),
      )
      .sort((x, y) => `${x.entryId}/${x.key}`.localeCompare(`${y.entryId}/${y.key}`));
  const sorted = (writes: LmLinkWrite[]) =>
    [...writes].sort((x, y) => `${x.entryId}/${x.key}`.localeCompare(`${y.entryId}/${y.key}`));
  for (const pull of [null, "pin", "weak"] as const) {
    const stored = pull ? `is_a, ${pull}` : "is_a";
    const [a, b] = [node("a", { b: stored }), node("b", {})];
    assert.deepEqual(
      sorted(writesOf(buildLinkChange({ action: "retype", holder: a, key: "b", other: b, relation: "member_of" }))),
      diff(
        computeEditedLinkUpdates({
          sourceEntry: a,
          targetEntry: b,
          targetRef: "lore:b",
          relation: "member_of",
          initialRelation: "is_a",
          needsSide: "none",
          pull,
        }),
      ),
      `retype parity (${stored})`,
    );
    const flipped = computeFlippedLinkUpdates({ sourceEntry: a, targetEntry: b, relation: "is_a" });
    assert.ok(!("error" in flipped));
    assert.deepEqual(
      sorted(writesOf(buildLinkChange({ action: "flip", holder: a, key: "b", other: b }))),
      diff([flipped.target, flipped.source]),
      `flip parity (${stored})`,
    );
  }
}

function makeMemoryDocStore(): LorebookManagerDocumentStore & { failNextUpdate: boolean } {
  const docs = new Map<string, LorebookManagerDocumentRecord>();
  const store = {
    failNextUpdate: false,
    async list(packageId: string, kind: string) {
      return [...docs.values()]
        .filter((d) => d.packageId === packageId && d.kind === kind)
        .map((d) => structuredClone(d));
    },
    async getById(packageId: string, id: string) {
      const doc = docs.get(id);
      // Through JSON, as the document store keeps it: an undefined would vanish, a null must survive.
      return doc && doc.packageId === packageId ? JSON.parse(JSON.stringify(doc)) : null;
    },
    async create(input: Omit<LorebookManagerDocumentRecord, "revision">) {
      const record = { ...structuredClone(input), revision: 1 } as LorebookManagerDocumentRecord;
      docs.set(record.id, record);
      return { ...record };
    },
    async update(
      input: Omit<LorebookManagerDocumentRecord, "revision" | "kind" | "createdAt"> & { expectedRevision: number },
    ) {
      if (store.failNextUpdate) {
        store.failNextUpdate = false;
        return null;
      }
      const existing = docs.get(input.id);
      if (!existing || existing.revision !== input.expectedRevision) return null;
      const next = { ...existing, ...structuredClone(input), revision: existing.revision + 1 };
      docs.set(next.id, next);
      return { ...next };
    },
    async remove(_packageId: string, id: string) {
      return docs.delete(id);
    },
  };
  return store as unknown as LorebookManagerDocumentStore & { failNextUpdate: boolean };
}

async function storeCases() {
  type Entry = { id: string; name: string; locked?: boolean; relationships: Record<string, string> };
  const books: Array<{ id: string; data: Record<string, unknown>; entries: Entry[] }> = [
    { id: "b1", data: { name: "One" }, entries: [] },
    { id: "b2", data: { name: "Two" }, entries: [] },
  ];
  const entry = (id: string) => books.flatMap((book) => book.entries).find((item) => item.id === id)!;
  const rels = (id: string) => ({ ...entry(id).relationships });
  let engineWrites = 0;
  let failOn: string | null = null;
  const documents = makeMemoryDocStore();
  const runtime = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    persistence: { documents },
    resources: {
      async listLorebooks(ids?: string[]) {
        return structuredClone(ids ? books.filter((book) => ids.includes(book.id)) : books);
      },
      async createLorebookEntry() {
        throw new Error("a link change creates no entry");
      },
      async updateLorebookEntry(entryId: string, patch: Record<string, unknown>) {
        const target = entry(entryId);
        if (!target) return null;
        if (target.locked) throw new Error("Entry is locked");
        if (failOn === entryId) {
          failOn = null;
          throw new Error("disk full");
        }
        engineWrites += 1;
        Object.assign(target, structuredClone(patch));
        return { id: entryId, lorebookId: "b1", data: structuredClone(target) };
      },
    },
  } as unknown as LorebookManagerRuntimeHost;
  const set = (id: string, relationships: Record<string, string>, lorebook = "b1") => {
    const existing = books.flatMap((book) => book.entries).find((item) => item.id === id);
    if (existing) existing.relationships = { ...relationships };
    else
      books
        .find((book) => book.id === lorebook)!
        .entries.push({ id, name: id.toUpperCase(), relationships: { ...relationships } });
  };
  const card = async (
    action: "retype" | "flip" | "remove",
    holder: string,
    key: string,
    other: string | null,
    relation?: string,
  ) => {
    const built = buildLinkChange({
      action,
      holder: { id: holder, name: holder.toUpperCase(), relationships: rels(holder) },
      key,
      other: other ? { id: other, name: other.toUpperCase(), relationships: rels(other) } : null,
      relation,
    });
    if ("error" in built) throw new Error(built.error);
    return createProposal(documents, {
      kind: "change_links",
      lorebookId: "b1",
      targetEntryId: holder,
      entryName: holder.toUpperCase(),
      patch: { change: built.change, writes: built.writes },
      source: "scribe_weaver",
    });
  };
  const refused = async (run: Promise<unknown>, pattern: RegExp) => {
    const writesBefore = engineWrites;
    await assert.rejects(run, (error: Error) => pattern.test(error.message));
    return engineWrites - writesBefore;
  };

  // A flip across two books; the stored card keeps its nulls through the store, and Undo restores exactly.
  set("a", { b: "member_of, pin" });
  set("b", { a: "needs", c: "is_a" }, "b2");
  let flip = await card("flip", "a", "b", "b");
  const reread = (await listProposals(documents, "pending")).find((p) => p.id === flip.id)!;
  assert.deepEqual(reread.patch.writes, [
    { entryId: "b", key: "a", from: "needs", to: "member_of, pin, needs" },
    { entryId: "a", key: "b", from: "member_of, pin", to: null },
  ]);
  const applied = await applyProposal(runtime, flip.id);
  assert.equal(applied.status, "applied");
  assert.equal(applied.appliedEntryId, "a");
  assert.deepEqual(rels("a"), {});
  assert.deepEqual(rels("b"), { a: "member_of, pin, needs", c: "is_a" });
  await assert.rejects(applyProposal(runtime, flip.id), /already handled/);
  const undone = await undoProposal(runtime, applied.id);
  assert.equal(undone.status, "undone");
  assert.deepEqual(rels("a"), { b: "member_of, pin" }, "Undo puts the link back where it was");
  assert.deepEqual(rels("b"), { a: "needs", c: "is_a" }, "and the gate as it was");

  // Never automatic, nothing but the pull editable, no extra links.
  flip = await card("flip", "a", "b", "b");
  assert.equal(await refused(applyProposal(runtime, flip.id, undefined, undefined, "automatic"), /waits in Review/), 0);
  assert.equal(await refused(applyProposal(runtime, flip.id, { relation: "leads" }, flip.revision), /pull setting/), 0);
  // Review sends an empty list for a card without extras (Apply all); any link in it is refused.
  const extra = [{ key: "c", relation: "ally_of" }];
  assert.equal(
    await refused(applyProposal(runtime, flip.id, undefined, undefined, "manual", extra), /no extra links/),
    0,
  );

  // Stale on the other entry (a gate added there since): refused before any write.
  set("b", { a: "needs_any", c: "is_a" });
  assert.equal(await refused(applyProposal(runtime, flip.id), /changed since/), 0, "a stale key: zero writes");
  set("b", { a: "needs", c: "is_a" });
  // A second link made since (through the holder's card) refuses it too.
  set("a", { b: "member_of, pin", "char:ca": "represents" });
  set("b", { a: "needs", c: "is_a", "char:ca": "rival_of" });
  assert.equal(await refused(applyProposal(runtime, flip.id), /more than one link|changed since/), 0);
  set("a", { b: "member_of, pin" });
  set("b", { a: "needs", c: "is_a" });
  // Locked: refused before either write.
  entry("b").locked = true;
  assert.equal(await refused(applyProposal(runtime, flip.id), /B is locked/), 0);
  entry("b").locked = false;

  // The second write fails: the first is put back and the card stays pending.
  failOn = "a";
  await refused(applyProposal(runtime, flip.id), /disk full/);
  assert.deepEqual(rels("b"), { a: "needs", c: "is_a" }, "the first write was put back");
  assert.deepEqual(rels("a"), { b: "member_of, pin" });
  assert.equal(
    (await listProposals(documents, "pending")).some((p) => p.id === flip.id),
    true,
    "still pending",
  );
  // Saving the decision fails: both writes are put back.
  documents.failNextUpdate = true;
  await refused(applyProposal(runtime, flip.id), /changed meanwhile/);
  assert.deepEqual(rels("a"), { b: "member_of, pin" });
  assert.deepEqual(rels("b"), { a: "needs", c: "is_a" });
  documents.failNextUpdate = false;

  // Undo is all or nothing: after B's link was retyped by hand it is refused (half of it would leave two links).
  const flipped = await applyProposal(runtime, flip.id);
  const flippedB = rels("b");
  set("b", { a: "leads, needs", c: "is_a" });
  assert.equal(await refused(undoProposal(runtime, flipped.id), /overwrite newer edits/), 0);
  // A gate added on A since: putting back B alone would leave the pair with no link, so it is refused too.
  set("b", flippedB);
  set("a", { b: "needs" });
  assert.equal(await refused(undoProposal(runtime, flipped.id), /overwrite newer edits/), 0);
  // Every key as Apply left it, but A has linked B again under another key: Undo would make two links.
  set("a", { "lore:b": "ally_of" });
  assert.equal(await refused(undoProposal(runtime, flipped.id), /two links/), 0);
  set("a", {});
  await undoProposal(runtime, flipped.id);
  assert.deepEqual(rels("a"), { b: "member_of, pin" });
  assert.deepEqual(rels("b"), { a: "needs", c: "is_a" });

  // Nothing reads as Apply left it: Undo refuses.
  const retype = await applyProposal(runtime, (await card("retype", "a", "b", "b", "is_a")).id);
  set("a", { b: "located_in" });
  assert.equal(await refused(undoProposal(runtime, retype.id), /overwrite newer edits/), 0);

  // A Weak link retyped to a lateral: Review picks Pin.
  set("a", { b: "located_in, weak" });
  const near = await card("retype", "a", "b", "b", "near");
  assert.equal((near.patch.change as { weakDropped?: boolean }).weakDropped, true);
  const nearApplied = await applyProposal(runtime, near.id, { pull: "pin" }, near.revision);
  assert.deepEqual(rels("a"), { b: "near, pin" });
  assert.equal(
    (nearApplied.patch.change as { pull: string | null }).pull,
    "pin",
    "the applied card records the choice",
  );
  await undoProposal(runtime, nearApplied.id);
  assert.deepEqual(rels("a"), { b: "located_in, weak" });

  // A link to a card with no linked entry, removed; the card gets an entry linked to the holder since. Undo counts the
  // pair through that entry, as Apply does, so it won't make two links.
  set("h", { "char:cz": "ally_of" });
  const toCard = await applyProposal(runtime, (await card("remove", "h", "char:cz", null)).id);
  set("z", { "char:cz": "represents", h: "member_of" });
  assert.equal(await refused(undoProposal(runtime, toCard.id), /two links/), 0);
  set("z", { "char:cz": "represents" });
  await undoProposal(runtime, toCard.id);
  assert.deepEqual(rels("h"), { "char:cz": "ally_of" });

  // Tidying an old two-link pair; its Undo may bring both back (that is how the pair was).
  set("s", { g: "ally_of" });
  set("g", { s: "rival_of" });
  const tidied = await applyProposal(runtime, (await card("remove", "s", "g", "g")).id);
  assert.deepEqual(rels("s"), {});
  await undoProposal(runtime, tidied.id);
  assert.deepEqual(rels("s"), { g: "ally_of" });
  assert.deepEqual(rels("g"), { s: "rival_of" });
}

async function main() {
  builderCases();
  await storeCases();
}

main()
  .then(() => console.log("lorebook-manager-link-changes.regression: all assertions passed"))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
