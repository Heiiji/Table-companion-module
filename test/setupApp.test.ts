import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, LinkStatus, Pairing } from "../src/rpc/channel.js";
import { CAP_RESPONSE_SIG, CHANNEL } from "../src/constants.js";
import { fakeActor } from "./support/companionWorld.js";
import { FakeAppV2 } from "./support/fakeWindow.js";

// The window with its real states and HTML, on a scripted world, channel and
// DOM. Strings are their own keys, with the values given to them.

const qrData = vi.hoisted(() => [] as string[]);
vi.mock("qrcode-generator", () => ({
  default: () => ({
    addData: (data: string) => qrData.push(data),
    make: () => {},
    createDataURL: () => "data:image/gif;base64,AA",
  }),
}));

const INVITE = {
  v: 1,
  status: "open",
  tableName: "The <Lantern>",
  code: "K7M4QR",
  tableKey: "k".repeat(43),
};

interface FakeUser {
  id: string;
  name: string;
  isGM: boolean;
  active: boolean;
  getFlag(): unknown;
  update?: ReturnType<typeof vi.fn>;
}

let users: FakeUser[];
let companion: FakeUser;
let settings: Record<string, string>;
let actors: ReturnType<typeof fakeActor>[];
let status: LinkStatus;
let pairing: Pairing;
let withheld: Record<string, string> | undefined;
let caps: string[];
let enrolled: boolean | null;
let calls: string[];
let listeners: ((proc: string, payload: unknown) => void)[];
let hooks: Record<string, ((...args: any[]) => void)[]>;
const notify = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const confirm = vi.fn();
const emit = vi.fn();
const opener = { isConnected: true, focus: vi.fn() };
/** Foundry's players panel: what was placed in it. */
let panel: { children: unknown[]; contains(x: unknown): boolean } | null;
let SetupApp: typeof import("../src/ui/SetupApp.js");
let channel: Channel;

const user = (id: string, name: string, isGM = false): FakeUser => ({
  id,
  name,
  isGM,
  active: true,
  getFlag: () => undefined,
});

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  FakeAppV2.instances = [];
  qrData.length = 0;
  for (const spy of [...Object.values(notify), confirm, emit, opener.focus])
    spy.mockReset();
  confirm.mockResolvedValue(true);
  companion = { ...user("comp1", "Companion"), getFlag: () => true };
  companion.update = vi.fn(async () => {});
  users = [user("gm1", "Alex", true), companion, user("ann", "Ann")];
  settings = { companionUserId: "comp1", agentUserId: "comp1" };
  actors = [];
  hooks = {};
  calls = [];
  listeners = [];
  withheld = undefined;
  caps = [CAP_RESPONSE_SIG];
  enrolled = null;
  status = {
    lastAgentHelloAt: Date.now(),
    agentPeer: null,
    isResponder: true,
    enrolledKeys: null,
    pairingIssue: null,
    lastSkewMs: null,
  } as LinkStatus;
  pairing = {
    paired: true,
    fingerprint: "ab:cd",
    agentUserName: "Companion",
    pending: null,
    ignored: false,
  };
  const call = (name: string) => () => {
    calls.push(name);
  };
  channel = {
    getStatus: () => status,
    getPairing: async () => pairing,
    advertisedCapabilities: () => caps,
    withheldProcedures: () => withheld,
    replyKeyEnrolled: () => enrolled,
    onEvent: (fn: (proc: string, payload: unknown) => void) =>
      listeners.push(fn),
    openPairingWindow: call("open"),
    closePairingWindow: call("close"),
    sendHello: call("hello"),
    trustPendingPairing: async () => {
      calls.push("trust");
      pairing.pending = null;
    },
    ignorePendingPairing: () => {
      calls.push("ignore");
      pairing.pending = null;
      pairing.ignored = true;
    },
    forgetIgnoredPairings: () => {
      pairing.ignored = false;
    },
    resetPairing: async () => calls.push("reset"),
  } as unknown as Channel;

  panel = {
    children: ["stats"],
    contains(x) {
      return this.children.includes(x);
    },
  };
  const stats = {
    before: (x: unknown) => panel!.children.splice(-1, 0, x),
  };
  vi.stubGlobal("document", {
    activeElement: opener,
    querySelector: () =>
      panel && Object.assign(panel, { querySelector: () => stats }),
    createElement: () => ({ dataset: {}, addEventListener: () => {} }),
    execCommand: () => false,
  });
  vi.stubGlobal("window", {
    location: { origin: "https://f.example" },
    getSelection: () => null,
  });
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("foundry", {
    applications: {
      api: { ApplicationV2: FakeAppV2, DialogV2: { confirm } },
    },
  });
  vi.stubGlobal("Hooks", {
    on: (name: string, fn: () => void) => (hooks[name] ??= []).push(fn),
  });
  vi.stubGlobal("ui", { notifications: notify });
  vi.stubGlobal("CONST", { USER_ROLES: { PLAYER: 1 } });
  vi.stubGlobal("User", {
    create: vi.fn(async (data: { name: string }) => {
      companion = { ...companion, id: "comp2", name: data.name, active: false };
      users.push(companion);
      return companion;
    }),
  });
  vi.stubGlobal("game", {
    user: users[0],
    users: {
      contents: users,
      get activeGM() {
        return users[0];
      },
      get: (id: string) => users.find((u) => u.id === id),
      find: (fn: (u: FakeUser) => boolean) => users.find(fn),
      filter: (fn: (u: FakeUser) => boolean) => users.filter(fn),
    },
    settings: {
      get: (_: string, key: string) => settings[key] ?? "",
      set: async (_: string, key: string, value: string) => {
        settings[key] = value;
      },
    },
    actors: {
      get contents() {
        return actors;
      },
      get: (id: string) => actors.find((a) => a.id === id),
    },
    modules: { get: () => ({ version: "1.2.3" }) },
    socket: { emit, on: () => {} },
    i18n: {
      lang: "en",
      localize: (k: string) => k,
      format: (k: string, d: Record<string, string>) =>
        `${k}(${Object.values(d).join("|")})`,
    },
  });
  SetupApp = await import("../src/ui/SetupApp.js");
  const { tableInvite } = await import("../src/setup/invite.js");
  const { appPresence } = await import("../src/setup/appPresence.js");
  listeners.push(tableInvite.onEvent, appPresence.onEvent);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = () => vi.advanceTimersByTimeAsync(0);
