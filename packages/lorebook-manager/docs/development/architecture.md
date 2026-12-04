# Lorebook Manager architecture

This document maps `packages/lorebook-manager` across shared contracts, server services, client workbench components, Engine host boundaries, and persistence documents.

## Package layout and build

Source files live under `src/engine/packages/` in the same layout used by Marinara Engine plugins:

- `shared/src/features/agents/lorebook-manager/`: Zod/TypeScript schemas (`schema.ts`), `ref` parsing and canonical `relationships` keys (`entity-ref.ts`), relation definitions (`relations.ts`), Stage 1 retrieval engine (`retrieval.ts`), D3 graph data builder and the mention term compiler Fill shares (`graph-model.ts`), prompt defaults/overrides (`prompts.ts`), sheet parsing (`sheets.ts`), settings resolution (`settings-helpers.ts`, `summary-settings.ts`), related-summary lines (`related-summaries.ts`), placement and headings (`placement.ts`), compendium scoping (`compendium-helpers.ts`), the record/text/stub-placeholder helpers every writer and the live path share (`text-helpers.ts`), and how names are compared (`names.ts`: `comparableFact`; `sameEntityName` for identity; `nameOverlaps`, whole-word containment, only for Loresmith's duplicate rule and Create & fill's notes).
- `server/src/services/lorebook-manager/`: plugin lifecycle (`server-entry.ts`), typed runtime adapter (`package-runtime.ts`), Fastify API (`routes.ts`), live-turn claims and gating (`live-claims.ts`, `stage2-gate.ts`), live retrieval orchestrator (`live-retrieval.ts`), semantic vector cache (`semantic-index.ts`), background extractors (`loresmith.ts`, `scribe-weaver.ts`), on-request jobs (`node-tools.ts` for inspector Scribe & Weaver runs, `fill-entry.ts` for Write with the Scribe), stores (`settings-store.ts`, `compendiums-store.ts`, `proposals-store.ts`, `forbid-store.ts`), what the writers share (`writer-helpers.ts`: model JSON parsing, the key limits and Apply's key merge, capped run records; a leaf that imports no writer), the cards waiting in Review laid over an entry for a prompt (`pending-overlay.ts`: Apply's rules, the prompt's view only, waiting links left out; Fill lays over every card for the entry, Loresmith only the card it folds into, Scribe & Weaver none), and one reader for Character Card and Persona fields (`card-fields.ts`: the graph node, its mention scan text and the fill allowlist; a V2 card reads only its data block).
- `client/src/features/lorebook-manager/`: plugin entry (`client-entry.tsx`), HTTP helpers (`api.ts`), shared UI/types (`types.ts`, `host-components.ts`, `LmSelect.tsx`, `LmHelp.tsx`, `useFillHeight.ts`, `useCompactViewport.ts`, `useEntryMutations.ts`, `pickers.tsx`, `category-icons.ts`), helpers (`entry-utils.ts`, `graph-navigation.ts`, `inspector-mentions.ts`, `link-edit-helpers.ts`, `scoped-settings.ts`, `fill-sources.ts`, `tag-options.ts`), workbench shell (`LorebookManagerDetail.tsx`, `LorebookGraph.tsx`, `GraphInspector.tsx`, `NodeToolsPanel.tsx`, `EntryReaderModal.tsx`, `EntryFormFields.tsx`, `ScribeFillSection.tsx`, `CompendiumModal.tsx`, `LinkedEntryModal.tsx`), workflow tabs (`SimulatePanel.tsx`, `ActivityPanel.tsx`, `LoresmithActivity.tsx`, `ReviewPanel.tsx`, `SettingsPanel.tsx`, `CompendiumSettingsPanel.tsx`, `ForbiddenNames.tsx`, `CategoriesFields.tsx`, `PlacementFields.tsx`, `RecallFields.tsx`, `AgentFields.tsx`, `PromptFields.tsx`), and chat slots (`ChatActivityCard.tsx`, `ChatSettingsPanel.tsx`).
- Tests: 22 regression suites at the repo root (`tests/lorebook-manager-*.regression.ts`).

The manifest (`manifest.json`) targets `capabilityApi` `1.840` on Engine `>=2.5.2 <4.0.0`, requests permissions `["chat-read", "prompt-context", "routes", "storage", "ui"]`, mounts into `agentDetail` for agent ID `lorebook-manager`, and registers `chat-activity` and `chat-settings` slots. Root build script `scripts/build-feature-packages.mjs` outputs `client.js`, `server.mjs`, `agents.json`, `manifest.json`, `locales/en.json`, and release ZIPs under `artifacts/`.

## Engine boundaries and data invariants

Package-owned metadata (`compendium`, `chat_binding`, `settings`, `loresmith_*`, `scribe_*`, `proposal`, `vectors`, `live_run`) is stored through `LorebookManagerDocumentStore` (`package-runtime.ts`), which supports `expectedRevision` compare-and-set. Engine lorebooks, entries, Character Cards, and Personas use `runtime.resources` (such as `updateLorebookEntry`), which has no revision CAS or multi-entry transactions.

Compendium `overrides.world` optionally stores a complete `{placement, sheets}` configuration. Both objects are required on writes; omitting the bundle preserves it, and `null` clears it. `resolveCompendiumSettings` merges Recall/Loresmith field overrides, inherits the global world configuration when absent, and otherwise uses the saved world snapshot. Runtime retrieval, Loresmith, Scribe, entry dialogs, Graph and Simulate use that resolver. Explicit empty custom sheet arrays mean free text. Shared Engine entry content remains shared across Compendiums.

Explicit links are saved in each Engine `LorebookEntry.relationships` map (`targetKey -> relation`). In `entity-ref.ts`, `toRelationshipKey("lore:<id>")` strips `"lore:"` to a bare `<id>` so it matches native Engine deduplication; Character Cards and Personas keep `"char:<id>"` and `"persona:<id>"`.

Because Engine Character Cards and Personas have no `relationships` map of their own, any link touching a card or persona lives on the lorebook entry. Symmetric relations (`isImpliedMutualLink`) resolve in both directions during graph rendering and retrieval even when stored only on one side.

When a Compendium includes a Character Card whose lore entry links via `represents -> char:<id>` (and excludes that card from direct triggering), Stage 1 strips the full linked lore entry while the card is active in chat, emits only populated card-state lines configured in `Settings -> Categories -> Character -> Sent while the card is active`, and lets the active card inherit the linked entry's graph links. When the character is only mentioned without an active card, the full linked entry triggers as usual.

Most client calls use `/api/lorebook-manager/*`, while entry edits and relationship patches in `api.ts` call Engine REST entry routes directly outside package store locks.

## Persistence documents and runtime state

All package documents are stored under package ID `lorebook-manager`:

| Document ID pattern | `kind` | Owner module | Purpose and limits |
| --- | --- | --- | --- |
| `settings:global` | `settings` | `settings-store.ts` | Global defaults for `recall`, `loresmith`, `scribe`, `prompts`, `sheets`, `placement` (`expectedRevision` CAS) |
| `compendium:<uuid>` | `compendium` | `compendiums-store.ts` | Lorebook/card/persona bundle, `worldMapId`, overrides, `bookTokenBudgets` |
| `chat_binding:<chatId>` | `chat_binding` | `compendiums-store.ts` | Active `compendiumId` bound to a chat |
| `loresmith_state:<chatId>` | `loresmith_state` | `loresmith.ts` | Watermark, `forwardFrom`, failure cooldown, `processed` key set (`MAX_PROCESSED_KEYS = 20_000`) |
| `loresmith_run:<chatId>` | `loresmith_run` | `loresmith.ts` | Last `MAX_RECORDED_RUNS = 50` extraction runs per chat |
| `scribe_state:<compendiumId>` | `scribe_state` | `scribe-weaver.ts` | Per-entry hashes, `SCRIBE_RULES_VERSION = 4`, fill tracking |
| `scribe_run:<compendiumId>` | `scribe_run` | `scribe-weaver.ts` | Last `MAX_RECORDED_RUNS = 20` tidy/link runs per Compendium |
| `proposal:<uuid>` | `proposal` | `proposals-store.ts` | Queued or historical entry updates, creates, and link additions (`revision` CAS, `undoSnapshot`); every 25th decision prunes decided ones to the newest 500, never pending ones |
| `loresmith_forbid:<compendiumId>` | `loresmith_forbid` | `forbid-store.ts` | Names Loresmith never suggests as new entries in this Compendium (exact name, at most 500) |
| `vectors:<lorebookId>:<hash16>` | `vectors` | `semantic-index.ts` | Base64 `Float32Array` embeddings per space hash (`sha256(spaceId).slice(0, 16)`) |
| `live_run:<chatId>` | `live_run` | `live-retrieval.ts` | Last `MAX_RECORDED_RUNS = 20` live-turn retrieval logs; each activated row counts its related-summary lines, and `skipped` keeps up to `MAX_RECORDED_SKIPS = 30` budget and 1-hop-cap skips (`skippedMore` counts the rest). Rows store the sent text only when it differs from the entry; Activity reads the rest from the open graph |

Transient state stays in memory and resets on server restart or package deactivation: Loresmith `jobs` and `backfillJobs` (capped at 40 windows), Scribe & Weaver `waitingScribes` and background runs (aborted), node-tool jobs (aborted), the `deciding` lock set, `reusableTurns` (30-minute TTL, max 50), Stage 2 `verdicts` cache, and the semantic `decodedDocs` map, baselines and cooldowns (background indexing is aborted). A turn, gate or indexing run that started before the stop can't write its result back afterwards. Deleting a Compendium removes its `scribe_state`, `scribe_run` and `loresmith_forbid` documents. The client Review `draftCache` lives in the page.

## Server API routes

`routes.ts` mounts these endpoints under `/api/lorebook-manager`:

| Area | Routes |
| --- | --- |
| Graph & direct helpers | `GET /graph`, `POST /entries`, `POST /linked-entries`, `POST /entries/remap-links`, `GET /status` |
| Compendiums & bindings | `GET /compendiums`, `POST /compendiums`, `PATCH /compendiums/:id`, `DELETE /compendiums/:id`, `GET /compendiums/:id/forbidden`, `POST /compendiums/:id/forbidden/remove`, `GET /chats/:chatId/binding`, `PUT /chats/:chatId/binding` |
| Settings | `GET /settings`, `PUT /settings`, `POST /settings/reset` |
| Semantic vectors & live logs | `POST /semantic/index`, `POST /semantic/scores`, `GET /runs`, `DELETE /runs` |
| Loresmith | `POST /loresmith/run`, `GET /loresmith/backfill`, `POST /loresmith/backfill`, `POST /loresmith/backfill/stop`, `GET /loresmith/runs` |
| Scribe & Weaver | `POST /scribe/run`, `POST /scribe/stop`, `POST /scribe/redo`, `POST /scribe/reset`, `GET /scribe/runs`, `GET /scribe/untidied`, `GET /scribe/pending` |
| Node tools & Fill | `POST /node-tools/plan`, `POST /node-tools/start`, `GET /node-tools/job`, `GET /node-tools/active`, `POST /node-tools/stop` |
| Proposals | `GET /proposals`, `POST /proposals/:id/apply`, `POST /proposals/:id/dismiss`, `POST /proposals/:id/forbid`, `POST /proposals/:id/undo` |

## Core runtime pipelines

### Live retrieval

Live retrieval (`live-claims.ts`, `live-retrieval.ts`, `retrieval.ts`, `stage2-gate.ts`, `semantic-index.ts`) runs on turn prompt generation when `enableAgents` is enabled, `"lorebook-manager"` is in `activeAgentIds`, the chat has a bound Compendium, and `live-claims` claims lorebook injection for that chat.

1. `live-retrieval.ts` checks `reusableTurns` keyed by message window, `loreFingerprint`, Compendium overrides, active cast, and active World Map location plus placement settings, preset outlets, mode and regeneration context, so an unchanged Peek/send pair reuses Stage 1 and Stage 2 output.
2. Shared `retrieval.ts` runs Stage 1: it resolves constants, active location matches, primary/secondary keywords, `represents` linked-entry behavior, shared-word + optional semantic combined ranking scores (skipping shared-word hits for `selective` entries that define `secondaryKeys`), priming hits, weighted 1-hop links, and 2-hop `part_of` hitchhiking, then resolves exclusive groups and packs entries into Compendium and book token budgets. A winner that fails packing releases its group for a fallback.
3. `stage2-gate.ts` checks entries surfaced only by shared words or semantic similarity using the decision model. Model errors fail open, and an orphan pass drops any hop whose loose parent was pruned. If a grouped winner is rejected, an eligible contender can take its place within the remaining budget.
4. Shared `placement.ts` applies entry headings and resolves groups into Before, After, @Depth or preset outlets. The `registerLorebookProvider` callback returns DB IDs with content overrides only for changed headings; card-state lines use inline IDs to avoid the linked entry's per-responder exclusion filter. Engine resolves macros, includes and wrappers. Unexpected provider failures fall back to the Engine's built-in lorebook scan.

### Loresmith

`loresmith.ts` debounces turn-completion events per chat (`LORESMITH_QUIET_MS = 4_000`, `LORESMITH_MAX_WAIT_MS = 20_000`) and polls up to `REPLY_WAIT_MAX = 36` times (`REPLY_WAIT_MS = 5_000`) while the newest message still belongs to the user. Extraction jobs serialize on `runInBackgroundQueue` with `BACKGROUND_MODEL_TIMEOUT_MS = 5 * 60_000`, run a Stage 1 candidate lookup across `MAX_WINDOW_MESSAGES = 24` (`MAX_WINDOW_CHARS = 16_000`), and store updates or creates as `proposal:<uuid>` documents (auto-applying unless manual review is enabled for that chat). Backfill runs the same pipeline up to 40 unread windows per job.

### Scribe & Weaver

`node-tools.ts` supplies explicit inspector jobs through `POST /node-tools/plan`, `POST /node-tools/start`, `GET /node-tools/job?jobId=…`, `GET /node-tools/active` and `POST /node-tools/stop`. Planning makes no model call. Starting freezes an enabled, unlocked in-scope root and optionally up to 20 immediate neighbors from existing ID and mention edges. The root runs alone before neighbor batches through the package background queue. Jobs have cloned status snapshots, one active slot, an AbortController and at most 20 retained terminal records in memory. Package deactivation aborts them. Planning a job scans mentions for the root only (`mentionEdgesOf`), not the whole graph.

`fill-entry.ts` backs **Write with the Scribe** in New entry and Edit (`ScribeFillSection.tsx`): one Scribe call writes or rewrites one entry from the sources the user ticks (the draft, references, the chat), overlaying cards still waiting in Review. Its result stays in the form until the user saves; a blank sheet line counts as missing (`isPopulatedSheetValue` in `sheets.ts`, shared with Scribe, Loresmith and Apply). The form always sends `replaceFilled: true`, so the model may rewrite any line the instructions or sources change; Tidy (`scribe-weaver.ts`) only ever fills missing lines. References (`fillReferences`) are the graph's id links and mentions both ways, then `stage1Matches`: `simulateLorebookRetrieval` with the Compendium's Recall settings over the name, the text or draft (sheet values without their labels) and the instructions, no meaning match, as `matched` references (activated entries, then related-summary children; capped at `MAX_MATCHED_REFERENCES`). Matches alone don't unblock a run. Always-on entries (every enabled constant, also past the world block's cap) are the `<world>` block (`worldEntries`) and come back as `plan.alwaysOn`; they are never a mention-only, matched or picked reference. One with an id link to the entry is read once, as a `<linked>` reference with its relation (`alwaysOn: true` on the reference), and left out of `<world>`.

