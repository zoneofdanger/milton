---
name: tps-page
description: The web app a signed-in person sees: the TPS page, one memo, memo settings, the TPS.md export and the Connected AIs page
type: behaviour
covers:
  - server/src/pages.tsx
  - server/src/memo-pages.tsx
  - server/src/memo-views.tsx
  - server/src/route.ts
  - server/src/store/tps.ts
  - server/src/store/literal.ts
  - server/src/auth-assistants.tsx
  - server/src/*.css
  - server/src/auth-account.tsx
  - server/src/auth.tsx
  - server/src/store/index.ts
  - packages/theme/*.css
  - server/src/auth-session.tsx
  - server/src/auth-lifecycle.ts
---

# TPS page

What each change does to memos and their tweaks is in [memos](memos.md) and
[deletion](deletion.md); sign-in is in [accounts](accounts.md); billing items are in
[billing](billing.md).

## Pages

- Pages run no scripts, under a strict CSP, and are not cached; they escape their text,
  link content-versioned assets and preload Geist and the Latin JetBrains Mono subset.
  The full JetBrains Mono master loads only for other characters, and the theme uses
  `font-display: optional` to avoid a late font swap.
- The person's text takes its own direction, so Arabic or Hebrew lays out right to
  left. A summary is a paragraph with `dir="auto"`, so it takes its own direction and
  alignment; a memo's request, first draft and final are a `pre` with `dir="auto"`,
  which the browser gives `unicode-bidi: plaintext`, so each line takes its own. A short
  value (a kind, an audience or purpose, a key or AI name, a change's side, "You
  asked:") is in `<bdi>`, so it stays under its label or beside its app text.
- Each value is isolated from its neighbours' direction. A value that itself holds
  U+2069, which closes an isolate early, and then an embedding or override control can
  still reorder the rest of its own line. Saves refuse those controls in a kind,
  summary, audience and purpose ([memos](memos.md#bounds)), and the key form refuses
  them in a key name ([accounts](accounts.md)), but a request, first draft and final are
  stored as sent, so a change's side can carry them.
- A page route that fails shows "Unable to continue" at the error's status, with a link
  back where one applies (declared per route in `RouteMeta` via `server/src/route.ts`, or
  a sign-in link per [accounts](accounts.md#app-sessions) on missing or stale sessions).
  An unknown error there reads as a 503 and is logged. `memo-pages.tsx` wires the TPS
  routes and `memo-views.tsx` holds their pure JSX views.
- Each view makes one structured read; a failed read fails the page, with no plain-text
  fallback. The billing status read beside it is page chrome: if it fails, the page
  still renders without it ([billing](billing.md#in-the-app)). The web view makes no
  account check of its own: its account lookup and each read require an active account.
- The home page shows a marketing page signed out and the TPS page signed in;
  `/tps-report` shows the same TPS page.
- Account opens a native popover; Escape closes it and returns focus to Account, and
  clicking outside closes it.

## The TPS page

- It reads in one statement: the Keep memos switch, the newest 200 memos (older ones
  stay in the export), each with its stored change rows, whether there are more, and
  the scoreboard ([memos](memos.md)). Its memo count reads "200+" and a note points to
  TPS.md only when there are more than 200; exactly 200 reads "200".
- Each listed memo shows its medium, kind, time and summary; "You asked:" with its
  request's first line cut to 120 characters; one line with its AI and tier; and its
  tweaks, every stored change row as its memo page lists them (a `too_large` memo says
  there are too many to list). Its first draft and final load only when that memo is
  opened.
- There is no cover sheet section, no list of tweaks across memos, no reword form, no
  tweak score and no rounds.
- `/tps/memo/<id>` shows one memo in full: context; "You asked" with the request in
  full, a note that it is the person's own words or the AI's one-line note when they
  only agreed, shown only to them and never sent to an AI, and **Remove**; first draft
  or why there is none; final; "Tweaks"; Forget. Another account's or an unknown id is
  a 404.
- "Tweaks" lists code's stored changes in text order, with no labels
  ([memos](memos.md#changes)). Each shows before → after, or `added:` or `cut:` when
  one side is empty. A Markdown-only spot says "formatting". A side cut at 300
  characters ends in "…" and the row says "shortened to 300 characters", so a cut is
  never hidden. A `too_large` memo says "Too many changes to list; the first draft and
  final above show them all."; a final equal to its first draft says nothing changed. The
  diff compares words and marks, so an edit of spacing or line breaks alone lists no row
  and the memo is accepted untouched ([memos](memos.md#tiers)); the page then says only
  spacing or line breaks changed, never that nothing did. A memo saved
  before changes were listed, or without a kept first draft, has no "Tweaks".
- Under the list, a memo whose changes a report may serve (the report's own
  `servesChanges` and `servableRow`, [reports](reports.md#what-they-changed)) says "Your
  AIs may see a few of these changes when this memo is used as an example." "May",
  because which changes a report serves depends on its budget. Other memos say nothing.
- The person can forget one memo and remove a memo's request (`/tps/request/remove`,
  which returns to the memo with "Request removed."). Forgetting is the only delete.
  The retired tweak delete and reword routes and any cover sheet route are gone with
  their forms: a stale POST to one meets the browser router's not-found answer and
  changes nothing.
- An empty TPS page links to the Connected AIs page and shows the shared setup prompt
  ([setup](setup.md)) to copy; a TPS page with memos shows no prompt. The Connected AIs
  page always shows a shorter prompt for the next draft.
- Every TPS page change is a POST with the CSRF and Origin checks, then redirects back
  with a notice.
- Every TPS page change runs in its own transaction under the account lock
  ([saves](saves.md)): forgetting one memo, removing a request, Delete all memos and
  the Keep memos switch.

## Scoreboard

- Per [memos](memos.md#scoreboard): the median change and the share accepted as-is, no
  rounds.
- Rollback limit, accepted (milton-overlord, 2026-11-12) as a degraded emergency
  fallback: the code before this release computes a median of rounds, and on an account
  with 10 or more scored memos in a mode whose odd-sized window has a row without rounds
  in the middle (NULL sorted as 0, ties in input order), its TPS page answers HTTP 503
  through the browser error handler; an even window misstates rounds (two NULLs give 0).
  No account meets it at release; one save after the release query can bring one into
  it. The query and rollback order are in [releases](deploy/releases.md).

## Memo settings

- `/account/memos` holds the **Keep memos** switch, on by default ([memos](memos.md)).
- "Delete all memos" asks on its own page (`/account/memos/delete`) and runs only with
  the confirming field ([deletion](deletion.md)).
- Both pages read only the Keep memos switch, in one statement that also checks the
  account is active, never the memos or scoreboard the TPS page reads.

## TPS.md

- `/download` returns the complete writing export as `TPS.md`, including when AI access
  is paused: `# TPS report`, then every memo grouped by medium, newest first (then by
  id), each under a heading of its kind and date, then its summary, `Asked:` and its
  request when it has one, and its final. A memo's words show literally in any
  CommonMark viewer: its summary, request, final and tweaks each go in their own
  `~~~text` fence longer than any run of tildes in that text, so none can close its
  fence and no heading, list, quote, link, emphasis, HTML or comment comes from it.
  Every fenced text has its line endings
  (`\r\n`, a lone `\r`) written as `\n`. The kind is a code span in the heading, its
  backtick run one longer than any in the kind and padded with one space each side, so
  only its own run closes it and nothing in it is read as Markdown, GitHub's autolinks
  and emoji included.
- Then its tweaks: every stored change row, formatting and edit-mode rows included,
  without the report's filters or budget, in order, as the report's `changeLine` prints
  it, under `Tweaks:` in such a fence. A cut row ends " … [shortened]", outside the
  quoted strings. A kept first draft whose changes were never recorded (before #109)
  says "Changes were not recorded for this memo."; an itemized memo with none says "No
  changes were listed."; a `too_large` memo says "Too many changes to list."; a memo
  without a kept first draft says nothing. First drafts are not in it.
- TPS.md includes no retired cover sheet or earlier AI-written notes. Historical save
  receipts stay stored until account deletion and are in neither view.

## Connected AIs

- `/assistants` shows the connection address and links to the setup guides.
- It lists bounded live native connections, one row per AI client with its access per
  device: "Read and write" or "Read only" when it has one approval, otherwise each
  access with its count of approvals, such as "Read and write on 2 devices · Read only
  on 1 device". The Mac app's voice sign-in is a row named "Milton Voice" with "Full
  control of Milton Voice" (or that access on N devices); its client's own name is not
  shown, since any app may register under any name. When the list holds more than one
  Milton Voice client, each name adds the last six characters of its client id, as in
  "Milton Voice (…a1b2c3)", so the person can tell which one a Disconnect ends. Each row has one Disconnect, which
  ends all of that client's approvals, a Milton Voice token at the voice API included
  ([voice](voice.md#the-voice-api)).
  It also lists original incomplete disconnects, each with a Retry that says Milton keeps
  retrying on its own until it is done (a row from before 2026-12-09 still at `pending`
  says only to retry); a full native page (64 approvals) says the listing is incomplete.
  Disconnecting is in [deletion](deletion.md), and the job that finishes a stalled one in
  [deletion](deletion.md#finishing-what-stalled).
- It also lists connection keys and, when the sign-in is fresh, the key form
  ([accounts](accounts.md#connection-keys)).
