import { beforeEach, describe, expect, it, vi } from "vitest";

class FakePrismaKnownError extends Error {
  code: string;
  constructor(code: string) {
    super(`Prisma error ${code}`);
    this.code = code;
  }
}

const mocks = vi.hoisted(() => {
  return {
    verifyJobRequest: vi.fn(async (req: Request) => req.text()),
    workflowFindFirst: vi.fn(async (_args: unknown) => null as Record<string, unknown> | null),
    runCreate: vi.fn(async (_args: unknown) => ({}) as Record<string, unknown>),
    runUpdate: vi.fn(async (_args: unknown) => ({}) as Record<string, unknown>),
    runUpdateMany: vi.fn(async (_args: unknown) => ({ count: 1 })),
    runFindFirst: vi.fn(async (_args: unknown) => null as Record<string, unknown> | null),
    runFindFirstOrThrow: vi.fn(async (_args: unknown) => ({}) as Record<string, unknown>),
    // Step-execution ledger (src/app/api/v1/jobs/run-workflow/route.ts's
    // claimStep/completeStep). Defaulted in beforeEach so every existing
    // trigger-level test below (none of which exercise step-level replay
    // itself - see run-workflow-step-idempotency.test.ts for that) claims
    // fresh and completes normally, same as before this ledger existed.
    stepExecCreate: vi.fn(async (_args: unknown) => ({ id: "step-exec-1", startedAt: new Date() })),
    stepExecUpdate: vi.fn(async (_args: unknown) => ({}) as Record<string, unknown>),
    stepExecUpdateMany: vi.fn(async (_args: unknown) => ({ count: 1 })),
    stepExecFindFirst: vi.fn(async (_args: unknown) => null as Record<string, unknown> | null),
    stepExecFindFirstOrThrow: vi.fn(async (_args: unknown) => ({}) as Record<string, unknown>),
    contactFindFirst: vi.fn(async (_args: unknown) => ({
      id: "c0000001-0000-4000-8000-000000000001",
    })),
    activityCreate: vi.fn(async (_args: unknown) => ({})),
    notificationCreate: vi.fn(async (_args: unknown) => ({})),
    enqueue: vi.fn(async (..._args: unknown[]) => undefined),
    anthropicCreate: vi.fn(async (_args: unknown) => ({
      content: [{ type: "text", text: "ai output" }],
      usage: { output_tokens: 10 },
    })),
    sendEmail: vi.fn(async (_args: unknown) => undefined),
    recordUsage: vi.fn(async (..._args: unknown[]) => undefined),
  };
});

