# Lorebook Manager architecture

This document maps `packages/lorebook-manager` across shared contracts, server services, client workbench components, Engine host boundaries, and persistence documents.

## Package layout and build

Source files live under `src/engine/packages/` in the same layout used by Marinara Engine plugins:

- `shared/src/features/agents/lorebook-manager/`: Zod/TypeScript schemas (`schema.ts`), `ref` parsing and canonical `relationships` keys (`entity-ref.ts`), relation definitions (`relations.ts`), Stage 1 retrieval engine (`retrieval.ts`), D3 graph data builder (`graph-model.ts`), prompt defaults/overrides (`prompts.ts`), sheet parsing (`sheets.ts`), settings resolution (`settings-helpers.ts`), placement and headings (`placement.ts`), and compendium scoping (`compendium-helpers.ts`).
- `server/src/services/lorebook-manager/`: plugin lifecycle (`server-entry.ts`), typed runtime adapter (`package-runtime.ts`), Fastify API (`routes.ts`), live-turn claims and gating (`live-claims.ts`, `stage2-gate.ts`), live retrieval orchestrator (`live-retrieval.ts`), semantic vector cache (`semantic-index.ts`), background extractors (`archivist.ts`, `crawler.ts`), and stores (`settings-store.ts`, `compendiums-store.ts`, `proposals-store.ts`).
- `client/src/features/lorebook-manager/`: plugin entry (`client-entry.tsx`), HTTP helpers (`api.ts`), shared UI/types (`types.ts`, `host-components.ts`, `LmSelect.tsx`, `useFillHeight.ts`, `pickers.tsx`), workbench shell (`LorebookManagerDetail.tsx`, `LorebookGraph.tsx`, `GraphInspector.tsx`, `EntryReaderModal.tsx`, `CompendiumModal.tsx`, `StubEntryModal.tsx`), workflow tabs (`SimulatePanel.tsx`, `ActivityPanel.tsx`, `ArchivistActivity.tsx`, `ReviewPanel.tsx`, `SettingsPanel.tsx`, `PlacementFields.tsx`, `RecallFields.tsx`, `AgentFields.tsx`, `PromptFields.tsx`, `SheetFields.tsx`), and chat slots (`ChatActivityCard.tsx`, `ChatSettingsPanel.tsx`).
- Tests: 14 regression suites at the repo root (`tests/lorebook-manager-*.regression.ts`).

The manifest (`manifest.json`) targets `capabilityApi` `1.840` on Engine `>=2.5.2 <4.0.0`, requests permissions `["chat-read", "prompt-context", "routes", "storage", "ui"]`, mounts into `agentDetail` for agent ID `lorebook-manager`, and registers `chat-activity` and `chat-settings` slots. Root build script `scripts/build-feature-packages.mjs` outputs `client.js`, `server.mjs`, `agents.json`, `manifest.json`, `locales/en.json`, and release ZIPs under `artifacts/`.

## Engine boundaries and data invariants

Package-owned metadata (`compendium`, `chat_binding`, `settings`, `archivist_*`, `crawler_*`, `proposal`, `vectors`, `live_run`) is stored through `LorebookManagerDocumentStore` (`package-runtime.ts`), which supports `expectedRevision` compare-and-set. Engine lorebooks, entries, Character Cards, and Personas use `runtime.resources` (such as `updateLorebookEntry`), which has no revision CAS or multi-entry transactions.

Explicit links are saved in each Engine `LorebookEntry.relationships` map (`targetKey -> relation`). In `entity-ref.ts`, `toRelationshipKey("lore:<id>")` strips `"lore:"` to a bare `<id>` so it matches native Engine deduplication; Character Cards and Personas keep `"char:<id>"` and `"persona:<id>"`.

Because Engine Character Cards and Personas have no `relationships` map of their own, any link touching a card or persona lives on the lorebook entry. Symmetric relations (`isImpliedMutualLink`) resolve in both directions during graph rendering and retrieval even when stored only on one side.

