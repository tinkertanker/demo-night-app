import {
  type Award,
  type Demo,
  type Event,
  type EventFeedback,
  type Prisma,
} from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { cache } from "react";
import { z } from "zod";

import {
  generateJoinCode,
  isValidJoinCode,
  normalizeJoinCode,
} from "~/lib/joinCode";
import {
  endOfSingaporeDay,
  singaporeCalendarDaysBetween,
  toSingaporeMidnight,
} from "~/lib/singaporeDate";
import {
  CATEGORY_AWARDS,
  DEFAULT_AWARDS,
  stickerAwardId,
} from "~/lib/types/award";
import { DEFAULT_DEMOS } from "~/lib/types/demo";
import {
  DEFAULT_EVENT_CONFIG,
  EVENT_TEMPLATES,
  eventConfigSchema,
  votingSettings,
} from "~/lib/types/eventConfig";
import {
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
} from "~/server/api/trpc";
import { assignAutomaticAwardWinners } from "~/server/automaticAwardWinners";
import { db } from "~/server/db";
import * as live from "~/server/liveEvent";
import { lockCurrentEventState, lockVotingEvent } from "~/server/votingLock";

import { type AdminEvent } from "~/app/admin/[eventId]/contexts/DashboardContext";
import { env } from "~/env";

export type CompleteEvent = Event & {
  demos: PublicDemo[];
  awards: Award[];
  eventFeedback: EventFeedback[];
};

// Public event reads exclude organiser-only fields.
export type PublicDemo = Omit<
  Demo,
  "eventId" | "secret" | "createdAt" | "updatedAt"
>;

const liveEventSchema = z.object({
  id: z.string(),
  name: z.string(),
  phase: z.nativeEnum(live.EventPhase),
  currentDemoId: z.string().nullable(),
  currentAwardId: z.string().nullable(),
  isPitchNight: z.boolean().optional().default(false),
  joinCode: z.string().nullable().optional(),
});