// Internal-only workflow scope off here (covered in workflow-internal-scope.test.ts).
vi.mock("@/server/services/feature-flags", () => ({
  isFeatureEnabled: vi.fn(async () => false),
  isRestrictionSet: vi.fn(async () => false),
}));
vi.mock("@/server/jobs/verify", () => ({ verifyJobRequest: mocks.verifyJobRequest }));
vi.mock("@/server/db/tenant", () => ({
  unscopedPrisma: {
    workflow: { findFirst: mocks.workflowFindFirst },
    workflowRun: {
      create: mocks.runCreate,
      update: mocks.runUpdate,
      updateMany: mocks.runUpdateMany,
      findFirst: mocks.runFindFirst,
      findFirstOrThrow: mocks.runFindFirstOrThrow,
    },
    workflowStepExecution: {
      create: mocks.stepExecCreate,
      update: mocks.stepExecUpdate,
      updateMany: mocks.stepExecUpdateMany,
      findFirst: mocks.stepExecFindFirst,
      findFirstOrThrow: mocks.stepExecFindFirstOrThrow,
    },
    contact: { findFirst: mocks.contactFindFirst },
    activity: { create: mocks.activityCreate },
    notification: { create: mocks.notificationCreate },
    // Recipients are current members (membership itself is covered by
    // run-workflow-recipient-membership.test.ts).
    organizationMember: { findFirst: vi.fn(async () => ({ id: "member-1" })) },
    // DB-local steps (crm.create_activity/notify.member) run their side
    // effect + step-completion update in one transaction; the same mocked
    // methods work fine as the `tx` client here since none of these tests
    // assert transactional atomicity itself (see
    // run-workflow-step-idempotency.test.ts for that).
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({
        activity: { create: mocks.activityCreate },
        notification: { create: mocks.notificationCreate },
        organizationMember: { findFirst: vi.fn(async () => ({ id: "member-1" })) },
        workflowStepExecution: {
          update: mocks.stepExecUpdate,
          updateMany: mocks.stepExecUpdateMany,
        },
      }),
    ),
  },
}));
// The organization is active (soft-deleted organizations are covered by
// run-workflow-deactivation.test.ts).
vi.mock("@/server/jobs/organization-guard", () => ({
  isOrganizationActive: async () => true,
  ORGANIZATION_INACTIVE: { skipped: "organization_inactive" },
}));
vi.mock("@/server/jobs/queue", () => ({ enqueue: mocks.enqueue }));
vi.mock("@/server/integrations/anthropic", () => ({
  anthropic: { messages: { create: mocks.anthropicCreate } },
}));
vi.mock("@/server/ai/router", () => ({
  routeModel: () => ({ model: "utility-model", maxTokens: 100 }),
}));
vi.mock("@/server/integrations/resend", () => ({ sendEmail: mocks.sendEmail }));
// Workflow email limits admit every send (covered by run-workflow-email-limits.test.ts).
vi.mock("@/server/integrations/redis", () => ({
  checkRateLimit: async () => ({ ok: true, limit: 1, remaining: 1, reset: 0 }),
}));
// A plan that includes workflows, with AI quota left (plan and quota gating
// are covered by run-workflow-ai-quota.test.ts).
vi.mock("@/server/services/billing/entitlements", () => ({
  recordUsage: mocks.recordUsage,
  getEntitlements: async () => ({ readOnly: false, activeWorkflows: 5 }),
}));
vi.mock("@/server/services/ai-spend", () => ({
  assertAiQuotaAvailable: async () => undefined,
  AiSpendError: class extends Error {},
}));

import { POST } from "@/app/api/v1/jobs/run-workflow/route";
import {
  CONTACT_MISSING_ERROR,
  CONTACT_MISSING_TEST_RUN_ERROR,
  CONTACT_NOT_FOUND_ERROR,
  EMAIL_IDEMPOTENCY_CONFLICT_ERROR,
  EMAIL_LIMIT_REACHED_ERROR_PREFIX,
  EMAIL_OUTCOME_UNKNOWN_ERROR,
  INVALID_RECIPIENT_ERROR_PREFIX,
} from "@/lib/workflows/run-failure";

/** A FAILED run is reclaimable only when its failure wasn't terminal. */
const RETRYABLE_FAILED_RUN = {
  status: "FAILED",
  OR: [
    { error: null },
    {
      NOT: {
        OR: [
          {
            error: {
              in: [
                CONTACT_MISSING_TEST_RUN_ERROR,
                CONTACT_MISSING_ERROR,
                CONTACT_NOT_FOUND_ERROR,
                "ai_quota_exceeded",
                EMAIL_IDEMPOTENCY_CONFLICT_ERROR,
                EMAIL_OUTCOME_UNKNOWN_ERROR,
              ],
            },
          },
          { error: { startsWith: INVALID_RECIPIENT_ERROR_PREFIX } },
          { error: { startsWith: EMAIL_LIMIT_REACHED_ERROR_PREFIX } },
        ],
      },
    },
  ],
};

/** A retryable failure a delivery completing the steps may take over (not an admin stop). */
const TAKEOVERABLE_FAILED_RUN = {
  AND: [RETRYABLE_FAILED_RUN, { OR: [{ error: null }, { NOT: { error: "step_not_allowed" } }] }],
};

const ORG = "11111111-1111-4111-8111-111111111111";
const WORKFLOW = "22222222-2222-4222-8222-222222222222";

function jobRequest(body: Record<string, unknown>): Request {
  return new Request("https://example.test/api/v1/jobs/run-workflow", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "upstash-signature": "sig" },
  });
}

