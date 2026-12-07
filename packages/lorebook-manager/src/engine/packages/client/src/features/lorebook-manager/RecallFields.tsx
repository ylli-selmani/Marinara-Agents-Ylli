import { LmHelp } from "./LmHelp";
import { LmSelect } from "./LmSelect";
import { useEffect, useId, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { normalizeStopwordList } from "../../../../shared/src/features/agents/lorebook-manager/retrieval.js";
import {
  LINKS_MAX_PERCENT,
  SUMMARY_RELATIONS,
  namesPercentInEffect,
} from "../../../../shared/src/features/agents/lorebook-manager/summary-settings.js";
import type {
  LmBm25Strictness,
  LmRecallSettings,
  LmStage2Gate,
  LmStage2GateScope,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { fetchTextConnections, lmQueryKeys } from "./api";

export type RecallKey = keyof LmRecallSettings;

/** Compendium mode: which fields this Compendium sets itself, and the defaults the rest follow. */
export interface RecallInheritance {
  defaults: LmRecallSettings;
  overridden: ReadonlySet<RecallKey>;
  onUseDefault: (key: RecallKey) => void;
}

export interface RecallFieldsProps {
  /** What the fields show: the defaults (Settings tab) or the Compendium's resolved values. */
  value: LmRecallSettings;
  onChange: <K extends RecallKey>(key: K, value: LmRecallSettings[K]) => void;
  disabled?: boolean;
  inherit?: RecallInheritance;
  /** Shown under meaning match while it is on (the Compendium dialog's Vectorize missing). */
  meaningExtra?: ReactNode;
}

const GATE_LABELS: Record<LmStage2Gate, string> = {
  instant: "Off (fastest)",
  decision: "Decision model",
  librarian: "Librarian (language model)",
};

const GATE_DESCRIPTIONS: Record<LmStage2Gate, string> = {
  instant: "Loose matches go in as found. No extra call.",
  decision: "The Decision model from Settings checks them. Quick.",
  librarian: "One short language-model call per turn, about 1–2 seconds.",
};

const GATE_SCOPE_LABELS: Record<LmStage2GateScope, string> = {
  loose: "Loose matches only",
  loose_and_their_1hop: "Loose + their 1-hop links",
  loose_and_all_1hop: "Loose + all 1-hop links",
};

const GATE_SCOPE_DESCRIPTIONS: Record<LmStage2GateScope, string> = {
  loose: "Only entries matched by shared words or meaning alone.",
  loose_and_their_1hop: "Loose matches plus 1-hop neighbors pulled only by them.",
  loose_and_all_1hop: "Loose matches plus all 1-hop pulled neighbors (split sections stay with their parent).",
};

const STRICTNESS_LABELS: Record<LmBm25Strictness, string> = {
  loose: "Loose",
  normal: "Normal",
  strict: "Strict",
};

const STRICTNESS_DESCRIPTIONS: Record<LmBm25Strictness, string> = {
  loose: "More shared-word hits, more noise.",
  normal: "The usual balance.",
  strict: "Only entries that clearly stand out.",
};

const BUDGET_MODE_LABELS: Record<LmRecallSettings["relatedSummariesBudgetMode"], string> = {
  reserved: "Keep room for them",
  leftover: "Only if room is left",
};

const BUDGET_MODE_DESCRIPTIONS: Record<LmRecallSettings["relatedSummariesBudgetMode"], string> = {
  reserved: "Sets both shares aside first. Whatever they don't use goes back to full entries.",
  leftover: "Full entries are picked first; links only use what they leave, each up to its share.",
};

// Named after the Links line each one adds summaries to (R3, "Also describe"): the leader under its group, the
// examples under their kind, the abilities under their user.
const RELATION_LABELS: Record<(typeof SUMMARY_RELATIONS)[number], string> = {
  leads: "Led by",
  is_a: "Of this kind",
  uses: "Uses",
};

function displayValue(key: RecallKey, settings: LmRecallSettings): string {
  const value = settings[key];
  if (key === "stage2Gate") return GATE_LABELS[value as LmStage2Gate];
  if (key === "stage2GateScope") return GATE_SCOPE_LABELS[value as LmStage2GateScope];
  if (key === "bm25Strictness") return STRICTNESS_LABELS[value as LmBm25Strictness];
  if (key === "relatedSummariesBudgetMode") {
    return BUDGET_MODE_LABELS[value as LmRecallSettings["relatedSummariesBudgetMode"]];
  }
  if (key === "relatedSummariesOptionalRelations") {
    const relations = value as string[];
    if (relations.length === 0) return "none";
    return relations
      .map((relation) => RELATION_LABELS[relation as keyof typeof RELATION_LABELS] ?? relation)
      .join(", ");
  }
  if (key === "librarianConnectionId") return value ? "a connection" : "agents' default";
  if (key === "extraStopwords") {
    const words = value as string[];
    return words.length === 0 ? "none" : `${words.length} word${words.length === 1 ? "" : "s"}`;
  }
  if (typeof value === "boolean") return value ? "on" : "off";
  return String(value);
}

/**
 * Beside each field in a Compendium: "Default" while it follows the defaults, or a one-click way back to them once
 * the Compendium sets its own (Long-Term Memory's chat settings do the same per field).
 */
function InheritMark({
  field,
  inherit,
  disabled,
}: {
  field: RecallKey;
  inherit?: RecallInheritance;
  disabled?: boolean;
}) {
  if (!inherit) return null;
  const defaultText = displayValue(field, inherit.defaults);
  if (!inherit.overridden.has(field)) {
    return (
      <span
        data-lm-inherit="default"
        title={`Follows the default (${defaultText}). Change it to set this Compendium's own.`}
        className="self-start rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--muted-foreground)]"
      >
        Default
      </span>
    );
  }
  return (
    <button
      type="button"
      data-lm-inherit="own"
      disabled={disabled}
      onClick={() => inherit.onUseDefault(field)}
      className="self-start text-[0.625rem] text-[var(--muted-foreground)] underline hover:text-[var(--foreground)] disabled:opacity-50"
    >
      Use default ({defaultText})
    </button>
  );
}

function NumberField({
  field,
  label,
  help,
  min,
  max,
  step = 1,
  width = "w-16",
  props,
}: {
  field:
    | "tokenBudget"
    | "queryMessageCount"
    | "maxOneHop"
    | "maxTextHits"
    | "maxMeaningOnlyHits"
    | "stage2MaxChecks"
    | "semanticThreshold"
    | "relatedSummariesBudgetPercent"
    | "relatedSummariesNamesBudgetPercent"
    | "relatedSummariesMaxPerParent"
    | "relatedSummariesMaxPerPulledParent"
    | "relatedSummariesMaxChars";
  label: string;
  help?: string;
  min: number;
  max: number;
  step?: number;
  width?: string;
  props: RecallFieldsProps;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        <label htmlFor={id} className="text-[var(--muted-foreground)]">
          {label}
        </label>
        {help ? <LmHelp text={help} label={label} /> : null}
        <input
          id={id}
          type="number"
          min={min}
          max={max}
          step={step}
          disabled={props.disabled}
          value={props.value[field]}
          onChange={(event) => {
            const next = Number(event.target.value);
            if (event.target.value.trim() && Number.isFinite(next)) props.onChange(field, next);
          }}
          className={`mari-chrome-field h-8 ${width} rounded px-2 text-xs tabular-nums`}
          style={field.startsWith("relatedSummaries") ? { minHeight: 44, fontSize: 16 } : undefined}
        />
      </div>
      <InheritMark field={field} inherit={props.inherit} disabled={props.disabled} />
    </div>
  );
}

/** Words to skip: typed freely, cleaned the way shared-word matching reads words when the field loses focus. */
function StopwordsField({ props }: { props: RecallFieldsProps }) {
  const saved = props.value.extraStopwords.join(", ");
  const [draft, setDraft] = useState(saved);
  useEffect(() => setDraft(saved), [saved]);
  const id = useId();
  return (
    <div className="space-y-1">
      <span className="flex flex-wrap items-center gap-2">
        <label htmlFor={id} className="text-[var(--muted-foreground)]">
          Words to skip
        </label>
        <LmHelp
          label="Words to skip"
          text='Words that show up everywhere in your chats and pull in unrelated entries. They never count as shared words; keywords still match them. Common words like "the" are always skipped.'
        />
        <InheritMark field="extraStopwords" inherit={props.inherit} disabled={props.disabled} />
      </span>
      <textarea
        id={id}
        rows={2}
        disabled={props.disabled}
        value={draft}
        placeholder="e.g. eyes, smiled, looked"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          const words = normalizeStopwordList([draft]);
          setDraft(words.join(", "));
          if (words.join(",") !== props.value.extraStopwords.join(",")) props.onChange("extraStopwords", words);
        }}
        className="mari-chrome-field w-full rounded px-2.5 py-1.5 text-sm md:text-xs"
      />
    </div>
  );
}

