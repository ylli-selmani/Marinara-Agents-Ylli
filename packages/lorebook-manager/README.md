# Lorebook Manager

Lorebook Manager adds an interactive graph workbench over your existing Marinara Engine lorebooks, Character Cards, and Personas. It stores explicit entry-to-entry and entry-to-card links in each entry's standard `relationships` map, detects keyword and name mentions across entry text in local code, and lets you inspect or edit entries directly without an external tool or separate database.

## Before you start

Lorebook Manager requires Marinara Engine `>=2.5.2 <4.0.0` (Capability API `1.840`) and supports Conversation, Roleplay, and Game modes (`agents.json`).

Add Lorebook Manager to a chat and bind a Compendium to enable live retrieval over its books. The package selects entries and hands their placement to Engine, which resolves macros, includes, preset outlets and wrappers. World Maps location state can activate linked location entries. Loresmith runs after turns when enabled in Settings.

## Install and open

Once published to a catalog lane, install Lorebook Manager from **Agents → Download Agents** and restart Marinara Engine when prompted (`restartRequired: true`). During early development, the package stays hidden in `INCOMPLETE_PACKAGE_IDS` (`scripts/catalog-incomplete.mjs`) unless built locally with `MARINARA_CATALOG_INCLUDE_INCOMPLETE=1`.

To open the workbench, go to **Agents → Lorebook Manager**. It renders inside the agent detail view rather than a Home tab.

## Try it

1. Open a Compendium, or choose **Browse library** and select books in the **Managed lorebooks** bar. Click the collapse icon beside an active book pill to fold a whole book into a single hub node. In **Graph**, filter by category pills or **Hide unlinked**, and adjust the **Spacing** slider. You can also drag any node to pin it and click **Reset dragged node positions** in the top-right zoom controls to restore automatic placement.
2. Click any node to open the inspector, or double-click a node to toggle **Focus (2-hop)** around its neighbors (**Show all** or **Whole graph** exits focus mode). Click **Read full** for untruncated text, **Edit** to change the entry's name, tag, keywords, summary, or content, or **Open lorebook** to jump to that book in Marinara Engine's editor.
3. Under **ID links** and **Add ID link**, pick a target and relation to create a manual link, or click the edit icon on an existing link to change its relation, toggle **Both ways**, or click **Flip**.
4. Use the relation and direction controls under **Add ID link** for both manual links and **Promote** actions under **Detected mentions**. Cards and personas without a linked lore entry show these controls under **Detected mentions**. Choose **This → Other**, **Other → This** or **Both ↔**, then click **Promote** on a row to save its link. The dashed mention disappears from **Detected mentions** and turns into a solid link under **ID links** with directional or double-headed arrows that highlight by relation type when hovered or selected.

Use **Entry** on the graph canvas to create an entry, and **Refresh graph** in the canvas controls to refresh the graph and suggestions. The top bar opens **Graph**, **Activity**, **Review**, and **Settings**. From Activity, Review, or Settings, the top-left **Graph** button returns to the graph; from Graph, **Compendiums** opens the library.

Open **Settings** from the Compendiums library to edit global defaults. Inside a workbench, **Settings → Simulate** tests the selected Compendium or library scene. **Highlight on Graph** shows the simulation results on the graph; the highlight banner's **Simulate** button returns to the simulation.

## Revisit one entry

Select an entry on the Graph and open **Scribe & Weaver** in its inspector. Choose **Find links** for Weaver alone or **Tidy & link** to run Scribe first. Both work on entries that ordinary tidying has already finished. Cards and personas use their linked lore entry; create one first if needed.

The default is this entry only. **Include linked and mentioned neighbors** adds up to 20 immediate neighbors, using existing ID links and detected mentions in either direction. The plan lists the entries and an upper estimate of model calls before **Start tool**. The selected entry runs first, followed by neighbor batches. New proposed links do not add more sources to the job.

