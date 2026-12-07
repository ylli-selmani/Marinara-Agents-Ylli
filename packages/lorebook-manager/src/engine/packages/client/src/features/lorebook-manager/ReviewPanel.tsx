import { normalizeFieldEdits } from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
import { LmSelect } from "./LmSelect";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Check, CheckCheck, Loader2, Network, Plus, Redo2, RotateCcw, Sparkles, X } from "lucide-react";
import {
  isCardOrPersonaRef,
  pairLink,
  parseEntityRef,
  parseRelationshipValue,
  representedEntityRefs,
  representedCardIds,
  representedPersonaIds,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import { LM_RELATIONS, relationBucket } from "../../../../shared/src/features/agents/lorebook-manager/relations.js";
import type {
  LmCompendium,
  LmScribeRunRecord,
  LmEntryNode,
  LmGraphPayload,
  LmProposal,
  LmProposalStatus,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  decideProposalApi,
  forbidProposal,
  fetchScribePending,
  fetchScribeRuns,
  fetchProposals,
  lmQueryKeys,
  redoScribeApi,
  resetScribeApi,
  stopScribeApi,
  runScribeApi,
} from "./api";
import { confirmWithHostOrBrowser } from "./host-components";
import { ForbiddenNames } from "./ForbiddenNames";
import { LinkChangeCard } from "./LinkChangeCard";
import { LinkTargetPicker, type LinkTargetOption } from "./pickers";
import { tagGroupLabel } from "./tag-options";
import { useCompactViewport } from "./useCompactViewport";
import { useFillHeight } from "./useFillHeight";

export interface ReviewPanelProps {
  payload: LmGraphPayload | null;
  draftCache?: ReviewDraftCache;
  /** The Compendium open in the manager: Tidy entries runs over its books. */
  compendium: LmCompendium | null;
  onInspectNode: (ref: string) => void;
}

/** Review's tabs: the suggestion lists by status, and the Compendium's forbidden names beside Dismissed. */
type ReviewTab = LmProposalStatus | "forbidden";

const TAB_LABEL: Record<ReviewTab, string> = {
  pending: "Pending",
  applied: "Applied",
  dismissed: "Dismissed",
  forbidden: "Forbidden",
  undone: "Undone",
};

const FIELD_LABEL: Record<string, string> = {
  name: "Title",
  content: "Content",
  newFacts: "New facts",
  fieldEdits: "Field edits",
  addKeys: "New keywords",
  removeKeys: "Remove keywords",
  addLinks: "New links",
  description: "Summary",
  keys: "Keys",
  secondaryKeys: "Secondary keys",
  tag: "Tag",
  enabled: "Enabled",
  constant: "Always on",
  relationships: "Links",
  dynamicState: "Facets",
  wholeWords: "Turn on whole words",
  leftOut: "Left out",
};

/** Fields Review lets you trim or reword before Apply; the server takes only less, a relation or reworded text. */
const TEXT_FIELDS = new Set(["name", "description", "tag"]);
const LIST_FIELDS = new Set(["addKeys", "removeKeys", "newFacts", "keys"]);
/** Review excludes stub bindings and user-only gates; `related_to` remains available by hand. */
const EDIT_RELATIONS = LM_RELATIONS.filter((relation) => relation.value !== "represents" && relation.userOnly !== true);

/** Directed links only: a lateral (family_of, ally_of, near, …) has no direction and is stored once. */
const LINK_DIRECTION_OPTIONS = [
  { value: "out", label: "→ Outgoing", description: "This entry → target" },
  { value: "in", label: "← Incoming", description: "Target → this entry" },
] as const;

const isLateral = (relation: string | undefined) => relationBucket(relation ?? "") === "lateral";

interface ReviewLink {
  key: string;
  relation: string;
  name: string;
  direction?: "out" | "in" | "both";
}

function linkArrow(link: ReviewLink): string {
  if (isLateral(link.relation)) return "—";
  return link.direction === "in" ? "←" : "→";
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Your trims per suggestion version, kept while Lorebook Manager stays open: leaving Review and coming back (or a
 * refetch that redraws the list) shows the card as you left it.
 */
export type ReviewDraftCache = Map<
  string,
  { draft: Record<string, unknown>; dropped: string[]; extraLinks: ReviewLink[] }
>;
const draftKey = (proposal: LmProposal) => `${proposal.id}:${proposal.revision}`;

function formatValue(value: unknown, field?: string): string {
  if (value === null || value === undefined || value === "") return "—";
  if (field === "addLinks" && Array.isArray(value)) {
    return value
      .map((link) => {
        const item = (link ?? {}) as ReviewLink;
        return `${String(item.relation ?? "?")} ${linkArrow(item)} ${String(item.name ?? "?")}`;
      })
      .join(", ");
  }
  // Entry text is shown whole (Review lets you edit it); other long values are cut.
  if (typeof value === "string") return value.length > 400 && field !== "content" ? `${value.slice(0, 400)}…` : value;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.length > 0 ? value.map(String).join(", ") : "—";
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.length > 0 ? entries.map(([key, inner]) => `${key}: ${formatValue(inner)}`).join(" · ") : "—";
  }
  return String(value);
}

const isBlank = (value: unknown) =>
  value === null ||
  value === undefined ||
  (typeof value === "string" && !value.trim()) ||
  (Array.isArray(value) && value.length === 0);

/** One removable item: a keyword, a fact or a link. Precedent: the entry editor's keyword chips. */
function Chip({ children, onRemove, label }: { children: React.ReactNode; onRemove?: () => void; label: string }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded border border-[var(--border)] px-1.5 py-0.5">
      <span className="min-w-0 break-words">{children}</span>
      {onRemove ? (
        <button
          type="button"
          aria-label={`Leave out ${label}`}
          title="Leave out"
          onClick={onRemove}
          className="shrink-0 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
        >
          <X size="0.7rem" />
        </button>
      ) : null}
    </span>
  );
}