function freshTriggerPayload(overrides: Record<string, unknown> = {}) {
  return {
    workflowId: WORKFLOW,
    orgId: ORG,
    triggerType: "booking.created",
    triggerData: { bookingId: "bk-1" },
    sourceEventKey: "booking.created:bk-1",
    ...overrides,
  };
}

function activeWorkflow(overrides: Record<string, unknown> = {}) {
  return {
    id: WORKFLOW,
    organizationId: ORG,
    name: "Notify on booking",
    isActive: true,
    createdById: "user-1",
    steps: [{ id: "s1", type: "notify.member", title: "New booking" }],
    ...overrides,
  };
}

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    workflowId: WORKFLOW,
    organizationId: ORG,
    status: "RUNNING",
    triggerData: {},
    stepResults: [],
    startedAt: new Date(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.verifyJobRequest.mockImplementation(async (req: Request) => req.text());
  mocks.workflowFindFirst.mockResolvedValue(activeWorkflow());
  mocks.runCreate.mockImplementation(async (rawArgs: unknown) => {
    const args = rawArgs as { data: Record<string, unknown> };
    return runRow({ id: "run-1", ...args.data });
  });
  mocks.runUpdate.mockResolvedValue(runRow());
  mocks.runUpdateMany.mockResolvedValue({ count: 1 });
  mocks.runFindFirst.mockResolvedValue(null);
  mocks.runFindFirstOrThrow.mockResolvedValue(runRow());
  mocks.contactFindFirst.mockResolvedValue({ id: "c0000001-0000-4000-8000-000000000001" });
});

async function post(body: Record<string, unknown>) {
  return POST(jobRequest(body));
}

describe("trigger-level idempotency: sequential duplicate delivery", () => {
  it("first delivery claims and runs the workflow; second identical delivery is suppressed as a duplicate", async () => {
    const first = await post(freshTriggerPayload());
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });
    expect(mocks.notificationCreate).toHaveBeenCalledTimes(1);
    // The run's success write: only while it is unfinished.
    expect(mocks.runUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: ORG,
          OR: [{ status: { in: ["RUNNING", "WAITING"] } }, TAKEOVERABLE_FAILED_RUN],
        }),
      }),
    );
    mocks.runUpdateMany.mockClear();

    // Second delivery of the exact same source event: create() now collides
    // (simulating the real unique constraint), and the existing row is
    // already SUCCEEDED (the first attempt completed above).
    mocks.runCreate.mockRejectedValueOnce(new FakePrismaKnownError("P2002"));
    mocks.runFindFirst.mockResolvedValueOnce(runRow({ status: "SUCCEEDED" }));

    const second = await post(freshTriggerPayload());
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ skipped: "duplicate_trigger", duplicate: true });
    // No second execution of the side effect.
    expect(mocks.notificationCreate).toHaveBeenCalledTimes(1);
    expect(mocks.runUpdateMany).not.toHaveBeenCalled();
  });
});

describe("trigger-level idempotency: concurrent duplicate delivery", () => {
  it("answers 409 (deliver again later) when the claim loses to an in-flight (non-stale) RUNNING row, so a killed run is reclaimed by a later retry", async () => {
    mocks.runCreate.mockRejectedValueOnce(new FakePrismaKnownError("P2002"));
    mocks.runFindFirst.mockResolvedValueOnce(runRow({ status: "RUNNING", startedAt: new Date() }));

    const res = await post(freshTriggerPayload());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "run_in_progress" });
    expect(mocks.runUpdateMany).not.toHaveBeenCalled();
    expect(mocks.notificationCreate).not.toHaveBeenCalled();
  });

  it("acknowledges (200) a run that already SUCCEEDED: nothing to retry", async () => {
    mocks.runCreate.mockRejectedValueOnce(new FakePrismaKnownError("P2002"));
    mocks.runFindFirst.mockResolvedValueOnce(runRow({ status: "SUCCEEDED" }));

    const res = await post(freshTriggerPayload());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ skipped: "duplicate_trigger", duplicate: true });
    expect(mocks.runUpdateMany).not.toHaveBeenCalled();
  });

  it("answers 409 when the atomic reclaim loses the race (count: 0): the winner is running it now", async () => {
    mocks.runCreate.mockRejectedValueOnce(new FakePrismaKnownError("P2002"));
    mocks.runFindFirst.mockResolvedValueOnce(runRow({ status: "FAILED" }));
    mocks.runUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await post(freshTriggerPayload());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "run_in_progress" });
    expect(mocks.notificationCreate).not.toHaveBeenCalled();
  });
});

