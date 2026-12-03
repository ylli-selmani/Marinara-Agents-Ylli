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

const NO_CHOICES: FillSources = { card: null, chat: null, chatId: null };
const CHANGED = "lm-fill-sources";
const storageKey = (compendiumId: string) => `lm-fill-sources:${compendiumId}`;

/** The choices saved for this Compendium; a key never saved is left out. */
function savedChoices(compendiumId: string): Partial<FillSources> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(storageKey(compendiumId)) ?? "{}") as Record<string, unknown>;
    const saved: Partial<FillSources> = {};
    if (raw.card === null || typeof raw.card === "boolean") saved.card = raw.card;
    if (raw.chat === null || typeof raw.chat === "boolean") saved.chat = raw.chat;
    if (raw.chatId === null || typeof raw.chatId === "string") saved.chatId = raw.chatId;
    return saved;
  } catch {
    return {};
  }
}

/** The saved choices over `shown` (what a panel holds), so a choice saved elsewhere meanwhile wins. */
export function savedFillSources(compendiumId: string, shown: FillSources = NO_CHOICES): FillSources {
  return { ...NO_CHOICES, ...shown, ...savedChoices(compendiumId) };
}

/**
 * Saves the choices given over the saved rest, so one panel's choice never wipes another's, and tells the open panels
 * (`watchFillSources`). Returns what now holds. With storage unavailable (nothing saved for this Compendium), that is
 * the panel's `shown` choices plus these; a choice saved before still wins over `shown`.
 */
export function rememberFillSources(
  compendiumId: string,
  next: Partial<FillSources>,
  shown: FillSources = NO_CHOICES,
): FillSources {
  const merged = { ...savedFillSources(compendiumId, shown), ...next };
  try {
    window.localStorage.setItem(storageKey(compendiumId), JSON.stringify(merged));
    window.dispatchEvent(new CustomEvent(CHANGED, { detail: compendiumId }));
  } catch {
    /* The choice still holds while the panel is open. */
  }
  return merged;
}

/** Calls `onChange` whenever this Compendium's choices are saved, here or in another tab. Returns the unsubscribe. */
export function watchFillSources(compendiumId: string, onChange: () => void): () => void {
  const onSaved = (event: Event) => {
    if ((event as CustomEvent<unknown>).detail === compendiumId) onChange();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey(compendiumId)) onChange();
  };
  window.addEventListener(CHANGED, onSaved);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGED, onSaved);
    window.removeEventListener("storage", onStorage);
  };
}