function EditableLinkChips({
  links,
  onChange,
  linkTargets,
  sourceRef,
  usedKeys,
}: {
  links: readonly ReviewLink[];
  onChange: (next: ReviewLink[]) => void;
  linkTargets?: readonly LinkTargetOption[];
  sourceRef?: string;
  usedKeys?: ReadonlySet<string>;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {links.map((link) => {
        const cardTarget = isCardOrPersonaRef(link.key);
        const linkRef = cardTarget ? link.key : `lore:${link.key}`;
        const pickerTargets = linkTargets
          ? (() => {
              const filtered = linkTargets.filter((target) => {
                if (sourceRef && target.ref === sourceRef) return false;
                if (target.ref === linkRef) return true;
                const targetKey = target.nodeType === "lore" ? target.ref.slice(5) : target.ref;
                return !usedKeys?.has(targetKey);
              });
              if (!filtered.some((target) => target.ref === linkRef)) {
                filtered.unshift({
                  ref: linkRef,
                  name: link.name,
                  nodeType: cardTarget ? (link.key.startsWith("persona:") ? "persona" : "character") : "lore",
                });
              }
              return filtered;
            })()
          : null;
        return (
          <span
            key={link.key}
            className="inline-flex max-w-full flex-wrap items-center gap-1 rounded border border-[var(--border)] px-1.5 py-0.5 text-xs"
          >
            <LmSelect
              label={`Relation to ${link.name}`}
              value={link.relation}
              onChange={(nextValue) =>
                onChange(links.map((other) => (other.key === link.key ? { ...other, relation: nextValue } : other)))
              }
              className="mari-chrome-field h-6 rounded px-1 text-[0.6875rem]"
              options={EDIT_RELATIONS.map((relation) => ({
                value: relation.value,
                label: relation.value,
                description: relation.hint,
              }))}
            />
            {cardTarget || isLateral(link.relation) ? (
              <span className="px-0.5 text-[var(--muted-foreground)]">{linkArrow(link)}</span>
            ) : (
              <LmSelect
                label={`Direction for ${link.name}`}
                value={link.direction === "in" ? "in" : "out"}
                onChange={(nextValue) =>
                  onChange(
                    links.map((other) =>
                      other.key === link.key
                        ? {
                            ...other,
                            // Sent as "out", not left out: Apply keeps the card's own direction for a link without one,
                            // so a Weaver's incoming link turned outgoing would stay incoming.
                            direction: nextValue as "out" | "in",
                          }
                        : other,
                    ),
                  )
                }
                className="mari-chrome-field h-6 rounded px-1 text-[0.6875rem]"
                options={LINK_DIRECTION_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: opt.label,
                  description: opt.description,
                }))}
              />
            )}
            {pickerTargets ? (
              <div className="min-w-[8rem] max-w-[14rem]">
                <LinkTargetPicker
                  value={linkRef}
                  targets={pickerTargets}
                  onChange={(nextRef) => {
                    const picked = pickerTargets.find((target) => target.ref === nextRef);
                    if (!picked) return;
                    const nextKey = picked.nodeType === "lore" ? picked.ref.slice(5) : picked.ref;
                    onChange(
                      links.map((other) =>
                        other.key === link.key
                          ? {
                              ...other,
                              key: nextKey,
                              name: picked.name,
                              ...(picked.nodeType !== "lore" ? { direction: undefined } : {}),
                            }
                          : other,
                      ),
                    );
                  }}
                  placeholder="Select target…"
                  fallbackClassName="mari-chrome-field h-6 w-full rounded px-1 text-[0.6875rem]"
                />
              </div>
            ) : (
              <span className="truncate font-medium">{link.name}</span>
            )}
            <button
              type="button"
              aria-label={`Leave out ${link.name}`}
              title="Leave out"
              onClick={() => onChange(links.filter((other) => other.key !== link.key))}
              className="shrink-0 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
            >
              <X size="0.7rem" />
            </button>
          </span>
        );
      })}
    </div>
  );
}

