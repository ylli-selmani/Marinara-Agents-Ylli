import { LmSelect } from "./LmSelect";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
  LmLoresmithMode,
  LmLoresmithOverride,
  LmLoresmithSettings,
  LmScribeProseMode,
  LmScribeSettings,
  LmScribeTrigger,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { fetchTextConnections, lmQueryKeys } from "./api";

// Loresmith's and Scribe & Weaver's settings. Precedent: RecallFields in this package (labels, field sizes, the
// Librarian's connection select), so the Settings tabs read alike.

export const LORESMITH_MODE_LABELS: Record<LmLoresmithMode, string> = {
  off: "Off",
  suggest: "Suggest (to Review)",
  automatic: "Automatic",
};

const SCRIBE_TRIGGER_LABELS: Record<LmScribeTrigger, string> = {
  after_loresmith: "After a Loresmith change is applied",
  on_demand: "Only when I run it",
};

const SCRIBE_PROSE_MODE_LABELS: Record<LmScribeProseMode, string> = {
  keep_prose: "Keep prose as-is",
  convert_to_sheet: "Convert prose to sheet",
};

const SCRIBE_PROSE_MODE_DESCRIPTIONS: Record<LmScribeProseMode, string> = {
  keep_prose: "Tidy fixes keys, summary, and tag without adding sheet lines to prose entries.",
  convert_to_sheet: "Replaces prose entries with a clean Description and non-repeating sheet lines (shown in Review).",
};

function ConnectionSelect({
  value,
  onChange,
  disabled,
  emptyLabel,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean;
  emptyLabel: string;
}) {
  const connectionsQuery = useQuery({
    queryKey: lmQueryKeys.connections,
    queryFn: fetchTextConnections,
    staleTime: 60_000,
  });
  const connections = connectionsQuery.data ?? [];
  return (
    <label className="flex items-center gap-1.5">
      <span className="text-[var(--muted-foreground)]">Connection</span>
      <LmSelect
        label="Connection"
        disabled={disabled}
        value={value ?? ""}
        onChange={(nextValue) => onChange(nextValue || null)}
        className="mari-chrome-field h-8 max-w-[14rem] rounded px-2 text-xs"
        options={[
          { value: "", label: emptyLabel },
          ...connections.map((connection) => ({ value: connection.id, label: connection.name })),
          ...(value && connectionsQuery.data && !connections.some((connection) => connection.id === value)
            ? [{ value, label: "Missing connection" }]
            : []),
        ]}
      />
    </label>
  );
}

/** Blank = the model's own default. Precedent: NumberInput here, with a placeholder for the blank state. */
function TemperatureInput({
  value,
  disabled,
  onChange,
}: {
  value: number | null;
  disabled?: boolean;
  onChange: (value: number | null) => void;
}) {
  // The typed text, kept as is so "0." can become "0.7"; only a whole number is passed on. Save clamps it to 0–2.
  const [text, setText] = useState(value === null ? "" : String(value));
  useEffect(() => {
    setText((current) => {
      const shown = current.trim() ? Number(current) : null;
      return shown === value ? current : value === null ? "" : String(value);
    });
  }, [value]);
  return (
    <label
      className="flex items-center gap-1.5"
      title="Leave blank for the model's own default. Google asks Gemini 3 to keep 1.0; reasoning models ignore it."
    >
      <span className="text-[var(--muted-foreground)]">Temperature</span>
      <input
        type="text"
        inputMode="decimal"
        disabled={disabled}
        placeholder="Model default"
        value={text}
        onChange={(event) => {
          const raw = event.target.value.replace(",", ".");
          setText(raw);
          if (!raw.trim()) onChange(null);
          else if (/^\d*\.?\d+$/.test(raw.trim())) onChange(Number(raw));
        }}
        className="mari-chrome-field h-8 w-28 rounded px-2 text-xs tabular-nums"
      />
    </label>
  );
}

