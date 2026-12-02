import { EntryPlacementFields, entryPlacement, type EntryPlacement } from "./PlacementFields";
import { parseCommaSeparatedList } from "./entry-utils";
import { LmSelect } from "./LmSelect";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, Pencil, Save, X } from "lucide-react";
import { classifyEntryWithFallback } from "../../../../shared/src/features/agents/lorebook-manager/graph-model.js";
import type {
  LmEntryNode,
  LmGraphNode,
  LmLorebookSummary,
  LmPlacementGroupConfig,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import {
  parseSheetLines,
  sheetFields,
  type LmSheetOverrides,
} from "../../../../shared/src/features/agents/lorebook-manager/sheets.js";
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
import { getHostComponents } from "./host-components";
import { ScribeFillSection } from "./ScribeFillSection";

const SELECTIVE_LOGIC_OPTIONS = [
  { value: "and", label: "AND ANY — primary + at least one secondary" },
  { value: "and_all", label: "AND ALL — primary + all secondary keys" },
  { value: "or", label: "OR — primary OR any secondary key" },
  { value: "not", label: "NOT — primary + none of the secondary keys" },
  { value: "not_all", label: "NOT ALL — primary + not all secondary keys" },
] as const;

type EngineSelectiveLogic = (typeof SELECTIVE_LOGIC_OPTIONS)[number]["value"];

function toEngineSelectiveLogic(value: LmEntryNode["selectiveLogic"]): EngineSelectiveLogic {
  if (value === "andAll") return "and_all";
  if (value === "orAny") return "or";
  if (value === "notAny") return "not";
  if (value === "notAll") return "not_all";
  return "and";
}

function fromEngineSelectiveLogic(value: EngineSelectiveLogic): NonNullable<LmEntryNode["selectiveLogic"]> {
  if (value === "and_all") return "andAll";
  if (value === "or") return "orAny";
  if (value === "not") return "notAny";
  if (value === "not_all") return "notAll";
  return "andAny";
}

const TAG_PRESETS = [
  { value: "", label: "Untagged (auto)" },
  { value: "lore", label: "lore" },
  { value: "character", label: "character" },
  { value: "location", label: "location" },
  { value: "faction", label: "faction" },
  { value: "item", label: "item" },
  { value: "creature", label: "creature" },
  { value: "species", label: "species" },
  { value: "ability", label: "ability" },
  { value: "quest", label: "quest" },
] as const;

function buildTagPresetOptions(placementGroups?: readonly LmPlacementGroupConfig[]) {
  const builtinValues = new Set<string>(TAG_PRESETS.map((p) => p.value).filter(Boolean));
  const builtinOptions = TAG_PRESETS.map((preset) => {
    if (!preset.value) return { value: preset.value, label: preset.label };
    const group = placementGroups?.find((g) => g.id === preset.value);
    const label = group?.label?.trim();
    const defaultTitle = preset.value[0]!.toUpperCase() + preset.value.slice(1);
    return {
      value: preset.value,
      label:
        label && label !== defaultTitle && label.toLowerCase() !== preset.value
          ? `${label} (${preset.value})`
          : preset.value,
    };
  });
  const customOptions = (placementGroups ?? [])
    .filter((group) => group.custom && !builtinValues.has(group.id.toLowerCase()))
    .map((group) => {
      const value = group.outletName.trim() || group.id;
      return {
        value,
        label:
          group.label.trim() && group.label.trim().toLowerCase() !== value.toLowerCase()
            ? `${group.label.trim()} (${value})`
            : value,
      };
    });
  return [...builtinOptions, ...customOptions];
}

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
  const busy = saving || transferring || scribeBusy;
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
  const [name, setName] = useState("");
  const [tag, setTag] = useState("");
  const [keysText, setKeysText] = useState("");
  const [secondaryKeysText, setSecondaryKeysText] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [constant, setConstant] = useState(false);
  const [placement, setPlacement] = useState<EntryPlacement>(() => entryPlacement());
  const [selective, setSelective] = useState(false);
  const [selectiveLogic, setSelectiveLogic] = useState<EngineSelectiveLogic>("and");
  const lastNodeRef = useRef<string | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;

  // Draft values as loaded; Save sends only fields that differ, so a stale draft can't overwrite
  // edits made elsewhere and untouched keys never go through the comma split/join round-trip.
  const baselineRef = useRef<Record<string, unknown>>({});

  const resetDraftFromNode = useCallback((target: LmGraphNode) => {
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
    setName(target.name);
    setDescription(target.description);
    if (target.nodeType === "lore") {
      setPlacement(entryPlacement(target));
      setTag(target.tag);
      setKeysText(target.keys.join(", "));
      setSecondaryKeysText(target.secondaryKeys.join(", "));
      setContent(target.content);
      setEnabled(target.enabled);
      setConstant(target.constant);
      setSelective(target.selective === true);
      setSelectiveLogic(logic);
    }
  }, []);

  useEffect(() => {
    if (!node) {
      lastNodeRef.current = null;
      return;
    }
    if (lastNodeRef.current !== node.ref) {
      lastNodeRef.current = node.ref;
      setScribeOpen(false);
      setMode(node.nodeType === "lore" ? initialMode : "read");
      resetDraftFromNode(node);
    } else if (modeRef.current === "read") {
      resetDraftFromNode(node);
    }
  }, [node, initialMode, resetDraftFromNode]);

  useEffect(() => {
    setTransferTargetLorebookId(defaultTransferTarget);
  }, [node?.ref, mode, defaultTransferTarget]);

  const HostModal = getHostComponents().Modal;

  useEffect(() => {
    if (!node || HostModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [HostModal, node, onClose, busy]);

  if (!node || typeof document === "undefined") return null;

  const isLore = node.nodeType === "lore";
  const lorebookId = node.nodeType === "lore" ? node.lorebookId : node.nodeType === "lorebook" ? node.id : null;
  const editTagOptions = buildTagPresetOptions(placementGroups);
  const editFirstTag = tag.split(",")[0]?.trim().toLowerCase() ?? "";
  const editResolvedFamily = isLore ? classifyEntryWithFallback(tag, node.lorebookCategory).family : null;
  const editCustomSheet = editFirstTag && sheetOverrides?.[editFirstTag]?.length ? editFirstTag : null;
  const editTemplateKey = editCustomSheet ?? editResolvedFamily;
  const editTemplateFields = editTemplateKey ? sheetFields(editTemplateKey, sheetOverrides) : [];

  const draft = {
    ...placement,
    name,
    tag,
    keysText,
    secondaryKeysText,
    description,
    content,
    enabled,
    constant,
    selective,
    selectiveLogic,
  };
  const hasUnsavedChanges = Object.entries(draft).some(([key, value]) => value !== baselineRef.current[key]);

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

  const handleApplyEditTemplate = () => {
    if (editTemplateFields.length === 0) return;
    const existingFields = new Set(parseSheetLines(content).map((line) => line.field.toLowerCase()));
    const missingLines = editTemplateFields
      .filter((field) => !existingFields.has(field.toLowerCase()))
      .map((field) => `${field}: `);
    if (missingLines.length === 0) return;
    setContent((prev) => {
      const trimmed = prev.trimEnd();
      return trimmed ? `${trimmed}\n${missingLines.join("\n")}` : missingLines.join("\n");
    });
  };

  const handleSave = async () => {
    if (!isLore || busy) return;
    const base = baselineRef.current;
    const patch: LmEntryPatch = {};
    for (const key of Object.keys(placement) as Array<keyof EntryPlacement>) {
      if (placement[key] !== base[key]) Object.assign(patch, { [key]: entryPlacement(placement)[key] });
    }
    if (name !== base.name) patch.name = name.trim() || node.name;
    if (tag !== base.tag) patch.tag = tag.trim();
    if (keysText !== base.keysText) patch.keys = parseCommaSeparatedList(keysText);
    if (secondaryKeysText !== base.secondaryKeysText) patch.secondaryKeys = parseCommaSeparatedList(secondaryKeysText);
    if (description !== base.description) patch.description = description;
    if (content !== base.content) patch.content = content;
    if (enabled !== base.enabled) patch.enabled = enabled;
    if (constant !== base.constant) patch.constant = constant;
    if (selective !== base.selective) patch.selective = selective;
    if (selectiveLogic !== base.selectiveLogic) patch.selectiveLogic = selectiveLogic;
    if (Object.keys(patch).length === 0) {
      setMode("read");
      return;
    }
    try {
      await onUpdateEntry(node, patch);
      setMode("read");
    } catch {
      // LorebookManagerDetail surfaces the error toast; keep the user in edit mode.
    }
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
              value={name}
              onChange={(event) => setName(event.target.value)}
              className="mari-chrome-field h-8 w-full rounded px-2 text-xs disabled:opacity-60"
            />
          </label>
          <div className="space-y-1">
            <span className="block font-medium text-[var(--muted-foreground)]">Category / Tag</span>
            <div className="flex gap-1.5">
              <LmSelect
                label="Tag preset"
                disabled={busy}
                value={editTagOptions.some((p) => p.value === tag) ? tag : "__custom__"}
                onChange={(nextValue) => {
                  if (nextValue !== "__custom__") setTag(nextValue);
                }}
                className="mari-chrome-field h-8 w-36 rounded px-1.5 text-xs disabled:opacity-60"
                options={[
                  ...editTagOptions,
                  ...(!editTagOptions.some((p) => p.value === tag) ? [{ value: "__custom__", label: "custom" }] : []),
                ]}
              />
              <label htmlFor="lm-entry-custom-tag" className="sr-only">
                Custom tags
              </label>
              <input
                id="lm-entry-custom-tag"
                aria-describedby="lm-entry-tag-hint"
                type="text"
                disabled={busy}
                value={tag}
                placeholder="custom tag…"
                onChange={(event) => setTag(event.target.value)}
                className="mari-chrome-field h-8 min-w-0 flex-1 rounded px-2 text-xs disabled:opacity-60"
              />
            </div>
            <p id="lm-entry-tag-hint" className="text-[0.625rem] text-[var(--muted-foreground)]">
              Comma-separate for multi-tags (e.g. location, faction)
            </p>
            {editTemplateFields.length > 0 ? (
              <button
                type="button"
                disabled={busy}
                onClick={handleApplyEditTemplate}
                className="mari-chrome-control mari-chrome-control--small"
              >
                Fill {editTemplateKey} sheet
              </button>
            ) : null}
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1">
            <span className="block font-medium text-[var(--muted-foreground)]">Primary keywords (comma-separated)</span>
            <input
              type="text"
              disabled={busy}
              value={keysText}
              onChange={(event) => setKeysText(event.target.value)}
              className="mari-chrome-field h-8 w-full rounded px-2 text-xs disabled:opacity-60"
            />
          </label>
          <label className="space-y-1">
            <span className="block font-medium text-[var(--muted-foreground)]">
              Secondary keywords (comma-separated)
            </span>
            <input
              type="text"
              disabled={busy}
              value={secondaryKeysText}
              onChange={(event) => setSecondaryKeysText(event.target.value)}
              className="mari-chrome-field h-8 w-full rounded px-2 text-xs disabled:opacity-60"
            />
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex items-center gap-1.5 pt-4">
            <input
              type="checkbox"
              disabled={busy}
              checked={selective}
              onChange={(event) => setSelective(event.target.checked)}
            />
            <span>Selective (use secondary keys condition)</span>
          </label>
          <label className="space-y-1">
            <span className="block font-medium text-[var(--muted-foreground)]">Selective logic</span>
            <LmSelect
              label="Selective logic"
              disabled={busy || !selective}
              value={selectiveLogic}
              onChange={(nextValue) => setSelectiveLogic(nextValue as EngineSelectiveLogic)}
              className="mari-chrome-field h-8 w-full rounded px-2 text-xs disabled:opacity-60"
              options={SELECTIVE_LOGIC_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
            />
          </label>
        </div>

        <label className="block space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Description (short summary)</span>
          <textarea
            rows={2}
            disabled={busy}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            className="mari-chrome-field w-full rounded p-2 text-xs disabled:opacity-60"
          />
        </label>

        <EntryPlacementFields value={placement} onChange={setPlacement} disabled={busy} />
        <label className="block space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Content</span>
          <textarea
            rows={8}
            disabled={busy}
            value={content}
            onChange={(event) => setContent(event.target.value)}
            className="mari-chrome-field w-full rounded p-2 text-xs leading-relaxed disabled:opacity-60"
          />
        </label>

        {compendiumId && compendiumLorebookIds?.includes(node.lorebookId) ? (
          <details
            key={node.ref}
            className="rounded border border-[var(--border)]"
            onToggle={(event) => setScribeOpen(event.currentTarget.open)}
          >
            <summary className="flex min-h-11 cursor-pointer items-center px-3 font-medium">
              Scribe &amp; Weaver
            </summary>
            {scribeOpen ? (
              <div className="p-2">
                <ScribeFillSection
                  key={node.ref}
                  compendiumId={compendiumId}
                  target={{ mode: "edit", rootRef: node.ref, formDirty: hasUnsavedChanges }}
                  graphNodes={graphNodes}
                  onBusyChange={setScribeBusy}
                  onAccepted={() => setMode("read")}
                />
              </div>
            ) : null}
          </details>
        ) : null}

        <div className="space-y-3 pt-1">
          <div className="flex items-center gap-4">
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                disabled={busy}
                checked={enabled}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              <span>Enabled</span>
            </label>
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                disabled={busy}
                checked={constant}
                onChange={(event) => setConstant(event.target.checked)}
              />
              <span>Constant</span>
            </label>
          </div>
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
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              className="mari-chrome-control mari-chrome-control--small"
              onClick={() => {
                resetDraftFromNode(node);
                setMode("read");
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              className="mari-chrome-control mari-chrome-control--small font-medium"
              onClick={() => void handleSave()}
            >
              <Save size="0.75rem" />
              Save changes
            </button>
          </div>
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
            <div className="text-xs font-medium text-[var(--muted-foreground)]">Description</div>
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

  if (HostModal) {
    return (
      <HostModal
        open
        onClose={() => {
          if (!busy) onClose();
        }}
        title={node.name}
        width="max-w-2xl"
        mobileFullscreen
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
        if (event.target === event.currentTarget && !busy) onClose();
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
              onClick={onClose}
            >
              <X size="0.875rem" />
            </button>
          </div>
        </div>
        {modalBody}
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
  const [name, setName] = useState("");
  const [tag, setTag] = useState("");
  const [keysText, setKeysText] = useState("");
  const [secondaryKeysText, setSecondaryKeysText] = useState("");
  const [selective, setSelective] = useState(false);
  const [selectiveLogic, setSelectiveLogic] = useState<EngineSelectiveLogic>("and");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [constant, setConstant] = useState(false);
  const [placement, setPlacement] = useState<EntryPlacement>(() => entryPlacement());
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [fillBusy, setFillBusy] = useState(false);
  const [fillResult, setFillResult] = useState(false);

  useEffect(() => {
    if (!open) return;
    setLorebookId(
      defaultLorebookId && lorebooks.some((b) => b.id === defaultLorebookId)
        ? defaultLorebookId
        : (lorebooks[0]?.id ?? ""),
    );
    setName("");
    setTag("");
    setKeysText("");
    setSecondaryKeysText("");
    setSelective(false);
    setSelectiveLogic("and");
    setDescription("");
    setContent("");
    setEnabled(true);
    setConstant(false);
    setPlacement(entryPlacement());
    setErrorMsg(null);
    setFillBusy(false);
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

  useEffect(() => {
    if (!open || HostModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving && !fillBusy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [HostModal, onClose, open, saving, fillBusy]);

  if (!open || typeof document === "undefined") return null;

  const selectedBook = lorebooks.find((b) => b.id === lorebookId);
  const createTagOptions = buildTagPresetOptions(placementGroups);
  const firstTag = tag.split(",")[0]?.trim().toLowerCase() ?? "";
  const resolvedFamily = classifyEntryWithFallback(tag, selectedBook?.category ?? "").family;
  const customSheetKey = firstTag && sheetOverrides?.[firstTag]?.length ? firstTag : null;
  const templateKey = customSheetKey ?? resolvedFamily;
  const templateFields = sheetFields(templateKey, sheetOverrides);

  const handleApplyTemplate = () => {
    if (templateFields.length === 0) return;
    const existingFields = new Set(parseSheetLines(content).map((line) => line.field.toLowerCase()));
    const lines = templateFields
      .filter((field) => !existingFields.has(field.toLowerCase()))
      .map((field) => `${field}: `);
    if (lines.length === 0) return;
    setContent((prev) => {
      const trimmed = prev.trimEnd();
      return trimmed ? `${trimmed}\n${lines.join("\n")}` : lines.join("\n");
    });
  };

  const handleCreate = async () => {
    if (!lorebookId || !name.trim() || saving) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      const id = await createEntryApi({
        ...entryPlacement(placement),
        lorebookId,
        name: name.trim(),
        tag: tag.trim(),
        keys: parseCommaSeparatedList(keysText),
        secondaryKeys: parseCommaSeparatedList(secondaryKeysText),
        selective,
        selectiveLogic,
        description,
        content,
        enabled,
        constant,
      });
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
            disabled={saving}
            value={lorebookId}
            onChange={setLorebookId}
            className="mari-chrome-field h-8 w-full rounded px-2 text-xs"
            options={lorebooks.map((book) => ({ value: book.id, label: book.name }))}
          />
        </label>
        <label className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Name</span>
          <input
            type="text"
            disabled={saving}
            value={name}
            placeholder="e.g. North Harbor"
            onChange={(event) => setName(event.target.value)}
            className="mari-chrome-field h-8 w-full rounded px-2 text-xs"
          />
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Category / Tag</span>
          <div className="flex gap-1.5">
            <LmSelect
              label="Tag preset"
              disabled={saving}
              value={createTagOptions.some((p) => p.value === tag) ? tag : "__custom__"}
              onChange={(nextValue) => {
                if (nextValue !== "__custom__") setTag(nextValue);
              }}
              className="mari-chrome-field h-8 w-36 rounded px-1.5 text-xs"
              options={[
                ...createTagOptions,
                ...(!createTagOptions.some((p) => p.value === tag) ? [{ value: "__custom__", label: "custom" }] : []),
              ]}
            />
            <input
              type="text"
              aria-label="Custom tag"
              disabled={saving}
              value={tag}
              placeholder="custom tag…"
              onChange={(event) => setTag(event.target.value)}
              className="mari-chrome-field h-8 min-w-0 flex-1 rounded px-2 text-xs"
            />
          </div>
        </div>
        <div className="flex items-end">
          {templateFields.length > 0 ? (
            <button
              type="button"
              disabled={saving}
              onClick={handleApplyTemplate}
              className="mari-chrome-control mari-chrome-control--small"
            >
              Fill {templateKey} sheet
            </button>
          ) : null}
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Primary keywords (comma-separated)</span>
          <input
            type="text"
            disabled={saving}
            value={keysText}
            onChange={(event) => setKeysText(event.target.value)}
            className="mari-chrome-field h-8 w-full rounded px-2 text-xs"
          />
        </label>
        <label className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Secondary keywords (comma-separated)</span>
          <input
            type="text"
            disabled={saving}
            value={secondaryKeysText}
            onChange={(event) => setSecondaryKeysText(event.target.value)}
            className="mari-chrome-field h-8 w-full rounded px-2 text-xs"
          />
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex items-center gap-1.5 pt-4">
          <input
            type="checkbox"
            disabled={saving}
            checked={selective}
            onChange={(event) => setSelective(event.target.checked)}
          />
          <span>Selective (use secondary keys condition)</span>
        </label>
        <label className="space-y-1">
          <span className="block font-medium text-[var(--muted-foreground)]">Selective logic</span>
          <LmSelect
            label="Selective logic"
            disabled={saving || !selective}
            value={selectiveLogic}
            onChange={(nextValue) => setSelectiveLogic(nextValue as EngineSelectiveLogic)}
            className="mari-chrome-field h-8 w-full rounded px-2 text-xs"
            options={SELECTIVE_LOGIC_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
          />
        </label>
      </div>

      <label className="block space-y-1">
        <span className="block font-medium text-[var(--muted-foreground)]">Description (short summary)</span>
        <textarea
          rows={2}
          disabled={saving}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          className="mari-chrome-field w-full rounded p-2 text-xs"
        />
      </label>

      <EntryPlacementFields value={placement} onChange={setPlacement} disabled={saving} />
      <label className="block space-y-1">
        <span className="block font-medium text-[var(--muted-foreground)]">Content</span>
        <textarea
          rows={6}
          disabled={saving}
          value={content}
          onChange={(event) => setContent(event.target.value)}
          className="mari-chrome-field w-full rounded p-2 text-xs leading-relaxed"
        />
      </label>

      {compendiumId ? (
        <ScribeFillSection
          compendiumId={compendiumId}
          target={{
            mode: "create",
            create: {
              lorebookId,
              name: name.trim(),
              tag: tag.trim(),
              keys: parseCommaSeparatedList(keysText),
              description: description.trim(),
            },
            draft: content,
          }}
          graphNodes={graphNodes}
          onBusyChange={setFillBusy}
          onResultChange={setFillResult}
          onAccepted={(proposal) => {
            if (proposal.appliedEntryId) onCreated(proposal.appliedEntryId);
            onClose();
          }}
        />
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex items-center gap-4">
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              disabled={saving}
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            <span>Enabled</span>
          </label>
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              disabled={saving}
              checked={constant}
              onChange={(event) => setConstant(event.target.checked)}
            />
            <span>Constant</span>
          </label>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={saving || fillBusy}
            className="mari-chrome-control mari-chrome-control--small"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || fillBusy || fillResult || !lorebookId || !name.trim()}
            className="mari-chrome-control mari-chrome-control--small font-medium disabled:opacity-45"
            onClick={() => void handleCreate()}
          >
            {saving ? "Creating…" : "Create entry"}
          </button>
        </div>
      </div>
    </div>
  );

  if (HostModal) {
    return (
      <HostModal
        open
        onClose={() => !saving && !fillBusy && onClose()}
        title="New Lorebook Entry"
        width="max-w-2xl"
        mobileFullscreen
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
        if (event.target === event.currentTarget && !saving && !fillBusy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="New Lorebook Entry"
        className="flex max-h-[85vh] w-full max-w-2xl flex-col gap-3 overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--card)] p-5 shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold">New Lorebook Entry</h2>
          <button
            type="button"
            aria-label="Close"
            className="mari-chrome-control mari-chrome-control--small mari-chrome-control--icon"
            onClick={() => !saving && !fillBusy && onClose()}
          >
            <X size="0.875rem" />
          </button>
        </div>
        {body}
      </div>
    </div>,
    document.body,
  );
}