/** A pending field you can trim or reword; applied and dismissed cards show their value only. */
function FieldValue({
  field,
  value,
  editable,
  onChange,
  linkTargets,
  sourceRef,
  usedKeys,
}: {
  field: string;
  value: unknown;
  editable: boolean;
  onChange: (next: unknown) => void;
  linkTargets?: readonly LinkTargetOption[];
  sourceRef?: string;
  usedKeys?: ReadonlySet<string>;
}) {
  if (field === "fieldEdits") {
    const edits = normalizeFieldEdits(value);
    return (
      <div className="flex flex-wrap gap-1">
        {edits.map((edit) => (
          <Chip
            key={edit.field}
            label={edit.field}
            onRemove={editable ? () => onChange(edits.filter((other) => other.field !== edit.field)) : undefined}
          >
            {edit.field}:{" "}
            <span className={`text-[var(--muted-foreground)] ${edit.from === null ? "" : "line-through"}`}>
              {edit.from ?? "new line"}
            </span>{" "}
            → {edit.to}
          </Chip>
        ))}
      </div>
    );
  }
  if (editable && field === "content" && typeof value === "string") {
    return (
      <textarea
        aria-label={FIELD_LABEL[field] ?? field}
        rows={Math.min(
          14,
          Math.max(
            4,
            value.split("\n").reduce((sum, line) => sum + Math.ceil((line.length + 1) / 80), 1),
          ),
        )}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="mari-chrome-field w-full rounded p-2 text-base leading-relaxed md:text-xs"
      />
    );
  }
  if (editable && TEXT_FIELDS.has(field) && typeof value === "string") {
    return (
      <input
        aria-label={FIELD_LABEL[field] ?? field}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="mari-chrome-field h-7 w-full rounded px-2 text-xs"
      />
    );
  }
  if (editable && LIST_FIELDS.has(field) && Array.isArray(value)) {
    const items = value.filter((item): item is string => typeof item === "string");
    return (
      <div className="flex flex-wrap gap-1">
        {items.map((item) => (
          <Chip key={item} label={item} onRemove={() => onChange(items.filter((other) => other !== item))}>
            {item}
          </Chip>
        ))}
      </div>
    );
  }
  if ((field === "wholeWords" || field === "leftOut") && Array.isArray(value)) {
    const items = value as Array<{ id: string; name: string }>;
    return (
      <div className="flex flex-wrap gap-1">
        {items.map((item) => (
          <Chip
            key={item.id}
            label={item.name}
            onRemove={editable ? () => onChange(items.filter((other) => other.id !== item.id)) : undefined}
          >
            {item.name}
          </Chip>
        ))}
      </div>
    );
  }
  if (editable && field === "addLinks" && Array.isArray(value)) {
    return (
      <EditableLinkChips
        links={value as ReviewLink[]}
        onChange={(next) => onChange(next)}
        linkTargets={linkTargets}
        sourceRef={sourceRef}
        usedKeys={usedKeys}
      />
    );
  }
  return <div>{formatValue(value, field)}</div>;
}

