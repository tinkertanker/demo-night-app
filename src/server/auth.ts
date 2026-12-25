import { PrismaAdapter } from "@auth/prisma-adapter";
import {
  type DefaultSession,
  type NextAuthOptions,
  getServerSession,
} from "next-auth";
import { type Adapter } from "next-auth/adapters";
import GoogleProvider from "next-auth/providers/google";

import { AUTH_SESSION_COOKIE } from "~/lib/auth-cookies";

import { stickerSrc } from "~/components/Sticker";

import { db } from "./db";
import { env } from "~/env";

/**
 * Module augmentation for `next-auth` types. Allows us to add custom properties to the `session`
 * object and keep type safety.
 *
 * @see https://next-auth.js.org/getting-started/typescript#module-augmentation
 */
declare module "next-auth" {
  interface Session extends DefaultSession {
    user: {
      id: string;
      // ...other properties
      // role: UserRole;
    } & DefaultSession["user"];
  }

  // interface User {
  //   // ...other properties
  //   // role: UserRole;
  // }
}

/**
 * Options for NextAuth.js used to configure adapters, providers, callbacks, etc.
 *
 * @see https://next-auth.js.org/configuration/options
 */
const useSecureCookies = (process.env.NEXTAUTH_URL ?? "").startsWith(
  "https://",
);

const prismaAdapter = PrismaAdapter(db) as Adapter;

export const authOptions: NextAuthOptions = {
  // Emails are stored lowercase (the database rejects anything else).
  adapter: {
    ...prismaAdapter,
    createUser: (user) =>
      prismaAdapter.createUser!({ ...user, email: user.email.toLowerCase() }),
    getUserByEmail: (email) =>
      prismaAdapter.getUserByEmail!(email.toLowerCase()),
  },
  providers: [
    GoogleProvider({
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
    }),
  ],
  cookies: {
    sessionToken: {
      name: `${useSecureCookies ? "__Secure-" : ""}${AUTH_SESSION_COOKIE}`,
      options: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        secure: useSecureCookies,
      },
    },
  },
  callbacks: {
    signIn: async ({ user }) => {
      const email = user.email?.toLowerCase();
      if (!email) return false;
      const admin = await db.admin.findUnique({ where: { email } });
      return !!admin;
    },
    session: ({ session, user }) => ({
      ...session,
      user: {
        ...session.user,
        id: user.id,
      },
    }),
  },
  pages: {
    error: "/auth/error",
  },
  theme: {
    logo: stickerSrc("greetings", 256),
    colorScheme: "light",
  },
};

/**
 * Wrapper for `getServerSession` so that you don't need to import the `authOptions` in every file.
 *
 * @see https://next-auth.js.org/configuration/nextjs
 */
export const getServerAuthSession = () => getServerSession(authOptions);