export const eventRouter = createTRPCRouter({
  all: publicProcedure
    .input(
      z
        .object({
          limit: z.number().optional(),
          offset: z.number().optional(),
        })
        .optional(),
    )
    .query(async ({ input }): Promise<CompleteEvent[]> => {
      const events = await db.event.findMany({
        where: { date: { lte: endOfSingaporeDay(new Date()) } },
        select: completeEventSelect,
        orderBy: { date: "desc" },
        take: input?.limit,
        skip: input?.offset,
      });
      return events.map(publicEvent);
    }),
  // Kept for the public OpenAPI contract, which predates multiple live events:
  // returns the most recently started live event.
  getCurrent: publicProcedure
    .meta({ openapi: { method: "GET", path: "/event/current" } })
    .input(z.undefined())
    .output(liveEventSchema.nullable())
    .query(async () => {
      const ids = await live.getLiveEventIds();
      const latestId = ids[ids.length - 1];
      return latestId ? readLiveEvent(latestId) : null;
    }),
  getLive: protectedProcedure.query(async (): Promise<live.CurrentEvent[]> => {
    const liveEvents = await live.getLiveEvents();
    return Promise.all(liveEvents.map(withDurableState));
  }),
  getLiveEvent: publicProcedure
    .input(z.string())
    .output(liveEventSchema.nullable())
    .query(async ({ input }) => readLiveEvent(input)),
  // What attendees see: live events whose date has passed drop off.
  getLiveActive: publicProcedure
    .input(z.string())
    .output(liveEventSchema.nullable())
    .query(async ({ input }) => readLiveActiveEvent(input)),
  getLiveByCode: publicProcedure
    .input(z.string())
    .output(liveEventSchema.nullable())
    .query(async ({ input }) => {
      const joinCode = normalizeJoinCode(input);
      if (!isValidJoinCode(joinCode)) return null;
      const event = await db.event.findUnique({
        where: { joinCode },
        select: { id: true },
      });
      return event ? readLiveActiveEvent(event.id) : null;
    }),
  get: publicProcedure
    .input(z.string())
    .query(async ({ input }): Promise<CompleteEvent | null> => {
      return readCompleteEvent(input);
    }),
  upsert: protectedProcedure
    .input(
      z.object({
        originalId: z.string().optional(),
        id: z.string().optional(),
        name: z.string().optional(),
        date: z.date().optional(),
        url: z.string().url().optional().or(z.literal("")),
        config: eventConfigSchema.optional(),
        joinCode: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const joinCode = input.joinCode
        ? normalizeJoinCode(input.joinCode)
        : undefined;
      if (joinCode !== undefined && !isValidJoinCode(joinCode)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Join codes are 4 letters or digits",
        });
      }
      const data = {
        id: input.id,
        name: input.name,
        date: input.date ? toSingaporeMidnight(input.date) : input.date,
        url: input.url,
        config: input.config,
        joinCode,
      };
      if (data.config?.template) {
        data.config.isPitchNight = data.config.template === "pitching";
      }
      if (
        data.config?.template === "categories" &&
        votingSettings(data.config).mode === "stickers"
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Categories use one choice or an allocation per category, not event-wide stickers.",
        });
      }

      try {
        if (input.originalId) {
          return await db
            .$transaction(async (prisma) => {
              await lockVotingEvent(prisma, input.originalId!);
              const previous = await prisma.event.findUniqueOrThrow({
                where: { id: input.originalId },
                select: { config: true },
              });
              if (input.config) {
                const before = votingSettings(previous.config);
                const after = votingSettings(input.config);
                if (
                  (before.template !== after.template ||
                    before.mode !== after.mode ||
                    before.budget !== after.budget) &&
                  (await prisma.vote.count({
                    where: { eventId: input.originalId },
                  }))
                ) {
                  throw new TRPCError({
                    code: "BAD_REQUEST",
                    message:
                      "Template, voting mechanics and allowance cannot change after votes are recorded. Create a new event instead.",
                  });
                }
              }
              return prisma.event.update({
                where: { id: input.originalId },
                data,
              });
            })
            .then(async (res: Event) => {
              await db.$transaction(async (prisma) => {
                await lockCurrentEventState(prisma);
                await lockVotingEvent(prisma, res.id);
                const liveEvent = await live.getLiveEvent(res.id, prisma);
                if (!liveEvent) return;

                const event = await prisma.event.findUniqueOrThrow({
                  where: { id: res.id },
                  select: { livePhase: true },
                });
                const livePhase = event.livePhase ?? liveEvent.phase;
                if (event.livePhase === null) {
                  await prisma.event.update({
                    where: { id: res.id },
                    data: { livePhase },
                  });
                }
                await live.startLiveEvent(
                  res,
                  livePhase as live.EventPhase,
                  prisma,
                );
              });
              invalidateLiveActiveCache();
              return { ...res, config: eventConfigSchema.parse(res.config) };
            });
        }
        const template =
          data.config?.template ?? DEFAULT_EVENT_CONFIG.template!;
        const defaults = EVENT_TEMPLATES[template].defaults;
        const eventConfig = {
          ...DEFAULT_EVENT_CONFIG,
          ...defaults,
          ...data.config,
          template,
          isPitchNight: template === "pitching",
          votingMode: data.config?.votingMode ?? defaults.votingMode,
          votingUnit: data.config?.votingUnit ?? defaults.votingUnit,
        };
        const awardsToCreate = (
          template === "categories"
            ? CATEGORY_AWARDS
            : template === "noLeaderboard"
              ? DEFAULT_AWARDS.filter((award) => award.winnerRank === 1)
              : DEFAULT_AWARDS
        ).map((award) =>
          "winnerRank" in award &&
          award.winnerRank === 1 &&
          !votingSettings(eventConfig).financial
            ? {
                ...award,
                name: "⭐ Crowd Favourite",
                description: "The project with the most audience support!",
              }
            : award,
        );

        const createEvent = (joinCode: string) =>
          db.event.create({
            data: {
              id: data.id!,
              name: data.name!,
              date: data.date!,
              url: data.url ?? "",
              config: eventConfig,
              joinCode,
              demos: {
                create: DEFAULT_DEMOS,
              },
              awards: {
                create: awardsToCreate,
              },
            },
          });
        if (data.joinCode) return await createEvent(data.joinCode);
        return await withUniqueJoinCode(createEvent);
      } catch (error: any) {
        if (isUniqueViolation(error, "joinCode")) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Another event already uses this join code",
          });
        }
        if (error.code === "P2002") {
          throw new Error("An event with this ID already exists");
        }
        throw error;
      }
    }),
  allAdmin: protectedProcedure.query(async () => {
    // Attendee counts come from the join table directly: Prisma's
    // `_count.attendees` joins every Attendee row to it.
    const [events, attendeeCounts] = await Promise.all([
      db.event.findMany({
        orderBy: { date: "desc" },
        select: {
          id: true,
          name: true,
          date: true,
          url: true,
          config: true,
          secret: true,
          livePhase: true,
          joinCode: true,
          _count: {
            select: {
              demos: true,
            },
          },
        },
      }),
      db.$queryRaw<{ eventId: string; count: number }[]>`
        SELECT "B" AS "eventId", count(*)::int AS "count"
        FROM "_AttendeeToEvent"
        GROUP BY "B"
      `,
    ]);
    const attendeesByEvent = new Map(
      attendeeCounts.map((row) => [row.eventId, row.count]),
    );
    return events.map((event) => ({
      ...event,
      config: eventConfigSchema.parse(event.config),
      _count: {
        ...event._count,
        attendees: attendeesByEvent.get(event.id) ?? 0,
      },
    }));
  }),
  getAdmin: protectedProcedure
    .input(z.string())
    .query(async ({ input }): Promise<AdminEvent | null> => {
      // Counted separately: Prisma's `_count` on these relations groups the
      // rows of every event, then keeps this one.
      const [event, attendeeCount, eventFeedback] = await Promise.all([
        db.event.findUnique({
          where: { id: input },
          include: {
            demos: { orderBy: { index: "asc" } },
            awards: { orderBy: { index: "asc" } },
          },
        }),
        db.$queryRaw<[{ count: number }]>`
          SELECT count(*)::int AS "count"
          FROM "_AttendeeToEvent"
          WHERE "B" = ${input}
        `,
        db.eventFeedback.count({ where: { eventId: input } }),
      ]);
      return event
        ? {
            ...event,
            _count: { attendees: attendeeCount[0].count, eventFeedback },
            config: eventConfigSchema.parse(event.config),
          }
        : null;
    }),
  setLive: protectedProcedure
    .input(z.object({ eventId: z.string(), live: z.boolean() }))
    .mutation(async ({ input }) => {
      if (!input.live) {
        return db
          .$transaction(async (prisma) => {
            await lockCurrentEventState(prisma);
            await lockVotingEvent(prisma, input.eventId);
            await live.stopLiveEvent(input.eventId, prisma);
          })
          .finally(invalidateLiveActiveCache);
      }
      const event = await db.event.findUnique({
        where: { id: input.eventId },
        select: { id: true, name: true, config: true },
      });
      if (!event) {
        throw new Error("Event not found");
      }
      await ensureJoinCode(event.id);
      return db
        .$transaction(async (prisma) => {
          await lockCurrentEventState(prisma);
          await stopStaleLiveEvents(prisma, event.id);
          await lockVotingEvent(prisma, event.id);
          const liveEvent = await live.getLiveEvent(event.id, prisma);
          const durableEvent = await prisma.event.findUniqueOrThrow({
            where: { id: event.id },
            select: { livePhase: true },
          });
          const livePhase =
            durableEvent.livePhase ?? liveEvent?.phase ?? live.EventPhase.Pre;
          if (durableEvent.livePhase === null) {
            await prisma.event.update({
              where: { id: event.id },
              data: { livePhase },
            });
          }
          return live.startLiveEvent(
            event,
            livePhase as live.EventPhase,
            prisma,
          );
        })
        .finally(invalidateLiveActiveCache);
    }),
  updateLiveState: protectedProcedure
    .input(
      z.object({
        eventId: z.string(),
        phase: z.nativeEnum(live.EventPhase).optional(),
        currentDemoId: z.string().optional().nullable(),
        currentAwardId: z.string().optional().nullable(),
      }),
    )
    .mutation(async ({ input: { eventId, ...input } }) => {
      if (input.phase !== undefined) {
        await db.$transaction(async (prisma) => {
          await lockVotingEvent(prisma, eventId);
          const liveEvent = await live.getLiveEvent(eventId, prisma);
          if (!liveEvent) throw notLiveError();

          const event = await prisma.event.findUniqueOrThrow({
            where: { id: eventId },
            select: { livePhase: true, config: true },
          });
          if (!votingSettings(event.config).showResults) {
            if (input.currentAwardId)
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "No Leaderboard events do not reveal winners.",
              });
            if (input.phase === live.EventPhase.Results)
              input.phase = live.EventPhase.Recap;
          }
          const previousPhase = event.livePhase ?? liveEvent.phase;

          if (
            previousPhase === live.EventPhase.Voting &&
            input.phase === live.EventPhase.Results
          ) {
            await assignAutomaticAwardWinners(prisma, eventId);
          }

          await prisma.event.update({
            where: { id: eventId },
            data: { livePhase: input.phase },
          });
        });
      }

      return projectLiveEventState(eventId, input).finally(
        invalidateLiveActiveCache,
      );
    }),
  populateTestData: protectedProcedure
    .input(
      z.object({
        eventId: z.string(),
        isPitchNight: z.boolean(),
      }),
    )
    .mutation(async ({ input }) => {
      // Only allow in development mode
      if (env.NODE_ENV !== "development") {
        throw new Error(
          "Test data population is only available in development mode",
        );
      }

      const { eventId } = input;
      const testEvent = await db.event.findUniqueOrThrow({
        where: { id: eventId },
        select: { config: true },
      });
      const settings = votingSettings(testEvent.config);

      // Test demo data from seed.ts
      const demosInfo = [
        {
          name: "Cofactory",
          description: "The future of value creation in an AI-based economy.",
          url: "https://cofactory.ai/",
        },
        {
          name: "Revamp",
          description:
            "The future of email + SMS personalization for brands and customers is here.",
          url: "https://getrevamp.ai/",
        },
        {
          name: "Cognition",
          description:
            "We are an applied AI lab focused on reasoning, and code is just the beginning.",
          url: "https://cognition.ai/",
        },
        {
          name: "Cursor",
          description: "The AI-first Code Editor.",
          url: "https://cursor.sh/",
        },
        {
          name: "Paradigm.ai",
          description: "Perfectly human-in-the-loop agents that work for you.",
          url: "https://paradigm.ai/",
        },
        {
          name: "Marblism",
          description: "Launch your React and Node.js app in minutes.",
          url: "https://marblism.com/",
        },
        {
          name: "Mercor",
          description:
            "An AI-powered platform that sources, vets, and pays your next employees.",
          url: "https://mercor.com/",
        },
        {
          name: "LlamaIndex",
          description:
            "The central interface between LLMs and your external data.",
          url: "https://www.llamaindex.ai/",
        },
        {
          name: "Higgsfield AI",
          description:
            "Using video AI to democratize social media video creation for all.",
          url: "https://higgsfield.ai/",
        },
        {
          name: "Software Applications Inc.",
          description: "Rethinking the personal computing experience",
          url: "https://software.inc/",
        },
      ];

      // Test attendee data
      const attendeesInfo = [
        {
          name: "Chappy Asel",
          type: "Founder",
          linkedin: "https://linkedin.com/in/chappyasel",
        },
        { name: "Tim Cook", type: "Founder" },
        { name: "Elon Musk", type: "Investor" },
        { name: "Sam Altman", type: "Founder" },
        {
          name: "Satya Nadella",
          type: "Founder",
        },
        { name: "Sundar Pichai", type: "Founder" },
        { name: "Mark Zuckerberg", type: "Founder" },
        { name: "Jeff Bezos", type: "Investor" },
        { name: "Jensen Huang", type: "Founder" },
        { name: "Marc Andreessen", type: "Investor" },
      ];

      return db.$transaction(async (tx) => {
        // Create attendees
        const attendees = await Promise.all(
          attendeesInfo.map((attendee, index) =>
            tx.attendee.create({
              data: {
                id: `${eventId}-attendee-${index + 1}`,
                name: attendee.name,
                type: attendee.type,
                linkedin: attendee.linkedin,
                events: { connect: { id: eventId } },
              },
            }),
          ),
        );

        // Delete existing demos and create fresh ones
        await tx.demo.deleteMany({
          where: { eventId },
        });

        // Create all 10 test demos
        const demos = await Promise.all(
          demosInfo.map((demoInfo, index) =>
            tx.demo.create({
              data: {
                eventId,
                index,
                name: demoInfo.name,
                description: demoInfo.description,
                url: demoInfo.url,
              },
            }),
          ),
        );

        // Create feedback entries (3-4 per demo)
        const feedbackPromises = demos.slice(0, 5).flatMap((demo, demoIndex) =>
          attendees
            .slice(0, 3 + (demoIndex % 2))
            .map((attendee, attendeeIndex) => {
              const rating = Math.floor(Math.random() * 3) + 3; // 3-5 stars
              const claps = Math.floor(Math.random() * 8); // 0-7 claps
              const cheers = Math.floor(Math.random() * 6); // 0-5 cheers
              const confetti = Math.floor(Math.random() * 4); // 0-3 confetti
              const comments = [
                "Great demo! Really impressive work.",
                "Love the idea, excited to see where this goes!",
                "Interesting concept, would like to learn more.",
                "Well presented and clear value proposition.",
                "",
              ];

              return tx.feedback.create({
                data: {
                  id: `${eventId}-feedback-${demoIndex}-${attendeeIndex}`,
                  eventId,
                  demoId: demo.id,
                  attendeeId: attendee.id,
                  rating,
                  claps,
                  cheers,
                  confetti,
                  comment:
                    comments[Math.floor(Math.random() * comments.length)]!,
                },
              });
            }),
        );

        await Promise.all(feedbackPromises);

        // Get awards for the event
        const awards = await tx.award.findMany({
          where: { eventId },
          orderBy: { index: "asc" },
        });

        if (settings.mode === "stickers") {
          const award = awards.find(
            (award) => award.id === stickerAwardId(awards),
          );
          if (award)
            await tx.vote.createMany({
              data: attendees.flatMap((attendee) =>
                demos.slice(0, settings.budget).map((demo) => ({
                  eventId,
                  attendeeId: attendee.id,
                  awardId: award.id,
                  demoId: demo.id,
                  amount: 1,
                })),
              ),
            });
        } else if (settings.weighted) {
          // Pitch Night: Create votes with investment amounts ($100k budget per attendee)
          const crowdFavoriteAward = awards.find((a) => a.votable);
          if (crowdFavoriteAward) {
            await Promise.all(
              attendees.map((attendee) => {
                // Distribute $100k across 3-5 demos
                const numInvestments = Math.floor(Math.random() * 3) + 3; // 3-5 investments
                const selectedDemos = demos
                  .sort(() => Math.random() - 0.5)
                  .slice(0, numInvestments);

                // Generate random amounts that sum to $100k
                const amounts = Array.from({ length: numInvestments }, () =>
                  Math.random(),
                );
                const sum = amounts.reduce((a, b) => a + b, 0);
                const normalizedAmounts = amounts.map(
                  (amt) => Math.round(((amt / sum) * 100000) / 5000) * 5000, // Round to nearest $5k
                );

                // Adjust last amount to ensure total is exactly $100k
                const currentSum = normalizedAmounts.reduce((a, b) => a + b, 0);
                normalizedAmounts[normalizedAmounts.length - 1]! +=
                  100000 - currentSum;

                return Promise.all(
                  selectedDemos.map((demo, index) =>
                    tx.vote.create({
                      data: {
                        eventId,
                        attendeeId: attendee.id,
                        awardId: crowdFavoriteAward.id,
                        demoId: demo.id,
                        amount: normalizedAmounts[index]!,
                      },
                    }),
                  ),
                );
              }),
            );
          }
        } else {
          // Demo Night: Create simple votes (one per award per attendee)
          const votePromises = attendees.flatMap((attendee) =>
            awards
              .filter((award) => award.votable)
              .map((award) => {
                const randomDemo =
                  demos[Math.floor(Math.random() * demos.length)]!;
                return tx.vote.create({
                  data: {
                    eventId,
                    attendeeId: attendee.id,
                    awardId: award.id,
                    demoId: randomDemo.id,
                  },
                });
              }),
          );

          await Promise.all(votePromises);
        }

        // Create event feedback
        const eventFeedbackComments = [
          "Amazing event! The demos were incredibly inspiring. Looking forward to the next one!",
          "Great organization and fantastic lineup of demos. The voting system worked smoothly.",
          "Really enjoyed the variety of presentations. Well done!",
        ];

        await Promise.all(
          attendees.slice(0, 3).map((attendee, index) =>
            tx.eventFeedback.create({
              data: {
                eventId,
                attendeeId: attendee.id,
                comment: eventFeedbackComments[index]!,
                surveyOpened: false,
              },
            }),
          ),
        );

        return { success: true };
      });
    }),
  // Deleting the event also deletes its LiveEvent row (cascade)
  delete: protectedProcedure.input(z.string()).mutation(async ({ input }) => {
    return db.event
      .delete({
        where: { id: input },
        select: { id: true },
      })
      .finally(invalidateLiveActiveCache);
  }),
});

