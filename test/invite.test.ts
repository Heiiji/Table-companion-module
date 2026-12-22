import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INVITE_STALE_MS,
  InviteStore,
  parseJoinInvite,
} from "../src/setup/invite.js";

const CODE = "K7M4QR";
const KEY = "Zm9v_-".repeat(7) + "Q";
const OPEN = {
  v: 1,
  status: "open",
  code: CODE,
  tableKey: KEY,
  tableName: " Lantern ",
};

const logged: unknown[][] = [];
beforeEach(() => {
  vi.useFakeTimers();
  logged.length = 0;
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, level).mockImplementation((...args) => {
      logged.push(args);
    });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const store = (payload: unknown) => {
  const s = new InviteStore();
  s.onEvent("table.invite", payload);
  return s;
};

describe("the invite store", () => {
  it("keeps an open invite, its name trimmed", () => {
    const join = { code: CODE, tableKey: KEY, tableName: "Lantern" };
    expect(store(OPEN).get()).toEqual({
      join,
      closed: false,
      tableName: "Lantern",
    });
  });

  it("tells a closed table from no table", () => {
    for (const status of ["closed", "none"])
      expect(store({ ...OPEN, status }).get()).toEqual({
        join: null,
        closed: status === "closed",
        tableName: "Lantern",
      });
    expect(store({ v: 1, status: "none" }).get()).toEqual({
      join: null,
      closed: false,
    });
  });

  it("treats a blank name as no name", () => {
    expect(store({ ...OPEN, tableName: "  " }).get()?.tableName).toBe(
      undefined,
    );
  });

  it.each([
    ["not an object", "x"],
    ["null", null],
    ["another version", { ...OPEN, v: 2 }],
    ["an unknown status", { ...OPEN, status: "ajar" }],
    ["no code", { ...OPEN, code: undefined }],
    ["a null code", { ...OPEN, code: null }],
    ["a short code", { ...OPEN, code: "K7M4Q" }],
    ["a code with a letter outside the alphabet", { ...OPEN, code: "K7M4Q0" }],
    ["a code with markup", { ...OPEN, code: "<b>4QR" }],
    ["a code and a newline", { ...OPEN, code: `${CODE}\n` }],
    ["no key", { ...OPEN, tableKey: undefined }],
    ["an oversize key", { ...OPEN, tableKey: `${KEY}A` }],
    ["a padded key", { ...OPEN, tableKey: `${KEY.slice(1)}=` }],
    ["an oversize name", { ...OPEN, tableName: "x".repeat(81) }],
    ["a null name", { ...OPEN, tableName: null }],
    [
      "an oversize name on a closed one",
      { ...OPEN, status: "closed", tableName: "x".repeat(81) },
    ],
  ])("drops %s, keeps the previous one, logs none of it", (_, payload) => {
    const s = store(OPEN);
    s.onEvent("table.invite", payload);
    expect(s.get()?.join?.code).toBe(CODE);
    expect(logged).toHaveLength(1);
    const text = JSON.stringify(logged);
    expect(text).not.toContain(CODE.slice(0, 5));
    expect(text).not.toContain(KEY.slice(1, 40));
    expect(text).not.toContain("<b>");
  });

  it("ignores other events", () => {
    const s = new InviteStore();
    s.onEvent("app.presence", OPEN);
    expect(s.get()).toBeNull();
    expect(logged).toEqual([]);
  });

  it("forgets an invite nobody repeated for three minutes", () => {
    const s = store(OPEN);
    vi.advanceTimersByTime(INVITE_STALE_MS - 1);
    expect(s.get()).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(s.get()).toBeNull();
  });
});

it("parses nothing but the three fields", () => {
  expect(parseJoinInvite({ ...OPEN, extra: 1 })).toEqual({
    code: CODE,
    tableKey: KEY,
    tableName: "Lantern",
  });
});
