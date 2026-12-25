"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { httpBatchLink, loggerLink } from "@trpc/client";
import { createTRPCReact } from "@trpc/react-query";
import { type inferRouterInputs, type inferRouterOutputs } from "@trpc/server";
import { useEffect, useState } from "react";
import SuperJSON from "superjson";

import { pauseQueriesWhenIdle } from "~/lib/liveQuery";
import { type AppRouter } from "~/server/api/root";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

/**
 * React Query's default structural sharing (replaceEqualDeep) never treats
 * Dates as equal, so any polled result containing a Date gets a new identity
 * on every refetch and re-renders all consumers. This version keeps equal
 * Dates, and therefore unchanged objects and arrays, in place.
 */
function replaceEqualDeepWithDates(a: unknown, b: unknown): unknown {
  if (a === b) return a;
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime() ? a : b;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const copy = b.map((item, i) => replaceEqualDeepWithDates(a[i], item));
    return a.length === b.length && copy.every((item, i) => item === a[i])
      ? a
      : copy;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    const copy: Record<string, unknown> = {};
    let equalItems = 0;
    for (const key of bKeys) {
      copy[key] = replaceEqualDeepWithDates(a[key], b[key]);
      if (copy[key] === a[key] && key in a) equalItems++;
    }
    return aKeys.length === bKeys.length && equalItems === aKeys.length
      ? a
      : copy;
  }
  return b;
}

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { structuralSharing: replaceEqualDeepWithDates },
    },
  });

let clientQueryClientSingleton: QueryClient | undefined = undefined;
const getQueryClient = () => {
  if (typeof window === "undefined") {
    // Server: always make a new query client
    return createQueryClient();
  }
  // Browser: use singleton pattern to keep the same query client
  return (clientQueryClientSingleton ??= createQueryClient());
};

export const api = createTRPCReact<AppRouter>();

/**
 * Inference helper for inputs.
 *
 * @example type HelloInput = RouterInputs['example']['hello']
 */
export type RouterInputs = inferRouterInputs<AppRouter>;

/**
 * Inference helper for outputs.
 *
 * @example type HelloOutput = RouterOutputs['example']['hello']
 */
export type RouterOutputs = inferRouterOutputs<AppRouter>;

export function TRPCReactProvider(props: { children: React.ReactNode }) {
  const queryClient = getQueryClient();

  useEffect(() => {
    pauseQueriesWhenIdle();
  }, []);

  const [trpcClient] = useState(() =>
    api.createClient({
      links: [
        loggerLink({
          enabled: (op) =>
            process.env.NODE_ENV === "development" ||
            (op.direction === "down" && op.result instanceof Error),
        }),
        httpBatchLink({
          transformer: SuperJSON,
          url: getBaseUrl() + "/api/trpc",
          fetch(url, options) {
            return fetch(url, {
              ...options,
              credentials: "include",
            });
          },
          headers: () => {
            const headers = new Headers();
            headers.set("x-trpc-source", "nextjs-react");
            return headers;
          },
        }),
      ],
    })
  );

  return (
    <QueryClientProvider client={queryClient}>
      <api.Provider client={trpcClient} queryClient={queryClient}>
        {props.children}
      </api.Provider>
    </QueryClientProvider>
  );
}

function getBaseUrl() {
  if (typeof window !== "undefined") return window.location.origin;
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return `http://localhost:${process.env.PORT ?? 3000}`;
}