async function projectLiveEventState(
  eventId: string,
  input: {
    phase?: live.EventPhase;
    currentDemoId?: string | null;
    currentAwardId?: string | null;
  },
) {
  return db.$transaction(async (prisma) => {
    await lockVotingEvent(prisma, eventId);
    const [liveEvent, event] = await Promise.all([
      live.getLiveEvent(eventId, prisma),
      prisma.event.findUniqueOrThrow({
        where: { id: eventId },
        select: { livePhase: true, config: true },
      }),
    ]);

    if (!liveEvent) throw notLiveError();
    if (input.currentAwardId && !votingSettings(event.config).showResults)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "No Leaderboard events do not reveal winners.",
      });
    if (input.phase !== undefined && event.livePhase !== input.phase) {
      return;
    }

    return live.updateLiveEventState(eventId, input, prisma);
  });
}

// The Event row holds the durable phase and join code; LiveEvent holds the fast-moving
// presentation state.
async function withDurableState(
  liveEvent: live.CurrentEvent,
): Promise<live.CurrentEvent & { date?: Date }> {
  const event = await db.event.findUnique({
    where: { id: liveEvent.id },
    select: { livePhase: true, joinCode: true, date: true },
  });
  if (!event) return liveEvent;

  const joinCode = event.joinCode ?? (await ensureJoinCode(liveEvent.id));
  const livePhase = event.livePhase;
  const phase =
    livePhase !== null && live.allPhases.includes(livePhase as live.EventPhase)
      ? (livePhase as live.EventPhase)
      : liveEvent.phase;

  return { ...liveEvent, phase, joinCode, date: event.date };
}

