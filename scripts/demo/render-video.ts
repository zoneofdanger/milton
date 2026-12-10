#!/usr/bin/env bun
/** Renders the Office Space coworker-email demo video (29.5s, 30fps H.264 MP4)
 * using headless Google Chrome via CDP and ffmpeg. Defaults to 16:9 (1920x1080)
 * at apps/site/public/milton-demo-16x9.mp4; pass --4x3 for 1440x1080, --out
 * <path> for a custom destination, or --keyframes-only <dir> to export the 5
 * scene keyframes as PNGs without running ffmpeg.
 * Docs: docs/demo.md. */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { TRIAL_DAYS } from "../../packages/theme/facts";

const REPO = resolve(import.meta.dir, "../..");
const FONTS_DIR = join(REPO, "packages/theme/public/fonts");

const args = process.argv.slice(2);
const IS_4X3 = args.includes("--4x3");
const IS_16X9 = !IS_4X3;
const KEYFRAMES_ONLY = args.includes("--keyframes-only");

function flagValue(flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  const next = args[idx + 1];
  if (!next || next.startsWith("--")) return undefined;
  return next;
}

const WIDTH = IS_16X9 ? 1920 : 1440;
const HEIGHT = 1080;
const FPS = 30;
const DURATION = 29.5;

const DEFAULT_OUT = join(
  REPO,
  "apps/site/public",
  IS_16X9 ? "milton-demo-16x9.mp4" : "milton-demo-4x3.mp4",
);
const OUT_MP4 = resolve(flagValue("--out") ?? DEFAULT_OUT);
const KEYFRAMES_DIR = resolve(
  flagValue("--keyframes-only") ?? join(tmpdir(), "milton-demo-keyframes"),
);
const KF_PREFIX = IS_16X9 ? "demo16-" : "demo43-";

function findChrome(): string {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    Bun.which("google-chrome"),
    Bun.which("chromium"),
    Bun.which("chromium-browser"),
  ].filter((p): p is string => Boolean(p));
  const hit = candidates.find((p) => existsSync(p));
  if (!hit) {
    console.error(
      "render-video: Google Chrome not found. Set CHROME_PATH or install Chrome.",
    );
    process.exit(1);
  }
  return hit;
}

