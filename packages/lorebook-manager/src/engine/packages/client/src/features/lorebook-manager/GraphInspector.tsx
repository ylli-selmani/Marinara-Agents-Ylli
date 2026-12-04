import { computeEditedLinkUpdates, findRawRelationshipKey, linkNeedsSide, type NeedsSide } from "./link-edit-helpers";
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
  parseRelationshipValue,
  isImpliedMutualLink,
  parseEntityRef,
  representedCardIds,
  representedEntityRefs,
  representedPersonaIds,
  SYMMETRIC_RELATIONS,
  toRelationshipKey,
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
import { LM_RELATION_VALUES } from "../../../../shared/src/features/agents/lorebook-manager/relations.js";
import type { LmEntryPatch } from "./api";
import { LinkTargetPicker, RelationPicker, type LinkTargetOption } from "./pickers";
import { CUSTOM_TAG_VALUE, findTagOption, sameTag, tagGroupLabel, tagOptions } from "./tag-options";

export const RELATION_PRESETS = LM_RELATION_VALUES;

const SECTION_AUTO_COLLAPSE = 6;

type PromoteDirection = "outgoing" | "incoming" | "both";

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
  section: "mutual" | "outgoing" | "incoming";
  sourceRef: string;
  targetRef: string;
  relation: string;
  /** Relation when editing started; a mutual pair may hold a different relation on its reverse side. */
  initialRelation: string;
  needsSide: NeedsSide;
  initialNeedsSide: NeedsSide;
  bothWays: boolean;
  wasBothWays: boolean;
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
  const [linkDirection, setLinkDirection] = useState<PromoteDirection>("both");
  const [addTargetRef, setAddTargetRef] = useState<string>("");
  const [bindStubEntryRef, setBindStubEntryRef] = useState<string>("");
  const [editingLink, setEditingLink] = useState<EditingLinkState | null>(null);
  const [sectionOpenOverrides, setSectionOpenOverrides] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setAddTargetRef("");
    setBindStubEntryRef("");
    setEditingLink(null);
    if ((activeNode.nodeType === "character" || activeNode.nodeType === "persona") && !cardStub) {
      setLinkDirection("incoming");
    } else {
      setLinkDirection(SYMMETRIC_RELATIONS.has(linkRelation) ? "both" : "outgoing");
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

    const mutual: Array<{
      otherRef: string;
      otherName: string;
      outKey: string;
      outRel: string;
      inRel: string;
      otherEntry: LmEntryNode | null;
    }> = [];
    const outgoing: typeof outItems = [];
    const matchedIncoming = new Set<string>();

    for (const item of outItems) {
      const rev = inBySource.get(item.targetRef);
      if (rev && rev.targetRef === effectiveOwner?.ref) {
        matchedIncoming.add(item.targetRef);
        const other = allNodesByRef.get(item.targetRef);
        const reverseKey =
          other?.nodeType === "lore" ? findRawRelationshipKey(other, effectiveOwner?.ref ?? activeNode.ref) : null;
        mutual.push({
          otherRef: item.targetRef,
          otherName: item.targetName,
          outKey: item.key,
          outRel: item.relation,
          inRel: other?.nodeType === "lore" && reverseKey ? other.relationships[reverseKey]! : rev.edge.relation,
          otherEntry: other?.nodeType === "lore" ? other : null,
        });
      } else {
        outgoing.push(item);
      }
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
      incoming.push({
        sourceRef,
        sourceName: sourceNode?.name ?? sourceRef,
        targetRef,
        relation: sourceEntry?.relationships[findRawRelationshipKey(sourceEntry, targetRef) ?? ""] ?? edge.relation,
        sourceEntry,
        keyOnSource: findRawRelationshipKey(sourceEntry, targetRef) ?? toRelationshipKey(targetRef),
      });
    }

    return { mutual, outgoing, incoming };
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
    const existingRefs = new Set([
      activeNode.ref,
      effectiveOwner.ref,
      ...explicitGroups.mutual.map((item) => item.otherRef),
      ...explicitGroups.outgoing.map((item) => item.targetRef),
    ]);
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
        return candidate.nodeType === "lore";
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
    const choices: Array<{ side: NeedsSide; label: string }> = [
      { side: "none", label: "None" },
      { side: "source", label: `${sourceName} needs ${targetName}` },
      ...(target?.nodeType === "lore" ? [{ side: "target" as const, label: `${targetName} needs ${sourceName}` }] : []),
    ];
    return (
      <div className="flex w-full flex-wrap items-center gap-1 text-amber-500">
        <span>Needs gate:</span>
        {choices.map(({ side, label }) => (
          <button
            key={side}
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            aria-pressed={editingLink.needsSide === side}
            disabled={side === "none" && editingLink.relation.trim() === "needs"}
            onClick={() => setEditingLink({ ...editingLink, needsSide: side })}
          >
            {label}
          </button>
        ))}
        {editingLink.needsSide === "both" ? (
          <p>Deadlock: both entries currently require each other — pick one side or None.</p>
        ) : null}
      </div>
    );
  };

  const openLinkEditor = (
    section: EditingLinkState["section"],
    sourceRef: string,
    targetRef: string,
    raw: string,
    mutual: boolean,
  ) => {
    const sourceNode = allNodesByRef.get(sourceRef);
    const targetNode = allNodesByRef.get(targetRef);
    const sourceEntry = sourceNode?.nodeType === "lore" ? sourceNode : null;
    const targetEntry = targetNode?.nodeType === "lore" ? targetNode : null;
    const needsSide = linkNeedsSide(sourceEntry, targetRef, targetEntry);
    const relation = parseRelationshipValue(raw).relation ?? "needs";
    setEditingLink({
      ownerRef: effectiveOwner?.ref ?? activeNode.ref,
      section,
      sourceRef,
      targetRef,
      relation,
      initialRelation: relation,
      needsSide,
      initialNeedsSide: needsSide,
      bothWays: mutual && relation !== "needs",
      wasBothWays: mutual,
    });
  };

  const changeEditedRelation = (value: string) => {
    if (!editingLink) return;
    setEditingLink({
      ...editingLink,
      relation: value,
      bothWays: value.trim() === "needs" ? false : editingLink.bothWays,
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
    if (nextRel.trim() === "needs") setLinkDirection((current) => (current === "both" ? "outgoing" : current));
    if (nextRel.trim() === "represents") {
      setLinkDirection(activeNode.nodeType === "lore" ? "outgoing" : "incoming");
    } else {
      setLinkDirection((current) =>
        SYMMETRIC_RELATIONS.has(nextRel) ? "both" : current === "both" ? "outgoing" : current,
      );
    }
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
    if (linkDirection === "both" && rel !== "needs") {
      if (findRawRelationshipKey(srcEntry, dstEntry.ref) || findRawRelationshipKey(dstEntry, srcEntry.ref)) {
        toast.error("Link already exists; edit it under ID links.");
        return;
      }
      await onBatchSaveRelationships([
        { entry: srcEntry, relationships: { ...srcEntry.relationships, [toRelationshipKey(dstEntry.ref)]: rel } },
        { entry: dstEntry, relationships: { ...dstEntry.relationships, [toRelationshipKey(srcEntry.ref)]: rel } },
      ]);
      return;
    }
    if (linkDirection === "outgoing") {
      if (findRawRelationshipKey(srcEntry, dstEntry.ref)) {
        toast.error("Link already exists; edit it under ID links.");
        return;
      }
      await onSaveRelationships(srcEntry, {
        ...srcEntry.relationships,
        [toRelationshipKey(dstEntry.ref)]:
          rel === "needs" ? formatRelationshipValue(null, entryNeedsGates(srcEntry.relationships).mode) : rel,
      });
      return;
    }
    if (findRawRelationshipKey(dstEntry, srcEntry.ref)) {
      toast.error("Link already exists; edit it under ID links.");
      return;
    }
    await onSaveRelationships(dstEntry, {
      ...dstEntry.relationships,
      [toRelationshipKey(srcEntry.ref)]:
        rel === "needs" ? formatRelationshipValue(null, entryNeedsGates(dstEntry.relationships).mode) : rel,
    });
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

    if (!srcEntry && (linkDirection === "outgoing" || linkDirection === "both" || activeNode.nodeType !== "lore")) {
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

  const handleRemoveExplicit = async (entryNode: LmEntryNode, key: string) => {
    const nextRelationships = { ...entryNode.relationships };
    delete nextRelationships[key];
    await onSaveRelationships(entryNode, nextRelationships);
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
    let saved: boolean;
    if (linkDirection === "both" && rel !== "represents" && rel !== "needs") {
      const reverseKey =
        findRawRelationshipKey(targetNode, effectiveOwner.ref) ?? toRelationshipKey(effectiveOwner.ref);
      saved = await onBatchSaveRelationships([
        {
          entry: effectiveOwner,
          relationships: {
            ...effectiveOwner.relationships,
            [findRawRelationshipKey(effectiveOwner, targetNode.ref) ?? toRelationshipKey(targetNode.ref)]: rel,
          },
        },
        { entry: targetNode, relationships: { ...targetNode.relationships, [reverseKey]: rel } },
      ]);
    } else if (linkDirection === "incoming" && rel !== "represents") {
      if (findRawRelationshipKey(targetNode, effectiveOwner.ref)) {
        toast.error(`${targetNode.name} already links to ${effectiveOwner.name}. Edit it under "Linking to this".`);
        return;
      }
      saved = await onSaveRelationships(targetNode, {
        ...targetNode.relationships,
        [toRelationshipKey(effectiveOwner.ref)]:
          rel === "needs" ? formatRelationshipValue(null, entryNeedsGates(targetNode.relationships).mode) : rel,
      });
    } else {
      const relKey = findRawRelationshipKey(effectiveOwner, targetNode.ref) ?? toRelationshipKey(targetNode.ref);
      saved = await onSaveRelationships(effectiveOwner, {
        ...effectiveOwner.relationships,
        [relKey]: rel === "needs" ? formatRelationshipValue(null, ownerNeeds.mode) : rel,
      });
    }
    if (!saved) return;
    if (activeNode.nodeType !== "lore" && cardStub) {
      toast.success(`Saved link on ${cardStub.name}`);
    }
    setAddTargetRef("");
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
    const { sourceRef, targetRef, relation } = editingLink;
    // Two saves in a row: a double click would interleave them from stale relationships and could drop the link.
    if (savingRefs.has(sourceRef) || savingRefs.has(targetRef)) return;
    const sourceNode = allNodesByRef.get(sourceRef);
    const targetNode = allNodesByRef.get(targetRef);
    const sourceEntry = sourceNode?.nodeType === "lore" ? sourceNode : null;
    const targetEntry = targetNode?.nodeType === "lore" ? targetNode : null;
    const sourceKey = findRawRelationshipKey(sourceEntry, targetRef);
    if (!sourceEntry || !targetEntry || !sourceKey) {
      toast.error("That link changed or was removed.");
      setEditingLink(null);
      return;
    }
    // Two separate saves: write the new direction first and drop the old one only after that succeeded,
    // so a failure leaves a duplicate link at worst, never no link at all.
    const targetKey = findRawRelationshipKey(targetEntry, sourceRef) ?? toRelationshipKey(sourceRef);
    const targetNeeds = parseRelationshipValue(targetEntry.relationships[targetKey] ?? "").needs;
    const nextTarget = {
      ...targetEntry.relationships,
      [targetKey]: formatRelationshipValue(
        relation === "needs" ? parseRelationshipValue(targetEntry.relationships[targetKey] ?? "").relation : relation,
        relation === "needs" ? entryNeedsGates(targetEntry.relationships).mode : targetNeeds,
      ),
    };
    if (!(await onSaveRelationships(targetEntry, nextTarget))) return;
    const nextSource = { ...sourceEntry.relationships };
    const sourceNeeds = parseRelationshipValue(sourceEntry.relationships[sourceKey] ?? "").needs;
    if (relation !== "needs" && sourceNeeds) nextSource[sourceKey] = formatRelationshipValue(null, sourceNeeds);
    else delete nextSource[sourceKey];
    if (!(await onSaveRelationships(sourceEntry, nextSource))) return;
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
    explicitGroups.mutual.length + explicitGroups.outgoing.length + explicitGroups.incoming.length;

  const relatedCardsForDedup = useMemo(() => {
    if (activeNode.nodeType !== "lore") return [];
    const ids = new Set<string>(activeNode.characterFilterIds);
    const maybeAdd = (ref: string) => {
      const parsed = parseEntityRef(ref);
      if (parsed?.kind === "char") ids.add(parsed.id);
    };
    for (const item of explicitGroups.mutual) maybeAdd(item.otherRef);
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
            (linkDirection === "both"
              ? `${displaySrc} ↔ ${linkRelation} ↔ ${displayDst}`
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
                const relationships = Object.fromEntries(
                  Object.entries(effectiveOwner.relationships).map(([key, raw]) => {
                    const parsed = parseRelationshipValue(raw);
                    return [
                      key,
                      parsed.needs ? formatRelationshipValue(parsed.relation, value === "any" ? "any" : "all") : raw,
                    ];
                  }),
                );
                void onSaveRelationships(effectiveOwner, relationships);
              }}
            />
          </label>
        ) : null}
        {totalExplicitForActive === 0 ? (
          <p className="text-[0.6875rem] text-[var(--muted-foreground)]">No explicit ID links yet.</p>
        ) : (
          <div className="space-y-1.5">
            <CollapsibleSection
              title="Mutual ↔"
              count={explicitGroups.mutual.length}
              open={isSectionOpen("exp-mutual", explicitGroups.mutual.length)}
              onToggle={() => toggleSection("exp-mutual", isSectionOpen("exp-mutual", explicitGroups.mutual.length))}
            >
              {() =>
                explicitGroups.mutual.map((item) => {
                  const rowId = `mut-${item.outKey}`;
                  const outParsed = parseRelationshipValue(item.outRel);
                  const inParsed = parseRelationshipValue(item.inRel);
                  const relationLabel =
                    outParsed.relation && inParsed.relation && outParsed.relation === inParsed.relation
                      ? `${outParsed.relation} ↔`
                      : outParsed.relation || inParsed.relation
                        ? `${outParsed.relation ?? "—"} ↔ ${inParsed.relation ?? "—"}`
                        : "↔";
                  const ownerRef = effectiveOwner?.ref ?? activeNode.ref;
                  const isEditing =
                    editingLink?.ownerRef === ownerRef &&
                    editingLink.section === "mutual" &&
                    editingLink.sourceRef === ownerRef &&
                    editingLink.targetRef === item.otherRef;
                  const targetCanBeBidirect =
                    isEditing && allNodesByRef.get(editingLink.targetRef)?.nodeType === "lore";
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
                            ({relationLabel})
                            {outParsed.needs || inParsed.needs ? (
                              <span
                                className={`ml-1 rounded border border-amber-500/50 px-1 text-[0.6rem] ${outParsed.needs && inParsed.needs ? "text-orange-500" : "text-amber-500"}`}
                                title={
                                  outParsed.needs && inParsed.needs
                                    ? "Mutual needs deadlocks both entries — edit to pick one direction"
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
                        {effectiveOwner ? (
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              className="p-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                              aria-label={`Edit link to ${item.otherName}`}
                              onClick={() =>
                                openLinkEditor("mutual", effectiveOwner.ref, item.otherRef, item.outRel, true)
                              }
                            >
                              <Pencil size="0.72rem" />
                            </button>
                            <button
                              type="button"
                              disabled={savingRefs.has(effectiveOwner.ref)}
                              className="p-1 text-[var(--destructive)] disabled:opacity-40"
                              aria-label={`Remove link to ${item.otherName}`}
                              onClick={() => void handleRemoveExplicit(effectiveOwner, item.outKey)}
                            >
                              <Trash2 size="0.75rem" />
                            </button>
                          </div>
                        ) : null}
                      </div>
                      {isEditing && editingLink ? (
                        <div className="flex flex-wrap items-center gap-1 border-t border-[var(--border)] pt-1.5 text-[0.6875rem]">
                          <RelationPicker
                            ariaLabel="Edit relation type"
                            value={editingLink.relation}
                            onChange={changeEditedRelation}
                            fallbackClassName="mari-chrome-field h-6 flex-1 rounded px-1 text-[0.6875rem]"
                          />
                          {renderNeedsGate()}
                          {targetCanBeBidirect ? (
                            <label className="flex items-center gap-1">
                              <input
                                type="checkbox"
                                checked={editingLink.bothWays}
                                disabled={editingLink.relation.trim() === "needs"}
                                onChange={(event) => setEditingLink({ ...editingLink, bothWays: event.target.checked })}
                              />
                              <span>Both ways</span>
                            </label>
                          ) : null}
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
                      ) : null}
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
                  const targetCanBeBidirect =
                    isEditing && allNodesByRef.get(editingLink.targetRef)?.nodeType === "lore";
                  return (
                    <div key={rowId} className="space-y-1 rounded border border-[var(--border)] px-2 py-1 text-xs">
                      <div className="flex items-center justify-between gap-1">
                        <button
                          type="button"
                          className="min-w-0 flex-1 truncate text-left hover:underline"
                          onClick={() => onNavigate(item.targetRef)}
                        >
                          <span className="text-[var(--muted-foreground)]">
                            {renderRelationship(item.relation)}{" "}
                            {isImpliedMutualLink(item.targetRef, item.relation) ? "↔" : "→"}{" "}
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
                                openLinkEditor("outgoing", effectiveOwner.ref, item.targetRef, item.relation, false)
                              }
                            >
                              <Pencil size="0.72rem" />
                            </button>
                            <button
                              type="button"
                              disabled={savingRefs.has(effectiveOwner.ref)}
                              className="p-1 text-[var(--destructive)] disabled:opacity-40"
                              aria-label={`Remove link to ${item.targetName}`}
                              onClick={() => void handleRemoveExplicit(effectiveOwner, item.key)}
                            >
                              <Trash2 size="0.75rem" />
                            </button>
                          </div>
                        ) : null}
                      </div>
                      {isEditing && editingLink ? (
                        <div className="flex flex-wrap items-center gap-1 border-t border-[var(--border)] pt-1.5 text-[0.6875rem]">
                          <RelationPicker
                            ariaLabel="Edit relation type"
                            value={editingLink.relation}
                            onChange={changeEditedRelation}
                            fallbackClassName="mari-chrome-field h-6 flex-1 rounded px-1 text-[0.6875rem]"
                          />
                          {renderNeedsGate()}
                          {targetCanBeBidirect ? (
                            <>
                              <button
                                type="button"
                                title="Flip direction (make other entry own the link)"
                                className="mari-chrome-control mari-chrome-control--small"
                                onClick={() => void handleFlipEditedLink()}
                              >
                                <ArrowLeftRight size="0.7rem" />
                                Flip
                              </button>
                              <label className="flex items-center gap-1">
                                <input
                                  type="checkbox"
                                  checked={editingLink.bothWays}
                                  disabled={editingLink.relation.trim() === "needs"}
                                  onChange={(event) =>
                                    setEditingLink({ ...editingLink, bothWays: event.target.checked })
                                  }
                                />
                                <span>Both ways</span>
                              </label>
                            </>
                          ) : null}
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
                      ) : null}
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
                  const targetCanBeBidirect =
                    isEditing && allNodesByRef.get(editingLink.targetRef)?.nodeType === "lore";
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
                            {isImpliedMutualLink(item.targetRef, item.relation) ? "↔" : "—"}{" "}
                            {renderRelationship(item.relation)}{" "}
                            {isImpliedMutualLink(item.targetRef, item.relation) ? "↔" : "→"} this
                          </span>
                        </button>
                        {item.sourceEntry ? (
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              className="p-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                              aria-label={`Edit link from ${item.sourceName}`}
                              onClick={() =>
                                openLinkEditor("incoming", item.sourceRef, item.targetRef, item.relation, false)
                              }
                            >
                              <Pencil size="0.72rem" />
                            </button>
                            <button
                              type="button"
                              disabled={savingRefs.has(item.sourceEntry.ref)}
                              className="p-1 text-[var(--destructive)] disabled:opacity-40"
                              aria-label={`Remove incoming link from ${item.sourceName}`}
                              onClick={() => void handleRemoveExplicit(item.sourceEntry!, item.keyOnSource)}
                            >
                              <Trash2 size="0.75rem" />
                            </button>
                          </div>
                        ) : null}
                      </div>
                      {isEditing && editingLink ? (
                        <div className="flex flex-wrap items-center gap-1 border-t border-[var(--border)] pt-1.5 text-[0.6875rem]">
                          <RelationPicker
                            ariaLabel="Edit relation type"
                            value={editingLink.relation}
                            onChange={changeEditedRelation}
                            fallbackClassName="mari-chrome-field h-6 flex-1 rounded px-1 text-[0.6875rem]"
                          />
                          {renderNeedsGate()}
                          {targetCanBeBidirect ? (
                            <>
                              <button
                                type="button"
                                title="Flip direction"
                                className="mari-chrome-control mari-chrome-control--small"
                                onClick={() => void handleFlipEditedLink()}
                              >
                                <ArrowLeftRight size="0.7rem" />
                                Flip
                              </button>
                              <label className="flex items-center gap-1">
                                <input
                                  type="checkbox"
                                  checked={editingLink.bothWays}
                                  disabled={editingLink.relation.trim() === "needs"}
                                  onChange={(event) =>
                                    setEditingLink({ ...editingLink, bothWays: event.target.checked })
                                  }
                                />
                                <span>Both ways</span>
                              </label>
                            </>
                          ) : null}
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
                      ) : null}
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
          <div className="grid grid-cols-3 gap-1">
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
            <button
              type="button"
              disabled={!canBidirectTarget || linkRelation.trim() === "needs"}
              className="mari-chrome-control mari-chrome-control--small justify-center text-[0.6875rem] disabled:opacity-40"
              aria-pressed={canBidirectTarget && linkDirection === "both"}
              onClick={() => setLinkDirection("both")}
            >
              Both ↔
            </button>
          </div>
          <div className="flex items-center justify-between gap-2 rounded bg-[var(--background)]/40 px-2 py-1 text-[0.6875rem]">
            <span className="min-w-0 truncate text-[var(--muted-foreground)]">
              {canBidirectTarget && linkDirection === "both" ? (
                <>
                  <strong className="text-[var(--foreground)]">{addOwnerLabel}</strong> ↔ {linkRelation} ↔{" "}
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
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    ["outgoing", "This → Other"],
                    ["incoming", "Other → This"],
                    ["both", "Both ↔"],
                  ] as const
                ).map(([direction, label]) => (
                  <button
                    key={direction}
                    type="button"
                    className="mari-chrome-control mari-chrome-control--small justify-center text-[0.6875rem] disabled:opacity-40"
                    disabled={
                      (linkRelation.trim() === "represents" && direction !== "incoming") ||
                      (linkRelation.trim() === "needs" && direction === "both")
                    }
                    aria-pressed={linkDirection === direction}
                    onClick={() => setLinkDirection(direction)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {totalMentionsForActive === 0 ? (
            <p className="text-[0.6875rem] text-[var(--muted-foreground)]">No unlinked mentions detected.</p>
          ) : (
            <div className="space-y-1.5">
              <CollapsibleSection
                title="Mutual mentions ↔"
                count={mentionGroups.mutual.length}
                open={isSectionOpen("men-mutual", mentionGroups.mutual.length)}
                onToggle={() => toggleSection("men-mutual", isSectionOpen("men-mutual", mentionGroups.mutual.length))}
              >
                {() =>
                  mentionGroups.mutual.map((item) =>
                    renderMentionRow(
                      `mm-${item.otherRef}`,
                      item.otherRef,
                      `("${item.outEdge.matchedText}" ↔ "${item.inEdge.matchedText}")`,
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