const CURRENT_EVENT_ACTIVE_DAYS = 2;

function isBeyondCurrentEventWindow(eventDate: Date) {
  return (
    singaporeCalendarDaysBetween(eventDate, new Date()) >=
    CURRENT_EVENT_ACTIVE_DAYS
  );
}

function notLiveError() {
  return new TRPCError({
    code: "PRECONDITION_FAILED",
    message: "Event is not live",
  });
}

// Events nobody stopped after their day would otherwise pile up in the live
// list. Call while holding lockCurrentEventState.
async function stopStaleLiveEvents(
  prisma: Prisma.TransactionClient,
  keepEventId: string,
) {
  const otherIds = (await live.getLiveEventIds(prisma)).filter(
    (id) => id !== keepEventId,
  );
  if (!otherIds.length) return;

  const events = await prisma.event.findMany({
    where: { id: { in: otherIds } },
    select: { id: true, date: true },
  });
  const dates = new Map(events.map((e) => [e.id, e.date]));
  for (const id of otherIds) {
    const date = dates.get(id);
    if (!date || isBeyondCurrentEventWindow(date)) {
      await lockVotingEvent(prisma, id);
      await live.stopLiveEvent(id, prisma);
    }
  }
}

async function readLiveEvent(eventId: string) {
  const liveEvent = await readStoredLiveEvent(eventId);
  if (!liveEvent) return null;
  return withDurableState(liveEvent);
}

