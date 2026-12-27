import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Channel, claimRequest } from "../src/rpc/channel.js";
import { ensureCompanionUser } from "../src/setup/companion-user.js";
import { setupState } from "../src/ui/setupState.js";
import { ProcedureRegistry } from "../src/rpc/registry.js";
import { registerBuiltinProcedures } from "../src/procedures/index.js";
import { RpcError } from "../src/rpc/errors.js";
import {
  agentReadsWritten,
  setAgentReadsWritten,
} from "../src/procedures/combatSyncState.js";
import { setAgentTakesPf2eCombat } from "../src/procedures/combatSync.js";
import {
  agentGatesByTable,
  setAgentTableGate,
} from "../src/procedures/upsertShared.js";
import {
  ModuleResponseSigner,
  responseSigningString,
} from "../src/rpc/responseSigning.js";
import {
  CAP_ACTOR_RESOURCES_NAME,
  CAP_ACTOR_RESOURCES_WEAR,
  CAP_ACTOR_ITEMS_ARMOUR,
  CAP_ACTOR_ITEMS_WEAPON_DETAILS,
  CAP_KNIGHT_ATTACK_ITEM_ID,
  CAP_KNIGHT_NPC_RESOURCES,
  CAP_BINDING_RECLAIM,
  CAP_BINDING_TAKEOVER,
  CAP_KNIGHT_SHEET_GLORY,
  CAP_KNIGHT_SHEET_WRITES,
  CAP_KNIGHT_STATES,
  CAP_WRITE_BASE,
  CAP_DND5E_RULES_MODERN,
  CAP_PF2E_NPC_STRIKE,
  CAP_PF2E_NPC_WRITES,
  CAP_PF2E_STATES,
  CAP_PF2E_DRAFT_PROMPT_SAFE,
  CAP_PF2E_SHEET_WRITES,
  CAP_RESPONSE_SIG,
  ENVELOPE_VERSION,
  KEY_ENROLL_EVENT,
  MAX_ENVELOPE_BYTES,
  MODULE_ID,
  REPLAY_WINDOW_MS,
  SETTING_AGENT_KEY,
  SETTING_AGENT_USER,
  SETTING_COMPANION_ANCHOR,
} from "../src/constants.js";

// The channel is the module's trust boundary (signature gate, TOFU pairing,
// responder gating, rpc dispatch). These tests drive it through the real socket
// listener it registers on start(), with a stubbed `game` (mirroring
// presence.test.ts) and a genuine Ed25519 agent key (mirroring signing.test.ts),
// so the whole verify path runs end to end.

function toB64(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Buffer.from(u8).toString("base64");
}

/** Verify a base64 Ed25519 signature over `message` against a base64 raw public
 * key — the module-response-signing counterpart of the agent's verify step. */
async function verifyResponseSig(
  pubB64: string,
  sigB64: string,
  message: string,
): Promise<boolean> {
  const pub = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(Buffer.from(pubB64, "base64")),
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    { name: "Ed25519" },
    pub,
    new Uint8Array(Buffer.from(sigB64, "base64")),
    new TextEncoder().encode(message),
  );
}

let agentKey: CryptoKeyPair;
let agentPubB64: string;

beforeAll(async () => {
  agentKey = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  agentPubB64 = toB64(await crypto.subtle.exportKey("raw", agentKey.publicKey));
});

// --- signed-wire helpers ---------------------------------------------------

type Fields = Record<string, unknown>;

/** The Foundry user the agent is logged in as (a PLAYER-role service user). */
const AGENT_USER = "agentUser0000001";
/** An ordinary player, who can see and re-send everything on the relay. */
const PLAYER = "player0000000001";

function agentEnv(
  type: string,
  fields: Fields = {},
  withPubKey = false,
): Fields {
  return {
    v: ENVELOPE_VERSION,
    type,
    ts: Date.now(),
    worldId: "test-world",
    peer: {
      role: "agent",
      version: "9.9.9",
      minEnvelope: 1,
      maxEnvelope: 1,
      userId: AGENT_USER,
      ...(withPubKey ? { pubKey: agentPubB64 } : {}),
    },
    ...fields,
  };
}

async function sign(env: Fields, key: CryptoKey = agentKey.privateKey) {
  const body = JSON.stringify(env);
  const sig = await crypto.subtle.sign(
    { name: "Ed25519" },
    key,
    new TextEncoder().encode(body),
  );
  return { sig: toB64(sig), body };
}

// --- game stub -------------------------------------------------------------

let socketHandler: ((raw: unknown, senderId?: unknown) => unknown) | undefined;
let emitSpy: ReturnType<typeof vi.fn<(env: unknown, opts?: unknown) => void>>;
let setSpy: ReturnType<typeof vi.fn>;
let store: Record<string, unknown>;

/**
 * `pinned` is the paired agent key; `pinnedUser` the paired agent's user id
 * (defaults to AGENT_USER when a key is pinned, as a 0.11.0 pairing records
 * both). `anchor` is the service user this module created.
 */
function stubGame(
  opts: {
    pinned?: string;
    pinnedUser?: string;
    anchor?: string;
    responder?: boolean;
    /** `game.actors` documents, by their ownership maps. */
    actors?: Array<{ ownership: Record<string, number> }>;
  } = {},
): void {
  const responder = opts.responder ?? true;
  const me = { id: "gm1", isGM: true, active: true, name: "GM" };
  const other = { id: "gm0", isGM: true, active: true, name: "GM0" };
  const agent = {
    id: AGENT_USER,
    isGM: false,
    active: true,
    name: "Companion",
  };
  const player = { id: PLAYER, isGM: false, active: true, name: "Alice" };
  const all = [me, other, agent, player];
  emitSpy = vi.fn();
  store = {
    [`${MODULE_ID}:${SETTING_AGENT_KEY}`]: opts.pinned ?? "",
    [`${MODULE_ID}:${SETTING_AGENT_USER}`]:
      opts.pinnedUser ?? (opts.pinned ? AGENT_USER : ""),
    [`${MODULE_ID}:${SETTING_COMPANION_ANCHOR}`]: opts.anchor ?? "",
  };
  setSpy = vi.fn(async (ns: string, key: string, val: unknown) => {
    store[`${ns}:${key}`] = val;
  });
  vi.stubGlobal("game", {
    user: me,
    world: { id: "test-world" },
    actors: { contents: opts.actors ?? [] },
    users: {
      // activeGM is `me` only when this client should be the responder.
      activeGM: responder ? me : other,
      contents: responder ? [me, agent, player] : [other, me, agent, player],
      get: (id: string) => all.find((u) => u.id === id),
      find: (fn: (u: unknown) => boolean) => all.find(fn),
    },
    socket: {
      on: (_ch: string, fn: (raw: unknown, senderId?: unknown) => unknown) => {
        socketHandler = fn;
      },
      emit: (_ch: string, env: unknown, opts?: unknown) => emitSpy(env, opts),
    },
    settings: {
      get: (ns: string, key: string) => store[`${ns}:${key}`],
      set: setSpy,
    },
  });
}

function startChannel(timeoutMs?: number, withActorUpsert = false): Channel {
  const registry = new ProcedureRegistry();
  const READ = { kind: "read" } as const;
  registry.register("echo", (payload) => ({ echoed: payload }), READ);
  registry.register(
    "boom",
    () => {
      throw new Error("kaboom");
    },
    READ,
  );
  registry.register(
    "pf2e.boom",
    () => {
      throw new Error(
        'Actor abcdEFGH12345678 refused "Valeros" item\n    at embed (x.js:1)',
      );
    },
    READ,
  );
  registry.register("hang", () => new Promise(() => {}), READ); // never settles
  registry.register(
    "slow",
    () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 20)),
    READ,
  );
  registry.register(
    "refuse",
    () => {
      throw new RpcError("invalid_args", "bad formula");
    },
    READ,
  );
  if (withActorUpsert) {
    const SIGNED_MUTATION = { kind: "mutation", signedOnly: true } as const;
    registry.register("actor.upsert.v1", () => ({}), SIGNED_MUTATION);
    registry.register("npc.upsert.v1", () => ({}), SIGNED_MUTATION);
    registry.register("actor.resources.v1", () => ({}), SIGNED_MUTATION);
    registry.register("combat.sync.v1", () => ({}), SIGNED_MUTATION);
    registry.register("combat.state.v1", () => ({}), {
      kind: "read",
      signedOnly: true,
    });
  }
  const channel = new Channel(registry, "0.0.0-test", timeoutMs);
  channel.start();
  emitSpy.mockClear(); // discard the hello broadcast on start
  return channel;
}

/** Deliver a raw socket payload as Foundry's relay would — with the sender's
 * user id — and await the channel's async handling. */
async function deliver(
  raw: unknown,
  sender: string = AGENT_USER,
): Promise<void> {
  await socketHandler!(raw, sender);
}

/** The recipients a given emitted envelope was targeted at, or undefined for a
 * broadcast. */
function recipientsOf(env: Fields): unknown {
  const call = emitSpy.mock.calls.find((c) => c[0] === env);
  return (call?.[1] as { recipients?: unknown } | undefined)?.recipients;
}

