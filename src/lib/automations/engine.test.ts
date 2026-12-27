import { describe, it, expect, beforeEach, vi } from "vitest";

// Shared mock state for the service-role client. Lives in a hoisted block
// so the vi.mock factory below can close over it.
const h = vi.hoisted(() => ({
  state: {
    owned: null as { id: string } | null,
    ownedCustomField: null as { id: string } | null,
    automations: [] as Record<string, unknown>[],
    steps: [] as Record<string, unknown>[],
    fromCalls: [] as string[],
    updateCalls: [] as {
      table: string;
      filters: [string, string, unknown][];
      payload?: unknown;
    }[],
    upsertCalls: [] as { table: string; payload: unknown }[],
    // move_deal lookups
    stageRow: null as { id: string; pipeline_id: string } | null,
    pipelineRow: null as { id: string } | null,
    dealRow: null as { id: string; stage_id: string } | null,
    // resumePendingExecution looks the automation up by id with .single(),
    // so it needs a single row rather than the list `automations` holds.
    automationRow: null as Record<string, unknown> | null,
    // contact_tags is only ever read head+count (contactHasTag).
    contactTagCount: 0,
    // Send steps resolve a conversation before they can target anyone.
    conversationRow: null as { id: string } | null,
    // Steps inside a condition's branches, by the condition's id. `steps`
    // above answers for the outermost scope.
    branchSteps: {} as Record<string, Record<string, unknown>[]>,
    // The run's log row, as the last write left it.
    log: { steps_executed: [], status: "success" } as Record<string, unknown>,
  },
}));

vi.mock("./admin-client", () => {
  const { state } = h;

  function resolve(ops: {
    table: string;
    type: string;
    payload?: unknown;
    filters: [string, string, unknown][];
  }) {
    const { table, type } = ops;
    if (table === "contacts") {
      if (type === "update") {
        state.updateCalls.push({ table, filters: ops.filters });
        return { data: null, error: null };
      }
      // ownership guard / condition read
      return { data: state.owned, error: null };
    }
    if (table === "custom_fields") {
      // account-scoped ownership lookup for a custom field definition
      return { data: state.ownedCustomField, error: null };
    }
    if (table === "contact_custom_values") {
      if (type === "upsert") {
        state.upsertCalls.push({ table, payload: ops.payload });
        return { data: null, error: null };
      }
      return { data: null, error: null };
    }
    if (table === "pipeline_stages") return { data: state.stageRow, error: null };
    if (table === "pipelines") return { data: state.pipelineRow, error: null };
    if (table === "deals") {
      if (type === "update") {
        state.updateCalls.push({ table, filters: ops.filters, payload: ops.payload });
        return { data: null, error: null };
      }
      return { data: state.dealRow, error: null };
    }
    if (table === "contact_tags") return { count: state.contactTagCount, error: null };
    if (table === "conversations") return { data: state.conversationRow, error: null };
    if (table === "automation_pending_executions") {
      if (type === "update") {
        state.updateCalls.push({ table, filters: ops.filters, payload: ops.payload });
        return { data: null, error: null };
      }
      return { data: null, error: null };
    }
    if (table === "automations") {
      // Dispatch reads a list; resume reads one row by id.
      if (state.automationRow) return { data: state.automationRow, error: null };
      return { data: state.automations, error: null };
    }
    if (table === "automation_logs") {
      if (type === "insert") return { data: { id: "log1" }, error: null };
      if (type === "update") {
        Object.assign(state.log, ops.payload);
        return { data: null, error: null };
      }
      return { data: { ...state.log }, error: null };
    }
    if (table === "automation_steps") {
      const parent = ops.filters.find(([, k]) => k === "parent_step_id")?.[2];
      const steps = parent ? state.branchSteps[String(parent)] : state.steps;
      return { data: steps ?? [], error: null };
    }
    return { data: null, error: null };
  }

  function builder(table: string) {
    const ops = {
      table,
      type: "select",
      payload: undefined as unknown,
      filters: [] as [string, string, unknown][],
    };
    const b: Record<string, unknown> = {
      select: () => b,
      insert: (p: unknown) => ((ops.type = "insert"), (ops.payload = p), b),
      update: (p: unknown) => ((ops.type = "update"), (ops.payload = p), b),
      delete: () => ((ops.type = "delete"), b),
      upsert: (p: unknown) => ((ops.type = "upsert"), (ops.payload = p), b),
      eq: (k: string, v: unknown) => (ops.filters.push(["eq", k, v]), b),
      gte: () => b,
      is: () => b,
      order: () => b,
      limit: () => b,
      single: () => Promise.resolve(resolve(ops)),
      maybeSingle: () => Promise.resolve(resolve(ops)),
      then: (onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) =>
        Promise.resolve(resolve(ops)).then(onF, onR),
    };
    return b;
  }

  return {
    supabaseAdmin: () => ({
      from: (t: string) => {
        state.fromCalls.push(t);
        return builder(t);
      },
      rpc: () => Promise.resolve({ error: null }),
    }),
  };
});