Targets use saved descriptions or short content excerpts when descriptions are missing. An entry already linked either way (an ID link from or to it) is not offered again. The Weaver names both ends of each link, so a link can go either way round: when the other entry is the one the relation describes (Anabelle `is_a` Human, suggested while tidying Human), Review shows it with ← and Apply saves it on that other entry. Suggestions go to **Review** and existing waiting suggestions remain intact. Weaver alone does not mark entries as tidied by Scribe. Locked or disabled sources are excluded.

The panel shows progress and **Stop tool** while work runs. Open it from any eligible entry to find the running job, including one started in another tab or Compendium; its original entry is named in the status. Entries that become unavailable are reported separately as skipped. Stopping aborts the current request and prevents later batches; suggestions from completed batches remain in Review. Only one node job runs at a time. Jobs are held in memory: a server restart ends them, while already saved suggestions remain available.

## Write an entry with the Scribe

In **New entry** or **Edit**, open **Write with the Scribe**, say what you want under **Instructions**, and pick the references it should read. The Scribe fills the sheet in the form, and may rewrite any line your instructions ask it to change; nothing is saved until you do. A draft in a new entry is read as notes to shape, not as final wording. **Let the model add details** lets it add what it knows about a known name and make up details that fit your sources and the world, like an appearance nobody described. It never invents a **Backstory**: that comes from your sources, your instructions or a known name, and with nothing to go on it writes at most one open line for the story to build on. **Find in a chat** reads the messages that name the entry: its name, its keywords, and the part of the name before a dash ("Marla - Dwarf" finds "Marla") unless another entry is called that.

While the section is open, the dialog's main button is **Write it** (**Rewrite it** in Edit), the same as the button under the Instructions; **Create entry** and **Save changes** come back once the Scribe's version is in the form, as **Accept and create** / **Accept and save**. If a new entry may already exist, the Scribe's version says **Possible duplicate of “…”**, as Review does.

**References** lists what the Scribe reads, grouped by category (the first tag). The entry's links and mentions come first. **Would come up in play** holds what the narrator would get for the name, draft and instructions (keywords, shared words, 1-hop links and related summaries, as in Simulate without meaning match); **Remove all** drops that group. Always-on entries are listed in yellow under **Always on**: the Scribe reads them as world background, so they can't be picked or removed. One the entry links to by ID is listed by its link instead, marked **always on**, read only there, and can't be removed either. When there are too many for the background, the ones left over can be picked like any entry. Groups with more than six entries start folded. The picker and **Add ID link**'s target list group entries by category too.

Every sheet opens with a **Description**: one to three sentences that name the subject and say what it is. Characters, locations and factions also have a **Backstory**. An entry that already opens with plain prose keeps it as its Description. The **Summary** field is the one sentence the Weaver and related summaries use; the Scribe draws it from the Description. **Fill character sheet** (or location, faction…) adds the template's missing lines in place, the Description on top; opening prose becomes the **Description:** line, words unchanged. An entry without a tag says **Pick a tag to get its sheet** there instead. Loresmith rewrites a Description only when something lasting changes (a new title, a lost arm, a burnt-down town); a passing state goes in **Currently**. A quest's **Steps** stay a checklist: finished steps are marked (done), never dropped, and a finished quest's **Status** says how it ended.

## Settings for each world

**Settings** has two sections. **Agent settings** contains shared Loresmith connection and generation controls, Scribe & Weaver, prompts and maintenance. **World settings** contains Recall, Categories, Placement and Loresmith behavior, with **Defaults / This Compendium** buttons to compare inherited defaults and the selected world's configuration. Use the top Compendium picker to change worlds. The Compendium editor keeps its name, books, cast and per-book token budgets; **Open settings** takes you to the world's settings page.

