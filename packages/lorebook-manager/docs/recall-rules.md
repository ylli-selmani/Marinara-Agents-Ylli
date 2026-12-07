# Recall rules

Every rule Lorebook Manager follows when it picks a turn's lore, in tables. The [README](../README.md) says how to use the features; this page says exactly what each one does. Labels in **bold** are the ones the app shows. A short **Source** line under each section names the code that decides it, so each row can be checked against it.

## A turn, step by step

| Step | What happens | Section |
| --- | --- | --- |
| 1 | Read the recent messages, the location and the active cards | [What a turn reads](#what-a-turn-reads) |
| 2 | Drop entries that can't be used this turn (disabled, filtered by a card) | [Who can be picked](#who-can-be-picked) |
| 3 | Find entries: constants, keywords, the location | [What finds an entry](#what-finds-an-entry) |
| 4 | Prime the neighbours of what was found | [Priming](#priming) |
| 5 | Add entries the primed secondary keys found, then shared-word and meaning picks | [What finds an entry](#what-finds-an-entry) |
| 6 | Pull linked entries in (1-hop), and pinned sections of those (2-hop) | [What a link does](#what-a-link-does) |
| 7 | Check every **needs** gate (also checked before priming and after each find, so a held-back entry starts nothing) | [Gates](#gates) |
| 8 | Pack in order until the budgets are full; one entry per exclusive group | [Packing](#packing) |
| 9 | Write each entry's Links block | [The Links block](#the-links-block) |
| 10 | **Keep room for them** only: give the unused reserve back to full entries | [The refill](#the-refill) |
| 11 | Live turns only: check the loose picks (**Check loose matches**) | [Stage 2](#stage-2-check-loose-matches) |
| 12 | Live turns only: check the Links blocks again against what Stage 2 left | [After Stage 2](#after-stage-2) |
| 13 | Hand the entries and their placement to the Engine | README, [Placement](../README.md#placement-and-entry-headings) |

Simulate runs steps 1–10 with the saved settings. Peek and a real turn run all of them. Activity shows what a real turn sent ([Reading Activity](#reading-activity)).

**Source:** `shared/…/retrieval.ts` → `simulateLorebookRetrieval`; `server/…/live-retrieval.ts` → `provideLiveLore`.

## What a turn reads

| Input | Where it comes from |
| --- | --- |
| Text | The last **Messages to match** (2) user and AI messages the model can see, oldest first. Messages hidden from the AI and system notes are skipped. On a swipe or regenerate, the replaced message and everything after it are left out, so every swipe matches the same text. |
| Meaning query | The user's last **Messages to match** messages only (all messages when there is no user message yet). With **Include character context**, the AI's last replies are embedded separately too, and each entry keeps its stronger score. A query reads its last 4,000 characters and an entry is embedded from at most 6,000; embedding the query has 1 s. Books and entries set to skip vectors are never found by meaning. |
| Location | World Maps first: the location the Engine passes, with the entries the map links to it, and the entries whose own links point at that map location. Without one, the World State tracker's location from the latest message before the turn. |
| Active cards | Every Character Card in the chat (the ones the turn speaks for first) and the chat's Persona. |
| Books | The Compendium's books, minus any the chat excludes. Branched chats inherit their parent chat's bound Compendium until explicitly changed or unbound. Lore runs only when the agent is added to the chat and a Compendium is bound. |

**Source:** `live-retrieval.ts` → `recentQueryMessages`, `meaningQueryText`, `meaningReplyText`, `resolveLiveLocation`; `semantic-index.ts` → `semanticScoresFor`.

## Who can be picked

| Rule | Result | Simulate shows |
| --- | --- | --- |
| The lorebook is disabled | Skipped | `Lorebook is disabled` |
| The entry is disabled | Skipped | `Entry is disabled` |
| Character filter **Exclude** lists an active card | Skipped, unless it is that card's linked entry with state lines to send ([Card and persona state](#card-and-persona-state)) | `Excluded while Mina active` |
| Character filter **Include** lists no active card | Skipped | `Requires active card: Mina` |
| It is the active Persona's linked entry | Its state lines only, or skipped when it has none | `Excluded while Ylva active` |

The rules apply top to bottom and the first that matches decides, so a Persona's linked entry that an active card excludes is excluded. An **Include** filter with no cards listed does nothing. Everything else is in scope for this turn. Only entries in scope can be found, pulled in, summarized or named, with one exception: an active card's or persona's linked entry still primes, pulls and is named while its text is held back ([Card and persona state](#card-and-persona-state)).

**Source:** `retrieval.ts` → the eligibility loop at the top of `simulateLorebookRetrieval`.

## What finds an entry

Each way an entry can come in, and what it can start. **Tier** is the label Activity and Simulate show beside the book name. **Primes** and **pulls** are explained under [What a link does](#what-a-link-does); **holds summaries** under [The Links block](#the-links-block).

| Found by | Badge | Tier | Score | Primes neighbours | Pulls 1-hop | Holds summaries | Stage 2 checks it |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Constant** | `Constant entry` | Constant | +100 | Only when a key, the location or the text found it as well (see the seed rule below) | Same as primes | No, names only, unless a key or the location found it too | No |
| Keyword | `Keyword "harbor"`, or `Keyword "harbor" + "fog"` on selective `AND ANY`/`AND ALL` | Direct | +10 | Yes | Yes | Yes, up to **Max per parent** | No |
| Primed secondary key | `Secondary key "signal" (primed)` and `Primed by Maren (uses)` | Direct | 11, plus shared words and meaning | No (priming is already done) | Yes | Yes, up to **Max per parent** | No |
| Map location link | `Linked to the current location "Aprida"` | Location (Direct when a keyword found it too) | +12 | Yes | Yes | Yes, first of all | No |
| Location text | `Location "Aprida"` | Direct | +12 | Yes | Yes | Yes, first of all | No |
| Shared words | `Text: "ferry", "dock" (4.2)` | Direct | the shared-word score | No | Only at a score of 3.5 or more (a primed pick adds 0.5) when **Loose matches can pull linked entries** is on | No, names only | Yes |
| Meaning | `Meaning match 0.42` | Direct | similarity × 2 | No | Not alone (at most 2); with shared words, at 3.5 or more when **Loose matches can pull linked entries** is on | No, names only | Yes |
| A card's linked entry | `Current state of Mina's linked entry` | Card state | 1 | Yes | Yes | Yes, up to **Max per parent** | No |
| 1-hop link | `1-hop located_in ← Lighthouse` | Linked | link weight × seed score | No | No | Yes, up to **Max per pulled parent** | No |
| A card's link | `Card link (Mina) ally_of — Mina entry` | Linked | link weight × seed score + shared words × 0.25 | No | No | Yes, up to **Max per pulled parent** | No |
| 2-hop pinned section | `2-hop part_of (Pin) → Harbor Guard` | Linked | its 1-hop parent's score × 0.9 | No | No | As its 1-hop parent | No |

Details:

| Rule | Value |
| --- | --- |
| Keyword match | An entry's primary keys. With **selective** and secondary keys, its logic: AND ANY (default) needs a primary and any secondary key, AND ALL a primary and every secondary key, NOT ANY a primary and none of them, NOT ALL a primary and not all of them, OR ANY a primary or any secondary key. |
| Key settings | The entry's own **Case sensitive**, **Match whole words** and **Use regex**. A key written `/pattern/flags` is always a regex and ignores case unless **Case sensitive** is on; a regex ignores **Match whole words**. A regex key over 300 characters never matches, and a regex reads at most the first 20,000 characters of the text. |
| Location text | Matches a location entry (its first tag or a secondary tag) by its name, or by a key that passes the entry's keyword logic (an OR ANY entry by a secondary key alone), as whole words and ignoring case. An entry whose NOT ANY or NOT ALL words are in the text is no match, by its name either. At most 3 places, the longest match first (a key counted without its spaces); entries the map already links are left out. With World Maps this is the map's path text, with World State the tracker's text. |
| Shared words | Words of 2 or more letters or digits, common words and **Words to skip** left out, `{{macros}}` removed. An entry's name counts 2.5×, its keys 2×, its summary 1.5× and its text 1×. |
| Shared-word bar | The score a shared-word pick needs, set by **Shared-word strictness**: Loose 1.5 for a one-word text, else 3.0 or 35% of the best score, whichever is higher; Normal 1.8, else 4.0 or 45%; Strict 2.2, else 5.0 or 55%. |
| Shared words on a found entry | An entry a constant, keyword or location found adds its shared-word score when it is 2.0 or more, and its meaning score (× 2) when it passes **Min. similarity**. |
| Text and meaning picks | At most **Shared-word matches** (5) of them, ranked by both lists together (reciprocal rank fusion). Entries found only by meaning take at most **Max meaning-only** (3) slots, capped by **Shared-word matches**. Entries with secondary keys and selective on never come in this way. |
| Seed rule | A keyword or location hit starts priming and pulling when its turn score is 2.2 or more. A loose hit (shared words or meaning only, 3.5 or more) never primes, and only pulls 1-hop links when **Loose matches can pull linked entries** is on. A constant's turn score leaves out its 100, so a constant alone starts nothing. |
| Seed score (1-hop) | The seed's turn score ÷ 10, kept between 0.75 and 1.5. An active card's linked entry counts 1.0, unless the turn found it too. |
| 1-hop score | link weight × seed score + the neighbour's shared-word score × 0.25. When several seeds pull one entry, it keeps the highest score and every reason. |
| 2-hop | A 1-hop entry brings the sections pinned to it (`part_of`, **Pin**, stored on the section). One step only; a section needs its 1-hop parent in the prompt. |

**Source:** `retrieval.ts` → `findMatchingKey`, `tokenMatchesText`, `locationMatch`, `computeBm25Scores`, `bm25FloorFor`, `seedsNeighbours`, the text pool and the 1-hop loop.

## What a link does

What a link does when the entry on one end is a seed (it was found and starts things). **Pulls** brings the other entry in as a full entry. **Primes** lowers its bar: see [Priming](#priming). The direction is seen from the entry that stores the link.

| Relations | Default | Weak | Pin |
| --- | --- | --- | --- |
| `located_in`, `part_of`, `is_a`, `member_of`, `leads`, `belongs_to` (up the hierarchy) | The storing entry pulls the one it points at; that one primes the storing entry. `Lighthouse located_in North Harbor`: Lighthouse pulls North Harbor, North Harbor primes Lighthouse. | Each primes the other; nothing pulls | Each pulls the other |
| `near`, `family_of`, `lover_of`, `ally_of`, `rival_of`, `related_to` (both ways) | Each primes the other | (Default already works like Weak) | Each pulls the other |
| `uses` | The user primes the ability; the ability does nothing for its user | (not offered) | The user pulls the ability |
| `needs`, `represents` | Nothing in recall; `needs` is a gate ([Gates](#gates)), `represents` binds a card ([Card and persona state](#card-and-persona-state)) | | |
| Anything else (an old `owns`, `has`) | Nothing; the graph flags it | | |

Link weights, used in the 1-hop score, to pick the strongest prime, to pick one link when a pair stores two, and to choose which relation kind goes first when kinds take turns in a Links block (the lines themselves keep a fixed order):

| Relation | Weight | Relation | Weight |
| --- | --- | --- | --- |
| `part_of` | 1.0 | `family_of`, `lover_of` | 0.6 |
| `located_in` | 0.85 | `ally_of`, `rival_of` | 0.55 |
| `leads` | 0.8 | `near` | 0.5 |
| `is_a`, `member_of` | 0.75 | `related_to`, `represents` | 0.4 |
| `belongs_to`, `uses` | 0.7 | `needs` | 0 |

**Extra linked entries** (6) caps the 1-hop entries a turn takes. A pinned `part_of` link takes no slot, so a split entry stays whole. At 0 nothing is pulled, pinned sections included.

**Source:** `shared/…/relations.ts` → `LM_RELATIONS`, `linkPolicy`; `retrieval.ts` → `countsAgainstHopCap`.

## Priming

| Rule | Value |
| --- | --- |
| Who primes | Entries found by a keyword or the location, constants the text found as well (the seed rule), and every active card's linked entry. Shared-word and meaning picks never prime, and neither do entries a primed key found: priming is done before they come in. |
| Held back | An entry whose **needs** aren't met yet doesn't prime. |
| Which links | The links that prime under [What a link does](#what-a-link-does). When several seeds prime one entry, the heaviest link counts. |
| A primed entry's secondary keys | Any one of them is enough to bring it in, without a primary key and whether **selective** is on or not: `Secondary key "x" (primed)`, score 11, plus its shared-word and meaning scores as on any found entry. Always as whole words (a regex key as written), case as the entry says. AND ALL needs every secondary key. NOT ANY and NOT ALL entries never come in this way. |
| A primed entry in the text pool | A lower shared-word bar (65% of the usual one, at least 1.4) and its score counts 1.35× in the ranking; a lower meaning bar (**Min. similarity** − 0.08, at least 0.05) and +0.15 in the ranking; +0.5 to its score and a `Primed by …` badge. |
| Alone | Priming never brings an entry in by itself. |

**Source:** `retrieval.ts` → `primingSeeds`, `primedByRef`, `findPrimedSecondaryKey`, the text pool.

## Gates

What can still keep a found entry out. Activity's **Skipped by budget** lists the over-budget rows (token budget, book budget, a 2-hop section whose parent was left out, the refill's "fits once…" line) and the one-hop cap; Simulate lists them all.

| Gate | Rule | Shows as |
| --- | --- | --- |
| **needs** | Every target active (**AND**), or any one (**OR**). Active means: an entry in the prompt, an active card or persona, or a card's linked entry (a card and its linked entry stand for each other). Applies to constants too. Checked before priming, after every find, after packing and after Stage 2. A found entry held back by its needs comes back when a linked entry meets them, but primes and pulls nothing. | `Requires Old Key` / `Requires any of: A, B` |
| Exclusive group | One entry per group: higher group weight first (blank = 100), then a non-constant over a constant, then score, lower order, name. A winner that can't pack makes room for the next. | `Exclusive group: Replaced by "Winter Coat" in group "coat"` |
| **Extra linked entries** | The 1-hop cap above | `One-hop limit reached (6 neighbours)` |
| 2-hop parent | A pinned section goes only with its 1-hop parent | `Its 1-hop parent entry was left out` / `Parent 1-hop entry no longer active` |
| Token budget | The entry doesn't fit what's left; later, smaller entries can still fit | `Exceeds simulation budget (2140 > 2000 tokens)` |
| Book budget | The book's own cap: the Compendium's per-book budget, else the lorebook's own budget when **Respect each lorebook's own token budget when no override is set** is on | `Exceeds Harbor book budget (500 tokens)` |

**Source:** `retrieval.ts` → `deferBlockedDirect`, `suppressNeeds`, the packing loop, `compareMutexCandidates`.

## Packing

Entries pack in this order until the budget is full. With **Keep room for them**, the budget here is the token budget minus both Links shares; [the refill](#the-refill) gives back what they don't use.

| Order | Entries | Sorted by |
| --- | --- | --- |
| 1 | Constants | order, then name |
| 2 | Map location links (not also found by a keyword) | order, then name |
| 3 | Card and persona state | (as found) |
| 4 | Direct: keywords (map-linked ones too), primed keys, the location text, shared words, meaning | score, then order |
| 5 | Linked: 1-hop and card links | pinned links first, then score, then order; a 2-hop section right after the last of its 1-hop parents |

Tokens are estimated as (name + text + 4 characters) ÷ 4, rounded up. A Links block counts against the budget and the entry's book budget like the entry's own text.

**Source:** `retrieval.ts` → `orderedPool`, `estimateEntryTokens`.

## The Links block

Every entry in the prompt ends with a block naming what it links to, worded from that entry:

```
Links:
- Located in: North Harbor
- In it: Lighthouse; Old Pier
  - Dock: Wooden piers along the bay.
- Members: Harbor Watch
- Allies: Mina
```

Links blocks never activate entries, meet gates or start more links.

### What goes on a line

The kinds of line, in the order the names and summaries are spent, across every entry in the prompt before the next kind starts:

| Pass | Kind | What it names | Share |
| --- | --- | --- | --- |
| 1 | Cross-reference | A linked entry that is in the prompt too, an active card or persona, or an active card's linked entry (by the card's name, also when its needs hold it back) | **Links: up to** |
| 2 | Own place or kind | The entry's own place, whole, group, owner, kind or what it leads (a link up the hierarchy), when the prompt doesn't hold it | **Links: up to** |
| 3 | Related summary | A linked entry the prompt doesn't hold, with its saved **Summary** under its line, under a parent only | **Summaries: up to** |
| 4 | Own place or kind, late | The entry's place or kind that could have had a summary here but didn't get one | **Links: up to** |
| 5 | Names for the rest | Every other linked entry the prompt doesn't hold and this block doesn't describe, any relation and direction. Only under an entry the turn found itself (a place, a keyword hit, a card's linked entry), never under a pulled-in entry, a constant or a loose pick | **Links: up to** |

A line names at most 8 entries; a name is cut at 80 characters; two entries with the same name show once. Names are separated by `; ` (a name can hold a comma).

### Who holds summaries

Entries are planned strongest first: the first row first, then by score.

| Entry in the prompt | Summary lines |
| --- | --- |
| Found by the location (map link or text) | Up to **Max per parent** (6) |
| Found by a keyword (also a primed key) | Up to **Max per parent** |
| An active card's linked entry | Up to **Max per parent** |
| Pulled in by a card, a keyword or a location hit (2-hop sections count as their parent) | Up to **Max per pulled parent** (3) |
| Pulled in by a shared-word or meaning seed | Up to **Max per pulled parent**, after the ones above |
| A constant alone, a shared-word or meaning pick | None: cross-references and its own place or kind only |
| An active card's linked entry with no state lines to send (planned with the card's linked entries above) | Its links only, under `Mina's links:`, with up to **Max per parent** summaries, never its own text (Simulate: **Links only**). None when the budget left its state lines out, or while its needs hold it back. |

**Max per pulled parent** 0 turns every pulled entry into names only. A pulled-in entry names no linked entry beyond its cross-references and its own place or kind (2026-12-06: a species or region a link pulled in listed members the scene never touched).

### Which links get a summary

| Relation | Described under |
| --- | --- |
| `located_in`, `part_of`, `member_of`, `belongs_to` | The parent (what it is in, part of, a member of, owned by): always |
| `leads` | The group or place it leads, when **Also describe → Led by** is ticked (on by default) |
| `is_a` | The kind, when **Of this kind** is ticked (off by default) |
| `uses` | The user, when **Uses** is ticked (off by default) |
| Any up-the-hierarchy link set to **Weak** | Each under the other |
| `near`, `family_of`, `lover_of`, `ally_of`, `rival_of`, `related_to` | Each under the other |
| `needs`, `represents`, unknown relations | Never; they print no line at all |

An unticked relation is still named (pass 2 or 5).

### Who can be summarized or named

A cross-reference (pass 1) needs nothing more: the entry is in the prompt. Every other name and summary has to pass these:

| Rule | Summary | Name |
| --- | --- | --- |
| In scope this turn ([Who can be picked](#who-can-be-picked)) | Required | Required |
| Not in an exclusive group | Required | Required |
| Its **needs** met | Required | Required |
| A NOT ANY / NOT ALL entry whose exclusion words are in the text | Left out | Left out |
| Other secondary keys | Ignored: they gate the full entry, not its line | Ignored |
| A saved **Summary** | Required, cut at **Max description chars** (200); a linked entry's placeholder ("Linked lore entry for the … card") doesn't count | Not needed |
| The entry that pulled this one in | Named, never described | Named |
| Already in the prompt in full | Named instead | (a cross-reference) |
| Described under another entry already | Once per turn, under the first parent | Can be named elsewhere too |

### Order and words

| Rule | Value |
| --- | --- |
| Line order | Up the hierarchy, down it, `uses`, then the both-ways relations with `related_to` last |
| Names in passes 1, 2 and 4 | By entry order, then name |
| Summaries and names for the rest | Entries the turn's text found first, strongest first (a keyword hit, a shared-word score over the bar, or a meaning match). The rest are shuffled per turn by the text, the entry and the linked entry: the same text shows the same lines in Simulate, Peek, the send and every swipe, and the next turn shows others. |
| Relation kinds | They take turns, one line each round, heavier kinds first from a per-turn starting point, so one kind can't crowd out the rest; `related_to` only after every other kind |

| Relation | Line on the storing entry | Line on the other entry |
| --- | --- | --- |
| `located_in` | Located in | In it |
| `part_of` | Part of | Sections |
| `member_of` | Member of | Members |
| `belongs_to` | Belongs to | Owns |
| `is_a` | Is a | Of this kind |
| `leads` | Leads | Led by |
| `uses` | Uses | Used by |
| `near` | Near | Near |
| `family_of` | Family | Family |
| `lover_of` | Lovers | Lovers |
| `ally_of` | Allies | Allies |
| `rival_of` | Rivals | Rivals |
| `related_to` | Related | Related |

### Budgets

Names and summaries each have a share of the token budget, a whole number of tokens rounded down.

| Setting | Default | 0% |
| --- | --- | --- |
| **Links: up to (% of budget)** (the names) | 10% | No names; a summary that shrinks drops instead of becoming a name |
| **Summaries: up to (% of budget)** | 15% | Names only |
| Both at 0% | | No Links blocks |
| Both together | At most 50% | Summaries first; the names get what is left of the 50% (40% + 20% gives the names 10%, 50% + anything gives them none) |

| **Links → Budget** | Before full entries | After |
| --- | --- | --- |
| **Keep room for them** (default) | Both shares are set aside first | Unused room goes back to full entries ([the refill](#the-refill)) |
| **Only if room is left** | Full entries take what they need | Each share up to its percentage, both together no more than what's left |

Either way, the Links blocks never push the total past the token budget, and full entries always have at least half of it before the refill.

**Source:** `shared/…/related-summaries.ts` → `planRelatedSummaries`, `rankChildren`, `summariesToNames`; `relations.ts` → `summarizesLink`, `LINK_LABELS`; `retrieval.ts` → the shares and `linksEnabled`.

## The refill

**Keep room for them** only. After the Links blocks are written, the unused reserve goes back to full entries.

| Rule | Value |
| --- | --- |
| What it adds | Entries the first pass left out, in packing order, that now fit the whole token budget and their book budget (counting the tokens their own summary line gives back), the one-hop cap and their needs; a 2-hop section only with its parent; for a group with no winner yet, its best member that fits (a card's **Links only** entry is no winner: it holds only links). It repeats until nothing more fits. |
| What it keeps | Everything already in, and every group's winner: it only adds. |
| A summary's child comes in | Its summary line becomes a name. On a line that already names 8, it takes the place of the last name for the rest (never one whose entry has come into the prompt since: that is a cross-reference now); with none, or with the names off, the line goes. |
| New entries' Links blocks | None: the blocks were written before |
| Skip text (Simulate, and Activity's **Skipped by budget**) | `Fits once the unused reserve was given back, but another rule kept it out (…)` for an entry that would fit the whole budget |

**Source:** `retrieval.ts` → the refill loop and `finalSuppressed`; `related-summaries.ts` → `shrinkRelatedSummaryChild`.

## Stage 2 (Check loose matches)

Live turns only; Simulate never runs it.

| Setting | What happens |
| --- | --- |
| **Off (fastest)** (default) | Loose picks go in as found |
| **Decision model** | One yes/no question per checked candidate to the Decision model from Settings, up to **Max checks** (16); picks past that limit stay unasked. A pick the model answers below its threshold drops. |
| **Librarian (language model)** | One call to the Librarian's **Connection** (else the agents' default, then the chat's) with the scene and a table of the checked candidates (name, tag, 6 keys, a 240-character summary), at temperature 0 and up to 600 tokens, up to **Max checks** (16). It answers with the ids to drop (or to keep). The prompt is editable in **Settings → Prompts**. |

| Rule | Value |
| --- | --- |
| What it checks | Controlled by **What to check**: **Loose matches only** (entries every reason of which is shared words, meaning or priming), **Loose + their 1-hop links** (also 1-hop neighbors pulled solely by those loose picks), or **Loose + all 1-hop links** (loose picks plus all 1-hop neighbors). Pinned `part_of` sections, constants, keywords, primed keys, the location and card hits are never checked. |
| Time | 3.5 s, and never past the Engine's 5 s limit minus 0.5 s for the rest of the turn. Under 0.3 s left: skipped. |
| Failing | Fails open: unavailable, timed out, failed or an unreadable answer keeps every pick |
| Same answer | The same chat, mode, connection, messages, picks and prompt get the same answer for 10 minutes (Peek, the send, every swipe); 100 answers kept |
| What leaves with a dropped pick | Entries whose **needs** it met; a card's linked entry whose needs only it met, with what that card's links pulled in; entries only links brought in, once each of their sources is gone. Priming isn't undone. |
| Exclusive groups | When a group's winner drops, the next member may take its place within the budgets and the one-hop cap. A card's **Links only** entry is never a group's winner. |

### After Stage 2

| Rule | Value |
| --- | --- |
| Names of dropped entries | Leave every Links block. A card's linked entry keeps the card's name while the card is active. |
| Lines for entries whose **needs** no longer hold | Leave |
| A summary whose child is now in the prompt (a group fallback) | Becomes a name; with the names at 0% it goes |
| A Links block or `Mina's links:` block left empty | Leaves |

**Source:** `server/…/stage2-gate.ts` → `gateCandidates`, `runStage2Gate`, `rejectionFallout`, `withoutRejected`; `related-summaries.ts` → `finalizeRelatedSummaries`.

## Card and persona state

A card's linked entry is the lore entry that `represents` it (**Create linked lore entry**). Picking `represents` also adds the card to the entry's **Exclude** character filter.

| Situation | What goes in |
| --- | --- |
| The card is active, in its linked entry's **Exclude** filter, and the entry has state lines | Only those lines: `Mina, current state:` then `Role: …`, `Affiliation: …`, `Relationships: …`, `Currently: …`, whichever have a value. Tier **Card state**. Choose the lines in **Settings → Categories → Character → Sent while the card is active**. |
| The card is active, no state lines | None of its text. Its links go in a `Mina's links:` block of their own. |
| The card is active but not in the entry's Exclude filter | An ordinary entry, sent whole when found; it still primes and pulls |
| An entry linked to several cards | State lines only when it `represents` every active card its Exclude filter lists |
| The active Persona's linked entry | The same, headed with the persona's name; no filter needed |
| The card isn't active | An ordinary entry: found by its keys and the rest, sent whole |
| Priming and pulling | An active card's linked entry primes and pulls its links every turn (seed score 1.0), whether its text goes in or not |
| Its **needs** aren't met | It doesn't prime or pull and gets no `Mina's links:` block, unless a constant, keyword or location hit meets them. It is still named by the card's name. |
| A link to a card or persona itself | Counts as a link to its linked entry (it primes, pulls and is described as that entry); with no linked entry, it names the card while the card is active |

**Source:** `retrieval.ts` → the eligibility loop, `cardInheritedSeeds`; `shared/…/sheets.ts` → `stubSheetLines`, `LM_CARD_STATE_FIELDS`.

## Settings

**World settings → Recall**, per Compendium or as the world default.

| Setting | Default | Range | What it does |
| --- | --- | --- | --- |
| **Token budget** | 2,000 | 100–128,000 | Everything the turn sends, Links blocks included |
| **Messages to match** | 2 | 1–10 | The recent messages the text and meaning read |
| **Shared-word matches** | 5 | 0–25 | Shared-word and meaning picks per turn; 0 turns both off |
| **Extra linked entries** | 6 | 0–20 | 1-hop entries per turn; 0 turns link pulls off |
| **Respect each lorebook's own token budget when no override is set** | Off | | Uses a book's own budget when the Compendium sets none for it |
| **Loose matches can pull linked entries** | Off | | Allows loose hits (score 3.5+) to pull 1-hop linked neighbors |
| Per-book budgets (Compendium editor) | none | | A cap per book; beats the book's own budget |
| **Also find entries by meaning, not just keywords** | Off | | Meaning picks, from the books' vectors |
| **Min. similarity** | 0.15 | 0.05–0.95 | How close in meaning a pick has to be |
| **Max meaning-only** | 3 | 0–25 | Most entries found by meaning alone, capped by **Shared-word matches** |
| **Include character context** | On | | Also embeds the AI's replies; each entry keeps its stronger score |
| **Check loose matches** | Off (fastest) | | [Stage 2](#stage-2-check-loose-matches) |
| **What to check** | Loose matches only | | Which entries Stage 2 evaluates when enabled |
| **Max checks** | 16 | 1–32 | Most candidates Stage 2 evaluates per turn |
| **Connection** | Agents' default, then the chat's | | The Librarian's model |
| **Shared-word strictness** | Normal | Loose / Normal / Strict | The shared-word bar |
| **Words to skip** | none | up to 200 | Never count as shared words; keywords still match them |
| **Links → Budget** | Keep room for them | | [Budgets](#budgets) |
| **Links: up to (% of budget)** | 10% | 0–50% | The names' share |
| **Summaries: up to (% of budget)** | 15% | 0–50% | The summaries' share |
| **Max per parent** | 6 | 1–30 | Summary lines under a location, keyword hit or card's linked entry |
| **Max per pulled parent** | 3 | 0–30 | Summary lines under an entry a link pulled in |
| **Max description chars** | 200 | 40–1,000 | Where a summary line is cut |
| **Also describe** | Led by | Led by, Of this kind, Uses | Optional relations that get summary lines |

On each entry: **Constant**, keys, secondary keys with **selective** and their logic, **Case sensitive**, **Match whole words**, **Use regex**, the character filter, exclusive group and weight, order, and its links with their pull (**Weak**, **Default**, **Pin**) and **Needs gate**.

**Source:** `shared/…/settings-helpers.ts` → `DEFAULT_RECALL_SETTINGS`, `normalizeRecallSettings`; `summary-settings.ts`.

## Reading Activity

Activity keeps the last 20 runs of each chat and lists the 20 chats with the latest runs.

| You see | It means |
| --- | --- |
| `8 entries`, `~1,840 / 2,000 tokens` | What the turn sent, against the budget |
| `12 link names, 4 related summaries (~310 tokens)` | The Links blocks' lines and their tokens, part of the total |
| A time in amber, like `5230 ms` | Over the Engine's 5 s limit: the Engine used its own lorebook scan, not this run |
| `Same moment as the run before …` | A swipe, or the send after Peek: the same lore, nothing ran again. A run is reused for 30 minutes (50 kept) when the chat, messages, location, cards, settings and lore are all the same; one that lost meaning or Stage 2 to the clock or an error, or ran with vectors missing, isn't. |
| `World Maps: North Harbor · 3 linked entries` / `World State: North Harbor` | Where the turn was, and where from |
| `Nothing matched the last 2 messages.` | No entry was found |
| `Entries matched, but none fit the budget. See what was skipped.` | Found, but nothing fit |

The **Details** fold (a Stage 2 that timed out or failed shows above it, in amber):

| Line | Meaning |
| --- | --- |
| `Stage 1 412 ms, whole turn 1630 ms` | Stage 1, and the whole turn with meaning and Stage 2 |
| `Meaning match · 180 ms · 640 vectors` | Meaning ran; `… still vectorizing` means some entries had no vectors yet |
| `Meaning match: Vectorizing in the background` (or why there are no vectors) / `Meaning match: timed out, …` / `Meaning match failed, …` | It didn't run; keywords, shared words and links still did |
| `Librarian kept 3 of 5 loose matches (dropped A, B) · 1210 ms` | Stage 2's answer; `; also left out, linked only through those: C` names what left with them |
| `… · same answer as before` | The cached answer |
| `Librarian: no loose matches to check` | Nothing to check |
| `… unavailable, kept all: No Decision model is set up` | No model; every pick stayed |
| `… timed out after 3500 ms, kept all` / `… failed, kept all` | It failed open |
| `… skipped, no time left this turn` | Under 0.3 s left |

Each entry row:

| Part | Meaning |
| --- | --- |
| `Harbor · Direct` | Its book and tier: Constant, Location, Card state, Direct or Linked |
| `+ 3 link names, 1 related summary` | Its Links block |
| The slot (and wrapper tag) | Where placement put it, as in Simulate |
| Badges | Why it came in, colored by kind (below), cut at 120 characters |
| Opening the row | The text the turn sent (the entry, or a card's state lines), then its Links block |

| Badge | Color | Means |
| --- | --- | --- |
| `Constant entry` | neutral | **Constant** |
| `Keyword "x"`, `Keyword "x" + "y"`, `Secondary key "x" (primed)` | green | A key matched (including matched secondary key(s) on selective `AND` entries) |
| `Linked to the current location "x"`, `Location "x"` | teal | The map or the location text |
| `Text: "ferry", "dock", "pier" +2 (4.3)` | blue | Shared words: up to three of them, how many more, and the score |
| `Meaning match 0.42` | amber | Meaning similarity |
| `Primed by Maren (uses)` | light blue | Which seed primed it, over which link |
| `1-hop located_in ← Lighthouse`, `2-hop part_of (Pin) → Harbor Guard` | purple | Pulled in by a link. The arrow reads from this entry: `→ X` it points at X, `← X` X points at it, `—` both ways. `(Pin)` when the link is pinned. |
| `Card link (Mina) ally_of — Mina entry`, `Current state of Mina's linked entry`, `Links for Mina` | cyan | Through an active card |

**Skipped by budget** lists entries the token budgets or the one-hop cap left out (30 at most, then `and N more`). Filters, needs, exclusive groups and disabled entries show only in Simulate.

**Source:** `client/…/ActivityPanel.tsx` → `RunCard`, `gateLine`, `EntryRow`; `live-retrieval.ts` → `toLiveRunRecord`.
