import type {
  LmCompendiumBackupEntry,
  LmCompendiumBackupTarget,
  LmCompendiumBackupV1,
  LmCompendiumImportResult,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { normalizeBookTokenBudgets } from "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js";
import { asJsonRecord, asRecord } from "../../../../shared/src/features/agents/lorebook-manager/text-helpers.js";
import { cardFields } from "./card-fields.js";
import {
  CompendiumStoreError,
  createCompendium,
  getCompendium,
  listCompendiums,
  updateCompendium,
} from "./compendiums-store.js";
import type { LorebookManagerRuntimeHost } from "./package-runtime.js";

const BACKUP_FORMAT = "marinara-lorebook-manager-compendium";

const cleanName = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const normKey = (value: unknown): string => cleanName(value).toLowerCase();

function stringRelationships(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(asRecord(raw))) {
    if (typeof val === "string" && key.trim() && val.trim()) out[key.trim()] = val.trim();
  }
  return out;
}

interface LiveEntryInfo {
  id: string;
  lorebookId: string;
  lorebookName: string;
  name: string;
  tag: string;
  description: string;
  locked: boolean;
  relationships: Record<string, string>;
}

async function loadLiveCatalog(runtime: LorebookManagerRuntimeHost) {
  const [booksRaw, charsRaw, personasRaw] = await Promise.all([
    runtime.resources.listLorebooks(),
    runtime.resources.listCharacters(),
    runtime.resources.listPersonas(),
  ]);
  const bookById = new Map<string, { id: string; name: string; entries: LiveEntryInfo[] }>();
  const bookByName = new Map<string, { id: string; name: string; entries: LiveEntryInfo[] }>();
  const entryById = new Map<string, LiveEntryInfo>();
  const uniqueEntryByName = new Map<string, LiveEntryInfo | null>();

  for (const rawBook of booksRaw) {
    const data = asJsonRecord(rawBook.data);
    const bookName = cleanName(data.name) || rawBook.id;
    const entries: LiveEntryInfo[] = [];
    for (const rawEntry of Array.isArray(rawBook.entries) ? rawBook.entries : []) {
      const rec = asRecord(rawEntry);
      const id = cleanName(rec.id);
      if (!id) continue;
      const info: LiveEntryInfo = {
        id,
        lorebookId: rawBook.id,
        lorebookName: bookName,
        name: cleanName(rec.name),
        tag: cleanName(rec.tag),
        description: cleanName(rec.description),
        locked: rec.locked === true,
        relationships: stringRelationships(rec.relationships),
      };
      entries.push(info);
      entryById.set(id, info);
      const n = normKey(info.name);
      if (n) {
        uniqueEntryByName.set(n, uniqueEntryByName.has(n) ? null : info);
      }
    }
    const book = { id: rawBook.id, name: bookName, entries };
    bookById.set(rawBook.id, book);
    const nb = normKey(bookName);
    if (nb && !bookByName.has(nb)) bookByName.set(nb, book);
  }

  const charById = new Map<string, { id: string; name: string }>();
  const charByName = new Map<string, { id: string; name: string }>();
  for (const row of charsRaw) {
    const name = cardFields(row.data, "char", row.comment).name || row.id;
    const item = { id: row.id, name };
    charById.set(row.id, item);
    const n = normKey(name);
    if (n && !charByName.has(n)) charByName.set(n, item);
  }

  const personaById = new Map<string, { id: string; name: string }>();
  const personaByName = new Map<string, { id: string; name: string }>();
  for (const row of personasRaw) {
    const name = cardFields(row.data, "persona", row.comment).name || row.id;
    const item = { id: row.id, name };
    personaById.set(row.id, item);
    const n = normKey(name);
    if (n && !personaByName.has(n)) personaByName.set(n, item);
  }

  return { bookById, bookByName, entryById, uniqueEntryByName, charById, charByName, personaById, personaByName };
}

/**
 * Export a portable Compendium snapshot: settings, linked books/cast, and hand-curated entry relations/metadata with
 * human names beside each target ID so a backup still restores cleanly when imported onto another Engine install.
 */