vi.mock("./meta-send", () => ({
  engineSendText: vi.fn(async () => ({ whatsapp_message_id: "m1" })),
  engineSendTemplate: vi.fn(async () => ({ whatsapp_message_id: "m1" })),
  engineSendInteractive: vi.fn(async () => ({ whatsapp_message_id: "m1" })),
}));

import {
  runAutomationsForTrigger,
  resumePendingExecution,
  triggerMatches,
  interpolate,
} from "./engine";
import { engineSendText } from "./meta-send";
import type { Automation } from "@/types";

const ACCOUNT = "acct-1";

beforeEach(() => {
  h.state.owned = null;
  h.state.ownedCustomField = null;
  h.state.automations = [];
  h.state.steps = [];
  h.state.fromCalls = [];
  h.state.updateCalls = [];
  h.state.upsertCalls = [];
  h.state.stageRow = null;
  h.state.pipelineRow = null;
  h.state.dealRow = null;
  h.state.automationRow = null;
  h.state.contactTagCount = 0;
  h.state.conversationRow = null;
  h.state.branchSteps = {};
  h.state.log = { steps_executed: [], status: "success" };
});

describe("runAutomationsForTrigger — tenant isolation", () => {
  it("refuses to dispatch when the contact is not in the account (GHSA-63cv-2c49-m5v3)", async () => {
    // Ownership lookup returns nothing — the contact belongs to another tenant.
    h.state.owned = null;
    // If the guard failed, this automation would run an update_contact_field step.
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "victim-contact-uuid",
      context: { message_text: "manual trigger" },
    });

    // Bailed at the guard: never fetched automations, never wrote a contact.
    expect(h.state.fromCalls).toContain("contacts");
    expect(h.state.fromCalls).not.toContain("automations");
    expect(h.state.updateCalls).toHaveLength(0);
  });

  it("proceeds past the guard when the contact belongs to the account", async () => {
    h.state.owned = { id: "c1" };
    h.state.automations = []; // no matching automations; just prove we got past the guard

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.fromCalls).toContain("automations");
  });

  it("scopes the update_contact_field write to the automation's account", async () => {
    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.updateCalls).toHaveLength(1);
    const filters = h.state.updateCalls[0].filters;
    expect(filters).toContainEqual(["eq", "id", "c1"]);
    expect(filters).toContainEqual(["eq", "account_id", ACCOUNT]);
  });
});