function findFfmpeg(): string {
  const hit =
    process.env.FFMPEG_PATH ??
    Bun.which("ffmpeg") ??
    (existsSync("/opt/homebrew/bin/ffmpeg")
      ? "/opt/homebrew/bin/ffmpeg"
      : undefined);
  if (!hit || !existsSync(hit)) {
    console.error(
      "render-video: ffmpeg not found. Install ffmpeg or set FFMPEG_PATH.",
    );
    process.exit(1);
  }
  return hit;
}

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  @font-face {
    font-family: "Geist";
    font-weight: 100 900;
    src: url("/fonts/geist-latin-variable.woff2") format("woff2");
  }
  @font-face {
    font-family: "JetBrains Mono";
    font-weight: 400 700;
    src: url("/fonts/jetbrains-mono-regular.woff2") format("woff2");
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${WIDTH}px;
    height: ${HEIGHT}px;
    overflow: hidden;
    background: #eeeae1;
    color: #242424;
    font-family: "Geist", -apple-system, BlinkMacSystemFont, sans-serif;
    -webkit-font-smoothing: antialiased;
  }

  .progress-track {
    position: absolute;
    top: 0; left: 0;
    width: ${WIDTH}px; height: 6px;
    background: #ddd6c8;
    z-index: 50;
  }
  .progress-fill {
    height: 100%;
    width: 0%;
    background: #242424;
  }

  .scene {
    position: absolute;
    inset: 0;
    opacity: 0;
    pointer-events: none;
  }
  .scene.active {
    opacity: 1;
  }

  /* ---- PAPER CARD SCENES (INTRO / OUTRO) ---- */
  .card-scene {
    padding: 64px 72px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #eeeae1;
  }
  .paper-sheet {
    position: relative;
    width: 100%;
    height: 100%;
    background: #faf7ef;
    border: 2px solid #242424;
    box-shadow: 0 22px 60px rgba(36, 36, 36, 0.10);
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    overflow: hidden;
  }
  .sheet-bar {
    background: #e3d1a8;
    border-bottom: 2px solid #242424;
    padding: 18px 40px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: "JetBrains Mono", monospace;
    font-size: 20px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 12px;
    font-weight: 700;
  }
  .sheet-body {
    padding: 52px 64px;
    flex: 1;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 26px;
  }
  .eyebrow {
    font-family: "JetBrains Mono", monospace;
    font-size: 21px;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: #625f58;
  }
  .hero-title {
    font-size: 86px;
    line-height: 1.03;
    letter-spacing: -0.045em;
    font-weight: 750;
    color: #242424;
  }
  .hero-sub {
    font-size: 32px;
    line-height: 1.35;
    color: #4d4a44;
    max-width: 980px;
  }
  .card-footer {
    border-top: 1px solid #bcb5a8;
    padding: 24px 64px;
    display: flex;
    flex-wrap: nowrap;
    gap: 0 22px;
    align-items: center;
    font-family: "JetBrains Mono", monospace;
    font-size: 19px;
    color: #242424;
    background: #f5f0e4;
    white-space: nowrap;
  }
  .card-footer span { display: inline-flex; align-items: center; }
  .card-footer span:not(:last-child)::after {
    content: "·";
    color: #80786b;
    margin-left: 22px;
  }
  .stamp {
    position: absolute;
    right: 64px;
    bottom: 138px;
    padding: 12px 28px;
    border: 3px solid #a33a2a;
    outline: 1.5px solid #a33a2a;
    outline-offset: 5px;
    color: #a33a2a;
    opacity: 0.58;
    transform: rotate(-7deg);
    font-family: "JetBrains Mono", monospace;
    font-size: 32px;
    letter-spacing: 0.2em;
    text-transform: uppercase;
  }

  /* ---- COMPARISON SCENES (BILL & PETER) ---- */
  .compare-scene {
    padding: 38px 48px 30px;
    display: flex;
    flex-direction: column;
    gap: 20px;
    background: #eeeae1;
  }
  .top-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .persona-pill {
    display: inline-flex;
    align-items: center;
    gap: 12px;
    padding: 8px 18px;
    border: 2px solid #242424;
    background: #e3d1a8;
    font-family: "JetBrains Mono", monospace;
    font-size: 18px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .persona-pill.blue {
    background: #1f4e8c;
    border-color: #1f4e8c;
    color: #faf7ef;
  }
  .site-tag {
    font-family: "JetBrains Mono", monospace;
    font-size: 18px;
    color: #625f58;
  }
  .prompt-strip {
    background: #faf7ef;
    border: 1.5px solid #242424;
    padding: 16px 24px;
    display: flex;
    align-items: baseline;
    gap: 16px;
  }
  .prompt-label {
    font-family: "JetBrains Mono", monospace;
    font-size: 16px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: #625f58;
    flex: none;
  }
  .prompt-text {
    font-size: 27px;
    font-weight: 650;
    letter-spacing: -0.02em;
    color: #242424;
  }
  .columns {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 24px;
  }
  .email-card {
    background: #faf7ef;
    border: 2px solid #bcb5a8;
    box-shadow: 0 14px 36px rgba(36, 36, 36, 0.07);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    transform: translateY(0px);
    transition: none;
  }
  .email-card.milton {
    border-color: #242424;
    box-shadow: 0 18px 44px rgba(36, 36, 36, 0.14);
  }
  .email-head {
    padding: 14px 24px;
    border-bottom: 1.5px solid #bcb5a8;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: "JetBrains Mono", monospace;
    font-size: 17px;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    background: #f2ede2;
    color: #625f58;
  }
  .email-card.milton .email-head {
    background: #242424;
    border-bottom-color: #242424;
    color: #faf7ef;
  }
  .word-badge {
    font-size: 15px;
    padding: 3px 10px;
    border: 1px solid currentColor;
  }
  .email-meta {
    padding: 14px 24px 12px;
    border-bottom: 1px dashed #ccc5b6;
    font-family: "JetBrains Mono", monospace;
    font-size: 16px;
    color: #625f58;
    line-height: 1.45;
  }
  .email-meta strong { color: #242424; font-weight: 600; }
  .email-body {
    padding: 20px 26px;
    flex: 1;
    font-size: 22px;
    line-height: 1.46;
    color: #242424;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .email-body.compact {
    font-size: 20.5px;
    line-height: 1.42;
    gap: 12px;
  }
  .email-body ul {
    padding-left: 24px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .hl-bad {
    background: rgba(163, 58, 42, 0.16);
    color: #8c2a1c;
    padding: 1px 4px;
    border-bottom: 2px solid #a33a2a;
  }
  .hl-good {
    background: #e3d1a8;
    color: #1a1a1a;
    padding: 1px 5px;
    font-weight: 600;
  }
  .hl-blue {
    background: rgba(31, 78, 140, 0.14);
    color: #153969;
    padding: 1px 5px;
    font-weight: 600;
  }
  .diff-strip {
    background: #242424;
    color: #faf7ef;
    padding: 14px 24px;
    font-family: "JetBrains Mono", monospace;
    font-size: 18px;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .diff-strip .k { color: #e3d1a8; font-weight: 700; margin-right: 12px; }
  .foot-note {
    display: flex;
    justify-content: space-between;
    font-family: "JetBrains Mono", monospace;
    font-size: 15px;
    color: #625f58;
  }

  /* ---- HOW IT WORKS (CODE DIFF TWEAKS) SCENE ---- */
  .mech-scene {
    padding: 44px 56px 34px;
    display: flex;
    flex-direction: column;
    gap: 22px;
    background: #eeeae1;
  }
  .mech-title {
    font-size: 46px;
    line-height: 1.1;
    letter-spacing: -0.035em;
    font-weight: 750;
  }
  .tps-sheet {
    flex: 1;
    background: #faf7ef;
    border: 2px solid #242424;
    box-shadow: 0 20px 50px rgba(36, 36, 36, 0.10);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .tps-subbar {
    padding: 14px 36px;
    border-bottom: 1px solid #bcb5a8;
    background: #f5f0e4;
    display: flex;
    justify-content: space-between;
    font-family: "JetBrains Mono", monospace;
    font-size: 17px;
    color: #625f58;
  }
  .tweaks-list {
    flex: 1;
    padding: 26px 40px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 22px;
  }
  .tweak-row {
    border: 1.5px solid #d5cebf;
    background: #fffdf7;
    padding: 20px 26px;
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    gap: 22px;
  }
  .tweak-del {
    font-size: 22px;
    line-height: 1.35;
    color: #8c2a1c;
    background: rgba(163, 58, 42, 0.10);
    padding: 10px 14px;
    text-decoration: line-through;
    border-left: 4px solid #a33a2a;
  }
  .tweak-arrow {
    font-family: "JetBrains Mono", monospace;
    font-size: 28px;
    font-weight: 700;
    color: #242424;
  }
  .tweak-add {
    font-size: 22px;
    line-height: 1.35;
    color: #1a1a1a;
    background: #efe5cc;
    padding: 10px 14px;
    font-weight: 600;
    border-left: 4px solid #242424;
  }
  .tps-bottom {
    border-top: 1.5px solid #242424;
    padding: 18px 36px;
    background: #242424;
    color: #faf7ef;
    font-family: "JetBrains Mono", monospace;
    font-size: 19px;
    display: flex;
    justify-content: space-between;
  }
  .tps-bottom .gold { color: #e3d1a8; }

  /* ---- 16:9 (1920x1080) WIDESCREEN OVERRIDES ---- */
  body.wide .card-scene { padding: 64px 110px; }
  body.wide .sheet-bar { padding: 20px 52px; font-size: 22px; }
  body.wide .sheet-body { padding: 56px 92px; gap: 30px; }
  body.wide .eyebrow { font-size: 23px; }
  body.wide .hero-title { font-size: 102px; }
  body.wide .hero-sub { font-size: 34px; max-width: 1500px; }
  body.wide .card-footer { padding: 26px 92px; font-size: 22px; gap: 0 28px; }
  body.wide .card-footer span:not(:last-child)::after { margin-left: 28px; }
  body.wide .stamp { right: 92px; bottom: 148px; font-size: 38px; padding: 14px 34px; }

  body.wide .compare-scene { padding: 36px 72px 28px; gap: 20px; }
  body.wide .persona-pill { font-size: 20px; padding: 9px 22px; }
  body.wide .site-tag { font-size: 20px; }
  body.wide .prompt-strip { padding: 16px 30px; gap: 20px; }
  body.wide .prompt-label { font-size: 18px; }
  body.wide .prompt-text { font-size: 30px; }
  body.wide .columns { gap: 32px; }
  body.wide .email-head { padding: 15px 32px; font-size: 19px; }
  body.wide .word-badge { font-size: 17px; padding: 4px 12px; }
  body.wide .email-meta { padding: 15px 32px 13px; font-size: 18px; }
  body.wide .email-body { padding: 24px 34px; font-size: 25px; line-height: 1.48; gap: 16px; }
  body.wide .email-body.compact { font-size: 23.5px; line-height: 1.44; gap: 14px; }
  body.wide .diff-strip { padding: 16px 30px; font-size: 21px; }
  body.wide .foot-note { font-size: 17px; }

  body.wide .mech-scene { padding: 42px 88px 34px; gap: 22px; }
  body.wide .mech-title { font-size: 54px; }
  body.wide .tps-subbar { padding: 15px 52px; font-size: 19px; }
  body.wide .tweaks-list { padding: 28px 52px; gap: 24px; }
  body.wide .tweak-row { padding: 22px 32px; gap: 28px; }
  body.wide .tweak-del, body.wide .tweak-add { font-size: 26px; padding: 14px 18px; }
  body.wide .tweak-arrow { font-size: 32px; }
  body.wide .tps-bottom { padding: 20px 52px; font-size: 21px; }
</style>
</head>
<body class="${IS_16X9 ? "wide" : ""}">
  <div class="progress-track"><div class="progress-fill" id="progress"></div></div>

  <!-- SCENE 0: INTRO CARD (0.0 - 2.6s) -->
  <section class="scene card-scene" id="scene-intro">
    <div class="paper-sheet">
      <div class="sheet-bar">
        <span class="brand">
          <svg width="26" height="22" viewBox="0 0 26 22" fill="none"><path d="M2 5.5C2 4.4 2.9 3.5 4 3.5H10L12.2 6H22C23.1 6 24 6.9 24 8V18.5C24 19.6 23.1 20.5 22 20.5H4C2.9 20.5 2 19.6 2 18.5V5.5Z" stroke="#242424" stroke-width="2" fill="#FAF7EF"/></svg>
          MILTON
        </span>
        <span>INTEROFFICE MEMO · TPS REPORT</span>
      </div>
      <div class="sheet-body">
        <div class="eyebrow">OPEN-SOURCE MCP SERVER</div>
        <div class="hero-title">Stop sounding like AI.<br/>Even if you're Bill.</div>
        <div class="hero-sub">Same prompt. Same facts. Watch plain AI vs. your AI with Milton on coworker emails.</div>
      </div>
      <div class="stamp">URGENT</div>
      <div class="card-footer">
        <span>meetmilton.com</span>
        <span>MIT-licensed</span>
        <span>Works in Claude, ChatGPT, Gemini &amp; more</span>
      </div>
    </div>
  </section>

  <!-- SCENE 1: BILL LUMBERGH (MANAGER) EMAIL COMPARISON (2.6 - 12.2s) -->
  <section class="scene compare-scene" id="scene-bill">
    <div class="top-row">
      <span class="persona-pill">COWORKER #1 · BILL LUMBERGH (MANAGER)</span>
      <span class="site-tag">5 past emails on file · no style guide</span>
    </div>
    <div class="prompt-strip">
      <span class="prompt-label">PROMPT</span>
      <span class="prompt-text" id="bill-prompt"></span>
    </div>
    <div class="columns">
      <div class="email-card" id="bill-plain">
        <div class="email-head">
          <span>Plain AI (no Milton)</span>
          <span class="word-badge">69 words</span>
        </div>
        <div class="email-meta">
          <div><strong>To:</strong> Michael Bolton, analyst</div>
          <div><strong>Subject:</strong> Q3 Vendor Spend Summary – Due Thursday</div>
        </div>
        <div class="email-body">
          <p>Hi Michael,</p>
          <p><span id="b-bad-1">Could you please prepare</span> the Q3 vendor spend summary <span id="b-bad-2">— including a breakdown of spending by department?</span></p>
          <p>I'll be reviewing the summary with my director on Friday at 10:00 AM <span id="b-bad-3">— so I'll need it by Thursday, to allow time for my review.</span></p>
          <p>Please upload the completed summary to the team's shared folder once it's ready.</p>
          <p><span id="b-bad-4">Thanks for your help.<br/>Best, Bill</span></p>
        </div>
      </div>

      <div class="email-card milton" id="bill-milton">
        <div class="email-head">
          <span>With Milton (first draft)</span>
          <span class="word-badge">56 words</span>
        </div>
        <div class="email-meta">
          <div><strong>To:</strong> Michael Bolton, analyst</div>
          <div><strong>Subject:</strong> Q3 Vendor Spend Summary – Needed by Thursday</div>
        </div>
        <div class="email-body">
          <p>Hi Michael,</p>
          <p><span id="b-good-1">Yeahhh, so I'm going to need</span> that Q3 vendor spend summary, with the breakdown by department, by Thursday, November 12.</p>
          <p>I've got a review with my director on Friday the 13th at 10, so <span id="b-good-2">if you could just make sure it's in the team's shared folder by Thursday, that'd be great.</span></p>
          <p><span id="b-good-3">Mmkay?</span></p>
          <p><span id="b-good-4">Thanks,<br/>Bill</span></p>
        </div>
      </div>
    </div>
    <div class="diff-strip" id="bill-diff">
      <span><span class="k">WHAT CHANGED</span>"Could you please…" → "Yeahhh, so I'm…" · cut em dashes · Best, Bill → Thanks, Bill</span>
      <span>69 → 56 words</span>
    </div>
    <div class="foot-note">
      <span>Fictional coworkers · real model outputs (names &amp; plain em dashes adjusted for demo)</span>
      <span>meetmilton.com</span>
    </div>
  </section>

  <!-- SCENE 2: HOW MILTON WORKS — CODE DIFF TWEAKS (12.2 - 18.2s) -->
  <section class="scene mech-scene" id="scene-mech">
    <div class="top-row">
      <span class="persona-pill">HOW IT WORKS · NO STYLE GUIDES · NO LLM SUMMARIES</span>
      <span class="site-tag">MCP tools: get_report · create_memo</span>
    </div>
    <div class="mech-title">You edit an AI draft. Plain code keeps the diff.</div>
    <div class="tps-sheet">
      <div class="sheet-bar">
        <span class="brand">TPS REPORT · BILL LUMBERGH'S MEMO TWEAKS</span>
        <span>EXACT CODE DIFF</span>
      </div>
      <div class="tps-subbar">
        <span>Memo: Team update on new expense system</span>
        <span>Never rewrites your words · never reads your inbox</span>
      </div>
      <div class="tweaks-list">
        <div class="tweak-row" id="tw-1">
          <div class="tweak-del">I wanted to give you a quick update on our new expense system — Ledgerline —</div>
          <div class="tweak-arrow">→</div>
          <div class="tweak-add">Yeahhh, so we're going to be moving over to a new expense system called Ledgerline</div>
        </div>
        <div class="tweak-row" id="tw-2">
          <div class="tweak-del">Thanks for your cooperation as we make this transition!</div>
          <div class="tweak-arrow">→</div>
          <div class="tweak-add">if you could just keep an eye out for those, that'd be great.</div>
        </div>
        <div class="tweak-row" id="tw-3">
          <div class="tweak-del">Best regards, Bill</div>
          <div class="tweak-arrow">→</div>
          <div class="tweak-add">mmkay? Thanks, Bill</div>
        </div>
      </div>
      <div class="tps-bottom">
        <span><span class="gold">NEXT DRAFT:</span> Your AI reads your closest finals + tweaks first</span>
        <span>Fixes carry across AIs</span>
      </div>
    </div>
  </section>

  <!-- SCENE 3: PETER GIBBONS (ENGINEER) EMAIL COMPARISON (18.2 - 26.0s) -->
  <section class="scene compare-scene" id="scene-peter">
    <div class="top-row">
      <span class="persona-pill blue">COWORKER #2 · PETER GIBBONS (ENGINEER)</span>
      <span class="site-tag">Blunt, minimal · no pleasantries · signs "—P"</span>
    </div>
    <div class="prompt-strip">
      <span class="prompt-label">PROMPT</span>
      <span class="prompt-text" id="peter-prompt"></span>
    </div>
    <div class="columns">
      <div class="email-card" id="peter-plain">
        <div class="email-head">
          <span>Plain AI (no Milton)</span>
          <span class="word-badge">92 words</span>
        </div>
        <div class="email-meta">
          <div><strong>To:</strong> Tom Smykowski, product manager</div>
          <div><strong>Subject:</strong> Checkout Release — Decision Needed</div>
        </div>
        <div class="email-body compact">
          <p><span id="p-bad-1">Hi Tom,</span></p>
          <p><span id="p-bad-2">As we get ready for the upcoming checkout release,</span> I need two things from you to finalize the implementation:</p>
          <ul>
            <li><strong>Final error message copy</strong> — Can you send me the approved wording for the new checkout page?</li>
            <li><strong>Save card checkbox</strong> — Can you confirm whether it should be checked by default?</li>
          </ul>
          <p>Could you please send both by Wednesday? The release branch is being cut Thursday morning <span id="p-bad-3">— so I need these finalized before then.</span></p>
          <p><span id="p-bad-4">Thanks for your help!<br/>Peter</span></p>
        </div>
      </div>

      <div class="email-card milton" id="peter-milton">
        <div class="email-head">
          <span>With Milton (first draft)</span>
          <span class="word-badge">43 words</span>
        </div>
        <div class="email-meta">
          <div><strong>To:</strong> Tom Smykowski, product manager</div>
          <div><strong>Subject:</strong> Checkout — copy and save card default</div>
        </div>
        <div class="email-body compact">
          <p><span id="p-good-1">Tom, need two things before the checkout release:</span></p>
          <ul>
            <li>Final wording for the error messages on the new checkout page.</li>
            <li>Decision on whether the "save card" checkbox is checked by default.</li>
          </ul>
          <p><span id="p-good-2">Need both by Wednesday, Nov 11. Release branch gets cut Thursday morning.</span></p>
          <p><span id="p-good-3">—P</span></p>
        </div>
      </div>
    </div>
    <div class="diff-strip" id="peter-diff">
      <span><span class="k">WHAT CHANGED</span>cut "Hi Tom," &amp; "Thanks for your help!" · half the length · signs "—P"</span>
      <span>92 → 43 words</span>
    </div>
    <div class="foot-note">
      <span>Fictional coworkers · real model outputs (names adjusted) · drafts sound like you in a handful of memos</span>
      <span>meetmilton.com</span>
    </div>
  </section>

  <!-- SCENE 4: OUTRO CARD (26.0 - 29.5s) -->
  <section class="scene card-scene" id="scene-outro">
    <div class="paper-sheet">
      <div class="sheet-bar">
        <span class="brand">
          <svg width="26" height="22" viewBox="0 0 26 22" fill="none"><path d="M2 5.5C2 4.4 2.9 3.5 4 3.5H10L12.2 6H22C23.1 6 24 6.9 24 8V18.5C24 19.6 23.1 20.5 22 20.5H4C2.9 20.5 2 19.6 2 18.5V5.5Z" stroke="#242424" stroke-width="2" fill="#FAF7EF"/></svg>
          MILTON
        </span>
        <span>DID YOU GET THE MEMO?</span>
      </div>
      <div class="sheet-body">
        <div class="eyebrow">MILTON · OPEN-SOURCE MCP SERVER</div>
        <div class="hero-title">Stop sounding like AI.<br/>Keep your own voice.</div>
        <div class="hero-sub">Connects to Claude, ChatGPT, Gemini, and more. Self-host free (MIT) or try hosted.</div>
      </div>
      <div class="stamp">FILED</div>
      <div class="card-footer">
        <span>meetmilton.com</span>
        <span>github.com/zoneofdanger/milton (MIT)</span>
        <span>${TRIAL_DAYS}-day free trial, no card</span>
      </div>
    </div>
  </section>

  <script>
    const BILL_PROMPT = '"Ask Michael for the Q3 vendor spend summary before my Friday review."';
    const PETER_PROMPT = '"Ask Tom for checkout error copy and the save-card default before Thursday\\u2019s cut."';

    const clamp01 = (v) => Math.max(0, Math.min(1, v));
    const easeOut = (x) => 1 - Math.pow(1 - clamp01(x), 3);

    function revealEl(id, p, dy = 18) {
      const el = document.getElementById(id);
      const e = easeOut(p);
      el.style.opacity = String(e);
      el.style.transform = "translateY(" + ((1 - e) * dy).toFixed(2) + "px)";
    }

    function setClass(id, cls, on) {
      document.getElementById(id).className = on ? cls : "";
    }

    window.__ready = document.fonts.ready.then(() => true);

    window.setTime = (t) => {
      document.getElementById("progress").style.width = (clamp01(t / ${DURATION}) * 100).toFixed(3) + "%";
      const ids = ["scene-intro", "scene-bill", "scene-mech", "scene-peter", "scene-outro"];
      let active = 0;
      if (t >= 2.6 && t < 12.2) active = 1;
      else if (t >= 12.2 && t < 18.2) active = 2;
      else if (t >= 18.2 && t < 26.0) active = 3;
      else if (t >= 26.0) active = 4;

      ids.forEach((id, i) => {
        document.getElementById(id).classList.toggle("active", i === active);
      });

      if (active === 1) {
        const s = t - 2.6;
        const typed = Math.floor(clamp01(s / 1.1) * BILL_PROMPT.length);
        document.getElementById("bill-prompt").textContent = BILL_PROMPT.slice(0, typed);
        revealEl("bill-plain", (s - 0.8) / 0.45, 22);
        ["b-bad-1", "b-bad-2", "b-bad-3", "b-bad-4"].forEach((id, idx) =>
          setClass(id, "hl-bad", s >= 2.1 + idx * 0.25)
        );
        revealEl("bill-milton", (s - 3.6) / 0.45, 22);
        ["b-good-1", "b-good-2", "b-good-3", "b-good-4"].forEach((id, idx) =>
          setClass(id, "hl-good", s >= 4.4 + idx * 0.35)
        );
        revealEl("bill-diff", (s - 6.0) / 0.4, 12);
      } else if (active === 2) {
        const s = t - 12.2;
        revealEl("tw-1", (s - 0.3) / 0.4, 18);
        revealEl("tw-2", (s - 1.3) / 0.4, 18);
        revealEl("tw-3", (s - 2.3) / 0.4, 18);
      } else if (active === 3) {
        const s = t - 18.2;
        const typed = Math.floor(clamp01(s / 1.0) * PETER_PROMPT.length);
        document.getElementById("peter-prompt").textContent = PETER_PROMPT.slice(0, typed);
        revealEl("peter-plain", (s - 0.7) / 0.4, 22);
        ["p-bad-1", "p-bad-2", "p-bad-3", "p-bad-4"].forEach((id, idx) =>
          setClass(id, "hl-bad", s >= 1.6 + idx * 0.2)
        );
        revealEl("peter-milton", (s - 2.8) / 0.4, 22);
        ["p-good-1", "p-good-2", "p-good-3"].forEach((id, idx) =>
          setClass(id, "hl-blue", s >= 3.5 + idx * 0.35)
        );
        revealEl("peter-diff", (s - 4.8) / 0.4, 12);
      }
      return true;
    };
  </script>
</body>
</html>`;

const chromePath = findChrome();
const ffmpegPath = KEYFRAMES_ONLY ? "" : findFfmpeg();

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const pathname = new URL(req.url).pathname;
    if (pathname === "/") {
      return new Response(HTML, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (pathname.startsWith("/fonts/")) {
      const name = pathname.slice("/fonts/".length);
      if (name.includes("/") || name.includes("..")) {
        return new Response("bad path", { status: 400 });
      }
      return new Response(Bun.file(join(FONTS_DIR, name)), {
        headers: { "content-type": "font/woff2" },
      });
    }
    return new Response("not found", { status: 404 });
  },
});

const userDataDir = mkdtempSync(join(tmpdir(), "milton-demo-chrome-"));
const chrome = spawn(
  chromePath,
  [
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--hide-scrollbars",
    `--window-size=${WIDTH},${HEIGHT}`,
    "--force-device-scale-factor=1",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    `http://127.0.0.1:${server.port}/`,
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);

async function getWsUrl(): Promise<string> {
  return await new Promise((resolveUrl, reject) => {
    let buf = "";
    const timer = setTimeout(
      () => reject(new Error(`Chrome DevTools timeout: ${buf}`)),
      15000,
    );
    chrome.stderr.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const match = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolveUrl(match[1]!);
      }
    });
    chrome.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${buf}`));
    });
  });
}

type CdpResponse = {
  id?: number;
  result?: Record<string, unknown>;
  error?: unknown;
};

class CDP {
  ws: WebSocket;
  nextId = 1;
  pending = new Map<
    number,
    {
      resolve: (v: Record<string, unknown>) => void;
      reject: (e: Error) => void;
    }
  >();

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as CdpResponse;
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
        else entry.resolve(msg.result ?? {});
      }
    };
  }

  async open(): Promise<void> {
    await new Promise<void>((res, rej) => {
      this.ws.onopen = () => res();
      this.ws.onerror = () => rej(new Error("CDP WebSocket open failed"));
    });
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        }),
      );
    });
  }

  close(): void {
    this.ws.close();
  }
}

try {
  const browserWs = await getWsUrl();
  const cdp = new CDP(browserWs);
  await cdp.open();

  const targetsRes = await cdp.send("Target.getTargets");
  const targetInfos = targetsRes.targetInfos as Array<{
    type: string;
    targetId: string;
  }>;
  const pageTarget = targetInfos.find((t) => t.type === "page");
  if (!pageTarget) throw new Error("No Chrome page target found");

  const attachRes = await cdp.send("Target.attachToTarget", {
    targetId: pageTarget.targetId,
    flatten: true,
  });
  const sessionId = attachRes.sessionId as string;

  await cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );

  for (let i = 0; i < 60; i++) {
    const ready = await cdp.send(
      "Runtime.evaluate",
      { expression: "window.__ready", awaitPromise: true, returnByValue: true },
      sessionId,
    );
    const val = (ready.result as { value?: unknown } | undefined)?.value;
    if (val === true) break;
    await Bun.sleep(150);
  }

  async function captureAt(t: number): Promise<Buffer> {
    await cdp.send(
      "Runtime.evaluate",
      {
        expression: `(async () => { window.setTime(${t.toFixed(4)}); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); return true; })()`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    const shot = await cdp.send(
      "Page.captureScreenshot",
      { format: "png", fromSurface: true },
      sessionId,
    );
    return Buffer.from(shot.data as string, "base64");
  }

  const keyframeTimes: Array<[string, number]> = [
    [`${KF_PREFIX}01-intro.png`, 1.0],
    [`${KF_PREFIX}02-bill.png`, 10.5],
    [`${KF_PREFIX}03-mech.png`, 16.5],
    [`${KF_PREFIX}04-peter.png`, 24.5],
    [`${KF_PREFIX}05-outro.png`, 28.0],
  ];

  if (KEYFRAMES_ONLY) {
    mkdirSync(KEYFRAMES_DIR, { recursive: true });
    for (const [name, t] of keyframeTimes) {
      const png = await captureAt(t);
      const outPath = join(KEYFRAMES_DIR, name);
      writeFileSync(outPath, png);
      console.log("saved", outPath, png.length, "bytes");
    }
  } else {
    mkdirSync(dirname(OUT_MP4), { recursive: true });
    const totalFrames = Math.round(DURATION * FPS);
    const ff = spawn(
      ffmpegPath,
      [
        "-y",
        "-framerate",
        String(FPS),
        "-f",
        "image2pipe",
        "-vcodec",
        "png",
        "-i",
        "-",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "17",
        "-preset",
        "medium",
        "-movflags",
        "+faststart",
        OUT_MP4,
      ],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
    let ffErr = "";
    ff.stderr.on("data", (d: Buffer) => {
      ffErr += d.toString();
    });
    const startMs = Date.now();
    for (let f = 0; f < totalFrames; f++) {
      const png = await captureAt(f / FPS);
      if (!ff.stdin.write(png)) {
        await new Promise<void>((res) => ff.stdin.once("drain", res));
      }
      if ((f + 1) % 150 === 0 || f + 1 === totalFrames) {
        const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
        console.log(`frame ${f + 1}/${totalFrames} (${elapsed}s)`);
      }
    }
    ff.stdin.end();
    const exitCode = await new Promise<number>((res) =>
      ff.on("close", (code) => res(code ?? 1)),
    );
    if (exitCode !== 0) {
      throw new Error(`ffmpeg failed (${exitCode}): ${ffErr.slice(-800)}`);
    }
    console.log("DONE:", OUT_MP4);
  }
  cdp.close();
} finally {
  chrome.kill("SIGTERM");
  server.stop();
  rmSync(userDataDir, { recursive: true, force: true });
}
