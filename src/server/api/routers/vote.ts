import { type Prisma } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { stickerAwardId } from "~/lib/types/award";
import { eventConfigSchema, votingSettings } from "~/lib/types/eventConfig";
import { attendeeNameSchema } from "~/lib/voters";
import { createTRPCRouter, publicProcedure } from "~/server/api/trpc";
import { db } from "~/server/db";
import { EventPhase, getLiveEvent } from "~/server/liveEvent";
import {
  assertEligible,
  assertVoterCanVote,
  countedVotesWhere,
} from "~/server/voterEligibility";
import { lockVotingEvent } from "~/server/votingLock";

export const voteRouter = createTRPCRouter({
  all: publicProcedure
    .input(
      z.object({
        eventId: z.string(),
        attendeeId: z.string(),
      }),
    )
    .query(async ({ input }) => {
      const votes = await db.vote.findMany({
        where: { eventId: input.eventId, attendeeId: input.attendeeId },
      });
      // Group votes by awardId - for demo nights returns single vote, for pitch nights returns array
      return votes;
    }),
  upsert: publicProcedure
    .input(
      z.object({
        eventId: z.string(),
        attendeeId: z.string(),
        awardId: z.string(),
        demoId: z.string().nullable(),
        amount: z.number().int().nonnegative().nullable().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      try {
        return await db.$transaction(async (prisma) => {
          await lockVotingEvent(prisma, input.eventId, {
            onlyVotesOf: input.attendeeId,
          });
          const { settings, allocatedInEvent, allocatedToAward } =
            await checkVote(prisma, input);
          if (settings.weighted && input.demoId && input.amount == null) {
            throw badRequest("An allocation amount is required");
          }
          if (!settings.weighted && input.amount != null) {
            throw badRequest("This event uses award votes, not allocations");
          }
          if (
            settings.mode === "stickers" &&
            input.amount != null &&
            input.amount > 1
          ) {
            throw badRequest("Give at most one favourite sticker per project");
          }

          // Validate investment amount if provided
          if (input.amount !== null && input.amount !== undefined) {
            if (input.amount % settings.step !== 0) {
              throw badRequest(
                `Use increments of ${settings.format(settings.step)}`,
              );
            }
            if (input.amount < 0) {
              throw badRequest("Investment amount cannot be negative");
            }

            // Check total allocated doesn't exceed $100k for this award
            const totalAllocated =
              settings.mode === "stickers"
                ? allocatedInEvent
                : allocatedToAward;

            if (totalAllocated + input.amount > settings.budget) {
              const remaining = settings.budget - totalAllocated;
              throw badRequest(
                `That would go over your allowance of ${settings.format(settings.budget)}. You have ${settings.format(remaining)} left.`,
              );
            }
          }

          if (input.demoId && input.amount === 0) {
            await prisma.vote.deleteMany({
              where: {
                eventId: input.eventId,
                attendeeId: input.attendeeId,
                awardId: input.awardId,
                demoId: input.demoId,
              },
            });
            return null;
          }

          // Use the new compound unique key that includes demoId
          // If demoId is null, we need to delete any existing vote for this award (demo night clearing vote)
          if (input.demoId === null) {
            // For demo nights: delete existing vote for this award if clearing selection
            await prisma.vote.deleteMany({
              where: {
                eventId: input.eventId,
                attendeeId: input.attendeeId,
                awardId: input.awardId,
              },
            });
            return null as any; // Return null when clearing vote
          }

          if (!settings.weighted) {
            // Replace the award's pick and, outside Categories, move this
            // project from any other award in the same locked transaction.
            await prisma.vote.deleteMany({
              where: {
                eventId: input.eventId,
                attendeeId: input.attendeeId,
                OR: [
                  { awardId: input.awardId, demoId: { not: input.demoId } },
                  ...(!settings.categories
                    ? [
                        {
                          awardId: { not: input.awardId },
                          demoId: input.demoId,
                        },
                      ]
                    : []),
                ],
              },
            });
          }
          // For valid votes (demoId is not null), upsert the vote
          return prisma.vote.upsert({
            where: {
              eventId_attendeeId_awardId_demoId: {
                eventId: input.eventId,
                attendeeId: input.attendeeId,
                awardId: input.awardId,
                demoId: input.demoId,
              },
            },
            create: { ...input },
            update: { ...input },
          });
        });
      } catch (error: any) {
        if (error.code === "P2002") {
          throw new Error("Cannot vote for the same award twice");
        }
        throw error;
      }
    }),
  getTotalInvestments: publicProcedure
    .input(
      z.object({
        eventId: z.string(),
        awardId: z.string(),
      }),
    )
    .query(async ({ input }) => {
      const event = await db.event.findUniqueOrThrow({
        where: { id: input.eventId },
        select: { config: true },
      });
      if (!votingSettings(event.config).showResults) return {};
      const votes = await db.vote.findMany({
        where: {
          ...countedVotesWhere(input.eventId),
          awardId: input.awardId,
        },
        select: {
          demoId: true,
          amount: true,
        },
      });

      const investmentsByDemo = votes.reduce(
        (acc, vote) => {
          if (vote.demoId && vote.amount) {
            acc[vote.demoId] = (acc[vote.demoId] ?? 0) + vote.amount;
          }
          return acc;
        },
        {} as Record<string, number>,
      );

      return investmentsByDemo;
    }),
  delete: publicProcedure.input(z.string()).mutation(async ({ input }) => {
    return db.$transaction(async (prisma) => {
      const vote = await prisma.vote.findUniqueOrThrow({
        where: { id: input },
        select: { eventId: true, attendeeId: true },
      });
      await lockVotingEvent(prisma, vote.eventId, {
        onlyVotesOf: vote.attendeeId,
      });
      await assertVotingIsOpen(prisma, vote.eventId);
      await assertVoterCanVote(prisma, vote.eventId, vote.attendeeId);
      return prisma.vote.delete({
        where: { id: input },
      });
    });
  }),
});

// Rejected input is the voter's mistake, so report it as a 400 with a
// message the ballot can show, not a 500.
function badRequest(message: string) {
  return new TRPCError({ code: "BAD_REQUEST", message });
}

async function assertVotingIsOpen(
  prisma: Prisma.TransactionClient,
  eventId: string,
) {
  const [event, liveEvent] = await Promise.all([
    prisma.event.findUniqueOrThrow({
      where: { id: eventId },
      select: { livePhase: true },
    }),
    getLiveEvent(eventId, prisma),
  ]);
  let livePhase = event.livePhase;

  if (livePhase === null && liveEvent) {
    livePhase = liveEvent.phase;
    await prisma.event.update({
      where: { id: eventId },
      data: { livePhase },
    });
  }

  // livePhase is kept when an event is stopped (so restarting resumes it), so
  // also require the event to still be live.
  if (!liveEvent || livePhase !== EventPhase.Voting) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Voting is closed",
    });
  }
}