describe("trigger-level idempotency: retry after FAILED", () => {
  it("reclaims a FAILED run and executes it (preserves QStash's existing retry-on-failure behavior)", async () => {
    mocks.runCreate.mockRejectedValueOnce(new FakePrismaKnownError("P2002"));
    mocks.runFindFirst.mockResolvedValueOnce(runRow({ status: "FAILED" }));
    mocks.runUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.runFindFirstOrThrow.mockResolvedValueOnce(runRow({ status: "RUNNING", stepResults: [] }));

    const res = await post(freshTriggerPayload());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.runUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: ORG,
          workflowId: WORKFLOW,
          sourceEventKey: "booking.created:bk-1",
          OR: [RETRYABLE_FAILED_RUN, { status: "RUNNING", startedAt: { lt: expect.any(Date) } }],
        }),
        data: expect.objectContaining({ status: "RUNNING" }),
      }),
    );
    expect(mocks.notificationCreate).toHaveBeenCalledTimes(1);
  });
});

describe("trigger-level idempotency: stale RUNNING reclaim (inferred crash)", () => {
  it("reclaims a RUNNING row older than the staleness window and executes it", async () => {
    mocks.runCreate.mockRejectedValueOnce(new FakePrismaKnownError("P2002"));
    mocks.runFindFirst.mockResolvedValueOnce(
      runRow({ status: "RUNNING", startedAt: new Date(Date.now() - 10 * 60_000) }), // 10 min old
    );
    mocks.runUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.runFindFirstOrThrow.mockResolvedValueOnce(runRow({ status: "RUNNING", stepResults: [] }));

    const res = await post(freshTriggerPayload());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    // The reclaim, once, then the run's success write.
    expect(mocks.runUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.runUpdateMany.mock.calls[0]![0]).toMatchObject({
      where: { sourceEventKey: expect.any(String) },
    });
    expect(mocks.runUpdateMany.mock.calls[1]![0]).toMatchObject({
      where: {
        organizationId: ORG,
        OR: [{ status: { in: ["RUNNING", "WAITING"] } }, TAKEOVERABLE_FAILED_RUN],
      },
    });
  });
});

describe("trigger-level idempotency: a WAITING run with its resume scheduled is never reclaimed", () => {
  it("treats a long-WAITING run whose latest step succeeded as in-flight, not stale/crashed", async () => {
    mocks.runCreate.mockRejectedValueOnce(new FakePrismaKnownError("P2002"));
    mocks.runFindFirst.mockResolvedValueOnce(
      runRow({ status: "WAITING", startedAt: new Date(Date.now() - 24 * 60 * 60_000) }), // 1 day
    );

    const res = await post(freshTriggerPayload());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ skipped: "duplicate_trigger", duplicate: false });
    // No unfinished latest step claim: the resume is scheduled, so the
    // guarded updateMany must not even be attempted, regardless of how long
    // the wait has been running. (A WAITING run whose latest claim is
    // unfinished: run-workflow.postgres.test.ts.)
    expect(mocks.stepExecFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: ORG }),
        orderBy: { startedAt: "desc" },
      }),
    );
    expect(mocks.runUpdateMany).not.toHaveBeenCalled();
  });
});

describe("trigger-level idempotency: genuinely distinct events are never suppressed", () => {
  it("a different sourceEventKey on the same workflow always claims and runs, even right after another event's duplicate", async () => {
    await post(freshTriggerPayload({ sourceEventKey: "booking.created:bk-1" }));
    const second = await post(
      freshTriggerPayload({
        sourceEventKey: "booking.created:bk-2",
        triggerData: { bookingId: "bk-2" },
      }),
    );

    expect(await second.json()).toEqual({ ok: true });
    expect(mocks.runCreate).toHaveBeenCalledTimes(2);
    expect(mocks.notificationCreate).toHaveBeenCalledTimes(2);
  });
});

