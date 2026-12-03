import { truncateText } from "../../../../shared/src/features/agents/lorebook-manager/text-helpers.js";
import type { LorebookManagerMessageRecord } from "./package-runtime.js";

// Chat text for a writer's prompt (H2-5.8). Each writer keeps its own window and budgets: Loresmith reads the unread
// messages that fit its window (`loresmith.ts`), Fill the messages that mention the entry (`fill-entry.ts`). They share
// how a message is read and cut and how the block is written; which messages count is `visibleMessages` in loresmith.ts.

/** How a writer names the two speakers. */
export interface ChatSpeakers {
  user: string;
  assistant: string;
}

/** Loresmith reads the story being played. */
export const STORY_SPEAKERS: ChatSpeakers = { user: "Player", assistant: "Story" };

/** Fill quotes a chat as evidence. */
export const CHAT_SPEAKERS: ChatSpeakers = { user: "User", assistant: "Assistant" };

/** A message's text as the model saw it in the chat (the agent's version when there is one), whole. */
export const messageBody = (message: LorebookManagerMessageRecord): string =>
  (message.agentContent ?? message.content ?? "").trim();

const LOW_SURROGATE = /[\uDC00-\uDFFF]/u;

/**
 * `text` cut to `chars`, never inside a surrogate pair. With `around` (a position in `text`, such as a mention) past
 * the first half, the cut is a window centred on it instead, with "…" where text was left out; the result is still at
 * most `chars` long.
 */
export function clipText(text: string, chars: number, around?: number): string {
  if (text.length <= chars) return text;
  if (around === undefined || around < chars / 2) return truncateText(text, chars);
  const room = chars - 1; // the leading "…"
  let start = Math.max(0, Math.min(around - Math.floor(chars / 2), text.length - room));
  if (LOW_SURROGATE.test(text[start] ?? "")) start++;
  const rest = text.slice(start);
  return rest.length <= room ? `…${rest}` : `…${truncateText(rest, room - 1)}…`;
}

/** Messages as a prompt block, in the order given: "Speaker: text", a blank line between. */
export function formatChatMessages(
  messages: readonly { role: string; text: string }[],
  speakers: ChatSpeakers,
): string {
  return messages
    .map((message) => `${message.role === "user" ? speakers.user : speakers.assistant}: ${message.text}`)
    .join("\n\n");
}
