import { StubEntryModal } from "./StubEntryModal";
import { LmSelect } from "./LmSelect";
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
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { LM_RELATION_VALUES } from "../../../../shared/src/features/agents/lorebook-manager/relations.js";
import type { LmEntryPatch } from "./api";
import { LinkTargetPicker, RelationPicker, type LinkTargetOption } from "./pickers";

export const RELATION_PRESETS = LM_RELATION_VALUES;

const TAG_OVERRIDES = [
  "",
  "lore",
  "character",
  "location",
  "faction",
  "item",
  "creature",
  "species",
  "ability",
  "quest",
] as const;
const SECTION_AUTO_COLLAPSE = 6;

type PromoteDirection = "outgoing" | "incoming" | "both";

function nodeSnippet(node: LmGraphNode | undefined): string {
  if (!node) return "";
  const raw = (node.description || (node.nodeType === "lore" ? node.content : "")).replace(/\s+/g, " ").trim();
  return raw.length > 220 ? `${raw.slice(0, 219)}…` : raw;
}

function parseTagList(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function findRawRelationshipKey(entry: LmEntryNode | null | undefined, targetRef: string): string | null {
  if (!entry) return null;
  for (const key of Object.keys(entry.relationships)) {
    if (parseEntityRef(key)?.ref === targetRef) return key;
  }
  return null;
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
  savingRef: string | null;
  /** Resolves `true` only when every update was saved. */
  onSaveRelationships: (entry: LmEntryNode, nextRelationships: Record<string, string>) => Promise<boolean>;
  /** Resolves `true` only when every update was saved. */
  onBatchSaveRelationships: (
    updates: Array<{ entry: LmEntryNode; relationships: Record<string, string> }>,
  ) => Promise<boolean>;
  onUpdateEntry: (entry: LmEntryNode, patch: LmEntryPatch) => Promise<void>;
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
  savingRef,
  onSaveRelationships,
  onBatchSaveRelationships,
  onUpdateEntry,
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
  const [relationDraft, setRelationDraft] = useState<string>("related_to");
  const [promoteDirection, setPromoteDirection] = useState<PromoteDirection>("both");
  const [addTargetRef, setAddTargetRef] = useState<string>("");
  const [addRelation, setAddRelation] = useState<string>("related_to");
  const [addDirection, setAddDirection] = useState<PromoteDirection>("both");
  const [bindStubEntryRef, setBindStubEntryRef] = useState<string>("");
  const [editingLink, setEditingLink] = useState<EditingLinkState | null>(null);
  const [sectionOpenOverrides, setSectionOpenOverrides] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setAddTargetRef("");
    setBindStubEntryRef("");
    setEditingLink(null);
    if ((activeNode.nodeType === "character" || activeNode.nodeType === "persona") && !cardStub) {
      setPromoteDirection("incoming");
    } else {
      setPromoteDirection(SYMMETRIC_RELATIONS.has(relationDraft) ? "both" : "outgoing");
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
          relation.trim().toLowerCase() === "represents"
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
    if (activeNode.nodeType !== "lore" && effectiveOwner) {
      for (const edge of payload.explicitEdges) {
        if (
          edge.targetRef === activeNode.ref &&
          edge.sourceRef !== effectiveOwner.ref &&
          edge.relation.trim().toLowerCase() !== "represents" &&
          !inBySource.has(edge.sourceRef)
        ) {
          inBySource.set(edge.sourceRef, { edge, targetRef: activeNode.ref });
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
        mutual.push({
          otherRef: item.targetRef,
          otherName: item.targetName,
          outKey: item.key,
          outRel: item.relation,
          inRel: rev.edge.relation,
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
        relation: edge.relation,
        sourceEntry,
        keyOnSource: findRawRelationshipKey(sourceEntry, targetRef) ?? toRelationshipKey(targetRef),
      });
    }

    return { mutual, outgoing, incoming };
  }, [activeNode.nodeType, activeNode.ref, allNodesByRef, effectiveOwner, payload.explicitEdges]);

  const mentionGroups = useMemo(() => {
    if (activeNode.nodeType === "lorebook") {
      return {
        mutual: [] as Array<{ otherRef: string; otherName: string; outEdge: LmGraphEdge; inEdge: LmGraphEdge }>,
        outgoing: [] as LmGraphEdge[],
        incoming: [] as Array<{ edge: LmGraphEdge; sourceEntry: LmEntryNode | null }>,
      };
    }

    const outByTarget = new Map<string, LmGraphEdge>();
    const inBySource = new Map<string, LmGraphEdge>();
    for (const edge of payload.mentionEdges) {
      if (edge.sourceRef === activeNode.ref) outByTarget.set(edge.targetRef, edge);
      else if (edge.targetRef === activeNode.ref) inBySource.set(edge.sourceRef, edge);
    }

    const mutual: Array<{ otherRef: string; otherName: string; outEdge: LmGraphEdge; inEdge: LmGraphEdge }> = [];
    const outgoing: LmGraphEdge[] = [];
    const matchedIn = new Set<string>();

    for (const [targetRef, outEdge] of outByTarget) {
      const inEdge = inBySource.get(targetRef);
      if (inEdge) {
        matchedIn.add(targetRef);
        mutual.push({
          otherRef: targetRef,
          otherName: allNodesByRef.get(targetRef)?.name ?? targetRef,
          outEdge,
          inEdge,
        });
      } else {
        outgoing.push(outEdge);
      }
    }

    const incoming: Array<{ edge: LmGraphEdge; sourceEntry: LmEntryNode | null }> = [];
    for (const [sourceRef, edge] of inBySource) {
      if (matchedIn.has(sourceRef)) continue;
      const sourceNode = allNodesByRef.get(sourceRef);
      incoming.push({
        edge,
        sourceEntry: sourceNode?.nodeType === "lore" ? sourceNode : null,
      });
    }

    return { mutual, outgoing, incoming };
  }, [activeNode, allNodesByRef, payload.mentionEdges]);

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
      const isCardStub = representedCardIds(target.relationships).length > 0;
      const isPersonaStub = representedPersonaIds(target.relationships).length > 0;
      return {
        ref: target.ref,
        name: target.name,
        nodeType: "lore",
        lorebookName: isCardStub
          ? `Card stub · ${target.lorebookName}`
          : isPersonaStub
            ? `Persona stub · ${target.lorebookName}`
            : target.lorebookName,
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
  }, [activeNode.nodeType, activeNode.ref, cardStub, payload.nodes]);

  const linkableTargets = useMemo(() => {
    if (activeNode.nodeType === "lorebook" || !effectiveOwner) return [];
    const existingRefs = new Set([
      activeNode.ref,
      effectiveOwner.ref,
      ...explicitGroups.mutual.map((item) => item.otherRef),
      ...explicitGroups.outgoing.map((item) => item.targetRef),
    ]);
    const allowRepresentsTargets = activeNode.nodeType === "lore" && addRelation.trim() === "represents";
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
    addRelation,
    effectiveOwner,
    explicitGroups,
    payload.nodes,
    stubByEntityRef,
  ]);

  const linkTargetOptions = useMemo<LinkTargetOption[]>(
    () => linkableTargets.flatMap((target) => toLinkTargetOption(target) ?? []),
    [linkableTargets],
  );

  const addTargetNode = addTargetRef ? allNodesByRef.get(addTargetRef) : undefined;
  const routeViaStub = Boolean((activeNode.nodeType === "character" || activeNode.nodeType === "persona") && cardStub);
  const canBidirectTarget =
    Boolean(effectiveOwner) && addTargetNode?.nodeType === "lore" && addRelation.trim() !== "represents";
  const addOwnerLabel = effectiveOwner ? effectiveOwner.name : activeNode.name;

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

  const handlePromoteMention = async (otherRef: string) => {
    const otherNode = allNodesByRef.get(otherRef);
    const rel = relationDraft.trim() || "related_to";
    if (!otherNode || otherNode.nodeType === "lorebook") return;
    const srcEntry = effectiveOwner;
    const dstEntry = otherNode.nodeType === "lore" ? otherNode : (stubByEntityRef.get(otherRef) ?? null);

    if (rel === "represents") {
      if (promoteDirection === "outgoing" && activeNode.nodeType === "lore" && otherNode.nodeType !== "lore") {
        if (findRawRelationshipKey(activeNode, otherRef)) {
          toast.error("Link already exists; edit it under ID links.");
          return;
        }
        await onSaveRelationships(activeNode, { ...activeNode.relationships, [toRelationshipKey(otherRef)]: rel });
        await maybeAutoExcludeCardForRepresents(activeNode, otherRef, rel);
      } else if (promoteDirection === "incoming" && otherNode.nodeType === "lore" && activeNode.nodeType !== "lore") {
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
    if (promoteDirection === "both") {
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
    if (promoteDirection === "outgoing") {
      if (findRawRelationshipKey(srcEntry, dstEntry.ref)) {
        toast.error("Link already exists; edit it under ID links.");
        return;
      }
      await onSaveRelationships(srcEntry, { ...srcEntry.relationships, [toRelationshipKey(dstEntry.ref)]: rel });
      return;
    }
    if (findRawRelationshipKey(dstEntry, srcEntry.ref)) {
      toast.error("Link already exists; edit it under ID links.");
      return;
    }
    await onSaveRelationships(dstEntry, { ...dstEntry.relationships, [toRelationshipKey(srcEntry.ref)]: rel });
  };

  const canPromoteForOther = (otherRef: string): { allowed: boolean; reason?: string } => {
    const otherNode = allNodesByRef.get(otherRef);
    const rel = relationDraft.trim() || "related_to";
    if (!otherNode || otherNode.nodeType === "lorebook") return { allowed: false };
    const srcEntry = effectiveOwner;
    const dstEntry = otherNode.nodeType === "lore" ? otherNode : (stubByEntityRef.get(otherRef) ?? null);

    if (rel === "represents") {
      if (promoteDirection === "outgoing" && activeNode.nodeType === "lore" && otherNode.nodeType !== "lore") {
        return { allowed: true };
      }
      if (promoteDirection === "incoming" && otherNode.nodeType === "lore" && activeNode.nodeType !== "lore") {
        return { allowed: true };
      }
      return { allowed: false, reason: "represents only binds one lore entry to one card or persona" };
    }

    if (
      !srcEntry &&
      (promoteDirection === "outgoing" || promoteDirection === "both" || activeNode.nodeType !== "lore")
    ) {
      return {
        allowed: false,
        reason: `Create a stub for this ${activeNode.nodeType === "persona" ? "persona" : "card"} first`,
      };
    }
    if (!dstEntry) {
      return {
        allowed: false,
        reason: `Create a stub for ${otherNode.name} first to link it`,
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
    toast.success(`Bound ${targetNode.name} as stub for ${activeNode.name}`);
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
    const rel = addRelation.trim() || "related_to";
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

    let saved: boolean;
    if (addDirection === "both" && rel !== "represents") {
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
    } else if (addDirection === "incoming" && rel !== "represents") {
      if (findRawRelationshipKey(targetNode, effectiveOwner.ref)) {
        toast.error(`${targetNode.name} already links to ${effectiveOwner.name}. Edit it under "Linking to this".`);
        return;
      }
      saved = await onSaveRelationships(targetNode, {
        ...targetNode.relationships,
        [toRelationshipKey(effectiveOwner.ref)]: rel,
      });
    } else {
      const relKey = findRawRelationshipKey(effectiveOwner, targetNode.ref) ?? toRelationshipKey(targetNode.ref);
      saved = await onSaveRelationships(effectiveOwner, {
        ...effectiveOwner.relationships,
        [relKey]: rel,
      });
    }
    if (!saved) return;
    if (activeNode.nodeType !== "lore" && cardStub) {
      toast.success(`Saved link on stub ${cardStub.name}`);
    }
    setAddTargetRef("");
  };

  const handleSaveEditedLink = async () => {
    if (!editingLink) return;
    const { sourceRef, targetRef, relation, initialRelation, bothWays, wasBothWays } = editingLink;
    const sourceNode = allNodesByRef.get(sourceRef);
    const targetNode = allNodesByRef.get(targetRef);
    const sourceEntry = sourceNode?.nodeType === "lore" ? sourceNode : null;
    const targetEntry = targetNode?.nodeType === "lore" ? targetNode : null;
    const sourceKey = findRawRelationshipKey(sourceEntry, targetRef);
    if (!sourceEntry || !sourceKey) {
      toast.error("That link changed or was removed.");
      setEditingLink(null);
      return;
    }

    const updates = new Map<string, { entry: LmEntryNode; relationships: Record<string, string> }>();
    const ensure = (entry: LmEntryNode) => {
      if (!updates.has(entry.ref)) {
        updates.set(entry.ref, { entry, relationships: { ...entry.relationships } });
      }
      return updates.get(entry.ref)!.relationships;
    };

    ensure(sourceEntry)[sourceKey] = relation;
    if (targetEntry) {
      const targetRels = ensure(targetEntry);
      const revKey = findRawRelationshipKey(targetEntry, sourceRef);
      // An unchanged mutual pair keeps its own reverse relation (A owns B / B related_to A stays that way);
      // the reverse side is only rewritten when Both ways is newly applied or the relation was edited.
      if (bothWays && (!wasBothWays || relation !== initialRelation)) {
        targetRels[revKey ?? toRelationshipKey(sourceRef)] = relation;
      } else if (!bothWays && wasBothWays && revKey) {
        delete targetRels[revKey];
      }
    }
    const saved = await onBatchSaveRelationships([...updates.values()]);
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
    const nextTarget = { ...targetEntry.relationships, [targetKey]: relation };
    if (!(await onSaveRelationships(targetEntry, nextTarget))) return;
    const nextSource = { ...sourceEntry.relationships };
    delete nextSource[sourceKey];
    if (!(await onSaveRelationships(sourceEntry, nextSource))) return;
    clearEditingLinkIfCurrent(sourceRef, targetRef);
  };

  const activeTags = activeNode.nodeType === "lore" ? parseTagList(activeNode.tag) : [];
  const primaryTag = activeTags[0] ?? "";
  const extraTagChoices = TAG_OVERRIDES.filter((token) => token && !activeTags.includes(token));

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
              ? `Card stub · ${otherNode.lorebookName}`
              : representedPersonaIds(otherNode.relationships).length > 0
                ? `Persona stub · ${otherNode.lorebookName}`
                : otherNode.lorebookName
            : "";
    const preview = nodeSnippet(otherNode);
    const eligibility = canPromoteForOther(otherRef);
    const effectiveOther =
      otherNode && otherNode.nodeType !== "lore" && relationDraft.trim() !== "represents"
        ? (stubByEntityRef.get(otherRef) ?? otherNode)
        : otherNode;
    const targetOwnerRef =
      promoteDirection === "incoming" ? (effectiveOther?.ref ?? otherRef) : (effectiveOwner?.ref ?? activeNode.ref);
    const displaySrc = relationDraft.trim() === "represents" || !effectiveOwner ? activeNode.name : effectiveOwner.name;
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
          disabled={!eligibility.allowed || savingRef === targetOwnerRef}
          title={
            eligibility.reason ??
            (promoteDirection === "both"
              ? `${displaySrc} ↔ ${relationDraft} ↔ ${displayDst}`
              : promoteDirection === "incoming"
                ? `${displayDst} — ${relationDraft} → ${displaySrc}`
                : `${displaySrc} — ${relationDraft} → ${displayDst}`)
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
        className={`flex items-start justify-between gap-2 ${floating ? "cursor-grab active:cursor-grabbing select-none" : ""}`}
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
        <div className="min-w-0 flex-1">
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
        <div className="flex shrink-0 items-center gap-1">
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
                disabled={savingRef === activeNode.ref}
                value={TAG_OVERRIDES.includes(primaryTag as (typeof TAG_OVERRIDES)[number]) ? primaryTag : "__custom__"}
                onChange={(nextValue) => {
                  const nextFirst = nextValue;
                  if (nextFirst === "__custom__") return;
                  const nextTags = nextFirst ? [nextFirst, ...activeTags.slice(1).filter((t) => t !== nextFirst)] : [];
                  void onUpdateEntry(activeNode, { tag: nextTags.join(", ") });
                }}
                className="mari-chrome-field h-6 rounded px-1.5 text-[0.6875rem] text-[var(--foreground)]"
                options={[
                  ...TAG_OVERRIDES.map((tag) => ({
                    value: tag,
                    label: tag === "" ? "Untagged (auto)" : tag === "lore" ? "lore (explicit)" : tag,
                  })),
                  ...(primaryTag && !TAG_OVERRIDES.includes(primaryTag as (typeof TAG_OVERRIDES)[number])
                    ? [{ value: "__custom__", label: primaryTag }]
                    : []),
                ]}
              />
            </label>
            {extraTagChoices.length > 0 ? (
              <LmSelect
                label="Add secondary tag"
                disabled={savingRef === activeNode.ref}
                value=""
                onChange={(nextValue) => {
                  const extra = nextValue;
                  if (!extra) return;
                  const nextTags = [...activeTags, extra];
                  void onUpdateEntry(activeNode, { tag: nextTags.join(", ") });
                }}
                className="mari-chrome-field h-6 rounded px-1 text-[0.6875rem] text-[var(--muted-foreground)]"
                options={[
                  { value: "", label: "+ tag…" },
                  ...extraTagChoices.map((choice) => ({ value: choice, label: choice })),
                ]}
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
                  disabled={savingRef === activeNode.ref}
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
              Hatched hint from {activeNode.lorebookCategory} book — pick <strong>lore (explicit)</strong> or another
              tag.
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
        <StubEntryModal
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
        {canCreateStub && (activeNode.nodeType === "character" || activeNode.nodeType === "persona") ? (
          <button
            type="button"
            className="mari-chrome-control mari-chrome-control--small"
            onClick={() => setStubCard(activeNode)}
          >
            <FileText size="0.75rem" />
            Create stub entry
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
                disabled={savingRef === activeNode.ref}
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
                via stub: {cardStub.name}
              </button>
            ) : null}
          </span>
          <span className="text-[0.6875rem] text-[var(--muted-foreground)]">Solid · relation-colored</span>
        </div>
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
                            ({item.outRel} ↔ {item.inRel})
                          </span>
                        </button>
                        {effectiveOwner ? (
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              className="p-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                              aria-label={`Edit link to ${item.otherName}`}
                              onClick={() =>
                                setEditingLink({
                                  ownerRef: effectiveOwner.ref,
                                  section: "mutual",
                                  sourceRef: effectiveOwner.ref,
                                  targetRef: item.otherRef,
                                  relation: item.outRel,
                                  initialRelation: item.outRel,
                                  bothWays: true,
                                  wasBothWays: true,
                                })
                              }
                            >
                              <Pencil size="0.72rem" />
                            </button>
                            <button
                              type="button"
                              disabled={savingRef === effectiveOwner.ref}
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
                            onChange={(value) => setEditingLink({ ...editingLink, relation: value })}
                            fallbackClassName="mari-chrome-field h-6 flex-1 rounded px-1 text-[0.6875rem]"
                          />
                          {targetCanBeBidirect ? (
                            <label className="flex items-center gap-1">
                              <input
                                type="checkbox"
                                checked={editingLink.bothWays}
                                onChange={(event) => setEditingLink({ ...editingLink, bothWays: event.target.checked })}
                              />
                              <span>Both ways</span>
                            </label>
                          ) : null}
                          <button
                            type="button"
                            className="mari-chrome-control mari-chrome-control--small"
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
                            {item.relation} {isImpliedMutualLink(item.targetRef, item.relation) ? "↔" : "→"}{" "}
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
                                setEditingLink({
                                  ownerRef: effectiveOwner.ref,
                                  section: "outgoing",
                                  sourceRef: effectiveOwner.ref,
                                  targetRef: item.targetRef,
                                  relation: item.relation,
                                  initialRelation: item.relation,
                                  bothWays: false,
                                  wasBothWays: false,
                                })
                              }
                            >
                              <Pencil size="0.72rem" />
                            </button>
                            <button
                              type="button"
                              disabled={savingRef === effectiveOwner.ref}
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
                            onChange={(value) => setEditingLink({ ...editingLink, relation: value })}
                            fallbackClassName="mari-chrome-field h-6 flex-1 rounded px-1 text-[0.6875rem]"
                          />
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
                            {isImpliedMutualLink(item.targetRef, item.relation) ? "↔" : "—"} {item.relation}{" "}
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
                                setEditingLink({
                                  ownerRef,
                                  section: "incoming",
                                  sourceRef: item.sourceRef,
                                  targetRef: item.targetRef,
                                  relation: item.relation,
                                  initialRelation: item.relation,
                                  bothWays: false,
                                  wasBothWays: false,
                                })
                              }
                            >
                              <Pencil size="0.72rem" />
                            </button>
                            <button
                              type="button"
                              disabled={savingRef === item.sourceEntry.ref}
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
                            onChange={(value) => setEditingLink({ ...editingLink, relation: value })}
                            fallbackClassName="mari-chrome-field h-6 flex-1 rounded px-1 text-[0.6875rem]"
                          />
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
            Create a stub entry to add ID links for this {activeNode.nodeType === "persona" ? "persona" : "card"}.
          </p>
          {canCreateStub ? (
            <button
              type="button"
              className="mari-chrome-control mari-chrome-control--small"
              onClick={() => setStubCard(activeNode as LmEntityNode)}
            >
              <FileText size="0.75rem" />
              Create stub entry
            </button>
          ) : null}
          {bindableEntryOptions.length > 0 ? (
            <div className="space-y-1 pt-1">
              <span className="block text-[0.6875rem] text-[var(--muted-foreground)]">
                Or bind an existing entry (represents):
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
                  disabled={!bindStubEntryRef || savingRef === bindStubEntryRef}
                  onClick={() => void handleBindStubEntry()}
                  className="mari-chrome-control mari-chrome-control--small shrink-0 disabled:opacity-50"
                >
                  Bind stub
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
                Saves on stub: {cardStub.name}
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
                  ? "Pick lorebook entry or stub…"
                  : `No eligible targets for "${addRelation.trim() || "related_to"}"`
              }
              fallbackClassName="mari-chrome-field min-w-0 flex-1 rounded px-2 py-1 text-xs"
            />
            <RelationPicker
              ariaLabel="New link relation"
              value={addRelation}
              onChange={(value) => {
                const nextRel = value;
                setAddRelation(nextRel);
                setAddTargetRef("");
                if (nextRel === "represents") setAddDirection("outgoing");
                else setAddDirection(SYMMETRIC_RELATIONS.has(nextRel) ? "both" : "outgoing");
              }}
              fallbackClassName="mari-chrome-field w-28 rounded px-1.5 py-1 text-xs"
            />
          </div>
          <div className="grid grid-cols-3 gap-1">
            <button
              type="button"
              className="mari-chrome-control mari-chrome-control--small justify-center text-[0.6875rem]"
              aria-pressed={addDirection === "outgoing" || !canBidirectTarget}
              onClick={() => setAddDirection("outgoing")}
            >
              This → Other
            </button>
            <button
              type="button"
              disabled={!canBidirectTarget}
              className="mari-chrome-control mari-chrome-control--small justify-center text-[0.6875rem] disabled:opacity-40"
              aria-pressed={canBidirectTarget && addDirection === "incoming"}
              onClick={() => setAddDirection("incoming")}
            >
              Other → This
            </button>
            <button
              type="button"
              disabled={!canBidirectTarget}
              className="mari-chrome-control mari-chrome-control--small justify-center text-[0.6875rem] disabled:opacity-40"
              aria-pressed={canBidirectTarget && addDirection === "both"}
              onClick={() => setAddDirection("both")}
            >
              Both ↔
            </button>
          </div>
          <div className="flex items-center justify-between gap-2 rounded bg-[var(--background)]/40 px-2 py-1 text-[0.6875rem]">
            <span className="min-w-0 truncate text-[var(--muted-foreground)]">
              {canBidirectTarget && addDirection === "both" ? (
                <>
                  <strong className="text-[var(--foreground)]">{addOwnerLabel}</strong> ↔ {addRelation} ↔{" "}
                  <strong className="text-[var(--foreground)]">{addTargetNode?.name ?? "Other"}</strong>
                </>
              ) : canBidirectTarget && addDirection === "incoming" ? (
                <>
                  <strong className="text-[var(--foreground)]">{addTargetNode?.name ?? "Other"}</strong> — {addRelation}{" "}
                  → <strong className="text-[var(--foreground)]">{addOwnerLabel}</strong>
                </>
              ) : (
                <>
                  <strong className="text-[var(--foreground)]">{addOwnerLabel}</strong> — {addRelation} →{" "}
                  <strong className="text-[var(--foreground)]">{addTargetNode?.name ?? "Other"}</strong>
                </>
              )}
            </span>
            <button
              type="button"
              disabled={
                !addTargetRef ||
                savingRef === effectiveOwner.ref ||
                (addTargetNode ? savingRef === addTargetNode.ref : false)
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
            <label className="flex items-center gap-1 text-[0.6875rem] font-normal text-[var(--muted-foreground)]">
              <span>Promote as:</span>
              <RelationPicker
                ariaLabel="Promote mention as relation"
                value={relationDraft}
                onChange={(value) => {
                  const nextRel = value;
                  setRelationDraft(nextRel);
                  if (SYMMETRIC_RELATIONS.has(nextRel)) setPromoteDirection("both");
                  else setPromoteDirection((curr) => (curr === "both" ? "outgoing" : curr));
                }}
                fallbackClassName="mari-chrome-field h-6 rounded px-1 text-[0.6875rem] text-[var(--foreground)]"
              />
            </label>
          </div>

          {totalMentionsForActive > 0 ? (
            <div className="space-y-1">
              <div className="grid grid-cols-3 gap-1">
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small justify-center text-[0.6875rem]"
                  aria-pressed={promoteDirection === "outgoing"}
                  onClick={() => setPromoteDirection("outgoing")}
                >
                  This → Other
                </button>
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small justify-center text-[0.6875rem]"
                  aria-pressed={promoteDirection === "incoming"}
                  onClick={() => setPromoteDirection("incoming")}
                >
                  Other → This
                </button>
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small justify-center text-[0.6875rem]"
                  aria-pressed={promoteDirection === "both"}
                  onClick={() => setPromoteDirection("both")}
                >
                  Both ↔
                </button>
              </div>
              <div className="truncate rounded bg-[var(--background)]/40 px-2 py-0.5 text-[0.65rem] text-[var(--muted-foreground)]">
                {promoteDirection === "both" ? (
                  <>
                    Creates:{" "}
                    <strong className="text-[var(--foreground)]">
                      {relationDraft.trim() === "represents" ? activeNode.name : addOwnerLabel}
                    </strong>{" "}
                    ↔ {relationDraft} ↔ Other
                  </>
                ) : promoteDirection === "incoming" ? (
                  <>
                    Creates: Other — {relationDraft} →{" "}
                    <strong className="text-[var(--foreground)]">
                      {relationDraft.trim() === "represents" ? activeNode.name : addOwnerLabel}
                    </strong>
                  </>
                ) : (
                  <>
                    Creates:{" "}
                    <strong className="text-[var(--foreground)]">
                      {relationDraft.trim() === "represents" ? activeNode.name : addOwnerLabel}
                    </strong>{" "}
                    — {relationDraft} → Other
                  </>
                )}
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