The section reports its run to the dialog through `onRunnerChange` (`ScribeRunner`: label, `canRun`, `run`, the same `start` its own button calls), and `ScribeFold` reports whether it is open (`onOpenChange`; unmounting counts as closed). While the fold is open and no result waits, the dialog footer's main button is that runner (`ScribeFooterButton`) and Create entry / Save changes step aside. `ReferenceGroup` folds a reference group of more than `OPEN_UP_TO` entries. A create result carrying `duplicateOfEntryId` shows Review's "Possible duplicate" box in `ScribeResultBar`, named from the graph.

Every built-in sheet opens with **Description** (`LM_SHEET_LEAD`): 1–3 sentences of prose that name the subject; characters, locations and factions also get **Backstory**. An entry that opens with unlabelled prose has its Description already: `populatedSheetFields`, `missingSheetLines` and `sheetLineValues` count that first paragraph as the line, a new Description replaces it (`applyFieldEdits`), and Apply's stale check guards it. **Fill <kind> sheet** (`withBlankSheetLines`) labels that paragraph as the `Description:` line, words unchanged, or moves it into a blank one. The entry's summary (the form's **Summary** field, stored as `description`) is drawn from the Description; prompts call it `summary`. Loresmith may write a missing Description, never rewrite one. Compendium sheet overrides are kept as saved, so a customised template has no Description until the user adds it.

Targeted Scribe & Weaver bypasses ordinary tidy fingerprints and pending filters only for the selected IDs, then checks source eligibility again per batch. Weaver-only seeds link patches without a Scribe call or fingerprint write. Target candidates are mentions in both directions, with saved descriptions or bounded excerpts; an entry already linked either way (the entries' own `relationships`, card and persona keys read as their linked entry) is never a target, in node tools or ordinary runs. Existing relation validation and ordinary-run limits remain intact. Outputs stay in Review and never replace older pending proposals. Tool records are excluded from ordinary Redo last batch, preserving that action's original scope. The inspector remembers the current job ID in tab session storage and discovers the active job globally across tabs and Compendiums. Status names the original root. A confirmed missing-job response permits forgetting an expired ID; transient errors retain its Stop handle. Progress distinguishes processed and unavailable sources, including a Stop arriving during persistence. Server restarts do not resume jobs.

`scribe-weaver.ts` queues background tidy (Scribe) and link (Weaver) jobs per Compendium (`AFTER_LORESMITH_WAIT_MS = 20_000`, waiting up to `AFTER_LORESMITH_MAX_WAITS = 3` cycles after Loresmith applies). It produces keyword, summary, grounded sheet-fill (`groundedSheetValue()` verifies numbers and source vocabulary), and relationship proposals, avoiding redundant `LADDER_RELATIONS` (`is_a`, `member_of`, `located_in`) shortcuts when an intermediate rung already connects them.

The Weaver's answer names both ends of a link (`{"from", "relation", "to"}`; one end is the item's own id, the other a target listed under it), so its direction comes from the model's sentence rather than from which entry was being tidied. An answer naming the entry at neither end, or only one end, is skipped: there is no default direction. A link whose source is the target is stored on the tidied entry's card as `direction: "in"`, which Apply writes on the source entry through the existing reverse-link path (Undo included); a symmetric relation (`family_of`, `lover_of`, `ally_of`, `rival_of`) stays on the answering entry. The ladder check runs from the link's real source. One link per entry pair per batch: when two batched entries answer for the same pair, the first wins. The links prompt shows `links` (outgoing) and `linked from` (incoming, from every lore entry's `relationships`; `related_to` left out of both). The answer shape doesn't depend on which relations exist or which way each one points: a change there is a relation-table and hint change.

