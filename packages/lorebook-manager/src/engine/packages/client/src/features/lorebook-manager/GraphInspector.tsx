import {
  computeEditedLinkUpdates,
  computeFlippedLinkUpdates,
  computeRemovedLinkUpdates,
  findRawRelationshipKey,
  isLateralRelation,
  lateralPull,
  linkNeedsSide,
  pairLinkError,
  pullChoices,
  pullFor,
  withAddedLink,
  withNeedsMode,
  type LinkCopy,
  type NeedsSide,
} from "./link-edit-helpers";
import { LmHelp } from "./LmHelp";
import { buildUnifiedMentionGroups } from "./inspector-mentions";
import { parseCommaSeparatedList } from "./entry-utils";
import { LinkedEntryModal } from "./LinkedEntryModal";
import { LmSelect } from "./LmSelect";
import { NodeToolsPanel } from "./NodeToolsPanel";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Focus,
  Link2,
  Maximize2,
  Minimize2,
  Move,
  PanelRight,
  Pencil,
  Trash2,
  X,
} from "lucide-react";
import {
  entryNeedsGates,
  formatRelationshipValue,
  pairLink,
  parseRelationshipValue,
  parseEntityRef,
  representedCardIds,
  representedEntityRefs,
  representedPersonaIds,
  toRelationshipKey,
  type LmLinkPull,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import type {
  LmEntryNode,
  LmCompendium,
  LmEntityNode,
  LmGraphEdge,
  LmGraphNode,
  LmGraphPayload,
  LmPlacementGroupConfig,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  LM_RELATION_VALUES,
  relationBucket,
} from "../../../../shared/src/features/agents/lorebook-manager/relations.js";
import type { LmEntryPatch } from "./api";
import { LinkTargetPicker, RelationPicker, type LinkTargetOption } from "./pickers";
import { CUSTOM_TAG_VALUE, findTagOption, sameTag, tagGroupLabel, tagOptions } from "./tag-options";

export const RELATION_PRESETS = LM_RELATION_VALUES;

const SECTION_AUTO_COLLAPSE = 6;

/** Which entry stores a new directed link. A lateral has no direction and is stored once, on this entry. */
type PromoteDirection = "outgoing" | "incoming";

const PULL_LABEL = { weak: "Weak", default: "Default", pin: "Pin" } as const;

/** What the pull choices do, by bucket (R1, `relations.ts` linkPolicy). */
function pullHelp(relation: string): string {
  return relationBucket(relation) === "hierarchical"
    ? "Default: when the entry that stores this link comes up, the entry it points at comes in too (Lighthouse → North Harbor brings the harbor). Weak: neither pulls the other in; each only gets easier to find and is listed as a summary line under the other. Pin: pulls both ways."
    : relationBucket(relation) === "uses"
      ? "Default: when the user comes up, the ability only gets easier to find. Pin: the user brings the ability in."
      : "Default: neither pulls the other in; each gets easier to find and is listed as a summary line under the other. Pin: each brings the other in.";
}

function renderPullBadge(pull: LmLinkPull | null) {
  if (!pull) return null;
  return (
    <span
      className="ml-1 rounded border border-[var(--border)] px-1 text-[0.6rem] text-[var(--muted-foreground)]"
      title={pull === "pin" ? "Pinned: pulls both ways" : "Weak: never pulls, listed both ways"}
    >
      {PULL_LABEL[pull]}
    </span>
  );
}

/** Two entries whose gates need each other: neither can come up. */
const DEADLOCK_BADGE = (
  <span
    className="ml-1 rounded border border-amber-500/50 px-1 text-[0.6rem] text-orange-500"
    title="Each entry needs the other, so neither can come up. Edit to pick one direction."
  >
    both need ⚠
  </span>
);

function nodeSnippet(node: LmGraphNode | undefined): string {
  if (!node) return "";
  const raw = (node.description || (node.nodeType === "lore" ? node.content : "")).replace(/\s+/g, " ").trim();
  return raw.length > 220 ? `${raw.slice(0, 219)}…` : raw;
}

function CollapsibleSection({
  title,
  count,
  open,
  onToggle,
  children,
}: {
  title: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  children: ReactNode | (() => ReactNode);
}) {
  if (count === 0) return null;
  return (
    <div className="space-y-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center justify-between rounded px-1 py-0.5 text-[0.6875rem] font-medium text-[var(--muted-foreground)] hover:bg-[var(--accent)]/30 hover:text-[var(--foreground)]"
      >
        <span className="flex items-center gap-1">
          {open ? <ChevronDown size="0.75rem" /> : <ChevronRight size="0.75rem" />}
          <span>{title}</span>
        </span>
        <span>{count}</span>
      </button>
      {open ? (
        <div className="flex flex-col gap-1">{typeof children === "function" ? children() : children}</div>
      ) : null}
    </div>
  );
}

type EditingLinkState = {
  ownerRef: string;
  section: "lateral" | "outgoing" | "incoming";
  /** The entry that stores the opened link (for a lateral stored on both, this entry's copy). */
  sourceRef: string;
  targetRef: string;
  relation: string;
  /** Relation when editing started: a lateral's other copy is found by it. */
  initialRelation: string;
  needsSide: NeedsSide;
  initialNeedsSide: NeedsSide;
  pull: LmLinkPull | null;
  /** The key holding a lateral's other copy on the target, when there is one. */
  reverseKey: string | null;
};

export interface GraphInspectorProps {
  compendium?: LmCompendium | null;
  onLorebooksChanged?: () => Promise<void>;
  activeNode: LmGraphNode;
  nodeColour: string;
  familyLabel: string;
  payload: LmGraphPayload;
  allNodesByRef: ReadonlyMap<string, LmGraphNode>;
  canvasWrap: HTMLDivElement | null;
  floating: boolean;
  onToggleFloating: () => void;
  canGoBack: boolean;
  canGoForward: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  onFocusHere: (ref: string) => void;
  onNavigate: (ref: string | null) => void;
  onOpenReader: (node: LmGraphNode, mode: "read" | "edit") => void;
  onOpenLorebook?: (lorebookId: string, entryId?: string) => void;
  onOpenCharacter?: (characterId: string) => void;
  onOpenPersona?: (personaId: string) => void;
  onToggleCollapseLorebook: (lorebookId: string) => void;
  savingRefs: ReadonlySet<string>;
  /** Resolves `true` only when every update was saved. */
  onSaveRelationships: (entry: LmEntryNode, nextRelationships: Record<string, string>) => Promise<boolean>;
  /** Resolves `true` only when every update was saved. */
  onBatchSaveRelationships: (
    updates: Array<{ entry: LmEntryNode; relationships: Record<string, string> }>,
  ) => Promise<boolean>;
  onUpdateEntry: (entry: LmEntryNode, patch: LmEntryPatch) => Promise<void>;
  /** The Compendium's categories, for the tag pickers' custom choices. */
  placementGroups?: readonly LmPlacementGroupConfig[];
}

export function GraphInspector({
  compendium,
  onLorebooksChanged,
  activeNode,
  nodeColour,
  familyLabel,
  payload,
  allNodesByRef,
  canvasWrap,
  floating,
  onToggleFloating,
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward,
  onFocusHere,
  onNavigate,
  onOpenReader,
  onOpenLorebook,
  onOpenCharacter,
  onOpenPersona,
  onToggleCollapseLorebook,
  savingRefs,
  onSaveRelationships,
  onBatchSaveRelationships,
  onUpdateEntry,
  placementGroups,
}: GraphInspectorProps) {
  const [stubCard, setStubCard] = useState<LmEntityNode | null>(null);
  const stubByEntityRef = useMemo(() => {
    const map = new Map<string, LmEntryNode>();
    const scopeBookIds = compendium ? new Set(compendium.lorebookIds) : null;
    for (const node of payload.nodes) {
      if (node.nodeType !== "lore") continue;
      if (scopeBookIds && !scopeBookIds.has(node.lorebookId)) continue;
      for (const entityRef of representedEntityRefs(node.relationships)) {
        if (!map.has(entityRef.ref)) map.set(entityRef.ref, node);
      }
    }
    if (scopeBookIds) {
      for (const node of payload.nodes) {
        if (node.nodeType !== "lore") continue;
        for (const entityRef of representedEntityRefs(node.relationships)) {
          if (!map.has(entityRef.ref)) map.set(entityRef.ref, node);
        }
      }
    }
    return map;
  }, [compendium, payload.nodes]);
  const cardStub = useMemo<LmEntryNode | null>(() => {
    if (activeNode.nodeType !== "character" && activeNode.nodeType !== "persona") return null;
    return stubByEntityRef.get(activeNode.ref) ?? null;
  }, [activeNode, stubByEntityRef]);
  const effectiveOwner: LmEntryNode | null = activeNode.nodeType === "lore" ? activeNode : cardStub;
  const canCreateStub =
    Boolean(compendium) &&
    payload.lorebooks.some((book) => compendium!.lorebookIds.includes(book.id)) &&
    (activeNode.nodeType === "character" || activeNode.nodeType === "persona") &&
    !cardStub;
  const cardRef = useRef<HTMLElement>(null);
  const dragCard = useRef<{ pointerId: number; offsetX: number; offsetY: number } | null>(null);
  const [floatPos, setFloatPos] = useState<{ x: number; y: number } | null>(null);
  const [linkRelation, setLinkRelation] = useState<string>("related_to");
  const [linkDirection, setLinkDirection] = useState<PromoteDirection>("outgoing");
  const [addTargetRef, setAddTargetRef] = useState<string>("");
  const [bindStubEntryRef, setBindStubEntryRef] = useState<string>("");
  const [editingLink, setEditingLink] = useState<EditingLinkState | null>(null);
  /** The pull setting a new link gets (Add ID link, Promote); a relation that can't hold it saves Default. */
  const [addPull, setAddPull] = useState<LmLinkPull | null>(null);
  const [sectionOpenOverrides, setSectionOpenOverrides] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setAddTargetRef("");
    setBindStubEntryRef("");
    setEditingLink(null);
    setAddPull(null);
    if ((activeNode.nodeType === "character" || activeNode.nodeType === "persona") && !cardStub) {
      setLinkDirection("incoming");
    } else {
      setLinkDirection("outgoing");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeNode.ref, activeNode.nodeType, cardStub?.ref]);

  const explicitGroups = useMemo(() => {
    const outItems: Array<{ key: string; targetRef: string; targetName: string; relation: string }> = [];
    if (effectiveOwner) {
      for (const [key, relation] of Object.entries(effectiveOwner.relationships)) {
        const parsed = parseEntityRef(key);
        if (!parsed) continue;
        if (
          activeNode.nodeType !== "lore" &&
          parsed.ref === activeNode.ref &&
          parseRelationshipValue(relation).relation === "represents"
        ) {
          continue;
        }
        outItems.push({
          key,
          targetRef: parsed.ref,
          targetName: allNodesByRef.get(parsed.ref)?.name ?? key,
          relation,
        });
      }
    }

    const inTargetRef = effectiveOwner ? effectiveOwner.ref : activeNode.ref;
    const inBySource = new Map<string, { edge: LmGraphEdge; targetRef: string }>();
    for (const edge of payload.explicitEdges) {
      if (edge.targetRef === inTargetRef && edge.sourceRef !== effectiveOwner?.ref) {
        inBySource.set(edge.sourceRef, { edge, targetRef: inTargetRef });
      }
    }
    const entityRefs = new Set(
      activeNode.nodeType === "lore"
        ? representedEntityRefs(activeNode.relationships).map((entity) => entity.ref)
        : [activeNode.ref],
    );
    if (effectiveOwner) {
      for (const edge of payload.explicitEdges) {
        if (
          entityRefs.has(edge.targetRef) &&
          edge.sourceRef !== effectiveOwner.ref &&
          edge.relation.trim().toLowerCase() !== "represents" &&
          !inBySource.has(edge.sourceRef)
        ) {
          inBySource.set(edge.sourceRef, { edge, targetRef: edge.targetRef });
        }
      }
    }

    // A lateral has no direction: one row per neighbour and relation, whichever entry stores it, and a copy stored on
    // each entry shows once. Every other relation keeps its arrow, so a pair can show a row each way (leads one way,
    // member_of back).
    const lateral: Array<{
      otherRef: string;
      otherName: string;
      relation: string;
      /** This entry's copy. */
      outKey: string | null;
      outRaw: string | null;
      /** The other entry's copy, and the ref its key points at (this entry, or its card). */
      inEntry: LmEntryNode | null;
      inKey: string | null;
      inRaw: string | null;
      inTargetRef: string;
    }> = [];
    const outgoing: typeof outItems = [];
    const matchedIncoming = new Set<string>();
    const ownerRef = effectiveOwner?.ref ?? activeNode.ref;

    for (const item of outItems) {
      const relation = parseRelationshipValue(item.relation).relation;
      if (!relation || !isLateralRelation(relation)) {
        outgoing.push(item);
        continue;
      }
      const rev = inBySource.get(item.targetRef);
      const other = allNodesByRef.get(item.targetRef);
      const otherEntry = other?.nodeType === "lore" ? other : null;
      const inKey = rev && otherEntry ? findRawRelationshipKey(otherEntry, rev.targetRef) : null;
      const inRaw = otherEntry && inKey ? otherEntry.relationships[inKey]! : null;
      const copy = inRaw !== null && parseRelationshipValue(inRaw).relation === relation;
      if (copy) matchedIncoming.add(item.targetRef);
      lateral.push({
        otherRef: item.targetRef,
        otherName: item.targetName,
        relation,
        outKey: item.key,
        outRaw: item.relation,
        inEntry: copy ? otherEntry : null,
        inKey: copy ? inKey : null,
        inRaw: copy ? inRaw : null,
        inTargetRef: rev?.targetRef ?? ownerRef,
      });
    }

    const incoming: Array<{
      sourceRef: string;
      sourceName: string;
      targetRef: string;
      relation: string;
      sourceEntry: LmEntryNode | null;
      keyOnSource: string;
    }> = [];
    for (const [sourceRef, { edge, targetRef }] of inBySource) {
      if (matchedIncoming.has(sourceRef)) continue;
      const sourceNode = allNodesByRef.get(sourceRef);
      const sourceEntry = sourceNode?.nodeType === "lore" ? sourceNode : null;
      const keyOnSource = findRawRelationshipKey(sourceEntry, targetRef) ?? toRelationshipKey(targetRef);
      const raw = sourceEntry?.relationships[findRawRelationshipKey(sourceEntry, targetRef) ?? ""] ?? edge.relation;
      const relation = parseRelationshipValue(raw).relation;
      if (sourceEntry && relation && isLateralRelation(relation)) {
        lateral.push({
          otherRef: sourceRef,
          otherName: sourceNode?.name ?? sourceRef,
          relation,
          outKey: null,
          outRaw: null,
          inEntry: sourceEntry,
          inKey: keyOnSource,
          inRaw: raw,
          inTargetRef: targetRef,
        });
        continue;
      }
      incoming.push({
        sourceRef,
        sourceName: sourceNode?.name ?? sourceRef,
        targetRef,
        relation: raw,
        sourceEntry,
        keyOnSource,
      });
    }

    return { lateral, outgoing, incoming };
  }, [activeNode, allNodesByRef, effectiveOwner, payload.explicitEdges]);

  const mentionGroups = useMemo(
    () =>
      buildUnifiedMentionGroups({
        activeNode,
        cardStub,
        stubByEntityRef,
        allNodesByRef,
        explicitGroups,
        mentionEdges: payload.mentionEdges,
      }),
    [activeNode, cardStub, stubByEntityRef, allNodesByRef, explicitGroups, payload.mentionEdges],
  );

  const linkedEntitiesForBook = useMemo(() => {
    if (activeNode.nodeType !== "lorebook") return [];
    const summary = payload.lorebooks.find((book) => book.id === activeNode.id);
    if (!summary) return [];
    const refs = [
      ...summary.characterIds.map((id) => `char:${id}`),
      ...summary.personaIds.map((id) => `persona:${id}`),
    ];
    return refs.map((ref) => allNodesByRef.get(ref)).filter((node): node is LmGraphNode => Boolean(node));
  }, [activeNode, payload.lorebooks, allNodesByRef]);

  const loadedBookCount = useMemo(() => payload.lorebooks.filter((book) => book.loaded).length, [payload.lorebooks]);

  const toLinkTargetOption = (target: LmEntryNode | LmEntityNode): LinkTargetOption | null => {
    if (target.nodeType === "lore") {
      const cardIds = representedCardIds(target.relationships);
      const personaIds = representedPersonaIds(target.relationships);
      return {
        ref: target.ref,
        name: target.name,
        nodeType: "lore",
        lorebookName: target.lorebookName,
        group: cardIds.length ? "Character Cards" : personaIds.length ? "Personas" : tagGroupLabel(target.tag),
        description: cardIds.length
          ? `Character Card · ${target.lorebookName}`
          : personaIds.length
            ? `Persona · ${target.lorebookName}`
            : target.lorebookName,
        searchAlias: (cardIds.length
          ? cardIds.map((id) => allNodesByRef.get(`char:${id}`)?.name)
          : personaIds.map((id) => allNodesByRef.get(`persona:${id}`)?.name)
        )
          .filter(Boolean)
          .join(" "),
      };
    }
    if (target.nodeType === "character" || target.nodeType === "persona") {
      return { ref: target.ref, name: target.name, nodeType: target.nodeType };
    }
    return null;
  };

  const bindableEntryOptions = useMemo<LinkTargetOption[]>(() => {
    if ((activeNode.nodeType !== "character" && activeNode.nodeType !== "persona") || cardStub) return [];
    return payload.nodes
      .filter(
        (candidate): candidate is LmEntryNode =>
          candidate.nodeType === "lore" &&
          representedEntityRefs(candidate.relationships).length === 0 &&
          !findRawRelationshipKey(candidate, activeNode.ref),
      )
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((target) => toLinkTargetOption(target) ?? []);
  }, [activeNode.nodeType, activeNode.ref, cardStub, payload.nodes, allNodesByRef]);

  const linkableTargets = useMemo(() => {
    if (activeNode.nodeType === "lorebook" || !effectiveOwner) return [];
    // A target this entry already stores a value for (a link or a gate); an entry linked with this one either way is
    // hidden below, since a pair holds one link.
    const existingRefs = new Set([
      activeNode.ref,
      effectiveOwner.ref,
      ...explicitGroups.lateral.filter((item) => item.outKey).map((item) => item.otherRef),
      ...explicitGroups.outgoing
        .filter((item) => parseRelationshipValue(item.relation).relation)
        .map((item) => item.targetRef),
    ]);
    const addingGate = linkRelation.trim() === "needs";
    const allowRepresentsTargets = activeNode.nodeType === "lore" && linkRelation.trim() === "represents";
    return payload.nodes
      .filter((candidate) => {
        if (candidate.nodeType === "lorebook" || existingRefs.has(candidate.ref)) return false;
        if (allowRepresentsTargets) {
          return (
            (candidate.nodeType === "character" || candidate.nodeType === "persona") &&
            !stubByEntityRef.has(candidate.ref)
          );
        }
        // A gate is not a link: one may still be added on a linked pair.
        return candidate.nodeType === "lore" && (addingGate || !pairLink(effectiveOwner, candidate));
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [
    activeNode.nodeType,
    activeNode.ref,
    linkRelation,
    effectiveOwner,
    explicitGroups,
    payload.nodes,
    stubByEntityRef,
  ]);

  const linkTargetOptions = useMemo<LinkTargetOption[]>(
    () => linkableTargets.flatMap((target) => toLinkTargetOption(target) ?? []),
    [linkableTargets, allNodesByRef],
  );

  const addTargetNode = addTargetRef ? allNodesByRef.get(addTargetRef) : undefined;
  const routeViaStub = Boolean((activeNode.nodeType === "character" || activeNode.nodeType === "persona") && cardStub);
  const canBidirectTarget =
    linkRelation.trim() !== "represents" && (!addTargetNode || addTargetNode.nodeType === "lore");
  const addOwnerLabel = effectiveOwner ? effectiveOwner.name : activeNode.name;

  const ownerNeeds = effectiveOwner
    ? entryNeedsGates(effectiveOwner.relationships)
    : { targets: [], mode: "all" as const };
  const renderRelationship = (raw: string) => {
    const parsed = parseRelationshipValue(raw);
    return (
      <>
        {parsed.relation || (!parsed.needs ? "needs" : null)}
        {parsed.needs ? (
          <span
            className={`${parsed.relation ? "ml-1 " : ""}rounded border border-amber-500/50 px-1 text-[0.6rem] text-amber-500`}
          >
            {parsed.needs === "any" ? "needs (any)" : "needs"}
          </span>
        ) : null}
        {renderPullBadge(pullFor(parsed.relation, parsed.pull))}
        {parsed.relation && relationBucket(parsed.relation) === null ? (
          <span
            className="ml-1 rounded border border-[var(--destructive)]/40 px-1 text-[0.6rem] text-[var(--destructive)]"
            title={`Recall doesn't know "${parsed.relation}", so this link does nothing. Edit it to pick a relation.`}
          >
            does nothing
          </span>
        ) : null}
      </>
    );
  };
  const renderNeedsGate = () => {
    if (!editingLink || editingLink.relation.trim() === "represents") return null;
    const source = allNodesByRef.get(editingLink.sourceRef);
    const target = allNodesByRef.get(editingLink.targetRef);
    if (source?.nodeType !== "lore") return null;
    const sourceName = source.name;
    const targetName = target?.name ?? editingLink.targetRef;
    const deadlock = editingLink.needsSide === "both";
    return (
      <>
        <label className="flex min-w-0 flex-1 items-center gap-1 text-amber-500">
          <span className="shrink-0">Needs gate:</span>
          <LmSelect
            label="Needs gate"
            value={editingLink.needsSide}
            onChange={(side) => setEditingLink({ ...editingLink, needsSide: side as NeedsSide })}
            className="mari-chrome-field h-6 min-w-0 flex-1 rounded px-1 text-[0.6875rem] text-[var(--foreground)]"
            options={[
              { value: "none", label: "None", disabled: editingLink.relation.trim() === "needs" },
              { value: "source", label: `${sourceName} needs ${targetName}` },
              ...(target?.nodeType === "lore" ? [{ value: "target", label: `${targetName} needs ${sourceName}` }] : []),
              ...(deadlock ? [{ value: "both", label: "Both need each other", disabled: true }] : []),
            ]}
          />
        </label>
        {deadlock ? (
          <p className="w-full text-amber-500">
            Deadlock: both entries currently require each other — pick one side or None.
          </p>
        ) : null}
      </>
    );
  };

  /** The pull choices a relation's link can hold (Weak / Default / Pin), for the link editor and Add ID link. */
  const renderPullChoice = (
    relation: string,
    value: LmLinkPull | null,
    onChange: (pull: LmLinkPull | null) => void,
  ) => {
    const choices = pullChoices(relation);
    if (choices.length === 0) return null;
    const current = pullFor(relation, value);
    return (
      <div role="group" aria-label="Pull" className="flex items-center gap-0.5">
        {choices.map((choice) => (
          <button
            key={choice ?? "default"}
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            aria-pressed={current === choice}
            onClick={() => onChange(choice)}
          >
            {PULL_LABEL[choice ?? "default"]}
          </button>
        ))}
        <LmHelp label="pull" text={pullHelp(relation)} />
      </div>
    );
  };

  /** The inline link editor, the same for every section; Flip only where the link has a direction to turn. */
  const renderLinkEditor = (canFlip: boolean) => {
    if (!editingLink) return null;
    const lateralNow = isLateralRelation(editingLink.relation);
    const sourceName = allNodesByRef.get(editingLink.sourceRef)?.name ?? "this entry";
    const targetName = allNodesByRef.get(editingLink.targetRef)?.name ?? "the other entry";
    return (
      <div className="space-y-1 border-t border-[var(--border)] pt-1.5 text-[0.6875rem]">
        <div className="flex items-center gap-1">
          <RelationPicker
            ariaLabel="Edit relation type"
            value={editingLink.relation}
            onChange={changeEditedRelation}
            fallbackClassName="mari-chrome-field h-6 min-w-0 flex-1 rounded px-1 text-[0.6875rem]"
          />
          {canFlip && !lateralNow ? (
            <button
              type="button"
              aria-label="Flip direction"
              title={`Flip direction: ${targetName} stores the link, pointing at ${sourceName}`}
              className="p-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
              onClick={() => void handleFlipEditedLink()}
            >
              <ArrowLeftRight size="0.8rem" />
            </button>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {renderPullChoice(editingLink.relation, editingLink.pull, (pull) => setEditingLink({ ...editingLink, pull }))}
          {renderNeedsGate()}
        </div>
        <div className="flex items-center justify-end gap-1">
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            disabled={editingLink.needsSide === "both"}
            onClick={() => void handleSaveEditedLink()}
          >
            <Check size="0.7rem" />
            Save
          </button>
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            onClick={() => setEditingLink(null)}
          >
            Cancel
          </button>
        </div>
        {editingLink.section === "lateral" && !lateralNow && editingLink.relation.trim() !== "needs" ? (
          <p className="w-full text-[var(--muted-foreground)]">
            Saves as {sourceName} → {editingLink.relation.trim()} → {targetName}, stored on {sourceName}. Flip it
            afterwards to turn it around.
          </p>
        ) : null}
      </div>
    );
  };

  /** `pull` and `reverseKey` come from a lateral row, whose Pin either copy may hold. */
  const openLinkEditor = (
    section: EditingLinkState["section"],
    sourceRef: string,
    targetRef: string,
    raw: string,
    lateralLink?: { pull: LmLinkPull | null; reverseKey: string | null },
  ) => {
    const sourceNode = allNodesByRef.get(sourceRef);
    const targetNode = allNodesByRef.get(targetRef);
    const sourceEntry = sourceNode?.nodeType === "lore" ? sourceNode : null;
    const targetEntry = targetNode?.nodeType === "lore" ? targetNode : null;
    const needsSide = linkNeedsSide(sourceEntry, targetRef, targetEntry);
    const parsed = parseRelationshipValue(raw);
    const relation = parsed.relation ?? "needs";
    setEditingLink({
      ownerRef: effectiveOwner?.ref ?? activeNode.ref,
      section,
      sourceRef,
      targetRef,
      relation,
      initialRelation: relation,
      needsSide,
      initialNeedsSide: needsSide,
      pull: lateralLink ? lateralLink.pull : pullFor(relation, parsed.pull),
      reverseKey: lateralLink?.reverseKey ?? null,
    });
  };

  const changeEditedRelation = (value: string) => {
    if (!editingLink) return;
    setEditingLink({
      ...editingLink,
      relation: value,
      pull: pullFor(value, editingLink.pull),
      needsSide: value.trim() === "needs" && editingLink.needsSide === "none" ? "source" : editingLink.needsSide,
    });
  };

  const oppositeNeedsGate = (source: LmEntryNode, target: LmEntryNode) => {
    const reverseKey = findRawRelationshipKey(target, source.ref);
    if (!parseRelationshipValue(target.relationships[reverseKey ?? ""] ?? "").needs) return false;
    toast.error(
      `${target.name} already has a needs gate for ${source.name}. Edit the existing link to pick a direction.`,
    );
    return true;
  };

  const isSectionOpen = (sectionKey: string, count: number) => {
    const stateKey = `${activeNode.ref}::${sectionKey}`;
    return sectionOpenOverrides[stateKey] ?? count <= SECTION_AUTO_COLLAPSE;
  };

  const toggleSection = (sectionKey: string, currentOpen: boolean) => {
    const stateKey = `${activeNode.ref}::${sectionKey}`;
    setSectionOpenOverrides((prev) => ({ ...prev, [stateKey]: !currentOpen }));
  };

  const maybeAutoExcludeCardForRepresents = async (entry: LmEntryNode, targetRef: string, relation: string) => {
    if (relation !== "represents") return;
    const parsed = parseEntityRef(targetRef);
    if (parsed?.kind !== "char") return;
    if (entry.characterFilterMode === "include") return;
    if (entry.characterFilterMode === "exclude" && entry.characterFilterIds.includes(parsed.id)) return;
    await onUpdateEntry(entry, {
      characterFilterMode: "exclude",
      characterFilterIds: [...new Set([...entry.characterFilterIds, parsed.id])],
    });
  };

  const toggleExcludeCard = async (entry: LmEntryNode, cardId: string) => {
    if (entry.characterFilterMode === "include") {
      toast.error("Entry uses an Include character filter — adjust it in the Lorebook editor first.");
      return;
    }
    const currentlyExcluded = entry.characterFilterMode === "exclude" && entry.characterFilterIds.includes(cardId);
    const nextIds = currentlyExcluded
      ? entry.characterFilterIds.filter((id) => id !== cardId)
      : [...new Set([...entry.characterFilterIds, cardId])];
    await onUpdateEntry(entry, {
      characterFilterMode: nextIds.length === 0 ? "any" : "exclude",
      characterFilterIds: nextIds,
    });
  };

  const changeLinkRelation = (nextRel: string) => {
    setLinkRelation(nextRel);
    const target = allNodesByRef.get(addTargetRef);
    if (nextRel.trim() === "represents") {
      if (
        target &&
        ((target.nodeType !== "character" && target.nodeType !== "persona") ||
          activeNode.nodeType !== "lore" ||
          stubByEntityRef.has(target.ref))
      )
        setAddTargetRef("");
    } else if (target && target.nodeType !== "lore") setAddTargetRef("");
    if (nextRel.trim() === "represents") setLinkDirection(activeNode.nodeType === "lore" ? "outgoing" : "incoming");
  };

  const handlePromoteMention = async (otherRef: string) => {
    const otherNode = allNodesByRef.get(otherRef);
    const rel = linkRelation.trim() || "related_to";
    if (!otherNode || otherNode.nodeType === "lorebook") return;
    const srcEntry = effectiveOwner;
    const dstEntry = otherNode.nodeType === "lore" ? otherNode : (stubByEntityRef.get(otherRef) ?? null);

    if (rel === "represents") {
      if (linkDirection === "outgoing" && activeNode.nodeType === "lore" && otherNode.nodeType !== "lore") {
        if (findRawRelationshipKey(activeNode, otherRef)) {
          toast.error("Link already exists; edit it under ID links.");
          return;
        }
        await onSaveRelationships(activeNode, { ...activeNode.relationships, [toRelationshipKey(otherRef)]: rel });
        await maybeAutoExcludeCardForRepresents(activeNode, otherRef, rel);
      } else if (linkDirection === "incoming" && otherNode.nodeType === "lore" && activeNode.nodeType !== "lore") {
        if (findRawRelationshipKey(otherNode, activeNode.ref)) {
          toast.error("Link already exists; edit it under ID links.");
          return;
        }
        await onSaveRelationships(otherNode, { ...otherNode.relationships, [toRelationshipKey(activeNode.ref)]: rel });
        await maybeAutoExcludeCardForRepresents(otherNode, activeNode.ref, rel);
      }
      return;
    }

    if (!srcEntry || !dstEntry) return;
    if (
      rel === "needs" &&
      (linkDirection === "incoming" ? oppositeNeedsGate(dstEntry, srcEntry) : oppositeNeedsGate(srcEntry, dstEntry))
    )
      return;
    // A pair holds one link, whichever entry stores it; a lateral has no direction and is stored on this entry.
    const duplicate = rel === "needs" ? null : pairLinkError(srcEntry, dstEntry);
    if (duplicate) {
      toast.error(duplicate);
      return;
    }
    const [holder, target] =
      isLateralRelation(rel) || linkDirection === "outgoing" ? [srcEntry, dstEntry] : [dstEntry, srcEntry];
    const next = withAddedLink(holder, target.ref, rel, addPull);
    if (!next) {
      toast.error("Link already exists; edit it under ID links.");
      return;
    }
    await onSaveRelationships(holder, next);
  };

  const canPromoteForOther = (otherRef: string): { allowed: boolean; reason?: string } => {
    const otherNode = allNodesByRef.get(otherRef);
    const rel = linkRelation.trim() || "related_to";
    if (!otherNode || otherNode.nodeType === "lorebook") return { allowed: false };
    const srcEntry = effectiveOwner;
    const dstEntry = otherNode.nodeType === "lore" ? otherNode : (stubByEntityRef.get(otherRef) ?? null);

    if (rel === "represents") {
      if (linkDirection === "outgoing" && activeNode.nodeType === "lore" && otherNode.nodeType !== "lore") {
        return { allowed: true };
      }
      if (linkDirection === "incoming" && otherNode.nodeType === "lore" && activeNode.nodeType !== "lore") {
        return { allowed: true };
      }
      return { allowed: false, reason: "represents only binds one lore entry to one card or persona" };
    }

    if (!srcEntry && (linkDirection === "outgoing" || isLateralRelation(rel) || activeNode.nodeType !== "lore")) {
      return {
        allowed: false,
        reason: `Create a linked lore entry for this ${activeNode.nodeType === "persona" ? "persona" : "card"} first`,
      };
    }
    if (!dstEntry) {
      return {
        allowed: false,
        reason: `Create a linked lore entry for ${otherNode.name} first to link it`,
      };
    }
    return { allowed: true };
  };

  /** Remove a link with every stored copy (a lateral may have one on each entry), in one batch. */
  const handleRemoveLink = async (copies: LinkCopy[]) => {
    if (copies.some((copy) => savingRefs.has(copy.entry.ref))) return;
    const updates = computeRemovedLinkUpdates(copies);
    if (updates.length > 0) await onBatchSaveRelationships(updates);
  };

  const handleBindStubEntry = async () => {
    if ((activeNode.nodeType !== "character" && activeNode.nodeType !== "persona") || !bindStubEntryRef) return;
    const targetNode = allNodesByRef.get(bindStubEntryRef);
    if (!targetNode || targetNode.nodeType !== "lore") return;
    const saved = await onSaveRelationships(targetNode, {
      ...targetNode.relationships,
      [toRelationshipKey(activeNode.ref)]: "represents",
    });
    if (!saved) return;
    await maybeAutoExcludeCardForRepresents(targetNode, activeNode.ref, "represents");
    toast.success(`Linked ${targetNode.name} to ${activeNode.name}`);
    setBindStubEntryRef("");
  };

  const handleAddExplicit = async () => {
    if (
      activeNode.nodeType === "lorebook" ||
      !effectiveOwner ||
      !addTargetRef ||
      addTargetRef === effectiveOwner.ref ||
      !linkableTargets.some((candidate) => candidate.ref === addTargetRef)
    ) {
      return;
    }
    const rel = linkRelation.trim() || "related_to";
    const targetNode = allNodesByRef.get(addTargetRef);
    if (!targetNode) return;

    if (targetNode.nodeType !== "lore") {
      if (activeNode.nodeType !== "lore" || rel !== "represents") return;
      const saved = await onSaveRelationships(effectiveOwner, {
        ...effectiveOwner.relationships,
        [toRelationshipKey(targetNode.ref)]: "represents",
      });
      if (!saved) return;
      await maybeAutoExcludeCardForRepresents(effectiveOwner, targetNode.ref, "represents");
      setAddTargetRef("");
      return;
    }

    if (
      rel === "needs" &&
      (linkDirection === "incoming"
        ? oppositeNeedsGate(targetNode, effectiveOwner)
        : oppositeNeedsGate(effectiveOwner, targetNode))
    )
      return;
    // A pair holds one link, whichever entry stores it; a lateral has no direction and is stored on this entry.
    const duplicate = rel === "needs" ? null : pairLinkError(effectiveOwner, targetNode);
    if (duplicate) {
      toast.error(duplicate);
      return;
    }
    const incoming = !isLateralRelation(rel) && rel !== "represents" && linkDirection === "incoming";
    const [holder, target] = incoming ? [targetNode, effectiveOwner] : [effectiveOwner, targetNode];
    const next = withAddedLink(holder, target.ref, rel, addPull);
    if (!next) {
      toast.error(
        incoming
          ? `${targetNode.name} already links to ${effectiveOwner.name}. Edit it under "Linking to this".`
          : "Link already exists; edit it under ID links.",
      );
      return;
    }
    const saved = await onSaveRelationships(holder, next);
    if (!saved) return;
    if (activeNode.nodeType !== "lore" && cardStub) {
      toast.success(`Saved link on ${cardStub.name}`);
    }
    setAddTargetRef("");
    setAddPull(null);
  };

  const handleSaveEditedLink = async () => {
    if (!editingLink) return;
    if (editingLink.needsSide === "both") return;
    const { sourceRef, targetRef, relation } = editingLink;
    // A second click while the first save runs would write from the same stale relationships (H2-2).
    if (savingRefs.has(sourceRef) || savingRefs.has(targetRef)) return;
    const sourceNode = allNodesByRef.get(sourceRef);
    const targetNode = allNodesByRef.get(targetRef);
    const sourceEntry = sourceNode?.nodeType === "lore" ? sourceNode : null;
    const targetEntry = targetNode?.nodeType === "lore" ? targetNode : null;
    if (!sourceEntry || !findRawRelationshipKey(sourceEntry, targetRef)) {
      toast.error("That link changed or was removed.");
      setEditingLink(null);
      return;
    }
    // A gate is not a link: retyping one into a relation on a pair the other entry already links would be a second link.
    const pairEnd = targetEntry ?? stubByEntityRef.get(targetRef) ?? null;
    if (
      pairEnd &&
      !["needs", "represents"].includes(relation.trim()) &&
      pairLink(sourceEntry, pairEnd)?.holder === "b"
    ) {
      toast.error(pairLinkError(sourceEntry, pairEnd)!);
      return;
    }
    const updates = computeEditedLinkUpdates({ ...editingLink, sourceEntry, targetEntry });
    const saved = await onBatchSaveRelationships(updates);
    if (!saved) return;
    await maybeAutoExcludeCardForRepresents(sourceEntry, targetRef, relation);
    clearEditingLinkIfCurrent(sourceRef, targetRef);
  };

  /** Close the link editor only if it still shows the link whose save just finished. */
  const clearEditingLinkIfCurrent = (sourceRef: string, targetRef: string) => {
    setEditingLink((current) =>
      current && current.sourceRef === sourceRef && current.targetRef === targetRef ? null : current,
    );
  };

  const handleFlipEditedLink = async () => {
    if (!editingLink) return;
    const { sourceRef, targetRef, relation, pull } = editingLink;
    // Two saves in a row: a double click would interleave them from stale relationships and could drop the link.
    if (savingRefs.has(sourceRef) || savingRefs.has(targetRef)) return;
    const sourceNode = allNodesByRef.get(sourceRef);
    const targetNode = allNodesByRef.get(targetRef);
    const sourceEntry = sourceNode?.nodeType === "lore" ? sourceNode : null;
    const targetEntry = targetNode?.nodeType === "lore" ? targetNode : null;
    if (!sourceEntry || !targetEntry || !findRawRelationshipKey(sourceEntry, targetRef)) {
      toast.error("That link changed or was removed.");
      setEditingLink(null);
      return;
    }
    // Two separate saves: write the new direction first and drop the old one only after that succeeded,
    // so a failure leaves a duplicate link at worst, never no link at all.
    const flipped = computeFlippedLinkUpdates({ sourceEntry, targetEntry, relation, pull });
    if ("error" in flipped) {
      toast.error(flipped.error);
      return;
    }
    if (!(await onSaveRelationships(targetEntry, flipped.target.relationships))) return;
    if (!(await onSaveRelationships(sourceEntry, flipped.source.relationships))) return;
    clearEditingLinkIfCurrent(sourceRef, targetRef);
  };

  const activeTags = activeNode.nodeType === "lore" ? parseCommaSeparatedList(activeNode.tag) : [];
  const primaryTag = activeTags[0] ?? "";
  // The same choices as Edit and New entry: a custom category under the tag that puts an entry in it.
  const tagChoices = tagOptions(placementGroups);
  const primaryChoice = findTagOption(tagChoices, primaryTag);
  const extraTagChoices = tagChoices.filter(
    (choice) => choice.value && !activeTags.some((tag) => sameTag(tag, choice.value)),
  );

  const totalMentionsForActive =
    mentionGroups.mutual.length + mentionGroups.outgoing.length + mentionGroups.incoming.length;
  const totalExplicitForActive =
    explicitGroups.lateral.length + explicitGroups.outgoing.length + explicitGroups.incoming.length;

  const relatedCardsForDedup = useMemo(() => {
    if (activeNode.nodeType !== "lore") return [];
    const ids = new Set<string>(activeNode.characterFilterIds);
    const maybeAdd = (ref: string) => {
      const parsed = parseEntityRef(ref);
      if (parsed?.kind === "char") ids.add(parsed.id);
    };
    for (const item of explicitGroups.lateral) maybeAdd(item.otherRef);
    for (const item of explicitGroups.outgoing) maybeAdd(item.targetRef);
    for (const item of explicitGroups.incoming) maybeAdd(item.sourceRef);
    for (const item of mentionGroups.mutual) maybeAdd(item.otherRef);
    for (const edge of mentionGroups.outgoing) maybeAdd(edge.targetRef);
    for (const item of mentionGroups.incoming) maybeAdd(item.edge.sourceRef);
    return [...ids]
      .map((id) => ({
        id,
        name: allNodesByRef.get(`char:${id}`)?.name ?? id,
        excluded: activeNode.characterFilterMode === "exclude" && activeNode.characterFilterIds.includes(id),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [activeNode, explicitGroups, mentionGroups, allNodesByRef]);

  const renderMentionRow = (key: string, otherRef: string, subtitle: string) => {
    const otherNode = allNodesByRef.get(otherRef);
    const otherName = otherNode?.name ?? otherRef;
    const otherKindBadge =
      otherNode?.nodeType === "character"
        ? "Card"
        : otherNode?.nodeType === "persona"
          ? "Persona"
          : otherNode?.nodeType === "lore"
            ? representedCardIds(otherNode.relationships).length > 0
              ? `Card linked entry · ${otherNode.lorebookName}`
              : representedPersonaIds(otherNode.relationships).length > 0
                ? `Persona linked entry · ${otherNode.lorebookName}`
                : otherNode.lorebookName
            : "";
    const preview = nodeSnippet(otherNode);
    const eligibility = canPromoteForOther(otherRef);
    const effectiveOther =
      otherNode && otherNode.nodeType !== "lore" && linkRelation.trim() !== "represents"
        ? (stubByEntityRef.get(otherRef) ?? otherNode)
        : otherNode;
    const targetOwnerRef =
      linkDirection === "incoming" ? (effectiveOther?.ref ?? otherRef) : (effectiveOwner?.ref ?? activeNode.ref);
    const displaySrc = linkRelation.trim() === "represents" || !effectiveOwner ? activeNode.name : effectiveOwner.name;
    const displayDst = effectiveOther?.name ?? otherName;
    return (
      <div
        key={key}
        title={preview || undefined}
        className="flex items-center justify-between gap-1.5 rounded border border-dashed border-[var(--border)] px-2 py-1 text-xs"
      >
        <button type="button" className="min-w-0 flex-1 text-left hover:underline" onClick={() => onNavigate(otherRef)}>
          <div className="flex flex-wrap items-center gap-1 truncate">
            <span className="font-medium">{otherName}</span>
            {otherKindBadge ? (
              <span className="rounded border border-[var(--border)] px-1 text-[0.6rem] text-[var(--muted-foreground)]">
                {otherKindBadge}
              </span>
            ) : null}
            {subtitle ? <span className="text-[0.6875rem] text-[var(--muted-foreground)]">{subtitle}</span> : null}
          </div>
          {preview ? <div className="truncate text-[0.65rem] text-[var(--muted-foreground)]/80">{preview}</div> : null}
        </button>
        <button
          type="button"
          disabled={!eligibility.allowed || savingRefs.has(targetOwnerRef)}
          title={
            eligibility.reason ??
            (isLateralRelation(linkRelation)
              ? `${displaySrc} — ${linkRelation} — ${displayDst}`
              : linkDirection === "incoming"
                ? `${displayDst} — ${linkRelation} → ${displaySrc}`
                : `${displaySrc} — ${linkRelation} → ${displayDst}`)
          }
          className="mari-chrome-control mari-chrome-control--small shrink-0 disabled:opacity-40"
          onClick={() => void handlePromoteMention(otherRef)}
        >
          Promote
        </button>
      </div>
    );
  };

  return (
    <aside
      ref={cardRef}
      data-lm-graph-card
      data-lm-graph-docked={!floating || undefined}
      data-lm-graph-floating={floating || undefined}
      style={
        floating
          ? floatPos
            ? { left: floatPos.x, top: floatPos.y }
            : { right: "0.6rem", bottom: "0.6rem" }
          : undefined
      }
      aria-label="Selected node details"
    >
      <div
        className={`flex flex-wrap items-start justify-between gap-2 ${floating ? "cursor-grab active:cursor-grabbing select-none" : ""}`}
        onPointerDown={(event) => {
          if (!floating || !canvasWrap || !cardRef.current) return;
          if ((event.target as Element | null)?.closest("button")) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          const wrapRect = canvasWrap.getBoundingClientRect();
          const cardRect = cardRef.current.getBoundingClientRect();
          dragCard.current = {
            pointerId: event.pointerId,
            offsetX: event.clientX - cardRect.left + wrapRect.left,
            offsetY: event.clientY - cardRect.top + wrapRect.top,
          };
        }}
        onPointerMove={(event) => {
          if (!dragCard.current || dragCard.current.pointerId !== event.pointerId || !canvasWrap || !cardRef.current)
            return;
          const nextX = Math.max(
            8,
            Math.min(
              canvasWrap.clientWidth - cardRef.current.offsetWidth - 8,
              event.clientX - dragCard.current.offsetX,
            ),
          );
          const nextY = Math.max(
            8,
            Math.min(
              canvasWrap.clientHeight - cardRef.current.offsetHeight - 8,
              event.clientY - dragCard.current.offsetY,
            ),
          );
          setFloatPos({ x: nextX, y: nextY });
        }}
        onPointerUp={(event) => {
          if (dragCard.current?.pointerId === event.pointerId) dragCard.current = null;
        }}
        onPointerCancel={() => {
          dragCard.current = null;
        }}
      >
        <div data-lm-inspector-title="" className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[0.6875rem] text-[var(--muted-foreground)]">
            <span className="inline-block size-2 rounded-full" style={{ background: nodeColour }} />
            <span className="truncate">
              {activeNode.nodeType === "lore"
                ? `${activeNode.lorebookName} · ${familyLabel}`
                : activeNode.nodeType === "lorebook"
                  ? `Lorebook · ${activeNode.entryCount} entries`
                  : activeNode.nodeType === "character"
                    ? "Character card"
                    : "Persona"}
            </span>
          </div>
          <h3 className="mt-0.5 break-words text-sm font-semibold">{activeNode.name}</h3>
        </div>
        <div data-lm-inspector-actions="" className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={!canGoBack}
            className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon disabled:opacity-35"
            title="Back in inspection history"
            aria-label="Back in inspection history"
            onClick={onGoBack}
          >
            <ArrowLeft size="0.875rem" />
          </button>
          <button
            type="button"
            disabled={!canGoForward}
            className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon disabled:opacity-35"
            title="Forward in inspection history"
            aria-label="Forward in inspection history"
            onClick={onGoForward}
          >
            <ArrowRight size="0.875rem" />
          </button>
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon"
            title="Focus 2-hop neighbourhood on this node"
            aria-label="Focus on this node"
            onClick={() => onFocusHere(activeNode.ref)}
          >
            <Focus size="0.875rem" />
          </button>
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon"
            title={floating ? "Dock inspector beside graph" : "Float & drag inspector over canvas"}
            aria-label={floating ? "Dock inspector beside graph" : "Float & drag inspector over canvas"}
            onClick={onToggleFloating}
          >
            {floating ? <PanelRight size="0.875rem" /> : <Move size="0.875rem" />}
          </button>
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon"
            aria-label="Close inspector"
            onClick={() => onNavigate(null)}
          >
            <X size="0.875rem" />
          </button>
        </div>
      </div>

      {/* Quick inline tag/category override + multi-tag chips */}
      {activeNode.nodeType === "lore" ? (
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem]">
            <label className="flex items-center gap-1 text-[var(--muted-foreground)]">
              <span>Tag:</span>
              <LmSelect
                label="Entry primary tag override"
                disabled={savingRefs.has(activeNode.ref)}
                value={primaryChoice ? primaryChoice.value : CUSTOM_TAG_VALUE}
                onChange={(nextValue) => {
                  const nextFirst = nextValue;
                  if (nextFirst === CUSTOM_TAG_VALUE) return;
                  const nextTags = nextFirst
                    ? [nextFirst, ...activeTags.slice(1).filter((t) => !sameTag(t, nextFirst))]
                    : [];
                  void onUpdateEntry(activeNode, { tag: nextTags.join(", ") });
                }}
                className="mari-chrome-field h-6 rounded px-1.5 text-[0.6875rem] text-[var(--foreground)]"
                options={[
                  ...tagChoices,
                  ...(primaryTag && !primaryChoice ? [{ value: CUSTOM_TAG_VALUE, label: primaryTag }] : []),
                ]}
              />
            </label>
            {extraTagChoices.length > 0 ? (
              <LmSelect
                label="Add secondary tag"
                disabled={savingRefs.has(activeNode.ref)}
                value=""
                onChange={(nextValue) => {
                  const extra = nextValue;
                  if (!extra) return;
                  const nextTags = [...activeTags, extra];
                  void onUpdateEntry(activeNode, { tag: nextTags.join(", ") });
                }}
                className="mari-chrome-field h-6 rounded px-1 text-[0.6875rem] text-[var(--muted-foreground)]"
                options={[{ value: "", label: "+ tag…" }, ...extraTagChoices]}
              />
            ) : null}
            {!activeNode.enabled ? (
              <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
                Disabled
              </span>
            ) : null}
            {activeNode.constant ? (
              <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
                Constant
              </span>
            ) : null}
            {activeNode.locked ? (
              <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]">
                Locked
              </span>
            ) : null}
          </div>
          {activeTags.length > 1 ? (
            <div className="flex flex-wrap gap-1">
              {activeTags.map((tagToken) => (
                <button
                  key={tagToken}
                  type="button"
                  disabled={savingRefs.has(activeNode.ref)}
                  title={`Remove tag "${tagToken}"`}
                  onClick={() => {
                    const remaining = activeTags.filter((t) => t !== tagToken);
                    void onUpdateEntry(activeNode, { tag: remaining.join(", ") });
                  }}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--foreground)] hover:bg-[var(--accent)]/40"
                >
                  <span>{tagToken}</span>
                  <X size="0.6rem" />
                </button>
              ))}
            </div>
          ) : null}
          {activeNode.inferredFamily ? (
            <p className="text-[0.625rem] text-[var(--muted-foreground)]">
              Hatched hint from {activeNode.lorebookCategory} book — pick <strong>lore</strong> or another tag.
            </p>
          ) : null}
        </div>
      ) : null}

      {activeNode.description || (activeNode.nodeType === "lore" && activeNode.content) ? (
        <p className="line-clamp-4 text-xs text-[var(--muted-foreground)]">
          {activeNode.description || (activeNode.nodeType === "lore" ? activeNode.content : "")}
        </p>
      ) : null}

      {stubCard && compendium ? (
        <LinkedEntryModal
          key={`${compendium.id}:${stubCard.id}`}
          compendium={compendium}
          card={stubCard}
          payload={payload}
          onClose={() => setStubCard(null)}
          onCreated={onNavigate}
          onLorebooksChanged={onLorebooksChanged}
        />
      ) : null}
      <div className="flex flex-wrap gap-1.5">
        {activeNode.nodeType === "lore" || activeNode.description ? (
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            onClick={() => onOpenReader(activeNode, "read")}
          >
            <FileText size="0.75rem" />
            Read full
          </button>
        ) : null}
        {activeNode.nodeType === "lore" ? (
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            onClick={() => onOpenReader(activeNode, "edit")}
          >
            <Pencil size="0.75rem" />
            Edit
          </button>
        ) : null}
        {onOpenLorebook && (activeNode.nodeType === "lore" || activeNode.nodeType === "lorebook") ? (
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            onClick={() =>
              activeNode.nodeType === "lore"
                ? onOpenLorebook(activeNode.lorebookId, activeNode.id)
                : onOpenLorebook(activeNode.id)
            }
          >
            <ExternalLink size="0.75rem" />
            {activeNode.nodeType === "lore" ? "Open in editor" : "Open lorebook"}
          </button>
        ) : null}
        {onOpenCharacter && activeNode.nodeType === "character" ? (
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            onClick={() => onOpenCharacter(activeNode.id)}
          >
            <ExternalLink size="0.75rem" />
            Open character
          </button>
        ) : null}
        {onOpenPersona && activeNode.nodeType === "persona" ? (
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            onClick={() => onOpenPersona(activeNode.id)}
          >
            <ExternalLink size="0.75rem" />
            Open persona
          </button>
        ) : null}
        {activeNode.nodeType === "lorebook" ? (
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            onClick={() => onToggleCollapseLorebook(activeNode.id)}
          >
            {activeNode.collapsed ? <Maximize2 size="0.75rem" /> : <Minimize2 size="0.75rem" />}
            {activeNode.collapsed ? "Expand entries" : "Collapse into hub"}
          </button>
        ) : null}
      </div>
      {compendium && effectiveOwner && compendium.lorebookIds.includes(effectiveOwner.lorebookId) ? (
        <NodeToolsPanel
          key={compendium.id}
          compendiumId={compendium.id}
          rootRef={effectiveOwner.ref}
          locked={effectiveOwner.locked}
          linkedEntryName={effectiveOwner.ref !== activeNode.ref ? effectiveOwner.name : null}
        />
      ) : null}

      {activeNode.nodeType === "lore" && relatedCardsForDedup.length > 0 ? (
        <div className="space-y-1.5 rounded border border-[var(--border)] bg-[var(--background)]/30 p-2">
          <div className="flex items-center justify-between gap-2 text-[0.6875rem]">
            <span className="font-medium text-[var(--foreground)]">Active-card dedup</span>
            <span className="text-[var(--muted-foreground)]">
              {activeNode.characterFilterMode === "include" ? "Uses Include filter" : "Exclude while card active"}
            </span>
          </div>
          <div className="flex flex-wrap gap-1">
            {relatedCardsForDedup.map((card) => (
              <button
                key={`dedup-${card.id}`}
                type="button"
                aria-pressed={card.excluded}
                disabled={savingRefs.has(activeNode.ref)}
                title={
                  card.excluded
                    ? `Currently excluded while ${card.name} is active — click to allow`
                    : `Exclude this entry while ${card.name} is active in chat`
                }
                onClick={() => void toggleExcludeCard(activeNode, card.id)}
                className="mari-chrome-control mari-chrome-control--small text-[0.6875rem] disabled:opacity-45"
              >
                {card.excluded ? `Excluded while ${card.name} active` : `Exclude while ${card.name} active`}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {activeNode.nodeType === "lore" && (activeNode.keys.length > 0 || activeNode.secondaryKeys.length > 0) ? (
        <div className="space-y-1">
          {activeNode.keys.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {activeNode.keys.map((key) => (
                <span
                  key={`k-${key}`}
                  className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]"
                >
                  {key}
                </span>
              ))}
            </div>
          ) : null}
          {activeNode.secondaryKeys.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[0.625rem] text-[var(--muted-foreground)]">Secondary:</span>
              {activeNode.secondaryKeys.map((key) => (
                <span
                  key={`sk-${key}`}
                  className="rounded border border-dashed border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]"
                >
                  {key}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {(activeNode.nodeType === "character" || activeNode.nodeType === "persona") && activeNode.aliases.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[0.625rem] text-[var(--muted-foreground)]">Aliases:</span>
          {activeNode.aliases.map((alias) => (
            <span
              key={alias}
              className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]"
            >
              {alias}
            </span>
          ))}
        </div>
      ) : null}

      {activeNode.nodeType === "lorebook" && linkedEntitiesForBook.length > 0 ? (
        <div className="space-y-1.5 border-t border-[var(--border)] pt-2">
          <span className="block text-xs font-medium">Linked Cards & Personas ({linkedEntitiesForBook.length})</span>
          <div className="flex flex-col gap-1">
            {linkedEntitiesForBook.map((entity) => (
              <button
                key={entity.ref}
                type="button"
                className="truncate rounded border border-[var(--border)] px-2 py-1 text-left text-xs hover:bg-[var(--accent)]/30"
                onClick={() => onNavigate(entity.ref)}
              >
                <span className="font-medium">{entity.name}</span>
                <span className="text-[var(--muted-foreground)]"> ({entity.nodeType})</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {/* Explicit ID links */}
      <div className="space-y-1.5 border-t border-[var(--border)] pt-2">
        <div className="flex items-center justify-between gap-2 text-xs font-medium">
          <span className="flex flex-wrap items-center gap-1.5">
            <span>ID links ({totalExplicitForActive})</span>
            {routeViaStub && cardStub ? (
              <button
                type="button"
                onClick={() => onNavigate(cardStub.ref)}
                className="rounded border border-[var(--border)] px-1.5 py-0 text-[0.625rem] font-normal text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
              >
                via linked entry: {cardStub.name}
              </button>
            ) : null}
          </span>
          <span className="text-[0.6875rem] text-[var(--muted-foreground)]">Solid · relation-colored</span>
        </div>
        {effectiveOwner && ownerNeeds.targets.length > 0 ? (
          <label className="flex items-center gap-1.5 text-[0.6875rem]">
            Needs gate:
            <LmSelect
              label="Needs gate"
              value={ownerNeeds.mode}
              disabled={savingRefs.has(effectiveOwner.ref)}
              options={[
                { value: "all", label: "All targets active (AND)" },
                { value: "any", label: "Any target active (OR)" },
              ]}
              onChange={(value) => {
                void onSaveRelationships(
                  effectiveOwner,
                  withNeedsMode(effectiveOwner.relationships, value === "any" ? "any" : "all"),
                );
              }}
            />
          </label>
        ) : null}
        {totalExplicitForActive === 0 ? (
          <p className="text-[0.6875rem] text-[var(--muted-foreground)]">No explicit ID links yet.</p>
        ) : (
          <div className="space-y-1.5">
            <CollapsibleSection
              title="Both ways"
              count={explicitGroups.lateral.length}
              open={isSectionOpen("exp-lateral", explicitGroups.lateral.length)}
              onToggle={() => toggleSection("exp-lateral", isSectionOpen("exp-lateral", explicitGroups.lateral.length))}
            >
              {() =>
                explicitGroups.lateral.map((item) => {
                  const rowId = `lat-${item.otherRef}-${item.relation}`;
                  const outParsed = parseRelationshipValue(item.outRaw ?? "");
                  const inParsed = parseRelationshipValue(item.inRaw ?? "");
                  const pull = lateralPull(item.outRaw, item.inRaw);
                  const ownerRef = effectiveOwner?.ref ?? activeNode.ref;
                  // The editor opens on this entry's copy when it has one, else on the other entry's.
                  const sourceRef = item.outKey ? (effectiveOwner?.ref ?? null) : (item.inEntry?.ref ?? null);
                  const targetRef = item.outKey ? item.otherRef : item.inTargetRef;
                  const copies: LinkCopy[] = [
                    ...(item.outKey && effectiveOwner ? [{ entry: effectiveOwner, key: item.outKey }] : []),
                    ...(item.inEntry && item.inKey ? [{ entry: item.inEntry, key: item.inKey }] : []),
                  ];
                  const isEditing =
                    editingLink?.ownerRef === ownerRef &&
                    editingLink.section === "lateral" &&
                    editingLink.sourceRef === sourceRef &&
                    editingLink.targetRef === targetRef;
                  return (
                    <div key={rowId} className="space-y-1 rounded border border-[var(--border)] px-2 py-1 text-xs">
                      <div className="flex items-center justify-between gap-1">
                        <button
                          type="button"
                          className="min-w-0 flex-1 truncate text-left hover:underline"
                          onClick={() => onNavigate(item.otherRef)}
                        >
                          <span className="font-medium">{item.otherName}</span>
                          <span className="text-[0.6875rem] text-[var(--muted-foreground)]">
                            {" "}
                            ({item.relation}){renderPullBadge(pull)}
                            {outParsed.needs || inParsed.needs ? (
                              <span
                                className={`ml-1 rounded border border-amber-500/50 px-1 text-[0.6rem] ${outParsed.needs && inParsed.needs ? "text-orange-500" : "text-amber-500"}`}
                                title={
                                  outParsed.needs && inParsed.needs
                                    ? "Each entry needs the other, so neither can come up. Edit to pick one direction."
                                    : outParsed.needs
                                      ? `${activeNode.name} requires ${item.otherName} active`
                                      : `${item.otherName} requires ${activeNode.name} active`
                                }
                              >
                                {outParsed.needs && inParsed.needs
                                  ? "both need ⚠"
                                  : outParsed.needs
                                    ? `this needs${outParsed.needs === "any" ? " (any)" : ""}`
                                    : `needs this${inParsed.needs === "any" ? " (any)" : ""}`}
                              </span>
                            ) : null}
                          </span>
                        </button>
                        {sourceRef ? (
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              className="p-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                              aria-label={`Edit link to ${item.otherName}`}
                              onClick={() =>
                                openLinkEditor(
                                  "lateral",
                                  sourceRef,
                                  targetRef,
                                  item.outRaw ?? item.inRaw ?? item.relation,
                                  { pull, reverseKey: item.outKey ? item.inKey : null },
                                )
                              }
                            >
                              <Pencil size="0.72rem" />
                            </button>
                            <button
                              type="button"
                              disabled={copies.some((copy) => savingRefs.has(copy.entry.ref))}
                              className="p-1 text-[var(--destructive)] disabled:opacity-40"
                              aria-label={`Remove link to ${item.otherName}`}
                              title={copies.length > 1 ? "Remove the link from both entries" : "Remove the link"}
                              onClick={() => void handleRemoveLink(copies)}
                            >
                              <Trash2 size="0.75rem" />
                            </button>
                          </div>
                        ) : null}
                      </div>
                      {isEditing ? renderLinkEditor(false) : null}
                    </div>
                  );
                })
              }
            </CollapsibleSection>

            <CollapsibleSection
              title="From this entry →"
              count={explicitGroups.outgoing.length}
              open={isSectionOpen("exp-out", explicitGroups.outgoing.length)}
              onToggle={() => toggleSection("exp-out", isSectionOpen("exp-out", explicitGroups.outgoing.length))}
            >
              {() =>
                explicitGroups.outgoing.map((item) => {
                  const rowId = `out-${item.key}`;
                  const ownerRef = effectiveOwner?.ref ?? activeNode.ref;
                  const isEditing =
                    editingLink?.ownerRef === ownerRef &&
                    editingLink.section === "outgoing" &&
                    editingLink.sourceRef === ownerRef &&
                    editingLink.targetRef === item.targetRef;
                  const targetNode = allNodesByRef.get(item.targetRef);
                  const targetEntry = targetNode?.nodeType === "lore" ? targetNode : null;
                  const deadlock = linkNeedsSide(effectiveOwner, item.targetRef, targetEntry) === "both";
                  return (
                    <div key={rowId} className="space-y-1 rounded border border-[var(--border)] px-2 py-1 text-xs">
                      <div className="flex items-center justify-between gap-1">
                        <button
                          type="button"
                          className="min-w-0 flex-1 truncate text-left hover:underline"
                          onClick={() => onNavigate(item.targetRef)}
                        >
                          <span className="text-[var(--muted-foreground)]">
                            {renderRelationship(item.relation)}
                            {deadlock ? DEADLOCK_BADGE : null} →{" "}
                          </span>
                          <span className="font-medium">{item.targetName}</span>
                        </button>
                        {effectiveOwner ? (
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              className="p-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                              aria-label={`Edit link to ${item.targetName}`}
                              onClick={() =>
                                openLinkEditor("outgoing", effectiveOwner.ref, item.targetRef, item.relation)
                              }
                            >
                              <Pencil size="0.72rem" />
                            </button>
                            <button
                              type="button"
                              disabled={savingRefs.has(effectiveOwner.ref)}
                              className="p-1 text-[var(--destructive)] disabled:opacity-40"
                              aria-label={`Remove link to ${item.targetName}`}
                              onClick={() => void handleRemoveLink([{ entry: effectiveOwner, key: item.key }])}
                            >
                              <Trash2 size="0.75rem" />
                            </button>
                          </div>
                        ) : null}
                      </div>
                      {isEditing ? renderLinkEditor(Boolean(targetEntry)) : null}
                    </div>
                  );
                })
              }
            </CollapsibleSection>

            <CollapsibleSection
              title="Linking to this ←"
              count={explicitGroups.incoming.length}
              open={isSectionOpen("exp-in", explicitGroups.incoming.length)}
              onToggle={() => toggleSection("exp-in", isSectionOpen("exp-in", explicitGroups.incoming.length))}
            >
              {() =>
                explicitGroups.incoming.map((item) => {
                  const rowId = `in-${item.sourceRef}-${item.targetRef}`;
                  const ownerRef = effectiveOwner?.ref ?? activeNode.ref;
                  const isEditing =
                    editingLink?.ownerRef === ownerRef &&
                    editingLink.section === "incoming" &&
                    editingLink.sourceRef === item.sourceRef &&
                    editingLink.targetRef === item.targetRef;
                  const targetNode = allNodesByRef.get(item.targetRef);
                  const targetEntry = targetNode?.nodeType === "lore" ? targetNode : null;
                  const deadlock = linkNeedsSide(item.sourceEntry, item.targetRef, targetEntry) === "both";
                  return (
                    <div key={rowId} className="space-y-1 rounded border border-[var(--border)] px-2 py-1 text-xs">
                      <div className="flex items-center justify-between gap-1">
                        <button
                          type="button"
                          className="min-w-0 flex-1 truncate text-left hover:underline"
                          onClick={() => onNavigate(item.sourceRef)}
                        >
                          <span className="font-medium">{item.sourceName}</span>
                          <span className="text-[var(--muted-foreground)]">
                            {" "}
                            — {renderRelationship(item.relation)}
                            {deadlock ? DEADLOCK_BADGE : null} → this
                          </span>
                        </button>
                        {item.sourceEntry ? (
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              className="p-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                              aria-label={`Edit link from ${item.sourceName}`}
                              onClick={() => openLinkEditor("incoming", item.sourceRef, item.targetRef, item.relation)}
                            >
                              <Pencil size="0.72rem" />
                            </button>
                            <button
                              type="button"
                              disabled={savingRefs.has(item.sourceEntry.ref)}
                              className="p-1 text-[var(--destructive)] disabled:opacity-40"
                              aria-label={`Remove incoming link from ${item.sourceName}`}
                              onClick={() =>
                                void handleRemoveLink([{ entry: item.sourceEntry!, key: item.keyOnSource }])
                              }
                            >
                              <Trash2 size="0.75rem" />
                            </button>
                          </div>
                        ) : null}
                      </div>
                      {isEditing ? renderLinkEditor(Boolean(targetEntry)) : null}
                    </div>
                  );
                })
              }
            </CollapsibleSection>
          </div>
        )}
      </div>

      {/* Add ID link directly beside ID links */}
      {activeNode.nodeType !== "lorebook" && !effectiveOwner ? (
        <div className="space-y-1.5 border-t border-[var(--border)] pt-2 text-xs">
          <span className="block font-medium">Add ID link</span>
          <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
            Create a linked lore entry to add ID links for this {activeNode.nodeType === "persona" ? "persona" : "card"}
            .
          </p>
          {canCreateStub ? (
            <button
              type="button"
              className="mari-chrome-control mari-chrome-control--small"
              onClick={() => setStubCard(activeNode as LmEntityNode)}
            >
              <FileText size="0.75rem" />
              Create linked lore entry
            </button>
          ) : null}
          {bindableEntryOptions.length > 0 ? (
            <div className="space-y-1 pt-1">
              <span className="block text-[0.6875rem] text-[var(--muted-foreground)]">
                Or link an existing entry (represents):
              </span>
              <div className="flex gap-1.5">
                <LinkTargetPicker
                  value={bindStubEntryRef}
                  targets={bindableEntryOptions}
                  onChange={setBindStubEntryRef}
                  placeholder="Pick lorebook entry…"
                  fallbackClassName="mari-chrome-field min-w-0 flex-1 rounded px-2 py-1 text-xs"
                />
                <button
                  type="button"
                  disabled={!bindStubEntryRef || savingRefs.has(bindStubEntryRef)}
                  onClick={() => void handleBindStubEntry()}
                  className="mari-chrome-control mari-chrome-control--small shrink-0 disabled:opacity-50"
                >
                  Link existing entry
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {activeNode.nodeType !== "lorebook" && effectiveOwner ? (
        <div className="space-y-1.5 border-t border-[var(--border)] pt-2">
          <div className="flex items-center justify-between gap-2 text-xs font-medium">
            <span>Add ID link</span>
            {routeViaStub && cardStub ? (
              <span className="text-[0.625rem] font-normal text-[var(--muted-foreground)]">
                Saves on linked entry: {cardStub.name}
              </span>
            ) : null}
          </div>
          <div className="flex gap-1.5">
            <LinkTargetPicker
              value={addTargetRef}
              targets={linkTargetOptions}
              onChange={(value) => setAddTargetRef(value)}
              placeholder={
                linkTargetOptions.length > 0
                  ? "Pick entry, card, or persona…"
                  : `No eligible targets for "${linkRelation.trim() || "related_to"}"`
              }
              fallbackClassName="mari-chrome-field min-w-0 flex-1 rounded px-2 py-1 text-xs"
            />
            <RelationPicker
              ariaLabel="New link relation"
              value={linkRelation}
              onChange={changeLinkRelation}
              fallbackClassName="mari-chrome-field w-28 rounded px-1.5 py-1 text-xs"
            />
          </div>
          {/* A lateral has no direction to pick: it counts both ways from wherever it is stored. */}
          {isLateralRelation(linkRelation) ? null : (
            <div className="grid grid-cols-2 gap-1">
              <button
                type="button"
                className="mari-chrome-control mari-chrome-control--small justify-center text-[0.6875rem]"
                aria-pressed={linkDirection === "outgoing" || !canBidirectTarget}
                onClick={() => setLinkDirection("outgoing")}
              >
                This → Other
              </button>
              <button
                type="button"
                disabled={!canBidirectTarget}
                className="mari-chrome-control mari-chrome-control--small justify-center text-[0.6875rem] disabled:opacity-40"
                aria-pressed={canBidirectTarget && linkDirection === "incoming"}
                onClick={() => setLinkDirection("incoming")}
              >
                Other → This
              </button>
            </div>
          )}
          {pullChoices(linkRelation).length > 0 ? (
            <div className="flex items-center gap-1 text-[0.6875rem]">
              <span className="text-[var(--muted-foreground)]">Pull:</span>
              {renderPullChoice(linkRelation, addPull, setAddPull)}
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-2 rounded bg-[var(--background)]/40 px-2 py-1 text-[0.6875rem]">
            <span className="min-w-0 truncate text-[var(--muted-foreground)]">
              {isLateralRelation(linkRelation) ? (
                <>
                  <strong className="text-[var(--foreground)]">{addOwnerLabel}</strong> — {linkRelation} —{" "}
                  <strong className="text-[var(--foreground)]">{addTargetNode?.name ?? "Other"}</strong>
                </>
              ) : canBidirectTarget && linkDirection === "incoming" ? (
                <>
                  <strong className="text-[var(--foreground)]">{addTargetNode?.name ?? "Other"}</strong> —{" "}
                  {linkRelation} → <strong className="text-[var(--foreground)]">{addOwnerLabel}</strong>
                </>
              ) : (
                <>
                  <strong className="text-[var(--foreground)]">{addOwnerLabel}</strong> — {linkRelation} →{" "}
                  <strong className="text-[var(--foreground)]">{addTargetNode?.name ?? "Other"}</strong>
                </>
              )}
            </span>
            <button
              type="button"
              disabled={
                !addTargetRef ||
                savingRefs.has(effectiveOwner.ref) ||
                (addTargetNode ? savingRefs.has(addTargetNode.ref) : false)
              }
              onClick={() => void handleAddExplicit()}
              className="mari-chrome-control mari-chrome-control--small shrink-0 disabled:opacity-50"
            >
              <Link2 size="0.75rem" />
              Link by ID
            </button>
          </div>
        </div>
      ) : null}

      {/* Detected mentions */}
      {activeNode.nodeType !== "lorebook" ? (
        <div className="space-y-1.5 border-t border-[var(--border)] pt-2">
          <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs font-medium">
            <span>Detected mentions ({totalMentionsForActive})</span>
          </div>
          {!effectiveOwner && totalMentionsForActive > 0 ? (
            <div className="space-y-1">
              <RelationPicker
                ariaLabel="Promote mention as relation"
                value={linkRelation}
                onChange={changeLinkRelation}
                fallbackClassName="mari-chrome-field h-6 rounded px-1 text-[0.6875rem] text-[var(--foreground)]"
              />
              {isLateralRelation(linkRelation) ? null : (
                <div className="grid grid-cols-2 gap-1">
                  {(
                    [
                      ["outgoing", "This → Other"],
                      ["incoming", "Other → This"],
                    ] as const
                  ).map(([direction, label]) => (
                    <button
                      key={direction}
                      type="button"
                      className="mari-chrome-control mari-chrome-control--small justify-center text-[0.6875rem] disabled:opacity-40"
                      disabled={linkRelation.trim() === "represents" && direction !== "incoming"}
                      aria-pressed={linkDirection === direction}
                      onClick={() => setLinkDirection(direction)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          {totalMentionsForActive === 0 ? (
            <p className="text-[0.6875rem] text-[var(--muted-foreground)]">No unlinked mentions detected.</p>
          ) : (
            <div className="space-y-1.5">
              <CollapsibleSection
                title="Mention each other"
                count={mentionGroups.mutual.length}
                open={isSectionOpen("men-mutual", mentionGroups.mutual.length)}
                onToggle={() => toggleSection("men-mutual", isSectionOpen("men-mutual", mentionGroups.mutual.length))}
              >
                {() =>
                  mentionGroups.mutual.map((item) =>
                    renderMentionRow(
                      `mm-${item.otherRef}`,
                      item.otherRef,
                      `("${item.outEdge.matchedText}" / "${item.inEdge.matchedText}")`,
                    ),
                  )
                }
              </CollapsibleSection>

              <CollapsibleSection
                title={activeNode.nodeType === "lore" ? "This entry mentions →" : "Mentions →"}
                count={mentionGroups.outgoing.length}
                open={isSectionOpen("men-out", mentionGroups.outgoing.length)}
                onToggle={() => toggleSection("men-out", isSectionOpen("men-out", mentionGroups.outgoing.length))}
              >
                {() =>
                  mentionGroups.outgoing.map((edge, index) =>
                    renderMentionRow(
                      `mo-${edge.targetRef}|${index}`,
                      edge.targetRef,
                      edge.matchedText ? `(matches "${edge.matchedText}")` : "",
                    ),
                  )
                }
              </CollapsibleSection>

              <CollapsibleSection
                title="Mentioned by ←"
                count={mentionGroups.incoming.length}
                open={isSectionOpen("men-in", mentionGroups.incoming.length)}
                onToggle={() => toggleSection("men-in", isSectionOpen("men-in", mentionGroups.incoming.length))}
              >
                {() =>
                  mentionGroups.incoming.map(({ edge }, index) =>
                    renderMentionRow(
                      `mi-${edge.sourceRef}|${index}`,
                      edge.sourceRef,
                      edge.matchedText ? `(uses "${edge.matchedText}")` : "",
                    ),
                  )
                }
              </CollapsibleSection>
            </div>
          )}
        </div>
      ) : null}
    </aside>
  );
}
