// @vitest-environment jsdom
import React from "react";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";

/**
 * Typed AI chat, from the screen to the database, for one ordinary write: the
 * model asks to create a contact, the chat shows a card with what will be
 * saved, and only the user's click on that card saves it (once), or Cancel
 * saves nothing.
 *
 * Real: the chat view and its confirmation card (real EN messages), the chat
 * route (POST /api/v1/ai/chat), the tool registry and createContact, the
 * action module and the decision route (POST /api/v1/ai/actions/{id}),
 * permissions. The browser's fetch is routed to those two route handlers.
 *
 * Mocked: the model (a scripted tool call; no AI request), moderation, the
 * database (contact writes recorded), session, audit, plan checks, quota, and
 * an isolated in-memory action store with the scripts' semantics (the Lua
 * itself runs against real Redis in ai-tool-actions-redis.test.ts).
 */
const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const CONV = "33333333-3333-4333-8333-333333333333";

const m = vi.hoisted(() => ({
  contactCreate: vi.fn(),
  audit: vi.fn(async () => undefined),
  streamClaude: vi.fn(),
  store: new Map<string, Record<string, string>>(),
  /** The action scripts (set below from the real module). */
  scripts: { propose: "", decide: "" },
  decideRequests: 0,
}));

vi.mock("@/server/auth/session", () => ({
  getTenantContext: vi.fn(async () => ({
    orgId: "11111111-1111-4111-8111-111111111111",
    userId: "22222222-2222-4222-8222-222222222222",
    role: "MEMBER",
    locale: "EN",
  })),
}));
vi.mock("@/server/db/tenant", () => ({
  tenantDb: vi.fn(() => ({
    conversation: {
      findFirst: vi.fn(async () => ({ id: "33333333-3333-4333-8333-333333333333", model: null })),
      create: vi.fn(),
    },
    contact: {
      create: m.contactCreate,
      count: vi.fn(async () => 0),
      findFirst: vi.fn(async () => null),
      findFirstOrThrow: vi.fn(async () => ({ id: "c" })),
      findMany: vi.fn(async () => []),
    },
    businessDnaService: { findFirst: vi.fn(async () => null) },
    availabilitySchedule: { findFirst: vi.fn(async () => null) },
    businessDNA: { findFirst: vi.fn(async () => null) },
  })),
  unscopedPrisma: {
    message: { findMany: vi.fn(async () => []), create: vi.fn(async () => ({})) },
    organization: { findUniqueOrThrow: vi.fn(async () => ({ name: "Acme", settings: {} })) },
    conversation: { update: vi.fn(async () => ({})) },
    // Recorded outcomes, read when a decision is refused as already made.
    auditLog: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock("@/server/services/audit", () => ({ audit: m.audit }));
// The contact.created event (its own tests cover it).
vi.mock("@/server/services/contacts", () => ({ emitContactCreated: vi.fn(async () => undefined) }));
vi.mock("@/server/integrations/openai", () => ({
  isFlaggedByModeration: vi.fn(async () => false),
}));
vi.mock("@/server/integrations/anthropic", () => ({ streamClaude: m.streamClaude }));
vi.mock("@/server/ai/router", () => ({
  routeModel: vi.fn(() => ({ model: "claude-sonnet-4-5", maxTokens: 4096 })),
}));
vi.mock("@/server/ai/prompts/system", () => ({ buildSystemPrompt: vi.fn(() => "system") }));
vi.mock("@/server/business-dna/context", () => ({
  getBusinessDnaContext: vi.fn(async () => null),
  getClosedWeekdays: vi.fn(async () => new Set()),
}));
vi.mock("@/server/ai/rag", () => ({
  retrieveChunks: vi.fn(async () => []),
  extractValidCitations: vi.fn(() => []),
}));
// Within the plan (the plan check itself: ai-tools-create-contact.test.ts).
vi.mock("@/server/services/billing/entitlements", () => ({
  assertWithinLimit: vi.fn(async () => undefined),
  getEntitlements: vi.fn(async () => ({ plan: "FREE" })),
  getMonthUsage: vi.fn(async () => 0),
  recordUsage: vi.fn(async () => undefined),
  EntitlementError: class EntitlementError extends Error {},
}));
vi.mock("@/server/services/billing/ai-message-reservation", () => ({
  reserveAiMessage: vi.fn(async () => ({ key: "reservation", id: "r1", inFlightAhead: 0 })),
  releaseAiMessage: vi.fn(async () => undefined),
}));
vi.mock("@/server/services/conversations", () => ({
  attachDocumentsToConversation: vi.fn(async () => []),
  ensureConversationSummary: vi.fn(async () => null),
  generateTitle: vi.fn(async () => undefined),
  getConversationDocumentIds: vi.fn(async () => []),
}));
vi.mock("@/server/integrations/redis", () => {
  const evalScript = async (script: string, keys: string[], args: string[]) => {
    const key = keys[0]!;
    if (script === m.scripts.propose) {
      if (m.store.has(key)) return 0;
      const [org, user, conversation, tool, input, digest, expiresAt] = args;
      m.store.set(key, {
        org: org!,
        user: user!,
        conversation: conversation!,
        tool: tool!,
        input: input!,
        digest: digest!,
        expiresAt: expiresAt!,
        status: "pending",
      });
      return 1;
    }
    if (script === m.scripts.decide) {
      const [org, user, conversation, digest, decision, now] = args;
      const a = m.store.get(key);
      if (!a || a.org !== org || a.user !== user || a.conversation !== conversation) return [-1];
      if (Number(a.expiresAt) <= Number(now)) return [-1];
      if (a.status !== "pending") return [-3];
      if (a.digest !== digest) return [-4];
      a.status = decision!;
      return [1, a.tool, a.input];
    }
    throw new Error("unexpected script");
  };
  return {
    redis: { eval: evalScript },
    limitAiChat: vi.fn(async () => ({
      success: true,
      reset: Date.now() + 60_000,
      limit: 30,
      remaining: 29,
    })),
  };
});
vi.mock("@/i18n/routing", () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
  Link: ({ href, children, ...rest }: React.PropsWithChildren<{ href: string }>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/hooks/use-voice-conversation", () => ({
  useVoiceConversation: () => ({
    phase: "idle",
    active: false,
    error: null,
    notice: null,
    muted: false,
    elapsedMs: 0,
    remainingMs: null,
    start: vi.fn(),
    end: vi.fn(),
    toggleMute: vi.fn(),
    stopReply: vi.fn(),
    enableSpeech: vi.fn(),
    speechEnabledInSession: false,
    allowance: null,
    clearError: vi.fn(),
  }),
}));

import { DECIDE_ACTION_SCRIPT, PROPOSE_ACTION_SCRIPT } from "@/server/ai/tool-actions";
import { POST as chatRoute } from "@/app/api/v1/ai/chat/route";
import { POST as decideRoute } from "@/app/api/v1/ai/actions/[id]/route";
import { ChatView } from "@/components/chat/chat-view";

m.scripts = { propose: PROPOSE_ACTION_SCRIPT, decide: DECIDE_ACTION_SCRIPT };

const en = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../messages/en.json"), "utf8"));

/** Synthetic contact the model proposes. */
const PROPOSED = {
  firstName: "Maija",
  lastName: "Meikäläinen",
  email: "maija@example.com",
  phone: "+358401234567",
};

/** The browser's fetch, served by the app's own route handlers. */
async function serve(url: string, init?: RequestInit): Promise<Response> {
  // A same-origin request from the page (browsers add this header themselves).
  const headers = { ...(init?.headers as Record<string, string>), "sec-fetch-site": "same-origin" };
  // jsdom's AbortSignal isn't the server runtime's, so the stop button's
  // signal isn't passed on (stopping a reply isn't under test).
  const request = new Request(`http://localhost${url}`, {
    method: init?.method,
    body: init?.body,
    headers,
  });
  if (url === "/api/v1/ai/chat") return chatRoute(request);
  const decision = url.match(/^\/api\/v1\/ai\/actions\/([0-9a-f-]+)$/);
  if (decision) {
    m.decideRequests++;
    return decideRoute(request, { params: Promise.resolve({ id: decision[1]! }) });
  }
  throw new Error(`unexpected request ${url}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  m.store.clear();
  m.decideRequests = 0;
  m.contactCreate.mockResolvedValue({ id: "contact-1" });
  Element.prototype.scrollIntoView = vi.fn();
  sessionStorage.clear();
  // Typed chat only (the voice-conversation path isn't under test).
  vi.stubEnv("AI_VOICE_CONVERSATION_ENABLED", "");
  vi.stubGlobal("fetch", vi.fn(serve));
  // The model calls createContact once, then answers.
  m.streamClaude.mockImplementation(
    async ({
      callbacks,
    }: {
      callbacks: {
        onText: (d: string) => void;
        onToolUse: (n: string, i: unknown) => Promise<string>;
      };
    }) => {
      await callbacks.onToolUse("createContact", PROPOSED);
      callbacks.onText("Please confirm the contact.");
      return { tokensIn: 10, tokensOut: 5, stopReason: "end_turn" };
    },
  );
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const confirmButton = () => screen.queryByRole("button", { name: en.chat.actions.confirm });
const cancelButton = () => screen.queryByRole("button", { name: en.chat.actions.cancel });
const contactAudits = () =>
  m.audit.mock.calls.filter(
    (c) => (c as unknown as [unknown, { action: string }])[1].action === "contact.create",
  );

/** Open the chat, type a request, and let the reply (with its proposal) arrive. */
async function askToCreateContact() {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ChatView conversationId={CONV} initialMessages={[]} />
    </NextIntlClientProvider>,
  );
  const composer = screen.getByPlaceholderText(en.chat.placeholder) as HTMLTextAreaElement;
  fireEvent.change(composer, { target: { value: "Add Maija as a contact" } });
  await act(async () => {
    fireEvent.keyDown(composer, { key: "Enter", code: "Enter" });
  });
  // The real route streams the reply (dynamic imports, several awaits).
  await waitFor(() => expect(screen.getByText("Please confirm the contact.")).toBeTruthy(), {
    timeout: 5_000,
  });
  expect(m.streamClaude).toHaveBeenCalledTimes(1);
  // The model's call alone saved nothing.
  expect(m.contactCreate).not.toHaveBeenCalled();
  expect(confirmButton()).not.toBeNull();
}

describe("AI chat: creating a contact needs the user's confirmation", () => {
  it("the card shows exactly what will be saved; before confirming nothing is saved", async () => {
    await askToCreateContact();
    const text = document.body.textContent!;
    expect(text).toContain("Create contact Maija Meikäläinen");
    expect(text).toContain("Email: maija@example.com");
    expect(text).toContain("Phone: +358401234567");
    expect(text).toContain(en.chat.actions.nothingYet);
    expect(m.contactCreate).not.toHaveBeenCalled();
    expect(contactAudits()).toHaveLength(0);
    expect(m.decideRequests).toBe(0);
    // One pending action, stored for this org, user and conversation.
    expect([...m.store.values()]).toEqual([
      expect.objectContaining({
        org: ORG,
        user: USER,
        conversation: CONV,
        tool: "createContact",
        status: "pending",
      }),
    ]);
    // What is stored to run is what the card shows, plus the schema's default
    // `source` (metadata, not shown; see ai-tool-actions.test.ts).
    expect(JSON.parse([...m.store.values()][0]!.input!)).toEqual({
      ...PROPOSED,
      source: "ai-assistant",
    });
  });

  it("Confirm saves the shown contact exactly once (a double click and a replay don't save again)", async () => {
    await askToCreateContact();
    const confirm = confirmButton()!;
    await act(async () => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(en.chat.actions.result.done),
    );
    expect(confirmButton()).toBeNull();
    expect(m.decideRequests).toBe(1);
    expect(m.contactCreate).toHaveBeenCalledTimes(1);
    expect(m.contactCreate).toHaveBeenCalledWith({
      data: { organizationId: ORG, ...PROPOSED, source: "ai-assistant" },
    });
    expect(contactAudits()).toHaveLength(1);

    // The same decision sent again (refresh, back navigation) runs nothing.
    const [action] = [...m.store.entries()];
    const replay = await serve(`/api/v1/ai/actions/${action![0].replace("ai:action:", "")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        decision: "confirm",
        conversationId: CONV,
        digest: action![1].digest,
      }),
    });
    expect(replay.status).toBe(409);
    expect(m.contactCreate).toHaveBeenCalledTimes(1);
  });

  it("Cancel saves nothing, and the action can't be confirmed afterwards", async () => {
    await askToCreateContact();
    await act(async () => {
      fireEvent.click(cancelButton()!);
    });
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(en.chat.actions.result.canceled),
    );
    expect(confirmButton()).toBeNull();
    expect(m.decideRequests).toBe(1);

    const [action] = [...m.store.entries()];
    expect(action![1].status).toBe("canceled");
    const late = await serve(`/api/v1/ai/actions/${action![0].replace("ai:action:", "")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        decision: "confirm",
        conversationId: CONV,
        digest: action![1].digest,
      }),
    });
    expect(late.status).toBe(409);
    expect(m.contactCreate).not.toHaveBeenCalled();
    expect(contactAudits()).toHaveLength(0);
  });
});