// Every attendee phone polls getLiveActive every LIVE_REFRESH_INTERVAL (5s) and
// gets the same answer, so each server process (each Workers isolate) reuses it
// for LIVE_ACTIVE_CACHE_MS: N phones cost about one read per second instead of
// N. Writers in the same process clear the cache, so their change shows on the
// next poll; other isolates catch up within LIVE_ACTIVE_CACHE_MS. Organiser
// views read getLiveEvent, which is not cached. Held on globalThis so Next.js
// server bundles share one cache.
//
// While one request refreshes an expired answer, the others get the previous
// one rather than all querying at once. Requests share settled values, not the
// pending read (workerd can't hand one request's I/O to another), so a refresh
// that hasn't finished after LIVE_ACTIVE_REFRESH_MS is presumed lost and the
// next request starts another.
const LIVE_ACTIVE_CACHE_MS = 1_000;
const LIVE_ACTIVE_REFRESH_MS = 2_000;

type LiveActiveEvent = Awaited<ReturnType<typeof readLiveActiveEventFromDb>>;
type LiveActiveCache = {
  generation: number;
  entries: Map<
    string,
    { value: LiveActiveEvent; freshUntil: number; refreshStartedAt?: number }
  >;
};
const liveActiveCache = ((
  globalThis as { liveActiveCache?: LiveActiveCache }
).liveActiveCache ??= { generation: 0, entries: new Map() });