### Chat excerpts and which writer checks what

`chat-excerpts.ts` holds how a message is read for a prompt (`messageBody`: the agent's version when there is one), cut (`clipText`: never inside an emoji, and around a mention when given one) and written (`formatChatMessages`). Each writer keeps its own window and speaker names:

- **Loresmith** reads the unread messages that fit `MAX_WINDOW_CHARS = 16_000` (each cut to that too), as Player / Story.
- **Fill entry** reads the messages that mention the entry, each with the one before it, newest first within `CHAT_CHARS = 12_000`, as User / Assistant. It searches the whole message (`mentionFinder` over `chatMentionTerms`: name, keys, and the name's part before a spaced dash unless another entry is called that), and a message over `MESSAGE_CHARS = 4_000` shows the text around the mention.
- **Live retrieval** reads `messageBody` for the gate's recent messages.

Which messages count at all is `visibleMessages` in `loresmith.ts` for Loresmith and Fill (user and assistant, not hidden from the AI, not empty); live retrieval's `recentQueryMessages` applies the same rule inline.

The one mechanical check that a model's value comes from its sources is `groundedSheetValue` (`scribe-weaver.ts`): two thirds of the value's words must appear in the source text, every number as a whole word, and a placeholder ("Unknown", "N/A") never passes. Scripts without word gaps (Chinese, Japanese, Thai) need the whole value. What each writer checks with it:

| Writer | Checked against its sources | Not checked |
| --- | --- | --- |
| Scribe (`scribe-weaver.ts`) | Sheet lines it fills, against the entry's own text; dropped as "not in the entry's text". The six-line cap counts after the check. | Keys, summary and tag: the prompt asks for the entry's own words, nothing checks. A placeholder rename is checked only for name collisions. |
| Weaver (`scribe-weaver.ts`) | Links, by construction: only offered targets and known relations. | — |
| Fill entry and Write with the Scribe (`fill-entry.ts`) | Sheet lines and keys, against the entry (name, text, summary, keys) and every source given (card, chat excerpt, linked entries, instructions, references), not the world background; dropped as "not in the sources". With outside knowledge allowed (**Let the model add details**), the model may also make up details that fit the sources and the world, and only placeholders are refused ("no real value"). | The summary, and a free-text rewrite (only its `{{macros}}` are kept). |
| Loresmith (`loresmith.ts`) | Nothing. A new entry's name is checked against forbidden names and duplicates only. | Sheet updates, a new entry's text and keys. In automatic mode they apply without Review. |
| Apply (`proposals-store.ts`) | Never the sources: it re-checks that the card isn't stale and that a name isn't taken. | — |

The regressions pin every checked cell, and these unchecked ones: Fill's summary and free-text rewrite, a Scribe key and a Loresmith sheet update (`fill-entry`, `scribe-weaver` and `loresmith` suites, "Which writer checks what"), so a change there shows up as a test change. The Scribe's summary and tag and Loresmith's new-entry text and keys are not pinned.

### Proposals and undo

Accepted proposals flow through `proposals-store.ts`: updates apply `patch` diffs to Engine entries, store prior field values and link states in `undoSnapshot`, notify `advanceScribeFill`, and move status from `pending` to `applied` (`dismiss` skips without writing and never blocks the name later; `forbid` stores the name in `loresmith_forbid:<compendiumId>`, then dismisses; `undo` restores prior fields and links). Every decision holds the in-memory `deciding` lock for its proposal. Undo has no rollback when its write fails halfway (a known gap). New suggestions retain their source `compendiumId`, so Scribe fill hashes use the proposing world's templates even after its recorded run expires. Missing field names contribute to unfinished-sheet fingerprints; changing required fields makes those entries eligible for another pass.

## Client workbench

`LorebookManagerDetail.tsx` manages Compendium queries, chat binding sync (`autoBoundChatRef` waits until `compendiumsQuery.isSuccess`), Settings queries, Review badge counts, and batch entry saves across Graph, Activity, Review and Settings. Agent settings are a separate section from World settings; World settings has Defaults/This Compendium segmented controls, while the top Compendium picker alone selects worlds. `CompendiumSettingsPanel.tsx` reuses the existing field editors for scoped Recall, Categories, Placement and Loresmith. `SettingsPanel.tsx` filters agent-wide and world-default fields, saves only visible groups and resets each section independently. Dirty drafts keep their original revision through refetches. Simulation is embedded in World settings.

`summary-settings.ts` normalizes related-summary controls; the six flat Recall keys inherit per field. `retrieval.ts` reserves a percentage before full-entry packing, plans description lines once through `related-summaries.ts`, then returns unused capacity through a bounded append-only refill. Lines live in `injectedContent` on retained strong parents, never graph nodes or the active-reference set. Book costs belong to the parent contribution. Leftover mode preserves ordinary full-entry selection. Live retrieval runs the existing gate once, then `finalizeRelatedSummaries` removes invalid lines using serializable result metadata before placement/recording; it cannot reintroduce rejected lore. Simulate uses the same initial retrieval/enrichment. Descriptions and resolved Recall settings already participate in live reuse fingerprints. Activity stores counts/token costs separately from activated entries.

`scoped-settings.ts` saves Graph placement assignments to the active Compendium's world bundle, or to globals in Browse library. Moves and bulk deletes maintain saved entry references across globals and existing world bundles because the Engine entries themselves are shared. Configuration copying clears source entry assignments and lead IDs. `LorebookGraph.tsx` controls the D3 simulation, filters, and `navState` (inspection history and index), delegating entry and link editing to `GraphInspector.tsx` and `EntryReaderModal.tsx`.
