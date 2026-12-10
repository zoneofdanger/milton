/** Shared by the public setup widget, the setup page and the app's empty state.
 * It sends the AI to /agents.md, whose steps end in get_report's served setup
 * script, so the detailed flow lives in one place. */
export const SETUP_PROMPT =
  "Set up Milton for me: read https://www.meetmilton.com/agents.md and follow it (if you can't open links and Milton is already connected, call get_report).";