function invalidateLiveActiveCache() {
  liveActiveCache.generation++;
  liveActiveCache.entries.clear();
}

async function readLiveActiveEvent(eventId: string) {
  const now = Date.now();
  const cached = liveActiveCache.entries.get(eventId);
  if (
    cached &&
    (now < cached.freshUntil ||
      now - (cached.refreshStartedAt ?? -Infinity) < LIVE_ACTIVE_REFRESH_MS)
  )
    return cached.value;

  const generation = liveActiveCache.generation;
  if (cached) cached.refreshStartedAt = now;
  let value: LiveActiveEvent;
  try {
    value = await readLiveActiveEventFromDb(eventId);
  } catch (error) {
    // Don't keep serving an answer the database can't confirm
    if (liveActiveCache.entries.get(eventId) === cached)
      liveActiveCache.entries.delete(eventId);
    throw error;
  }
  // Skip storing a read that raced a write in this process
  if (generation === liveActiveCache.generation) {
    // Ids come from the public input; bound what unknown ones can hold
    if (liveActiveCache.entries.size >= 1_000) liveActiveCache.entries.clear();
    liveActiveCache.entries.set(eventId, {
      value,
      freshUntil: Date.now() + LIVE_ACTIVE_CACHE_MS,
    });
  }
  return value;
}

