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
  paired: true,
  otherGm: null,
  signs: true,
  pairingIssue: null,
  listsKeys: true,
  keyEnrolled: true,
  skewMs: 40,
  lastHelloAt: NOW - 1000,
  invite: { join, tableName: "Lantern" },
};
const state = (facts: Partial<SetupFacts>) => setupState({ ...FINE, ...facts });

// The states in order of precedence: each row's facts, added to those of every
// row below it, must still give that row's state.
const ORDER: [string, Partial<SetupFacts>][] = [
  ["insecure", { support: "insecure-context" }],
  ["noUser", { hasUser: false }],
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
    ["clock", { skewMs: -46_000, paired: false }],
    ["linking", { paired: false }],
    ["otherGm", { paired: false, otherGm: "Alex" }],
    ["unlinked", { paired: false, online: false }],
    ["offline", { online: false, pairingIssue: "world_mismatch" }],
    ["world", { pairingIssue: "world_mismatch", lastHelloAt: null }],
    ["repair", { pairingIssue: "response_key_mismatch", listsKeys: false }],
    ["enrolling", { pairingIssue: "response_key_mismatch" }],
    ["enrolling", { otherGm: "Alex", keyEnrolled: false }],
    ["browser", { signs: false }],
    ["browser", { support: "no-ed25519", hasUser: false }],
    ["silent", { lastHelloAt: null }],
    ["silent", { lastHelloAt: NOW - 24 * 3_600_000 }],
  ] as [string, Partial<SetupFacts>][])("names the problem: %s", (p, facts) => {
    expect(state(facts)).toMatchObject({ kind: "problem", problem: p });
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

  it("without an open invite, asks to open the table, named when known", () => {
    expect(state({ invite: { join: null, tableName: "Lantern" } })).toEqual({
      kind: "closed",
      tableName: "Lantern",
    });
    expect(state({ invite: { join: null } })).toEqual({ kind: "closed" });
    // None yet, or a stale one: the store answers null.
    expect(state({ invite: null })).toEqual({ kind: "closed" });
  });
});