describe("update_contact_field — custom fields", () => {
  it("upserts contact_custom_values when the field is account-owned", async () => {
    h.state.owned = { id: "c1" };
    h.state.ownedCustomField = { id: "cf1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [customStep("custom:cf1", "Premium")];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    // No direct contacts column write for a custom field.
    expect(h.state.updateCalls).toHaveLength(0);
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].payload).toEqual({
      contact_id: "c1",
      custom_field_id: "cf1",
      value: "Premium",
    });
  });

  it("interpolates {{ vars.* }} into the custom value", async () => {
    h.state.owned = { id: "c1" };
    h.state.ownedCustomField = { id: "cf1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [customStep("custom:cf1", "{{ vars.source }}")];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: { vars: { source: "WhatsApp Ad" } },
    });

    expect(h.state.upsertCalls).toHaveLength(1);
    expect(
      (h.state.upsertCalls[0].payload as { value: string }).value,
    ).toBe("WhatsApp Ad");
  });

  it("refuses to write a custom field from another account", async () => {
    h.state.owned = { id: "c1" };
    h.state.ownedCustomField = null; // account-scoped lookup finds nothing
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [customStep("custom:foreign-cf", "x")];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.upsertCalls).toHaveLength(0);
    expect(h.state.updateCalls).toHaveLength(0);
  });
});

describe("send_webhook — SSRF guard (GHSA-8jqh-598v-rfxc)", () => {
  it("refuses a private / link-local destination and never calls fetch", async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    // Aimed at the cloud metadata endpoint — the classic SSRF target.
    h.state.steps = [webhookStep("http://169.254.169.254/latest/meta-data/")];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    // The automation matched and its steps were loaded (so we genuinely
    // reached the send_webhook case)...
    expect(h.state.fromCalls).toContain("automation_steps");
    // ...yet the guard blocked it before any outbound request left the box.
    expect(fetchSpy).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });
});

function webhookStep(url: string) {
  return {
    id: "s1",
    automation_id: "a1",
    step_type: "send_webhook",
    position: 0,
    parent_step_id: null,
    step_config: { url, headers: { "Metadata-Flavor": "Google" }, body_template: "{}" },
  };
}

function automationWithUpdateStep() {
  return {
    id: "a1",
    account_id: ACCOUNT,
    user_id: "u1",
    trigger_type: "new_message_received",
    trigger_config: {},
    is_active: true,
  };
}

function updateStep() {
  return {
    id: "s1",
    automation_id: "a1",
    step_type: "update_contact_field",
    position: 0,
    parent_step_id: null,
    step_config: { field: "company", value: "pwned-by-automation" },
  };
}

function customStep(field: string, value: string) {
  return {
    id: "s1",
    automation_id: "a1",
    step_type: "update_contact_field",
    position: 0,
    parent_step_id: null,
    step_config: { field, value },
  };
}

function moveStep(stageId: string) {
  return {
    id: "s1",
    automation_id: "a1",
    step_type: "move_deal",
    position: 0,
    parent_step_id: null,
    step_config: { stage_id: stageId },
  };
}

const TAG = "tag-fb-pendiente";

function tagAutomation(overrides: Record<string, unknown> = {}) {
  return {
    id: "a1",
    account_id: ACCOUNT,
    user_id: "u1",
    trigger_type: "tag_added",
    trigger_config: { tag_id: TAG },
    is_active: true,
    ...overrides,
  };
}

function templateStep() {
  return {
    id: "s2",
    automation_id: "a1",
    step_type: "send_template",
    position: 1,
    parent_step_id: null,
    step_config: { template_name: "gama_seguimiento_lead", language: "es_MX", variables: {} },
  };
}

/** The pending row the cron hands back for a run parked at a wait step. */
function pendingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "pe1",
    automation_id: "a1",
    user_id: "u1",
    account_id: ACCOUNT,
    contact_id: "c1",
    log_id: "log1",
    parent_step_id: null,
    branch: null,
    next_step_position: 1,
    context: {},
    ...overrides,
  } as Parameters<typeof resumePendingExecution>[0];
}

function pendingMarkedFailed() {
  return h.state.updateCalls.some(
    (c) =>
      c.table === "automation_pending_executions" &&
      (c.payload as { status?: string })?.status === "failed",
  );
}