describe("trigger-level idempotency: cross-tenant independence", () => {
  it("the same sourceEventKey in two different orgs claims and runs independently in both", async () => {
    const otherOrg = "99999999-9999-4999-8999-999999999999";
    mocks.workflowFindFirst.mockResolvedValue(activeWorkflow());

    const first = await post(freshTriggerPayload({ orgId: ORG }));
    const second = await post(freshTriggerPayload({ orgId: otherOrg }));

    expect(await first.json()).toEqual({ ok: true });
    expect(await second.json()).toEqual({ ok: true });
    expect(mocks.runCreate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ data: expect.objectContaining({ organizationId: ORG }) }),
    );
    expect(mocks.runCreate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ data: expect.objectContaining({ organizationId: otherOrg }) }),
    );
  });
});

describe("trigger-level idempotency: multiple workflows subscribed to the same event", () => {
  it("the same sourceEventKey against two different workflowIds claims and runs both", async () => {
    const otherWorkflow = "33333333-3333-4333-8333-333333333333";
    mocks.workflowFindFirst.mockImplementation(async (rawArgs: unknown) => {
      const args = rawArgs as { where: { id: string } };
      return activeWorkflow({ id: args.where.id });
    });

    const first = await post(freshTriggerPayload({ workflowId: WORKFLOW }));
    const second = await post(freshTriggerPayload({ workflowId: otherWorkflow }));

    expect(await first.json()).toEqual({ ok: true });
    expect(await second.json()).toEqual({ ok: true });
    expect(mocks.notificationCreate).toHaveBeenCalledTimes(2);
  });
});

describe("trigger-level idempotency: fail-closed on missing identity", () => {
  it("rejects a fresh trigger (no runId) that carries no sourceEventKey", async () => {
    const payload: Record<string, unknown> = freshTriggerPayload();
    delete payload.sourceEventKey;
    const res = await post(payload);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "missing sourceEventKey for fresh trigger" });
    expect(mocks.runCreate).not.toHaveBeenCalled();
  });
});

