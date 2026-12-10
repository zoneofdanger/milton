# Milton landing page

The public site is a static Astro app; its pages are described in
[site](../../docs/site.md). It uses the shared theme, fonts, folder mark and printer favicon from
`packages/theme`.
It has no server, database or environment variables. Small browser scripts handle
copying the setup prompts and dismissing the setup disclosure, among other page
behaviour; AI links and manual prompt selection still work without JavaScript.

From the repository root:

```sh
bun --no-env-file install --frozen-lockfile
bun --no-env-file run --cwd apps/site dev
bun --no-env-file run --cwd apps/site check-types
bun --no-env-file run --cwd apps/site build
bun --no-env-file run --cwd apps/site format:check
```

Check that the default development port, 4321, is free before starting it. The
static build is written to `apps/site/dist`.

## Landing content

The home page explains working preferences and explicit save/read steps; `/pricing`
states the plan: 30 days free with no credit card, then $5.01 USD a month. That copy
is true only once trials are switched on, so it is published in the same hour as the
billing release; the site itself has no billing. `/setup` provides
client-specific guidance and links to official documentation; no connection is
created merely by visiting the guide. `AssistantSetup.astro` shows the shared public
setup prompt from `packages/theme/setup-prompt.ts` and builds the encoded
Claude/ChatGPT launch links. No account data goes into
the links. The providers control login and prompt handling; manual copying is the
fallback. The prompt requires approval before saving and preserves existing preferences.

## Hosting

Vercel project `milton-site` serves `meetmilton.com`.
Both `meetmilton.com` and `milton-site.vercel.app` redirect to `www.meetmilton.com`
with HTTP 308. Cloudflare DNS records point to Vercel with proxying disabled. Use
the target returned by Vercel's domain configuration for this project.

Project settings: Astro framework, root directory `apps/site`, install command
`bun install --frozen-lockfile`, build command `bun run build`, output directory
`dist`, Node.js 26.x, and pull-request comments disabled. This static site does not
need the Vercel Astro adapter.

The site pins TypeScript 6 because `astro check` does not support the root
workspace's TypeScript 7 yet.

Production publishes from main only. The Vercel project is linked to the GitHub
repository `zoneofdanger/milton` with `main` as the production branch: every push to
main builds and publishes the site, whatever it touches (an ignored-build-step command
was tried on 2026-11-03 and failed because `.vercelignore`'s leading `/*` strips
`.git` before that step runs; a cached build takes a few seconds). A branch can only
produce a preview: build one with
`vercel deploy --project milton-site --scope zoneofdanger` (never `--prod`) from the
repository root, which uploads only what `.vercelignore` keeps
([site](../../docs/site.md#build-and-publish)). Never promote a branch build; land it and let the push publish.

The site build must stay inside that upload set: importing from `server/` or another
excluded path builds locally but fails on Vercel. `bun run build:site-upload` (also
run by the checks workflow) builds the site from exactly the files `.vercelignore`
keeps.

Do not reuse the web app's project link or copy its environment variables.
