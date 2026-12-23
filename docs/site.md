---
name: site
description: The static site at meetmilton.com: what Astro builds it from, what Vercel uploads and publishes, and what its pages do
type: reference
covers:
  - apps/site/**
  - .vercelignore
  - scripts/check-site-upload.sh
  - packages/theme/public/**
---

# Site

Local commands and landing content are in [apps/site/README.md](../apps/site/README.md).

## Build and publish

- Astro builds static pages (`output: "static"`, site `https://www.meetmilton.com`) and
  copies the shared fonts and favicons from the theme into `apps/site/public/` alongside
  the site's own static assets (`og-image.png`, `apple-touch-icon.png`); the site serves
  the theme's Latin JetBrains Mono subset at the regular font URL.
- Vercel builds and publishes the site from main on every push; a branch build is only
  ever a preview. Vercel hosts nothing else.
- Vercel uploads only what `.vercelignore` keeps: the site, the theme and
  forwarded-client packages, `packages/runtime/package.json`,
  `packages/voice/package.json`, `server/package.json`, and the root `package.json`,
  `bun.lock` and `tsconfig.base.json`. CI builds that same set ([checks](checks.md)).
- `apps/site/vercel.json` sets `"trailingSlash": false`, so slashed page URLs
  redirect with HTTP 308 to their canonical unslashed paths (matching `/sitemap.xml`
  and every `<link rel="canonical">`).
- Fonts are served with a one-year immutable cache header.
- Every response also carries `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`,
  `Permissions-Policy: camera=(), microphone=(), geolocation=()`, and a
  `Content-Security-Policy` restricting loads to `'self'` (with `'unsafe-inline'` for
  Astro scripts/styles, `'wasm-unsafe-eval'` for `/demo`'s `asciinema-player`,
  `img-src 'self' data:`, `frame-ancestors 'none'`, `base-uri 'self'`,
  `form-action 'self'` and `object-src 'none'`). All of `apps/site/vercel.json`'s
  header blocks apply together; none repeats a header another sets. HSTS is left to
  Vercel's default for a custom domain.

## Pages

- Every static page, including 404, shows the same shared footer navigation, loads
  Vercel Analytics, and sets `theme-color` (`#eeeae1`), `apple-touch-icon`
  (`/apple-touch-icon.png`), Open Graph image metadata (`1200×630` `/og-image.png`) and
  a `summary_large_image` Twitter card.
- The company name in the shared footer's copyright line links to the operator's own
  site, `https://www.zoneofdanger.com/`.
- `/for-agents` serves a static product briefing, alternatives, the memo and transcript
  tools, when memos are saved, export, price, evidence limits and an optional first
  writing task in the initial HTML.
- `/agents.md` is plain Markdown (`text/markdown; charset=utf-8`, set in
  `apps/site/vercel.json`) that an AI follows to set up Milton for the person who sent
  it: check for the tools, add the server the way its client does (Claude Code, Codex,
  Cursor's install link, VS Code, Antigravity, Gemini CLI, Milton's Claude directory
  listing at `https://claude.ai/directory/connectors/milton`, or ChatGPT through the
  person), the person's sign-in (email and password, Google or GitHub), how a new email
  sign-up is verified and resumed, and the trial, then `get_report`, whose setup script
  takes over and includes the standing line. A last step has an AI that got no setup
  script (a second AI on an account with memos, or a read-only connection) show the
  standing line and ask before adding it (copy approved by Peter, 2026-11-19; the
  Antigravity and Gemini CLI lines' wording approved by Peter, 2026-12-04; Claude
  directory link updated after publishing on 2026-12-08; the email sign-up sentence
  approved by Peter, 2026-12-09; the standing-line step approved by Peter, 2026-12-10).
  Its trial, price and standing line come from the shared facts
  ([setup](setup.md#shared-facts)).
- `apps/site/src/data/connect.ts` holds the server URL and the setup commands and links.
  `/setup`, `/agents.md`, `/llms.txt`, `/for-agents`, `/tools` and `/demo` take them from
  it; `/for-agents` writes its headless Claude Code, Antigravity and Gemini CLI commands
  around the URL it imports.
  No other file in the site or the theme may contain the server's host
  ([checks](checks.md#copy-drift)).
- `/llms.txt` (`text/plain; charset=utf-8`) is a short index for AIs that look for one:
  Milton in one line with its server URL, then links to `/agents.md`, `/for-agents`,
  `/tools`, `/pricing` and `/write-like-me` (copy approved by Peter, 2026-11-19). Agents
  rarely fetch it unprompted, so nothing relies on it.
- `/write-like-me` answers "Why doesn't my AI write like me?": it hasn't seen how you
  write, and formality is its strongest default; what helps without Milton (paste what
  you sent, say what to drop, show it your fixes, keep it where your AI reads it); why
  it still slips; and where Milton fits, with the limits `/for-agents` states (not shown
  to write better than the same examples in a Markdown file, fewer edits not measured,
  the AI must call it). It ends with the "Try Milton free" button and links to
  `/research` and `/for-agents`, and is linked from the footer and `/llms.txt` (copy
  approved by Peter, 2026-11-19).
- `/.well-known/security.txt` (RFC 9116, `text/plain; charset=utf-8` through
  `apps/site/vercel.json`) names `mailto:support@meetmilton.com` as the security
  contact, with `Preferred-Languages: en` and its canonical URL (Peter, 2026-11-19, for
  the Claude directory). Its `Expires` is 2027-11-19T00:00:00Z: renew it before then,
  since an expired file is treated as stale.
- `/robots.txt` (`text/plain; charset=utf-8`) allows all crawlers (`Allow: /`) and points
  to `https://www.meetmilton.com/sitemap.xml`. `/sitemap.xml` (`application/xml;
charset=utf-8`) lists every indexable `.astro` page using its canonical unslashed
  `https://www.meetmilton.com` URL and omits `noindex` pages (`/404`, `/demo`, `/lab`).
- `/tools` is the public connector reference the AI directories ask for: setup and
  permissions (Read only lists `get_report` and the three transcript tools, Read and
  write adds `create_memo`), `get_report` (`setup` while `memos` is 0 on
  read-and-write, `permission` on every read on read-only, optional trial `notice`) and
  `create_memo` (marked destructive because it can forget memos; `memo` including
  `replaces` and `started_from`, `forget_memos`, `memo_context`, `receipt` on new saved
  memos only, `replaced` and `unchanged` with no receipt, and optional `notice`), the
  transcript tools (`list_transcripts`, `search_transcripts`, `get_transcript`: their
  access switch, inputs, outputs and errors, [mcp](mcp.md#the-transcript-tools)), the
  error `next` actions, the retired calls refused, and limits (the transcript inputs'
  ranges and the 40 KiB result are held to the code by the periods-and-limits check). `/support` gives the support address, the security-report line ("To
  report a security issue, email support@meetmilton.com."), what to include, and how to
  delete an account. Both are linked from the footer.
- Every page's header holds the brand, "How it works", "Pricing" and a "Sign in" text link
  to the app; on screens 600px wide or less it is one row, the brand and "Sign in".
- The homepage, top to bottom: the headline band with the intro and the "Try Milton free"
  button; the try-it folder, whose caption states the price; the routing slip (how it
  works in three steps), whose cc field links to the AI setup guides; the
  Markdown-file question answered in the open, then four closed questions; and the
  closing "Did you get the memo?" with the button again and a fictional phone message.
  "Try Milton free" is the only button. Its swappable lines sit in one object at the top
  of `apps/site/src/pages/index.astro`. The slip's optional onboarding row is empty and
  hidden, so the slip shows the three steps (Peter, 2026-12-10).
- The try-it walkthrough (`TryItBox.astro`, replaced 2026-12-10 per Peter) is a pure
  HTML/CSS/JS animated player matching `milton-demo-16x9.mp4` without loading a video:
  three looping scenes (Bill Lumbergh's email comparison, Bill's code-diff memo tweaks on
  a TPS Report sheet, and Peter Gibbons's email comparison) with scene tabs (`aria-pressed`),
  a clickable progress bar, and a Play/Pause button. Visitors can't paste their own writing
  (Peter, 2026-11-10).
- The Bill and Peter email pairs come from the real drafts stored in
  `apps/site/src/data/try-it.json` (generated from the same system prompt and request
  through `chat-latest`: plain ones on 2026-11-10, Milton ones on 2026-11-12, each Milton
  draft given one `get_report` result holding five pasted emails; `try-it-milton-originals.json`
  keeps them as returned). As noted in the walkthrough's footer, spaced em dashes were added
  by hand to each plain email for effect (Peter, 2026-11-10), Bill's fictional employer is
  renamed in the plain email, and Office Space recipient names (Michael Bolton, Tom
  Smykowski) are substituted in the display.
- Under the stage sit the provenance note and a closed disclosure ("See what Milton has on
  file for Bill" / "Peter") showing the five emails on file from `try-it.json`.
- Motion is allowed on the homepage walkthrough (Peter, 2026-12-10). Without JavaScript all
  three scenes render stacked and fully revealed; with `prefers-reduced-motion: reduce`, the
  player starts paused on Bill's fully revealed frame; off-screen playback pauses via
  `IntersectionObserver`. Clicking a scene tab jumps straight to that scene's completed
  frame and pauses auto-advance. On screens up to 820px wide the side-by-side email cards
  and diff rows stack vertically, and up to 767px the price caption sits above the tabs.
  Scene tab picks, and clicks on the hero's "Try Milton free" button (not the closing one),
  are wired in `apps/site/src/pages/index.astro` and sent as Vercel Analytics custom events
  with the current pick.
- The setup widget on `/setup` copies the shared setup prompt ([setup](setup.md)), falls back to
  manual selection, and closes on Escape, an outside click, or any element outside it
  taking focus (from the panel or from elsewhere), so focus never lands on a control the
  open panel covers. It stays open when the window loses focus and when a click on its
  plain text moves focus to the page's main region.
- Under the server URL, `/setup` shows "Or paste this into your AI:" and the shared setup
  prompt ([setup](setup.md#the-setup-prompt)), the same one the widget copies, as plain
  text, with a "Copy" button that appears only with JavaScript (copy approved by Peter,
  2026-11-19; one shared prompt since 2026-12-10). A copy says "Copied. Paste it into your AI.", sends a "Setup prompt
  copy" Vercel Analytics event, and without a clipboard selects the line instead. The
  homepage doesn't show it.
- Both copy buttons on `/setup` report in a polite status region that is on the page,
  empty and taking no space, from load, so a screen reader can announce it; each press clears
  it and sets the message on the next frame, so a repeat press changes it again.
- `/setup` lists email and password, Google or GitHub for sign-in, and scrolls long
  `<pre>` command blocks horizontally instead of breaking CLI tokens across lines.
- `/pricing` states the one plan ($5.01 USD a month after a 30-day free trial, no card
  needed to start, charged only if a card is added, and where billing questions go), what
  it includes, a link to sign in at the app, and a short FAQ: what happens after the
  trial, how to cancel (Manage billing, or Add a card during a trial, in the app's Account
  menu to open Stripe's portal, effective at the end
  of the billing period, with a link to the payment and refund terms), who to ask about a
  charge (the billing mailbox, [billing](billing.md)), and that the AI decides how it
  follows the memo.
- `/demo` is an unlinked preview of the demo clip ([demo](demo.md)): in no navigation or
  footer, marked `noindex` (the layout's `noindex` prop), and omitted from `/sitemap.xml`. It plays
  `src/data/milton-demo.cast` in asciinema-player 3.17.0 (Apache-2.0, pinned exactly),
  using the upstream prebuilt bundle and stylesheet, which the build serves from
  `/_astro/`; nothing loads from a CDN. The bundle loads with `defer`, so it doesn't hold
  up the first paint. The player runs at speed 1.5 with a 1 s idle
  limit and fits the page width, so at phone width the terminal text is about 6px; on
  screens 600px wide or less, "Best watched on a wider screen" sits under the player
  (Peter, 2026-11-13). Under it are the clip's label, the one-line Claude Code setup command from `/setup`, and a
  link to `/setup`.
- `/lab` is an unlinked satirical model card for Milton-1, a model Milton will never
  train without asking (Peter, 2026-11-18): in no navigation or footer, linked from no
  other page, and marked `noindex` like `/demo`. It uses the About report's framing and
  ends with About's closing and "Try Milton free" button.
- `/research` ("Research | Milton") presents the approved testing notes, linked from
  About and the site footer. `/notes` is retired with no redirect or alias, so old URLs
  reach the normal 404.
