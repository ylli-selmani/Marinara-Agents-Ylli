import type { LmProposal } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { CompendiumStoreError, LOREBOOK_MANAGER_PACKAGE_ID } from "./compendiums-store.js";
import type { LorebookManagerDocumentRecord, LorebookManagerDocumentStore } from "./package-runtime.js";
import { dismissProposal, PROPOSAL_DOC_KIND } from "./proposals-store.js";
import { comparableFact } from "../../../../shared/src/features/agents/lorebook-manager/names.js";

const FORBID_DOC_KIND = "loresmith_forbid";

function normalizedName(name: string): string {
  return name.trim().slice(0, 80).trim();
}

function namesOf(doc: LorebookManagerDocumentRecord | null): string[] {
  if (!doc || doc.kind !== FORBID_DOC_KIND) return [];
  const raw = (doc.data as { names?: unknown } | null)?.names;
  const names: string[] = [];
  const seen = new Set<string>();
  for (const value of Array.isArray(raw) ? raw : []) {
    if (typeof value !== "string") continue;
    const name = normalizedName(value);
    const key = comparableFact(name);
    if (!key || seen.has(key)) continue;
    names.push(name);
    seen.add(key);
    if (names.length === 500) break;
  }
  return names;
}

function documentId(compendiumId: string): string {
  if (!compendiumId.trim()) throw new CompendiumStoreError("Compendium id is required", 400);
  return `loresmith_forbid:${compendiumId.trim()}`;
}

export async function listForbidden(documents: LorebookManagerDocumentStore, compendiumId: string): Promise<string[]> {
  return namesOf(await documents.getById(LOREBOOK_MANAGER_PACKAGE_ID, documentId(compendiumId)));
}

async function changeName(
  documents: LorebookManagerDocumentStore,
  compendiumId: string,
  name: string,
  add: boolean,
): Promise<string[]> {
  const id = documentId(compendiumId);
  const clean = normalizedName(name);
  const key = comparableFact(clean);
  if (!key) throw new CompendiumStoreError("A name is required", 400);
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await documents.getById(LOREBOOK_MANAGER_PACKAGE_ID, id);
    const names = namesOf(existing);
    const present = names.some((value) => comparableFact(value) === key);
    if (present === add) return names;
    if (add && names.length >= 500) throw new CompendiumStoreError("At most 500 names can be forbidden", 400);
    const next = add ? [...names, clean] : names.filter((value) => comparableFact(value) !== key);
    const now = new Date().toISOString();
    if (existing) {
      const updated = await documents.update({
        id,
        packageId: LOREBOOK_MANAGER_PACKAGE_ID,
        expectedRevision: existing.revision,
        name: existing.name,
        description: "",
        data: { names: next },
        updatedAt: now,
      });
      if (updated) return namesOf(updated);
    } else {
      try {
        return namesOf(
          await documents.create({
            id,
            packageId: LOREBOOK_MANAGER_PACKAGE_ID,
            kind: FORBID_DOC_KIND,
            name: "Loresmith forbidden names",
            description: "",
            data: { names: next },
            createdAt: now,
            updatedAt: now,
          }),
        );
      } catch (error) {
        // A concurrent first write created the document; read its revision before retrying.
        if (attempt || !(await documents.getById(LOREBOOK_MANAGER_PACKAGE_ID, id))) throw error;
      }
    }
  }
  throw new CompendiumStoreError("Forbidden names changed meanwhile; try again", 409);
}

export async function forbidName(
  documents: LorebookManagerDocumentStore,
  compendiumId: string,
  name: string,
): Promise<string[]> {
  return changeName(documents, compendiumId, name, true);
}

export async function unforbidName(
  documents: LorebookManagerDocumentStore,
  compendiumId: string,
  name: string,
): Promise<string[]> {
  return changeName(documents, compendiumId, name, false);
}

export async function forbidProposal(documents: LorebookManagerDocumentStore, id: string): Promise<LmProposal> {
  const doc = await documents.getById(LOREBOOK_MANAGER_PACKAGE_ID, id);
  if (!doc || doc.kind !== PROPOSAL_DOC_KIND) throw new CompendiumStoreError("Suggestion not found", 404);
  const data = doc.data as Partial<LmProposal> | null;
  if (
    data?.status !== "pending" ||
    data.source !== "loresmith" ||
    data.kind !== "create_entry" ||
    !data.compendiumId?.trim() ||
    typeof data.entryName !== "string" ||
    !comparableFact(normalizedName(data.entryName))
  ) {
    throw new CompendiumStoreError("Only pending Loresmith entry suggestions for a Compendium can be forbidden", 400);
  }
  // Forbid first: if the dismiss then fails, the card stays and can be dismissed; the other order lost the name.
  await forbidName(documents, data.compendiumId, data.entryName);
  return dismissProposal(documents, id);
}
