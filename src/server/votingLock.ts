import { type Prisma } from "@prisma/client";

const CURRENT_EVENT_STATE_LOCK_ID = 6_463_656_679_425_217n;

export async function lockCurrentEventState(prisma: Prisma.TransactionClient) {
  await prisma.$queryRaw`
    SELECT pg_advisory_xact_lock(${CURRENT_EVENT_STATE_LOCK_ID}) IS NULL AS "locked"
  `;
}

// Every vote, and every change to what votes may do (phase, live state, voter
// exclusions, settings, winners), holds this lock for its event.
//
// By default it is exclusive: no vote can run until the transaction commits,
// and the transaction waits for votes in progress. Admin paths use this form.
//
// A transaction that changes only one attendee's votes passes
// `{ onlyVotesOf: attendeeId }`. It then shares the event lock with other
// voters (still excluded by the exclusive form) and takes an exclusive lock
// for that attendee. Every vote rule (allowance, one pick per award, unique
// vote rows) concerns a single attendee's votes, so that lock covers them. The
// attendee lock uses the two-key form, which can't collide with event locks.
export async function lockVotingEvent(
  prisma: Prisma.TransactionClient,
  eventId: string,
  scope?: { onlyVotesOf: string },
) {
  if (!scope) {
    await prisma.$queryRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${eventId}, 0)) IS NULL AS "locked"
    `;
    return;
  }
  await prisma.$queryRaw`
    SELECT
      pg_advisory_xact_lock_shared(hashtextextended(${eventId}, 0)) IS NULL AS "event",
      pg_advisory_xact_lock(hashtext(${eventId}), hashtext(${scope.onlyVotesOf})) IS NULL AS "voter"
  `;
}