function NumberInput({
  label,
  title,
  value,
  min,
  max,
  disabled,
  onChange,
}: {
  label: string;
  title?: string;
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <label className="flex items-center gap-1.5" title={title}>
      <span className="text-[var(--muted-foreground)]">{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        step={1}
        disabled={disabled}
        value={value}
        onChange={(event) => {
          // As RecallFields: the typed value as is (so "20" can be typed past min 5); Save clamps it.
          const next = Number(event.target.value);
          if (event.target.value.trim() && Number.isFinite(next)) onChange(Math.round(next));
        }}
        className="mari-chrome-field h-8 w-16 rounded px-2 text-xs tabular-nums"
      />
    </label>
  );
}

function ModeSelect({
  value,
  onChange,
  disabled,
}: {
  value: LmLoresmithMode;
  onChange: (value: LmLoresmithMode) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex items-center gap-1.5">
      <span className="text-[var(--muted-foreground)]">Loresmith</span>
      <LmSelect
        label="Loresmith"
        disabled={disabled}
        value={value}
        onChange={(nextValue) => onChange(nextValue as LmLoresmithMode)}
        className="mari-chrome-field h-8 rounded px-2 text-xs"
        options={(Object.keys(LORESMITH_MODE_LABELS) as LmLoresmithMode[]).map((mode) => ({
          value: mode,
          label: LORESMITH_MODE_LABELS[mode],
        }))}
      />
    </label>
  );
}

/** The Settings tab's Loresmith defaults. */
export function LoresmithFields({
  value,
  onChange,
  disabled,
  section = "all",
}: {
  value: LmLoresmithSettings;
  onChange: <K extends keyof LmLoresmithSettings>(key: K, value: LmLoresmithSettings[K]) => void;
  disabled?: boolean;
  section?: "agent" | "world" | "all";
}) {
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-3">
        {section !== "agent" ? (
          <>
            <ModeSelect value={value.mode} onChange={(mode) => onChange("mode", mode)} disabled={disabled} />
            <NumberInput
              label="Every"
              title="Reads the chat after this many replies have settled."
              value={value.everyNTurns}
              min={1}
              max={50}
              disabled={disabled}
              onChange={(next) => onChange("everyNTurns", next)}
            />
            <span className="-ml-1.5 text-[var(--muted-foreground)]">replies</span>
          </>
        ) : null}
        {section !== "world" ? (
          <>
            <NumberInput
              label="Read behind"
              title="Counts AI replies: 0 reads the newest reply, 1 waits one reply. A reply it hasn't read can still be swiped without writing lore."
              value={value.readBehind}
              min={0}
              max={5}
              disabled={disabled}
              onChange={(next) => onChange("readBehind", next)}
            />
            <ConnectionSelect
              value={value.connectionId}
              onChange={(next) => onChange("connectionId", next)}
              disabled={disabled}
              emptyLabel="Agents' default, then the chat's"
            />
          </>
        ) : null}
      </div>
      {section !== "world" ? (
        <div className="flex flex-wrap items-center gap-3">
          <NumberInput
            label="Max tokens"
            title="The longest answer the model may give. A thinking model spends part of it reasoning; raise it when runs say the answer was cut off."
            value={value.maxTokens}
            min={512}
            max={65536}
            disabled={disabled}
            onChange={(next) => onChange("maxTokens", next)}
          />
          <TemperatureInput
            value={value.temperature}
            disabled={disabled}
            onChange={(next) => onChange("temperature", next)}
          />
        </div>
      ) : null}
      <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
        {section === "agent" ? (
          <>
            These connection and generation settings apply to every Compendium. Choose when Loresmith runs in World
            settings.
          </>
        ) : section === "world" ? (
          <>
            Default mode and interval for Compendiums that follow these settings. Automatic still waits in Review when
            the chat&apos;s Review Agent Outputs is on. Connection and generation settings are in Agent settings.
          </>
        ) : (
          <>
            After every few replies, Loresmith reads what happened and suggests new facts for existing entries and new
            entries for people, places and things that matter. Read behind keeps the newest replies unread until they
            settle. Backfill (in Activity) reads older messages Loresmith hasn&apos;t read yet. One model call per run,
            in the background; your replies never wait for it. Locked entries are never touched. Suggestions wait in
            Review. Automatic applies changes without Review when the chat&apos;s Review Agent Outputs is off; you can
            undo them in Activity.
          </>
        )}
      </p>
    </div>
  );
}

