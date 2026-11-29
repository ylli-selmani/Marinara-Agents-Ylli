import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  isImpliedMutualLink,
  parseEntityRef,
  parseRelationshipValue,
} from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import { classifyEntryWithFallback } from "../../../../shared/src/features/agents/lorebook-manager/graph-model.js";
import type {
  LmEntryNode,
  LmGraphEdge,
  LmGraphPayload,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  deleteLorebookEntry,
  lmQueryKeys,
  patchEntryRelationships,
  patchLorebookEntry,
  type LmEntryPatch,
} from "./api";

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function applyOptimisticEntryUpdate(
  payload: LmGraphPayload | undefined,
  entryId: string,
  patch: LmEntryPatch,
): LmGraphPayload | undefined {
  if (!payload || !Array.isArray(payload.nodes)) return payload;
  let changed = false;
  const nodes = payload.nodes.map((node) => {
    if (node.nodeType !== "lore" || node.id !== entryId) return node;
    changed = true;
    const nextTag = patch.tag !== undefined ? patch.tag.trim() : node.tag;
    const classification = classifyEntryWithFallback(nextTag, node.lorebookCategory);
    return {
      ...node,
      ...patch,
      name: patch.name !== undefined ? patch.name : node.name,
      description: patch.description !== undefined ? patch.description : node.description,
      content: patch.content !== undefined ? patch.content : node.content,
      keys: patch.keys !== undefined ? patch.keys : node.keys,
      secondaryKeys: patch.secondaryKeys !== undefined ? patch.secondaryKeys : node.secondaryKeys,
      tag: nextTag,
      family: classification.family,
      secondaryFamilies: classification.secondaryFamilies,
      inferredFamily: classification.inferredFamily,
      enabled: patch.enabled !== undefined ? patch.enabled : node.enabled,
      constant: patch.constant !== undefined ? patch.constant : node.constant,
      selective: patch.selective !== undefined ? patch.selective : node.selective,
      selectiveLogic:
        patch.selectiveLogic !== undefined
          ? patch.selectiveLogic === "and_all"
            ? "andAll"
            : patch.selectiveLogic === "or"
              ? "orAny"
              : patch.selectiveLogic === "not"
                ? "notAny"
                : patch.selectiveLogic === "not_all"
                  ? "notAll"
                  : "andAny"
          : node.selectiveLogic,
      characterFilterMode:
        patch.characterFilterMode !== undefined ? patch.characterFilterMode : node.characterFilterMode,
      characterFilterIds: patch.characterFilterIds !== undefined ? patch.characterFilterIds : node.characterFilterIds,
      relationships: patch.relationships !== undefined ? patch.relationships : node.relationships,
    };
  });
  return changed ? { ...payload, nodes } : payload;
}

function applyOptimisticRelationships(
  payload: LmGraphPayload | undefined,
  updates: Array<{ entry: LmEntryNode; relationships: Record<string, string> }>,
): LmGraphPayload | undefined {
  if (!payload || !Array.isArray(payload.nodes) || updates.length === 0) return payload;
  const relByRef = new Map(updates.map((item) => [item.entry.ref, item.relationships]));
  const nodes = payload.nodes.map((node) => {
    if (node.nodeType !== "lore") return node;
    const nextRels = relByRef.get(node.ref);
    return nextRels ? { ...node, relationships: nextRels } : node;
  });

  const nodeRefs = new Set(nodes.map((node) => node.ref));
  const explicitEdges: LmGraphEdge[] = payload.explicitEdges.filter((edge) => !relByRef.has(edge.sourceRef));
  for (const [sourceRef, rels] of relByRef) {
    // Every cached graph scope gets this merge; skip entries this scope doesn't show.
    if (!nodeRefs.has(sourceRef)) continue;
    for (const [rawTarget, relation] of Object.entries(rels)) {
      const parsed = parseEntityRef(rawTarget);
      if (!parsed || !nodeRefs.has(parsed.ref)) continue;
      const relationship = parseRelationshipValue(relation);
      explicitEdges.push({
        kind: "explicit",
        sourceRef,
        targetRef: parsed.ref,
        relation: relationship.relation ?? "needs",
        ...(relationship.needs
          ? { hasNeeds: true, needsMode: relationship.needs, needsDirection: "out" as const }
          : {}),
        ...(isImpliedMutualLink(parsed.ref, relation) ? { bidirectional: true } : {}),
      });
    }
  }

  const explicitPairs = new Set(explicitEdges.map((edge) => pairKey(edge.sourceRef, edge.targetRef)));
  const mentionEdges = payload.mentionEdges.filter(
    (edge) => !explicitPairs.has(pairKey(edge.sourceRef, edge.targetRef)),
  );

  return { ...payload, nodes, explicitEdges, mentionEdges };
}

