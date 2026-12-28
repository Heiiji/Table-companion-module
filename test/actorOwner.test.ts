import { afterEach, describe, expect, it, vi } from "vitest";
import { actorOwnerV1 } from "../src/procedures/actorOwner.js";
import { registerBuiltinProcedures } from "../src/procedures/index.js";
import { MODULE_ID, SETTING_AGENT_USER } from "../src/constants.js";
import { ProcedureRegistry } from "../src/rpc/registry.js";
import { applyUpdate } from "./support/actorUpsertHarness.js";

const ACTOR_ID = "actor00000000001";
const GM = "gm00000000000001";
const COMPANION = "companion0000001";
const ALICE = "alice00000000001";
const BOB = "bob0000000000001";
const CAROL = "carol00000000001";

function world(ownership: Record<string, number>) {
  const user = (id: string, isGM = false, character: string | null = null) => {
    const u = {
      id,
      isGM,
      character,
      update: vi.fn(async (c: { character: string | null }) => {
        u.character = c.character;
      }),
    };
    return u;
  };
  const users = new Map(
    [user(GM, true), user(COMPANION), user(ALICE), user(BOB), user(CAROL)].map(
      (u) => [u.id, u],
    ),
  );
  const actor = {
    id: ACTOR_ID,
    name: "Lancelot",
    ownership,
    flags: {} as Record<string, unknown>,
    update: vi.fn(async (changes: Record<string, unknown>) => {
      applyUpdate(actor as unknown as Record<string, unknown>, changes);
    }),
  };
  vi.stubGlobal("game", {
    user: { id: GM, isGM: true },
    users: { get: (id: string) => users.get(id) },
    actors: { get: (id: string) => (id === ACTOR_ID ? actor : undefined) },
    settings: {
      get: (_m: string, key: string) =>
        key === SETTING_AGENT_USER ? COMPANION : "",
    },
  });
  return { actor, users: (id: string) => users.get(id)! };
}

const request = (over: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  worldId: "world-1",
  tableId: "table-1",
  characterId: "character-1",
  expectedActorId: ACTOR_ID,
  sequence: 1,
  userId: ALICE,
  previousUserId: null,
  ...over,
});

const run = (over?: Record<string, unknown>) =>
  actorOwnerV1(request(over), {} as never) as Promise<{
    appliedRevision: number;
    warnings: string[];
  }>;

afterEach(() => vi.unstubAllGlobals());

describe("actor.owner.v1", () => {
  it("is a signed-only mutation on any system", () => {
    vi.stubGlobal("game", { system: { id: "some-system" } });
    const registry = new ProcedureRegistry();
    registerBuiltinProcedures(registry);
    expect(registry.mutations()).toContain("actor.owner.v1");
    expect(registry.isSignedOnly("actor.owner.v1")).toBe(true);
  });

  it("gives the Actor to a player and takes it from the previous one", async () => {
    const { actor, users } = world({
      default: 0,
      [COMPANION]: 2,
      [ALICE]: 3,
      [CAROL]: 3,
    });
    users(ALICE).character = ACTOR_ID;
    const result = await run({ userId: BOB, previousUserId: ALICE });
    expect(result).toMatchObject({ appliedRevision: 1, warnings: [] });
    expect(actor.ownership).toEqual({
      default: 0,
      [COMPANION]: 2,
      [BOB]: 3,
      [CAROL]: 3,
    });
    expect(users(BOB).character).toBe(ACTOR_ID);
    expect(users(ALICE).character).toBeNull();
    expect(actor.flags[MODULE_ID]).toBeDefined();
  });

  it("keeps the characters players already have", async () => {
    const { users } = world({ default: 0, [ALICE]: 3 });
    users(ALICE).character = "otherActor000001";
    users(BOB).character = "otherActor000002";
    await run({ userId: BOB, previousUserId: ALICE });
    expect(users(ALICE).character).toBe("otherActor000001");
    expect(users(BOB).character).toBe("otherActor000002");
  });

  it("takes the Actor back to nobody", async () => {
    const { actor } = world({ default: 1, [ALICE]: 3 });
    await run({ userId: null, previousUserId: ALICE });
    expect(actor.ownership).toEqual({ default: 1 });
  });

  it("never touches a Gamemaster or the Companion user", async () => {
    const { actor, users } = world({ default: 0, [GM]: 3, [COMPANION]: 2 });
    const result = await run({ userId: GM, previousUserId: COMPANION });
    expect(actor.ownership).toEqual({ default: 0, [GM]: 3, [COMPANION]: 2 });
    expect(users(GM).update).not.toHaveBeenCalled();
    expect(result.warnings).toHaveLength(2);
  });

  it("answers a re-send from its record and orders by sequence", async () => {
    const { actor } = world({ default: 0 });
    await run({ sequence: 2 });
    await run({ sequence: 2 });
    expect(actor.update).toHaveBeenCalledTimes(1);
    await expect(run({ sequence: 1 })).rejects.toMatchObject({
      code: "stale_revision",
    });
    await expect(run({ sequence: 2, userId: BOB })).rejects.toMatchObject({
      code: "revision_conflict",
    });
    // Another character of the app has its own count.
    await run({ characterId: "character-2", userId: BOB });
    expect(actor.ownership).toEqual({ default: 0, [ALICE]: 3, [BOB]: 3 });
  });

  it("refuses when Foundry drops the update, naming the Actor", async () => {
    const { actor } = world({ default: 0 });
    actor.update.mockImplementation(async () => {});
    await expect(run()).rejects.toMatchObject({
      code: "procedure_failed",
      message: expect.stringContaining("Lancelot"),
    });
  });

  it("refuses an unknown user, an unknown Actor and a request naming nobody", async () => {
    world({ default: 0 });
    await expect(run({ userId: "nobody0000000001" })).rejects.toMatchObject({
      code: "user_not_found",
    });
    await expect(
      run({ expectedActorId: "actor00000000009" }),
    ).rejects.toMatchObject({ code: "actor_not_found" });
    await expect(run({ userId: null })).rejects.toMatchObject({
      code: "invalid_args",
    });
  });
});