// The checks of assertVotingIsOpen, the vote's award, project and voter
// belonging to the event, and assertVoterCanVote, plus the voter's current
// allocations, in one query: votes queue on the voter's lock, so each round
// trip while holding it adds to every queued vote's wait.
async function checkVote(
  prisma: Prisma.TransactionClient,
  input: {
    eventId: string;
    attendeeId: string;
    awardId: string;
    demoId: string | null;
    amount?: number | null;
  },
) {
  const [row] = await prisma.$queryRaw<
    {
      livePhase: number | null;
      config: unknown;
      liveEventPhase: number | null;
      isLive: boolean;
      awards: { id: string; votable: boolean; winnerRank: number | null }[];
      demoInEvent: boolean;
      voterInEvent: boolean;
      voterName: string | null;
      excluded: boolean;
      allocatedInEvent: number;
      allocatedToAward: number;
    }[]
  >`
    SELECT
      e."livePhase",
      e."config",
      le."phase" AS "liveEventPhase",
      le."eventId" IS NOT NULL AS "isLive",
      COALESCE(
        (
          SELECT json_agg(
            json_build_object('id', a."id", 'votable', a."votable", 'winnerRank', a."winnerRank")
            ORDER BY a."index", a."id"
          )
          FROM "Award" a
          WHERE a."eventId" = e."id"
        ),
        '[]'::json
      ) AS "awards",
      EXISTS (
        SELECT 1 FROM "Demo" d
        WHERE d."id" = ${input.demoId}::text
          AND d."eventId" = e."id"
          AND (${input.amount === 0}::boolean OR d."votable")
      ) AS "demoInEvent",
      voter."id" IS NOT NULL AS "voterInEvent",
      voter."name" AS "voterName",
      EXISTS (
        SELECT 1 FROM "_ExcludedVoters" x
        WHERE x."A" = ${input.attendeeId} AND x."B" = e."id"
      ) AS "excluded",
      (
        SELECT COALESCE(SUM(v."amount"), 0)::int FROM "Vote" v
        WHERE v."eventId" = e."id"
          AND v."attendeeId" = ${input.attendeeId}
          AND v."demoId" IS DISTINCT FROM ${input.demoId}::text
      ) AS "allocatedInEvent",
      (
        SELECT COALESCE(SUM(v."amount"), 0)::int FROM "Vote" v
        WHERE v."eventId" = e."id"
          AND v."attendeeId" = ${input.attendeeId}
          AND v."awardId" = ${input.awardId}
          AND v."demoId" IS DISTINCT FROM ${input.demoId}::text
      ) AS "allocatedToAward"
    FROM "Event" e
    LEFT JOIN "LiveEvent" le ON le."eventId" = e."id"
    LEFT JOIN LATERAL (
      SELECT at."id", at."name"
      FROM "Attendee" at
      JOIN "_AttendeeToEvent" ae ON ae."A" = at."id" AND ae."B" = e."id"
      WHERE at."id" = ${input.attendeeId}
    ) voter ON true
    WHERE e."id" = ${input.eventId}
  `;
  if (!row) {
    // Throw the same not-found error as the separate checks did
    await prisma.event.findUniqueOrThrow({
      where: { id: input.eventId },
      select: { id: true },
    });
    throw new Error("Event not found");
  }

  // assertVotingIsOpen
  let livePhase = row.livePhase;
  if (livePhase === null && row.isLive) {
    livePhase = row.liveEventPhase;
    await prisma.event.update({
      where: { id: input.eventId },
      data: { livePhase },
    });
  }
  if (!row.isLive || livePhase !== EventPhase.Voting) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Voting is closed",
    });
  }

  // The vote's award, project and voter belong to the event
  const award = row.awards.find((award) => award.id === input.awardId);
  if (!award || (!!input.demoId && !row.demoInEvent) || !row.voterInEvent) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Vote does not belong to this event",
    });
  }
  if (
    !award.votable ||
    (votingSettings(row.config).mode === "stickers" &&
      award.id !== stickerAwardId(row.awards))
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This award is not open for voting",
    });
  }

  // assertVoterCanVote
  assertEligible({
    excluded: row.excluded,
    nameRequired:
      eventConfigSchema.parse(row.config).isPitchNight &&
      !attendeeNameSchema.safeParse(row.voterName).success,
  });

  return {
    settings: votingSettings(row.config),
    allocatedInEvent: row.allocatedInEvent,
    allocatedToAward: row.allocatedToAward,
  };
}