When a Compendium includes a Character Card whose lore entry links via `represents -> char:<id>` (and excludes that card from direct triggering), Stage 1 strips the full stub while the card is active in chat, emits only populated card-state lines configured in `Settings -> Sheets -> Character -> Sent while the card is active`, and lets the active card inherit the stub's 1-hop links. When the character is only mentioned without an active card, the full stub entry triggers as usual.

Most client calls use `/api/lorebook-manager/*`, while entry edits and relationship patches in `api.ts` call Engine REST entry routes directly outside package store locks.

## Persistence documents and runtime state

All package documents are stored under package ID `lorebook-manager`:

| Document ID pattern | `kind` | Owner module | Purpose and limits |
| --- | --- | --- | --- |
| `settings:global` | `settings` | `settings-store.ts` | Global defaults for `recall`, `archivist`, `crawler`, `prompts`, `sheets`, `placement` (`expectedRevision` CAS) |
| `compendium:<uuid>` | `compendium` | `compendiums-store.ts` | Lorebook/card/persona bundle, `worldMapId`, overrides, `bookTokenBudgets` |
| `chat_binding:<chatId>` | `chat_binding` | `compendiums-store.ts` | Active `compendiumId` bound to a chat |
| `archivist_state:<chatId>` | `archivist_state` | `archivist.ts` | Watermark, `forwardFrom`, failure cooldown, `processed` key set (`MAX_PROCESSED_KEYS = 20_000`) |
| `archivist_run:<chatId>` | `archivist_run` | `archivist.ts` | Last `MAX_RECORDED_RUNS = 50` extraction runs per chat |
| `crawler_state:<compendiumId>` | `crawler_state` | `crawler.ts` | Per-entry crawl hashes, `CRAWLER_RULES_VERSION = 4`, fill tracking |
| `crawler_run:<compendiumId>` | `crawler_run` | `crawler.ts` | Last `MAX_RECORDED_RUNS = 20` tidy/link runs per Compendium |
| `proposal:<uuid>` | `proposal` | `proposals-store.ts` | Queued or historical entry updates, creates, and link additions (`revision` CAS, `undoSnapshot`) |
| `vectors:<lorebookId>:<hash16>` | `vectors` | `semantic-index.ts` | Base64 `Float32Array` embeddings per space hash (`sha256(spaceId).slice(0, 16)`) |
| `live_run:<chatId>` | `live_run` | `live-retrieval.ts` | Last `MAX_RECORDED_RUNS = 20` live-turn retrieval logs |

Transient state stays in memory and resets on server restart or package deactivation: Archivist `jobs` and `backfillJobs` (capped at 40 windows), Crawler `waitingCrawls`, `undoing` lock set, `reusableTurns` (30-minute TTL, max 50), Stage 2 `verdicts` cache, semantic `decodedDocs` map, and client Review `draftCache`.

## Server API routes

`routes.ts` mounts these endpoints under `/api/lorebook-manager`:

| Area | Routes |
| --- | --- |
| Graph & direct helpers | `GET /graph`, `POST /entries`, `POST /stubs`, `GET /status` |
| Compendiums & bindings | `GET /compendiums`, `POST /compendiums`, `PATCH /compendiums/:id`, `DELETE /compendiums/:id`, `GET /chats/:chatId/binding`, `PUT /chats/:chatId/binding` |
| Settings | `GET /settings`, `PUT /settings`, `POST /settings/reset` |
| Semantic vectors & live logs | `POST /semantic/index`, `POST /semantic/scores`, `GET /runs`, `DELETE /runs` |
| Archivist | `POST /archivist/run`, `GET /archivist/backfill`, `POST /archivist/backfill`, `POST /archivist/backfill/stop`, `GET /archivist/runs` |
| Crawler | `POST /crawler/run`, `POST /crawler/redo`, `GET /crawler/runs`, `GET /crawler/untidied`, `GET /crawler/pending` |
| Proposals | `GET /proposals`, `POST /proposals/:id/apply`, `POST /proposals/:id/dismiss`, `POST /proposals/:id/undo` |