export function useEntryMutations(onLorebooksChanged?: () => void | Promise<void>) {
  const queryClient = useQueryClient();
  const [savingCounts, setSavingCounts] = useState<ReadonlyMap<string, number>>(() => new Map());
  const savingRefs: ReadonlySet<string> = useMemo(() => new Set(savingCounts.keys()), [savingCounts]);
  const changeSavingCounts = (refs: readonly string[], delta: 1 | -1) => {
    setSavingCounts((prev) => {
      const next = new Map(prev);
      for (const ref of refs) {
        const count = (next.get(ref) ?? 0) + delta;
        if (count > 0) next.set(ref, count);
        else next.delete(ref);
      }
      return next;
    });
  };

  const batchSaveRelationships = async (
    updates: Array<{ entry: LmEntryNode; relationships: Record<string, string> }>,
  ): Promise<boolean> => {
    if (updates.length === 0) return true;
    const refs = updates.map(({ entry }) => entry.ref);
    changeSavingCounts(refs, 1);
    try {
      // A graph GET already in flight would land after the optimistic merge and revert it.
      const graphWasFetching = queryClient.isFetching({ queryKey: lmQueryKeys.graphRoot }) > 0;
      if (graphWasFetching) await queryClient.cancelQueries({ queryKey: lmQueryKeys.graphRoot });
      const results = await Promise.allSettled(
        updates.map(({ entry, relationships }) => patchEntryRelationships(entry.lorebookId, entry.id, relationships)),
      );
      const succeededUpdates: typeof updates = [];
      const failureReasons: string[] = [];
      results.forEach((result, index) => {
        if (result.status === "fulfilled") {
          succeededUpdates.push(updates[index]!);
        } else {
          failureReasons.push(result.reason instanceof Error ? result.reason.message : "Could not save lorebook links");
        }
      });

      if (succeededUpdates.length > 0) {
        const hadRemoved = succeededUpdates.some(({ entry, relationships }) =>
          Object.keys(entry.relationships).some((key) => !(key in relationships)),
        );
        queryClient.setQueriesData<LmGraphPayload>({ queryKey: lmQueryKeys.graphRoot }, (current) =>
          applyOptimisticRelationships(current, succeededUpdates),
        );
        if (hadRemoved || failureReasons.length > 0 || graphWasFetching) {
          void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
        }
        void notifyLorebooksChanged();
      } else if (graphWasFetching) {
        void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
      }

      if (failureReasons.length === 0) {
        toast.success(
          updates.length === 1 ? `Updated links for ${updates[0]!.entry.name}` : "Updated bidirectional link",
        );
      } else if (succeededUpdates.length > 0) {
        toast.error(
          `Saved ${succeededUpdates.length} of ${updates.length} link updates; refreshed to resync. ${failureReasons[0]}`,
        );
      } else {
        toast.error(failureReasons[0] ?? "Could not save lorebook links");
      }
      return failureReasons.length === 0;
    } finally {
      changeSavingCounts(refs, -1);
    }
  };

  /** Host refresh after a save; its failure must not be reported as a failed save. */
  const notifyLorebooksChanged = async () => {
    try {
      await onLorebooksChanged?.();
    } catch {
      toast.error("Saved, but Marinara Engine couldn't refresh its lorebook list.");
    }
  };

  const saveRelationships = async (entry: LmEntryNode, nextRelationships: Record<string, string>) => {
    return batchSaveRelationships([{ entry, relationships: nextRelationships }]);
  };

  const updateEntry = async (entry: LmEntryNode, patch: LmEntryPatch) => {
    const needsMentionRescan =
      patch.name !== undefined ||
      patch.keys !== undefined ||
      patch.content !== undefined ||
      patch.description !== undefined;
    changeSavingCounts([entry.ref], 1);
    try {
      await patchLorebookEntry(entry.lorebookId, entry.id, patch);
      queryClient.setQueriesData<LmGraphPayload>({ queryKey: lmQueryKeys.graphRoot }, (current) =>
        applyOptimisticEntryUpdate(current, entry.id, patch),
      );
      if (needsMentionRescan) {
        void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
      }
      void notifyLorebooksChanged();
      toast.success(`Saved ${patch.name ?? entry.name}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save lorebook entry");
      throw error;
    } finally {
      changeSavingCounts([entry.ref], -1);
    }
  };

  const bulkUpdateEntryTag = async (entries: readonly LmEntryNode[], tag: string): Promise<boolean> => {
    if (entries.length === 0) return false;
    const refs = entries.map((entry) => entry.ref);
    const trimmed = tag.trim();
    const succeeded: LmEntryNode[] = [];
    let firstError: string | null = null;
    changeSavingCounts(refs, 1);
    try {
      for (const entry of entries) {
        try {
          await patchLorebookEntry(entry.lorebookId, entry.id, { tag: trimmed });
          succeeded.push(entry);
        } catch (error) {
          firstError ??= error instanceof Error ? error.message : "Could not update entry tag";
        }
      }
      if (succeeded.length > 0) {
        queryClient.setQueriesData<LmGraphPayload>({ queryKey: lmQueryKeys.graphRoot }, (current) => {
          let next = current;
          for (const entry of succeeded) next = applyOptimisticEntryUpdate(next, entry.id, { tag: trimmed });
          return next;
        });
        void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
        void notifyLorebooksChanged();
      }
      if (firstError) {
        toast.error(
          succeeded.length > 0
            ? `Updated tag on ${succeeded.length} of ${entries.length} entries. ${firstError}`
            : firstError,
        );
        return false;
      }
      toast.success(
        trimmed
          ? `Set tag "${trimmed}" on ${succeeded.length} ${succeeded.length === 1 ? "entry" : "entries"}`
          : `Cleared tag on ${succeeded.length} ${succeeded.length === 1 ? "entry" : "entries"}`,
      );
      return true;
    } finally {
      changeSavingCounts(refs, -1);
    }
  };

  const bulkDeleteEntries = async (entries: readonly LmEntryNode[]): Promise<string[]> => {
    if (entries.length === 0) return [];
    const refs = entries.map((entry) => entry.ref);
    const deletedIds: string[] = [];
    let firstError: string | null = null;
    changeSavingCounts(refs, 1);
    try {
      for (const entry of entries) {
        try {
          await deleteLorebookEntry(entry.lorebookId, entry.id);
          deletedIds.push(entry.id);
        } catch (error) {
          firstError ??= error instanceof Error ? error.message : "Could not delete entry";
        }
      }
      if (deletedIds.length > 0) {
        const deletedIdSet = new Set(deletedIds);
        const deletedRefSet = new Set(deletedIds.map((id) => `lore:${id}`));
        queryClient.setQueriesData<LmGraphPayload>({ queryKey: lmQueryKeys.graphRoot }, (current) => {
          if (!current || !Array.isArray(current.nodes)) return current;
          return {
            ...current,
            nodes: current.nodes.filter((node) => !(node.nodeType === "lore" && deletedIdSet.has(node.id))),
            explicitEdges: current.explicitEdges.filter(
              (edge) => !deletedRefSet.has(edge.sourceRef) && !deletedRefSet.has(edge.targetRef),
            ),
            mentionEdges: current.mentionEdges.filter(
              (edge) => !deletedRefSet.has(edge.sourceRef) && !deletedRefSet.has(edge.targetRef),
            ),
          };
        });
        void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
        void notifyLorebooksChanged();
      }
      if (firstError) {
        toast.error(
          deletedIds.length > 0
            ? `Deleted ${deletedIds.length} of ${entries.length} entries. ${firstError}`
            : firstError,
        );
      } else {
        toast.success(`Deleted ${deletedIds.length} ${deletedIds.length === 1 ? "entry" : "entries"}`);
      }
      return deletedIds;
    } finally {
      changeSavingCounts(refs, -1);
    }
  };

  return {
    savingRefs,
    saveRelationships,
    batchSaveRelationships,
    updateEntry,
    bulkUpdateEntryTag,
    bulkDeleteEntries,
    notifyLorebooksChanged,
  };
}