export async function exportCompendiumBackup(
  runtime: LorebookManagerRuntimeHost,
  compendiumId: string,
): Promise<LmCompendiumBackupV1> {
  const compendium = await getCompendium(runtime.persistence.documents, compendiumId);
  if (!compendium) throw new CompendiumStoreError("Compendium not found", 404);
  const catalog = await loadLiveCatalog(runtime);

  const entries: LmCompendiumBackupEntry[] = [];
  for (const bookId of compendium.lorebookIds) {
    const book = catalog.bookById.get(bookId);
    if (!book) continue;
    for (const entry of book.entries) {
      const hasRels = Object.keys(entry.relationships).length > 0;
      if (!hasRels && !entry.tag && !entry.description) continue;
      const targetNames: Record<string, LmCompendiumBackupTarget> = {};
      for (const rawTarget of Object.keys(entry.relationships)) {
        if (rawTarget.startsWith("char:")) {
          const hit = catalog.charById.get(rawTarget.slice(5));
          if (hit) targetNames[rawTarget] = { kind: "char", name: hit.name };
        } else if (rawTarget.startsWith("persona:")) {
          const hit = catalog.personaById.get(rawTarget.slice(8));
          if (hit) targetNames[rawTarget] = { kind: "persona", name: hit.name };
        } else if (rawTarget.startsWith("loc:")) {
          targetNames[rawTarget] = { kind: "loc", name: rawTarget.slice(4) };
        } else {
          const bareId = rawTarget.startsWith("lore:") ? rawTarget.slice(5) : rawTarget;
          const hit = catalog.entryById.get(bareId);
          if (hit) targetNames[rawTarget] = { kind: "lore", name: hit.name, lorebookName: hit.lorebookName };
        }
      }
      entries.push({
        lorebookId: book.id,
        lorebookName: book.name,
        id: entry.id,
        name: entry.name,
        ...(entry.tag ? { tag: entry.tag } : {}),
        ...(entry.description ? { description: entry.description } : {}),
        relationships: entry.relationships,
        ...(Object.keys(targetNames).length > 0 ? { targetNames } : {}),
      });
    }
  }

  return {
    format: BACKUP_FORMAT,
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    compendium: {
      name: compendium.name,
      description: compendium.description,
      lorebooks: compendium.lorebookIds.map((id) => ({ id, name: catalog.bookById.get(id)?.name ?? id })),
      characters: compendium.characterIds.map((id) => ({ id, name: catalog.charById.get(id)?.name ?? id })),
      personas: compendium.personaIds.map((id) => ({ id, name: catalog.personaById.get(id)?.name ?? id })),
      worldMapId: compendium.worldMapId ?? null,
      overrides: compendium.overrides,
      bookTokenBudgets: compendium.retrievalSettings.bookTokenBudgets,
    },
    entries,
  };
}

/**
 * Restore a Compendium backup into an existing Compendium (`targetCompendiumId`) or as a new Compendium, matching
 * lorebooks, cast, and entries by ID first and normalized name second, skipping locked entries cleanly.
 */
