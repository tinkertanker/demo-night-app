import { Prisma } from "@prisma/client";
import { TRPCError } from "@trpc/server";

import { eventConfigSchema } from "~/lib/types/eventConfig";
import { attendeeNameSchema } from "~/lib/voters";
import { db } from "~/server/db";

export function countedVotesWhere(eventId: string): Prisma.VoteWhereInput {
  return {
    eventId,
    attendee: { excludedFromEvents: { none: { id: eventId } } },
  };
}

export type VoteSummary = {
  // Per-demo totals of counted votes; votes without a demo are left out.
  demos: { demoId: string; votes: number; amount: number }[];
  votes: number;
  voters: number;
  // Attendees and votes that allocate a positive amount to a demo.
  investors: number;
  allocations: number;
};

export function emptyVoteSummary(): VoteSummary {
  return { demos: [], votes: 0, voters: 0, investors: 0, allocations: 0 };
}

// Aggregates the votes countedVotesWhere(eventId) selects for one award in a
// single query. "_ExcludedVoters" is the Attendee.excludedFromEvents relation
// table (A = attendee id, B = event id).
export async function getVoteSummary(
  awardId: string,
  eventId: string,
): Promise<VoteSummary> {
  const counted = Prisma.sql`
    v."awardId" = ${awardId} AND v."eventId" = ${eventId}
    AND NOT EXISTS (
      SELECT 1 FROM "_ExcludedVoters" x
      WHERE x."A" = v."attendeeId" AND x."B" = ${eventId}
    )`;
  // Two plain hash aggregates over Vote; a shared materialized CTE was slower.
  const [row] = await db.$queryRaw<VoteSummary[]>(Prisma.sql`
    SELECT
      (SELECT COALESCE(json_agg(d), '[]'::json) FROM (
        SELECT v."demoId", count(*)::int AS votes,
          COALESCE(sum(v."amount"), 0)::float8 AS amount
        FROM "Vote" v
        WHERE ${counted} AND v."demoId" IS NOT NULL
        GROUP BY v."demoId"
      ) d) AS demos,
      t.*
    FROM (
      SELECT COALESCE(sum(p.votes), 0)::int AS votes,
        count(*)::int AS voters,
        (count(*) FILTER (WHERE p.allocations > 0))::int AS investors,
        COALESCE(sum(p.allocations), 0)::int AS allocations
      FROM (
        SELECT count(*) AS votes,
          count(*) FILTER (
            WHERE v."demoId" IS NOT NULL AND v."amount" > 0
          ) AS allocations
        FROM "Vote" v
        WHERE ${counted}
        GROUP BY v."attendeeId"
      ) p
    ) t
  `);
  return row ?? emptyVoteSummary();
}

export async function voterEligibility(
  prisma: Prisma.TransactionClient,
  eventId: string,
  attendeeId: string,
) {
  const attendee = await prisma.attendee.findFirst({
    where: { id: attendeeId, events: { some: { id: eventId } } },
    select: {
      name: true,
      events: { where: { id: eventId }, select: { config: true } },
      excludedFromEvents: { where: { id: eventId }, select: { id: true } },
    },
  });
  if (!attendee) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Attendee not found in this event",
    });
  }
  const config = eventConfigSchema.parse(attendee.events[0]?.config);
  return {
    excluded: attendee.excludedFromEvents.length > 0,
    nameRequired:
      config.isPitchNight &&
      !attendeeNameSchema.safeParse(attendee.name).success,
  };
}

export async function assertVoterCanVote(
  prisma: Prisma.TransactionClient,
  eventId: string,
  attendeeId: string,
) {
  assertEligible(await voterEligibility(prisma, eventId, attendeeId));
}

export function assertEligible(eligibility: {
  excluded: boolean;
  nameRequired: boolean;
}) {
  if (eligibility.excluded) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Your votes are excluded from this event. Please speak to the organiser.",
    });
  }
  if (eligibility.nameRequired) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Please enter your name before voting",
    });
  }
}
