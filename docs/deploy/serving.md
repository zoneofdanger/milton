---
name: serving
description: What runs in production now: each service's revision, image and secrets, the rollback targets and floor, schema heads and snapshots to keep
type: status
covers:
  - server/deploy/admit.service.json
---

# Serving now

Rewritten in place by the session running each release, never appended to; the
release's record goes in [history](../history.md). How to release and roll back:
[releases](releases.md). As of 2026-12-23 18:01Z (after the echo release, #318 with #310
and #311: the voice worker and the voice API moved, to `milton-voice-worker-echo-7911dfc`
and `milton-voice-echo-7911dfc`; no schema step and no secret change). Before it, the
quiet speech release of the same day (#316: only the voice worker moved). Before it, the
voice drops release of 2026-12-18 (#304:
Drizzle `0021` is applied, the app moved to `milton-app-nopurge-646d5ee` on a payload
without the purge settings, and `milton-app@` lost its invoker binding on the voice
worker; no image moved. Before it, the voice hardening release of main `646d5eed`,
#302 and #303, moved every service and job, the server ones to `*-harden-646d5ee` and
auth to `milton-auth-voice-646d5ee`, with Drizzle `0020`, owner file `020` and native
`013`; the voice API takes only a Milton Voice token; `store_config.voice_enabled`
stays true).

## Services

- **App, MCP, admission, daily check, finish job:** `milton-app-nopurge-646d5ee`,
  `milton-mcp-harden-646d5ee`, `milton-admit-00042-6qq` and jobs `milton-e2e-daily` and
  `milton-finish`, all on image
  `sha256:9807c8f02802c57819aa13698c03317dbdf8bf2eeb25852bbfbe2fddcaa1119a` (main at
  `646d5eed`, #302 and #303, tagged `runtime:server-harden-646d5ee`, since 2026-12-17
  17:46Z to 17:52Z: a voice account's deletion stops at 202 after Stripe and only
  `milton-finish` calls the purge; Connected AIs names Milton Voice; MCP lists the same
  five tools; admission and `milton-finish` on `milton-admit-env:4`, MCP on
  `milton-mcp-env:5`; amd64 manifest, which Cloud Run shows, `sha256:2c358ab1…`; Node
  v26.14.0). The app's revision is that image on `milton-app-env:7`, which holds no
  purge setting, since 2026-12-18 06:41:45Z.
  **Rollback:** the app to `milton-app-harden-646d5ee` (the same image on
  `milton-app-env:6`, whose two purge settings it does not read), with no other step.
  None below the `646d5eed` image for app, admission and `milton-finish`
  ([the floor](#the-floor)): fix forward. MCP has no target that keeps the transcript
  tools: `milton-mcp-voice-143303d` (the `143303d8` image) reads
  `voice_summaries.is_current`, which Drizzle `0021` dropped, so its `get_transcript`
  would fail on a recording's first page. MCP alone may go to
  `milton-mcp-pg19-20261215` (image
  `sha256:ef156f69c9ba0f235387bb68a6ae316b80d08114392106101671f33354d1f0e0`, main at
  `7483a444`, #290; amd64 `sha256:30b70373…`), with no schema step; it takes the three
  transcript tools away, so AIs holding them get "tool not found" until they reconnect.
  Historical targets follow; app, admission and `milton-finish` no longer use them. Do not
  route traffic back to pre-2026-12-15 revisions (`milton-*-version-7483a44` and earlier),
  which still pin the PG 18 secret versions (`env:4`/`env:2`) pointing at the frozen PG 18
  project; to roll back code while staying on PG 19, deploy the target image with the PG 19
  secret versions (`milton-app-env:5`, `milton-mcp-env:5`, `milton-admit-env:3`). Earlier
  code targets on PG 18 (historical): app
  and MCP to `milton-app-muse-c75a0a3` and `milton-mcp-muse-c75a0a3`, admit to
  `milton-admit-00037-znt`, and both jobs (`milton-e2e-daily` and `milton-finish`) to
  image `sha256:8c7cdc3f11be9b3a30ae2bb678debfdfaf3f4a7549b15bbc438dfe2965722e86` (main
  at `c75a0a3f`, #287, tagged `runtime:server-muse-c75a0a3`; amd64 `sha256:08f980ff…`),
  with no schema step. It brings back version `0.0.0` in server info. Below that, app
  and MCP to `milton-app-setup-6fb7726` and `milton-mcp-setup-6fb7726`, admit to
  `milton-admit-00036-7kf`, and both jobs to image
  `sha256:1baa9ef155a65166598de203c2946b78f374cc40401d1ab9315d54ea5e046bc4` (main at
  `6fb77268`, tagged `runtime:server-setup-6fb7726`; amd64 `sha256:a683aefb…`), with no
  schema step. It brings back the 308 on Muse's challenge path, so a repeat of Muse's
  domain check would fail. Below that, app and MCP to `milton-app-finish-7e6d7b3` and
  `milton-mcp-finish-7e6d7b3`, admit to `milton-admit-00035-gfr`, and both jobs to image
  `sha256:76b495ce4ed338df5c0345f2490c139f6782e393b81c72a6474319710891b061` (main at
  `7e6d7b3e`, tagged `runtime:server-finish-7e6d7b3`, #278; amd64 `sha256:d246aaad…`),
  with no schema step. It brings back the 146-word setup prompt, the paste ask in setup
  and the earlier empty TPS page copy. Below that, app and
  MCP to `milton-app-audit-49f5fef` and
  `milton-mcp-audit-49f5fef`, admit to `milton-admit-00034-zs8` and `milton-e2e-daily` to
  image `sha256:384aeb2340c1a15dbb655226c142d3e4b93334d8c3ce1514ed8b45fcb35e7271` (main at
  `49f5feff`, #274 and #275), with no schema step. That image has no
  `server/dist/finish.js`, so `milton-finish` is not rolled back with it: pause its
  trigger (`gcloud scheduler jobs pause milton-finish`) and expect its missed-run page
  after 45 minutes ([releases](releases.md#rollback)). It brings back a start in two
  transactions, so a start that fails between them leaves a `pending` row that blocks
  that identity's next deletion, and nothing finishes a stalled operation while the
  trigger is paused. Below that, app and MCP to `milton-app-openai-97d0128` and
  `milton-mcp-openai-97d0128`, admit to `milton-admit-00033-skf` and the job to image
  `sha256:5b2e45e3e1a0701efddf7da4fcf4f695e8c72133222a4aa160a882e3cfb8e57d` (main at
  `97d0128f`, #261 and #262), with no schema step. It brings back #274's four bugs: a
  batched save on a read-only connection answers 200 with "Tool create_memo not found",
  the three refusals say only "Invalid input", a memo's page has no billing item, and
  the memo settings pages read the whole TPS page. Below that, app and MCP to
  `milton-app-codestop-7ae3207` and `milton-mcp-codestop-7ae3207`, admit to
  `milton-admit-00032-f5d` and the job to image
  `sha256:7f13c794a0743792dfdfdd078dba02ead9bf7f48634e5f15533df4db151357f8` (main at
  `7ae3207`, #249), with no schema step. It brings back the priced refusal and the 308 on
  the challenge path, so a repeat of OpenAI's domain check would fail. `#249` is
  [the floor](#the-floor) after Drizzle `0018_drop_retired_writing` (#251) dropped the
  retired tables and columns older revisions still query (`milton-*-wave3-87e06b8` and
  below cannot serve against `0018`): below `7ae3207`, fix forward (or restore pre-`0018`
  snapshot `snap-rapid-mountain-b878mygj`, which loses writes since 2026-12-08 04:40:37Z).
  Earlier revisions
  below are retained in Cloud Run for history only: `milton-app-wave3-87e06b8`,
  `milton-mcp-wave3-87e06b8`, `milton-admit-00031-qp2` and the job to image
  `sha256:591affb9253b30b64b619fcae72e7c78665189bf91454ca5c54646a3ff16f599` (main at
  `87e06b8`), with no schema step, and it can run apart from auth's. Below that,
  `milton-app-wave2-e83974a`, `milton-mcp-wave2-e83974a`, `milton-admit-00030-7gd` and the
  job to image
  `sha256:35446ffd4a98f913d5f20797e724a94449e016002736a0fa9e907a01160993ca` (main at
  `e83974a`), with no schema step, and it can run apart from auth's. Below that,
  `milton-app-tier1-d69a991`, `milton-mcp-tier1-d69a991`, `milton-admit-00029-d5j` and the
  job to image
  `sha256:133193dfdc973a2ab268dbfeb1b41d6deaaeb9de73ecf9c7f05b71d68e54e2ed` (main at
  `d69a991`), with no schema step, and it can run apart from auth's. Below that,
  `milton-app-fresh-5129e34`, `milton-mcp-fresh-5129e34`, `milton-admit-00028-tkl` and the
  job to image
  `sha256:5118d906fad23309b65478248d5c37e6c85d3d3ab87b825fb8576d966c73003d` (main at
  `5129e34`), with no schema step (`010` is additive and backward-compatible with
  `5129e34`), and it can run apart from auth's. Below that, `milton-app-land-34fb942`, `milton-mcp-land-34fb942`, `milton-admit-00027-dwg` and the job
  to image `sha256:490495261c9e4267c012999457319e78e94be2aadd23347e7d940812f1164354` (main at
  `34fb942`), with no schema step. It only brings back the two app traps #229 fixed (the
  plain `/login` link and the freshness check left to the form post); nothing written
  differs, and it can run apart from auth's, since the app's links use routes both auth
  versions serve. Below that, `milton-app-prefs-9cf04a7`,
  `milton-mcp-prefs-9cf04a7`, `milton-admit-00026-rqk` and the job to image
  `sha256:374ed8d8929f6b7b5fa32b8e2af9ed1be2c34dc2d1d83a408e0889567d392a68` (#183,
  `9cf04a7`), with no schema step. Going below `34fb942` restores weaknesses whose fixes are
  public on main, so prefer fixing forward; it does not restore a Stripe customer #194
  deleted. Below that,
  `milton-app-started-868df1c`, `milton-mcp-started-868df1c`, `milton-admit-00025-kzr` and
  the job to image
  `sha256:685698e286c812435faf127eb6b23bacfadbf768eb33017fcfa04ccafc412d02` (#158 and #162,
  `868df1c`), with no schema step: one refusal's text only. Below that, in the
  tools-change order, `milton-app-dirprep-a6118cb`, `milton-mcp-dirprep-a6118cb`, `milton-admit-00024-rnr` and
  the job to image `sha256:e016012cb31f470a46dcf6f65a709b6f7c17118698398d704c204687f5932d52`
  (#176 and #174, `a6118cb`), with no schema step: AIs holding `started_from` get an
  invalid-input refusal on a save that sends it until they reconnect. Below that,
  `milton-*-diffgate-c018c31`, `milton-admit-00023-m57` and the job to image
  `sha256:ed44f5c53c00add5328db4a8da06ca4199355242b219d72aaf9b8a92fee8f45b` (#167,
  `c018c31`), with no schema step: served text only. Below that,
  `milton-*-billing-9b926b2`, `milton-admit-00022-fc4` and the job to image
  `sha256:56404eec54213d8ce50e024f3ec2cde1fc2a9f1d4ac3511ea354cd02f72ab148` (#165,
  `9b926b2`), with no schema step: it satisfies 0017's check, since save.ts already refused
  every request the check refuses. Below that, `milton-*-firstline-f9c7b32`,
  `milton-admit-00021-46m` and image
  `sha256:cc7eb9ca54bb546430100ad883bc2c60231a320f55ceed19d107ed350139030f` (#156 and
  #157). Below that, `milton-*-grants-62b3101`, `milton-admit-00020-b46` and image
  `sha256:d71dbee5971b08ef93f0024d1075e572fa01ad7349635db2231f76d49aa3e365` (#152,
  `62b3101`). Below that,
  `milton-*-replaces-87ed9dc`, `milton-admit-00019-25l` and image
  `sha256:14e0b206ae7f8a24fab267b71bd75a41dea172101bd9b64d1d95e73862eec51c` (#148), which
  runs on native 009 and lists each approval as its own row. Below that, `milton-*-posted-15d93cf`, `milton-admit-00018-p7z` and image
  `sha256:a5d65650f52539a1dc1f39a3dcf4ee509a64159f845c4af7aa0fe00029636e99` (#139): AIs
  holding `create_memo`'s `replaces` get an invalid-input refusal on a replace until they
  reconnect. Below that, `milton-*-reqline-7c00dc2`,
  `milton-admit-00017-dgn` and image
  `sha256:5b7d4af77607860bc9cc7c6531d06306e624525283e2574e9cc474f688854791` (#133 and #135).
  Below that,
  `milton-*-titles-a4e50a7`, `milton-admit-00016-mf8` and image
  `sha256:370e09df97c17ed790da17ededef9a6563e6c1e6ca8d988e478f72ee04b19037` (#124). Below that, `milton-*-tweaks-bab745d`, `milton-admit-00015-cwp` and image
  `sha256:cbc0e41cd1aad421937dbb9d45a72ad7dbeefb725db6e866e8243973ead11d04` (#121). The
  degraded pre-#121 (`6b7a679`) rollback target is retired; fix forward below #121.
- **Auth and its jobs:** `milton-auth-voice-646d5ee`, `milton-auth-mail` and
  `milton-auth-maint` on image
  `sha256:224d6db9bfbe4a78a9148fe54434ee663228d327b633ec3c15ceb547fa9ca3fb` (main at
  `646d5eed`, #302, tagged `runtime:auth-voice-646d5ee`, since 2026-12-17 17:57Z: the
  voice resource `https://voice.meetmilton.com`, issued only to an app on the person's
  computer, and its consent screen; amd64 `sha256:a8f65a0d…`; Node
  v26.14.0), with `milton-auth` and `milton-auth-mail` pinned to `milton-auth-env` version
  `4` (PG 19 `AUTH_DATABASE_URL` + Cloudflare Turnstile keys for `auth.meetmilton.com`,
  managed widget sitekey `0x4AAAAAAGmsO0HoM70p2OwY`) and `milton-auth-maint` pinned to
  `milton-auth-owner-url` version `2`. **Rollback:** service and both jobs together to
  `milton-auth-pg19-20261215` and image
  `sha256:b215ac5503a9710a63a0513b4430eb4a93f059f5c72d583eeafb5dcde6863aae` (main at
  `49f5feff`, tagged `runtime:auth-renewal-49f5fef`; amd64 `sha256:7df6604b…`), with no
  schema step: Mac voice tokens expire within the hour and their refreshes are refused,
  so the Mac app signs out ([releases](releases.md#the-voice-hardening-release-0020)).
  Below that, pre-2026-12-15 revisions
  (`milton-auth-renewal-49f5fef` and earlier) still pin `milton-auth-env:3` (PG 18); to
  roll back auth code on PG 19, deploy the target image with `milton-auth-env:4` and
  `milton-auth-owner-url:2`. Earlier code targets (historical):
  `milton-auth-signup-ff2ca27` and image
  `sha256:1833c086a2414f560d07a0d506d5b9831540e61f00a8765244c1cb2f4fbcd12f` (main at
  `ff2ca27b`, tagged `runtime:auth-signup-ff2ca27`; amd64 `sha256:7c5ee013…`), with no
  schema step. It brings back #276's four bugs (a sign-in ends a day after it began, the
  security page drops a renewed cookie, an expired session answers 503, and an authorize
  that cannot return shows a bare sign-in page) and #275's mail job passing with no
  argument; a session the newer code renewed stays valid on the older code until it
  expires. Below that, service and both jobs together:
  `milton-auth-consent-6cce626` and image
  `sha256:04cc98a870a60e9d9144f00acc9b2a373576a2b97aaee1f26f94fbede820a053` (main at
  `6cce6262`, tagged `runtime:auth-consent-6cce626`; amd64 `sha256:01cc6a8f…`), with no
  schema step. It brings back #272's gap: an email sign-up begun from an AI lands on
  `/verify` without its connection, the verification button leads to a bare sign-in page,
  and a dead request gets the generic refusal; step 3 of the site's `/agents.md` (#271)
  would then describe a page that is gone. Below that, service and both jobs together:
  `milton-auth-logout-f542bed` and image
  `sha256:daadc11295fcce1e6e73be2b929215973f1c73f9ef6883217b8283a66f865a81` (main at
  `f542bedd`, tagged `runtime:auth-logout-f542bed`; amd64 `sha256:727c35d6…`), with no
  schema step. It takes the address line off the consent screen and breaks ChatGPT's
  default (metadata document) connection again: the rule stores that client as `none`,
  and the old code, on its next fetch of the document, would mark it `private_key_jwt`,
  so its token calls, refreshes included, would get 400 until the newer revision is back
  (read from the code, not tried). Connections by registration, the plugin's among them,
  are unaffected. Below that, service and both
  jobs together: `milton-auth-refresh-b9f9aa1` and image
  `sha256:075073d4209198a19139c14d7da4682b79e7e80522a5438ec78502c8133179ab` (main at
  `b9f9aa1`, tagged `runtime:auth-refresh-b9f9aa1`; amd64 `sha256:f2ebbbc7…`), with no
  schema step (only reverts styled `/oauth2/end-session` HTML back to native's raw HTML).
  Below that, service and both jobs together: `milton-auth-turnstile-0ad7def` and image
  `sha256:6168139b0d74bffde8c9203b7192e33e1ebf39ab73134974137f69787cd57074` (main at
  `0ad7def`, tagged `runtime:auth-wave4-0ad7def`; amd64 `sha256:2dc2fad0…`), with no
  schema step: native `011` only adds the slide, which that code runs on unchanged, but its
  MCP sign-ins get a refresh token only when the AI asks for `offline_access`. Rollback to
  Turnstile off as well: route `milton-auth` to `milton-auth-wave4-0ad7def` (same image as
  `turnstile`) and re-pin `milton-auth-mail` to `milton-auth-env` version `2` (preserved).
  Below that, service and both jobs together: `milton-auth-wave2-e83974a` and image
  `sha256:1180aeb939d0978d06b8d338f75e78f310c0cf3c746a7b046aa4c2dcb428eaad` (main at
  `e83974a`, tagged `runtime:auth-wave2-e83974a`; amd64 `sha256:9993d3c6…`), with no schema
  step (encrypted mail envelope unchanged across Wave 4); it can run apart from the app's.
  Below that, `milton-auth-tier1-d69a991` and image
  `sha256:fef81e0f55bae77b0c2c731120ada09b940ffb2ca6bc005a17b0eed7ecc2dbca` (main at
  `d69a991`), with no schema step; it can run apart from the app's. Below that,
  `milton-auth-fresh-5129e34` and image
  `sha256:a84bef2883501c3553649ff456d2622b47532365f531f91fb2a805f9847169f0` (main at
  `5129e34`), with no schema step; it can run apart from the app's. Below that,
  `milton-auth-land-34fb942` and image
  `sha256:0380b9d88978bb34e1c28d45d499b7667e6a7c2ba461c32a63b7d988fe89baa9` (main at
  `34fb942`), with no schema step; it only brings back the header link to bare `/login`
  that #229 fixed, and can run apart from the app's. Below that,
  `milton-auth-codes-8522391` and image
  `sha256:f1dca8ee9695b0ae97def340f58ed7b0f393dd8ea9cd9eda4217203e2524ca41` (#161,
  `8522391`), with no schema step; the maintenance job's 600 s timeout can stay. It restores
  weaknesses whose fixes are public on main, so prefer fixing forward, and mail an image at
  or above `34fb942` queued in the previous 15 minutes fails on the old one. Below that,
  `milton-auth-00034-dos` and image
  `sha256:35ffb003f6a5918ced32bffd039fad9ff9315e108aa98b84c243d601efe2afbd` (#121), with no
  schema step. Below that, `milton-auth-00021-2gc` and image
  `sha256:d394050c2687a6872655b6075d1e3de9f4c2defe4a05353721dd0ea31ec0a832` (#102).
- **Voice API and worker:** `milton-voice-echo-7911dfc` (`voice.meetmilton.com`, as
  `milton-voice@`, `node server/dist/voice-api.js`, 512 MiB, concurrency 40, 60 s, 0 to 3
  instances, since 2026-12-23 17:50:45Z) and `milton-voice-worker-echo-7911dfc`
  (private, as `milton-voice-worker@`, `node server/dist/voice-worker.js`, 4 GiB, 2
  CPU, concurrency 1, 900 s, 0 to 4 instances, since 2026-12-23 17:50:39Z), both on
  `sha256:5e84efecef2b5f530e53ca645bf0ddebf0991fb2b8b164887caf0e8a35536cb0`, main at
  `7911dfcf`, #318, tagged `runtime:server-echo-7911dfc`; amd64 manifest, which Cloud
  Run shows, `sha256:fc54a0b8…`; Node v26.14.0. The API takes only a Milton
  Voice token for `https://voice.meetmilton.com` (its `VOICE_ORIGIN`): an AI's token or
  a connection key gets 401. Secrets unchanged (`milton-voice-env:1`,
  `milton-voice-worker-env:1`). Only `milton-admit@` and `milton-voice-tasks@` may
  invoke the worker (since 2026-12-18 06:42Z). Production matches
  `server/deploy/voice-runtime.json` (`bun server/scripts/voice-runtime.ts` printed
  `ok` on 2026-12-23 after both moved). The public address has answered since
  2026-12-16 13:30Z ([cloud](cloud.md#voice-services)).
  **Rollback:** the API to `milton-voice-harden-646d5ee` and the worker to
  `milton-voice-worker-quiet-5bf35f0`, the same settings and schema (words said over the
  call's sound are then dropped again); the worker's floor is
  `milton-voice-worker-harden-646d5ee` ([the floor](#the-floor)). The earlier revisions
  (`milton-voice-alerts-e7f5db8` and `milton-voice-worker-alerts-e7f5db8`,
  `*-turns-57811ce`, `*-voice-143303d`) query what Drizzle `0021` dropped. Never
  delete the worker while `voice_enabled` is true: deletion's purge calls it.
- **Site:** Vercel production deployment of main (latest site changes: `6fb77268`
  replaced `SETUP_PROMPT` and removed `AGENTS_PROMPT`, added `/agents.md` step 5 for the
  standing line on second/read-only AIs, hid the homepage slip's onboarding row, and
  aligned `/setup` and `/research`; `#271` `16a93ea0`
  added the email sign-up sentence to step 3 of `/agents.md`, which describes pages only
  `milton-auth-signup-ff2ca27` and later serve; `#254` `f9e3e9c6` added `/robots.txt`,
  `/sitemap.xml`, and published Claude directory link; same-release Turnstile PR adds the
  approved Turnstile and DNS check paragraph on `/privacy`).
  Rollback: Vercel's previous production deployment, which stops automatic publishing until
  undone ([releases](releases.md#rollback)).
- **Secrets:** app `milton-app-env` 7 / `milton-app-key` 2 (7 is 6 without
  `VOICE_WORKER_URL` and `VOICE_PURGE_SECRET`; 6 preserved for
  `milton-app-harden-646d5ee`, and 5 for older revisions), voice API `milton-voice-env` 1 / `milton-voice-key` 1, worker
  `milton-voice-worker-env` 1 / `milton-voice-worker-key` 1, MCP `milton-mcp-env` 5 /
  `milton-mcp-key` 2 and auth `milton-auth-env` 4 / `milton-auth-key` 1 (previous PG 18
  versions `app-env` 4, `mcp-env` 4, `auth-env` 3/2 preserved enabled for historical
  revisions). Admission `milton-admit-env` 4 / `milton-admit-key` 2
  (`admit.service.json`), and `milton-finish` reads the same two at the same versions, as
  `milton-admit@`; `milton-e2e-daily` `milton-e2e-account` 1; `milton-auth-maint`
  `milton-auth-owner-url` 2.
- **Schedules and settings:** `milton-e2e-daily` at `7 2,14 * * *` UTC; `milton-finish` at
  `5,20,35,50 * * * *` UTC since 2026-12-10 (one task, no retries, 600 s since
  2026-12-17, 300 s before);
  `milton-auth-maint`
  task timeout 600 s since 2026-12-05 ([cloud](cloud.md)); Turnstile **on**
  (`auth.meetmilton.com`, managed widget, sitekey `0x4AAAAAAGmsO0HoM70p2OwY`); every
  of auth, app, MCP and admission keeps one warm instance, and the two voice services
  scale to zero (Peter, 2026-12-16); `milton-voice-reap` at `*/5 * * * *` UTC;
  `store_config.voice_enabled` **true** since 2026-12-16 13:23:33Z, one-way.

## The floor

- **App, MCP, admission and `milton-e2e-daily` never roll back below #249**
  (`milton-app-codestop-7ae3207`, `milton-mcp-codestop-7ae3207`, `milton-admit-00032-f5d`,
  image `sha256:7f13c794a0743792dfdfdd078dba02ead9bf7f48634e5f15533df4db151357f8`): Drizzle
  `0018_drop_retired_writing` (#251, applied 2026-12-08 04:41Z) dropped `cover_sheets`,
  `tweaks`, `tweak_citations`, `served_reports`, `assistant_disconnects`,
  `memo_changes.{by,tweak_id}`, `memos.{rounds,report_id,served_tweak_ids}`, and
  `store_config.limits_json`, which revisions below `#249` still query or delete. Fix
  forward; going below `#249` requires restoring pre-`0018` snapshot
  `snap-rapid-mountain-b878mygj` (`before-0018-drop-retired-writing-pr251`,
  2026-12-08 04:40:37Z), which loses every write since. (Prior floor `#76` / `0013` and its
  restore point `snap-holy-cloud-b8jmn8q3` remain recorded below for historical recovery.)
- **The voice API and worker never roll back below the voice hardening release**
  (`milton-voice-harden-646d5ee`, `milton-voice-worker-harden-646d5ee`, #302): Drizzle
  `0021_voice_drop_unused` (#304, applied 2026-12-18 06:39Z) dropped
  `voice_byok_keys`, `voice_people`, `voice_stt_jobs`, twelve voice columns and
  `voice_summaries.is_current`'s versioning, which earlier voice revisions read or
  write in every account lock and stage. Fix forward; going below needs the
  pre-`0021` snapshot `snap-cold-resonance-am74xd9f`, which loses every write since.
  For the same reason MCP does not go back to `milton-mcp-voice-143303d`, whose
  `get_transcript` reads `is_current`; below it, MCP's `#249` floor is unchanged.
- **App, admission and `milton-finish` never roll back below the `646d5eed` image**
  (`milton-app-harden-646d5ee`, `milton-admit-00042-6qq`), **and admission and the job
  never lose their purge settings** (`milton-admit-env:4`). Since
  `store_config.voice_enabled` was set on 2026-12-16 13:23:33Z, code older than
  `143303d8` would erase an account without purging its call audio, and admission or
  the job without `VOICE_WORKER_URL` and `VOICE_PURGE_SECRET` refuses every deletion
  ([voice](../voice.md#deletion)). The `143303d8` app purged inside the person's
  request: `milton-app@` may no longer invoke the worker, and the worker that must
  serve cannot answer that client, so `milton-app-purge-143303d`,
  `milton-admit-00041-dj9` and the `143303d8` job image would stop every voice
  deletion. The worker stays deployed and reachable by `milton-admit@`. This sits
  above the `#249` floor, which still binds MCP and `milton-e2e-daily`.
- **Auth never rolls back below `milton-auth-00018-heq`** (#63): older auth calls the app's
  admission routes, which no revision at or above the app's floor serves.

## Schema heads

- Drizzle: `0021_voice_drop_unused`, journal 22 entries (`0000_baseline` to `0021`),
  applied 2026-12-18 06:39Z (#304): it dropped `voice_byok_keys`, `voice_people` and
  `voice_stt_jobs`, twelve voice columns and three indexes, and left one summary per
  recording (unique `(user_id, recording_id)`); every voice table was empty, so no
  row was deleted. Pre-migration snapshot below. Before it, `0020_voice_retries`
  (2026-12-17 17:45Z, #302): five `voice_recordings` columns and one
  `voice_accounts` column, one check, seven indexes, the one-row `voice_reaper` table,
  and `voice_chunks`' search index replaced by one per account (`btree_gin` 1.4,
  created by it); additive, and every voice table was empty. Before it, `0019_voice`
  (2026-12-16 12:21Z, #294): eleven empty `voice_*` tables, `store_config.voice_enabled`
  (false) and the three transcript tools in `usage_calls_tool`; additive. Before it,
  `0018_drop_retired_writing` (2026-12-08 04:41Z, #251) dropped the 5 retired legacy tables (`tweak_citations`,
  `tweaks`, `cover_sheets`, `served_reports`, `assistant_disconnects`) and 6 retired
  columns (`memo_changes.{by,tweak_id}`, `memos.{rounds,report_id,served_tweak_ids}`,
  `store_config.limits_json`), and rewrote `memos_first_draft` (without `rounds`) and
  `memo_changes_labels` (`about IS NULL OR about = 'format'`). Pre-migration snapshot below.
- Native auth ledger: 001–013 (`013-voice-drop-key-status`, 2026-12-17 17:45Z, #302:
  the voice login loses `connection_key_status` and keeps `binding_status` only).
  Before it, `012-voice-auth-grants` (2026-12-16 12:21Z, #294: the
  voice login may execute `binding_status` and `connection_key_status`, nothing else in
  `milton_guard`). Before it, `011-sliding-approval` (2026-12-09 05:02Z, #256) replaces
  `milton_guard.token_gate` so each new refresh-token row moves its approval's
  `expires_at` to `greatest(expires_at, now() + 30 days)`; checks unchanged, no data
  changed). Additive and backward-compatible with `0ad7def`; its pre-migration snapshot is
  below.
- Owner files: `000-app-owner.sql` through `020-voice-retries-roles.sql`, all applied
  (`020` on 2026-12-17 17:45Z: the voice login's grants on `0020`'s columns and
  `voice_reaper`, and its `connection_keys` grants taken back; no owner file followed
  `0021`; `018`
  and `019` on 2026-12-16 12:21Z: `milton_voice_runtime`, created NOLOGIN, the voice grants, and `milton_app.voice_purge`; `017` on 2026-12-08
  04:41Z, restating exact table and column grants on the 4 surviving memo tables). `005-app-roles.sql`, `014-memos-roles.sql`, `016-memo-evidence-roles.sql` and, since
  `0021`, `018-voice-roles.sql` name dropped tables and are never rerun. Outside the files, the owner gave
  `milton_voice_runtime` LOGIN and a password on 2026-12-16 13:17Z
  ([cloud](cloud.md#database-logins-as-operated)).

## Snapshots to keep

- `snap-weathered-lake-amzruufz` (`baseline-pg19-2026-12-15`, 2026-12-15 19:37:56Z, on
  `delicate-bar-06632826` / `br-hidden-bird-amepp9uk`): baseline manual snapshot taken on
  PostgreSQL 19 immediately before deleting the retired PG 18 project.
- `snap-wild-silence-amcg062g` (`before-0019-voice-pr294`, 2026-12-16 12:20:20Z): before
  the voice schema. A restore loses every write since, and needs code at or below
  `7483a444` only if the voice tables must be gone; the serving code runs on either.
- `snap-nameless-fog-amwm0sm9` (`before-0020-voice-hardening-pr302`, 2026-12-17
  17:44:25Z): before `0020`, owner file `020` and native `013`. A restore loses every
  write since, and the serving code needs `0020`, so it is no restore point for the
  code that serves.
- `snap-cold-resonance-am74xd9f` (`before-0021-voice-drops-20261218`, 2026-12-18
  06:38:13Z): before `0021`. A restore loses every write since; the serving code runs
  on either schema.
- Manual pre-migration snapshots on `delicate-bar-06632826` are kept until deleted;
  scheduled daily snapshots (11:00 UTC) last 14 days. Pre-PG-19 snapshots on the retired
  project `gentle-flower-39594008` were removed when that project was deleted on 2026-12-15
  ([history](../history.md)).

## Open, not yet observed

- A reply to a real verification email reaching support (#75).
- A refused sign-up, sign-in or reset form end to end (#77).
- Whether a Checkout session opened before a deletion can still complete (#71; Peter's
  sandbox test, with the billing test).
- The mail pause metric's `seconds>900` comparison, until the first throttle.
- A real sign-in, consent Allow and save from each client on the `7ae3207` server /
  `0ad7def` auth services (the daily check covers its own sign-in, key, save, read and
  forget).
- Whether clients' authorize requests still ask for `milton:read milton:write` (#217).
- A client on protocol revision 2026-07-28 showing a refusal's text (#219).
- A token with no key ID while auth's key set holds more than one key (it holds one).
- A resend of the verification email with another callback URL, in a real inbox (the
  mailed link's page and button were seen in one on 2026-12-09, [history](../history.md)).
- The login gate's 429 (30 starts a minute per network).
- The maintenance job clearing a backlog (its first run on the new image removed 0 rows).
- Whether Google's front end forwards TRACE (app and MCP answered 405, auth 403).
- #229's stale pages in a browser: a sign-in older than 5 minutes seeing "Sign in again" on
  `/assistants` and `/account/delete`, and the way back after signing in (tests and the
  integration suites cover them).
- The signed-in `/security` page's header and Connected AIs links (#229).
- A Google or GitHub sign-in round trip on the `7ae3207` server / `0ad7def` auth revisions
  (the daily check signs in with email and password).
- The unexplained hop in Peter's sign-in loop of 2026-12-05 (auth served two extra 302s and
  one 303 before a bare `/login`); #229 fixed the three traps confirmed, not that hop.
- Non-PII Stripe failure `reason` logging and `eligibility_key_mismatch` diagnostics in
  live traffic (#231).
- #272's pages a person has not yet met in a browser: the expired-request sign-in and
  sign-up pages and consent's restart page after a real 10-minute wait (a request with a
  bad signature got the sign-in one by `curl`); the "Verification link didn’t work" page
  from a real expired link (a garbage token got it by `curl`); "You’re signed out." and
  "Your password is set. Sign in to continue."; and the new-tab links clicked (their
  `target` and `rel` were read on the live page).
- An email sign-up begun from an AI other than ChatGPT, and a Google or GitHub sign-up
  begun from any AI.
- The neutral `subscription_required` text as an AI relays it (#262; no lapsed account has
  called since the release).
- The consent screen's address line for an address on the person's own computer or an
  app's own scheme, in a real client (#266; the https line was seen live with ChatGPT on
  2026-12-09, the other two in tests only).
- A client metadata document offering only `private_key_jwt` refused at authorize in
  production (#267; no known client publishes one; the integration suite covers it).
- #278 doing real work: `milton-finish` has finished one operation, a fictional voice
  account's deletion handed to it by design on 2026-12-18 ([history](../history.md));
  none has stalled since it began. A deletion or disconnect that stalls and is finished
  by the job, the `lifecycle_stalled` line and its page, a start that fails and leaves
  no row, and the new retry wording have been seen in tests only.
- #276 in a browser: a sign-in still good on its eighth day, after a use on a later day
  (the integration suite backdates a session; production has not waited); an expired
  session's sign-out page; and the restart page from a real client's unreturnable
  authorize (seen by `curl` with an unknown client).
- #274's billing item on a memo's page and the read-only batch refusal, in production
  (tests cover both; the three reworded refusals were seen live on the test account).
- OpenAI's platform and reviewers connecting by registration on
  `milton-auth-renewal-49f5fef` (it registered, signed in, got consent and listed both
  tools on `milton-auth-logout-f542bed`, with the reviewer account,
  [e2e](e2e.md#the-reviewer-account)).
- `6fb77268` onboarding on real clients: first setup on an empty account (with and without
  a mail tool) and second-AI setup via `/agents.md` step 5 (tracked in TODO #8), plus
  visual inspection of the updated empty TPS page in a browser.
- Muse's connector platform calling a tool: on 2026-12-10 its "Verify file" check of the
  #287 challenge passed, and its client document signed in as both
  [Muse reviewer accounts](e2e.md#the-muse-reviewer-accounts), got consent and a token,
  and listed both tools. After #290 the first account's sign-in check was run again and
  Muse's listing reads "Milton 1.0.0". No `get_report` or `create_memo` call from Muse
  has been seen, and its review of the listing has not happened.
- The transcript tools on a real client (#294): the daily check lists five tools, and
  hand calls with a fictional account's key returned its one recording from all three;
  no AI has called one.
- Voice with the Mac app (#295): production has seen a script upload two 53 s
  synthetic tracks and, on 2026-12-18, the app's core sign in, upload the same two
  tracks and sync the transcript into a folder, from a command-line harness
  ([history](../history.md), [mac](../mac.md#unverified)). Not seen: the app itself
  and its browser sign-in, a real call, a long call's latency (a 4-hour track and its
  windows), the monthly cap being reached, a failed transcription's retry, and the
  reap job doing real work.
- Turn splitting (#298) on real calls: one synthetic two-track call came back as nine
  alternating turns with punctuation kept. Its 300 ms and 2 s thresholds are chosen,
  not measured: cross-talk, a long monologue and a single-track recording have not
  been seen in production.
- Alerts for the voice services ([alerts](alerts.md)), applied 2026-12-16 19:39Z: the
  only voice alert so far is the missed-reap condition's false one at apply. No stage
  has failed in production, so Cloud Logging reading the worker's `voice_stage_failed`
  line into the `milton-voice-stage-failed` metric is not seen, and neither is a reap
  pass answering 503. The thresholds are chosen or copied from the other services, not
  backtested.
- The voice hardening release (#302, #303), 2026-12-17: checked on 2026-12-18 with a
  fictional account ([history](../history.md)): a sign-in for the voice resource
  (authorize, its consent screen, the token), one two-track recording through the new
  worker and its sync, a connection key refused by the voice API (401), a
  transcription under Gemini's conditional grant
  ([cloud](cloud.md#voice-services)), and the account's deletion stopping at 202 and
  finishing in `milton-finish` 24 minutes later. Not seen: an AI's OAuth token refused
  by the voice API; a token refresh; the worker's retry schedule, a pause, retention
  and a window unreadable five times; the `voice_stage_waiting` and
  `voice_stage_overdue` lines reaching their metrics; and the purge's budget and
  clean-up timings, which are chosen, not measured (the one purge seen, of two
  objects, took 0.2 s a call).
- The voice drops release (#304), 2026-12-18: seen on the changed schema, the role
  audit, the worker's reap pass (200), both transcript reads through MCP on an account
  with no recordings, the daily check and a `milton-finish` run that found nothing.
  Not seen there: a recording uploaded, transcribed, summarized and synced, a
  re-summarize, and a voice account's deletion with its purge (the integration suite
  runs each on a database with `0021`; no voice account has existed since).
