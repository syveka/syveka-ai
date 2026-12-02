import "server-only";

import type { Prisma } from "@/generated/prisma/client/client";

/**
 * Transaction-scoped Postgres advisory locks that serialize concurrent
 * check-then-write booking flows. Postgres's default READ COMMITTED isolation
 * lets two concurrent transactions each run a "is this slot free" SELECT
 * before either commits its INSERT - neither sees the other's uncommitted
 * write, so both pass the check. Taking one of these locks as the first
 * statement in the transaction, before the conflict check, forces a second
 * concurrent transaction to wait here until the first commits or rolls back,
 * so its own check correctly observes whatever the first just committed.
 *
 * Both use `pg_advisory_xact_lock` (not the session-scoped `pg_advisory_lock`),
 * so the lock is always auto-released at transaction end - no schema change,
 * no leak path.
 */

/**
 * Serializes bookings for one specific calendar owner within an organization.
 * Used by the guest-facing public booking flow (src/server/services/booking.ts),
 * where each booking type has one real owner and different owners' calendars
 * are independent, so unrelated owners must not block each other.
 */
export async function lockOwnerCalendar(
  tx: Prisma.TransactionClient,
  orgId: string,
  ownerId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orgId}), hashtext(${ownerId}))`;
}

/**
 * Serializes bookings against an organization's single shared calendar - no
 * owner scoping. Used by the AI `bookMeeting`/`getCalendarAvailability` tools
 * (src/server/ai/tools/index.ts), which intentionally treat "the company
 * calendar" as one bookable resource: their conflict checks are organization-
 * wide, not per-owner (CalendarEvent.ownerId is left null on AI-created
 * events), so the lock must match that scope to actually close the race.
 *
 * Guest bookings and reschedules take this lock too, before their
 * lockOwnerCalendar (lockBookingCalendars in src/server/services/booking.ts):
 * an AI-booked event counts as its creator's busy time there, so the two
 * flows must serialize on one domain. Always take this lock before any owner
 * lock. See docs/DECISIONS.md.
 *
 * The wait is bounded at 3 s, inside Prisma's 5 s interactive-transaction limit.
 * An unbounded wait outlives that limit while holding the instance's only
 * connection (src/server/db/prisma.ts), and ends in a generic failure. The limit
 * is set in the same statement, by the subquery that runs first, and lasts to
 * the end of the transaction. The caller decides how to report CalendarBusyError.
 */
export async function lockOrgCalendar(tx: Prisma.TransactionClient, orgId: string): Promise<void> {
  try {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orgId}), 0) FROM (SELECT set_config('lock_timeout', '3000ms', true) OFFSET 0) AS bounded_wait`;
  } catch (error) {
    if (isLockTimeout(error)) throw new CalendarBusyError();
    throw error;
  }
}

/** The organization calendar stayed locked past the wait limit. Nothing was written. */
export class CalendarBusyError extends Error {
  constructor() {
    super("Timed out waiting for the organization calendar lock");
    this.name = "CalendarBusyError";
  }
}

const LOCK_NOT_AVAILABLE = "55P03";

/** Prisma reports a Postgres lock_timeout as P2010, with the SQLSTATE in its driver cause. */
function isLockTimeout(error: unknown): boolean {
  const failure = error as {
    code?: string;
    meta?: { driverAdapterError?: { cause?: { originalCode?: string } } };
  } | null;
  return (
    failure?.code === "P2010" &&
    failure.meta?.driverAdapterError?.cause?.originalCode === LOCK_NOT_AVAILABLE
  );
}

/**
 * Serializes the Contact find-then-create critical section in
 * createPublicBooking() (src/server/services/booking.ts) for one
 * (organization, guest email) pair. Found necessary during PR #91 review:
 * lockOwnerCalendar()'s advisory lock is keyed on (orgId, ownerId), so two
 * concurrent bookings for *different* booking types (different owners)
 * within the same org - a real scenario, e.g. two services booked at once
 * by the same brand-new customer - are never serialized against each
 * other, and a bare find-then-create can commit two Contact rows for the
 * same new email. Reproduced with a deterministic real-Postgres test before
 * this fix, confirmed closed after it.
 *
 * A single combined hashtext() over "orgId:email" (not two separate
 * hashtext() calls) with a fixed second key (`1`) keeps this lock domain
 * fully distinct from lockOwnerCalendar's (hashtext(orgId), hashtext(ownerId))
 * and lockOrgCalendar's (hashtext(orgId), 0) - a same-org booking and a
 * same-org contact-email claim can never accidentally collide on the same
 * two-key advisory lock.
 */
export async function lockContactEmail(
  tx: Prisma.TransactionClient,
  orgId: string,
  email: string,
): Promise<void> {
  // Case-insensitive, like the contact match it protects: two bookings for
  // "Anna@Salon.fi" and "anna@salon.fi" must serialize on the same lock.
  const key = email.trim().toLowerCase();
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orgId} || ':' || ${key}), 1)`;
}

/**
 * Serializes the post-call job's contact find-then-create
 * (src/app/api/v1/jobs/post-call/route.ts) for one (organization, caller)
 * pair, keyed by the caller's canonical number (src/lib/crm/phone-identity.ts).
 * Two different calls from the same new caller, processed at once, would
 * otherwise each find no contact and each create one; the job's per-call lock
 * doesn't serialize different calls. Fixed second key `4`, distinct from the
 * other lock domains here (`0`-`2`) and the seat lock (`3`).
 */
export async function lockContactPhone(
  tx: Prisma.TransactionClient,
  orgId: string,
  canonicalPhone: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orgId} || ':' || ${canonicalPhone}), 4)`;
}

