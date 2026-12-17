import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { stubStore } from "../scripts/check-mcp";
import { createMiltonServer } from "../src/mcp";

// Characters per served tool description, read and kept by every assistant at
// connect. Each budget is the size on 2026-11-12 (memos and tweaks only) plus
// 10-15% headroom, so growth beyond that is a deliberate edit here, made with
// the description change. No description may reach 1,900. Raised on 2026-11-17
// for create_memo's replaces sentence (Peter's wording, 1,712 served), and on
// 2026-11-18 for started_from under the starting-text spec (1,851 served), to
// the smallest multiples of 50 that fit. The read-write total raised on
// 2026-11-19 for get_report's "never changes their memos" (Peter's wording for
// the Claude directory, 2,610 served before started_from). The three
// transcript tools (docs/voice.md) have 280 each, the cap Milton Voice's spec
// set, and raised both totals on 2026-12-15; the read-write total again on
// 2026-12-16 for list_transcripts' warning that titles come from calls.
const TRANSCRIPT_TOOLS = {
  list_transcripts: 280,
  search_transcripts: 280,
  get_transcript: 280,
};
const BUDGETS: Record<
  "readWrite" | "readOnly",
  { tools: Record<string, number>; total: number }
> = {
  readWrite: {
    tools: { get_report: 900, create_memo: 1900, ...TRANSCRIPT_TOOLS },
    total: 3500, // 3,462 served
  },
  readOnly: {
    tools: { get_report: 620, ...TRANSCRIPT_TOOLS },
    total: 1350, // 1,337 served
  },
};

test("each served tool description, and all of them together, stays within its budget", async () => {
  for (const [mode, budget] of Object.entries(BUDGETS)) {
    const server = createMiltonServer(stubStore(), () => {}, {
      readOnly: mode === "readOnly",
    });
    const client = new Client({ name: "budget", version: "0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const tools = (await client.listTools()).tools;
      // One word for each thing (docs/memos.md): never the retired names.
      for (const tool of tools)
        expect(tool.description).not.toMatch(
          /\b(assistants?|samples?|trails?|lessons?|rules?)\b/i,
        );
      for (const tool of tools)
        expect(tool.description?.length ?? 0).toBeLessThan(1900);
      // A read writes a usage row, never the person's memos (Peter, 2026-11-19).
      expect(
        tools.find((tool) => tool.name === "get_report")?.description,
      ).toEndWith("No model call; never changes their memos.");
      const sizes = Object.fromEntries(
        tools.map((tool) => [tool.name, tool.description?.length ?? 0]),
      );
      const over = Object.entries(sizes).flatMap(([name, size]) => {
        const limit = budget.tools[name];
        return limit === undefined || size > limit
          ? [
              `${mode} ${name}: ${size} characters, budget ${limit ?? "none"} (server/test/served-budget.test.ts); shorten it or raise the budget deliberately`,
            ]
          : [];
      });
      const total = Object.values(sizes).reduce((a, b) => a + b, 0);
      if (total > budget.total)
        over.push(
          `${mode} total: ${total} characters, budget ${budget.total}; shorten the descriptions or raise the budget deliberately`,
        );
      expect(over).toEqual([]);
      expect(Object.keys(sizes).sort()).toEqual(
        Object.keys(budget.tools).sort(),
      );
    } finally {
      await client.close();
    }
  }
});
