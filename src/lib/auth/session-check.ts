/**
 * Interpret a better-auth `/get-session` result without treating a
 * failed request as a signed-out session.
 *
 * The dashboard polls this endpoint. A 502, timeout, or network blip
 * used to look identical to "no user", which blanked the UI and sent
 * the tab through /login until the server answered again.
 */

export type BetterAuthUser = {
  id: string;
  email: string;
  name?: string | null;
};

export type BetterAuthSessionPayload = {
  token?: string;
  user?: BetterAuthUser | null;
} | null;

export type BetterAuthSessionData = {
  user?: BetterAuthUser | null;
  session?: BetterAuthSessionPayload;
} | null;

export type BetterAuthSessionError = {
  message?: string;
  status?: number;
  statusText?: string;
} | null;

export type BetterAuthSessionResult = {
  data?: BetterAuthSessionData;
  error?: BetterAuthSessionError;
};

export type SessionCheck =
  | {
      status: "authenticated";
      user: BetterAuthUser;
      session: NonNullable<BetterAuthSessionPayload> | { token?: string };
    }
  | { status: "signed_out" }
  | { status: "unavailable"; message: string };

export type CompatSession = {
  access_token: string;
  user: {
    id: string;
    email: string;
    user_metadata: { full_name: string | undefined };
    app_metadata: Record<string, never>;
  };
};

function errorMessage(error: BetterAuthSessionError | unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  if (error instanceof Error && error.message) return error.message;
  return "session check failed";
}

function errorStatus(error: BetterAuthSessionError): number | undefined {
  return typeof error?.status === "number" ? error.status : undefined;
}

/**
 * Classify a get-session response.
 *
 * - A user payload means the caller is signed in.
 * - A completed response with no user means signed out.
 * - 401 means the session is gone.
 * - Any other error (network, 5xx, timeout) is unavailable: keep the
 *   last known session instead of signing the UI out.
 */
export function interpretBetterAuthSession(
  result: BetterAuthSessionResult | null | undefined,
): SessionCheck {
  const data = result?.data ?? null;
  const user = data?.user ?? data?.session?.user ?? null;
  if (user?.id) {
    return {
      status: "authenticated",
      user,
      session: data?.session ?? { token: "session" },
    };
  }

  const error = result?.error ?? null;
  if (error) {
    if (errorStatus(error) === 401) return { status: "signed_out" };
    return { status: "unavailable", message: errorMessage(error) };
  }

  return { status: "signed_out" };
}

export function interpretBetterAuthSessionFailure(error: unknown): SessionCheck {
  return { status: "unavailable", message: errorMessage(error) };
}

export function toCompatSession(
  user: BetterAuthUser,
  session: { token?: string } | null | undefined,
): CompatSession {
  return {
    access_token: session?.token || "session",
    user: {
      id: user.id,
      email: user.email,
      user_metadata: { full_name: user.name ?? undefined },
      app_metadata: {},
    },
  };
}

export type SessionPollState = {
  lastId: string | null | undefined;
};

export type SessionPollEmit = {
  event: "INITIAL_SESSION" | "SIGNED_IN" | "SIGNED_OUT";
  session: { user: CompatSession["user"] } | null;
};

/**
 * Advance the auth poll. Unavailable checks leave `lastId` unchanged
 * and emit nothing, so a blip cannot look like a logout.
 */
export function nextSessionPoll(
  lastId: string | null | undefined,
  check: SessionCheck,
  opts?: { initial?: boolean },
): { lastId: string | null | undefined; emit: SessionPollEmit | null } {
  if (check.status === "unavailable") {
    return { lastId, emit: null };
  }

  const uid = check.status === "authenticated" ? check.user.id : null;
  if (uid === lastId) return { lastId, emit: null };

  if (check.status === "authenticated") {
    return {
      lastId: uid,
      emit: {
        event: opts?.initial || lastId === undefined ? "INITIAL_SESSION" : "SIGNED_IN",
        session: { user: toCompatSession(check.user, check.session).user },
      },
    };
  }

  return {
    lastId: null,
    emit: { event: "SIGNED_OUT", session: null },
  };
}