function ProposalCard({
  draftCache,
  proposal,
  current,
  entriesById,
  lorebookName,
  linkTargets,
  busy,
  onDecide,
  onInspectNode,
}: {
  draftCache: ReviewDraftCache;
  proposal: LmProposal;
  current: LmEntryNode | null;
  /** Every loaded entry, to hide the ones already linked with this one: a pair holds one link. */
  entriesById: ReadonlyMap<string, LmEntryNode>;
  lorebookName: string;
  linkTargets: readonly LinkTargetOption[];
  busy: boolean;
  onDecide: (
    decision: "apply" | "dismiss" | "forbid",
    patch?: Record<string, unknown>,
    extraLinks?: ReviewLink[],
  ) => void;
  onInspectNode: (ref: string) => void;
}) {
  const isCreate = proposal.kind === "create_entry";
  const isBook = proposal.kind === "update_book";
  const pending = proposal.status === "pending";
  const duplicate = proposal.duplicateOfEntryId ? `lore:${proposal.duplicateOfEntryId}` : null;
  // The suggestion as you trimmed it; a field left out entirely is dropped from what Apply sends.
  const cached = draftCache.get(draftKey(proposal));
  const [draft, setDraft] = useState<Record<string, unknown>>(() => cached?.draft ?? { ...proposal.patch });
  const [dropped, setDropped] = useState<ReadonlySet<string>>(() => new Set(cached?.dropped ?? []));
  const [extraLinks, setExtraLinks] = useState<ReviewLink[]>(() => cached?.extraLinks ?? []);
  const [newLinkTarget, setNewLinkTarget] = useState("");
  const [newLinkRelation, setNewLinkRelation] = useState("ally_of");
  const [newLinkDirection, setNewLinkDirection] = useState<"out" | "in">("out");
  const edited = pending && (dropped.size > 0 || !sameJson(draft, proposal.patch));
  const hasExtras = pending && extraLinks.length > 0;
  useEffect(() => {
    if (edited || hasExtras) draftCache.set(draftKey(proposal), { draft, dropped: [...dropped], extraLinks });
    else draftCache.delete(draftKey(proposal));
  }, [draftCache, draft, dropped, extraLinks, edited, hasExtras, proposal]);
  const kept = Object.fromEntries(
    Object.entries(draft).filter(([field, value]) => {
      if (dropped.has(field) || isBlank(value)) return false;
      if (field === "replaceProse") {
        const hasFieldEdits =
          !dropped.has("fieldEdits") && Array.isArray(draft.fieldEdits) && draft.fieldEdits.length > 0;
        return hasFieldEdits;
      }
      return true;
    }),
  );
  const previousOf = (field: string): unknown => {
    if (proposal.before && field in proposal.before) return proposal.before[field];
    return current ? (current as unknown as Record<string, unknown>)[field] : undefined;
  };
  const shown = pending ? draft : proposal.patch;
  const shownEntries = Object.entries(shown).filter(([field]) => field !== "replaceProse");
  const draftLinks = Array.isArray(draft.addLinks) ? (draft.addLinks as ReviewLink[]) : [];
  // Keys as the pickers compare them: a lore entry by its bare id, a card or persona by its ref and by the id of the
  // entry that represents it. A gate the entry holds is not a link.
  const usedKeys = new Set<string>();
  const stubIdByRef = new Map<string, string>();
  for (const entry of entriesById.values())
    for (const entity of representedEntityRefs(entry.relationships)) stubIdByRef.set(entity.ref, entry.id);
  const markUsed = (key: string) => {
    const parsed = parseEntityRef(key);
    if (!parsed) return;
    usedKeys.add(parsed.kind === "lore" ? parsed.id : parsed.ref);
    const stubId = stubIdByRef.get(parsed.ref);
    if (stubId) usedKeys.add(stubId);
  };
  for (const link of [...draftLinks, ...extraLinks]) markUsed(link.key);
  for (const [key, raw] of Object.entries(current?.relationships ?? {}))
    if (parseRelationshipValue(raw).relation) markUsed(key);
  // An entry linked with this one either way, whichever of them stores it.
  if (current) for (const entry of entriesById.values()) if (pairLink(current, entry)) usedKeys.add(entry.id);
  const availableTargets = linkTargets.filter(
    (target) =>
      target.ref !== `lore:${proposal.targetEntryId}` &&
      !usedKeys.has(target.nodeType === "lore" ? target.ref.slice(5) : target.ref),
  );
  const handleAddReviewLink = () => {
    const picked = availableTargets.find((target) => target.ref === newLinkTarget);
    if (!picked) return;
    const key = picked.nodeType === "lore" ? picked.ref.slice(5) : picked.ref;
    const direction = picked.nodeType !== "lore" || isLateral(newLinkRelation) ? "out" : newLinkDirection;
    setExtraLinks((prev) => [
      ...prev,
      { key, relation: newLinkRelation, name: picked.name, ...(direction !== "out" ? { direction } : {}) },
    ]);
    setNewLinkTarget("");
  };

  return (
    <div className="space-y-1.5 rounded border border-[var(--border)] bg-[var(--background)]/40 px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate font-medium">{proposal.entryName || current?.name || "Untitled entry"}</span>
          <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
            {isCreate ? "New entry" : isBook ? "Lorebook" : "Update"} · {lorebookName}
          </span>
          <span className="text-[0.625rem] text-[var(--muted-foreground)]">
            {proposal.source === "scribe_weaver"
              ? Array.isArray(proposal.patch.addLinks) &&
                proposal.patch.addLinks.length > 0 &&
                Object.keys(proposal.patch).filter((key) => key !== "addLinks" && key !== "replaceProse").length === 0
                ? "Weaver"
                : Array.isArray(proposal.patch.addLinks) && proposal.patch.addLinks.length > 0
                  ? "Scribe & Weaver"
                  : "Scribe"
              : proposal.reread
                ? "Loresmith · read again"
                : "Loresmith"}
            {proposal.fill ? " · fill" : null}
          </span>
          {shown.replaceProse === true && !dropped.has("fieldEdits") ? (
            <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
              Converts prose to sheet
            </span>
          ) : null}
          {edited || hasExtras ? (
            <span className="text-[0.625rem] text-[var(--muted-foreground)]">· Edited</span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {!isCreate && proposal.targetEntryId ? (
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
          {edited || hasExtras ? (
            <button
              type="button"
              title="Undo your edits to this suggestion"
              aria-label="Reset this suggestion"
              onClick={() => {
                setDraft({ ...proposal.patch });
                setDropped(new Set());
                setExtraLinks([]);
              }}
              className="p-0.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
            >
              <RotateCcw size="0.8rem" />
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
              {proposal.source === "loresmith" && proposal.kind === "create_entry" && proposal.compendiumId ? (
                <button
                  type="button"
                  disabled={busy}
                  className="mari-chrome-control mari-chrome-control--small disabled:opacity-45"
                  title="Dismiss, and never suggest this name again in this Compendium"
                  onClick={() => onDecide("forbid")}
                >
                  Forbid
                </button>
              ) : null}
              <button
                type="button"
                disabled={
                  busy ||
                  (Object.keys(kept).length === 0 && extraLinks.length === 0) ||
                  (isCreate && typeof proposal.patch.content === "string" && !("content" in kept))
                }
                title={
                  Object.keys(kept).length === 0 && extraLinks.length === 0
                    ? "Nothing left to apply; dismiss it instead"
                    : undefined
                }
                className="mari-chrome-control mari-chrome-control--small disabled:opacity-45"
                onClick={() => onDecide("apply", edited ? kept : undefined, extraLinks)}
              >
                <Check aria-hidden="true" size="0.8rem" />
                Apply
              </button>
            </>
          ) : null}
        </div>
      </div>

      {proposal.reason ? <p className="text-[var(--muted-foreground)]">{proposal.reason}</p> : null}

      {duplicate ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5">
          <AlertTriangle size="0.8rem" className="shrink-0 text-amber-400" />
          <span>Possible duplicate of an existing entry.</span>
          <button type="button" className="underline" onClick={() => onInspectNode(duplicate)}>
            Show it
          </button>
        </div>
      ) : null}

      <dl className="space-y-1">
        {shownEntries.map(([field, next]) => {
          const previous = isCreate ? undefined : previousOf(field);
          const leftOut = pending && (dropped.has(field) || (Array.isArray(next) && next.length === 0));
          const editable =
            pending &&
            (TEXT_FIELDS.has(field) ||
              LIST_FIELDS.has(field) ||
              field === "content" ||
              field === "addLinks" ||
              field === "wholeWords" ||
              field === "fieldEdits");
          return (
            <div key={field} className="grid gap-0.5 border-t border-[var(--border)] pt-1 first:border-t-0 first:pt-0">
              <dt className="flex items-center justify-between gap-2 text-[0.625rem] font-medium text-[var(--muted-foreground)]">
                <span>
                  {FIELD_LABEL[field] ?? field}
                  {leftOut ? " · left out" : ""}
                </span>
                {pending && !leftOut && !(isCreate && field === "content") ? (
                  <button
                    type="button"
                    title="Leave this out of the change"
                    aria-label={`Leave out ${FIELD_LABEL[field] ?? field}`}
                    onClick={() => setDropped((value) => new Set([...value, field]))}
                    className="text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                  >
                    <X size="0.7rem" />
                  </button>
                ) : null}
              </dt>
              {leftOut ? null : (
                <dd className="space-y-0.5 whitespace-pre-wrap break-words">
                  {previous !== undefined && !isBlank(previous) && !Array.isArray(next) ? (
                    field === "name" && editable && typeof next === "string" ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="shrink-0 text-[var(--muted-foreground)] line-through">
                          {formatValue(previous)}
                        </span>
                        <span aria-hidden="true" className="shrink-0 text-[var(--muted-foreground)]">
                          →
                        </span>
                        <div className="min-w-[10rem] flex-1">
                          <FieldValue
                            field={field}
                            value={next}
                            editable={editable}
                            onChange={(value) => setDraft((draftValue) => ({ ...draftValue, [field]: value }))}
                            linkTargets={linkTargets}
                            sourceRef={proposal.targetEntryId ? `lore:${proposal.targetEntryId}` : undefined}
                            usedKeys={usedKeys}
                          />
                        </div>
                      </div>
                    ) : (
                      <div className="contents">
                        {field === "content" && typeof previous === "string" ? (
                          <details className="text-[var(--muted-foreground)]">
                            <summary className="cursor-pointer">{pending ? "Current text" : "Text before"}</summary>
                            <div>{previous}</div>
                          </details>
                        ) : (
                          <div className="text-[var(--muted-foreground)] line-through">{formatValue(previous)}</div>
                        )}
                        <FieldValue
                          field={field}
                          value={next}
                          editable={editable}
                          onChange={(value) => setDraft((draftValue) => ({ ...draftValue, [field]: value }))}
                          linkTargets={linkTargets}
                          sourceRef={proposal.targetEntryId ? `lore:${proposal.targetEntryId}` : undefined}
                          usedKeys={usedKeys}
                        />
                      </div>
                    )
                  ) : (
                    <FieldValue
                      field={field}
                      value={next}
                      editable={editable}
                      onChange={(value) => setDraft((draftValue) => ({ ...draftValue, [field]: value }))}
                      linkTargets={linkTargets}
                      sourceRef={proposal.targetEntryId ? `lore:${proposal.targetEntryId}` : undefined}
                      usedKeys={usedKeys}
                    />
                  )}
                </dd>
              )}
            </div>
          );
        })}
      </dl>

      {pending && !isCreate && !isBook && extraLinks.length > 0 ? (
        <div className="space-y-1 border-t border-[var(--border)] pt-1">
          <div className="text-[0.625rem] font-medium text-[var(--muted-foreground)]">Added ID links</div>
          <EditableLinkChips
            links={extraLinks}
            onChange={setExtraLinks}
            linkTargets={linkTargets}
            sourceRef={proposal.targetEntryId ? `lore:${proposal.targetEntryId}` : undefined}
            usedKeys={usedKeys}
          />
        </div>
      ) : null}

      {pending && !isCreate && !isBook && availableTargets.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border)] pt-1.5">
          <div className="w-full max-w-[16rem] min-w-[10rem]">
            <LinkTargetPicker
              value={newLinkTarget}
              targets={availableTargets}
              onChange={(nextRef) => setNewLinkTarget(nextRef)}
              placeholder="Add ID link…"
              fallbackClassName="mari-chrome-field h-7 w-full rounded px-1.5 text-xs"
            />
          </div>
          <LmSelect
            label="New link relation"
            value={newLinkRelation}
            onChange={setNewLinkRelation}
            className="mari-chrome-field h-7 rounded px-1.5 text-xs"
            options={EDIT_RELATIONS.map((relation) => ({
              value: relation.value,
              label: relation.value,
              description: relation.hint,
            }))}
          />
          {isLateral(newLinkRelation) ? null : (
            <LmSelect
              label="New link direction"
              value={newLinkDirection}
              onChange={(nextValue) => setNewLinkDirection(nextValue as "out" | "in")}
              className="mari-chrome-field h-7 rounded px-1.5 text-xs"
              options={LINK_DIRECTION_OPTIONS.map((opt) => ({
                value: opt.value,
                label: opt.label,
                description: opt.description,
              }))}
            />
          )}
          <button
            type="button"
            disabled={!newLinkTarget}
            onClick={handleAddReviewLink}
            className="mari-chrome-control mari-chrome-control--small disabled:opacity-45"
          >
            <Plus size="0.75rem" />
            Add link
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Suggested lorebook changes from Loresmith and Scribe & Weaver (Tidy entries).
 * Precedent: Long-Term Memory's Review queue (approve / dismiss per item), drawn with this package's Simulate cards.
 */
/** Tidy entries: one Scribe & Weaver batch over the open Compendium. Precedent: Activity's Loresmith Run now. */
function TidyEntries({ compendium }: { compendium: LmCompendium }) {
  const queryClient = useQueryClient();
  const pendingQuery = useQuery({
    queryKey: lmQueryKeys.scribePending(compendium.id),
    queryFn: () => fetchScribePending(compendium.id),
  });
  const runsQuery = useQuery({ queryKey: lmQueryKeys.scribeRuns, queryFn: fetchScribeRuns });
  const [running, setRunning] = useState<"tidy" | "redo" | "force" | null>(null);
  const [stopping, setStopping] = useState(false);
  // State lags a same-tick double click; the ref doesn't. stopAsked catches a Stop during Re-tidy all's reset.
  const busy = useRef(false);
  const stopAsked = useRef(false);
  const compact = useCompactViewport();
  const tapStyle = compact ? { minHeight: 44 } : undefined;
  const remaining = pendingQuery.data;
  const stop = async () => {
    stopAsked.current = true;
    setStopping(true);
    try {
      await stopScribeApi(compendium.id);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not stop Scribe & Weaver");
    } finally {
      setStopping(false);
    }
  };
  // Redo asks again about the newest finished batch.
  const lastBatch = (runsQuery.data ?? []).find(
    (record) =>
      !record.tool &&
      record.compendiumId === compendium.id &&
      record.status === "done" &&
      (record.entryIds?.length ?? 0) > 0,
  );
  const run = async (kind: "tidy" | "redo" | "force") => {
    if (busy.current) return;
    busy.current = true;
    stopAsked.current = false;
    try {
      if (kind === "force") {
        const confirmed = await confirmWithHostOrBrowser({
          title: "Re-tidy all",
          message: `Mark every entry in ${compendium.name} as untidied and tidy the first batch now? Applied edits stay. This batch replaces its entries' waiting suggestions; after that, Tidy entries skips an entry while a suggestion for it waits in Review.`,
          confirmLabel: "Re-tidy all",
        });
        if (!confirmed) return;
        setRunning(kind);
        await resetScribeApi(compendium.id);
        if (stopAsked.current) {
          toast("Stopped. Every entry is untidied again; nothing was tidied yet.");
          return;
        }
      } else {
        setRunning(kind);
      }
      const outcome: { status: string; run: LmScribeRunRecord | null; detail?: string | null } =
        kind === "redo"
          ? await redoScribeApi(compendium.id)
          : await runScribeApi(compendium.id, kind === "force" ? { force: true } : undefined);
      const record = outcome.run;
      if (outcome.status === "stopped") {
        toast(outcome.detail ?? "Stopped");
      } else if (record?.status === "done") {
        const entries = `${record.entryCount} ${record.entryCount === 1 ? "entry" : "entries"}`;
        const made = `${record.proposals} ${record.proposals === 1 ? "suggestion" : "suggestions"}`;
        toast.success(`Looked at ${entries}: ${made}`, record.detail ? { description: record.detail } : undefined);
      } else if (record?.status === "nothing_to_do" || outcome.status === "nothing_to_do") {
        toast(record?.detail ?? outcome.detail ?? "Every entry is tidied");
      } else {
        toast.error(record?.detail ?? "Scribe & Weaver could not run");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Scribe & Weaver could not run");
    } finally {
      busy.current = false;
      setRunning(null);
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.scribePending(compendium.id) });
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.scribeRuns });
    }
  };
  const remainingText =
    remaining === undefined
      ? compendium.name
      : remaining === 0
        ? "Every entry in " + compendium.name + " is tidied"
        : remaining + (remaining === 1 ? " entry" : " entries") + " to tidy in " + compendium.name;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <button
        type="button"
        disabled={running !== null}
        onClick={() => void run("tidy")}
        title="Runs Scribe for entry edits, plus Weaver for links when candidate targets exist (1–2 model calls)."
        className="mari-chrome-control mari-chrome-control--small inline-flex items-center gap-1 disabled:opacity-45"
        style={tapStyle}
      >
        {running === "tidy" ? <Loader2 size="0.75rem" className="animate-spin" /> : <Sparkles size="0.75rem" />}
        Tidy entries
      </button>
      {lastBatch ? (
        <button
          type="button"
          disabled={running !== null}
          onClick={() => void run("redo")}
          title="When the model had a hiccup: dismisses the last batch's waiting suggestions and runs Scribe & Weaver again on its entries (1–2 model calls). Applied ones stay."
          className="mari-chrome-control mari-chrome-control--small inline-flex items-center gap-1 disabled:opacity-45"
          style={tapStyle}
        >
          {running === "redo" ? <Loader2 size="0.75rem" className="animate-spin" /> : <Redo2 size="0.75rem" />}
          Redo last batch
        </button>
      ) : null}
      <button
        type="button"
        disabled={running !== null}
        onClick={() => void run("force")}
        title="Marks every entry as untidied and tidies a fresh first batch (1–2 model calls). Applied edits stay."
        className="mari-chrome-control mari-chrome-control--small inline-flex items-center gap-1 disabled:opacity-45"
        style={tapStyle}
      >
        {running === "force" ? <Loader2 size="0.75rem" className="animate-spin" /> : <RotateCcw size="0.75rem" />}
        Re-tidy all
      </button>
      {running !== null ? (
        <button
          type="button"
          disabled={stopping}
          onClick={() => void stop()}
          className="mari-chrome-control mari-chrome-control--small inline-flex items-center gap-1 disabled:opacity-45"
          style={tapStyle}
        >
          <X size="0.75rem" />
          {stopping ? "Stopping…" : "Stop"}
        </button>
      ) : null}
      <span className="text-[0.6875rem] text-[var(--muted-foreground)]">{remainingText}</span>
    </div>
  );
}

