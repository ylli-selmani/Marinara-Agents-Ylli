// Fill's source choices per Compendium, shared by Fill entry in the inspector and Write with the Scribe in New entry
// and Edit, like LinkedEntryModal's remembered book. Outside knowledge and Replace filled lines are asked per run and
// never remembered.

export interface FillSources {
  /** Read the card an entry stands for. */
  card: boolean | null;
  /** Read a chat. */
  chat: boolean | null;
  chatId: string | null;
}

const storageKey = (compendiumId: string) => `lm-fill-sources:${compendiumId}`;

export function savedFillSources(compendiumId: string): FillSources {
  try {
    const raw = JSON.parse(window.localStorage.getItem(storageKey(compendiumId)) ?? "{}") as Record<string, unknown>;
    return {
      card: typeof raw.card === "boolean" ? raw.card : null,
      chat: typeof raw.chat === "boolean" ? raw.chat : null,
      chatId: typeof raw.chatId === "string" ? raw.chatId : null,
    };
  } catch {
    return { card: null, chat: null, chatId: null };
  }
}

/** Keeps the choices given and the saved rest, so one panel's choice never wipes another's. Returns what is saved. */
export function rememberFillSources(compendiumId: string, next: Partial<FillSources>): FillSources {
  const merged = { ...savedFillSources(compendiumId), ...next };
  try {
    window.localStorage.setItem(storageKey(compendiumId), JSON.stringify(merged));
  } catch {
    /* The choice still holds while the panel is open. */
  }
  return merged;
}