## Core runtime pipelines

### Live retrieval

Live retrieval (`live-claims.ts`, `live-retrieval.ts`, `retrieval.ts`, `stage2-gate.ts`, `semantic-index.ts`) runs on turn prompt generation when `enableAgents` is enabled, `"lorebook-manager"` is in `activeAgentIds`, the chat has a bound Compendium, and `live-claims` claims lorebook injection for that chat.

1. `live-retrieval.ts` checks `reusableTurns` keyed by message window, `loreFingerprint`, Compendium overrides, active cast, and active World Map location plus placement settings, preset outlets, mode and regeneration context, so an unchanged Peek/send pair reuses Stage 1 and Stage 2 output.
2. Shared `retrieval.ts` runs Stage 1: it resolves constants, active location matches, primary/secondary keywords, `represents` stub behavior, BM25 + optional semantic RRF scores (skipping loose hits for `selective` entries that define `secondaryKeys`), priming hits, weighted 1-hop links, and 2-hop `part_of` hitchhiking, then resolves mutex groups and packs entries into Compendium and book token budgets. A winner that fails packing releases its group for a fallback.
3. `stage2-gate.ts` checks entries surfaced only by loose text or semantic similarity using the decision model. Model errors fail open, and an orphan pass drops any hop whose loose parent was pruned. If a grouped winner is rejected, an eligible contender can take its place within the remaining budget.
4. Shared `placement.ts` applies entry headings and resolves groups into Before, After, @Depth or preset outlets. The `registerLorebookProvider` callback returns DB IDs with content overrides only for changed headings; card-state lines use inline IDs to avoid the stub's per-responder exclusion filter. Engine resolves macros, includes and wrappers. Unexpected provider failures fall back to the Engine's built-in lorebook scan.

### Archivist

`archivist.ts` debounces turn-completion events per chat (`ARCHIVIST_QUIET_MS = 4_000`, `ARCHIVIST_MAX_WAIT_MS = 20_000`) and polls up to `REPLY_WAIT_MAX = 36` times (`REPLY_WAIT_MS = 5_000`) while the newest message still belongs to the user. Extraction jobs serialize on `runInBackgroundQueue` with `BACKGROUND_MODEL_TIMEOUT_MS = 5 * 60_000`, run a Stage 1 candidate lookup across `MAX_WINDOW_MESSAGES = 24` (`MAX_WINDOW_CHARS = 16_000`), and store updates or creates as `proposal:<uuid>` documents (auto-applying unless manual review is enabled for that chat). Backfill runs the same pipeline up to 40 unread windows per job.

### Crawler

`crawler.ts` queues background tidy and link jobs per Compendium (`AFTER_ARCHIVIST_WAIT_MS = 20_000`, waiting up to `AFTER_ARCHIVIST_MAX_WAITS = 3` cycles after Archivist applies). It produces keyword, summary, grounded sheet-fill (`groundedSheetValue()` verifies numbers and source vocabulary), and relationship proposals, avoiding redundant `LADDER_RELATIONS` (`is_a`, `member_of`, `located_in`) shortcuts when an intermediate rung already connects them.

### Proposals and undo

Accepted proposals flow through `proposals-store.ts`: updates apply `patch` diffs to Engine entries, store prior field values and link states in `undoSnapshot`, notify `advanceCrawlerFill`, and move status from `pending` to `applied` (`dismiss` skips without writing; `undo` restores prior fields and links under the in-memory `undoing` set).

## Client workbench

`LorebookManagerDetail.tsx` manages Compendium queries, chat binding sync (`autoBoundChatRef` waits until `compendiumsQuery.isSuccess`), Settings queries, Review badge counts, and batch entry saves across the workbench tabs (`Graph`, `List`, `Simulate`, `Activity`, `Review`, `Settings`). `LorebookGraph.tsx` controls the D3 simulation, filters, and `navHistory`/`navIndex`, delegating entry and link editing to `GraphInspector.tsx` and `EntryReaderModal.tsx`.