/**
 * Serializes the phone-number check-then-write critical section in
 * attachPhoneNumber() (src/server/services/voice.ts) for one specific real
 * phone number -- deliberately NOT org-scoped, unlike the locks above: a
 * real external phone number can never legitimately belong to two different
 * Syveka organizations at once, so the lock (and the duplicate-owner check
 * it protects) is keyed on the number alone. Fixed second key `2`, distinct
 * from lockOrgCalendar's `0` and lockContactEmail's `1`.
 */
export async function lockPhoneNumber(
  tx: Prisma.TransactionClient,
  phoneNumber: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${phoneNumber}), 2)`;
}

/**
 * Locks the (organization, user) membership row and the organization row
 * FOR SHARE, and returns the member's role, or null when the user isn't a
 * current member of a non-deleted organization.
 *
 * Calendar data persisted on a user's behalf (OAuth credentials, refreshed
 * tokens, imported events), and new public bookings for a booking type the
 * user owns (lockBookableBookingType), are written in the same transaction,
 * after this call. Under READ COMMITTED, that makes the write and a concurrent removal
 * mutually exclusive rather than merely checked:
 * - removeMember()'s DELETE of the membership row conflicts with FOR SHARE,
 *   so a removal waits until a writer that already holds the lock commits.
 *   Its own invalidation of the user's connections runs after that DELETE,
 *   so it sees, and clears, whatever the writer committed;
 * - a writer that reaches this lock while the removal is uncommitted waits,
 *   then re-reads the row; a committed DELETE leaves no row, so this returns
 *   null and the writer persists nothing;
 * - soft-deleting the organization (an UPDATE of its row) conflicts with
 *   FOR SHARE the same way, and a deleted organization returns null.
 * Lock order is always membership/organization, then calendar_connections
 * (lockActiveCalendarConnection), matching removeMember()'s DELETE-then-
 * UPDATE order, so the two can't deadlock.
 */
export async function lockCalendarMember(
  tx: Prisma.TransactionClient,
  orgId: string,
  userId: string,
): Promise<string | null> {
  const rows = await tx.$queryRaw<Array<{ role: string }>>`
    SELECT m.role::text AS role
    FROM organization_members m
    JOIN organizations o ON o.id = m.organization_id
    WHERE m.organization_id = ${orgId}::uuid
      AND m.user_id = ${userId}::uuid
      AND o.deleted_at IS NULL
    FOR SHARE OF m, o`;
  return rows[0]?.role ?? null;
}

/**
 * Locks one of the user's calendar connections, which must still be usable
 * (not DISCONNECTED, credentials present), and returns whether it is. Call
 * after lockCalendarMember() in the same transaction. `forUpdate` is for
 * transactions that then write the connection row itself (token refresh);
 * FOR SHARE otherwise, so concurrent syncs of one connection don't block
 * each other.
 */
export async function lockActiveCalendarConnection(
  tx: Prisma.TransactionClient,
  params: { connectionId: string; orgId: string; userId: string; forUpdate?: boolean },
): Promise<boolean> {
  const rows = params.forUpdate
    ? await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM calendar_connections
        WHERE id = ${params.connectionId}::uuid
          AND organization_id = ${params.orgId}::uuid
          AND user_id = ${params.userId}::uuid
          AND status <> 'DISCONNECTED'
          AND access_token_enc IS NOT NULL
        FOR UPDATE`
    : await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM calendar_connections
        WHERE id = ${params.connectionId}::uuid
          AND organization_id = ${params.orgId}::uuid
          AND user_id = ${params.userId}::uuid
          AND status <> 'DISCONNECTED'
          AND access_token_enc IS NOT NULL
        FOR SHARE`;
  return rows.length > 0;
}

/**
 * Locks a booking type FOR SHARE and returns whether it can take a new
 * public booking: active, not deleted, in its organization, owned by
 * `ownerId`. Call after lockCalendarMember(tx, orgId, ownerId) in the same
 * transaction, which locks the owner's membership and the organization.
 *
 * removeMember() deletes the membership row and then disables the owner's
 * booking types (an UPDATE of these rows) in one transaction. Both orders
 * therefore serialize: a booking holding these locks makes the removal wait
 * and commits first; a removal that got there first makes the booking wait,
 * after which the membership row is gone and nothing is booked. The order
 * here (membership/organization rows, then the booking type row) matches
 * the removal's (membership DELETE, then booking type UPDATE).
 */
export async function lockBookableBookingType(
  tx: Prisma.TransactionClient,
  params: { bookingTypeId: string; orgId: string; ownerId: string },
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM booking_types
    WHERE id = ${params.bookingTypeId}::uuid
      AND organization_id = ${params.orgId}::uuid
      AND owner_id = ${params.ownerId}::uuid
      AND is_active
      AND deleted_at IS NULL
    FOR SHARE`;
  return rows.length > 0;
}