export function ReviewPanel({ payload, compendium, onInspectNode, draftCache: providedDraftCache }: ReviewPanelProps) {
  const localDraftCache = useRef<ReviewDraftCache>(new Map());
  const draftCache = providedDraftCache ?? localDraftCache.current;
  const compact = useCompactViewport();
  const fillRef = useFillHeight<HTMLDivElement>({ enabled: !compact });
  const queryClient = useQueryClient();
  const [chosenTab, setTab] = useState<ReviewTab>("pending");
  // Forbidden names belong to a Compendium; the library view has none.
  const tabs = (Object.keys(TAB_LABEL) as ReviewTab[]).filter((value) => value !== "forbidden" || compendium);
  const tab: ReviewTab = tabs.includes(chosenTab) ? chosenTab : "pending";
  // Forbidden lists names, not suggestions: no suggestion list is fetched on it.
  const status: LmProposalStatus = tab === "forbidden" ? "dismissed" : tab;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [applyingAll, setApplyingAll] = useState(false);
  const [dismissingAll, setDismissingAll] = useState(false);
  // Polls like Activity: a Scribe & Weaver run after a Loresmith Apply lands here without leaving and coming back.
  const proposalsQuery = useQuery({
    queryKey: lmQueryKeys.proposals(status),
    queryFn: () => fetchProposals(status),
    refetchInterval: 15_000,
    enabled: tab !== "forbidden",
  });

  const entriesById = useMemo(() => {
    const map = new Map<string, LmEntryNode>();
    for (const node of payload?.nodes ?? []) if (node.nodeType === "lore") map.set(node.id, node);
    return map;
  }, [payload]);
  const bookNames = useMemo(() => new Map((payload?.lorebooks ?? []).map((book) => [book.id, book.name])), [payload]);
  const linkTargets = useMemo<LinkTargetOption[]>(() => {
    const options: LinkTargetOption[] = [];
    for (const node of payload?.nodes ?? []) {
      if (node.nodeType !== "lore") continue;
      const isCardLinked = representedCardIds(node.relationships).length > 0;
      const isPersonaLinked = representedPersonaIds(node.relationships).length > 0;
      const lorebookName = isCardLinked
        ? `Card linked entry · ${node.lorebookName}`
        : isPersonaLinked
          ? `Persona linked entry · ${node.lorebookName}`
          : node.lorebookName;
      const group = isCardLinked ? "Character Cards" : isPersonaLinked ? "Personas" : tagGroupLabel(node.tag);
      options.push({ ref: node.ref, name: node.name, nodeType: "lore", lorebookName, group });
    }
    return options.sort((a, b) => a.name.localeCompare(b.name));
  }, [payload]);

  const applyOneProposal = async (
    proposal: LmProposal,
    patch: Record<string, unknown> | undefined,
    extraLinks: readonly ReviewLink[] | undefined,
  ) => {
    await decideProposalApi(proposal.id, "apply", patch, proposal.revision, extraLinks);
  };

  const decide = async (
    proposal: LmProposal,
    decision: "apply" | "dismiss" | "forbid",
    patch?: Record<string, unknown>,
    extraLinks?: readonly ReviewLink[],
  ) => {
    setBusyId(proposal.id);
    try {
      if (decision === "apply") {
        await applyOneProposal(proposal, patch, extraLinks);
      } else if (decision === "forbid") {
        await forbidProposal(proposal.id);
      } else {
        await decideProposalApi(proposal.id, decision);
      }
      draftCache.delete(draftKey(proposal));
      toast.success(
        decision === "apply" ? "Change applied" : decision === "forbid" ? "Name forbidden" : "Suggestion dismissed",
      );
      await queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-pending"] }),
        queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-untidied"] }),
      ]);
      if (decision === "apply") await queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
      if (decision === "forbid" && proposal.compendiumId)
        await queryClient.invalidateQueries({ queryKey: lmQueryKeys.forbidden(proposal.compendiumId) });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the suggestion");
      // A suggestion that changed meanwhile shows its new version (the card's draft starts over).
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
    } finally {
      setBusyId(null);
    }
  };

  const proposals = proposalsQuery.data ?? [];

  const handleApplyAll = async () => {
    if (applyingAll || dismissingAll || proposals.length === 0) return;
    const ok = await confirmWithHostOrBrowser({
      title: `Apply all ${proposals.length} pending suggestions?`,
      message: `This will apply all ${proposals.length} pending suggestions using any edits you made in Review.`,
      confirmLabel: "Apply all",
    });
    if (!ok) return;
    setApplyingAll(true);
    let applied = 0;
    let failed = 0;
    try {
      for (const proposal of proposals) {
        const cached = draftCache.get(draftKey(proposal));
        const edited = cached && (cached.dropped.length > 0 || !sameJson(cached.draft, proposal.patch));
        const kept = edited
          ? Object.fromEntries(
              Object.entries(cached.draft).filter(
                ([field, value]) => !cached.dropped.includes(field) && !isBlank(value),
              ),
            )
          : undefined;
        try {
          await applyOneProposal(proposal, kept, cached?.extraLinks);
          draftCache.delete(draftKey(proposal));
          applied += 1;
        } catch {
          failed += 1;
        }
      }
      if (applied > 0) {
        toast.success(
          failed > 0
            ? `Applied ${applied} of ${proposals.length} suggestions (${failed} failed)`
            : `Applied all ${applied} suggestions`,
        );
      } else {
        toast.error("Could not apply pending suggestions");
      }
    } finally {
      setApplyingAll(false);
      await queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-pending"] }),
        queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-untidied"] }),
      ]);
      if (applied > 0) await queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
    }
  };

  const handleDismissAll = async () => {
    if (applyingAll || dismissingAll || proposals.length === 0) return;
    const ok = await confirmWithHostOrBrowser({
      title: `Dismiss all ${proposals.length} pending suggestions?`,
      message: `This will dismiss all ${proposals.length} pending suggestions without applying any changes.`,
      confirmLabel: "Dismiss all",
    });
    if (!ok) return;
    setDismissingAll(true);
    let dismissed = 0;
    let failed = 0;
    try {
      for (const proposal of proposals) {
        try {
          await decideProposalApi(proposal.id, "dismiss");
          draftCache.delete(draftKey(proposal));
          dismissed += 1;
        } catch {
          failed += 1;
        }
      }
      if (dismissed > 0) {
        toast.success(
          failed > 0
            ? `Dismissed ${dismissed} of ${proposals.length} suggestions (${failed} failed)`
            : `Dismissed all ${dismissed} suggestions`,
        );
      } else {
        toast.error("Could not dismiss pending suggestions");
      }
    } finally {
      setDismissingAll(false);
      await queryClient.invalidateQueries({ queryKey: lmQueryKeys.proposalsRoot });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-pending"] }),
        queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-untidied"] }),
      ]);
    }
  };

  return (
    <div className="space-y-3 pr-1" ref={fillRef} style={compact ? undefined : { overflowY: "auto" }}>
      {compendium ? <TidyEntries key={compendium.id} compendium={compendium} /> : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex w-fit items-center gap-1 rounded-lg border border-[var(--border)] p-0.5">
          {tabs.map((value) => (
            <button
              key={value}
              type="button"
              className="mari-chrome-control mari-chrome-control--small"
              aria-pressed={tab === value}
              onClick={() => setTab(value)}
            >
              {TAB_LABEL[value]}
            </button>
          ))}
        </div>
        {tab === "pending" && proposals.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={applyingAll || dismissingAll || busyId !== null}
              onClick={() => void handleDismissAll()}
              className="mari-chrome-control mari-chrome-control--small disabled:opacity-45"
            >
              {dismissingAll ? <Loader2 size="0.8rem" className="animate-spin" /> : <X size="0.8rem" />}
              Dismiss all ({proposals.length})
            </button>
            <button
              type="button"
              disabled={applyingAll || dismissingAll || busyId !== null}
              onClick={() => void handleApplyAll()}
              className="mari-chrome-control mari-chrome-control--small disabled:opacity-45"
            >
              {applyingAll ? <Loader2 size="0.8rem" className="animate-spin" /> : <CheckCheck size="0.8rem" />}
              Apply all ({proposals.length})
            </button>
          </div>
        ) : null}
      </div>

      {tab === "forbidden" && compendium ? (
        <ForbiddenNames compendiumId={compendium.id} />
      ) : proposalsQuery.error ? (
        <div role="alert" className="rounded-lg border border-[var(--destructive)]/40 p-4 text-sm">
          {proposalsQuery.error instanceof Error ? proposalsQuery.error.message : "Could not load suggestions"}
        </div>
      ) : proposalsQuery.isLoading ? null : proposals.length === 0 ? (
        <div className="rounded border border-[var(--border)] p-4 text-xs text-[var(--muted-foreground)]">
          {status === "pending"
            ? "Nothing to review. Loresmith's suggestions from your chats and Scribe & Weaver's from Tidy entries wait here until you apply or dismiss them."
            : status === "applied"
              ? "No applied suggestions yet."
              : status === "undone"
                ? "No undone suggestions yet."
                : "No dismissed suggestions."}
        </div>
      ) : (
        <div className="space-y-1.5">
          {proposals.map((proposal) =>
            proposal.kind === "change_links" ? (
              <LinkChangeCard
                key={`${proposal.id}:${proposal.revision}`}
                proposal={proposal}
                lorebookName={bookNames.get(proposal.lorebookId) ?? "Lorebook"}
                busy={applyingAll || dismissingAll || busyId !== null}
                pickedPull={draftCache.get(draftKey(proposal))?.draft.pull === "pin" ? "pin" : null}
                onPickPull={(pull) => {
                  // Kept like a trimmed card, so Apply all sends it too.
                  if (pull === "pin")
                    draftCache.set(draftKey(proposal), { draft: { pull }, dropped: [], extraLinks: [] });
                  else draftCache.delete(draftKey(proposal));
                }}
                onDecide={(decision, patch) => void decide(proposal, decision, patch)}
                onInspectNode={onInspectNode}
              />
            ) : (
              <ProposalCard
                draftCache={draftCache}
                key={`${proposal.id}:${proposal.revision}`}
                proposal={proposal}
                current={proposal.targetEntryId ? (entriesById.get(proposal.targetEntryId) ?? null) : null}
                entriesById={entriesById}
                lorebookName={bookNames.get(proposal.lorebookId) ?? "Lorebook"}
                linkTargets={linkTargets}
                busy={applyingAll || dismissingAll || busyId !== null}
                onDecide={(decision, patch, extraLinks) => void decide(proposal, decision, patch, extraLinks)}
                onInspectNode={onInspectNode}
              />
            ),
          )}
        </div>
      )}
    </div>
  );
}