describe("resumePendingExecution — a parked wait re-checks before it sends", () => {
  beforeEach(async () => {
    h.state.owned = { id: "c1" };
    h.state.steps = [templateStep()];
    h.state.conversationRow = { id: "conv1" };
    const { engineSendTemplate } = await import("./meta-send");
    vi.mocked(engineSendTemplate).mockClear();
  });

  it("does not send when the automation was switched off during the wait", async () => {
    h.state.automationRow = tagAutomation({ is_active: false });
    h.state.contactTagCount = 1; // tag still there — only is_active differs

    await resumePendingExecution(pendingRow());

    const { engineSendTemplate } = await import("./meta-send");
    expect(engineSendTemplate).not.toHaveBeenCalled();
    expect(pendingMarkedFailed()).toBe(true);
  });

  it("does not send when the trigger tag was removed during the wait", async () => {
    // The real-world case: the customer replied, "quitar al responder"
    // dropped the tag, and this queued nudge must not go out.
    h.state.automationRow = tagAutomation();
    h.state.contactTagCount = 0;

    await resumePendingExecution(pendingRow());

    const { engineSendTemplate } = await import("./meta-send");
    expect(engineSendTemplate).not.toHaveBeenCalled();
    expect(pendingMarkedFailed()).toBe(true);
  });

  it("still sends when the automation is active and the tag is intact", async () => {
    h.state.automationRow = tagAutomation();
    h.state.contactTagCount = 1;

    await resumePendingExecution(pendingRow());

    const { engineSendTemplate } = await import("./meta-send");
    expect(engineSendTemplate).toHaveBeenCalledTimes(1);
  });

  it("sends for event-shaped triggers, which have no state to re-check", async () => {
    // A keyword matched a day ago; there is nothing to re-read, so the
    // tag guard must not block it. contactTagCount stays 0 on purpose.
    h.state.automationRow = tagAutomation({
      trigger_type: "keyword_match",
      trigger_config: { keywords: ["hola"], match_type: "contains" },
    });

    await resumePendingExecution(pendingRow());

    const { engineSendTemplate } = await import("./meta-send");
    expect(engineSendTemplate).toHaveBeenCalledTimes(1);
  });

  it("treats a tag_added automation with no tag configured as a catch-all", async () => {
    h.state.automationRow = tagAutomation({ trigger_config: {} });
    h.state.contactTagCount = 0;

    await resumePendingExecution(pendingRow());

    const { engineSendTemplate } = await import("./meta-send");
    expect(engineSendTemplate).toHaveBeenCalledTimes(1);
  });
});

describe("move_deal", () => {
  beforeEach(() => {
    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [moveStep("stage-2")];
  });

  it("moves the contact's newest open deal to the configured stage", async () => {
    h.state.stageRow = { id: "stage-2", pipeline_id: "pipe-1" };
    h.state.pipelineRow = { id: "pipe-1" };
    h.state.dealRow = { id: "deal-1", stage_id: "stage-1" };

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    const dealUpdates = h.state.updateCalls.filter((u) => u.table === "deals");
    expect(dealUpdates).toHaveLength(1);
    expect(dealUpdates[0].payload).toEqual({ stage_id: "stage-2" });
    expect(dealUpdates[0].filters).toContainEqual(["eq", "id", "deal-1"]);
    // Tenant-scoped write — a forged deal id can't cross accounts.
    expect(dealUpdates[0].filters).toContainEqual(["eq", "account_id", ACCOUNT]);
  });

  it("refuses a stage whose pipeline is not in the account", async () => {
    h.state.stageRow = { id: "stage-2", pipeline_id: "foreign-pipe" };
    h.state.pipelineRow = null; // account-scoped pipeline lookup finds nothing
    h.state.dealRow = { id: "deal-1", stage_id: "stage-1" };

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.updateCalls.filter((u) => u.table === "deals")).toHaveLength(0);
  });

  it("is a soft no-op when the contact has no open deal", async () => {
    h.state.stageRow = { id: "stage-2", pipeline_id: "pipe-1" };
    h.state.pipelineRow = { id: "pipe-1" };
    h.state.dealRow = null;

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.updateCalls.filter((u) => u.table === "deals")).toHaveLength(0);
  });

  it("skips the write when the deal is already in the target stage", async () => {
    h.state.stageRow = { id: "stage-2", pipeline_id: "pipe-1" };
    h.state.pipelineRow = { id: "pipe-1" };
    h.state.dealRow = { id: "deal-1", stage_id: "stage-2" };

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.updateCalls.filter((u) => u.table === "deals")).toHaveLength(0);
  });
});

