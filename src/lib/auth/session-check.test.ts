import { describe, expect, it } from "vitest";
import {
  interpretBetterAuthSession,
  interpretBetterAuthSessionFailure,
  nextSessionPoll,
} from "./session-check";

const user = { id: "user-1", email: "agent@example.com", name: "Agent" };

describe("interpretBetterAuthSession", () => {
  it("reads a signed-in session", () => {
    expect(
      interpretBetterAuthSession({
        data: { user, session: { token: "tok", user } },
        error: null,
      }),
    ).toMatchObject({ status: "authenticated", user: { id: "user-1" } });
  });

  it("treats a completed empty response as signed out", () => {
    expect(interpretBetterAuthSession({ data: null, error: null })).toEqual({
      status: "signed_out",
    });
  });

  it("treats 401 as signed out", () => {
    expect(
      interpretBetterAuthSession({
        data: null,
        error: { status: 401, message: "Unauthorized" },
      }),
    ).toEqual({ status: "signed_out" });
  });

  it("does not treat a 502 or network error as signed out", () => {
    expect(
      interpretBetterAuthSession({
        data: null,
        error: { status: 502, message: "Bad Gateway" },
      }),
    ).toEqual({ status: "unavailable", message: "Bad Gateway" });

    expect(
      interpretBetterAuthSession({
        data: null,
        error: { message: "Failed to fetch" },
      }),
    ).toEqual({ status: "unavailable", message: "Failed to fetch" });
  });
});

describe("interpretBetterAuthSessionFailure", () => {
  it("classifies thrown fetch errors as unavailable", () => {
    expect(interpretBetterAuthSessionFailure(new Error("network down"))).toEqual({
      status: "unavailable",
      message: "network down",
    });
  });
});

describe("nextSessionPoll", () => {
  it("does not emit SIGNED_OUT when the session check is unavailable", () => {
    const signedIn = nextSessionPoll(undefined, {
      status: "authenticated",
      user,
      session: { token: "tok" },
    });
    expect(signedIn.emit?.event).toBe("INITIAL_SESSION");

    const blip = nextSessionPoll(signedIn.lastId, {
      status: "unavailable",
      message: "Bad Gateway",
    });
    expect(blip).toEqual({ lastId: "user-1", emit: null });
  });

  it("emits SIGNED_OUT only after a confirmed empty session", () => {
    const next = nextSessionPoll("user-1", { status: "signed_out" });
    expect(next).toEqual({
      lastId: null,
      emit: { event: "SIGNED_OUT", session: null },
    });
  });

  it("does not emit on the first unavailable check", () => {
    expect(
      nextSessionPoll(undefined, {
        status: "unavailable",
        message: "Failed to fetch",
      }),
    ).toEqual({ lastId: undefined, emit: null });
  });
});
