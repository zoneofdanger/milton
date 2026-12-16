---
name: checks
description: What CI runs on every push and PR, the migration guards, the copy-drift and contrast tests, agent-docs check, and the theme package
type: reference
covers:
  - .github/workflows/**
  - scripts/**
  - packages/theme/*.css
  - packages/theme/{assets,brand,contrast,contrast.test}.ts
  - packages/theme/public/**
  - packages/theme/{package.json,tsconfig.json,README.md}
  - packages/runtime/{package.json,tsconfig.json,runtime.test.ts}
  - server/test/copy-drift.test.ts
  - server/test/no-cycles.test.ts
  - server/scripts/check-auth-integration.ts
  - server/scripts/integration/**
  - apps/auth/scripts/integration/**
  - .vercelignore
  - package.json
---

# Checks

What to run before handing work back is in [agents/working](agents/working.md).

## CI

- CI (`.github/workflows/checks.yml`) runs on every push and pull request to main: the
  migration guards, the concept docs check, types, tests, formatting, the site upload
  build, and both integration suites (the server's 53-stage auth rehearsal and the
  32-stage `apps/auth` suite) on PostgreSQL 19 under Node 26. It holds no secrets and does
  not deploy. Both integration entrypoints support `--list` (instant stage listing with no
  Postgres cluster), `--filter <substring>` (case-insensitive substring match with
  prerequisite setup; exits 1 on 0 matches), and print stage-named, source-mapped,
  secret-redacted failure diagnostics (`<= 200` chars per `AssertionError` field), from
  one shared stage runner, `scripts/integration-runner.mts`, which is test-only: neither
  image's build context names `scripts/`, so it ships in neither image. The
  server integration suite (`server/scripts/integration/context.ts`) and the deletion
  inventory test share the 10-phase fresh-schema bootstrap manifest in
  `server/test/fresh-schema.ts` ([database](database.md#migrations)).
- Each action it uses is pinned to a full commit SHA, with its release tag in a
  trailing comment, so a moved tag cannot change what CI runs.
- `bun run build:site-upload` (`scripts/check-site-upload.sh`) builds the site from
  exactly the files `.vercelignore` keeps ([site](site.md)), so an import from outside
  that set fails in CI instead of in production.

## Images

- CI's `images` job runs `scripts/check-images.sh` (locally too, with Docker): it builds
  `server/Dockerfile` and `apps/auth/Dockerfile` (both pinned to the same Node 26.14.0
  runtime digest) for linux/amd64 from a copy of the tracked files, as a release builds
  them, without pushing or loading either image and with no registry login or shared
  cache, so a broken Dockerfile or an ignore file that leaves out a needed file fails the
  pull request.
- First it plants fictional local files: env, key, pem and other secret-shaped files in
  and beside the directories the ignore files name (including `packages/runtime/` and
  `packages/voice/`), and source files under hidden, key, `node_modules` and `dist`
  directories. It fails if a planted file, or any path with a hidden, key, pem,
  `node_modules` or `dist` part or a test file, is in either build context, even as the
  empty name-only entry BuildKit sends for a file under an excluded directory; if such a
  path still gets in when everything above an ignore file's `# Never` lines is allowed,
  so each of those lines is tested; or if a hidden, key or pem file is among an image's
  application files, or a planted file's text is anywhere in an image.
- It also fails when an image's built CSS keeps a `url()` the build could not resolve or
  version (Vite only warns when the file it names was left out of the context), or when
  a tracked theme file the build copies whole is missing from an image.
- Each ignore file is an allowlist ([hosting](hosting.md)): a file a build newly reads
  must be named in it.

## Migration guards

`scripts/check-migrations.ts` runs on every pull request, against the merge base with
`origin/main`, and on every push to main, against the commit main pointed at before the
push (`github.event.before`, passed as `MIGRATIONS_BASE`). Its PASS line names the
commit it compared against. Without origin/main it checks only the lock and journal and
says so; in CI that fails, as does a push that created main or one whose earlier main is
not an ancestor of the pushed commit (a force-push), and a comparison against the
checked-out commit itself, which would count no migration as new.

- A new migration in `server/drizzle/`, `server/migrations/` or
  `apps/auth/migrations/` is numbered above main's highest in its track, with a number
  of its own; the Drizzle journal's idx and tag run without gaps and its `when` values
  strictly increase.
- A new Drizzle migration starts with exactly `SET LOCAL lock_timeout = '5s';`, as every
  one since 0008 does ([migrations](deploy/migrations.md#neon-lessons)); any other value,
  `'0s'` (no timeout) included, fails.
- `scripts/released-migrations.sha256` locks every migration file and Drizzle snapshot;
  main's entries never change. Lock a new one with
  `bun scripts/check-migrations.ts --update` and commit the manifest with it.
- A new migration that drops, truncates or renames a table, column, view, schema, type
  (attribute or enum value) or function carries a line `-- code-stopped-by: #NN` naming
  the merged PR that stopped all code using it, and ships only after that code is
  released ([database](database.md)). Index, sequence, trigger and constraint drops and
  renames do not need it. Comments and string literals are skipped.
- Dynamic SQL (a `DO` block or `EXECUTE`, also inside a function or procedure body)
  cannot be read, so it needs that line or `-- no-drop-or-rename: <reason>`, as does a
  function, procedure, `DO` or `EXECUTE` body that itself drops, truncates or renames
  one of those; a plain function body, a trigger's `EXECUTE FUNCTION` and
  `GRANT EXECUTE` pass. This applies to any `DO $$ BEGIN ... END $$;` role guard in
  `server/drizzle/` ([database](database.md#migrations)).

## Concept docs

- `agent-docs check` (`scripts/agent-docs.ts`, vendored by `agent-docs install`) fails
  on invalid concept frontmatter, an AGENTS.md index that does not match `docs/`, a
  Markdown link from a tracked Markdown file into `.agents/tmp`, or drift: a change to
  code a concept file covers without a change to that file, unless a
  `Docs-unchanged: <concept>: <reason>` commit trailer excuses it. It prints a note for a
  file over 2 MiB that it cannot check. `agent-docs index` rewrites the index in the form
  prettier keeps, so AGENTS.md is formatted like any other file.
- The no-tmp-links test in `server/test/copy-drift.test.ts` is stricter: it fails when
  any tracked text file, of any size, mentions `.agents/tmp`, except the known mentions
  it lists with their reasons.

## Copy drift

- Copy served to AIs, which both checks below read, is `/agents.md` and `/llms.txt`
  (the site's `src/pages/*.ts` routes), the connect commands
  (`apps/site/src/data/connect.ts`) and the setup prompt
  (`packages/theme/setup-prompt.ts`).
- The retired-words check fails, listing file:line, when the site, the consent screen,
  the app's pages, copy served to AIs, README, TODO or AGENTS say a word memos replaced
  (`list_reports`, exact edits, instruction cards, writing rules, samples) or
  "assistant"; identifiers and keys pass, and lines between `retired-words: off` and
  `retired-words: on` markers are historical and skipped. `docs/` is not scanned.
- The shared-facts check fails when README lacks the standing line or a site page, app
  page, copy served to AIs or the demo clip's committed cast states another trial length
  or price than `packages/theme/facts.ts` ([setup](setup.md), [demo](demo.md)). It
  reads trial lengths written as "30-day … trial", "free for 30 days", "first 30 days
  are free", "the 30 days" and "30 days free", and prices written as "$5.01"; a number
  filled in from `facts.ts` is not a claim.
- The privacy check fails when the privacy page claims legacy data is never served
  without limiting that claim to reports, drops its disclosure that an exact resend of a
  pre-release save returns that stored receipt marked as a past receipt
  ([saves](saves.md#receipts)), or drops its historical save-receipt retention notices.
- The periods-and-limits check fails when a period or limit a page states (privacy,
  terms, setup, tools, research, the scoreboard and the key page) differs from the
  constant, schema, auth setting or migration SQL that enforces it, or when the privacy
  page's host-only cookie claim stops holding for either service. Each claim and each
  SQL or setting value must be found exactly once in its expected shape, so rewording
  either side fails the check instead of passing it.
- The connection-facts check fails, listing the files, when a tracked file under
  `apps/site` or `packages/theme` (everything the site builds from) other than
  `apps/site/src/data/connect.ts` contains `mcp.meetmilton.com`, in any case
  ([site](site.md)).
- The setup-list check fails when an `#anchor` in `/setup`'s list of AIs or the
  homepage's list of setup guides has no section with that id on `/setup`, or when a
  `*_COMMAND` that `/setup` imports from `connect.ts` is missing from `/agents.md`'s
  source.
- The sitemap and robots check fails when `/robots.txt` does not point at
  `https://www.meetmilton.com/sitemap.xml`, when `/sitemap.xml` drifts from the set of
  indexable `apps/site/src/pages/*.astro` pages (excluding `noindex` pages), or when
  `apps/site/vercel.json` drops their `Content-Type` headers.
- The MCP Registry manifest check fails when root `server.json` drifts from
  `com.meetmilton/milton`, the 100-character description cap, `MCP_URL` in `connect.ts`,
  or tracked site/theme icon assets.
- The shared-facts check also reads the server's TypeScript (`server/src/**/*.ts`), where
  text an AI relays or a page shows can state the price or trial; a price or trial length
  stated there must match `facts.ts`.
- `server/test/no-cycles.test.ts` scans all `server/src/**/*.{ts,tsx}` runtime imports
  with `Bun.Transpiler` and asserts zero circular import cycles.

## Theme

- `packages/theme` supplies fonts, favicons and tokens (`base.css`), with a WCAG contrast
  test (`contrast.test.ts`) over text pairs, functional borders and the matching dark
  declarations. Pages and screens are built from it.
- App and auth text outside the Latin JetBrains Mono subset fetches the full master on
  demand, which also renders a non-Latin letter with its combining mark; the site serves
  only the subset.
- `assets.ts` gives the app and auth services content-versioned static assets: the
  build writes a manifest of content hashes and points CSS `url()`s at versioned URLs,
  and the server loads, verifies and compresses each file once at startup
  ([hosting](hosting.md)).
