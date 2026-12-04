import {
  EntryFormFields,
  EntryFlags,
  TagField,
  SheetTemplateButton,
  useEntryFields,
  emptyEntryFields,
  sheetTemplate,
  toEngineSelectiveLogic,
} from "./EntryFormFields";
import { entryPlacement, type EntryPlacement } from "./PlacementFields";
import { parseCommaSeparatedList } from "./entry-utils";
import { LmSelect } from "./LmSelect";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ChevronRight, ExternalLink, Pencil, Save, X } from "lucide-react";
import type {
  LmEntryNode,
  LmGraphNode,
  LmLorebookSummary,
  LmPlacementGroupConfig,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import type { LmSheetOverrides } from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
import {
  createEntryApi,
  fetchLiveStatus,
  patchLorebookEntry,
  transferLorebookEntryApi,
  remapMovedEntryLinksApi,
  type LmEntryPatch,
} from "./api";
import { parseRelationshipValue } from "../../../../shared/src/features/agents/lorebook-manager/entity-ref.js";
import { toast } from "sonner";
import { confirmWithHostOrBrowser, getHostComponents } from "./host-components";
import { ScribeFillSection, scribeFormValues, type ScribeResult, type ScribeRunner } from "./ScribeFillSection";

export interface EntryReaderModalProps {
  node: LmGraphNode | null;
  initialMode: "read" | "edit";
  saving: boolean;
  lorebooks?: readonly LmLorebookSummary[];
  compendiumLorebookIds?: readonly string[];
  placementGroups?: readonly LmPlacementGroupConfig[];
  sheetOverrides?: LmSheetOverrides;
  onEntryTransferred?: (info: {
    operation: "move" | "copy";
    oldEntryRef: string;
    createdId: string | null;
    targetLorebookId: string;
  }) => void;
  onClose: () => void;
  onOpenLorebook?: (lorebookId: string, entryId?: string) => void;
  onOpenCharacter?: (characterId: string) => void;
  onOpenPersona?: (personaId: string) => void;
  onUpdateEntry: (entry: LmEntryNode, patch: LmEntryPatch) => Promise<void>;
  /** Inside a Compendium: Edit entry offers the Scribe on the saved entry (D3b-4). */
  compendiumId?: string | null;
  graphNodes?: readonly LmGraphNode[];
}

/** The form as it was before a Scribe result was laid in, so Discard / Redo can put it back. */
interface ScribeSnapshot {
  content: string;
  description: string;
  keysText: string;
}

/**
 * Lay a Scribe result into a form (Content, summary, keys), or put the form back when the result is gone. The values come
 * from the form as it was before the first result, so a Redo's result replaces the last one rather than stacking.
 */
function useScribeForm(form: {
  content: string;
  description: string;
  keysText: string;
  setContent: (value: string) => void;
  setDescription: (value: string) => void;
  setKeysText: (value: string) => void;
}) {
  const [result, setResult] = useState<ScribeResult | null>(null);
  const [deciding, setDeciding] = useState(false);
  const snapshot = useRef<ScribeSnapshot | null>(null);
  const handleResult = (next: ScribeResult | null) => {
    if (!next) {
      const before = snapshot.current;
      snapshot.current = null;
      if (before) {
        form.setContent(before.content);
        form.setDescription(before.description);
        form.setKeysText(before.keysText);
      }
      setResult(null);
      return;
    }
    const before = snapshot.current ?? {
      content: form.content,
      description: form.description,
      keysText: form.keysText,
    };
    snapshot.current = before;
    const beforeKeys = parseCommaSeparatedList(before.keysText);
    const values = scribeFormValues(next.proposal, before.content, beforeKeys);
    form.setContent(values.content);
    form.setDescription(values.description ?? before.description);
    form.setKeysText(
      values.keys.join("\u0000") === beforeKeys.join("\u0000") ? before.keysText : values.keys.join(", "),
    );
    setResult(next);
  };
  /** The form saved the result: close the suggestion without putting anything back. */
  const kept = async () => {
    const current = result;
    if (!current) return;
    snapshot.current = null;
    setResult(null);
    await current.decide("kept");
  };
  const decide = async (decision: "redo" | "discard") => {
    if (!result) return;
    setDeciding(true);
    try {
      await result.decide(decision);
    } finally {
      setDeciding(false);
    }
  };
  const reset = () => {
    snapshot.current = null;
    setResult(null);
  };
  return { result, deciding, handleResult, kept, decide, reset };
}

/**
 * Every way out of an entry window (Escape, X, the backdrop, the host Modal's close): never while it saves or the
 * Scribe writes, and unsaved text goes only after a yes. The parents leave Escape to this (H2-2, 2026-12-03: the
 * Graph's own Escape closed a window mid-save).
 */
function useGuardedClose(onClose: () => void, blocked: boolean, dirty: boolean): () => void {
  const confirming = useRef(false);
  return useCallback(() => {
    if (blocked || confirming.current) return;
    if (!dirty) {
      onClose();
      return;
    }
    confirming.current = true;
    void confirmWithHostOrBrowser({
      title: "Discard your changes?",
      message: "What you typed here isn't saved yet.",
      confirmLabel: "Discard",
    })
      .then((ok) => {
        if (ok) onClose();
      })
      .finally(() => {
        confirming.current = false;
      });
  }, [onClose, blocked, dirty]);
}

/**
 * The "Write with the Scribe" fold, in New entry and Edit alike. Its section mounts on the first open and stays
 * mounted, so a running job or a result survives closing the fold; closed before that, it asks the server for nothing.
 * The chevron is drawn here: a flex `<summary>` loses the browser's own marker.
 */
function ScribeFold({
  children,
  onOpenChange,
}: {
  children: ReactNode;
  /** Open, the form's footer leads with the Scribe's button; unmounted counts as closed. */
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => () => onOpenChangeRef.current?.(false), []);
  return (
    <details
      className="rounded border border-[var(--border)]"
      onToggle={(event) => {
        const next = event.currentTarget.open;
        setOpen(next);
        onOpenChangeRef.current?.(next);
        if (next) setMounted(true);
      }}
    >
      <summary className="flex min-h-11 cursor-pointer items-center gap-1.5 px-3 font-medium">
        <ChevronRight
          size={14}
          aria-hidden="true"
          className="shrink-0 text-[var(--muted-foreground)]"
          style={{ transform: open ? "rotate(90deg)" : undefined, transition: "transform 150ms ease" }}
        />
        Write with the Scribe
      </summary>
      {mounted ? <div className="p-2">{children}</div> : null}
    </details>
  );
}

/** Accept / Redo / Discard for a Scribe result, right under the Content it wrote. */
/** The footer's main button while the Scribe section is open: the section's own run, same label, same guard. */
function ScribeFooterButton({
  runner,
  busy,
  working,
  idleLabel,
}: {
  runner: ScribeRunner | null;
  busy: boolean;
  /** A run is going: the section hides its button, so the footer says so instead. */
  working: boolean;
  idleLabel: string;
}) {
  return (
    <button
      type="button"
      disabled={busy || !runner?.canRun}
      className="mari-chrome-control mari-chrome-control--small font-medium disabled:opacity-45"
      onClick={() => runner?.run()}
    >
      {runner?.label ?? (working ? "Writing…" : idleLabel)}
    </button>
  );
}

/** The entry a Scribe create may duplicate, by name; Review's card says the same with a link to it. */
function duplicateName(entryId: string | null | undefined, graphNodes: readonly LmGraphNode[]): string | null {
  if (!entryId) return null;
  return graphNodes.find((graphNode) => graphNode.ref === `lore:${entryId}`)?.name ?? "an existing entry";
}

function ScribeResultBar({
  acceptLabel,
  disabled,
  detail,
  duplicate = null,
  onAccept,
  onRedo,
  onDiscard,
}: {
  acceptLabel: string;
  disabled: boolean;
  detail: string | null;
  /** New entry: the entry a create may duplicate, as Review's card warns. */
  duplicate?: string | null;
  onAccept: () => void;
  onRedo: () => void;
  onDiscard: () => void;
}) {
  return (
    <div
      role="group"
      aria-label="The Scribe's version"
      className="space-y-1.5 rounded border border-[var(--primary)]/40 bg-[var(--primary)]/5 p-2"
    >
      <p className="font-medium">The Scribe wrote Content, the summary and the keys above. Edit them if you like.</p>
      {detail ? <p className="text-[var(--muted-foreground)]">{detail}.</p> : null}
      {duplicate ? (
        // Review's "Possible duplicate" box (ReviewPanel), without "Show it": the graph is behind this dialog.
        <div className="flex flex-wrap items-center gap-1.5 rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5">
          <AlertTriangle size="0.8rem" className="shrink-0 text-amber-400" />
          <span>Possible duplicate of “{duplicate}”. Accepting creates a second entry.</span>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={disabled}
          className="mari-chrome-control mari-chrome-control--small font-medium"
          onClick={onAccept}
        >
          {acceptLabel}
        </button>
        <button
          type="button"
          disabled={disabled}
          className="mari-chrome-control mari-chrome-control--small"
          onClick={onRedo}
        >
          Redo
        </button>
        <button
          type="button"
          disabled={disabled}
          className="mari-chrome-control mari-chrome-control--small"
          onClick={onDiscard}
        >
          Discard
        </button>
      </div>
      <p className="text-[var(--muted-foreground)]">
        Discard puts your text back. Left alone, the suggestion waits in Review.
      </p>
    </div>
  );
}

export function EntryReaderModal({
  node,
  initialMode,
  saving,
  lorebooks,
  compendiumLorebookIds,
  placementGroups,
  sheetOverrides,
  onEntryTransferred,
  onClose,
  onOpenLorebook,
  onOpenCharacter,
  onOpenPersona,
  onUpdateEntry,
  compendiumId = null,
  graphNodes = [],
}: EntryReaderModalProps) {
  const [transferTargetLorebookId, setTransferTargetLorebookId] = useState("");
  const [transferring, setTransferring] = useState(false);
  const [scribeBusy, setScribeBusy] = useState(false);
  const [scribeOpen, setScribeOpen] = useState(false);
  const [runner, setRunner] = useState<ScribeRunner | null>(null);
  const destinationBooks = [...(lorebooks ?? [])].sort(
    (a, b) =>
      Number(compendiumLorebookIds?.includes(b.id) ?? false) - Number(compendiumLorebookIds?.includes(a.id) ?? false) ||
      a.name.localeCompare(b.name),
  );
  const defaultTransferTarget =
    node?.nodeType === "lore"
      ? (destinationBooks.find((book) => book.id !== node.lorebookId)?.id ?? node.lorebookId)
      : "";
  const [mode, setMode] = useState<"read" | "edit">(initialMode);
  const form = useEntryFields();
  const scribe = useScribeForm(form);
  const busy = saving || transferring || scribeBusy || scribe.deciding;
  const lastNodeRef = useRef<string | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;

  // Draft values as loaded; Save sends only fields that differ, so a stale draft can't overwrite
  // edits made elsewhere and untouched keys never go through the comma split/join round-trip.
  const baselineRef = useRef<Record<string, unknown>>({});

  const { load: loadForm, setName: setFormName, setDescription: setFormDescription } = form;
  const resetDraftFromNode = useCallback(
    (target: LmGraphNode) => {
      const logic = target.nodeType === "lore" ? toEngineSelectiveLogic(target.selectiveLogic) : "and";
      baselineRef.current =
        target.nodeType === "lore"
          ? {
              name: target.name,
              description: target.description,
              tag: target.tag,
              keysText: target.keys.join(", "),
              secondaryKeysText: target.secondaryKeys.join(", "),
              content: target.content,
              enabled: target.enabled,
              constant: target.constant,
              selective: target.selective === true,
              selectiveLogic: logic,
              ...entryPlacement(target),
            }
          : { name: target.name, description: target.description };
      if (target.nodeType === "lore") {
        loadForm({
          name: target.name,
          description: target.description,
          placement: entryPlacement(target),
          tag: target.tag,
          keysText: target.keys.join(", "),
          secondaryKeysText: target.secondaryKeys.join(", "),
          content: target.content,
          enabled: target.enabled,
          constant: target.constant,
          selective: target.selective === true,
          selectiveLogic: logic,
        });
      } else {
        setFormName(target.name);
        setFormDescription(target.description);
      }
    },
    [loadForm, setFormName, setFormDescription],
  );

  useEffect(() => {
    if (!node) {
      lastNodeRef.current = null;
      return;
    }
    if (lastNodeRef.current !== node.ref) {
      lastNodeRef.current = node.ref;
      scribe.reset();
      setMode(node.nodeType === "lore" ? initialMode : "read");
      resetDraftFromNode(node);
    } else if (modeRef.current === "read") {
      resetDraftFromNode(node);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scribe.reset only clears state
  }, [node, initialMode, resetDraftFromNode]);

  useEffect(() => {
    setTransferTargetLorebookId(defaultTransferTarget);
  }, [node?.ref, mode, defaultTransferTarget]);

  const HostModal = getHostComponents().Modal;

  const draft = {
    ...form.placement,
    name: form.name,
    tag: form.tag,
    keysText: form.keysText,
    secondaryKeysText: form.secondaryKeysText,
    description: form.description,
    content: form.content,
    enabled: form.enabled,
    constant: form.constant,
    selective: form.selective,
    selectiveLogic: form.selectiveLogic,
  };
  const hasUnsavedChanges = Object.entries(draft).some(([key, value]) => value !== baselineRef.current[key]);
  const requestClose = useGuardedClose(onClose, busy, mode === "edit" && hasUnsavedChanges);

  useEffect(() => {
    if (!node || HostModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        requestClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [HostModal, node, requestClose]);

  if (!node || typeof document === "undefined") return null;

  const isLore = node.nodeType === "lore";
  const lorebookId = node.nodeType === "lore" ? node.lorebookId : node.nodeType === "lorebook" ? node.id : null;
  const editTemplate = isLore ? sheetTemplate(form.tag, node.lorebookCategory, sheetOverrides) : null;

  const handleTransfer = async (operation: "move" | "copy") => {
    if (
      !isLore ||
      busy ||
      hasUnsavedChanges ||
      !transferTargetLorebookId ||
      (operation === "move" && transferTargetLorebookId === node.lorebookId)
    )
      return;
    setTransferring(true);
    if (operation === "move") {
      try {
        const status = await fetchLiveStatus();
        if (status.canUpdateEntries === false) {
          toast.error("Moving entries while preserving ID links needs Marinara Engine Capability API 1.839 or newer.");
          setTransferring(false);
          return;
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Could not verify entry link remap support");
        setTransferring(false);
        return;
      }
    }
    let createdId: string | null;
    try {
      ({ createdId } = await transferLorebookEntryApi({
        sourceLorebookId: node.lorebookId,
        targetLorebookId: transferTargetLorebookId,
        entryId: node.id,
        operation,
      }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not transfer entry");
      setTransferring(false);
      return;
    }
    const destination =
      destinationBooks.find((book) => book.id === transferTargetLorebookId)?.name ?? transferTargetLorebookId;
    let remapped = 0;
    let warning = "";
    if (operation === "move") {
      if (createdId && createdId !== node.id) {
        try {
          const result = await remapMovedEntryLinksApi(node.id, createdId);
          remapped = result.remapped;
          if (result.skippedLocked)
            warning = `${result.skippedLocked} entries could not be updated; their links need repair.`;
        } catch (error) {
          warning = `Links could not be updated: ${error instanceof Error ? error.message : "unknown error"}.`;
        }
      } else if (!createdId) warning = "Engine returned no new entry ID; incoming links could not be updated.";
    } else {
      const cleaned = Object.fromEntries(
        Object.entries(node.relationships).filter(
          ([, value]) => parseRelationshipValue(value).relation !== "represents",
        ),
      );
      if (Object.keys(cleaned).length !== Object.keys(node.relationships).length) {
        if (createdId) {
          try {
            await patchLorebookEntry(transferTargetLorebookId, createdId, { relationships: cleaned });
          } catch (error) {
            warning = `The copy still has card/persona bindings; remove its represents links: ${error instanceof Error ? error.message : "unknown error"}.`;
          }
        } else warning = "Engine returned no new entry ID; the copy's represents links need removal.";
      }
    }
    const message = `${operation === "move" ? "Moved" : "Copied"} "${node.name}" to ${destination}${operation === "move" ? ` (updated ${remapped} links)` : ""}`;
    if (warning) toast.warning(`${message}. ${warning}`);
    else toast.success(message);
    setTransferring(false);
    onClose();
    onEntryTransferred?.({ operation, oldEntryRef: node.ref, createdId, targetLorebookId: transferTargetLorebookId });
  };

  // Save stays in Edit (Ylli, D3b-4b): what was saved becomes the new baseline. A Scribe result in the form is kept.
  // From the Scribe: Rewrite it saves first, while its own start already counts as busy.
  const handleSave = async (fromScribe = false): Promise<boolean> => {
    if (!isLore || (busy && !fromScribe)) return false;
    const base = baselineRef.current;
    const patch: LmEntryPatch = {};
    for (const key of Object.keys(form.placement) as Array<keyof EntryPlacement>) {
      if (form.placement[key] !== base[key]) Object.assign(patch, { [key]: entryPlacement(form.placement)[key] });
    }
    if (form.name !== base.name) patch.name = form.name.trim() || node.name;
    if (form.tag !== base.tag) patch.tag = form.tag.trim();
    if (form.keysText !== base.keysText) patch.keys = parseCommaSeparatedList(form.keysText);
    if (form.secondaryKeysText !== base.secondaryKeysText)
      patch.secondaryKeys = parseCommaSeparatedList(form.secondaryKeysText);
    if (form.description !== base.description) patch.description = form.description;
    if (form.content !== base.content) patch.content = form.content;
    if (form.enabled !== base.enabled) patch.enabled = form.enabled;
    if (form.constant !== base.constant) patch.constant = form.constant;
    if (form.selective !== base.selective) patch.selective = form.selective;
    if (form.selectiveLogic !== base.selectiveLogic) patch.selectiveLogic = form.selectiveLogic;
    if (Object.keys(patch).length > 0) {
      try {
        await onUpdateEntry(node, patch);
      } catch {
        // LorebookManagerDetail surfaces the error toast; the form keeps the edits.
        return false;
      }
      baselineRef.current = { ...draft };
    }
    await scribe.kept();
    return true;
  };

  const subtitle =
    node.nodeType === "lore"
      ? `${node.lorebookName}${node.position === 2 ? ` · @Depth ${node.depth ?? 4}` : node.position === 7 ? ` · Outlet: ${node.outletName ?? ""}` : ""}${node.group?.trim() ? ` · Group: ${node.group}` : ""}${node.tag ? ` · tag:${node.tag}` : node.inferredFamily ? ` · ${node.lorebookCategory} book` : ""}`
      : node.nodeType === "lorebook"
        ? `Lorebook · ${node.entryCount} entries`
        : node.nodeType;

  const actionButtons = (
    <div className="flex flex-wrap items-center gap-1.5">
      {isLore && mode === "read" ? (
        <button
          type="button"
          disabled={busy}
          className="mari-chrome-control mari-chrome-control--small"
          onClick={() => {
            resetDraftFromNode(node);
            setMode("edit");
          }}
        >
          <Pencil size="0.75rem" />
          Edit entry
        </button>
      ) : null}
      {onOpenLorebook && lorebookId ? (
        <button
          type="button"
          disabled={busy}
          className="mari-chrome-control mari-chrome-control--small"
          onClick={() => {
            onOpenLorebook(lorebookId, node.nodeType === "lore" ? node.id : undefined);
            onClose();
          }}
        >
          <ExternalLink size="0.75rem" />
          {node.nodeType === "lore" ? "Open in editor" : "Open lorebook"}
        </button>
      ) : null}
      {onOpenCharacter && node.nodeType === "character" ? (
        <button
          type="button"
          disabled={busy}
          className="mari-chrome-control mari-chrome-control--small"
          onClick={() => {
            onOpenCharacter(node.id);
            onClose();
          }}
        >
          <ExternalLink size="0.75rem" />
          Open character
        </button>
      ) : null}
      {onOpenPersona && node.nodeType === "persona" ? (
        <button
          type="button"
          disabled={busy}
          className="mari-chrome-control mari-chrome-control--small"
          onClick={() => {
            onOpenPersona(node.id);
            onClose();
          }}
        >
          <ExternalLink size="0.75rem" />
          Open persona
        </button>
      ) : null}
    </div>
  );

  const modalBody =
    isLore && mode === "edit" ? (
      <div className={HostModal ? "space-y-3 text-xs" : "min-h-0 flex-1 space-y-3 overflow-y-auto pr-1 text-xs"}>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1">
            <span className="block font-medium text-[var(--muted-foreground)]">Name</span>
            <input
              type="text"
              disabled={busy}
              value={form.name}
              onChange={(event) => form.setName(event.target.value)}
              className="mari-chrome-field h-8 w-full rounded px-2 text-xs disabled:opacity-60"
            />
          </label>
          <TagField tag={form.tag} setTag={form.setTag} disabled={busy} placementGroups={placementGroups}>
            <SheetTemplateButton
              template={editTemplate}
              disabled={busy}
              setContent={form.setContent}
              untagged={!form.tag.trim()}
            />
          </TagField>
        </div>

        <EntryFormFields form={form} disabled={busy} contentRows={8} />
        {scribe.result ? (
          <ScribeResultBar
            acceptLabel="Accept and save"
            disabled={busy}
            detail={scribe.result.detail}
            onAccept={() => void handleSave()}
            onRedo={() => void scribe.decide("redo")}
            onDiscard={() => void scribe.decide("discard")}
          />
        ) : null}

        {compendiumId && compendiumLorebookIds?.includes(node.lorebookId) ? (
          <ScribeFold key={node.ref} onOpenChange={setScribeOpen}>
            <ScribeFillSection
              compendiumId={compendiumId}
              target={{ mode: "edit", rootRef: node.ref }}
              graphNodes={graphNodes}
              onBusyChange={setScribeBusy}
              onRunnerChange={setRunner}
              onResult={scribe.handleResult}
              beforeRun={() => (hasUnsavedChanges ? handleSave(true) : Promise.resolve(true))}
            />
          </ScribeFold>
        ) : null}

        <div className="space-y-3 pt-1">
          <EntryFlags form={form} disabled={busy} />
          {lorebooks && lorebooks.length > 0 ? (
            <div className="space-y-1 rounded border border-[var(--border)] p-2">
              <span className="block font-medium">Move or copy to lorebook</span>
              <div className="flex flex-wrap items-center gap-1.5">
                <LmSelect
                  label="Destination lorebook"
                  value={transferTargetLorebookId}
                  onChange={setTransferTargetLorebookId}
                  disabled={busy}
                  options={destinationBooks.map((book) => ({
                    value: book.id,
                    label: `${book.name}${book.id === node.lorebookId ? " (current)" : ""}`,
                    group: compendiumLorebookIds?.includes(book.id) ? "Compendium" : "Library",
                  }))}
                />
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small"
                  disabled={
                    busy ||
                    hasUnsavedChanges ||
                    !transferTargetLorebookId ||
                    transferTargetLorebookId === node.lorebookId
                  }
                  onClick={() => void handleTransfer("move")}
                >
                  Move
                </button>
                <button
                  type="button"
                  className="mari-chrome-control mari-chrome-control--small"
                  disabled={busy || hasUnsavedChanges || !transferTargetLorebookId}
                  onClick={() => void handleTransfer("copy")}
                >
                  Copy
                </button>
              </div>
              {hasUnsavedChanges ? (
                <p className="text-[var(--muted-foreground)]">Save or cancel edits first to move or copy.</p>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    ) : (
      <div className={HostModal ? "space-y-3 text-sm" : "min-h-0 flex-1 space-y-3 overflow-y-auto pr-1 text-sm"}>
        {isLore && (node.constant || !node.enabled || (node.selective && node.secondaryKeys.length > 0)) ? (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {node.constant ? (
              <span className="rounded border border-amber-500/45 bg-amber-500/10 px-1.5 py-0.5 text-[0.6875rem] text-amber-300">
                Constant (always on)
              </span>
            ) : null}
            {!node.enabled ? (
              <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.6875rem] text-[var(--muted-foreground)]">
                Disabled
              </span>
            ) : null}
            {node.selective && node.secondaryKeys.length > 0 ? (
              <span className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.6875rem] text-[var(--muted-foreground)]">
                Selective · {toEngineSelectiveLogic(node.selectiveLogic)}
              </span>
            ) : null}
          </div>
        ) : null}
        {isLore && (node.keys.length > 0 || node.secondaryKeys.length > 0) ? (
          <div className="space-y-1.5 rounded-lg border border-[var(--border)] p-3 text-xs">
            {node.keys.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                <span className="font-medium text-[var(--muted-foreground)]">Keywords:</span>
                {node.keys.map((key) => (
                  <span
                    key={`rk-${key}`}
                    className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.6875rem]"
                  >
                    {key}
                  </span>
                ))}
              </div>
            ) : null}
            {node.secondaryKeys.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                <span className="font-medium text-[var(--muted-foreground)]">Secondary:</span>
                {node.secondaryKeys.map((key) => (
                  <span
                    key={`rsk-${key}`}
                    className="rounded border border-dashed border-[var(--border)] px-1.5 py-0.5 text-[0.6875rem]"
                  >
                    {key}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {(node.nodeType === "character" || node.nodeType === "persona") && node.aliases.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1 rounded-lg border border-[var(--border)] p-3 text-xs">
            <span className="font-medium text-[var(--muted-foreground)]">Other names:</span>
            {node.aliases.map((alias) => (
              <span
                key={`ra-${alias}`}
                className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.6875rem]"
              >
                {alias}
              </span>
            ))}
          </div>
        ) : null}

        {node.description ? (
          <div className="space-y-1">
            <div className="text-xs font-medium text-[var(--muted-foreground)]">
              {isLore ? "Summary" : "Description"}
            </div>
            <p className="whitespace-pre-wrap text-xs leading-relaxed">{node.description}</p>
          </div>
        ) : null}

        {isLore ? (
          <div className="space-y-1">
            <div className="text-xs font-medium text-[var(--muted-foreground)]">Content</div>
            <p className="whitespace-pre-wrap text-sm leading-relaxed">{node.content || "(Empty content)"}</p>
          </div>
        ) : null}
      </div>
    );

  // Pinned under the scrolling form, so Save is always in reach. Cancel drops unsaved edits and goes back to reading.
  // While the Scribe section is open and has nothing to accept, its run is the main button and Save steps aside.
  const scribeLeads = scribeOpen && !scribe.result;
  const editFooter =
    isLore && mode === "edit" ? (
      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          className="mari-chrome-control mari-chrome-control--small"
          onClick={() => {
            scribe.reset();
            resetDraftFromNode(node);
            setMode("read");
          }}
        >
          {hasUnsavedChanges ? "Cancel" : "Done"}
        </button>
        {scribeLeads ? (
          <ScribeFooterButton runner={runner} busy={busy} working={scribeBusy} idleLabel="Rewrite it" />
        ) : (
          <button
            type="button"
            disabled={busy || (!hasUnsavedChanges && !scribe.result)}
            className="mari-chrome-control mari-chrome-control--small font-medium"
            onClick={() => void handleSave()}
          >
            <Save size="0.75rem" />
            {scribe.result ? "Accept and save" : "Save changes"}
          </button>
        )}
      </div>
    ) : null;

  if (HostModal) {
    return (
      <HostModal
        open
        onClose={requestClose}
        title={node.name}
        width="max-w-2xl"
        mobileFullscreen
        footer={editFooter ?? undefined}
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-2">
            <span className="text-xs text-[var(--muted-foreground)]">{subtitle}</span>
            {actionButtons}
          </div>
          {modalBody}
        </div>
      </HostModal>
    );
  }

  return createPortal(
    <div
      style={{ zIndex: 1100 }}
      className="fixed inset-0 flex items-center justify-center bg-black/60 p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={node.name}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col gap-3 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--card)] p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs text-[var(--muted-foreground)]">{subtitle}</div>
            <h2 className="mt-0.5 break-words text-base font-semibold">{node.name}</h2>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {actionButtons}
            <button
              type="button"
              aria-label="Close"
              className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon"
              disabled={busy}
              onClick={requestClose}
            >
              <X size="0.875rem" />
            </button>
          </div>
        </div>
        {modalBody}
        {editFooter ? <div className="border-t border-[var(--border)] pt-3">{editFooter}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

export function CreateEntryModal({
  open,
  lorebooks,
  defaultLorebookId,
  placementGroups,
  sheetOverrides,
  compendiumId = null,
  graphNodes = [],
  onClose,
  onCreated,
}: {
  open: boolean;
  /** Inside a Compendium: offers Write with the Scribe (D3b-3/D3b-4) beside Create entry. */
  compendiumId?: string | null;
  /** The Compendium's graph nodes, for the Scribe's references picker. */
  graphNodes?: readonly LmGraphNode[];
  lorebooks: readonly LmLorebookSummary[];
  defaultLorebookId?: string | null;
  placementGroups?: readonly LmPlacementGroupConfig[];
  sheetOverrides?: LmSheetOverrides;
  onClose: () => void;
  onCreated: (entryId: string) => void;
}) {
  const [lorebookId, setLorebookId] = useState("");
  const form = useEntryFields();
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [fillBusy, setFillBusy] = useState(false);
  const [scribeOpen, setScribeOpen] = useState(false);
  const [runner, setRunner] = useState<ScribeRunner | null>(null);
  const scribe = useScribeForm(form);
  const blocked = saving || fillBusy || scribe.deciding;

  useEffect(() => {
    if (!open) return;
    setLorebookId(
      defaultLorebookId && lorebooks.some((b) => b.id === defaultLorebookId)
        ? defaultLorebookId
        : (lorebooks[0]?.id ?? ""),
    );
    form.load(emptyEntryFields());
    setErrorMsg(null);
    setFillBusy(false);
    scribe.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setLorebookId((prev) => {
      if (prev && lorebooks.some((b) => b.id === prev)) return prev;
      return defaultLorebookId && lorebooks.some((b) => b.id === defaultLorebookId)
        ? defaultLorebookId
        : (lorebooks[0]?.id ?? "");
    });
  }, [open, defaultLorebookId, lorebooks]);

  const HostModal = getHostComponents().Modal;
  const typedSomething = [form.name, form.keysText, form.secondaryKeysText, form.description, form.content].some(
    (text) => text.trim(),
  );
  const requestClose = useGuardedClose(onClose, blocked, typedSomething || Boolean(scribe.result));

  useEffect(() => {
    if (!open || HostModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        requestClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [HostModal, open, requestClose]);

  if (!open || typeof document === "undefined") return null;

  const selectedBook = lorebooks.find((b) => b.id === lorebookId);
  const template = sheetTemplate(form.tag, selectedBook?.category ?? "", sheetOverrides);

  // Create entry, also as a Scribe result's Accept: the form as it is now, then the suggestion is closed.
  const handleCreate = async () => {
    if (!lorebookId || !form.name.trim() || blocked) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      const id = await createEntryApi({
        ...entryPlacement(form.placement),
        lorebookId,
        name: form.name.trim(),
        tag: form.tag.trim(),
        keys: parseCommaSeparatedList(form.keysText),
        secondaryKeys: parseCommaSeparatedList(form.secondaryKeysText),
        selective: form.selective,
        selectiveLogic: form.selectiveLogic,
        description: form.description,
        content: form.content,
        enabled: form.enabled,
        constant: form.constant,
      });
      await scribe.kept();
      onCreated(id);
      onClose();
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : "Could not create lorebook entry");
    } finally {
      setSaving(false);
    }
  };

  const body = (
    <div className="space-y-3 text-xs">
      {errorMsg ? (
        <div role="alert" className="rounded border border-[var(--destructive)]/40 p-2 text-[var(--destructive)]">
          {errorMsg}
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Lorebook</span>
          <LmSelect
            label="Target lorebook"
            disabled={blocked}
            value={lorebookId}
            onChange={setLorebookId}
            className="mari-chrome-field h-8 w-full rounded px-2 text-xs disabled:opacity-60"
            options={lorebooks.map((book) => ({ value: book.id, label: book.name }))}
          />
        </label>
        <label className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Name</span>
          <input
            type="text"
            disabled={blocked}
            value={form.name}
            placeholder="e.g. North Harbor"
            onChange={(event) => form.setName(event.target.value)}
            className="mari-chrome-field h-8 w-full rounded px-2 text-xs disabled:opacity-60"
          />
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <TagField tag={form.tag} setTag={form.setTag} disabled={blocked} placementGroups={placementGroups}>
          <SheetTemplateButton
            template={template}
            disabled={blocked}
            setContent={form.setContent}
            untagged={!form.tag.trim()}
          />
        </TagField>
      </div>

      <EntryFormFields form={form} disabled={blocked} contentRows={6} />
      {scribe.result ? (
        <ScribeResultBar
          acceptLabel="Accept and create"
          disabled={blocked || !lorebookId || !form.name.trim()}
          detail={scribe.result.detail}
          duplicate={duplicateName(scribe.result.proposal.duplicateOfEntryId, graphNodes)}
          onAccept={() => void handleCreate()}
          onRedo={() => void scribe.decide("redo")}
          onDiscard={() => void scribe.decide("discard")}
        />
      ) : null}

      {compendiumId ? (
        // Folded like Edit's: closed, it asks the server for nothing (a plan per typing pause cost ~1 s at 1,000
        // entries before H2-1).
        <ScribeFold key={compendiumId} onOpenChange={setScribeOpen}>
          <ScribeFillSection
            compendiumId={compendiumId}
            target={{
              mode: "create",
              create: {
                lorebookId,
                name: form.name.trim(),
                tag: form.tag.trim(),
                keys: parseCommaSeparatedList(form.keysText),
                description: form.description.trim(),
              },
              draft: form.content,
            }}
            graphNodes={graphNodes}
            onBusyChange={setFillBusy}
            onRunnerChange={setRunner}
            onResult={scribe.handleResult}
          />
        </ScribeFold>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <EntryFlags form={form} disabled={blocked} />
      </div>
    </div>
  );
  // Pinned under the scrolling form, so Create is always in reach. While the Scribe section is open and has nothing to
  // accept, its run is the main button and Create entry steps aside (one main action per state).
  const scribeLeads = scribeOpen && !scribe.result;
  const footer = (
    <div className="flex items-center justify-end gap-2">
      <button
        type="button"
        disabled={blocked}
        className="mari-chrome-control mari-chrome-control--small"
        onClick={onClose}
      >
        Cancel
      </button>
      {scribeLeads ? (
        <ScribeFooterButton runner={runner} busy={blocked} working={fillBusy} idleLabel="Write it" />
      ) : (
        <button
          type="button"
          disabled={blocked || !lorebookId || !form.name.trim()}
          className="mari-chrome-control mari-chrome-control--small font-medium disabled:opacity-45"
          onClick={() => void handleCreate()}
        >
          {saving ? "Creating…" : scribe.result ? "Accept and create" : "Create entry"}
        </button>
      )}
    </div>
  );

  if (HostModal) {
    return (
      <HostModal
        open
        onClose={requestClose}
        title="New Lorebook Entry"
        width="max-w-2xl"
        mobileFullscreen
        footer={footer}
      >
        {body}
      </HostModal>
    );
  }
  return createPortal(
    <div
      style={{ zIndex: 1100 }}
      className="fixed inset-0 flex items-center justify-center bg-black/60 p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="New Lorebook Entry"
        className="flex max-h-[85vh] w-full max-w-2xl flex-col gap-3 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--card)] p-5 shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold">New Lorebook Entry</h2>
          <button
            type="button"
            aria-label="Close"
            className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon"
            disabled={blocked}
            onClick={requestClose}
          >
            <X size="0.875rem" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto pr-1">{body}</div>
        <div className="border-t border-[var(--border)] pt-3">{footer}</div>
      </div>
    </div>,
    document.body,
  );
}