/** The Settings tab's Scribe & Weaver defaults (global only). */
export function ScribeWeaverFields({
  value,
  onChange,
  disabled,
}: {
  value: LmScribeSettings;
  onChange: <K extends keyof LmScribeSettings>(key: K, value: LmScribeSettings[K]) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1.5">
          <span className="text-[var(--muted-foreground)]">Runs</span>
          <LmSelect
            label="Runs"
            disabled={disabled}
            value={value.trigger}
            onChange={(nextValue) => onChange("trigger", nextValue as LmScribeTrigger)}
            className="mari-chrome-field h-8 rounded px-2 text-xs"
            options={(Object.keys(SCRIBE_TRIGGER_LABELS) as LmScribeTrigger[]).map((trigger) => ({
              value: trigger,
              label: SCRIBE_TRIGGER_LABELS[trigger],
            }))}
          />
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-[var(--muted-foreground)]">Prose entries</span>
          <LmSelect
            label="Prose entries"
            disabled={disabled}
            value={value.proseMode}
            onChange={(nextValue) => onChange("proseMode", nextValue as LmScribeProseMode)}
            className="mari-chrome-field h-8 rounded px-2 text-xs"
            options={(Object.keys(SCRIBE_PROSE_MODE_LABELS) as LmScribeProseMode[]).map((mode) => ({
              value: mode,
              label: SCRIBE_PROSE_MODE_LABELS[mode],
              description: SCRIBE_PROSE_MODE_DESCRIPTIONS[mode],
            }))}
          />
        </label>
        <NumberInput
          label="Entries per run"
          title="How many entries one Tidy run sends to the model."
          value={value.batchSize}
          min={5}
          max={50}
          disabled={disabled}
          onChange={(next) => onChange("batchSize", next)}
        />
        <ConnectionSelect
          value={value.connectionId}
          onChange={(next) => onChange("connectionId", next)}
          disabled={disabled}
          emptyLabel="Same as Loresmith"
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <NumberInput
          label="Max tokens"
          title="The longest answer the model may give for one run. A thinking model spends part of it reasoning; raise it when runs say the answer was cut off."
          value={value.maxTokens}
          min={512}
          max={65536}
          disabled={disabled}
          onChange={(next) => onChange("maxTokens", next)}
        />
        <TemperatureInput
          value={value.temperature}
          disabled={disabled}
          onChange={(next) => onChange("temperature", next)}
        />
      </div>
      <p className="text-[0.6875rem] text-[var(--muted-foreground)]">
        Scribe &amp; Weaver tidies entries: Scribe adds a short summary and a tag where missing and fixes keywords (a
        needed alias in, a broad word like &ldquo;harbor&rdquo; out), and Weaver suggests links between related entries.
        Runs after applied Loresmith edits (gathered for 20 seconds, then one run), or on a whole Compendium from Review
        (Tidy entries). Suggestions wait in Review, where you can trim them before applying.
      </p>
    </div>
  );
}

/** In a Compendium: Loresmith's mode and interval, each following the default until set here. */
export function LoresmithOverrideFields({
  defaults,
  overrides,
  onChange,
  disabled,
}: {
  defaults: LmLoresmithSettings;
  overrides: LmLoresmithOverride;
  onChange: (next: LmLoresmithOverride) => void;
  disabled?: boolean;
}) {
  const mode = overrides.mode ?? defaults.mode;
  const every = overrides.everyNTurns ?? defaults.everyNTurns;
  const mark = (field: keyof LmLoresmithOverride, defaultText: string) =>
    overrides[field] === undefined ? (
      <span
        data-lm-inherit="default"
        title={`Follows the default (${defaultText}). Change it to set this Compendium's own.`}
        className="self-center rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]"
      >
        Default
      </span>
    ) : (
      <button
        type="button"
        data-lm-inherit="own"
        disabled={disabled}
        onClick={() => {
          const next = { ...overrides };
          delete next[field];
          onChange(next);
        }}
        className="self-center text-[0.625rem] text-[var(--muted-foreground)] underline hover:text-[var(--foreground)] disabled:opacity-50"
      >
        Use default ({defaultText})
      </button>
    );
  return (
    <div className="flex flex-wrap items-center gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <ModeSelect value={mode} onChange={(next) => onChange({ ...overrides, mode: next })} disabled={disabled} />
        {mark("mode", LORESMITH_MODE_LABELS[defaults.mode])}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <NumberInput
          label="Every"
          value={every}
          min={1}
          max={50}
          disabled={disabled}
          onChange={(next) => onChange({ ...overrides, everyNTurns: next })}
        />
        <span className="-ml-1 text-[var(--muted-foreground)]">replies</span>
        {mark("everyNTurns", String(defaults.everyNTurns))}
      </div>
    </div>
  );
}
