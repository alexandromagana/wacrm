import { describe, expect, it, vi } from "vitest";

// An active run standing on a node that no longer exists, and a database
// that goes away when the handler tries to close it: the failure lands
// inside the function the dispatcher delegates to.
vi.mock("./admin-client", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const data =
        table === "flow_runs"
          ? [
              {
                id: "run-1",
                flow_id: "flow-1",
                account_id: "acct-1",
                contact_id: "c1",
                current_node_key: "ask",
                status: "active",
                vars: {},
              },
            ]
          : [];
      const chain: Record<string, unknown> = {
        update: () => {
          throw new Error("database gone");
        },
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data, error: null }).then(resolve),
      };
      for (const m of ["select", "insert", "eq", "in", "order", "limit", "filter"]) {
        chain[m] = () => chain;
      }
      return chain;
    },
  }),
}));

import { dispatchInboundToFlows } from "./engine";

describe("dispatchInboundToFlows — a run that breaks midway", () => {
  it("reports the message as not consumed instead of throwing", async () => {
    // The webhook awaits this before it hands the message to the
    // assistant: a throw here is a customer nobody answers.
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      dispatchInboundToFlows({
        accountId: "acct-1",
        userId: "user-1",
        contactId: "c1",
        conversationId: "conv-1",
        message: { kind: "text", text: "hola", meta_message_id: "m1" },
        isFirstInboundMessage: false,
      }),
    ).resolves.toMatchObject({ consumed: false });
  });
});