/** Envelopes the channel emitted, optionally filtered by type. */
function emitted(type?: string): Fields[] {
  const envs = emitSpy.mock.calls.map((c) => c[0] as Fields);
  return type ? envs.filter((e) => e.type === type) : envs;
}

afterEach(() => {
  vi.unstubAllGlobals();
  socketHandler = undefined;
});

/** A Web Locks stand-in shared by every tab of one browser: a named lock is
 * held while its callback runs, and `ifAvailable` hands a busy name `null`. */
/** A `localStorage` every tab of the test's browser shares. */
function sharedStorage(): Map<string, string> {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() {
      return items.size;
    },
    key: (i: number) => [...items.keys()][i] ?? null,
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => items.set(k, v),
    removeItem: (k: string) => items.delete(k),
  });
  return items;
}

function fakeLocks() {
  const held = new Set<string>();
  return {
    async request(
      name: string,
      _opts: { ifAvailable?: boolean },
      callback: (lock: { name: string } | null) => Promise<void>,
    ): Promise<void> {
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

describe("Channel.onMessage", () => {
  it("ignores unsigned / malformed traffic", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    await deliver({ foo: "bar" });
    await deliver("not even an object");
    await deliver(42);
    expect(emitSpy).not.toHaveBeenCalled();
  });

  // The projector frames share the socket by design; they are not a dropped
  // agent envelope, and every client used to log them as one.
  it("does not log a projector broadcast as a dropped envelope", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await deliver({ tcaDisplay: "clear" }, "gm0");
      await deliver({ tcaDisplay: "show", view: { name: "Goblin" } }, "gm0");
      await deliver({ tcaInvite: "show", code: "K7M4QR" }, "gm0");
      expect(warn).not.toHaveBeenCalled();
      expect(emitSpy).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("logs a signed message whose body is not JSON", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await deliver({ sig: "x", body: "{not json" });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][1])).toContain("unparseable body");
      expect(emitSpy).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("drops an oversized body before parsing it", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    await deliver({ sig: "x", body: "x".repeat(MAX_ENVELOPE_BYTES + 1) });
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("drops a signed envelope claiming peer.role 'module'", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    const env = agentEnv("hello");
    (env.peer as Fields).role = "module";
    await deliver(await sign(env));
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("acks a fresh signed hello when paired + responder", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    await deliver(await sign(agentEnv("hello")));
    expect(emitted("hello.ack")).toHaveLength(1);
  });

  it("drops a stale envelope outside the freshness window", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    const env = agentEnv("hello", { ts: Date.now() - REPLAY_WINDOW_MS - 5000 });
    await deliver(await sign(env));
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("answers an rpc.request once but drops a verbatim replay", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    const wrapped = await sign(
      agentEnv("rpc.request", { id: "r1", proc: "echo", payload: { n: 1 } }),
    );
    await deliver(wrapped);
    await deliver(wrapped); // identical bytes + id -> replay
    expect(emitted("rpc.response")).toHaveLength(1);
    expect(emitted("rpc.response")[0].payload).toEqual({ echoed: { n: 1 } });
  });

  it("pairs with the service user this module created while the pairing window is open", async () => {
    stubGame({ pinned: "", anchor: AGENT_USER, responder: true });
    const infoSpy = vi.fn();
    vi.stubGlobal("ui", { notifications: { info: infoSpy } });
    const channel = startChannel();
    channel.openPairingWindow(); // the GM has the setup/pairing dialog open
    await deliver(await sign(agentEnv("hello", {}, true)));
    expect(setSpy).toHaveBeenCalledWith(
      MODULE_ID,
      SETTING_AGENT_KEY,
      agentPubB64,
    );
    expect(setSpy).toHaveBeenCalledWith(
      MODULE_ID,
      SETTING_AGENT_USER,
      AGENT_USER,
    );
    // The pairing is surfaced with the key fingerprint.
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(emitted("hello.ack")).toHaveLength(1);
    expect(recipientsOf(emitted("hello.ack")[0])).toEqual([AGENT_USER]);
  });

  it("holds a pairing request from any other user until the GM trusts it", async () => {
    stubGame({ pinned: "", anchor: "someoneElse00001", responder: true });
    const warnSpy = vi.fn();
    vi.stubGlobal("ui", { notifications: { warn: warnSpy, info: vi.fn() } });
    const channel = startChannel();
    channel.openPairingWindow();
    await deliver(await sign(agentEnv("hello", {}, true)));

    // Nothing pinned, nothing answered; the GM is told who is asking.
    expect(setSpy).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const pairing = await channel.getPairing();
    expect(pairing.paired).toBe(false);
    expect(pairing.pending).toMatchObject({
      userId: AGENT_USER,
      userName: "Companion",
    });

    await channel.trustPendingPairing();
    expect(store[`${MODULE_ID}:${SETTING_AGENT_KEY}`]).toBe(agentPubB64);
    expect(store[`${MODULE_ID}:${SETTING_AGENT_USER}`]).toBe(AGENT_USER);
    expect((await channel.getPairing()).pending).toBeNull();
    // Announced so the agent completes the handshake, to the agent only.
    const hello = emitted("hello").at(-1)!;
    expect(recipientsOf(hello)).toEqual([AGENT_USER]);
  });

  it("drops a held pairing request the GM ignores", async () => {
    stubGame({ pinned: "", responder: true });
    vi.stubGlobal("ui", { notifications: { warn: vi.fn() } });
    const channel = startChannel();
    channel.openPairingWindow();
    await deliver(await sign(agentEnv("hello", {}, true)));
    channel.ignorePendingPairing();
    expect((await channel.getPairing()).pending).toBeNull();
    expect(setSpy).not.toHaveBeenCalled();
  });

  it("keeps an ignored request away until the GM links a phone", async () => {
    stubGame({ pinned: "", responder: true });
    const warn = vi.fn();
    vi.stubGlobal("ui", { notifications: { warn } });
    const channel = startChannel();
    channel.openPairingWindow();
    const hello = async () => deliver(await sign(agentEnv("hello", {}, true)));
    await hello();
    channel.ignorePendingPairing();
    await hello();
    expect(await channel.getPairing()).toMatchObject({
      pending: null,
      ignored: true,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    channel.forgetIgnoredPairings();
    await hello();
    expect(await channel.getPairing()).toMatchObject({
      pending: { userId: AGENT_USER },
      ignored: false,
    });
  });

  // One agent key signs for every world and every table: after the Companion
  // user was deleted and created again, a player's own user, linked through the
  // same agent, must not take its place.
  it("hands the link of a deleted Companion user to the new one only", async () => {
    stubGame({ pinned: agentPubB64, pinnedUser: "deletedUser00001" });
    vi.stubGlobal("CONST", { USER_ROLES: { PLAYER: 1 } });
    vi.stubGlobal("User", { create: async () => ({ id: AGENT_USER }) });
    Object.assign((game as unknown as { users: object }).users, {
      filter: () => [],
    });
    startChannel();
    await ensureCompanionUser();

    const byPlayer = agentEnv("hello", {}, true);
    (byPlayer.peer as Fields).userId = PLAYER;
    await deliver(await sign(byPlayer), PLAYER);
    expect(emitted("hello.ack")).toHaveLength(0);
    expect(store[`${MODULE_ID}:${SETTING_AGENT_USER}`]).toBe(AGENT_USER);

    await deliver(await sign(agentEnv("hello", {}, true)));
    expect(emitted("hello.ack")).toHaveLength(1);
  });

  it("never leaves a pinned key without its user", async () => {
    stubGame({ pinned: "", anchor: AGENT_USER });
    const seen: string[] = [];
    const record = async (ns: string, key: string, value: unknown) => {
      store[`${ns}:${key}`] = value;
      const at = (k: string) => store[`${MODULE_ID}:${k}`];
      if (at(SETTING_AGENT_KEY) && !at(SETTING_AGENT_USER)) seen.push(key);
    };
    Object.assign(game.settings!, { set: record });
    const channel = startChannel();
    channel.openPairingWindow();
    await deliver(await sign(agentEnv("hello", {}, true)));
    expect((await channel.getPairing()).paired).toBe(true);
    // A reset whose first write is refused.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    Object.assign(game.settings!, {
      set: async (ns: string, key: string, value: unknown) => {
        if (key === SETTING_AGENT_KEY) throw new Error("refused");
        await record(ns, key, value);
      },
    });
    await channel.resetPairing();
    warn.mockRestore();
    expect(seen).toEqual([]);
  });

  it("never pairs with a Gamemaster sender", async () => {
    stubGame({ pinned: "", anchor: "gm0", responder: true });
    const channel = startChannel();
    channel.openPairingWindow();
    const env = agentEnv("hello", {}, true);
    (env.peer as Fields).userId = "gm0";
    await deliver(await sign(env), "gm0");
    expect(setSpy).not.toHaveBeenCalled();
    expect((await channel.getPairing()).pending).toBeNull();
  });

  // A pairing race: a player's own self-signed "agent" hello,
  // sent while the GM has setup open. It is held for the GM, never pinned.
  it("never auto-pins a player's self-signed hello", async () => {
    stubGame({ pinned: "", anchor: AGENT_USER, responder: true });
    vi.stubGlobal("ui", { notifications: { warn: vi.fn() } });
    const channel = startChannel();
    channel.openPairingWindow();
    const env = agentEnv("hello", {}, true);
    (env.peer as Fields).userId = PLAYER;
    await deliver(await sign(env), PLAYER);
    expect(setSpy).not.toHaveBeenCalled();
    expect((await channel.getPairing()).pending?.userName).toBe("Alice");
  });

  it("refuses a pairing request from a user who owns an Actor, with a notice", async () => {
    stubGame({
      pinned: "",
      responder: true,
      actors: [{ ownership: { default: 0, [PLAYER]: 3 } }],
    });
    const warnSpy = vi.fn();
    vi.stubGlobal("ui", { notifications: { warn: warnSpy } });
    const channel = startChannel();
    channel.openPairingWindow();
    const env = agentEnv("hello", {}, true);
    (env.peer as Fields).userId = PLAYER;
    await deliver(await sign(env), PLAYER);
    await deliver(await sign(env), PLAYER); // a re-sent hello: no second toast
    expect(setSpy).not.toHaveBeenCalled();
    expect((await channel.getPairing()).pending).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toContain(
      "pairingRefusedOwnsActor",
    );
  });

  it("still holds a request from a user with only OBSERVER on an Actor", async () => {
    stubGame({
      pinned: "",
      responder: true,
      actors: [{ ownership: { default: 0, [AGENT_USER]: 2, [PLAYER]: 3 } }],
    });
    vi.stubGlobal("ui", { notifications: { warn: vi.fn() } });
    const channel = startChannel();
    channel.openPairingWindow();
    await deliver(await sign(agentEnv("hello", {}, true)));
    expect((await channel.getPairing()).pending?.userId).toBe(AGENT_USER);
  });

  it("drops another user's request while one is pending, never overwriting it", async () => {
    stubGame({ pinned: "", responder: true });
    const warnSpy = vi.fn();
    vi.stubGlobal("ui", { notifications: { warn: warnSpy } });
    const channel = startChannel();
    channel.openPairingWindow();
    await deliver(await sign(agentEnv("hello", {}, true)));
    const first = await channel.getPairing();

    const env = agentEnv("hello", {}, true);
    (env.peer as Fields).userId = PLAYER;
    await deliver(await sign(env), PLAYER);

    expect((await channel.getPairing()).pending).toEqual(first.pending);
    expect(warnSpy).toHaveBeenCalledTimes(2); // the request, then the drop
    expect(String(warnSpy.mock.calls[1][0])).toContain(
      "pairingRefusedOtherPending",
    );
  });

  it("replaces the pending request when the same user re-sends a new key", async () => {
    stubGame({ pinned: "", responder: true });
    const warnSpy = vi.fn();
    vi.stubGlobal("ui", { notifications: { warn: warnSpy } });
    const channel = startChannel();
    channel.openPairingWindow();
    await deliver(await sign(agentEnv("hello", {}, true)));
    const before = (await channel.getPairing()).pending!;

    const rotated = (await crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const env = agentEnv("hello", {}, true);
    (env.peer as Fields).pubKey = toB64(
      await crypto.subtle.exportKey("raw", rotated.publicKey),
    );
    await deliver(await sign(env, rotated.privateKey));

    const after = (await channel.getPairing()).pending!;
    expect(after.userId).toBe(AGENT_USER);
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(warnSpy).toHaveBeenCalledTimes(2); // a new key is a new request
    await channel.trustPendingPairing();
    expect(store[`${MODULE_ID}:${SETTING_AGENT_KEY}`]).toBe(
      (env.peer as Fields).pubKey,
    );
  });

  it("does NOT pin an unknown key when the pairing window is closed", async () => {
    stubGame({ pinned: "", anchor: AGENT_USER, responder: true });
    startChannel(); // pairing window never opened
    await deliver(await sign(agentEnv("hello", {}, true)));
    expect(setSpy).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("does not pin when unpaired and not the responder", async () => {
    stubGame({ pinned: "", anchor: AGENT_USER, responder: false });
    const channel = startChannel();
    channel.openPairingWindow(); // even with the window open, a non-responder never pins
    await deliver(await sign(agentEnv("hello", {}, true)));
    expect(setSpy).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("drops a genuine envelope re-sent by another user", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    const wrapped = await sign(
      agentEnv("rpc.request", { id: "x1", proc: "echo", payload: {} }),
    );
    await deliver(wrapped, PLAYER); // captured and replayed from a player's session
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("drops an envelope signed for a different world", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    await deliver(
      await sign(
        agentEnv("rpc.request", {
          id: "w1",
          proc: "echo",
          worldId: "other-world",
        }),
      ),
    );
    await deliver(
      await sign(
        agentEnv("rpc.request", { id: "w2", proc: "echo", worldId: undefined }),
      ),
    );
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("drops an envelope from a user other than the paired agent user", async () => {
    // Paired to AGENT_USER; a validly-signed envelope naming (and sent by) the
    // player is refused even though the key verifies.
    stubGame({ pinned: agentPubB64, pinnedUser: AGENT_USER });
    startChannel();
    const env = agentEnv("rpc.request", { id: "q1", proc: "echo" });
    (env.peer as Fields).userId = PLAYER;
    await deliver(await sign(env), PLAYER);
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("drops a player's envelope before spending a signature verify", async () => {
    stubGame({ pinned: agentPubB64, pinnedUser: AGENT_USER });
    startChannel();
    const verify = vi.spyOn(crypto.subtle, "verify");
    const env = agentEnv("hello");
    (env.peer as Fields).userId = PLAYER;
    await deliver(await sign(env), PLAYER);
    expect(verify).not.toHaveBeenCalled();
    verify.mockRestore();
  });

  // A world paired before the agent user was recorded has no pinned user yet, so
  // only the signed userId stands between a player's replay and the migration
  // recording that player as "the agent".
  it("never records a player who re-sends a genuine envelope as the agent user", async () => {
    stubGame({ pinned: agentPubB64, pinnedUser: "" });
    startChannel();
    const genuine = await sign(agentEnv("hello"));
    await deliver(genuine, PLAYER);
    expect(emitSpy).not.toHaveBeenCalled();
    expect(store[`${MODULE_ID}:${SETTING_AGENT_USER}`]).toBe("");
  });

  it("records the agent user of a world paired before it was tracked", async () => {
    stubGame({ pinned: agentPubB64, pinnedUser: "" });
    startChannel();
    await deliver(await sign(agentEnv("hello")));
    expect(store[`${MODULE_ID}:${SETTING_AGENT_USER}`]).toBe(AGENT_USER);
  });

  it("drops an envelope signed by a different key when paired", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    const wrong = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    await deliver(await sign(agentEnv("hello"), wrong.privateKey));
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("returns rpc.error for an unknown procedure", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    await deliver(
      await sign(agentEnv("rpc.request", { id: "u1", proc: "nope.missing" })),
    );
    const [err] = emitted("rpc.error");
    expect(err.id).toBe("u1");
    expect((err.error as Fields).code).toBe("unknown_procedure");
  });

  it("maps a throwing handler to procedure_failed with a generic message", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    await deliver(
      await sign(agentEnv("rpc.request", { id: "b1", proc: "boom" })),
    );
    const [err] = emitted("rpc.error");
    expect(err.id).toBe("b1");
    expect((err.error as Fields).code).toBe("procedure_failed");
    // An unexpected exception's text can name internals; it stays in the log.
    expect((err.error as Fields).message).toBe("module procedure failed");
  });

  it("tells the Gamemaster once per 30 s when a Pathfinder request fails", async () => {
    stubGame({ pinned: agentPubB64 });
    const warn = vi.fn();
    vi.stubGlobal("ui", { notifications: { warn } });
    const now = vi.spyOn(Date, "now");
    startChannel();
    const fail = async (id: string, proc: string, at: number) => {
      now.mockReturnValue(at);
      await deliver(await sign(agentEnv("rpc.request", { id, proc })));
    };
    const t = 1_900_000_000_000;
    await fail("n1", "boom", t);
    expect(warn).not.toHaveBeenCalled();
    await fail("n2", "pf2e.boom", t);
    await fail("n3", "pf2e.boom", t + 29_999);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      `${MODULE_ID}.setup.notify.procedureFailed`,
    );
    await fail("n4", "pf2e.boom", t + 30_000);
    expect(warn).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it("passes a structured RpcError's code and message through", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    await deliver(
      await sign(agentEnv("rpc.request", { id: "v1", proc: "refuse" })),
    );
    const [err] = emitted("rpc.error");
    expect(err.error).toEqual({ code: "invalid_args", message: "bad formula" });
  });

  it("logs a refusal as one info line and an unexpected failure as an error", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    await deliver(
      await sign(agentEnv("rpc.request", { id: "v2", proc: "refuse" })),
    );
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      "Table Companion |",
      'procedure "refuse" refused: invalid_args: bad formula',
    );
    await deliver(
      await sign(agentEnv("rpc.request", { id: "b2", proc: "boom" })),
    );
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
    info.mockRestore();
  });

  it("refuses a signed-only procedure when this responder cannot sign", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    startChannel(undefined, true); // upserts registered, but no signer installed
    await deliver(
      await sign(
        agentEnv("rpc.request", {
          id: "a1",
          proc: "actor.upsert.v1",
          payload: {},
        }),
      ),
    );
    const [err] = emitted("rpc.error");
    expect(err.id).toBe("a1");
    expect((err.error as Fields).code).toBe("unknown_procedure");
    expect(emitted("rpc.response")).toHaveLength(0);
  });

  it("forgets a request id only once it is too old to replay", async () => {
    vi.useFakeTimers();
    try {
      stubGame({ pinned: agentPubB64 });
      startChannel();
      await deliver(
        await sign(agentEnv("rpc.request", { id: "t1", proc: "echo" })),
      );
      // Same id, fresh ts, inside the window: still a replay.
      vi.advanceTimersByTime(REPLAY_WINDOW_MS);
      await deliver(
        await sign(agentEnv("rpc.request", { id: "t1", proc: "echo" })),
      );
      expect(emitted("rpc.response")).toHaveLength(1);
      // Past twice the window the old entry has aged out; a fresh signed
      // request may legitimately reuse the id.
      vi.advanceTimersByTime(REPLAY_WINDOW_MS + 1);
      await deliver(
        await sign(agentEnv("rpc.request", { id: "t1", proc: "echo" })),
      );
      expect(emitted("rpc.response")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out a hung handler with rpc.error procedure_timeout", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel(20); // 20ms per-request deadline
    await deliver(
      await sign(agentEnv("rpc.request", { id: "h1", proc: "hang" })),
    );
    const errs = emitted("rpc.error");
    expect(errs).toHaveLength(1); // exactly one — the late handler resolution is ignored
    expect(errs[0].id).toBe("h1");
    expect((errs[0].error as Fields).code).toBe("procedure_timeout");
  });

  it("runs a second request on the same actor after the first, other actors beside it", async () => {
    stubGame({ pinned: agentPubB64 });
    const order: string[] = [];
    const release: Record<string, Array<() => void>> = { A: [], B: [] };
    const registry = new ProcedureRegistry();
    registry.register(
      "pf2e.actor.complete.v1",
      async (payload) => {
        const { actorId } = payload as { actorId: string };
        order.push(`start:${actorId}`);
        await new Promise<void>((resolve) => release[actorId].push(resolve));
        order.push(`end:${actorId}`);
        return {};
      },
      { kind: "read" },
    );
    new Channel(registry, "0.0.0-test").start();
    emitSpy.mockClear();
    const envs = await Promise.all(
      [
        ["c1", "A"],
        ["c2", "A"],
        ["c3", "B"],
      ].map(([id, actorId]) =>
        sign(
          agentEnv("rpc.request", {
            id,
            proc: "pf2e.actor.complete.v1",
            payload: { actorId },
          }),
        ),
      ),
    );
    const all = Promise.all(envs.map((env) => deliver(env)));
    // The other actor runs at once; the retry on A waits for the first.
    await vi.waitFor(() =>
      expect([...order].sort()).toEqual(["start:A", "start:B"]),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order.filter((e) => e === "start:A")).toHaveLength(1);
    release.A.shift()!();
    await vi.waitFor(() =>
      expect(order.filter((e) => e.endsWith(":A"))).toEqual([
        "start:A",
        "end:A",
        "start:A",
      ]),
    );
    release.A.shift()!();
    release.B.shift()!();
    await all;
    expect(emitted("rpc.response")).toHaveLength(3);
  });

  it("stops waiting for a run that has not settled after a minute", async () => {
    stubGame({ pinned: agentPubB64 });
    let runs = 0;
    let release!: () => void;
    const registry = new ProcedureRegistry();
    registry.register(
      "actor.resources.v1",
      () =>
        ++runs === 1
          ? new Promise<void>((resolve) => (release = resolve))
          : { ok: true },
      { kind: "read" },
    );
    new Channel(registry, "0.0.0-test", 20).start();
    emitSpy.mockClear();
    const t = 1_900_000_000_000;
    const now = vi.spyOn(Date, "now");
    const ask = async (id: string, at: number) => {
      now.mockReturnValue(t + at);
      await deliver(
        await sign(
          agentEnv("rpc.request", {
            id,
            proc: "actor.resources.v1",
            payload: { actorId: "A" },
          }),
        ),
      );
    };
    try {
      // The first run lost its Foundry answer. Each retry waits behind it,
      // and none of them restarts the minute.
      for (const [id, at] of [
        ["s1", 0],
        ["s2", 5_000],
        ["s3", 50_000],
      ] as const)
        await ask(id, at);
      expect(runs).toBe(1);
      expect(emitted("rpc.response")).toHaveLength(0);
      await ask("s4", 61_000);
      expect(runs).toBe(2);
      expect(emitted("rpc.response").map((e) => e.id)).toEqual(["s4"]);
      // The first run settling late starts none of the retries it held.
      release();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(runs).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it("answers ping only when responder, to the agent only", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    startChannel();
    await deliver(await sign(agentEnv("ping", { id: "p1" })));
    expect(emitted("pong")).toHaveLength(1);
    expect(emitted("pong")[0].id).toBe("p1");
    expect(recipientsOf(emitted("pong")[0])).toEqual([AGENT_USER]);
  });

  it("sends responses and errors to the agent only, never to every player", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    startChannel();
    await deliver(
      await sign(
        agentEnv("rpc.request", { id: "d1", proc: "echo", payload: 1 }),
      ),
    );
    await deliver(
      await sign(agentEnv("rpc.request", { id: "d2", proc: "boom" })),
    );
    expect(recipientsOf(emitted("rpc.response")[0])).toEqual([AGENT_USER]);
    expect(recipientsOf(emitted("rpc.error")[0])).toEqual([AGENT_USER]);
  });

  // The agent replaces its capability list with the last hello it hears, so a
  // player's or second GM's smaller list used to knock the upserts out.
  it("only the elected responder announces itself", async () => {
    stubGame({ pinned: agentPubB64, responder: false });
    const channel = new Channel(new ProcedureRegistry(), "0.0.0-test");
    channel.start();
    channel.sendHello();
    expect(emitted("hello")).toHaveLength(0);

    stubGame({ pinned: agentPubB64, responder: true });
    const responder = new Channel(new ProcedureRegistry(), "0.0.0-test");
    responder.start();
    const [hello] = emitted("hello");
    expect(hello).toBeDefined();
    expect(recipientsOf(hello)).toEqual([AGENT_USER]);
  });

  it("advertises withheld procedures with their reason", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    const registry = new ProcedureRegistry();
    registry.markUnsupported("actor.upsert.v1", "Knight 3.58.36 on Foundry 14");
    new Channel(registry, "0.0.0-test").start();
    const [hello] = emitted("hello");
    expect(hello.unsupported).toEqual({
      "actor.upsert.v1": "Knight 3.58.36 on Foundry 14",
    });

    emitSpy.mockClear();
    await deliver(await sign(agentEnv("hello")));
    expect(emitted("hello.ack")[0].unsupported).toEqual({
      "actor.upsert.v1": "Knight 3.58.36 on Foundry 14",
    });
  });

  it("omits the withheld map when nothing is withheld", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    new Channel(new ProcedureRegistry(), "0.0.0-test").start();
    // undefined fields are dropped by the socket's JSON encoding.
    expect(JSON.parse(JSON.stringify(emitted("hello")[0]))).not.toHaveProperty(
      "unsupported",
    );
  });

  it("re-announces when this client becomes the responder", async () => {
    const hooks: Record<string, Array<() => void>> = {};
    vi.stubGlobal("Hooks", {
      on: (h: string, fn: () => void) => (hooks[h] ??= []).push(fn),
    });
    stubGame({ pinned: agentPubB64, responder: false });
    const g = game as unknown as {
      users: { activeGM: unknown };
      user: unknown;
    };
    const channel = new Channel(new ProcedureRegistry(), "0.0.0-test");
    channel.start();
    expect(emitted("hello")).toHaveLength(0);

    g.users.activeGM = g.user; // the other GM left; this client is now elected
    for (const fn of hooks.userConnected ?? []) fn(); // the other GM left
    expect(emitted("hello")).toHaveLength(1);
  });

  it("answers a request from only one tab of the same Gamemaster", async () => {
    stubGame({ pinned: agentPubB64 });
    vi.stubGlobal("navigator", { locks: fakeLocks() });
    startChannel();
    const firstTab = socketHandler!;
    startChannel();
    const secondTab = socketHandler!;
    const raw = await sign(
      agentEnv("rpc.request", { id: "two-tabs", proc: "slow" }),
    );
    await Promise.all([firstTab(raw, AGENT_USER), secondTab(raw, AGENT_USER)]);
    expect(emitted("rpc.response")).toHaveLength(1);
  });

  it("never runs a request again in a tab whose copy arrives after the first tab answered", async () => {
    stubGame({ pinned: agentPubB64 });
    vi.stubGlobal("navigator", { locks: fakeLocks() });
    sharedStorage();
    startChannel();
    const firstTab = socketHandler!;
    startChannel();
    const secondTab = socketHandler!;
    const raw = await sign(
      agentEnv("rpc.request", { id: "two-tabs-late", proc: "slow" }),
    );
    await firstTab(raw, AGENT_USER); // runs, answers, releases the lock
    await secondTab(raw, AGENT_USER); // the late copy: neither runs nor answers
    expect(emitted("rpc.response")).toHaveLength(1);
    expect(emitted("rpc.error")).toHaveLength(0);
  });

  it("answers from only one tab through a localStorage claim when Web Locks are absent", async () => {
    stubGame({ pinned: agentPubB64 });
    vi.stubGlobal("navigator", {}); // plain http: no navigator.locks
    const items = sharedStorage();
    startChannel();
    const firstTab = socketHandler!;
    startChannel();
    const secondTab = socketHandler!;
    const raw = await sign(
      agentEnv("rpc.request", { id: "two-tabs-http", proc: "slow" }),
    );
    await Promise.all([firstTab(raw, AGENT_USER), secondTab(raw, AGENT_USER)]);
    expect(emitted("rpc.response")).toHaveLength(1);

    // A claim expires with the replay window: it is pruned and the id can be
    // taken again.
    const later = Date.now() + 2 * REPLAY_WINDOW_MS + 1;
    expect(claimRequest("two-tabs-http", later - 1_000)).toBe(false);
    expect(claimRequest("other", later)).toBe(true);
    expect([...items.keys()]).toEqual([`${MODULE_ID}:req:other`]);
    expect(claimRequest("two-tabs-http", later)).toBe(true);
  });

  it("records the backend's pairing verdict from hello.ack", async () => {
    stubGame({ pinned: agentPubB64 });
    const channel = startChannel();
    await deliver(
      await sign(agentEnv("hello.ack", { pairing: "response_key_mismatch" })),
    );
    expect(channel.getStatus().pairingIssue).toBe("response_key_mismatch");
    await deliver(await sign(agentEnv("hello.ack"))); // healthy again
    expect(channel.getStatus().pairingIssue).toBeNull();
  });

  it("records the clock offset of a stale backend envelope", async () => {
    stubGame({ pinned: agentPubB64 });
    const channel = startChannel();
    await deliver(await sign(agentEnv("hello", { ts: Date.now() - 100_000 })));
    expect(emitSpy).not.toHaveBeenCalled(); // still dropped
    expect(channel.getStatus().lastSkewMs).toBeGreaterThanOrEqual(100_000);
  });

  it("never samples the clock offset from a player's envelope", async () => {
    stubGame({ pinned: agentPubB64 });
    const channel = startChannel();
    const env = agentEnv("hello", { ts: Date.now() - 100_000 });
    (env.peer as Fields).userId = PLAYER;
    await deliver(await sign(env), PLAYER);
    expect(channel.getStatus().lastSkewMs).toBeNull();
  });

  it("warns the Gamemaster when this responder cannot sign its replies", () => {
    const warn = vi.fn();
    stubGame({ pinned: agentPubB64, responder: true });
    vi.stubGlobal("ui", { notifications: { warn, info: vi.fn() } });
    const responder = startChannel();
    responder.setResponseSigner(null);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("setup.notify.noSigner");

    warn.mockClear();
    stubGame({ pinned: agentPubB64, responder: false });
    vi.stubGlobal("ui", { notifications: { warn, info: vi.fn() } });
    startChannel().setResponseSigner(null);
    expect(warn).not.toHaveBeenCalled();
  });

  it("ignores rpc.request / ping when not the responder", async () => {
    stubGame({ pinned: agentPubB64, responder: false });
    startChannel();
    await deliver(await sign(agentEnv("ping", { id: "p2" })));
    await deliver(
      await sign(agentEnv("rpc.request", { id: "r2", proc: "echo" })),
    );
    expect(emitSpy).not.toHaveBeenCalled();
  });

  // Foundry's relay ignores what a socket listener returns, so a failure while
  // handling a message must be logged by the channel, never left unhandled.
  it("logs a failure while handling a message instead of rejecting", async () => {
    stubGame({ pinned: agentPubB64 });
    startChannel();
    (game.settings as unknown as { get: () => unknown }).get = () => {
      throw new Error("settings unavailable");
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        deliver(
          await sign(agentEnv("rpc.request", { id: "f1", proc: "echo" })),
        ),
      ).resolves.toBeUndefined();
      expect(error).toHaveBeenCalled();
      expect(emitSpy).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});

// --- module -> agent response signing ---------------------------------------

describe("Channel response signing", () => {
  async function withSigner(): Promise<{
    channel: Channel;
    signer: ModuleResponseSigner;
  }> {
    const channel = startChannel();
    const { signer } = await ModuleResponseSigner.generate();
    channel.setResponseSigner(signer); // re-announces hello
    emitSpy.mockClear();
    return { channel, signer };
  }

  it("advertises the capability, its public key + worldId only when responder + signer", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    const channel = startChannel();
    // Before a signer: no signing capability, no pubKey, no worldId.
    channel.sendHello();
    let hello = emitted("hello").at(-1)!;
    expect(hello.capabilities).not.toContain(CAP_RESPONSE_SIG);
    expect((hello.peer as Fields).pubKey).toBeUndefined();
    expect(hello.worldId).toBeUndefined();

    const { signer } = await ModuleResponseSigner.generate();
    emitSpy.mockClear();
    channel.setResponseSigner(signer); // re-announces
    hello = emitted("hello").at(-1)!;
    expect(hello.capabilities).toContain(CAP_RESPONSE_SIG);
    expect((hello.peer as Fields).pubKey).toBe(signer.publicKeyB64);
    expect(hello.worldId).toBe("test-world");
  });

  it("keeps consequential provisioning mutations invisible until this responder can sign", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    const channel = startChannel(undefined, true);
    channel.sendHello();
    const unsigned = emitted("hello").at(-1)!.capabilities as string[];
    expect(unsigned).not.toContain("actor.upsert.v1");
    expect(unsigned).not.toContain("npc.upsert.v1");
    expect(unsigned).not.toContain("actor.resources.v1");
    expect(unsigned).not.toContain(CAP_ACTOR_RESOURCES_NAME);
    expect(unsigned).not.toContain(CAP_KNIGHT_NPC_RESOURCES);
    expect(unsigned).not.toContain(CAP_ACTOR_RESOURCES_WEAR);
    expect(unsigned).not.toContain(CAP_WRITE_BASE);
    expect(unsigned).not.toContain("combat.sync.v1");
    // The combat snapshot steers the GM's table: signed or not offered.
    expect(unsigned).not.toContain("combat.state.v1");
    expect(unsigned).not.toContain("combatSyncBaseV1");

    const { signer } = await ModuleResponseSigner.generate();
    emitSpy.mockClear();
    channel.setResponseSigner(signer);
    const capabilities = emitted("hello").at(-1)!.capabilities as string[];
    expect(capabilities).toContain("actor.upsert.v1");
    expect(capabilities).toContain("npc.upsert.v1");
    expect(capabilities).toContain("actor.resources.v1");
    expect(capabilities).toContain(CAP_ACTOR_RESOURCES_NAME);
    expect(capabilities).toContain(CAP_KNIGHT_NPC_RESOURCES);
    expect(capabilities).toContain(CAP_ACTOR_RESOURCES_WEAR);
    expect(capabilities).toContain(CAP_WRITE_BASE);
    expect(capabilities).toContain("combat.sync.v1");
    expect(capabilities).toContain("combat.state.v1");
    expect(capabilities).toContain("combatSyncBaseV1");
    expect(capabilities).toContain(CAP_RESPONSE_SIG);
    expect(capabilities).toEqual([...capabilities].sort());
  });

  it("advertises the combat mirror while withholding the Knight author lanes", async () => {
    const AUTHOR_LANES = [
      "actor.items.v1",
      "actor.resources.v1",
      "actor.upsert.v1",
      "knight.attack.v1",
      "knight.followup.v1",
      "knight.statistics.v1",
      "knight.test.v1",
      "npc.upsert.v1",
    ];
    const { signer } = await ModuleResponseSigner.generate();
    const helloOn = (version: string) => {
      stubGame({ pinned: agentPubB64, responder: true });
      vi.stubGlobal("game", {
        ...(globalThis as unknown as { game: object }).game,
        system: { id: "knight", version },
        release: { generation: 14 },
        knight: {
          RollKnight: class {
            prepareWpnContact() {}
            prepareWpnDistance() {}
            doRoll() {}
            doRollDamage() {}
            doRollViolence() {}
          },
        },
      });
      const registry = new ProcedureRegistry();
      registerBuiltinProcedures(registry);
      const channel = new Channel(registry, "0.0.0-test");
      channel.start();
      emitSpy.mockClear();
      channel.setResponseSigner(signer);
      return emitted("hello").at(-1)!;
    };

    // The mixed state: a Knight release below the floor on a current Foundry.
    const mixed = helloOn("3.58.32");
    const capabilities = mixed.capabilities as string[];
    expect(capabilities).toContain("combat.sync.v1");
    for (const lane of AUTHOR_LANES) expect(capabilities).not.toContain(lane);
    // The name token rides the resources lane: withheld with it.
    expect(capabilities).not.toContain(CAP_ACTOR_RESOURCES_NAME);
    expect(capabilities).not.toContain(CAP_WRITE_BASE);
    // The armour and wear tokens ride the items and resources lanes.
    expect(capabilities).not.toContain(CAP_ACTOR_ITEMS_ARMOUR);
    expect(capabilities).not.toContain(CAP_ACTOR_ITEMS_WEAPON_DETAILS);
    expect(capabilities).not.toContain(CAP_ACTOR_RESOURCES_WEAR);
    // The attack's itemId token rides the attack lane.
    expect(capabilities).not.toContain(CAP_KNIGHT_ATTACK_ITEM_ID);
    // The sheet token rides the resources and statistics lanes.
    expect(capabilities).not.toContain(CAP_KNIGHT_SHEET_WRITES);
    // The take-over token rides the Knight write lanes.
    expect(capabilities).not.toContain(CAP_BINDING_TAKEOVER);
    expect(capabilities).not.toContain(CAP_BINDING_RECLAIM);
    expect(Object.keys(mixed.unsupported as object).sort()).toEqual(
      AUTHOR_LANES,
    );
    // A later major is withheld the same way, and the npc token with it.
    const major = helloOn("4.0.0").capabilities as string[];
    expect(major).not.toContain("actor.resources.v1");
    expect(major).not.toContain(CAP_KNIGHT_NPC_RESOURCES);
    expect(capabilities).not.toContain(CAP_KNIGHT_NPC_RESOURCES);

    // 3.58.36 is above the floor: every lane is advertised, none withheld.
    const admitted = helloOn("3.58.36");
    for (const lane of [...AUTHOR_LANES, "combat.sync.v1"])
      expect(admitted.capabilities as string[]).toContain(lane);
    expect(admitted.capabilities as string[]).toContain(
      CAP_ACTOR_RESOURCES_NAME,
    );
    expect(admitted.capabilities as string[]).toContain(
      CAP_KNIGHT_NPC_RESOURCES,
    );
    expect(admitted.capabilities as string[]).toContain(CAP_ACTOR_ITEMS_ARMOUR);
    expect(admitted.capabilities as string[]).toContain(
      CAP_ACTOR_ITEMS_WEAPON_DETAILS,
    );
    expect(admitted.capabilities as string[]).toContain(
      CAP_KNIGHT_ATTACK_ITEM_ID,
    );
    expect(admitted.capabilities as string[]).toContain(
      CAP_ACTOR_RESOURCES_WEAR,
    );
    expect(admitted.capabilities as string[]).toContain(
      CAP_KNIGHT_SHEET_WRITES,
    );
    expect(admitted.capabilities as string[]).toContain(CAP_BINDING_TAKEOVER);
    expect(admitted.capabilities as string[]).toContain(CAP_BINDING_RECLAIM);
    expect(admitted.unsupported).toBeUndefined();
  });

  it("advertises the Knight sheet token only with both the resources and the statistics lanes", async () => {
    const { signer } = await ModuleResponseSigner.generate();
    const capsWith = (procs: string[]) => {
      stubGame({ pinned: agentPubB64, responder: true });
      const registry = new ProcedureRegistry();
      for (const proc of procs)
        registry.register(proc, () => ({}), {
          kind: "mutation",
          signedOnly: true,
        });
      const channel = new Channel(registry, "0.0.0-test");
      channel.start();
      emitSpy.mockClear();
      channel.setResponseSigner(signer);
      return emitted("hello").at(-1)!.capabilities as string[];
    };
    const both = capsWith(["actor.resources.v1", "knight.statistics.v1"]);
    expect(both).toContain(CAP_KNIGHT_SHEET_WRITES);
    // The unspent Glory rides the sheet group: advertised exactly with it.
    expect(both).toContain(CAP_KNIGHT_SHEET_GLORY);
    expect(both).toContain(CAP_KNIGHT_STATES);
    for (const one of [["actor.resources.v1"], ["knight.statistics.v1"]]) {
      expect(capsWith(one)).not.toContain(CAP_KNIGHT_SHEET_WRITES);
      expect(capsWith(one)).not.toContain(CAP_KNIGHT_SHEET_GLORY);
    }
  });

  it("advertises the 2024-rules token with the Fifth Edition lane on a modern world only", async () => {
    const { signer } = await ModuleResponseSigner.generate();
    const capsOn = (rulesVersion: string | undefined) => {
      stubGame({ pinned: agentPubB64, responder: true });
      if (rulesVersion !== undefined)
        store["dnd5e:rulesVersion"] = rulesVersion;
      vi.stubGlobal("game", {
        ...(globalThis as unknown as { game: object }).game,
        system: { id: "dnd5e", version: "6.1.0" },
        release: { generation: 14 },
      });
      const registry = new ProcedureRegistry();
      registerBuiltinProcedures(registry);
      const channel = new Channel(registry, "0.0.0-test");
      channel.start();
      emitSpy.mockClear();
      channel.setResponseSigner(signer);
      return emitted("hello").at(-1)!.capabilities as string[];
    };
    const modern = capsOn("modern");
    expect(modern).toContain("dnd5e.resources.v1");
    expect(modern).toContain(CAP_DND5E_RULES_MODERN);
    const legacy = capsOn("legacy");
    expect(legacy).toContain("dnd5e.resources.v1");
    expect(legacy).not.toContain(CAP_DND5E_RULES_MODERN);
    expect(capsOn(undefined)).not.toContain(CAP_DND5E_RULES_MODERN);
  });

  it("advertises the Pathfinder 2e sheet-writes token with its lane, where pf2e has the currency APIs", async () => {
    const { signer } = await ModuleResponseSigner.generate();
    const capsOn = (system: string, actors: unknown[], more = {}) => {
      stubGame({ pinned: agentPubB64, responder: true });
      vi.stubGlobal("game", {
        ...(globalThis as unknown as { game: object }).game,
        ...more,
        system: { id: system, version: system === "pf2e" ? "8.5.1" : "6.1.0" },
        release: { generation: 14 },
        actors: { contents: actors },
      });
      const registry = new ProcedureRegistry();
      registerBuiltinProcedures(registry);
      const channel = new Channel(registry, "0.0.0-test");
      channel.start();
      emitSpy.mockClear();
      channel.setResponseSigner(signer);
      return emitted("hello").at(-1)!.capabilities as string[];
    };
    const apis = {
      addCurrency: async () => {},
      removeCurrency: async () => true,
    };
    const pc = (inventory: object) => ({ type: "character", inventory });
    const live = capsOn("pf2e", [{ type: "npc" }, pc(apis)]);
    expect(live).toContain("pf2e.resources.v1");
    expect(live).toContain(CAP_PF2E_SHEET_WRITES);
    // No character to probe: the lane's verified range answers.
    expect(capsOn("pf2e", [])).toContain(CAP_PF2E_SHEET_WRITES);
    const old = capsOn("pf2e", [pc({ addCurrency: apis.addCurrency })]);
    expect(old).toContain("pf2e.resources.v1");
    expect(old).not.toContain(CAP_PF2E_SHEET_WRITES);
    expect(capsOn("dnd5e", [pc(apis)])).not.toContain(CAP_PF2E_SHEET_WRITES);
    // The npc token rides the lane alone, whatever the currency APIs.
    expect(live).toContain(CAP_PF2E_NPC_WRITES);
    expect(old).toContain(CAP_PF2E_NPC_WRITES);
    expect(capsOn("dnd5e", [pc(apis)])).not.toContain(CAP_PF2E_NPC_WRITES);
    // A creature's Strike rides the check lane, which needs pf2e's `Check`.
    expect(live).not.toContain(CAP_PF2E_NPC_STRIKE);
    // ... and the combat lane, whose keys it reads: with a backend that takes
    // a Pathfinder combat only.
    const check = { pf2e: { Check: {} } };
    expect(capsOn("pf2e", [], check)).toContain("pf2e.check.v1");
    expect(capsOn("pf2e", [], check)).not.toContain(CAP_PF2E_NPC_STRIKE);
    setAgentTakesPf2eCombat(true);
    expect(capsOn("pf2e", [], check)).toContain(CAP_PF2E_NPC_STRIKE);
    setAgentTakesPf2eCombat(false);
    // The states token needs the resources AND the statistics lanes: a
    // character without prepared statistics withholds the read.
    expect(capsOn("pf2e", [])).toContain("pf2e.statistics.v1");
    expect(capsOn("pf2e", [])).toContain(CAP_PF2E_STATES);
    expect(live).not.toContain("pf2e.statistics.v1");
    expect(live).not.toContain(CAP_PF2E_STATES);
    expect(capsOn("dnd5e", [pc(apis)])).not.toContain(CAP_PF2E_STATES);
  });

  it("advertises the prompt-safe draft token with the signed draft lane only", async () => {
    const { signer } = await ModuleResponseSigner.generate();
    const capsOn = (version: string, signed: boolean) => {
      stubGame({ pinned: agentPubB64, responder: true });
      vi.stubGlobal("game", {
        ...(globalThis as unknown as { game: object }).game,
        system: { id: "pf2e", version },
        release: { generation: 14 },
      });
      const registry = new ProcedureRegistry();
      registerBuiltinProcedures(registry);
      const channel = new Channel(registry, "0.0.0-test");
      channel.start();
      if (signed) channel.setResponseSigner(signer);
      return channel.advertisedCapabilities();
    };
    const live = capsOn("8.7.0", true);
    expect(live).toContain("pf2e.actor.upsert.v1");
    expect(live).toContain(CAP_PF2E_DRAFT_PROMPT_SAFE);
    // Unsigned, the draft lane is hidden, and its token with it.
    const unsigned = capsOn("8.7.0", false);
    expect(unsigned).not.toContain("pf2e.actor.upsert.v1");
    expect(unsigned).not.toContain(CAP_PF2E_DRAFT_PROMPT_SAFE);
    // Below the draft floor the lane is withheld.
    expect(capsOn("8.5.1", true)).not.toContain(CAP_PF2E_DRAFT_PROMPT_SAFE);
  });

  it("does not advertise/sign when a signer is set but this client is NOT the responder", async () => {
    stubGame({ pinned: agentPubB64, responder: false });
    const channel = startChannel();
    const { signer } = await ModuleResponseSigner.generate();
    channel.setResponseSigner(signer); // non-responder: must NOT re-hello
    expect(emitSpy).not.toHaveBeenCalled();
    channel.sendHello(); // and never announces at all
    expect(emitted("hello")).toHaveLength(0);
    expect(channel.advertisedCapabilities()).not.toContain(CAP_RESPONSE_SIG);
  });

  it("signs an rpc.response so it verifies against the advertised key", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    const { signer } = await withSigner();

    await deliver(
      await sign(
        agentEnv("rpc.request", { id: "s1", proc: "echo", payload: { n: 7 } }),
      ),
    );
    const resp = emitted("rpc.response")[0];
    expect(resp).toBeDefined();
    expect(typeof resp.sig).toBe("string");
    expect(typeof resp.signedAt).toBe("number");
    expect(resp.payload).toEqual({ echoed: { n: 7 } });

    // Rebuild the canonical signing string exactly as the agent would and verify.
    const message = await responseSigningString(
      "rpc.response",
      "s1",
      "test-world",
      "echo",
      resp.signedAt as number,
      resp.payload,
    );
    const ok = await verifyResponseSig(
      signer.publicKeyB64,
      resp.sig as string,
      message,
    );
    expect(ok).toBe(true);
  });

  it("signs an rpc.error over the error body (not swappable for a response)", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    const { signer } = await withSigner();

    await deliver(
      await sign(agentEnv("rpc.request", { id: "e1", proc: "boom" })),
    );
    const err = emitted("rpc.error")[0];
    expect(err).toBeDefined();
    expect(typeof err.sig).toBe("string");

    const message = await responseSigningString(
      "rpc.error",
      "e1",
      "test-world",
      "boom",
      err.signedAt as number,
      err.error,
    );
    const ok = await verifyResponseSig(
      signer.publicKeyB64,
      err.sig as string,
      message,
    );
    expect(ok).toBe(true);
  });

  it("announces itself right after Reset pairing, even without a signing key", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    const channel = startChannel(); // no response signer: the rotation sends nothing
    await channel.resetPairing();
    const hellos = emitted("hello");
    expect(hellos).toHaveLength(1);
    // Nobody is paired any more, so the announcement is a broadcast.
    expect(recipientsOf(hellos[0])).toBeUndefined();
  });

  it("rotates the signing key on reset pairing", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    const channel = startChannel();
    const first = (await ModuleResponseSigner.generate()).signer;
    channel.setResponseSigner(first);
    const second = (await ModuleResponseSigner.generate()).signer;
    channel.setResponseKeyResetter(async () => second);
    emitSpy.mockClear();
    await channel.resetPairing();
    // The pinned agent key is also cleared (existing behaviour preserved).
    expect(setSpy).toHaveBeenCalledWith(MODULE_ID, SETTING_AGENT_KEY, "");
    // The new key replaces this user's old ones at the backend BEFORE the
    // hello advertises it, so it is never seen unenrolled.
    const types = emitted().map((e) => `${e.type}:${e.proc ?? ""}`);
    expect(types).toEqual([`event:${KEY_ENROLL_EVENT}`, "hello:"]);
    const [enroll, hello] = emitted();
    expect(enroll.payload).toEqual({ mode: "replace" });
    expect((enroll.peer as Fields).pubKey).toBe(second.publicKeyB64);
    expect(enroll.worldId).toBe("test-world");
    expect((hello.peer as Fields).pubKey).toBe(second.publicKeyB64);
    expect(second.publicKeyB64).not.toBe(first.publicKeyB64);
  });

  // The election moves while a request runs (another GM connects); the
  // browser that accepted it still signs its reply, which the backend accepts.
  it("signs a reply with the accepting browser's key after the election moved", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    const game = (globalThis as unknown as { game: { users: Fields } }).game;
    const registry = new ProcedureRegistry();
    registry.register(
      "handoff",
      () => {
        game.users.activeGM = { id: "gm0" }; // another GM is elected meanwhile
        return { ok: true };
      },
      { kind: "mutation" },
    );
    const channel = new Channel(registry, "0.0.0-test");
    channel.start();
    const { signer } = await ModuleResponseSigner.generate();
    channel.setResponseSigner(signer);
    emitSpy.mockClear();

    await deliver(
      await sign(agentEnv("rpc.request", { id: "mb4", proc: "handoff" })),
    );
    const resp = emitted("rpc.response")[0];
    expect(resp.payload).toEqual({ ok: true });
    expect(typeof resp.sig).toBe("string");
    const message = await responseSigningString(
      "rpc.response",
      "mb4",
      "test-world",
      "handoff",
      resp.signedAt as number,
      resp.payload,
    );
    expect(
      await verifyResponseSig(signer.publicKeyB64, resp.sig as string, message),
    ).toBe(true);
  });
});

// Several Gamemaster browsers: each enrolls its own reply key with the backend,
// when it answers for the world with an unknown key or while its setup is open.
describe("Channel reply-key enrollment", () => {
  async function withKey(responder: boolean, lanes = false) {
    stubGame({ pinned: agentPubB64, responder });
    const channel = startChannel(undefined, lanes);
    const { signer } = await ModuleResponseSigner.generate();
    channel.setResponseSigner(signer);
    emitSpy.mockClear();
    return { channel, signer };
  }
  const enrollments = () =>
    emitted("event").filter((e) => e.proc === KEY_ENROLL_EVENT);

  it("enrolls this browser's key when the setup opens, on a non-responder too", async () => {
    const { channel, signer } = await withKey(false);
    channel.openPairingWindow();
    const [enroll] = enrollments();
    expect(enroll.payload).toEqual({ mode: "add" });
    expect((enroll.peer as Fields).role).toBe("module");
    expect((enroll.peer as Fields).pubKey).toBe(signer.publicKeyB64);
    expect(enroll.worldId).toBe("test-world");
    // Only to the paired backend user, never to the players.
    expect(recipientsOf(enroll)).toEqual([AGENT_USER]);
  });

  it("enrolls by itself when it answers for the world and the backend does not know its key", async () => {
    const pairing = "response_key_mismatch";
    const { signer } = await withKey(true);
    await deliver(await sign(agentEnv("hello.ack", { id: "m1", pairing })));
    const [enroll] = enrollments();
    expect(enroll.payload).toEqual({ mode: "add" });
    expect((enroll.peer as Fields).pubKey).toBe(signer.publicKeyB64);
    expect(recipientsOf(enroll)).toEqual([AGENT_USER]);
    emitSpy.mockClear();
    // On a hello, before the ack; nothing more once the backend knows it.
    await deliver(await sign(agentEnv("hello", { id: "m2", pairing })));
    expect(emitted().map((e) => e.type)).toEqual(["event", "hello.ack"]);
    emitSpy.mockClear();
    await deliver(await sign(agentEnv("hello", { id: "m3" })));
    expect(enrollments()).toHaveLength(0);
    // Not from an unsigned claim, not for another table's verdict.
    await deliver(agentEnv("hello.ack", { id: "m4", pairing }));
    await deliver(
      await sign(
        agentEnv("hello.ack", { id: "m5", pairing: "world_mismatch" }),
      ),
    );
    expect(enrollments()).toHaveLength(0);
  });

  it("leaves the verdict to the browser that answers for the world", async () => {
    await withKey(false);
    await deliver(
      await sign(
        agentEnv("hello.ack", { id: "m6", pairing: "response_key_mismatch" }),
      ),
    );
    expect(enrollments()).toHaveLength(0);
  });

  it("never enrolls a known key while the setup is closed", async () => {
    const { channel } = await withKey(true);
    await deliver(await sign(agentEnv("hello", { id: "h1" })));
    channel.setResponseSigner((await ModuleResponseSigner.generate()).signer);
    channel.openPairingWindow();
    channel.closePairingWindow();
    emitSpy.mockClear();
    await deliver(await sign(agentEnv("hello", { id: "h2" })));
    expect(enrollments()).toHaveLength(0);
  });

  it("re-enrolls on each backend hello while the setup is open, and on a late key", async () => {
    stubGame({ pinned: agentPubB64, responder: true });
    const channel = startChannel();
    channel.openPairingWindow();
    expect(enrollments()).toHaveLength(0); // no key yet: nothing to enroll
    const { signer } = await ModuleResponseSigner.generate();
    channel.setResponseSigner(signer);
    expect(enrollments()).toHaveLength(1);
    emitSpy.mockClear();
    await deliver(await sign(agentEnv("hello", { id: "h3" })));
    // The enrollment goes out before the hello.ack.
    expect(emitted().map((e) => e.type)).toEqual(["event", "hello.ack"]);
  });

  it("reads from the backend's hello whether this browser's key is enrolled", async () => {
    const { channel, signer } = await withKey(false);
    expect(channel.replyKeyEnrolled()).toBeNull(); // never heard
    await deliver(
      await sign(agentEnv("hello", { id: "h4", responseKeys: ["other"] })),
    );
    expect(channel.replyKeyEnrolled()).toBe(false);
    await deliver(
      await sign(
        agentEnv("hello", {
          id: "h5",
          responseKeys: ["other", signer.publicKeyB64],
        }),
      ),
    );
    expect(channel.replyKeyEnrolled()).toBe(true);
    await deliver(await sign(agentEnv("hello", { id: "h6" }))); // single-key backend
    expect(channel.replyKeyEnrolled()).toBeNull();
  });

  it("offers a pf2e world's combat only to a backend that takes it, and says so again once it is heard", async () => {
    const { channel } = await withKey(true, true);
    (globalThis as unknown as { game: Fields }).game.system = { id: "pf2e" };
    const offered = (type: string) => {
      const env = emitted(type).at(-1)!;
      return [
        (env.capabilities as string[]).filter((c) => c.startsWith("combat")),
        (env.unsupported as Fields | undefined)?.["combat.sync.v1"],
      ];
    };
    const none = [[], "combat mirroring is not available on pf2e"];
    const all = [
      [
        "combat.state.v1",
        "combat.sync.v1",
        "combatLifeV1",
        "combatStatesV1",
        "combatSyncBaseV1",
      ],
      undefined,
    ];
    const capabilities = ["combatSyncPf2eV1"];
    try {
      channel.sendHello();
      expect(offered("hello")).toEqual(none);
      // An older backend: as before.
      await deliver(await sign(agentEnv("hello", { id: "p1" })));
      expect(offered("hello.ack")).toEqual(none);
      // It speaks first: the answer says it all, once.
      emitSpy.mockClear();
      await deliver(await sign(agentEnv("hello", { id: "p2", capabilities })));
      expect(offered("hello.ack")).toEqual(all);
      expect(emitted("hello")).toHaveLength(0);
      // Back to an older one, then this browser spoke first: said again, once.
      await deliver(await sign(agentEnv("hello", { id: "p3" })));
      emitSpy.mockClear();
      for (const id of ["p4", "p5"])
        await deliver(await sign(agentEnv("hello.ack", { id, capabilities })));
      expect(emitted("hello")).toHaveLength(1);
      expect(offered("hello")).toEqual(all);
    } finally {
      setAgentTakesPf2eCombat(false);
    }
  });

  it("follows what the backend can do from its verified hello only", async () => {
    await withKey(false);
    const capabilities = ["tableGateV1", "combatStateWrittenV1"];
    const seen = () => [agentGatesByTable(), agentReadsWritten()];
    try {
      // Unsigned: dropped, both stay off.
      await deliver(agentEnv("hello", { id: "g0", capabilities }));
      expect(seen()).toEqual([false, false]);
      await deliver(
        await sign(agentEnv("hello.ack", { id: "g1", capabilities })),
      );
      expect(seen()).toEqual([true, true]);
      await deliver(await sign(agentEnv("hello", { id: "g2" })));
      expect(seen()).toEqual([false, false]);
    } finally {
      setAgentTableGate(false);
      setAgentReadsWritten(false);
    }
  });
});

// Agent → module push events (e.g. who has the app open) reach the channel's
// listeners only through the same gate as every other agent envelope.
describe("Channel agent events", () => {
  const payload = { v: 1, seats: [] };

  function listen(channel: Channel) {
    const got: Array<[string, unknown]> = [];
    channel.onEvent((proc, p) => got.push([proc, p]));
    return got;
  }

  it("delivers a signed agent event to every listener, past one that throws", async () => {
    stubGame({ pinned: agentPubB64 });
    const channel = startChannel();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      channel.onEvent(() => {
        throw new Error("listener bug");
      });
      const got = listen(channel);
      await deliver(
        await sign(agentEnv("event", { proc: "app.presence", payload })),
      );
      expect(got).toEqual([["app.presence", payload]]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(emitSpy).not.toHaveBeenCalled(); // an event is never answered
    } finally {
      error.mockRestore();
    }
  });

  it("delivers it on a Gamemaster client that is not the responder", async () => {
    stubGame({ pinned: agentPubB64, responder: false });
    const got = listen(startChannel());
    await deliver(
      await sign(agentEnv("event", { proc: "app.presence", payload })),
    );
    expect(got).toHaveLength(1);
  });

  it("stops delivering to a listener that unsubscribed", async () => {
    stubGame({ pinned: agentPubB64 });
    const channel = startChannel();
    const got: unknown[] = [];
    const off = channel.onEvent((proc) => got.push(proc));
    off();
    await deliver(
      await sign(agentEnv("event", { proc: "app.presence", payload })),
    );
    expect(got).toEqual([]);
  });

  it("drops an event that is unsigned, re-sent by another user, for another world, signed by another key, or nameless", async () => {
    stubGame({ pinned: agentPubB64 });
    const channel = startChannel();
    const got = listen(channel);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const event = (fields: Fields = {}) =>
        agentEnv("event", { proc: "app.presence", payload, ...fields });
      await deliver(event()); // unsigned
      await deliver(await sign(event()), PLAYER); // captured and re-sent
      await deliver(await sign(event({ worldId: "other-world" })));
      const rogue = (await crypto.subtle.generateKey(
        { name: "Ed25519" },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair;
      await deliver(await sign(event(), rogue.privateKey));
      await deliver(await sign(event({ proc: undefined })));
      expect(got).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

// The agent announces itself only when it connects. The window's verdict over a
// long session, on the real channel.
describe("link liveness", () => {
  const verdict = async (channel: Channel, loadedAt: number) => {
    const status = channel.getStatus();
    return setupState({
      now: Date.now(),
      support: "ok",
      hasUser: true,
      online: true,
      password: null,
      pending: null,
      ignored: false,
      paired: (await channel.getPairing()).paired,
      otherGm: status.isResponder ? null : "GM0",
      signs: true,
      pairingIssue: status.pairingIssue,
      listsKeys: false,
      keyEnrolled: null,
      skewMs: status.lastSkewMs,
      lastHeardAt: status.lastAgentHelloAt ?? loadedAt,
      invite: { join: { code: "K7M4QR", tableKey: "k" }, closed: false },
    });
  };

  afterEach(() => vi.useRealTimers());

  it("stays open for as long as the agent answers", async () => {
    vi.useFakeTimers();
    stubGame({ pinned: agentPubB64 });
    const channel = startChannel();
    const loadedAt = Date.now();
    let answered = 0;
    for (let s = 0; s < 1200; s += 5) {
      await vi.advanceTimersByTimeAsync(5000);
      for (const hello of emitted("hello").slice(answered)) {
        answered += 1;
        await deliver(await sign(agentEnv("hello.ack", { id: hello.id })));
      }
      expect((await verdict(channel, loadedAt)).kind).toBe("open");
    }
    expect(answered).toBeGreaterThan(9);
    expect(answered).toBeLessThanOrEqual(1200 / 75);
  });

  it("says a dead agent is silent after three minutes, without a storm", async () => {
    vi.useFakeTimers();
    stubGame({ pinned: agentPubB64 });
    const channel = startChannel();
    const loadedAt = Date.now();
    await vi.advanceTimersByTimeAsync(175_000);
    expect((await verdict(channel, loadedAt)).kind).toBe("open");
    await vi.advanceTimersByTimeAsync(5000);
    expect(await verdict(channel, loadedAt)).toMatchObject({
      problem: "silent",
    });
    await vi.advanceTimersByTimeAsync(570_000);
    expect(emitted("hello")).toHaveLength(750 / 75);
  });

  it("counts any verified envelope as a contact, and no other", async () => {
    vi.useFakeTimers();
    stubGame({ pinned: agentPubB64 });
    const channel = startChannel();
    await deliver({ sig: "x", body: JSON.stringify(agentEnv("event")) });
    expect(channel.getStatus().lastAgentHelloAt).toBeNull();
    await deliver(await sign(agentEnv("event", { proc: "table.invite" })));
    expect(channel.getStatus().lastAgentHelloAt).toBe(Date.now());
    // Recently heard: no need to ask.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(emitted("hello")).toHaveLength(0);
  });

  it("calls nobody on an unpaired world or from another Gamemaster's browser", async () => {
    vi.useFakeTimers();
    for (const world of [
      { pinned: "" },
      { pinned: agentPubB64, responder: false },
    ]) {
      stubGame(world);
      startChannel();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(emitted("hello")).toHaveLength(0);
      vi.clearAllTimers();
    }
  });
});
