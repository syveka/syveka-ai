import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  proposeToolAction: vi.fn(),
  moderation: vi.fn(async () => false),
  streamClaude: vi.fn(),
  limitAiChat: vi.fn(async () => ({
    success: true,
    reset: Date.now() + 60_000,
    limit: 30,
    remaining: 29,
  })),
  messageFindMany: vi.fn(async () => []),
  messageCreate: vi.fn(async () => ({})),
  conversationUpdate: vi.fn(async () => ({})),
  recordUsage: vi.fn(async () => undefined),
}));

vi.mock("@/server/auth/session", () => ({
  getTenantContext: vi.fn(async () => ({
    orgId: "11111111-1111-4111-8111-111111111111",
    userId: "22222222-2222-4222-8222-222222222222",
    role: "MEMBER",
    locale: "EN",
  })),
}));
vi.mock("@/server/auth/permissions", () => ({ can: vi.fn(() => true) }));
vi.mock("@/server/integrations/redis", () => ({ limitAiChat: mocks.limitAiChat, redis: {} }));
vi.mock("@/server/ai/tool-actions", () => ({ proposeToolAction: mocks.proposeToolAction }));
vi.mock("@/server/integrations/openai", () => ({ isFlaggedByModeration: mocks.moderation }));
vi.mock("@/server/integrations/anthropic", () => ({ streamClaude: mocks.streamClaude }));
vi.mock("@/server/db/tenant", () => ({
  tenantDb: vi.fn(() => ({
    conversation: {
      findFirst: vi.fn(async () => ({ id: "33333333-3333-4333-8333-333333333333", model: null })),
      create: vi.fn(),
    },
  })),
  unscopedPrisma: {
    message: { findMany: mocks.messageFindMany, create: mocks.messageCreate },
    organization: { findUniqueOrThrow: vi.fn(async () => ({ name: "Acme", settings: {} })) },
    conversation: { update: mocks.conversationUpdate },
  },
}));
vi.mock("@/server/ai/router", () => ({
  routeModel: vi.fn(() => ({ model: "claude-sonnet-4-5", maxTokens: 4096 })),
}));
vi.mock("@/server/ai/prompts/system", () => ({ buildSystemPrompt: vi.fn(() => "system") }));
vi.mock("@/server/business-dna/context", () => ({
  getBusinessDnaContext: vi.fn(async () => null),
}));
vi.mock("@/server/ai/rag", () => ({
  retrieveChunks: vi.fn(async () => []),
  extractValidCitations: vi.fn(() => []),
}));
vi.mock("@/server/ai/tools", () => ({
  anthropicToolsFor: vi.fn(() => []),
  executeTool: vi.fn(),
  READ_ONLY_TOOL_NAMES: [],
  WRITE_TOOL_NAMES: [],
}));
// The quota reservation (Redis) is covered by ai-chat-quota-reservation.test.ts.
vi.mock("@/server/services/billing/ai-message-reservation", () => ({
  reserveAiMessage: vi.fn(async () => ({ key: "reservation", id: "r1", inFlightAhead: 0 })),
  releaseAiMessage: vi.fn(async () => undefined),
}));
vi.mock("@/server/services/billing/entitlements", () => ({
  assertWithinLimit: vi.fn(async () => undefined),
  getMonthUsage: vi.fn(async () => 0),
  recordUsage: mocks.recordUsage,
  EntitlementError: class EntitlementError extends Error {},
}));
vi.mock("@/server/services/conversations", () => ({
  attachDocumentsToConversation: vi.fn(async () => []),
  ensureConversationSummary: vi.fn(async () => "Earlier context"),
  generateTitle: vi.fn(async () => undefined),
  getConversationDocumentIds: vi.fn(async () => []),
}));

import { POST } from "@/app/api/v1/ai/chat/route";
import { buildSystemPrompt } from "@/server/ai/prompts/system";