Recall and Loresmith behavior inherit each default field until you change it. Categories, placement and sheet templates follow world defaults together until you choose **Customize** or edit one of their fields. The Compendium then keeps its own configuration. **Use world defaults** restores inheritance for those three groups; save to apply either choice. Resetting Agent settings preserves world defaults, and resetting World defaults preserves agent settings.

On a phone or in a narrow graph, **+ Entry** is directly on the canvas alongside the existing view controls. **Whole graph / Focus**, **Select** and **Options** stay accessible below it; Options reveals link visibility, category frames, marks, relation filters and spacing. Wide graphs keep those controls visible.

In **Categories → Copy configuration**, choose another Compendium to copy its categories, placement and templates. This keeps the target's Recall, Loresmith, books, cast and budgets. Entry-specific placement assignments and lead-entry selections are not copied. Graph placement assignments made inside a Compendium are saved for that world; assignments in **Browse library** belong to global defaults.

These settings do not duplicate lorebooks. If two Compendiums use the same book, editing its entry text still changes the same underlying Engine entry. Simulation uses saved settings, so save changes before testing them.

### Related summaries

In **World settings → Recall**, optionally add short descriptions of related entries inside a strongly activated parent's context. This is off by default. A location can include grouped Character and Location summaries without injecting their full sheets into separate contexts. Only saved summaries are used; entries without one are skipped and no model call is added.

**Keep room for them** sets aside a configurable percentage of the total token budget (initially 15%, the **Up to (% of budget)** field). Unused room returns to full entries. **Only if room is left** fills space left after ordinary selection, up to that same percentage cap. Both modes respect the total and the parent contribution's book budget; summaries are part of the budget, not extra tokens. Count and character limits bound each parent's summaries.

The default relations summarize children pointing to the parent through `located_in`, `part_of` or `member_of`; `owns`, `uses` and `has` can be enabled for outward inventory/ability links. Summaries are grouped by their configured category inside the parent's existing placement. Disabled, out-of-scope, unmet-needs and exclusive-group alternative entries stay out. A selective entry gets its line without its secondary keys (they gate the full entry, not the pointer), unless its NOT-logic exclusion words are in the chat. Fully injected children are not repeated. Summaries do not activate entries, satisfy gates or trigger more links.

Strong parents come from the initial selection: keyword or current-location hits, rather than shared-word/meaning-only hits or recursively pulled entries. A constant is in every turn, so it anchors summaries, primes neighbours and pulls 1-hop links only when a key, the location or the text found it as well. Returning unused reservation appends eligible full entries while preserving selected parents and exclusive-group winners. Those additional parents do not start another summary pass. Live retrieval removes unsafe summaries again after the Librarian; Simulate shares the same code selection and enrichment, without running the Librarian. Both views include summary tokens in their totals.

**Re-tidy all** in Review marks every entry in the selected Compendium as untidied and, after confirmation, tidies a fresh first batch. That batch replaces its entries' waiting suggestions; later batches skip an entry while a suggestion for it waits in Review. Applied edits stay intact. **Stop** ends a running Tidy entries, Redo or Re-tidy batch; a batch stopped before the model answered saves nothing.

Review's **Forbidden** tab, beside **Dismissed**, lists the names Loresmith never suggests again in this Compendium (a new-entry card's **Forbid**); **×** allows a name again. Dismiss never blocks a name.

Conditional entries with secondary keys show a lock badge in the graph. Shared-word and meaning matches cannot activate conditional entries. Keyword and location hits can seed graph links, as can inherited card links; a constant entry only when a keyword, the location or its text found it too. Shared-word or meaning hits need a combined score of at least `3.5` to seed links.

