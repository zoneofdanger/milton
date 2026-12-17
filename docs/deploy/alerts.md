---
name: alerts
description: Milton's production alerts as code: each policy, its threshold and reason, the release gate, and how monitoring.ts plans and applies them
type: reference
covers:
  - server/deploy/monitoring/**
  - server/scripts/monitoring.ts
---

# Alerts

Alerts are code: [server/deploy/monitoring/](../../server/deploy/monitoring/) holds one JSON
file per resource in the Monitoring and Logging APIs' own shapes (`*.metric.json`,
`*.uptime.json`, `*.policy.json`), and each policy's `documentation` says what to check first
and why each threshold is what it is. [`server/scripts/monitoring.ts`](../../server/scripts/monitoring.ts)
plans by default and changes nothing; `--apply` upserts by display name (log metrics by
name), then deletes only the ten hand-made policies it names (`milton-*-5xx-ratio`,
`-latency-p95`, `-instances`, `-errors-log` and `milton-auth-jobs-errors-log`), which stayed
live until the first apply. A second `--apply` changes nothing. It accepts a missing
`pending/` folder. It refuses any notification channel other than `milton-ops-email` (email,
Peter's address), which it looks up by display name. Apply only with Peter's go,
after review:

```sh
bun server/scripts/monitoring.ts            # plan: create/update/unchanged/delete per resource
bun server/scripts/monitoring.ts --apply    # only with Peter's go
```

Delivery was tested on 2026-11-08: a temporary always-true policy opened one alert and Peter
confirmed the one email arrived.

Two tiers. **Page** policies email `milton-ops-email` once per incident (`notificationPrompts:
[OPENED]`, no renotify; the API implements `notificationRateLimit` only for log-match
conditions, and none remain) and close 30 minutes after the condition clears. **Gate**
(`milton-release-gate`) has no channel and emails no one; the release gate in
[releases](releases.md#verify) reads it. Traffic is about 8 to 25 requests an hour, far too
low for ratios (one 5xx in five requests is 20%), so conditions count over a window.
Baselines and backtests: 7 days to 2026-11-08 06:30Z, Monitoring and Logging APIs; no page
condition would have fired except the two no-execution ones, during the real incident noted
below. The voice conditions (2026-12-16) are copied from sibling services or chosen, and not
backtested: both voice services went live hours before they were written.

| Policy (tier)                                    | Condition                                                                                                                                            | Reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `milton-uptime` (page)                           | `/health` (app, MCP, voice API) and `/api/auth/ok` (auth), every 5 min from 3 US regions, 10 s timeout; failing from ≥ 2 regions for 10 min          | One region can fail alone; two consecutive rounds rule out a dropped probe. Not backtested: the checks are new. Uptime conditions are never charged.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `milton-app`, `milton-mcp`, `milton-auth` (page) | 5xx ≥ 10 in a rolling 15 min, held 5 min                                                                                                             | 7-day worst: 6 (app, a release's 503s, 11-04), 0 (MCP), 1 (auth).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| same                                             | p95 over a rolling 5 min > 5 s, held 30 min; no data, no alert                                                                                       | 40 to 70× the median 5-min p95 (116 / 72 / 81 ms); the longest 7-day run above 5 s was 5 min. The specified 30-min window was rejected: one 7.8 s scanner request (`GET /?p=1`, app, 11-04 16:00Z) held it above 5 s for 30 min at this traffic and would have paged.                                                                                                                                                                                                                                                                                          |
| same                                             | `milton-errors` (ERROR log entries) ≥ 10 in a rolling 15 min, held 5 min                                                                             | 7-day worst: 6 (app), 3 (MCP), 3 (auth). Each 5xx is also an ERROR request-log line, and deploy errors are ERROR audit lines.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| same                                             | instances > 8 for 15 min                                                                                                                             | 7-day max 3 / 4 / 3 (one kept warm). A traffic spike, not a failure.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `milton-jobs` (page)                             | `milton-auth-mail` ≥ 5 failed executions in 15 min                                                                                                   | 1,262 succeeded and 0 failed in 7 days; one failure is retried by the next minute's run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| same                                             | `milton-auth-maint` ≥ 2 failed executions in 45 min                                                                                                  | Two consecutive 15-minute runs; 84 succeeded and 0 failed in 7 days.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| same                                             | no `milton-auth-mail` execution for 20 min                                                                                                           | Catches a broken trigger, which fails no execution. Would have fired once, 11-07 07:43Z, during the real two-hour `:run` → `un` incident.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| same                                             | no `milton-auth-maint` execution for 45 min                                                                                                          | Three missed 15-minute runs: a broken maintenance trigger, which fails no execution. 7-day longest gap otherwise 31 min. Would have fired once, 11-07 08:09Z, in the same incident. With this, deleting `milton-auth-jobs-errors-log` loses no coverage.                                                                                                                                                                                                                                                                                                       |
| `milton-auth-mail` (page)                        | ≥ 3 failed or throttled sends combined in a rolling 15 min (`milton-auth-mail-problems`)                                                             | Peter asked not to be spammed, and one blip should not page; a sustained key, sender or throttle problem crosses 3 within a quarter-hour. Baseline 2,778 passes, 0 failed, 0 throttled (11-07 to 11-09).                                                                                                                                                                                                                                                                                                                                                       |
| same                                             | ≥ 1 delivery pause over 15 min set by a 429 (`milton-auth-mail-long-pause`)                                                                          | An outage of real people's mail, not a blip, so one event pages: queued mail expires before the pause ends and later passes log nothing. Covers a quota 429, which never reaches 3.                                                                                                                                                                                                                                                                                                                                                                            |
| `milton-instance-start` (page)                   | `milton-startup-failures` ≥ 3 in a rolling 15 min, per service                                                                                       | Cloud Run system log lines `Default STARTUP TCP probe failed …` and `Container called exit(N).` (N ≠ 0); a failed start writes both. 30-day worst: 2 (auth, 11-07 08:30Z, one failed start that recovered in 8 s). Voice: same threshold, not backtested.                                                                                                                                                                                                                                                                                                      |
| `milton-e2e-daily` (page)                        | ≥ 1 failed `milton-e2e-daily` execution in 24 h                                                                                                      | Each run is a full end-to-end pass, so one failure is the signal.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| same                                             | no `milton-e2e-daily` execution for 13 h                                                                                                             | Runs are 12 hours apart, plus an hour of margin; alignment plus duration (14 h) stays inside the API's one-day absence limit.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `milton-finish` (page)                           | `milton-finish-stalled` ≥ 1 in 1 h                                                                                                                   | An account deletion or disconnect still incomplete 24 hours after it began is a privacy promise late, whatever the cause; four runs an hour show it within the hour. Not backtested: the job is new.                                                                                                                                                                                                                                                                                                                                                           |
| same                                             | ≥ 2 failed `milton-finish` executions in 45 min                                                                                                      | A failed execution means the job could not start or read the operations; one can be a transient database timeout, two of three runs is not. A failing Stripe step fails no execution.                                                                                                                                                                                                                                                                                                                                                                          |
| same                                             | no `milton-finish` execution for 45 min                                                                                                              | Three missed 15-minute runs: a broken trigger, which fails no execution, as for `milton-auth-maint`.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `milton-voice` (page)                            | as `milton-mcp` without instances: 5xx ≥ 10 in 15 min, held 5 min; p95 > 5 s, held 30 min; `milton-errors` ≥ 10 in 15 min, held 5 min                | Copied from `milton-mcp`, not backtested. Audio goes straight to Cloud Storage, so requests are short; a cold start lifts one 5-minute window, not thirty minutes of them. No instance condition: capped at 3 instances, "> 8" could never fire.                                                                                                                                                                                                                                                                                                               |
| `milton-voice-worker` (page)                     | 5xx ≥ 10 in a rolling 15 min, held 5 min                                                                                                             | A stage answers 200 for every outcome it records, its next try scheduled in the database, so a 5xx means the worker could not answer (a database or bucket outage at a try's start or end) or a failing purge or reap. One is a blip Cloud Tasks retries; 10 in 15 min is a sustained outage. Chosen.                                                                                                                                                                                                                                                          |
| same                                             | `milton-errors` ≥ 10 in a rolling 15 min, held 5 min                                                                                                 | Copied from the API services, not backtested. Each 5xx is also an ERROR request-log line, as is each `voice_stage_failed` line.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| same                                             | `milton-voice-stage-overdue` ≥ 1 in 15 min                                                                                                           | The reaper prints it for each stage due an hour or more ago with no try running. A lost enqueue or a task Cloud Tasks gave up on gets a new try under a new stage version within about 7 min, so only what stops new tasks too lasts an hour: a paused queue, a worker that answers the reaper but cannot run a stage, or a backlog the 2-dispatch cap cannot clear. It repeats every pass while the stage is stuck. It replaced a queue-depth condition (never empty for an hour), which a try scheduled for later, waiting in the queue, would trip. Chosen. |
| same                                             | `milton-voice-reap-passes` (reap requests answered 200) < 1 in every 5-min window for 30 min; a window without data counts as none                   | Six missed runs: a broken trigger or a worker that cannot start fails no request, and a failing pass answers 503 (3 in 15 min, under the 5xx threshold). A threshold, not absence, so it holds whether the log metric writes zeros or not. Chosen.                                                                                                                                                                                                                                                                                                             |
| same                                             | `milton-voice-stage-failed` ≥ 1 in 1 h                                                                                                               | At v0 volume one call that failed for good is the signal. A silent call prints no line. A retryable failure prints it only once its schedule is used, about 17.6 h after the first failure, so a low-volume outage pages that late; the waiting condition pages sooner. Chosen, not backtested.                                                                                                                                                                                                                                                                |
| same                                             | `milton-voice-stage-waiting` ≥ 2 in 2 h                                                                                                              | A waiting line means a stage entered a wait of 15 min or more: three tries in a row failed on an error that may pass, or its worker died. One is one call meeting a bad moment; two in 2 h is that call failing its next try too (the waits are 15 min, then 1 h) or a second call failing, which the failed-stage condition reports only about 17.6 h later. A try that kept new windows uses no slot and prints nothing, so a long call needing several tries never pages. Chosen, not backtested: no waiting line has been seen in production.              |
| `milton-release-gate` (gate)                     | per service or job, rolling 5 min: any 5xx; any ERROR entry; any failed `milton-auth-*` or `milton-finish` execution; any startup failure; ≥ 10 429s | Fast and loud by design; emails no one. 429 needs 10: MCP had a 48-request 429 burst on 11-07 10:55Z. The voice worker opens it outside releases by design: a failed stage prints an ERROR line.                                                                                                                                                                                                                                                                                                                                                               |

The startup signal is the log-based metric, not `run.googleapis.com/container/completed_probe_count`:
that metric did not record the one real failed start in 30 days, because the container exited
(`Error: Connection terminated due to connection timeout`) before the probe completed.
The deploy errors of 2026-11-08 01:00Z (`traffic[21].tag: must be at least 3 characters`,
`Revision 'milton-*-r3-64435ee' does not exist`) and 11-07 23:23Z (`Deadline expired`) are
ERROR audit entries on the service, so they count in `milton-errors` and open the gate.

`milton-admit` is in `milton-errors`, `milton-startup-failures`, milton-instance-start and
the release gate, but has no page policy or uptime check of its own: it has no health
route and refuses unauthenticated probes, and a failing admission is a failing sign-in,
which auth answers with 503 and milton-auth's 5xx condition pages (its documentation
points at milton-admit). No new condition, so no added cost.

The voice definitions were applied on 2026-12-16 19:39Z, with Peter's go and after an
independent review (#300). `milton-voice` and `milton-voice-worker` are in
`milton-errors`, `milton-startup-failures`, milton-instance-start and the release gate's
5xx, ERROR, startup and 429 conditions, and each has its own page policy; the API also has
an uptime check, `voice.meetmilton.com/health`. The worker has no uptime check (it is
private) and no latency condition (a stage runs for minutes by design, up to 690 s a try). The
reap metric reads the worker's request log (`httpRequest.requestUrl:"/internal/voice/reap"`,
status 200), checked on 2026-12-16 against 57 passes since 13:19Z. A reap pass in which
any step or item threw still finishes but answers 503, so a reap that keeps failing stops
the 200s and pages after 30 minutes, while one transient failure is one 5xx; Scheduler does
not retry a failed run, and a second pass would be harmless. The missed-reap condition
fired once when it was first applied: created at 19:39Z with a new metric, it opened an
alert at 19:44:08Z and closed it 26 seconds later, with passes answering 200 throughout.
The likely cause, not confirmed: the time before a new metric's first point counts as no
data, which this condition treats as no passes. Expect one such page whenever the metric is created again or
renamed, and none from an edit that keeps the metric. Passes are summed by service, so a worker release's new
revision label does not break the series. The uptime probes reach the API about every 100 seconds, so it seldom sits
at zero instances; under request-based billing an idle instance costs nothing.

**Voice worker logs.** When a stage ends failed for good (an error that is not retried,
a retryable one once its schedule is used, or the reaper failing a stage whose worker
kept dying), the worker prints
`{"severity":"ERROR","message":"voice_stage_failed","stage":"transcribe"|"summarize","reason":…}`
on stdout, `reason` being the fixed code the recording row stores (`blocked`,
`truncated`, `stalled`, `network_error` …), never an account, recording, text or
provider message ([voice](../voice.md#the-worker)). A retry, a discard and a silent call
(`no_speech`) print nothing. The log metric `milton-voice-stage-failed` counts the line.
A stage that enters a wait of 15 minutes or more for its next try prints
`{"severity":"WARNING","message":"voice_stage_waiting","stage":…,"reason":…}`. The log
metric `milton-voice-stage-waiting` counts that line, and 2 or more in 2 hours page, so
an error outlasting minutes pages within hours rather than when the schedule is used.
The reaper prints `{"severity":"WARNING","message":"voice_stage_overdue","stage":…}`
for each stage it finds due an hour or more ago with no try running; the log metric
`milton-voice-stage-overdue` counts it and any pages. A WARNING opens no release gate
and counts in no other metric. Neither WARNING line is in the worker serving now: they
ship with the release that brings the retry schedule, and until then those metrics read
nothing and their conditions cannot fire. A stage task whose body does not parse prints
`{"severity":"ERROR","message":"voice_task_invalid","stage":…}` instead: no metric of its
own reads it; it is ERROR on purpose, so it counts in `milton-errors` and opens the
release gate. A corrupt upload that passes finalize's header check (finalize parses only
the first 64 KiB) fails in decode and pages on purpose: at v0 the only client is Milton's
own Mac app, so it is an encoder or storage bug worth an email. The line ships with the
worker's next release; until then the metric reads nothing and the condition cannot fire.

**Mail job logs.** `milton-auth-mail` logs each pass as one JSON line
(`{"message":"auth_mail_pass",…}`), one line per failed or throttled send
(`{"message":"auth_mail_send","outcome":…}`) and one per pause a throttle sets
(`{"message":"auth_mail_pause","seconds":N}`). The two mail metrics count those (Peter's
thresholds, 2026-11-09). The pause metric's numeric comparison (`jsonPayload.seconds>900`) is
unverified against live entries until the first throttle. After a domain check or the
per-address cap refuses a send, milton-auth's log shows `auth_mail_skipped`
(`undeliverable_domain`) or `account_cap`.

**Maintenance job logs.** `milton-auth-maint` logs one JSON line per run,
`{"message":"auth_expiry_cleanup","removed":…,"passes":…,"elapsed_ms":…,"budget_exhausted":…,"overlapped":…}`.
`budget_exhausted: true` means the run stopped at its 240 s budget with expired rows left;
`overlapped: true` means another run held the cleanup's lock, so this one stopped at once.
Either way the run still succeeds, so no failed-execution condition sees it, and no policy
keys on it yet ([apps/auth/README.md](../../apps/auth/README.md#live-authority-admission-and-lifecycle)).

**Finish job logs.** `milton-finish` ([deletion](../deletion.md#finishing-what-stalled)) logs
one JSON line per run,
`{"message":"lifecycle_finish","found":…,"finished":…,"failed":…,"oldest_minutes":…}`, and
`{"severity":"ERROR","message":"lifecycle_stalled","count":n}` when an operation that began
more than 24 hours ago is still incomplete after the run; the log metric
`milton-finish-stalled` counts the second. A Stripe or database outage raises `failed` and
fails no execution, so it pages only once an operation is a day old. The release gate watches
its failed executions, since every server release moves its image. Apply its policy only after
the job's first passing run, so the missed-run condition has a data point
([releases](releases.md#first-release-of-the-finish-job)).

**Missed runs.** A metric-absence condition can look back at most one day in total
(alignment period plus duration; the API refuses durations over 23h30m), so the 26-hour
window a once-a-day run needed was refused. The check runs every 12 hours, and the policy
pages after 13 hours with no execution. An absence condition needs one data point after
it is created or changed: after editing it, run the job once if the last run is more than
about 12 hours old, or it fires on the stale gap. Likewise, apply a new failure condition
only after an old failure has left its window, or it emails a stale failure.

**Key renewal.** The daily check's `WARNING` line
(`jsonPayload.warning="key_expires_within_30_days"`) is there for a renewal alert if one is
wanted; none is applied.

Cost: free until no sooner than 2027-09-01, then $0.35 per non-uptime condition per month
(38 once the waiting-stage condition is applied, about $13.30; 37 before it, about
$12.95; 29, about $10.15, before the voice policies) plus $0.50
per million points. Uptime checks run about 104k times a month (about 78k before the
voice check) against a free million. Stripe's webhook-failure emails and Neon's compute alerts
are Dashboard settings, not these policies.
