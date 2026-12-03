// What Loresmith, Scribe & Weaver, Fill and live retrieval share: reading a model's JSON answer, the key limits and
// the capped run records. A leaf module: it never imports a writer, so the live path (stage2-gate) can use it.
import { LOREBOOK_MANAGER_PACKAGE_ID } from "./compendiums-store.js";
import { getLorebookManagerRuntime, type LorebookManagerDocumentStore } from "./package-runtime.js";

// Every added key is a trusted match: few, and only names the story uses.
export const MAX_KEYS_ADDED = 2;
export const MAX_KEYS_TOTAL = 12;

export function parseModelJson(raw: string): unknown {
  const json = getLorebookManagerRuntime().json;
  try {
    return json ? json.parseJsonish(raw) : JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Fill's answer: a JSON object, or null, which fails the run as unreadable. */
export function parseModelObject(raw: string): Record<string, unknown> | null {
  const parsed = parseModelJson(raw);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

/** Keep an owner's last `max` runs for the Activity tab, newest first, in one document per chat or Compendium. */
export async function prependRunRecord<T extends { at: string }>(
  documents: LorebookManagerDocumentStore,
  target: { id: string; kind: string; name: string; owner: Record<string, string> },
  record: T,
  max: number,
): Promise<void> {
  const { id } = target;
  const existing = await documents.getById(LOREBOOK_MANAGER_PACKAGE_ID, id);
  const previous = Array.isArray((existing?.data as { runs?: unknown } | undefined)?.runs)
    ? ((existing!.data as { runs: T[] }).runs ?? [])
    : [];
  const runs = [record, ...previous].slice(0, max);
  if (!existing) {
    await documents.create({
      id,
      packageId: LOREBOOK_MANAGER_PACKAGE_ID,
      kind: target.kind,
      name: target.name,
      description: "",
      data: { ...target.owner, runs },
      createdAt: record.at,
      updatedAt: record.at,
    });
    return;
  }
  await documents.update({
    id,
    packageId: LOREBOOK_MANAGER_PACKAGE_ID,
    expectedRevision: existing.revision,
    name: existing.name,
    description: "",
    data: { ...target.owner, runs },
    updatedAt: record.at,
  });
}