describe("AI chat route integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.moderation.mockResolvedValue(false);
    mocks.limitAiChat.mockResolvedValue({
      success: true,
      reset: Date.now() + 60_000,
      limit: 30,
      remaining: 29,
    });
    mocks.streamClaude.mockImplementation(async ({ callbacks }) => {
      callbacks.onText("A safe streamed answer");
      return { tokensIn: 1_000, tokensOut: 500, stopReason: "end_turn" };
    });
  });

  it("moderates both sides, streams SSE, and persists token cost", async () => {
    const response = await POST(
      new Request("http://localhost/api/v1/ai/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "33333333-3333-4333-8333-333333333333",
          message: "Hello",
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const body = await response.text();
    expect(body).toContain('"type":"text"');
    expect(body).toContain('"estimatedCostUsd":0.007');
    expect(mocks.moderation).toHaveBeenCalledTimes(2);
    expect(mocks.limitAiChat).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    );
    expect(mocks.messageCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          estimatedCostUsd: 0.007,
          tokensIn: 1_000,
          tokensOut: 500,
        }),
      }),
    );
    expect(mocks.streamClaude).toHaveBeenCalledWith(
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        system: expect.stringContaining("Earlier context"),
      }),
    );
    expect(buildSystemPrompt).toHaveBeenCalledWith(expect.objectContaining({ businessDna: null }));
  });

  it("blocks an unsafe input before model invocation", async () => {
    mocks.moderation.mockResolvedValueOnce(true);
    const response = await POST(
      new Request("http://localhost/api/v1/ai/chat", {
        method: "POST",
        body: JSON.stringify({ message: "unsafe" }),
      }),
    );
    expect(response.status).toBe(422);
    expect(mocks.streamClaude).not.toHaveBeenCalled();
  });

  it("never releases or stores an unsafe model output", async () => {
    mocks.moderation.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const response = await POST(
      new Request("http://localhost/api/v1/ai/chat", {
        method: "POST",
        body: JSON.stringify({
          conversationId: "33333333-3333-4333-8333-333333333333",
          message: "Hello",
        }),
      }),
    );
    const body = await response.text();
    expect(body).toContain('"type":"error","code":"content_flagged"');
    expect(body).not.toContain("A safe streamed answer");
    expect(mocks.messageCreate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ role: "ASSISTANT" }) }),
    );
    expect(mocks.recordUsage).toHaveBeenCalledWith(
      expect.any(String),
      "AI_TOKENS_OUT",
      500,
      expect.objectContaining({ blockedByModeration: true }),
    );
  });
});

describe("AI chat stream failure logging", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.moderation.mockResolvedValue(false);
    mocks.limitAiChat.mockResolvedValue({
      success: true,
      reset: Date.now() + 60_000,
      limit: 30,
      remaining: 29,
    });
  });

  it("logs only non-content identifiers -- never the error message, user text, or URLs", async () => {
    const leaky = Object.assign(
      new Error(
        'Invalid `prisma.message.create()` invocation: { data: { content: "my private question" } } see https://user:pw@db.example/x',
      ),
      { name: "PrismaClientValidationError", code: "P2009", status: 400, request_id: "req_abc123" },
    );
    mocks.streamClaude.mockRejectedValue(leaky);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await POST(
      new Request("http://localhost/api/v1/ai/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "33333333-3333-4333-8333-333333333333",
          message: "my private question",
        }),
      }),
    );
    const body = await response.text();

    expect(body).toContain('"code":"generation_failed"');
    const logged = consoleError.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
    expect(logged).toContain('"event":"ai_chat_stream_failed"');
    expect(logged).toContain('"name":"PrismaClientValidationError"');
    expect(logged).toContain('"code":"P2009"');
    expect(logged).toContain('"requestId":"req_abc123"');
    expect(logged).not.toContain("my private question");
    expect(logged).not.toContain("prisma.message.create");
    expect(logged).not.toContain("db.example");
    expect(logged).not.toContain("user:pw");
    consoleError.mockRestore();
  });
});

