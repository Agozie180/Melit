// SERVER-ONLY. OpenServ stores the graph instructions and uses a gr_ ID as the model.

import { z } from "zod";
import {
  getReasoningAdapter,
  ReasoningError,
  SERV_BASE_URL,
  SERV_TIMEOUT_MS,
  type ReasoningAdapter,
  type ReasoningRequest,
  type ReasoningResult,
} from "./reasoning";

const GraphResponse = z.object({
  status: z.literal("completed").optional(),
  output: z.array(z.object({
    type: z.string(),
    role: z.string().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
  })),
});

class GraphShardingAdapter implements ReasoningAdapter {
  readonly provider = "SERV Graph Sharding";
  private readonly apiKey =
    process.env.OPENSERV_GRAPH_API_KEY || process.env.OPENSERV_API_KEY || process.env.SERV_API_KEY;

  constructor(readonly model: string) {}

  get configured(): boolean {
    return Boolean(this.apiKey);
  }

  async completeJson({ graphInput }: ReasoningRequest): Promise<ReasoningResult> {
    if (!/^gr_[A-Za-z0-9_-]+$/.test(this.model)) {
      throw new ReasoningError("SERV_NEGOTIATION_GRAPH_ID must be an OpenServ gr_ ID");
    }
    if (!this.apiKey) throw new ReasoningError("Set OPENSERV_GRAPH_API_KEY or OPENSERV_API_KEY");
    if (!graphInput) throw new ReasoningError("SERV Graph Sharding requires structured round input");

    const signal = AbortSignal.timeout(SERV_TIMEOUT_MS);
    const response = await fetch(`${SERV_BASE_URL}/responses`, {
      method: "POST",
      signal,
      redirect: "error",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      // Graphs read JSON from instructions and use the output schema saved in the console.
      body: JSON.stringify({ model: this.model, instructions: JSON.stringify(graphInput) }),
    }).catch(() => {
      const reason = signal.aborted ? `timed out after ${SERV_TIMEOUT_MS / 1000}s` : "could not reach OpenServ";
      throw new ReasoningError(`SERV Graph Sharding ${reason}`);
    });
    if (!response.ok) throw new ReasoningError(`SERV Graph Sharding returned HTTP ${response.status}`);

    const result = GraphResponse.safeParse(await response.json().catch(() => null));
    if (!result.success) throw new ReasoningError("SERV Graph Sharding did not return a completed run");

    const text = result.data.output
      .filter((item) => item.type === "message" && item.role === "assistant")
      .flatMap((item) => item.content ?? [])
      .filter((part) => part.type === "output_text")
      .map((part) => part.text ?? "")
      .join("");
    if (!text) throw new ReasoningError("SERV Graph Sharding returned no decision");

    try {
      return {
        json: JSON.parse(text),
        model: this.model,
        graphRun: { graphId: this.model, runId: response.headers.get("x-openserv-request-id") },
      };
    } catch {
      throw new ReasoningError("SERV Graph Sharding returned an invalid JSON decision");
    }
  }
}

export function getNegotiationReasoningAdapter(): ReasoningAdapter {
  const id = process.env.SERV_NEGOTIATION_GRAPH_ID?.trim();
  return id ? new GraphShardingAdapter(id) : getReasoningAdapter();
}