describe("triggerMatches — interactive_reply", () => {
  function automation(reply_ids: string[]): Automation {
    return {
      id: "a1",
      account_id: ACCOUNT,
      user_id: "u1",
      name: "menu step",
      trigger_type: "interactive_reply",
      trigger_config: { reply_ids },
      is_active: true,
      execution_count: 0,
      created_at: "",
      updated_at: "",
    };
  }

  it("matches when the tapped id is in reply_ids (exact)", () => {
    expect(
      triggerMatches(automation(["yes", "no"]), { interactive_reply_id: "yes" }),
    ).toBe(true);
  });

  it("does not match a different id", () => {
    expect(
      triggerMatches(automation(["yes"]), { interactive_reply_id: "maybe" }),
    ).toBe(false);
  });

  it("does not match on a substring (exact only)", () => {
    expect(
      triggerMatches(automation(["yes"]), { interactive_reply_id: "yes_please" }),
    ).toBe(false);
  });

  it("does not match when no reply id is present or config is empty", () => {
    expect(triggerMatches(automation(["yes"]), {})).toBe(false);
    expect(triggerMatches(automation([]), { interactive_reply_id: "yes" })).toBe(false);
  });
});

describe("triggerMatches — tag_added", () => {
  function automation(tag_id?: string): Automation {
    return {
      id: "a2",
      account_id: ACCOUNT,
      user_id: "u1",
      name: "tag follow-up",
      trigger_type: "tag_added",
      trigger_config: tag_id ? { tag_id } : {},
      is_active: true,
      execution_count: 0,
      created_at: "",
      updated_at: "",
    };
  }

  it("matches when the added tag is the configured one", () => {
    expect(triggerMatches(automation("tag-1"), { tag_id: "tag-1" })).toBe(true);
  });

  it("does not match a different tag", () => {
    expect(triggerMatches(automation("tag-1"), { tag_id: "tag-2" })).toBe(false);
  });

  it("does not match when the dispatch carries no tag", () => {
    expect(triggerMatches(automation("tag-1"), {})).toBe(false);
  });

  it("acts as a catch-all when no tag is configured", () => {
    expect(triggerMatches(automation(), { tag_id: "tag-9" })).toBe(true);
  });
});

describe("triggerMatches — deal_stage_changed", () => {
  function automation(stage_id?: string): Automation {
    return {
      id: "a3",
      account_id: ACCOUNT,
      user_id: "u1",
      name: "visita tecnica agendada",
      trigger_type: "deal_stage_changed",
      trigger_config: stage_id ? { stage_id } : {},
      is_active: true,
      execution_count: 0,
      created_at: "",
      updated_at: "",
    };
  }

  it("matches when the deal lands in the configured stage", () => {
    expect(
      triggerMatches(automation("stage-visit"), {
        deal_id: "d1",
        stage_id: "stage-visit",
        from_stage_id: "stage-proposal",
      }),
    ).toBe(true);
  });

  it("does not match a move into a different stage", () => {
    expect(
      triggerMatches(automation("stage-visit"), {
        deal_id: "d1",
        stage_id: "stage-signed",
      }),
    ).toBe(false);
  });

  it("does not match when the dispatch carries no stage", () => {
    expect(triggerMatches(automation("stage-visit"), { deal_id: "d1" })).toBe(false);
  });

  it("acts as a catch-all when no stage is configured", () => {
    // Mirrors tag_added: an automation saved without a stage watches the
    // whole board.
    expect(
      triggerMatches(automation(), { deal_id: "d1", stage_id: "stage-any" }),
    ).toBe(true);
  });
});

