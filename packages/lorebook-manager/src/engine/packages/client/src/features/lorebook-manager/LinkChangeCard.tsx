import { useState } from "react";
import { Check, Network, X } from "lucide-react";
import { readLinkChangePatch } from "../../../../shared/src/features/agents/lorebook-manager/link-changes.js";
import type { LmLinkChange, LmProposal } from "../../../../shared/src/features/agents/lorebook-manager/schema.js";

const ACTION_LABEL: Record<LmLinkChange["action"], string> = {
  retype: "Change link",
  flip: "Turn link around",
  remove: "Remove link",
};

const PULL_TAG = { pin: "Pin", weak: "Weak" } as const;

/** The link as it reads after the change, or null when it goes. */
function linkAfter(change: LmLinkChange): string | null {
  if (change.action === "remove") return null;
  return change.action === "flip"
    ? `${change.otherName} ${change.nextRelation} ${change.holderName}`
    : `${change.holderName} ${change.nextRelation} ${change.otherName}`;
}

/**
 * A Weaver correction of one stored link (R1 Part 2): the link now and after, Apply or Dismiss. A Weak link retyped to
 * a relation without Weak asks for Default or Pin. Precedent: ProposalCard (header, buttons, the struck-through value
 * before the new one) and the link editor's pull buttons.
 */
export function LinkChangeCard({
  proposal,
  lorebookName,
  busy,
  pickedPull,
  onPickPull,
  onDecide,
  onInspectNode,
}: {
  proposal: LmProposal;
  lorebookName: string;
  busy: boolean;
  /** Pin picked for a Weak link retyped to a lateral, kept while Review stays open (Apply all reads it too). */
  pickedPull: "pin" | null;
  onPickPull: (pull: "pin" | null) => void;
  onDecide: (decision: "apply" | "dismiss", patch?: Record<string, unknown>) => void;
  onInspectNode: (ref: string) => void;
}) {
  const [pull, setPull] = useState<"pin" | null>(pickedPull);
  const stored = readLinkChangePatch(proposal.patch);
  const pending = proposal.status === "pending";
  const change = stored?.change ?? null;
  const after = change ? linkAfter(change) : null;
  const shownPull = change?.weakDropped && pending ? pull : (change?.pull ?? null);
  const pick = (next: "pin" | null) => {
    setPull(next);
    onPickPull(next);
  };

  return (
    <div className="space-y-1.5 rounded border border-[var(--border)] bg-[var(--background)]/40 px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate font-medium">{proposal.entryName || "Untitled entry"}</span>
          <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
            {change ? ACTION_LABEL[change.action] : "Link"} · {lorebookName}
          </span>
          <span className="text-[0.625rem] text-[var(--muted-foreground)]">Weaver</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {proposal.targetEntryId ? (
            <button
              type="button"
              title="Show in Graph"
              aria-label="Show this entry in Graph"
              onClick={() => onInspectNode(`lore:${proposal.targetEntryId}`)}
              className="p-0.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
            >
              <Network size="0.8rem" />
            </button>
          ) : null}
          {pending ? (
            <>
              <button
                type="button"
                disabled={busy}
                className="mari-chrome-control mari-chrome-control--small disabled:opacity-45"
                onClick={() => onDecide("dismiss")}
              >
                <X aria-hidden="true" size="0.8rem" />
                Dismiss
              </button>
              <button
                type="button"
                disabled={busy || !change}
                className="mari-chrome-control mari-chrome-control--small disabled:opacity-45"
                onClick={() => onDecide("apply", change?.weakDropped && pull === "pin" ? { pull: "pin" } : undefined)}
              >
                <Check aria-hidden="true" size="0.8rem" />
                Apply
              </button>
            </>
          ) : null}
        </div>
      </div>

      {proposal.reason ? <p className="text-[var(--muted-foreground)]">{proposal.reason}</p> : null}

      {change ? (
        <dl className="space-y-1">
          <div className="grid gap-0.5">
            <dt className="text-[0.625rem] font-medium text-[var(--muted-foreground)]">Link</dt>
            <dd className="space-y-0.5 break-words">
              <div className="text-[var(--muted-foreground)] line-through">
                {change.holderName} {change.relation} {change.otherName}
              </div>
              {after ? (
                <div>
                  {after}
                  {shownPull ? <span className="text-[var(--muted-foreground)]"> · {PULL_TAG[shownPull]}</span> : null}
                </div>
              ) : (
                <div className="text-[var(--muted-foreground)]">Removed</div>
              )}
            </dd>
          </div>
          {change.weakDropped && pending ? (
            <div className="grid gap-0.5 border-t border-[var(--border)] pt-1">
              <dt className="text-[0.625rem] font-medium text-[var(--muted-foreground)]">
                Pull: Weak doesn't fit {change.nextRelation}
              </dt>
              <dd role="group" aria-label="Pull" className="flex items-center gap-0.5">
                {([null, "pin"] as const).map((choice) => (
                  <button
                    key={choice ?? "default"}
                    type="button"
                    disabled={busy}
                    className="mari-chrome-control mari-chrome-control--small disabled:opacity-45"
                    aria-pressed={pull === choice}
                    onClick={() => pick(choice)}
                  >
                    {choice === "pin" ? "Pin" : "Default"}
                  </button>
                ))}
              </dd>
            </div>
          ) : null}
        </dl>
      ) : (
        <p className="text-[var(--muted-foreground)]">This suggestion can't be read; dismiss it.</p>
      )}
    </div>
  );
}
