import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNEL } from "../src/constants.js";
import { FakeAppV2 } from "./support/fakeWindow.js";

const INVITE = {
  code: "K7M4QR",
  tableKey: "k".repeat(43),
  tableName: "The <Lantern>",
};
const SHOW = { tcaInvite: "show", ...INVITE };

const users = [
  { id: "gm", name: "GM", isGM: true, active: true },
  { id: "gm2", name: "GM 2", isGM: true, active: true },
  { id: "bridge", name: "Companion", isGM: false, active: true },
  { id: "ann", name: "Ann", isGM: false, active: true },
  { id: "bob", name: "Bob", isGM: false, active: true },
  { id: "zoe", name: "Zoe", isGM: false, active: false },
];
const emit = vi.fn();
let deliver: (raw: unknown, sender: unknown) => void;
let disconnect: (user: { id: string }, connected: boolean) => void;
let share: typeof import("../src/ui/inviteShare.js");
let logged: ReturnType<typeof vi.spyOn>[];

async function as(id: string) {
  vi.resetModules();
  FakeAppV2.instances = [];
  emit.mockClear();
  for (const user of users) user.active = user.id !== "zoe";
  vi.stubGlobal("foundry", {
    applications: { api: { ApplicationV2: FakeAppV2 } },
  });
  vi.stubGlobal("Hooks", {
    on: (_: string, fn: typeof disconnect) => (disconnect = fn),
  });
  vi.stubGlobal("game", {
    user: users.find((u) => u.id === id),
    users: {
      contents: users,
      get: (x: string) => users.find((u) => u.id === x),
    },
    settings: { get: () => "bridge" },
    i18n: { lang: "en", localize: (k: string) => k },
    socket: { emit, on: (_: string, fn: typeof deliver) => (deliver = fn) },
  });
  share = await import("../src/ui/inviteShare.js");
  share.startInviteListener();
}

