import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRateLimits } from "../lib/server/rate-limit";
import { POST } from "../app/api/negotiate/route";
import { signShoppingList } from "../lib/server/shopping-list";
import type { FeedEvent } from "../lib/types";

const fetchGraph = vi.fn<typeof fetch>();

async function negotiate(list?: ReturnType<typeof signShoppingList>): Promise<FeedEvent[]> {
  const response = await POST(new Request("http://localhost/api/negotiate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      request: { query: "wireless earbuds", maxPriceCents: 120_00, priority: "save" },
      list,
    }),
  }));
  expect(response.status).toBe(200);
  return (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as FeedEvent);
}

describe("Graph Sharding negotiation", () => {
  beforeEach(() => {
    resetRateLimits();
    fetchGraph.mockReset();
    vi.stubGlobal("fetch", fetchGraph);
    vi.stubEnv("SERV_NEGOTIATION_GRAPH_ID", "gr_melit_test");
    vi.stubEnv("OPENSERV_GRAPH_API_KEY", undefined);
    vi.stubEnv("OPENSERV_API_KEY", "test-key");
    vi.stubEnv("MELIT_PAYMENT_MODE", "simulated");
    vi.stubEnv("KV_REST_API_URL", "");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("calls the saved graph, reports its run ID, and applies the server's price cap", async () => {
    vi.stubEnv("OPENSERV_GRAPH_API_KEY", "graph-key");
    const proposal = { action: "accept", offerPrice: 129, reasoning: ["Take the posted price."], confidence: 0.8 };
    fetchGraph.mockResolvedValueOnce(Response.json({
      object: "response",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(proposal) }] }],
    }, { headers: { "x-openserv-request-id": "round-run-1" } }));
    const list = signShoppingList([{ name: "Wireless Earbuds", maxPrice: 95_00, quantity: 1 }]);

    const events = await negotiate(list);

    expect(fetchGraph).toHaveBeenCalledOnce();
    const [url, request] = fetchGraph.mock.calls[0];
    expect(url).toBe("https://inference-api.openserv.ai/v1/responses");
    expect(request).toMatchObject({ method: "POST", headers: { Authorization: "Bearer graph-key" } });
    const { model, instructions } = JSON.parse(String(request?.body));
    expect(model).toBe("gr_melit_test");
    expect(JSON.parse(instructions)).toMatchObject({
      currentAskUsd: 129,
      hardCeilingUsd: 95,
      onShoppingList: true,
      quantityRemaining: 1,
    });
    expect(instructions).not.toContain(list.sig);
    expect(instructions).not.toContain("floorPrice");
    expect(events.find((event) => event.type === "round")).toMatchObject({
      round: {
        decision: {
          action: "offer",
          offerPriceCents: 95_00,
          source: "serv",
          graphRun: { graphId: "gr_melit_test", runId: "round-run-1" },
        },
      },
    });
    expect(events.find((event) => event.type === "purchased")).toMatchObject({
      entry: { paidCents: 95_00, rail: "simulated" },
    });
  });

  it("uses the labelled heuristic when a graph run is incomplete", async () => {
    fetchGraph.mockImplementation(async () => Response.json({ status: "incomplete", output: [] }));
    const list = signShoppingList([{ name: "Wireless Earbuds", maxPrice: 120_00, quantity: 1 }]);

    const events = await negotiate(list);

    expect(fetchGraph).toHaveBeenCalled();
    expect(fetchGraph.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: "Bearer test-key" });
    const round = events.find((event) => event.type === "round");
    expect(round?.round.decision).toMatchObject({
      source: "fallback",
      fallbackReason: "SERV Graph Sharding did not return a completed run",
    });
    expect(round?.round.decision.graphRun).toBeUndefined();
  });

  it.each([429, 503])("skips repeat graph calls after HTTP %i and respects the signed cap", async (status) => {
    fetchGraph.mockImplementation(async () => new Response(null, { status }));
    const list = signShoppingList([{ name: "Wireless Earbuds", maxPrice: 20_00, quantity: 1 }]);
    const events = await negotiate(list);
    const rounds = events.filter((event) => event.type === "round");

    expect(rounds.length).toBeGreaterThan(1);
    expect(fetchGraph).toHaveBeenCalledOnce();
    for (const { round } of rounds) {
      expect(round.decision.source).toBe("fallback");
      expect(round.decision.fallbackReason).toContain(`HTTP ${status}`);
      expect(round.decision.offerPriceCents).toBeLessThanOrEqual(20_00);
    }
    expect(events.some((event) => event.type === "purchased")).toBe(false);
  });

  it("keeps network errors private and continues within the signed spending limit", async () => {
    fetchGraph.mockRejectedValue(new TypeError("private network details"));
    const list = signShoppingList([{ name: "Wireless Earbuds", maxPrice: 95_00, quantity: 1 }]);
    const events = await negotiate(list);
    expect(fetchGraph).toHaveBeenCalledOnce();
    expect(JSON.stringify(events)).not.toContain("private network details");
    expect(events.find((event) => event.type === "purchased")?.entry.paidCents).toBeLessThanOrEqual(95_00);
  });

  it("recovers on the next negotiation after a timeout reading the response body", async () => {
    const list = signShoppingList([{ name: "Wireless Earbuds", maxPrice: 95_00, quantity: 1 }]);
    const stalled = new Response();
    vi.spyOn(stalled, "json").mockRejectedValue(new DOMException("Timeout", "TimeoutError"));
    fetchGraph.mockResolvedValueOnce(stalled);
    const first = await negotiate(list);
    expect(first.find((event) => event.type === "round")?.round.decision.fallbackReason).toContain("timed out");
    expect(fetchGraph).toHaveBeenCalledOnce();

    const proposal = { action: "accept", offerPrice: 129, reasoning: ["Accept."], confidence: 0.8 };
    fetchGraph.mockResolvedValueOnce(Response.json({
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(proposal) }] }],
    }));
    const second = await negotiate(list);
    expect(second.find((event) => event.type === "round")?.round.decision.source).toBe("serv");
    expect(second.find((event) => event.type === "purchased")?.entry.paidCents).toBe(95_00);
  });

  it("blocks purchases with no saved list before calling the graph", async () => {
    const events = await negotiate();

    expect(fetchGraph).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "blocked")).toBe(true);
    expect(events.some((event) => event.type === "purchased")).toBe(false);
  });
});
