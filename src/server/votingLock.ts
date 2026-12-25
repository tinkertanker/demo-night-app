import { type Prisma } from "@prisma/client";

const CURRENT_EVENT_STATE_LOCK_ID = 6_463_656_679_425_217n;

export async function lockCurrentEventState(prisma: Prisma.TransactionClient) {
  await prisma.$queryRaw`
    SELECT pg_advisory_xact_lock(${CURRENT_EVENT_STATE_LOCK_ID}) IS NULL AS "locked"
  `;
}

// Excludes every vote in the event while the transaction changes its state
// (phase, voter exclusions, settings, winners).
export async function lockVotingEvent(
  prisma: Prisma.TransactionClient,
  eventId: string,
) {
  await prisma.$queryRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${eventId}, 0)) IS NULL AS "locked"
  `;
}

// Taken by a voter's own vote changes. Every vote rule (allowance, one pick per
// award, unique vote rows) concerns a single attendee's votes, so votes by
// different attendees run in parallel: they share the event lock, which still
// waits for and blocks lockVotingEvent, and queue only on the attendee's lock.
// The attendee lock uses the two-key form, so it can't collide with the
// single-key event locks.
export async function lockVoter(
  prisma: Prisma.TransactionClient,
  eventId: string,
  attendeeId: string,
) {
  await prisma.$queryRaw`
    SELECT
      pg_advisory_xact_lock_shared(hashtextextended(${eventId}, 0)) IS NULL AS "event",
      pg_advisory_xact_lock(hashtext(${eventId}), hashtext(${attendeeId})) IS NULL AS "voter"
  `;
}