async function readLiveActiveEventFromDb(eventId: string) {
  const liveEvent = await readStoredLiveEvent(eventId);
  if (!liveEvent) return null;
  const { date, ...event } = await withDurableState(liveEvent);
  if (!date || isBeyondCurrentEventWindow(date)) return null;
  return event;
}

// Gives the event a join code if it doesn't have one yet (events created before
// join codes existed) and returns its code.
async function ensureJoinCode(eventId: string): Promise<string | null> {
  await withUniqueJoinCode((joinCode) =>
    db.event.updateMany({
      where: { id: eventId, joinCode: null },
      data: { joinCode },
    }),
  );
  const event = await db.event.findUnique({
    where: { id: eventId },
    select: { joinCode: true },
  });
  return event?.joinCode ?? null;
}

async function withUniqueJoinCode<T>(
  write: (joinCode: string) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write(generateJoinCode());
    } catch (error) {
      if (attempt >= 5 || !isUniqueViolation(error, "joinCode")) throw error;
    }
  }
}

function isUniqueViolation(error: any, field: string) {
  const target = error?.meta?.target;
  return (
    error?.code === "P2002" &&
    (Array.isArray(target) ? target.includes(field) : target?.includes(field))
  );
}

const completeEventSelect: Prisma.EventSelect = {
  id: true,
  name: true,
  date: true,
  url: true,
  config: true,
  demos: {
    orderBy: { index: "asc" },
    select: {
      id: true,
      index: true,
      name: true,
      description: true,
      url: true,
      votable: true,
    },
  },
  awards: { orderBy: [{ index: "asc" }, { id: "asc" }] },
};

const readStoredLiveEvent = cache(live.getLiveEvent);

// Keep organiser records intact, but never expose retained winners publicly
// for a No Leaderboard event (including historical recaps and Hall of Fame).
function publicEvent(event: CompleteEvent): CompleteEvent {
  event = { ...event, config: eventConfigSchema.parse(event.config) };
  if (votingSettings(event.config).showResults) return event;
  return {
    ...event,
    awards: event.awards.map((award) => ({
      ...award,
      winnerId: null,
      winnerName: null,
    })),
  };
}

const readCompleteEvent = cache(async (id: string) => {
  const event = await db.event.findUnique({
    where: { id },
    select: completeEventSelect,
  });
  return event ? publicEvent(event) : null;
});
