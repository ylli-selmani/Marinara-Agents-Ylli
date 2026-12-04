import { representedEntityRefs } from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import type {
  LmEntryNode,
  LmGraphEdge,
  LmGraphNode,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";

/** Merge a card/persona and its linked lore entry into one set of unlinked mention neighbors. */
export function buildUnifiedMentionGroups({
  activeNode,
  cardStub,
  stubByEntityRef,
  allNodesByRef,
  explicitGroups,
  mentionEdges,
}: {
  activeNode: LmGraphNode;
  cardStub: LmEntryNode | null;
  stubByEntityRef: ReadonlyMap<string, LmEntryNode>;
  allNodesByRef: ReadonlyMap<string, LmGraphNode>;
  explicitGroups: {
    lateral: readonly { otherRef: string }[];
    outgoing: readonly { targetRef: string }[];
    incoming: readonly { sourceRef: string }[];
  };
  mentionEdges: readonly LmGraphEdge[];
}) {
  const mutual: Array<{ otherRef: string; otherName: string; outEdge: LmGraphEdge; inEdge: LmGraphEdge }> = [];
  const outgoing: LmGraphEdge[] = [];
  const incoming: Array<{ edge: LmGraphEdge; sourceEntry: LmEntryNode | null }> = [];
  if (activeNode.nodeType === "lorebook") return { mutual, outgoing, incoming };

  const canonicalRef = (ref: string) => stubByEntityRef.get(ref)?.ref ?? ref;
  const pairRefs = new Set([activeNode.ref]);
  if (activeNode.nodeType === "lore") {
    for (const entity of representedEntityRefs(activeNode.relationships)) pairRefs.add(entity.ref);
  } else if (cardStub) {
    pairRefs.add(cardStub.ref);
  }
  const linkedCanonRefs = new Set([
    canonicalRef(activeNode.ref),
    ...explicitGroups.lateral.map((item) => canonicalRef(item.otherRef)),
    ...explicitGroups.outgoing.map((item) => canonicalRef(item.targetRef)),
    ...explicitGroups.incoming.map((item) => canonicalRef(item.sourceRef)),
  ]);
  const outByTarget = new Map<string, LmGraphEdge>();
  const inBySource = new Map<string, LmGraphEdge>();
  for (const edge of mentionEdges) {
    const isOut = pairRefs.has(edge.sourceRef);
    const isIn = pairRefs.has(edge.targetRef);
    if (isOut === isIn) continue;
    const otherRef = canonicalRef(isOut ? edge.targetRef : edge.sourceRef);
    if (linkedCanonRefs.has(otherRef)) continue;
    const outEdge = { ...edge, sourceRef: activeNode.ref, targetRef: otherRef };
    const inEdge = { ...edge, sourceRef: otherRef, targetRef: activeNode.ref };
    if (isOut || edge.bidirectional) outByTarget.set(otherRef, outEdge);
    if (isIn || edge.bidirectional) inBySource.set(otherRef, inEdge);
  }
  for (const [otherRef, outEdge] of outByTarget) {
    const inEdge = inBySource.get(otherRef);
    if (inEdge) {
      mutual.push({ otherRef, otherName: allNodesByRef.get(otherRef)?.name ?? otherRef, outEdge, inEdge });
    } else {
      outgoing.push(outEdge);
    }
  }
  for (const [otherRef, edge] of inBySource) {
    if (outByTarget.has(otherRef)) continue;
    const other = allNodesByRef.get(otherRef);
    incoming.push({ edge, sourceEntry: other?.nodeType === "lore" ? other : null });
  }
  return { mutual, outgoing, incoming };
}