To require another entry or a card/persona's linked lore entry to be active, choose `needs` under **Add ID link**, or edit a link and choose which entry needs the other under **Needs gate**. Choose **None** to remove a combined gate. Standalone `needs` requires a direction; to remove it, delete the link. If an existing link has gates in both directions, the editor warns of a deadlock and requires you to choose one side before saving. A standalone `needs` link only gates activation; it never pulls its target. A combined link such as `part_of, needs` keeps its ordinary relation but can activate only while its prerequisite is active. Under **ID links → Needs gate**, choose whether all targets (AND) or any target (OR) must be active. Gates apply to constants too and are checked again if token budgets or the decision gate remove a prerequisite. The graph shows gates as amber dashed lines, parallel to combined links, and marks gated entries with a lock badge. Scribe & Weaver and Loresmith suggestions leave needs gates to you.

In the link target picker, **Character Cards** and **Personas** include their linked lore entries, and ordinary lorebook entries follow grouped by category (the first tag), **Untagged** last. You can search for a linked lore entry by its card or persona name.

To move or copy an entry, open **Edit**, then choose a destination under **Move or copy to lorebook**. Save or cancel any draft edits first. Compendium books appear before the rest of your library. **Move** creates the entry in the destination and repairs incoming ID links across the library. A warning reports failed repairs; links on locked entries need manual repair. **Copy** keeps the original entry and removes card/persona `represents` bindings from the copy. You can copy into the current book; moving requires a different destination.

## Tags and relationships

Lorebook Manager reads comma-separated values from each entry's `tag` field (`lore`, `character`, `location`, `faction`, `item`, `creature`, `ability`, `quest`, singular or plural). Multi-tags such as `location, faction` match every listed filter pill and draw a dashed secondary ring around the node.

Character Cards render as cyan hexagons, with their linked lore entries seated as small circles on the top edge when the card is shown; Personas render as pink diamonds. Cards and Personas stay visually distinct from blue `character` lorebook entries, and linked books connect to their cards and personas through book hub nodes. Untagged entries inside `character`, `npc`, or `spellbook` lorebooks stay counted under **Lore** with a diagonal-hatched fill until you pick **lore (explicit)** or another tag in the inspector.

Each explicit ID link stores one of these relation labels in `entry.relationships`. Character Cards and Personas can't store links themselves, so a link with them always lives on the entry; with `related_to`, `ally_of` or `rival_of` it counts as both ways. In a Compendium, select a card and choose **Create linked lore entry**, then pick its lorebook. A linked lore entry is the character's lore entry, with a full character sheet and prose, sent whole when the character is only mentioned. Loresmith keeps its sheet current. While the card is active, only populated card-state lines ride along: `Role:`, `Affiliation:`, `Relationships:`, `Status:` and `Currently:` by default. Customize these in **Settings → Categories → Character → Sent while the card is active**. Picking `represents` also adds the card to the entry's Exclude character filter:

| Relation     | Symmetry                | Intended direction                                          | Retrieval link role                                                                                |
| ------------ | ----------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `part_of`    | Directed                | Sub-entry to parent (`Personality` → `Character`)           | Strongest structural pull so sub-entries surface with their parent                                 |
| `located_in` | Directed                | Thing or sub-place to containing place                      | Boosted when the active scene or World Maps location matches                                       |
| `is_a`       | Directed                | Kind or instance to its type (`Ferry` → `Vessel`)           | Pulls the type when an instance appears; the reverse needs evidence                                |
| `member_of`  | Directed                | Person or squad to group (`Crew` → `Harbor Watch`)          | Pulls group context when an active member appears                                                  |
| `leads`      | Directed                | Leader to group (`Harbormaster` → `Port Authority`)         | Leader and group surface together in both directions                                               |
| `owns`       | Directed                | Owner to item or property                                   | Primes signature gear or possessions when relevant                                                 |
| `ally_of`    | Symmetric (`Both ways`) | Mutual link between allies                                  | Soft social candidate for Stage 2 filtering                                                        |
| `rival_of`   | Symmetric (`Both ways`) | Mutual link between rivals                                  | Soft social candidate for Stage 2 filtering                                                        |
| `related_to` | Symmetric (`Both ways`) | General two-way link                                        | Lightest fallback connection and graph navigation                                                  |
| `represents` | Directed                | Entry to Character Card (`Maren entry` → `Maren`)           | Sends only populated card-state lines while the card is active; the card inherits the entry's links |

