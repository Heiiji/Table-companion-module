import { describe, expect, it } from "vitest";
import { setupState, type SetupFacts } from "../src/ui/setupState.js";

const NOW = 1_000_000_000;
const join = { code: "K7M4QR", tableKey: "k".repeat(43), tableName: "Lantern" };

/** Everything fine, with an open invite. */
const FINE: SetupFacts = {
  now: NOW,
  support: "ok",
  hasUser: true,
  online: true,
  password: null,
  pending: null,
  ignored: false,
  paired: true,
  otherGm: null,
  signs: true,
  pairingIssue: null,
  listsKeys: true,
  keyEnrolled: true,
  skewMs: 40,
  lastHeardAt: NOW - 1000,
  invite: { join, closed: false, tableName: "Lantern" },
};
const state = (facts: Partial<SetupFacts>) => setupState({ ...FINE, ...facts });

// The states in order of precedence: each row's facts, added to those of every
// row below it, must still give that row's state.
const ORDER: [string, Partial<SetupFacts>][] = [
  ["insecure", { support: "insecure-context" }],
  ["phone", { password: "pw" }],
  ["request", { pending: { userName: "Bridge", fingerprint: "ab:cd" } }],
  ["problem", { pairingIssue: "world_mismatch" }],
  ["open", {}],
];

describe("setupState", () => {
  it.each(ORDER.map(([kind], i) => [kind, i] as const))(
    "%s wins over every later state",
    (kind, i) => {
      const facts = Object.assign({}, ...ORDER.slice(i).map(([, f]) => f));
      expect(state(facts).kind).toBe(kind);
    },
  );

  it.each([
    ["clock", { skewMs: -90_001, paired: false }],
    ["linking", { paired: false }],
    ["otherGm", { paired: false, otherGm: "Alex" }],
    ["unlinked", { paired: false, online: false }],
    ["unlinked", { paired: false, ignored: true }],
    ["offline", { online: false, pairingIssue: "world_mismatch" }],
    ["world", { pairingIssue: "world_mismatch", lastHeardAt: 0 }],
    ["repair", { pairingIssue: "response_key_mismatch", listsKeys: false }],
    ["enrolling", { pairingIssue: "response_key_mismatch" }],
    ["enrolling", { otherGm: "Alex", keyEnrolled: false }],
    ["browser", { signs: false }],
    ["browser", { support: "no-ed25519", hasUser: false }],
    ["silent", { lastHeardAt: NOW - 180_000 }],
    // Only the other Gamemaster's browser can call the app.
    ["otherGm", { lastHeardAt: NOW - 180_000, otherGm: "Alex" }],
  ] as [string, Partial<SetupFacts>][])("names the problem: %s", (p, facts) => {
    expect(state(facts)).toMatchObject({ kind: "problem", problem: p });
  });

  it("asks for the Companion user, unless another user asks to link", () => {
    const pending = { userName: "Bridge", fingerprint: "ab:cd" };
    expect(state({ hasUser: false, password: "pw" }).kind).toBe("noUser");
    expect(state({ hasUser: false, pending }).kind).toBe("request");
  });

  it("names the Gamemaster whose browser must do it", () => {
    expect(state({ paired: false, otherGm: "Alex" })).toHaveProperty(
      "gm",
      "Alex",
    );
  });

  it("does not hold another Gamemaster's browser against this one", () => {
    const standby = { otherGm: "Alex", signs: false, keyEnrolled: null };
    expect(
      state({ ...standby, pairingIssue: "response_key_mismatch" }),
    ).toEqual({ kind: "open", invite: join });
  });

  it("tolerates what the backend still accepts", () => {
    // A clock 90 s off, a link quiet for just under three minutes.
    expect(state({ skewMs: 90_000, lastHeardAt: NOW - 179_999 }).kind).toBe(
      "open",
    );
  });

  it("asks to open a closed table, named when known", () => {
    expect(
      state({ invite: { join: null, closed: true, tableName: "Lantern" } }),
    ).toEqual({ kind: "closed", tableName: "Lantern" });
    expect(state({ invite: { join: null, closed: true } })).toEqual({
      kind: "closed",
    });
  });

  it("does not call a table closed when nobody said so", () => {
    const none = { join: null, closed: false, tableName: "Lantern" };
    expect(state({ invite: none })).toEqual({ kind: "unknown" });
    // None yet, or a stale one: the store answers null.
    expect(state({ invite: null })).toEqual({ kind: "unknown" });
  });
});