const win = () => FakeAppV2.instances.at(-1)!;
async function open() {
  await SetupApp.openSetupApp(channel);
  return win();
}
async function click(action: string) {
  win().click(action);
  await settle();
}
const fire = (proc: string, payload: unknown) => {
  status.lastAgentHelloAt = Date.now(); // as the channel does
  listeners.forEach((fn) => fn(proc, payload));
};
/** The part above the folded settings. */
const main = () => win().html.split("<details")[0];

describe("the setup window", () => {
  it("is for Gamemasters", async () => {
    users[0].isGM = false;
    await SetupApp.openSetupApp(channel);
    expect(FakeAppV2.instances).toHaveLength(0);
    expect(notify.warn).toHaveBeenCalled();
  });

  it("allows a pairing only while it is open, and gives the focus back", async () => {
    await open();
    expect(calls).toEqual(["open"]);
    expect(win().focus).toHaveBeenCalled();
    await win().close();
    expect(calls).toEqual(["open", "close"]);
    expect(opener.focus).toHaveBeenCalled();
    await open();
    expect(FakeAppV2.instances).toHaveLength(2);
    expect(calls).toEqual(["open", "close", "open"]);
  });

  it("is single: a second opening brings it forward", async () => {
    // Both at once: the second finds a window without an element yet.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await Promise.all([
      SetupApp.openSetupApp(channel),
      SetupApp.openSetupApp(channel),
    ]);
    await open();
    expect(FakeAppV2.instances).toHaveLength(1);
    expect(win().bringToFront).toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("creates the Companion user, shows its password once, and never in the QR", async () => {
    users.splice(1, 1);
    settings = { agentUserId: "comp1" }; // paired once, then deleted
    await open();
    expect(main()).toContain("setup.noUser.title");
    win().click("create");
    win().click("create"); // a double click makes one user
    await settle();
    expect(User.create).toHaveBeenCalledTimes(1);
    const { password } = vi.mocked(User.create).mock.calls[0][0] as {
      password: string;
    };
    expect(main()).toContain(`>${password}</code>`);
    expect(qrData).toEqual([
      "tablecompanion://pair?u=Companion&h=https%3A%2F%2Ff.example",
    ]);
    await win().close();
    await open();
    expect(win().html).not.toContain(password);
  });

  it("goes from the missing user straight to its password", async () => {
    users.splice(1, 1);
    SetupApp.startSetup(channel);
    await settle();
    const create = vi.mocked(User.create).getMockImplementation()!;
    vi.mocked(User.create).mockImplementation(async (...args) => {
      const created = await create(...args);
      hooks.createUser.forEach((fn) => fn(created)); // before it resolves
      await new Promise((resolve) => setTimeout(resolve, 30));
      return created;
    });
    win().click("create");
    await vi.advanceTimersByTimeAsync(30);
    expect(main()).toContain("setup.phone.title");
    expect(win().body.writes).toBe(1);
  });

  it("takes the password off the screen once the phone logged in", async () => {
    SetupApp.startSetup(channel);
    await open();
    await click("newPassword");
    expect(main()).toContain("setup.phone.title");
    hooks.userConnected.forEach((fn) => fn(users[0], true));
    await settle();
    expect(main()).toContain("setup.phone.title");
    hooks.userConnected.forEach((fn) => fn(companion, true));
    await settle();
    expect(main()).not.toContain("setup.phone.title");
  });

  it("asks before a reset, naming the user, escaped", async () => {
    companion.name = "Table <Bot>";
    await open();
    confirm.mockResolvedValue(false);
    await click("newPassword");
    await click("resetLink");
    const [password, link] = confirm.mock.calls.map(([o]) => o.content);
    expect(password).toContain("confirm.password.text(Table &lt;Bot&gt;)");
    expect(link).toContain("confirm.link.text(Table &lt;Bot&gt;)");
    expect(companion.update).not.toHaveBeenCalled();
    expect(calls).not.toContain("reset");
    confirm.mockResolvedValue(true);
    await click("resetLink");
    expect(calls).toContain("reset");
  });

  it("links a phone again without a question when nothing is linked", async () => {
    pairing.paired = false;
    companion.active = false;
    await open();
    expect(calls).toContain("hello");
    await click("linkPhone");
    expect(confirm).not.toHaveBeenCalled();
    expect(companion.update).toHaveBeenCalledTimes(1);
    expect(main()).toContain("setup.phone.title");
  });

  it("shows who asks to link, with the code to compare", async () => {
    pairing.paired = false;
    pairing.pending = {
      userId: "x",
      userName: "Eve <b>",
      fingerprint: "56:47:5a:a7:54:63:47:4c",
    };
    await open();
    expect(main()).toContain("setup.request.from(Eve &lt;b&gt;)");
    expect(main()).toContain("56:47:5a:a7:54:63:47:4c");
    await click("trust");
    expect(calls).toContain("trust");
    expect(main()).not.toContain("setup.request");
  });

  it("offers to link a phone after an ignored request", async () => {
    pairing.paired = false;
    pairing.pending = { userId: "x", userName: "Eve", fingerprint: "ab" };
    await open();
    await click("ignore");
    expect(main()).toContain("setup.problem.unlinked.title");
    await click("linkPhone");
    expect(pairing.ignored).toBe(false);
  });

  it("calls a silent app once per click, and says so", async () => {
    status.lastAgentHelloAt = Date.now() - 180_000;
    await open();
    expect(main()).toContain("setup.problem.silent.title");
    win().body.focusKey = "retry";
    await click("retry");
    await click("retry");
    expect(calls.filter((c) => c === "hello")).toHaveLength(1);
    expect(main()).toMatch(/aria-disabled="true".*silent\.sent/);
    expect(win().live.textContent).toContain("silent.sent");
    expect(win().body.focused).toEqual(["retry"]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(main()).toContain("setup.problem.silent.action");
  });

  it.each(["offline", "world"])(
    "offers a new password, after a question, when the app is %s",
    async (problem) => {
      if (problem === "offline") companion.active = false;
      else status.pairingIssue = "world_mismatch";
      await open();
      expect(main()).toContain(`setup.problem.${problem}.title`);
      await click("replacePassword");
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(main()).toContain("setup.phone.title");
    },
  );

  it("names the problem without a technical word outside the settings", async () => {
    status.pairingIssue = "response_key_mismatch";
    withheld = { "actor.upsert.v1": "requires Knight 3 <b>" };
    status.lastSkewMs = -91_000;
    await open();
    expect(main()).toContain("setup.problem.clock.title");
    expect(main()).not.toContain("actor.upsert");
    expect(win().html).toContain("requires Knight 3 &lt;b&gt;");
    expect(win().html).toContain("setup.settings.seconds(91)");
    expect(win().html).toContain("setup.settings.browserKey.unknown");
    expect(win().html).toContain("ab:cd");
    expect(win().html).toContain("module 1.2.3");
  });

  it.each([
    ["known", {}, null, true],
    ["unable", {}, null, false],
    ["standby", { isResponder: false }, null, true],
    ["known", { isResponder: false }, true, true],
    ["unknown", { isResponder: false }, false, true],
  ])(
    "tells in the settings that this browser is %s",
    async (key, s, e, signs) => {
      Object.assign(status, s);
      enrolled = e;
      if (!signs) caps = [];
      await open();
      expect(win().html).toContain(`setup.settings.browserKey.${key}<`);
    },
  );
});

describe("the invite", () => {
  it("shows the code and the players, and never the key", async () => {
    actors = [fakeActor("a1", { ann: 3, comp1: 2 }, "Aria <the Bold>")];
    fire("table.invite", INVITE);
    fire("app.presence", {
      v: 1,
      seats: [
        { memberId: "m3", state: "offline" },
        { memberId: "m2", label: "Bo & Co", state: "appOpen" },
        { memberId: "m1", actorId: "a1", label: "no", state: "inSession" },
      ],
    });
    await open();
    expect(main()).toContain("The &lt;Lantern&gt;");
    expect(main()).toContain(">K7M4QR<");
    expect(win().html).not.toContain(INVITE.tableKey);
    expect(qrData).toEqual([
      `https://tablecompanion.app/join/#tablecompanion://join/K7M4QR?tk=${INVITE.tableKey}`,
    ]);
    expect(main()).toMatch(
      /Aria &lt;the Bold&gt;.*inSession.*Bo &amp; Co.*appOpen.*seat\(3\).*offline/,
    );
    expect(main()).not.toContain(">no<");

    // Nobody repeated the snapshot: the states are unknown, the seats remain.
    await vi.advanceTimersByTimeAsync(3 * 60_000 + 1);
    fire("table.invite", INVITE);
    await open();
    expect(main()).toContain("setup.players.unknown");
    expect(main()).not.toContain("setup.players.inSession");
  });

  it("shows it to the players and hides it, keeping the focus on the button", async () => {
    SetupApp.startSetup(channel);
    fire("table.invite", INVITE);
    await open();
    win().body.focusKey = "share";
    await click("share");
    expect(emit.mock.calls[0][0]).toBe(CHANNEL);
    expect(emit.mock.calls[0][1]).toMatchObject({ tcaInvite: "show" });
    expect(main()).toContain("setup.invite.hideOne(1)");
    expect(win().body.focused).toEqual(["share"]);
    await click("share");
    expect(emit.mock.lastCall![1]).toEqual({ tcaInvite: "hide" });
    expect(main()).toContain("setup.invite.show");

    // Closed by the backend while it is shown: hidden from the players too.
    await click("share");
    fire("table.invite", { v: 1, status: "closed" });
    await settle();
    expect(emit.mock.lastCall![1]).toEqual({ tcaInvite: "hide" });
    expect(main()).toContain("setup.closed.titleUnnamed");
    // The button is gone: the heading takes the focus and is announced.
    expect(win().body.focused.at(-1)).toBe("h2");
    expect(win().live.textContent).toMatch(
      /setup\.closed\.titleUnnamed\. .*setup\.closed\.text/,
    );
  });

  it("can still be hidden when the link drops", async () => {
    fire("table.invite", INVITE);
    await open();
    expect(main()).toContain("setup.invite.show");
    await click("share");
    companion.active = false;
    await open();
    expect(main()).toContain("setup.problem.offline.title");
    expect(main()).toContain("setup.invite.hideOne(1)");
    // The agent being away is no reason to take it from the players.
    expect(emit).toHaveBeenCalledTimes(1);
    await click("share");
    expect(emit.mock.lastCall![1]).toEqual({ tcaInvite: "hide" });
    expect(main()).not.toContain("setup.invite");
  });

  it("counts no player once they all left", async () => {
    fire("table.invite", INVITE);
    await open();
    await click("share");
    users[2].active = false;
    await open();
    expect(main()).toContain("setup.invite.hideAll");
  });

  it("does not call a table closed when the backend says nothing", async () => {
    await open();
    expect(main()).toContain("setup.unknown.title");
    expect(win().html).toContain("setup.status.linked");
  });

  it("says so when no player is connected", async () => {
    users.splice(2);
    fire("table.invite", INVITE);
    await open();
    await click("share");
    expect(emit).not.toHaveBeenCalled();
    expect(notify.info).toHaveBeenCalled();
  });

  it("copies the code, by hand when the browser refuses", async () => {
    fire("table.invite", INVITE);
    await open();
    await click("copyCode");
    expect(notify.warn).toHaveBeenCalled();
    expect(main()).not.toContain("setup.copied");

    // The legacy selection copy (Firefox over plain http).
    const selectAllChildren = vi.fn();
    Object.assign(window, { getSelection: () => ({ selectAllChildren }) });
    Object.assign(document, { execCommand: () => true });
    vi.stubGlobal("navigator", {
      clipboard: { writeText: () => Promise.reject(new Error("no")) },
    });
    await click("copyCode");
    expect(selectAllChildren).toHaveBeenCalled();
    expect(main()).toContain("setup.copied");
    await vi.advanceTimersByTimeAsync(2000);
    expect(main()).not.toContain("setup.copied");

    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await click("copyCode");
    expect(writeText).toHaveBeenCalledWith("K7M4QR");
    expect(win().live.textContent).toContain("setup.copied");
  });

  it("puts the characters the app cannot see on top, and shares those only", async () => {
    const unseen = fakeActor("pc", { ann: 3 }, "Bo <i>");
    const npc = fakeActor("npc", { default: 0 }, "Guard");
    actors = [unseen, npc];
    fire("table.invite", INVITE);
    await open();
    expect(main()).toMatch(/unseen\.one\(1\|Bo &lt;i&gt;\).*<h2/);
    expect(win().html).toContain("setup.status.check");
    unseen.ownership.comp1 = 2;
    await open();
    unseen.ownership.comp1 = 0;
    await open();
    expect(win().live.textContent).toMatch(/^table-.*unseen\.one/);
    await click("reveal");
    expect(unseen.update.mock.calls).toEqual([[{ "ownership.comp1": 2 }]]);
    expect(npc.update).not.toHaveBeenCalled();
    expect(main()).not.toContain("setup.unseen");
    expect(win().html).toContain("setup.status.linked");
  });
});

describe("the live refresh", () => {
  it("puts a window that had to move back in its place, unless it was moved", async () => {
    SetupApp.startSetup(channel);
    await open();
    const repaint = async () => {
      companion.active = !companion.active;
      await vi.advanceTimersByTimeAsync(4000);
      return win().position.top;
    };
    win().maxTop = 10; // it grew
    expect(await repaint()).toBe(10);
    expect(await repaint()).toBe(10);
    win().maxTop = 500;
    expect(await repaint()).toBe(100);
    win().position.top = 40;
    expect(await repaint()).toBe(40);
  });

  it("writes only what changed, and keeps the settings open", async () => {
    SetupApp.startSetup(channel);
    await open();
    win().body.details.open = true;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(win().body.writes).toBe(0);
    companion.active = false;
    await vi.advanceTimersByTimeAsync(4000);
    expect(win().body.writes).toBe(1);
    expect(win().body.details.open).toBe(true);
    // The keyboard was elsewhere: it stays there.
    expect(win().body.focused).toEqual([]);
  });
});

describe("the button in the players panel", () => {
  const button = () =>
    panel!.children[0] as { className: string; innerHTML: string };

  it("invites when all is well, and turns gold on a problem", async () => {
    SetupApp.startSetup(channel);
    await settle();
    expect(panel!.children).toHaveLength(2); // before Foundry's figures
    expect(button().innerHTML).toContain("setup.panel.invite");
    expect(button().className).not.toContain("tca-alerting");
    expect(FakeAppV2.instances).toHaveLength(0);

    users.splice(1, 1);
    hooks.deleteUser.forEach((fn) => fn());
    await settle();
    expect(button().innerHTML).toContain("setup.panel.noUser");
    expect(button().className).toContain("tca-alerting");
  });

  it("comes back when Foundry redraws the panel", async () => {
    SetupApp.startSetup(channel);
    await settle();
    panel!.children = ["stats"];
    hooks.renderPlayers.forEach((fn) => fn());
    expect(panel!.children).toHaveLength(2); // at once, without a blink
  });

  it("is silently absent without the panel", async () => {
    const warn = vi.spyOn(console, "warn");
    panel = null;
    SetupApp.startSetup(channel);
    await settle();
    expect(warn).not.toHaveBeenCalled();
  });

  it("gives a loading page time to connect before it calls it a problem", async () => {
    companion.active = false;
    SetupApp.startSetup(channel);
    await settle();
    expect(button().innerHTML).toContain("setup.panel.invite");
    await vi.advanceTimersByTimeAsync(24_000);
    expect(button().innerHTML).toContain("setup.panel.problem");
  });

  it("opens the window by itself, without the focus, only when the user is missing", async () => {
    users.splice(1, 1);
    SetupApp.startSetup(channel);
    await settle();
    expect(FakeAppV2.instances).toHaveLength(1);
    expect(win().focus).not.toHaveBeenCalled();
    await win().close();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeAppV2.instances).toHaveLength(1);
  });
});