export async function importCompendiumBackup(
  runtime: LorebookManagerRuntimeHost,
  rawBackup: unknown,
  options?: { targetCompendiumId?: string },
): Promise<LmCompendiumImportResult> {
  const rec = asRecord(rawBackup);
  if (rec.format !== BACKUP_FORMAT || rec.schemaVersion !== 1) {
    throw new CompendiumStoreError("Unsupported or invalid Compendium backup file", 400);
  }
  const compData = asRecord(rec.compendium);
  const backupName = cleanName(compData.name);
  if (!backupName) throw new CompendiumStoreError("Backup compendium name is required", 400);

  const catalog = await loadLiveCatalog(runtime);
  const bookIdMap = new Map<string, string>();
  const matchedBookIds: string[] = [];
  for (const item of Array.isArray(compData.lorebooks) ? compData.lorebooks : []) {
    const ref = asRecord(item);
    const oldId = cleanName(ref.id);
    const live = (oldId ? catalog.bookById.get(oldId) : undefined) ?? catalog.bookByName.get(normKey(ref.name));
    if (live) {
      if (oldId) bookIdMap.set(oldId, live.id);
      if (!matchedBookIds.includes(live.id)) matchedBookIds.push(live.id);
    }
  }

  const matchedCharIds: string[] = [];
  for (const item of Array.isArray(compData.characters) ? compData.characters : []) {
    const ref = asRecord(item);
    const oldId = cleanName(ref.id);
    const live = (oldId ? catalog.charById.get(oldId) : undefined) ?? catalog.charByName.get(normKey(ref.name));
    if (live && !matchedCharIds.includes(live.id)) matchedCharIds.push(live.id);
  }

  const matchedPersonaIds: string[] = [];
  for (const item of Array.isArray(compData.personas) ? compData.personas : []) {
    const ref = asRecord(item);
    const oldId = cleanName(ref.id);
    const live = (oldId ? catalog.personaById.get(oldId) : undefined) ?? catalog.personaByName.get(normKey(ref.name));
    if (live && !matchedPersonaIds.includes(live.id)) matchedPersonaIds.push(live.id);
  }

  const rawEntries = Array.isArray(rec.entries) ? (rec.entries as unknown[]) : [];
  const oldEntryToLive = new Map<string, LiveEntryInfo>();
  const matchedPairs: Array<{ backup: LmCompendiumBackupEntry; live: LiveEntryInfo }> = [];
  let unmatchedEntries = 0;

  for (const item of rawEntries) {
    const b = asRecord(item) as unknown as LmCompendiumBackupEntry;
    const oldId = cleanName(b.id);
    const oldBookId = cleanName(b.lorebookId);
    const mappedBookId =
      (oldBookId ? bookIdMap.get(oldBookId) : undefined) ?? catalog.bookByName.get(normKey(b.lorebookName))?.id;
    let live: LiveEntryInfo | undefined = oldId ? catalog.entryById.get(oldId) : undefined;
    if (!live && mappedBookId) {
      const n = normKey(b.name);
      live = catalog.bookById.get(mappedBookId)?.entries.find((entry) => normKey(entry.name) === n);
    }
    if (!live) {
      unmatchedEntries += 1;
      continue;
    }
    if (oldId) oldEntryToLive.set(oldId, live);
    matchedPairs.push({ backup: { ...b, relationships: stringRelationships(b.relationships) }, live });
  }

  let updatedEntries = 0;
  let restoredLinks = 0;
  let skippedLocked = 0;
  let unmatchedTargets = 0;

  const resolveLoreTarget = (bareOldId: string, targetMeta?: LmCompendiumBackupTarget): LiveEntryInfo | null => {
    const direct = catalog.entryById.get(bareOldId) ?? oldEntryToLive.get(bareOldId);
    if (direct) return direct;
    if (!targetMeta) return null;
    const n = normKey(targetMeta.name);
    if (!n) return null;
    if (targetMeta.lorebookName) {
      const book = catalog.bookByName.get(normKey(targetMeta.lorebookName));
      const inBook = book?.entries.find((entry) => normKey(entry.name) === n);
      if (inBook) return inBook;
    }
    return catalog.uniqueEntryByName.get(n) ?? null;
  };

  for (const { backup, live } of matchedPairs) {
    if (live.locked) {
      skippedLocked += 1;
      continue;
    }
    const targetNames = asRecord(backup.targetNames) as Record<string, LmCompendiumBackupTarget>;
    const mergedRels: Record<string, string> = { ...live.relationships };
    let entryLinksChanged = 0;

    for (const [rawKey, relation] of Object.entries(backup.relationships)) {
      const targetMeta = targetNames[rawKey];
      let nextKey: string | null = null;
      if (rawKey.startsWith("char:")) {
        const hit =
          catalog.charById.get(rawKey.slice(5)) ??
          (targetMeta?.name ? catalog.charByName.get(normKey(targetMeta.name)) : undefined);
        if (hit) nextKey = `char:${hit.id}`;
      } else if (rawKey.startsWith("persona:")) {
        const hit =
          catalog.personaById.get(rawKey.slice(8)) ??
          (targetMeta?.name ? catalog.personaByName.get(normKey(targetMeta.name)) : undefined);
        if (hit) nextKey = `persona:${hit.id}`;
      } else if (rawKey.startsWith("loc:")) {
        nextKey = rawKey;
      } else {
        const hadLorePrefix = rawKey.startsWith("lore:");
        const bareOldId = hadLorePrefix ? rawKey.slice(5) : rawKey;
        const hit = resolveLoreTarget(bareOldId, targetMeta);
        if (hit && hit.id !== live.id) nextKey = hadLorePrefix ? `lore:${hit.id}` : hit.id;
      }
      if (!nextKey) {
        unmatchedTargets += 1;
        continue;
      }
      if (mergedRels[nextKey] !== relation) {
        mergedRels[nextKey] = relation;
        entryLinksChanged += 1;
      }
    }

    const patch: Record<string, unknown> = {};
    if (entryLinksChanged > 0) patch.relationships = mergedRels;
    const backupTag = cleanName(backup.tag);
    if (backupTag && !live.tag) patch.tag = backupTag;
    const backupDesc = cleanName(backup.description);
    if (backupDesc && !live.description) patch.description = backupDesc;

    if (Object.keys(patch).length > 0 && typeof runtime.resources.updateLorebookEntry === "function") {
      await runtime.resources.updateLorebookEntry(live.id, patch);
      updatedEntries += 1;
      restoredLinks += entryLinksChanged;
    }
  }

  const rawBudgets = asRecord(compData.bookTokenBudgets);
  const remappedBudgets: Record<string, number> = {};
  for (const [oldBookId, val] of Object.entries(rawBudgets)) {
    const nextBookId = bookIdMap.get(oldBookId) ?? (catalog.bookById.has(oldBookId) ? oldBookId : undefined);
    if (nextBookId && typeof val === "number") remappedBudgets[nextBookId] = val;
  }
  const normalizedBudgets = normalizeBookTokenBudgets(remappedBudgets);

  const rawOverrides = asRecord(compData.overrides);
  const rawWorld = asRecord(rawOverrides.world);
  const overridesInput = {
    ...(rawOverrides.recall !== undefined ? { recall: asRecord(rawOverrides.recall) } : {}),
    ...(rawOverrides.loresmith !== undefined ? { loresmith: asRecord(rawOverrides.loresmith) } : {}),
    ...(rawWorld.placement && rawWorld.sheets ? { world: rawWorld } : {}),
  };

  const targetId = cleanName(options?.targetCompendiumId);
  const docs = runtime.persistence.documents;
  let compendium;
  let created = false;
  if (targetId) {
    const current = await getCompendium(docs, targetId);
    if (!current) throw new CompendiumStoreError("Target Compendium not found", 404);
    const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];
    compendium = await updateCompendium(docs, targetId, {
      lorebookIds: union(current.lorebookIds, matchedBookIds),
      characterIds: union(current.characterIds, matchedCharIds),
      personaIds: union(current.personaIds, matchedPersonaIds),
      overrides: overridesInput as Parameters<typeof updateCompendium>[2]["overrides"],
      bookTokenBudgets: { ...current.retrievalSettings.bookTokenBudgets, ...normalizedBudgets },
    });
  } else {
    created = true;
    const existing = await listCompendiums(docs);
    const taken = existing.some((item) => normKey(item.name) === normKey(backupName));
    const finalName = taken ? `${backupName} (Imported)` : backupName;
    compendium = await createCompendium(docs, {
      name: finalName,
      description: cleanName(compData.description),
      lorebookIds: matchedBookIds,
      characterIds: matchedCharIds,
      personaIds: matchedPersonaIds,
      worldMapId: cleanName(compData.worldMapId) || null,
      overrides: overridesInput as Parameters<typeof createCompendium>[1]["overrides"],
      bookTokenBudgets: normalizedBudgets,
    });
  }

  return {
    compendium,
    created,
    matchedLorebooks: matchedBookIds.length,
    updatedEntries,
    restoredLinks,
    skippedLocked,
    unmatchedEntries,
    unmatchedTargets,
  };
}