## Placement and entry headings

Open **Settings → Placement** to choose entry headings and arrange groups in **Before**, **After**, or **Outlet only**. Drag a group to move it, or use **Up**, **Down**, and **Move to**. Custom tags and outlets from loaded entries appear alongside the built-in groups. Save settings to apply edits; **Discard changes** and **Reset to defaults** also cover placement.

Each group has an outlet name, an optional wrapper tag, and a lead entry that goes first. A matching preset `{{outlet::name}}` takes priority over the group's slot. **Outlet only** sends entries only when that outlet is present in the preset. Entries placed at **@Depth** keep their depth and message role. Unconfigured custom tags follow the default slot.

To group several entries, turn on **Select** in Graph and click entries or drag a selection box across empty canvas. **Shift+click** toggles an entry at any time; **Escape** clears the selection and exits Select mode. In the selection bar, choose a group or **+ New custom group…**, enter its name, and click **Assign**. Assignments save immediately in Lorebook Manager settings and override tag, outlet and family grouping without changing the Engine entries. **Clear** removes the selected entries' assignments so their original grouping applies again. Entries placed at **@Depth** retain their depth placement.

**Groups** shows colored frames around configured groups and gently clusters their members. Drag a frame header to move its visible members together; a seated linked entry moves with its card. Reset dragged positions with the canvas reset control. Unconfigured family groups stay frameless. In **Settings → Categories**, choose a frame color or **Auto**, and use **Settings → Placement → Assigned entries** to search for entries, add assignments or remove their chips. Save these Settings edits to apply them. Deleting a custom group removes its assignments.

Use **Edit entry → Placement & Exclusive Groups** to set position, order, depth or outlet, and exclusive group and weight. Within an exclusive group, higher weight wins (blank means 100). At equal weight, a non-constant entry beats a constant, followed by retrieval score, lower order and name. If the preferred entry cannot activate or Stage 2 rejects it, an eligible fallback can take its place within the token budget.

**Settings → Simulate** shows resolved slots and heading previews. Enter comma-separated **Active preset outlets** to test a preset, and use **Sort by placement** to compare ordering. **Activity** shows where entries from live runs landed. Every entry row opens to the text the turn sent (the entry as the open graph has it, or with its related summaries, which the row counts). **Skipped by budget** lists what the token budgets or the linked-entry cap left out, as Simulate does. Loresmith's runs open to the model, the time and what they left out.

## When something goes wrong

- **No lorebooks appear on first open** — Multi-book libraries with more than 400 total entries start unloaded so the browser does not parse the whole library at once. Click books in **Managed lorebooks** to opt them in; the selection is stored in browser `localStorage` under `lm:managed-books:v1`.
- **Missing API routes or stale UI after an update** — Restart Marinara Engine (`restartRequired: true`) so `server.mjs` re-registers its backend routes and serves the matching `client.js` bundle.
- **Data retention on uninstall** — Entry edits, tags, and `relationships` links write directly to standard Marinara Engine lorebooks. Removing Lorebook Manager leaves your lorebooks and links intact; only the browser-local book opt-in list remains in `lm:managed-books:v1`.

## Development notes

- Source files live under `packages/lorebook-manager/src/engine/packages/{client,server,shared}/`.
- Generated files (`client.js`, `server.mjs`, `manifest.json`, `locales/en.json`, and ZIP packages under `artifacts/`) are written by `scripts/build-feature-packages.mjs`. Do not edit generated artifacts by hand; rebuild against a neighboring Marinara Engine checkout with:

```bash
MARINARA_ENGINE_ROOT=/path/to/Marinara-Engine node scripts/build-feature-packages.mjs lorebook-manager
```
