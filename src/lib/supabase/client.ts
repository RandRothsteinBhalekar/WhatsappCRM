"use client";

import { createBrowserDb } from "./browser-db";
import { authClient } from "@/lib/auth/auth-client";
import {
  interpretBetterAuthSession,
  interpretBetterAuthSessionFailure,
  nextSessionPoll,
  toCompatSession,
  type BetterAuthSessionResult,
  type SessionCheck,
} from "@/lib/auth/session-check";
import { createBrowserStorage } from "@/lib/storage/browser-storage";
import { createBrowserRealtime } from "@/lib/realtime/browser-realtime";

let _client: ReturnType<typeof buildClient> | null = null;

async function readBetterAuthSession(): Promise<SessionCheck> {
  try {
    const result = (await authClient.getSession()) as BetterAuthSessionResult;
    return interpretBetterAuthSession(result);
  } catch (err) {
    return interpretBetterAuthSessionFailure(err);
  }
}

function buildClient() {
  const db = createBrowserDb();
  const storage = createBrowserStorage();
  const realtime = createBrowserRealtime();

  return {
    from: db.from.bind(db),
    rpc: db.rpc.bind(db),
    storage,
    channel: realtime.channel.bind(realtime),
    removeChannel: realtime.removeChannel.bind(realtime),
    auth: {
      async getSession() {
        const check = await readBetterAuthSession();
        if (check.status === "unavailable") {
          return { data: { session: null }, error: { message: check.message } };
        }
        if (check.status === "signed_out") {
          return { data: { session: null }, error: null };
        }
        return {
          data: { session: toCompatSession(check.user, check.session) },
          error: null,
        };
      },
      async getUser() {
        const check = await readBetterAuthSession();
        if (check.status === "unavailable") {
          return { data: { user: null }, error: { message: check.message } };
        }
        if (check.status === "signed_out") {
          return { data: { user: null }, error: null };
        }
        return {
          data: { user: toCompatSession(check.user, check.session).user },
          error: null,
        };
      },
      async signInWithPassword({ email, password }: { email: string; password: string }) {
        const res = await authClient.signIn.email({ email, password });
        if (res.error) {
          return { data: { user: null, session: null }, error: { message: res.error.message } };
        }
        const data = res.data as {
          user?: { id: string; email: string; name?: string };
          session?: unknown;
          token?: string;
        } | null;
        return {
          data: {
            user: data?.user
              ? {
                  id: data.user.id,
                  email: data.user.email,
                  user_metadata: { full_name: data.user.name },
                }
              : null,
            session: data?.session ?? (data?.token ? { access_token: data.token } : null),
          },
          error: null,
        };
      },
      async signUp({
        email,
        password,
        options,
      }: {
        email: string;
        password: string;
        options?: {
          data?: { full_name?: string };
          emailRedirectTo?: string;
          /** Opaque invite token from /join/<token> or ?invite=. */
          inviteToken?: string;
        };
      }) {
        const inviteToken = options?.inviteToken?.trim() || undefined;
        const res = await authClient.signUp.email({
          email,
          password,
          name: options?.data?.full_name || email,
          ...(inviteToken ? { inviteToken } : {}),
          fetchOptions: inviteToken
            ? { headers: { "x-invite-token": inviteToken } }
            : undefined,
        } as Parameters<typeof authClient.signUp.email>[0]);
        if (res.error) {
          return { data: { user: null, session: null }, error: { message: res.error.message } };
        }
        const data = res.data as {
          user?: { id: string; email: string; name?: string };
          session?: unknown;
          token?: string;
        } | null;
        return {
          data: {
            user: data?.user
              ? {
                  id: data.user.id,
                  email: data.user.email,
                  user_metadata: { full_name: data.user.name },
                }
              : null,
            session: data?.session ?? (data?.token ? { access_token: data.token } : null),
          },
          error: null,
        };
      },
      async signOut(_opts?: { scope?: string }) {
        const res = await authClient.signOut();
        return { error: res.error ? { message: res.error.message } : null };
      },
      async resetPasswordForEmail(email: string, _opts?: { redirectTo?: string }) {
        const res = await authClient.requestPasswordReset({
          email,
          redirectTo: _opts?.redirectTo || `${window.location.origin}/reset-password`,
        });
        return { data: {}, error: res.error ? { message: res.error.message } : null };
      },
      async updateUser(attrs: {
        password?: string;
        email?: string;
        data?: Record<string, unknown>;
        currentPassword?: string;
      }) {
        if (attrs.password) {
          const res = await authClient.changePassword({
            newPassword: attrs.password,
            currentPassword: attrs.currentPassword || "",
          });
          if (res.error) return { data: { user: null }, error: { message: res.error.message } };
        }
        if (attrs.email) {
          const res = await authClient.changeEmail({ newEmail: attrs.email });
          if (res.error) return { data: { user: null }, error: { message: res.error.message } };
        }
        return { data: { user: null }, error: null };
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      onAuthStateChange(callback: (event: string, session: any) => void) {
        let lastId: string | null | undefined = undefined;
        let inFlight = false;
        let stopped = false;
        let initial = true;

        const tick = async () => {
          if (stopped || inFlight) return;
          inFlight = true;
          try {
            const check = await readBetterAuthSession();
            if (stopped) return;
            const next = nextSessionPoll(lastId, check, { initial });
            lastId = next.lastId;
            if (check.status !== "unavailable") initial = false;
            if (next.emit) callback(next.emit.event, next.emit.session);
          } finally {
            inFlight = false;
          }
        };

        void tick();
        const id = setInterval(() => void tick(), 2000);
        return {
          data: {
            subscription: {
              unsubscribe: () => {
                stopped = true;
                clearInterval(id);
              },
            },
          },
        };
      },
      async exchangeCodeForSession(_code: string) {
        return { data: { session: null }, error: { message: "Use better-auth callback" } };
      },
      async verifyOtp(_opts: unknown) {
        return { data: { session: null }, error: { message: "Use better-auth verification" } };
      },
    },
  };
}

export function createClient() {
  if (!_client) _client = buildClient();
  return _client;
}