beforeEach(() => {
  logged = (["log", "info", "warn", "error"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
});
afterEach(() => {
  // Nothing in any path here is worth a log line, least of all the code.
  for (const spy of logged) expect(spy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const settle = () => new Promise((resolve) => setTimeout(resolve));

describe("the Gamemaster's side", () => {
  beforeEach(() => as("gm"));

  it("sends the invite to the connected players only, and counts them", () => {
    expect(share.sharedWith()).toBeNull();
    expect(share.showInvite(INVITE)).toBe(true);
    expect(emit.mock.calls).toEqual([
      [CHANNEL, SHOW, { recipients: ["ann", "bob"] }],
    ]);
    expect(share.sharedWith()).toBe(2);
    users.find((u) => u.id === "bob")!.active = false;
    expect(share.sharedWith()).toBe(1);
  });

  it("sends nothing when no player is connected", () => {
    for (const user of users) user.active = user.isGM;
    expect(share.showInvite(INVITE)).toBe(false);
    expect(emit).not.toHaveBeenCalled();
    expect(share.sharedWith()).toBeNull();
  });

  it("updates a changed invite and hides a closed one", () => {
    share.syncInvite(null); // nothing shown: nothing sent
    share.showInvite(INVITE);
    share.syncInvite({ ...INVITE });
    expect(emit).toHaveBeenCalledTimes(1);
    const next = { ...INVITE, code: "AAAAAA" };
    share.syncInvite(next);
    expect(emit.mock.lastCall).toEqual([
      CHANNEL,
      { tcaInvite: "update", ...next },
      { recipients: ["ann", "bob"] },
    ]);
    share.syncInvite(null);
    expect(emit.mock.lastCall).toEqual([CHANNEL, { tcaInvite: "hide" }]);
    expect(share.sharedWith()).toBeNull();
  });
});

describe("a player who arrives while the invite is shown", () => {
  const ASK = { tcaInvite: "ask" };

  it("asks the connected Gamemasters, and nothing else", async () => {
    await as("ann");
    expect(emit.mock.calls).toEqual([
      [CHANNEL, ASK, { recipients: ["gm", "gm2"] }],
    ]);
    await as("gm");
    expect(emit).not.toHaveBeenCalled();
  });

  it("is shown it, alone, and counted", async () => {
    await as("gm");
    share.showInvite(INVITE);
    emit.mockClear();
    users.find((u) => u.id === "zoe")!.active = true;
    deliver({ ...ASK, sender: "bob" }, "zoe");
    expect(emit.mock.calls).toEqual([[CHANNEL, SHOW, { recipients: ["zoe"] }]]);
    expect(share.sharedWith()).toBe(3);
    // Counted once, whatever they ask: a page that was reloading.
    deliver(ASK, "zoe");
    expect(share.sharedWith()).toBe(3);
    // And followed from then on.
    share.syncInvite({ ...INVITE, code: "AAAAAA" });
    expect(emit.mock.lastCall![2]).toEqual({
      recipients: ["ann", "bob", "zoe"],
    });
  });

  it("gets no answer when nothing is shown, or no longer", async () => {
    await as("gm");
    deliver(ASK, "ann");
    share.showInvite(INVITE);
    share.hideInvite();
    emit.mockClear();
    deliver(ASK, "ann");
    expect(emit).not.toHaveBeenCalled();
    expect(share.sharedWith()).toBeNull();
  });

  it("is the only one answered", async () => {
    await as("gm");
    share.showInvite(INVITE);
    emit.mockClear();
    for (const sender of ["gm2", "bridge", "nobody", "", undefined])
      deliver(ASK, sender);
    expect(emit).not.toHaveBeenCalled();
    // A player's browser answers nobody.
    await as("ann");
    emit.mockClear();
    deliver(ASK, "bob");
    expect(emit).not.toHaveBeenCalled();
    expect(FakeAppV2.instances).toHaveLength(0);
  });
});

describe("a player's side", () => {
  beforeEach(() => as("ann"));
  const windows = () => FakeAppV2.instances;

  it("shows a Gamemaster's invite, escaped, without taking the focus", async () => {
    deliver(SHOW, "gm");
    await settle();
    expect(windows()).toHaveLength(1);
    expect(windows()[0].html).toContain("K7M4QR");
    expect(windows()[0].html).toContain("The &lt;Lantern&gt;");
    expect(windows()[0].live.textContent).toContain("The <Lantern>");
    expect(windows()[0].focus).not.toHaveBeenCalled();
    // The QR's text for a screen reader says what it is, not the key.
    const alt = /alt="([^"]*)"/.exec(windows()[0].html)![1];
    expect(alt).toBe("table-companion.setup.invite.qr");
    expect(windows()[0].html).not.toContain(INVITE.tableKey);
  });

  it.each([
    ["a player", SHOW, "bob"],
    ["the backend's user", SHOW, "bridge"],
    ["an unknown sender", SHOW, "nobody"],
    ["a sender claimed in the message", { ...SHOW, sender: "gm" }, "bob"],
    ["no sender", SHOW, undefined],
    ["a bad code", { ...SHOW, code: "<img>x" }, "gm"],
    ["a bad key", { ...SHOW, tableKey: "k" }, "gm"],
    ["an unknown kind", { ...SHOW, tcaInvite: "open" }, "gm"],
    ["another frame", "x", "gm"],
    ["a null frame", null, "gm"],
  ])("ignores %s", (_, raw, sender) => {
    deliver(raw, sender);
    expect(windows()).toHaveLength(0);
  });

  it("closes on hide, but not at a player's word", async () => {
    deliver(SHOW, "gm");
    await settle();
    deliver({ tcaInvite: "hide" }, "bob");
    expect(windows()[0].closed).toBe(false);
    deliver({ tcaInvite: "hide" }, "gm");
    expect(windows()[0].closed).toBe(true);
  });

  it("follows an update, unless the player closed the window", async () => {
    deliver(SHOW, "gm");
    await settle();
    deliver({ ...SHOW, tcaInvite: "update", code: "AAAAAA" }, "gm");
    expect(windows()).toHaveLength(1);
    expect(windows()[0].html).toContain("AAAAAA");
    await windows()[0].close();
    deliver({ ...SHOW, tcaInvite: "update" }, "gm");
    expect(windows()).toHaveLength(1);
    deliver(SHOW, "gm");
    expect(windows()).toHaveLength(2);
  });

  it("closes when the Gamemaster who showed it leaves", async () => {
    deliver(SHOW, "gm");
    await settle();
    disconnect({ id: "gm2" }, false);
    disconnect({ id: "gm" }, true);
    expect(windows()[0].closed).toBe(false);
    disconnect({ id: "gm" }, false);
    expect(windows()[0].closed).toBe(true);
  });
});

it("a Gamemaster's own screen opens nothing, and follows another's hide", async () => {
  await as("gm2");
  deliver(SHOW, "gm");
  expect(FakeAppV2.instances).toHaveLength(0);
  share.showInvite(INVITE);
  deliver({ tcaInvite: "hide" }, "ann");
  expect(share.sharedWith()).toBe(2);
  emit.mockClear();
  deliver({ tcaInvite: "hide" }, "gm");
  expect(share.sharedWith()).toBeNull();
  expect(emit).not.toHaveBeenCalled(); // no echo
});