describe("AI chat tool execution after client disconnect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.moderation.mockResolvedValue(false);
    mocks.limitAiChat.mockResolvedValue({
      success: true,
      reset: Date.now() + 60_000,
      limit: 30,
      remaining: 29,
    });
  });

  function toolRequest(signal: AbortSignal) {
    return new Request("http://localhost/api/v1/ai/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: "33333333-3333-4333-8333-333333333333",
        message: "Book a meeting with Acme",
      }),
      signal,
    });
  }

  it("never starts a (possibly writing) tool once the client has disconnected", async () => {
    const { executeTool } = await import("@/server/ai/tools");
    const controller = new AbortController();
    mocks.streamClaude.mockImplementation(async ({ callbacks }) => {
      // The user leaves (closes the page / ends the voice call) while the
      // model is still deciding; it then requests a data-changing tool.
      controller.abort();
      await callbacks.onToolUse("createBooking", { contactId: "c-1" }, "tool-1");
      return { tokensIn: 10, tokensOut: 5, stopReason: "end_turn" };
    });

    const response = await POST(toolRequest(controller.signal));
    const body = await response.text();

    expect(executeTool).not.toHaveBeenCalled();
    expect(body).not.toContain('"type":"tool"');
    expect(mocks.messageCreate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ role: "ASSISTANT" }) }),
    );
  });

  it("never creates a pending write proposal once the client has disconnected", async () => {
    const tools = await import("@/server/ai/tools");
    const writeTools = tools.WRITE_TOOL_NAMES as string[];
    writeTools.push("createBooking");
    try {
      const controller = new AbortController();
      mocks.streamClaude.mockImplementation(async ({ callbacks }) => {
        controller.abort();
        await callbacks.onToolUse("createBooking", { contactId: "c-1" }, "tool-1");
        return { tokensIn: 10, tokensOut: 5, stopReason: "end_turn" };
      });

      const body = await (await POST(toolRequest(controller.signal))).text();

      expect(mocks.proposeToolAction).not.toHaveBeenCalled();
      expect(tools.executeTool).not.toHaveBeenCalled();
      expect(body).not.toContain('"type":"action"');
    } finally {
      writeTools.splice(writeTools.indexOf("createBooking"), 1);
    }
  });

  it("a connected client's write tool becomes a pending proposal, not an execution", async () => {
    const tools = await import("@/server/ai/tools");
    const writeTools = tools.WRITE_TOOL_NAMES as string[];
    writeTools.push("createBooking");
    mocks.proposeToolAction.mockResolvedValue({ action: null, modelResult: '{"ok":true}' });
    try {
      mocks.streamClaude.mockImplementation(async ({ callbacks }) => {
        await callbacks.onToolUse("createBooking", { contactId: "c-1" }, "tool-1");
        return { tokensIn: 10, tokensOut: 5, stopReason: "end_turn" };
      });

      await (await POST(toolRequest(new AbortController().signal))).text();

      expect(mocks.proposeToolAction).toHaveBeenCalledTimes(1);
      expect(tools.executeTool).not.toHaveBeenCalled();
    } finally {
      writeTools.splice(writeTools.indexOf("createBooking"), 1);
    }
  });

  it("still executes tools normally for a connected client", async () => {
    const { executeTool } = await import("@/server/ai/tools");
    vi.mocked(executeTool).mockResolvedValue('{"ok":true}');
    mocks.streamClaude.mockImplementation(async ({ callbacks }) => {
      await callbacks.onToolUse("createBooking", { contactId: "c-1" }, "tool-1");
      callbacks.onText("Booked.");
      return { tokensIn: 10, tokensOut: 5, stopReason: "end_turn" };
    });

    const response = await POST(toolRequest(new AbortController().signal));
    const body = await response.text();

    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(body).toContain('"type":"tool","name":"createBooking","status":"start"');
  });
});