describe("trigger-level idempotency: resumes are unaffected by the claim path", () => {
  it("a wait.duration resume (runId present, no sourceEventKey) always proceeds via update(), never through claim/create", async () => {
    mocks.workflowFindFirst.mockResolvedValue(
      activeWorkflow({ steps: [{ id: "s1", type: "notify.member", title: "Resumed" }] }),
    );
    const runId = "44444444-4444-4444-8444-444444444444";
    mocks.runUpdate.mockResolvedValueOnce(runRow({ id: runId, stepResults: [] }));

    const res = await post({
      workflowId: WORKFLOW,
      orgId: ORG,
      triggerType: "booking.created",
      triggerData: {},
      runId,
      resumeFromIndex: 0,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.runCreate).not.toHaveBeenCalled();
    expect(mocks.runUpdate).toHaveBeenCalledWith({
      where: {
        id: runId,
        workflowId: WORKFLOW,
        organizationId: ORG,
        // A terminally failed or finished run is never resumed (see
        // run-workflow-contact-field), nor is a resume behind a later wait
        // step that already succeeded (none here; see run-workflow.postgres).
        OR: [{ status: { in: ["RUNNING", "WAITING"] } }, RETRYABLE_FAILED_RUN],
        stepExecutions: { none: { stepId: { in: [] }, status: "SUCCEEDED" } },
      },
      data: { status: "RUNNING" },
    });
  });

  it("a resume whose runId belongs to another workflow or org is skipped without running any step", async () => {
    mocks.workflowFindFirst.mockResolvedValue(activeWorkflow());
    // Prisma throws P2025 when the bound where clause matches no run.
    mocks.runUpdate.mockRejectedValueOnce(new FakePrismaKnownError("P2025"));

    const res = await post({
      workflowId: WORKFLOW,
      orgId: ORG,
      triggerType: "booking.created",
      triggerData: {},
      runId: "55555555-5555-4555-8555-555555555555",
      resumeFromIndex: 0,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ skipped: "run not found for workflow" });
    expect(mocks.runUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.stepExecCreate).not.toHaveBeenCalled();
    expect(mocks.notificationCreate).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("a resume update failing for any other reason still surfaces as an error (QStash retries)", async () => {
    mocks.workflowFindFirst.mockResolvedValue(activeWorkflow());
    mocks.runUpdate.mockRejectedValueOnce(new FakePrismaKnownError("P1001"));

    await expect(
      post({
        workflowId: WORKFLOW,
        orgId: ORG,
        triggerType: "booking.created",
        triggerData: {},
        runId: "55555555-5555-4555-8555-555555555555",
        resumeFromIndex: 0,
      }),
    ).rejects.toThrow(/P1001/);
  });
});

describe("booking triggers: the default CRM step reaches the trigger's contact", () => {
  // The builder's default for crm.create_activity is contactIdVar "trigger.contactId".
  const crmWorkflow = () =>
    activeWorkflow({
      steps: [
        {
          id: "s1",
          type: "crm.create_activity",
          contactIdVar: "trigger.contactId",
          activityType: "TASK",
          subject: "Follow up",
        },
      ],
    });

  it.each(["booking.created", "booking.canceled", "booking.rescheduled"])(
    "%s: creates the activity on the trigger's contact, in this organization",
    async (triggerType) => {
      mocks.workflowFindFirst.mockResolvedValue(crmWorkflow());

      await post(
        freshTriggerPayload({
          triggerType,
          triggerData: { bookingId: "bk-1", contactId: "c0000001-0000-4000-8000-000000000001" },
          sourceEventKey: `${triggerType}:bk-1`,
        }),
      );

      expect(mocks.contactFindFirst).toHaveBeenCalledWith({
        where: { id: "c0000001-0000-4000-8000-000000000001", organizationId: ORG },
      });
      expect(mocks.activityCreate).toHaveBeenCalledTimes(1);
      expect(mocks.activityCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organizationId: ORG,
          contactId: "c0000001-0000-4000-8000-000000000001",
        }),
      });
    },
  );

  it("a contactId that isn't in this organization creates no activity", async () => {
    mocks.workflowFindFirst.mockResolvedValue(crmWorkflow());
    // The org-scoped lookup finds nothing for another organization's contact.
    mocks.contactFindFirst.mockResolvedValueOnce(null as never);

    await post(
      freshTriggerPayload({
        triggerType: "booking.canceled",
        triggerData: { bookingId: "bk-1", contactId: "c0000009-0000-4000-8000-000000000009" },
        sourceEventKey: "booking.canceled:bk-1",
      }),
    ).catch(() => undefined);

    expect(mocks.contactFindFirst).toHaveBeenCalledWith({
      where: { id: "c0000009-0000-4000-8000-000000000009", organizationId: ORG },
    });
    expect(mocks.activityCreate).not.toHaveBeenCalled();
  });
});

describe("trigger-level idempotency: representative side-effect proof", () => {
  it("crm.create_activity runs exactly once across a duplicate delivery pair", async () => {
    mocks.workflowFindFirst.mockResolvedValue(
      activeWorkflow({
        steps: [
          {
            id: "s1",
            type: "crm.create_activity",
            contactIdVar: "trigger.contactId",
            activityType: "MEETING",
            subject: "Booked",
          },
        ],
      }),
    );

    await post(
      freshTriggerPayload({ triggerData: { contactId: "c0000001-0000-4000-8000-000000000001" } }),
    );
    expect(mocks.activityCreate).toHaveBeenCalledTimes(1);

    mocks.runCreate.mockRejectedValueOnce(new FakePrismaKnownError("P2002"));
    mocks.runFindFirst.mockResolvedValueOnce(runRow({ status: "SUCCEEDED" }));
    await post(
      freshTriggerPayload({ triggerData: { contactId: "c0000001-0000-4000-8000-000000000001" } }),
    );

    expect(mocks.activityCreate).toHaveBeenCalledTimes(1);
  });
});