/**
 * The Recall settings: budgets, matching, meaning match and the loose-match check. The Settings tab shows the
 * defaults; the Compendium dialog shows the same fields with what the Compendium sets itself.
 */
export function RecallFields(props: RecallFieldsProps) {
  const { value, onChange, disabled, inherit } = props;
  const linksTotal = value.relatedSummariesBudgetPercent + value.relatedSummariesNamesBudgetPercent;
  const namesInEffect = namesPercentInEffect(
    value.relatedSummariesBudgetPercent,
    value.relatedSummariesNamesBudgetPercent,
  );
  const connectionsQuery = useQuery({
    queryKey: lmQueryKeys.connections,
    queryFn: fetchTextConnections,
    enabled: value.stage2Gate === "librarian",
    staleTime: 60_000,
  });
  const connections = connectionsQuery.data ?? [];

  return (
    <div className="space-y-2.5">
      <style>{`[data-lm-summary-budget] [role="combobox"], [data-lm-summary-budget] select { min-height: 44px !important; font-size: 16px !important; }`}</style>
      <div className="flex flex-wrap items-start gap-3">
        <NumberField
          field="tokenBudget"
          label="Token budget"
          help="Soft cap on total lorebook tokens injected per turn. Lower-ranked entries stay out once this limit is filled."
          min={100}
          max={128000}
          width="w-24"
          props={props}
        />
        <NumberField
          field="queryMessageCount"
          label="Messages to match"
          help="Keywords and shared words look at this many of the latest messages (yours and the replies). Meaning match uses your own last messages only, like the Engine's lorebook vectors."
          min={1}
          max={10}
          props={props}
        />
        <NumberField
          field="maxTextHits"
          label="Shared-word matches"
          help="Cap on non-keyword entries found by shared wording and meaning (0 disables shared-word and meaning search)."
          min={0}
          max={25}
          props={props}
        />
        <NumberField
          field="maxOneHop"
          label="Extra linked entries"
          help="Maximum linked neighbor entries pulled in past direct hits (0 disables link pulls). A pinned Part of section never takes a slot, so a split entry stays whole."
          min={0}
          max={20}
          props={props}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-[var(--muted-foreground)]">
          <input
            type="checkbox"
            disabled={disabled}
            checked={value.respectBookBudgets}
            onChange={(event) => onChange("respectBookBudgets", event.target.checked)}
          />
          <span>Respect each lorebook&apos;s own token budget when no override is set</span>
        </label>
        <LmHelp
          label="lorebook budgets"
          text="A lorebook's own token budget (set in the lorebook) also caps what that book sends, unless the Compendium sets a budget for it."
        />
        <InheritMark field="respectBookBudgets" inherit={inherit} disabled={disabled} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-[var(--muted-foreground)]">
          <input
            type="checkbox"
            disabled={disabled}
            checked={value.looseMatchesPullLinks}
            onChange={(event) => onChange("looseMatchesPullLinks", event.target.checked)}
          />
          <span>Loose matches can pull linked entries</span>
        </label>
        <LmHelp
          label="loose link pulls"
          text="Allows entries found only by shared words or meaning (score 3.5+) to pull 1-hop linked neighbors. Off by default."
        />
        <InheritMark field="looseMatchesPullLinks" inherit={inherit} disabled={disabled} />
      </div>

      <div className="space-y-1.5 border-t border-[var(--border)] pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-[var(--muted-foreground)]">
            <input
              type="checkbox"
              disabled={disabled}
              checked={value.semanticEnabled}
              onChange={(event) => onChange("semanticEnabled", event.target.checked)}
            />
            <span>Also find entries by meaning, not just keywords</span>
          </label>
          <LmHelp
            label="meaning match"
            text="Compares the scene with each entry's meaning using an embedding model, so entries come in without an exact keyword. Needs an embedding connection; entries are indexed once."
          />
          <InheritMark field="semanticEnabled" inherit={inherit} disabled={disabled} />
        </div>
        {value.semanticEnabled ? (
          <div className="flex flex-wrap items-start gap-3">
            <NumberField
              field="semanticThreshold"
              label="Min. similarity"
              help="How close in meaning an entry has to be (0–1). Lower finds more, higher finds less."
              min={0.05}
              max={0.95}
              step={0.05}
              props={props}
            />
            <NumberField
              field="maxMeaningOnlyHits"
              label="Max meaning-only"
              help="Most entries found by meaning alone (without shared words). Capped by Shared-word matches."
              min={0}
              max={25}
              props={props}
            />
            {props.meaningExtra}
          </div>
        ) : null}
        {value.semanticEnabled ? (
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-[var(--muted-foreground)]">
              <input
                type="checkbox"
                disabled={disabled}
                checked={value.meaningIncludeReplies}
                onChange={(event) => onChange("meaningIncludeReplies", event.target.checked)}
              />
              <span>Include character context</span>
            </label>
            <LmHelp
              label="character context"
              text="Also searches the recent replies separately and keeps the stronger match. Your own messages are searched as they are. This embeds a second text each turn."
            />
            <InheritMark field="meaningIncludeReplies" inherit={inherit} disabled={disabled} />
          </div>
        ) : null}
      </div>

      <div data-lm-related-summaries className="space-y-1.5 border-t border-[var(--border)] pt-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[var(--muted-foreground)]">Links</span>
          <LmHelp
            wide
            label="links"
            text="Every entry in the prompt ends with a Links block that names what it links to, worded from that entry (Located in: North Harbor, Allies: Mina). Entries that are in the prompt are named first, then the entry's own place or kind, then (under entries the turn found itself) every other link, up to 8 names a line. A linked entry that isn't in the prompt can get a related summary under its parent instead: the saved Summary, not the whole entry. Parents are places and keyword hits, an active character's linked entry, and entries a link pulled in (with fewer lines). What the turn's text mentions comes first; the rest change from turn to turn. Loose matches don't start summaries, empty descriptions are skipped, and no extra model call is made."
          />
        </div>

        <div className="flex flex-wrap items-start gap-3">
          <div className="flex flex-col gap-1" data-lm-summary-budget>
            <div className="flex min-h-11 items-center gap-1.5 text-[var(--muted-foreground)] sm:min-h-0">
              <span>Budget</span>
              <LmHelp
                wide
                label="links budget"
                text="Keep room for them sets both shares of the token budget aside first; whatever they don't use goes back to full entries. Only if room is left picks full entries first and lets the links use what's left, each up to its share."
              />
              <LmSelect
                label="Links budget"
                disabled={disabled}
                value={value.relatedSummariesBudgetMode}
                onChange={(nextValue) =>
                  onChange("relatedSummariesBudgetMode", nextValue as LmRecallSettings["relatedSummariesBudgetMode"])
                }
                className="mari-chrome-field min-h-11 rounded px-2 text-base"
                options={(Object.keys(BUDGET_MODE_LABELS) as Array<keyof typeof BUDGET_MODE_LABELS>).map((mode) => ({
                  value: mode,
                  label: BUDGET_MODE_LABELS[mode],
                  description: BUDGET_MODE_DESCRIPTIONS[mode],
                }))}
              />
            </div>
            <InheritMark field="relatedSummariesBudgetMode" inherit={inherit} disabled={disabled} />
          </div>
          <NumberField
            field="relatedSummariesNamesBudgetPercent"
            label="Links: up to (% of budget)"
            help="The most of the token budget the names in Links blocks may use (0–50%; 0 turns the names off). Spent on entries in the prompt first, then each entry's own place or kind, then the rest, under entries the turn found itself (a place, a keyword hit, a character's linked entry). The summaries have their own share; together the two take at most 50%, and the names get what the summaries leave of it."
            min={0}
            max={50}
            props={props}
          />
          <NumberField
            field="relatedSummariesBudgetPercent"
            label="Summaries: up to (% of budget)"
            help="The most of the token budget the related summaries may use (0–50%; 0 turns them off). Together with the names at most 50%, and the summaries come first. With both shares at 0, the Links blocks are off, an active character's family lines too."
            min={0}
            max={50}
            props={props}
          />
          <NumberField
            field="relatedSummariesMaxPerParent"
            label="Max per parent"
            help="Most summary lines under a place, a keyword hit or an active character's linked entry (1–30)."
            min={1}
            max={30}
            props={props}
          />
          <NumberField
            field="relatedSummariesMaxPerPulledParent"
            label="Max per pulled parent"
            help="Most summary lines under an entry a link pulled in (0–30; 0 = none). It names the entry that pulled it, never describes it."
            min={0}
            max={30}
            props={props}
          />
          <NumberField
            field="relatedSummariesMaxChars"
            label="Max description chars"
            help="Longest description shown for each related summary (40–1000 characters)."
            min={40}
            max={1000}
            step={10}
            width="w-20"
            props={props}
          />
        </div>
        {linksTotal > LINKS_MAX_PERCENT ? (
          <p data-lm-links-over-cap className="text-[0.6875rem] text-amber-400">
            Links and Summaries add up to {linksTotal}%, but together they use at most {LINKS_MAX_PERCENT}%. The
            summaries come first, so the names get {namesInEffect}%.
          </p>
        ) : null}

        <fieldset className="flex flex-col gap-1">
          <legend className="flex items-center gap-1.5 text-[var(--muted-foreground)]">
            Also describe
            <LmHelp
              label="also describe"
              text="Places, sections, members, belongings, the both-ways relations and Weak links always get a related summary under their parent. Ticked lines get one too: Led by describes a group's leader, Of this kind the examples of a kind, Uses a user's abilities. Unticked, they are still named."
            />
          </legend>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {SUMMARY_RELATIONS.map((relation) => (
              <label
                key={relation}
                className="flex min-h-11 items-center gap-2 text-[var(--muted-foreground)] sm:min-h-0"
              >
                <input
                  type="checkbox"
                  disabled={disabled}
                  checked={value.relatedSummariesOptionalRelations.includes(relation)}
                  onChange={(event) => {
                    const next = event.target.checked
                      ? [...value.relatedSummariesOptionalRelations, relation]
                      : value.relatedSummariesOptionalRelations.filter((item) => item !== relation);
                    onChange("relatedSummariesOptionalRelations", next);
                  }}
                />
                <span>{RELATION_LABELS[relation]}</span>
              </label>
            ))}
          </div>
          <InheritMark field="relatedSummariesOptionalRelations" inherit={inherit} disabled={disabled} />
        </fieldset>
      </div>

      <div className="space-y-1.5 border-t border-[var(--border)] pt-2">
        {/* Not under meaning match: shared-word hits are checked too, so the gate helps without embeddings. */}
        <div className="flex flex-wrap items-start gap-3">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5">
              <span className="text-[var(--muted-foreground)]">Check loose matches</span>
              <LmHelp
                wide
                label="check loose matches"
                text="Entries found only by shared words or by meaning can be noise. A check asks a model which ones fit the scene; anything it can't answer stays in. Keyword, constant, location and linked hits are never checked."
              />
              <LmSelect
                label="Check loose matches"
                disabled={disabled}
                value={value.stage2Gate}
                onChange={(nextValue) => onChange("stage2Gate", nextValue as LmStage2Gate)}
                className="mari-chrome-field h-8 rounded px-2 text-xs"
                options={(Object.keys(GATE_LABELS) as LmStage2Gate[]).map((gate) => ({
                  value: gate,
                  label: GATE_LABELS[gate],
                  description: GATE_DESCRIPTIONS[gate],
                }))}
              />
            </div>
            <InheritMark field="stage2Gate" inherit={inherit} disabled={disabled} />
          </div>
          {value.stage2Gate !== "instant" ? (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-1.5">
                <span className="text-[var(--muted-foreground)]">What to check</span>
                <LmSelect
                  label="What to check"
                  disabled={disabled}
                  value={value.stage2GateScope}
                  onChange={(nextValue) => onChange("stage2GateScope", nextValue as LmStage2GateScope)}
                  className="mari-chrome-field h-8 rounded px-2 text-xs"
                  options={(Object.keys(GATE_SCOPE_LABELS) as LmStage2GateScope[]).map((scope) => ({
                    value: scope,
                    label: GATE_SCOPE_LABELS[scope],
                    description: GATE_SCOPE_DESCRIPTIONS[scope],
                  }))}
                />
              </div>
              <InheritMark field="stage2GateScope" inherit={inherit} disabled={disabled} />
            </div>
          ) : null}
          {value.stage2Gate !== "instant" ? (
            <NumberField
              field="stage2MaxChecks"
              label="Max checks"
              help="Maximum entries the model checks per turn. Unchecked entries stay in."
              min={1}
              max={32}
              props={props}
            />
          ) : null}
          {value.stage2Gate === "librarian" ? (
            <div className="flex flex-col gap-1">
              <label className="flex items-center gap-1.5">
                <span className="text-[var(--muted-foreground)]">Connection</span>
                <LmSelect
                  label="Connection"
                  disabled={disabled}
                  value={value.librarianConnectionId ?? ""}
                  onChange={(nextValue) => onChange("librarianConnectionId", nextValue || null)}
                  className="mari-chrome-field h-8 max-w-[14rem] rounded px-2 text-xs"
                  options={[
                    { value: "", label: "Agents' default, then the chat's" },
                    ...connections.map((connection) => ({ value: connection.id, label: connection.name })),
                    // A saved connection that has since been deleted stays visible, as in Saucelings' picker.
                    ...(value.librarianConnectionId &&
                    connectionsQuery.data &&
                    !connections.some((connection) => connection.id === value.librarianConnectionId)
                      ? [{ value: value.librarianConnectionId, label: "Missing connection" }]
                      : []),
                  ]}
                />
              </label>
              <InheritMark field="librarianConnectionId" inherit={inherit} disabled={disabled} />
            </div>
          ) : null}
        </div>
      </div>

      <details data-lm-recall-wording className="border-t border-[var(--border)] pt-2">
        <summary className="cursor-pointer font-medium text-[var(--muted-foreground)] hover:text-[var(--foreground)]">
          Matching and wording
        </summary>
        <div className="mt-2 space-y-2.5">
          <StopwordsField props={props} />
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[var(--muted-foreground)]">Shared-word strictness</span>
              <LmHelp
                label="shared-word strictness"
                text="How far an entry found only by shared words has to stand out from the best one to count."
              />
              <LmSelect
                label="Shared-word strictness"
                disabled={disabled}
                value={value.bm25Strictness}
                onChange={(nextValue) => onChange("bm25Strictness", nextValue as LmBm25Strictness)}
                className="mari-chrome-field h-8 rounded px-2 text-xs"
                options={(Object.keys(STRICTNESS_LABELS) as LmBm25Strictness[]).map((level) => ({
                  value: level,
                  label: STRICTNESS_LABELS[level],
                  description: STRICTNESS_DESCRIPTIONS[level],
                }))}
              />
            </div>
            <InheritMark field="bm25Strictness" inherit={inherit} disabled={disabled} />
          </div>
        </div>
      </details>
    </div>
  );
}