describe("triggerMatches — deal_won / deal_lost", () => {
  function automation(trigger_type: "deal_won" | "deal_lost"): Automation {
    return {
      id: "a4",
      account_id: ACCOUNT,
      user_id: "u1",
      name: trigger_type,
      trigger_config: {},
      trigger_type,
      is_active: true,
      execution_count: 0,
      created_at: "",
      updated_at: "",
    };
  }

  it("fires on the dispatch it was named for — the route decides which", () => {
    // Won and lost are separate trigger types rather than one
    // status-changed trigger with a config, so there is nothing left to
    // match on here: PATCH /api/deals/[dealId] only dispatches deal_won
    // when the status actually became "won".
    expect(triggerMatches(automation("deal_won"), { deal_id: "d1" })).toBe(true);
    expect(triggerMatches(automation("deal_lost"), { deal_id: "d1" })).toBe(true);
  });
});

describe("interpolate", () => {
  // Only the fields interpolate reads; the rest of ExecuteArgs is
  // irrelevant to placeholder expansion.
  const args = (context: Record<string, unknown> = {}) =>
    ({ context } as unknown as Parameters<typeof interpolate>[1]);

  it("expands message and vars placeholders", () => {
    expect(
      interpolate("Dijo: {{message.text}}", args({ message_text: "hola" })),
    ).toBe("Dijo: hola");
    expect(
      interpolate("{{vars.folio}}", args({ vars: { folio: "A-12" } })),
    ).toBe("A-12");
  });

  it("expands contact name and first name", () => {
    const c = { name: "Arley Ramirez Gómez" };
    expect(interpolate("{{contact.name}}", args(), c)).toBe(
      "Arley Ramirez Gómez",
    );
    expect(interpolate("Hola {{contact.first_name}}", args(), c)).toBe(
      "Hola Arley",
    );
  });

  it("uses the |fallback when the value is empty — Meta rejects empty template params", () => {
    expect(
      interpolate("{{contact.first_name|cliente}}", args(), { name: null }),
    ).toBe("cliente");
    expect(
      interpolate("{{contact.first_name|cliente}}", args(), { name: "   " }),
    ).toBe("cliente");
    // A real name still wins over the fallback.
    expect(
      interpolate("{{contact.first_name|cliente}}", args(), { name: "Ana" }),
    ).toBe("Ana");
  });

  it("resolves contact placeholders to empty when no contact was fetched", () => {
    expect(interpolate("{{contact.first_name}}", args(), null)).toBe("");
  });

  it("leaves unknown namespaces empty rather than echoing the placeholder", () => {
    expect(interpolate("x{{nope.thing}}y", args())).toBe("xy");
  });
});

describe("the run log", () => {
  it("says a run failed when the step that failed was inside a branch", async () => {
    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [
      {
        id: "cond",
        automation_id: "a1",
        step_type: "condition",
        position: 0,
        parent_step_id: null,
        step_config: { subject: "tag_presence", operand: "t1" },
      },
      { ...updateStep(), id: "after", position: 1 },
    ];
    // Nobody to send to: no conversation, so the step throws.
    h.state.branchSteps = {
      cond: [{ ...messageStep("hola"), id: "child", parent_step_id: "cond" }],
    };

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.log.status).toBe("failed");
    expect(h.state.log.error_message).toBeTruthy();
    // The step after the condition still ran, as it always has.
    expect(h.state.log.steps_executed).toContainEqual(
      expect.objectContaining({ step_id: "after", status: "success" }),
    );
  });
});

describe("send_message", () => {
  it("greets the contact by name", async () => {
    h.state.owned = { id: "c1", name: "Arely Ramírez" } as { id: string };
    h.state.conversationRow = { id: "conv-1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [messageStep("Hola {{contact.first_name|cliente}}, ¿seguimos?")];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(vi.mocked(engineSendText)).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Hola Arely, ¿seguimos?" }),
    );
  });
});

function messageStep(text: string) {
  return {
    id: "s1",
    automation_id: "a1",
    step_type: "send_message",
    position: 0,
    parent_step_id: null,
    step_config: { text },
  };
}
