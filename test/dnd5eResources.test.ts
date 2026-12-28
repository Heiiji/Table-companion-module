import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dnd5eResourcesV1,
  startDnd5eMaximumWatcher,
  validateDnd5eActorResourcesV1,
  type Dnd5eActorResourcesV1,
} from "../src/procedures/dnd5eResources.js";
import { MODULE_ID, SETTING_AGENT_USER } from "../src/constants.js";
import { setAgentTableGate } from "../src/procedures/upsertShared.js";
import { RpcError } from "../src/rpc/errors.js";
import { applyUpdate, hasFixturePath } from "./support/actorUpsertHarness.js";
import FIXTURE from "./fixtures/dnd5e-6.0.6-character.json";

// SYNTHETIC, shape-only: a prepared dnd5e `character` (the fixture) and its
// condition effects as the dnd5e 6.0.6 source describes them (source-derived,
// not a capture). Status effects carry dnd5e's static ids; a condition effect has
// `type: "condition"`, its primary id in `system.type`, and its implied ids
// in `statuses`.

const ACTOR_ID = "dnd5eActor000001";

interface FakeEffect {
  _id: string;
  type: string;
  system: { type?: string; level?: number | null };
  statuses: string[];
}

/** dnd5e pads `"dnd5e" + id` to 16 characters for its static ids. */
const staticId = (id: string) => ("dnd5e" + id).padEnd(16, "0").slice(0, 16);

const IMPLIED: Record<string, string[]> = {
  paralyzed: ["incapacitated"],
  petrified: ["incapacitated"],
  stunned: ["incapacitated"],
  unconscious: ["incapacitated"],
};

function conditionEffect(id: string, level: number | null = null): FakeEffect {
  return {
    _id: staticId(id),
    type: "condition",
    system: { type: id, level },
    statuses: [id, ...(IMPLIED[id] ?? [])],
  };
}

function fakeCharacter(effects: FakeEffect[] = []) {
  const actor = {
    id: ACTOR_ID,
    name: "Fixture Warlock",
    type: "character",
    flags: {
      [MODULE_ID]: {
        binding: {
          schemaVersion: 1,
          worldId: "world-1",
          tableId: "table-1",
          characterId: "character-1",
        },
      },
    } as Record<string, unknown>,
    system: structuredClone(FIXTURE.actor.system) as Record<string, unknown>,
    effects: { contents: effects },
    updates: [] as Record<string, unknown>[],
    toggles: [] as Array<[string, boolean]>,
    /** Core-derived: every effect's statuses, implied ids included. */
    get statuses(): Set<string> {
      return new Set(actor.effects.contents.flatMap((e) => e.statuses));
    },
    update: vi.fn(async (changes: Record<string, unknown>) => {
      actor.updates.push(changes);
      applyUpdate(actor as unknown as Record<string, unknown>, changes);
    }),
    // Core toggleStatusEffect over static ids, with dnd5e's override for a
    // levelled condition (exhaustion): it ignores `active` and adds a level.
    toggleStatusEffect: vi.fn(
      async (id: string, { active }: { active: boolean }) => {
        actor.toggles.push([id, active]);
        const list = actor.effects.contents;
        const at = list.findIndex((e) => e._id === staticId(id));
        if (id === "exhaustion") {
          if (at >= 0) list[at].system.level = (list[at].system.level ?? 0) + 1;
          else list.push(conditionEffect(id, 1));
          return;
        }
        if (at >= 0) {
          if (active) return true;
          list.splice(at, 1);
          return false;
        }
        if (!active) return;
        list.push(conditionEffect(id));
        return;
      },
    ),
  };
  return actor;
}
type FakeCharacter = ReturnType<typeof fakeCharacter>;

function stubWorld(
  actors: FakeCharacter[],
  {
    id = "dnd5e",
    version = "6.0.6",
    generation = 14,
    isGM = true,
    rulesVersion = "modern",
  } = {},
) {
  vi.stubGlobal("game", {
    user: { id: "gm", isGM },
    settings: {
      get: (ns: string, key: string) =>
        ns === "dnd5e" && key === "rulesVersion" ? rulesVersion : undefined,
    },
    actors: {
      contents: actors,
      get: (actorId: string) => actors.find((a) => a.id === actorId),
    },
    system: { id, version },
    release: { generation },
  });
}

function request(
  overrides: Partial<Dnd5eActorResourcesV1> & Record<string, unknown> = {},
): Dnd5eActorResourcesV1 {
  return {
    schemaVersion: 1,
    actorType: "character",
    worldId: "world-1",
    tableId: "table-1",
    characterId: "character-1",
    expectedActorId: ACTOR_ID,
    sequence: 3,
    ...overrides,
  } as Dnd5eActorResourcesV1;
}

const ALL_SLOTS = {
  spell1: 4,
  spell2: 2,
  spell3: 0,
  spell4: 0,
  spell5: 0,
  spell6: 0,
  spell7: 0,
  spell8: 0,
  spell9: 0,
  pact: 1,
};

async function run(
  actor: FakeCharacter,
  req: unknown,
  world: Parameters<typeof stubWorld>[1] = {},
) {
  stubWorld([actor], world);
  return dnd5eResourcesV1(req, {} as never);
}

async function rejects(pending: unknown, code: string) {
  const promise = Promise.resolve(pending);
  await expect(promise).rejects.toBeInstanceOf(RpcError);
  await expect(promise).rejects.toMatchObject({ code });
}

const held = (actor: FakeCharacter) =>
  actor.effects.contents.map((e) => e.system.type).sort();

const FLAG = `flags.${MODULE_ID}.dnd5eResourcesV1`;

/** An update without the result flag it carries: the counters it writes. */
const counters = (update: Record<string, unknown> | undefined) =>
  Object.fromEntries(
    Object.entries(update ?? {}).filter(([key]) => key !== FLAG),
  );

const flagOf = (actor: FakeCharacter) =>
  (actor.flags[MODULE_ID] as Record<string, Record<string, unknown>>)
    .dnd5eResourcesV1;

afterEach(() => vi.unstubAllGlobals());

describe("dnd5e.resources.v1 validation", () => {
  it.each([
    ["an unknown key", { extra: 1, hp: 1 }],
    ["another actor type", { actorType: "npc", hp: 1 }],
    ["another schema version", { schemaVersion: 2, hp: 1 }],
    ["no group at all", {}],
    ["a negative hp", { hp: -1 }],
    ["a fractional hp", { hp: 1.5 }],
    ["a string hp", { hpTemp: "3" }],
    ["exhaustion above 6", { exhaustion: 7 }],
    ["a slot map missing a key", { slots: { ...ALL_SLOTS, pact: undefined } }],
    ["a slot map with an extra key", { slots: { ...ALL_SLOTS, spell10: 0 } }],
    ["a negative slot", { slots: { ...ALL_SLOTS, spell1: -1 } }],
    ["conditions that are not an array", { conditions: "prone" }],
    ["an unknown condition id", { conditions: ["prone", "bleeding"] }],
    ["exhaustion as a condition", { conditions: ["exhaustion"] }],
    ["concentrating as a condition", { conditions: ["concentrating"] }],
    ["a duplicate condition id", { conditions: ["prone", "prone"] }],
    ["a malformed actor id", { expectedActorId: "short", hp: 1 }],
    ["sequence 0", { sequence: 0, hp: 1 }],
    ["death saves that are not an object", { deathSaves: 1 }],
    ["death saves missing failure", { deathSaves: { success: 1 } }],
    ["death saves missing success", { deathSaves: { failure: 1 } }],
    [
      "death saves with an extra key",
      { deathSaves: { success: 0, failure: 0, stable: true } },
    ],
    ["death successes above 3", { deathSaves: { success: 4, failure: 0 } }],
    ["negative death failures", { deathSaves: { success: 0, failure: -1 } }],
    ["fractional death failures", { deathSaves: { success: 0, failure: 1.5 } }],
    ["a fractional hpTempMax", { hpTempMax: 1.5 }],
    ["a string hpTempMax", { hpTempMax: "-2" }],
    ["an hpTempMax below -9999", { hpTempMax: -10000 }],
    ["a numeric inspiration", { inspiration: 1 }],
    ["a string inspiration", { inspiration: "true" }],
  ])("refuses %s", (_label, overrides) => {
    expect(() =>
      validateDnd5eActorResourcesV1(request(overrides as never)),
    ).toThrow(RpcError);
  });

  it("accepts an empty condition set and every group", () => {
    const req = validateDnd5eActorResourcesV1(
      request({
        hp: 0,
        hpTemp: 0,
        slots: ALL_SLOTS,
        exhaustion: 6,
        conditions: [],
        deathSaves: { success: 3, failure: 0 },
        inspiration: false,
      }),
    );
    expect(req.conditions).toEqual([]);
    expect(req.deathSaves).toEqual({ success: 3, failure: 0 });
    expect(req.inspiration).toBe(false);
    expect(req.slots).toEqual(ALL_SLOTS);
  });
});

describe("dnd5e.resources.v1 runtime gate", () => {
  it.each([
    ["dnd5e below the floor", { version: "5.9.9" }],
    ["a non-strict version", { version: "6.0.6-beta" }],
    ["Foundry 13", { generation: 13 }],
    ["another system", { id: "knight" }],
  ])("refuses %s as unsupported_runtime", async (_label, world) => {
    const actor = fakeCharacter();
    stubWorld([actor], world);
    await rejects(
      dnd5eResourcesV1(request({ hp: 5 }), {} as never),
      "unsupported_runtime",
    );
    expect(actor.update).not.toHaveBeenCalled();
  });

  it("refuses a non-GM responder", async () => {
    const actor = fakeCharacter();
    stubWorld([actor], { isGM: false });
    await rejects(
      dnd5eResourcesV1(request({ hp: 5 }), {} as never),
      "permission_denied",
    );
  });
});

describe("dnd5e.resources.v1 actor resolution", () => {
  it("writes the unbound Actor the app names", async () => {
    const actor = fakeCharacter();
    actor.flags = {};
    await run(actor, request({ hp: 5 }));
    expect(actor.updates[0]["system.attributes.hp.value"]).toBe(5);
  });

  it("writes the named Actor when a duplicate carries the same binding", async () => {
    const original = fakeCharacter();
    const copy = fakeCharacter();
    copy.id = "dnd5eActorCopy01";
    stubWorld([original, copy]);
    await dnd5eResourcesV1(
      request({ hp: 5, expectedActorId: "dnd5eActorCopy01" }),
      {} as never,
    );
    expect(copy.updates[0]["system.attributes.hp.value"]).toBe(5);
    expect(original.updates).toHaveLength(0);
    await rejects(
      dnd5eResourcesV1(
        request({ hp: 5, expectedActorId: "dnd5eActorOther1" }),
        {} as never,
      ),
      "binding_collision",
    );
  });

  it("writes a recorded copy still bound to another character as an unbound Actor, never touching the original", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const original = fakeCharacter();
    const before = structuredClone(original.flags);
    const copy = Object.assign(fakeCharacter(), {
      _stats: { duplicateSource: `Actor.${ACTOR_ID}` },
    });
    copy.id = "dnd5eActorCopy01";
    stubWorld([original, copy]);
    const req = request({
      hp: 5,
      characterId: "character-2",
      expectedActorId: "dnd5eActorCopy01",
    });
    await dnd5eResourcesV1(req, {} as never);
    expect(copy.flags[MODULE_ID]).toMatchObject({});
    expect(
      (copy.flags[MODULE_ID] as Record<string, unknown>).binding,
    ).toBeUndefined();
    expect(
      copy.updates.some((u) => u["system.attributes.hp.value"] === 5),
    ).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(original.flags).toEqual(before);
    expect(original.updates).toHaveLength(0);
    warn.mockRestore();

    // Not a recorded copy: today's refusal, nothing stripped.
    const unrecorded = fakeCharacter();
    unrecorded.id = "dnd5eActorCopy01";
    stubWorld([fakeCharacter(), unrecorded]);
    await rejects(dnd5eResourcesV1(req, {} as never), "binding_conflict");
    expect(unrecorded.updates).toHaveLength(0);
  });

  it("refuses a missing Actor, another binding, or a non-character", async () => {
    const gone = fakeCharacter();
    gone.flags = {};
    stubWorld([]);
    await rejects(
      dnd5eResourcesV1(request({ hp: 5 }), {} as never),
      "deleted_link",
    );

    const other = fakeCharacter();
    (other.flags[MODULE_ID] as Record<string, Record<string, unknown>>)[
      "binding"
    ].characterId = "someone-else";
    await rejects(run(other, request({ hp: 5 })), "binding_conflict");

    // Another table's Actor is never taken over on this lane.
    const elsewhere = fakeCharacter();
    (elsewhere.flags[MODULE_ID] as Record<string, Record<string, unknown>>)[
      "binding"
    ].tableId = "another-table";
    await rejects(run(elsewhere, request({ hp: 5 })), "binding_conflict");
    expect(elsewhere.updates).toHaveLength(0);

    const npc = fakeCharacter();
    npc.type = "npc";
    await rejects(run(npc, request({ hp: 5 })), "binding_conflict");
  });
});

describe("dnd5e.resources.v1 counters", () => {
  it("clamps hit points to the prepared effective maximum", async () => {
    const actor = fakeCharacter();
    const result = await run(actor, request({ hp: 99 }));
    expect(actor.updates).toHaveLength(1);
    expect(actor.updates[0]["system.attributes.hp.value"]).toBe(20);
    expect(flagOf(actor).written).toEqual({ hp: 20 });
    expect(result).toMatchObject({
      outcome: "updated",
      appliedRevision: 3,
      warnings: ["resource_clamped:hp"],
    });
  });

  it("has no upper clamp without a prepared effective maximum", async () => {
    const actor = fakeCharacter();
    (
      actor.system.attributes as { hp: Record<string, unknown> }
    ).hp.effectiveMax = undefined;
    await run(actor, request({ hp: 99 }));
    expect(actor.updates[0]["system.attributes.hp.value"]).toBe(99);
  });

  it("resets the temporary maximum and clamps hit points to the new maximum, in one update", async () => {
    const actor = fakeCharacter();
    const hp = (actor.system.attributes as { hp: Record<string, unknown> }).hp;
    Object.assign(hp, { value: 25, tempmax: 5, effectiveMax: 25 });
    const result = await run(actor, request({ hp: 25, hpTempMax: 0 }));
    expect(counters(actor.updates[0])).toEqual({
      "system.attributes.hp.tempmax": 0,
      "system.attributes.hp.value": 20,
    });
    expect((result as { warnings: string[] }).warnings).toEqual([
      "resource_clamped:hp",
    ]);
  });

  it("raises the ceiling with a positive temporary maximum, and accepts a negative one", async () => {
    const raised = fakeCharacter();
    await run(raised, request({ hp: 24, hpTempMax: 4 }));
    expect(counters(raised.updates[0])).toEqual({
      "system.attributes.hp.tempmax": 4,
      "system.attributes.hp.value": 24,
    });
    const lowered = fakeCharacter();
    await run(lowered, request({ hp: 12, hpTempMax: -10 }));
    expect(counters(lowered.updates[0])).toEqual({
      "system.attributes.hp.tempmax": -10,
      "system.attributes.hp.value": 10,
    });
  });

  it("refuses a fractional hpTempMax with invalid_args", async () => {
    await rejects(
      run(fakeCharacter(), request({ hpTempMax: 0.5 })),
      "invalid_args",
    );
  });

  it("writes temporary hit points as an absolute value", async () => {
    const actor = fakeCharacter();
    (actor.system.attributes as { hp: Record<string, unknown> }).hp.temp = 8;
    await run(actor, request({ hpTemp: 3 }));
    expect(actor.updates[0]["system.attributes.hp.temp"]).toBe(3);
  });

  it("writes only the values that differ, in one update", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ hp: 12, hpTemp: 2, exhaustion: 0 }));
    expect(actor.updates.map((update) => Object.keys(update))).toEqual([
      ["system.attributes.hp.temp", FLAG],
    ]);
  });

  it("clamps a slot to its prepared max and skips a slot level the character lacks", async () => {
    const actor = fakeCharacter();
    const result = await run(
      actor,
      request({
        slots: {
          ...ALL_SLOTS,
          spell1: 1,
          spell2: 9,
          spell3: 2,
          spell9: 4,
          pact: 0,
        },
      }),
    );
    const update = actor.updates[0];
    expect(update["system.spells.spell1.value"]).toBe(1);
    expect(update["system.spells.spell2.value"]).toBe(3);
    expect(update["system.spells.pact.value"]).toBe(0);
    // spell3 has a prepared max of 0, spell9 none: never written.
    expect(update).not.toHaveProperty("system.spells.spell3.value");
    expect(update).not.toHaveProperty("system.spells.spell9.value");
    expect((result as { warnings: string[] }).warnings).toEqual([
      "resource_clamped:spell2",
    ]);
  });

  it("never toggles the exhaustion status: exhaustion is written as the number", async () => {
    const actor = fakeCharacter([conditionEffect("exhaustion", 2)]);
    (actor.system.attributes as Record<string, unknown>).exhaustion = 2;
    await run(actor, request({ exhaustion: 1, conditions: [] }));
    expect(actor.updates[0]["system.attributes.exhaustion"]).toBe(1);
    expect(actor.toggleStatusEffect).not.toHaveBeenCalled();
    // The exhaustion effect is dnd5e's to move, from its own update hook.
    expect(held(actor)).toEqual(["exhaustion"]);
  });
});

describe("dnd5e.resources.v1 rules version", () => {
  it("leaves exhaustion to Foundry on a 2014-rules world, and writes the rest", async () => {
    const actor = fakeCharacter();
    const result = await run(actor, request({ exhaustion: 3, hpTemp: 4 }), {
      rulesVersion: "legacy",
    });
    expect(counters(actor.updates[0])).toEqual({
      "system.attributes.hp.temp": 4,
    });
    expect(
      (actor.system.attributes as Record<string, unknown>).exhaustion,
    ).toBe(0);
    expect((result as { warnings: string[] }).warnings).toEqual([
      "exhaustion_unavailable:legacy_rules",
    ]);
  });

  it("writes exhaustion on a 2024-rules world", async () => {
    const actor = fakeCharacter();
    const result = await run(actor, request({ exhaustion: 3 }), {
      rulesVersion: "modern",
    });
    expect(counters(actor.updates[0])).toEqual({
      "system.attributes.exhaustion": 3,
    });
    expect((result as { warnings: string[] }).warnings).toEqual([]);
  });

  it("records the written exhaustion, though dnd5e prepares it from an effect that lands later", async () => {
    // dnd5e 6.0.x prepares `attributes.exhaustion` from the exhaustion
    // effect's level, and moves that effect from an update hook it does not
    // await: right after the update the prepared value is still the old one.
    const actor = fakeCharacter();
    const write = actor.update.getMockImplementation()!;
    actor.update.mockImplementation(async (changes) => {
      await write(changes);
      if ("system.attributes.exhaustion" in changes)
        (actor.system.attributes as Record<string, unknown>).exhaustion = 0;
    });
    await run(actor, request({ sequence: 3, exhaustion: 3 }));
    expect(flagOf(actor).written).toEqual({ exhaustion: 3 });
    expect(actor.updates).toHaveLength(1);

    // The effect lands; a later write on a base from before the first one is
    // not a conflict: Foundry holds what this lane wrote.
    (actor.system.attributes as Record<string, unknown>).exhaustion = 3;
    actor.update.mockImplementation(write);
    await run(
      actor,
      request({ sequence: 4, exhaustion: 5, base: { exhaustion: 0 } }),
    );
    expect(counters(actor.updates.at(-1))).toEqual({
      "system.attributes.exhaustion": 5,
    });
  });
});

describe("dnd5e.resources.v1 death saves and inspiration", () => {
  it("accepts either group alone", () => {
    expect(
      validateDnd5eActorResourcesV1(
        request({ deathSaves: { success: 0, failure: 3 } }),
      ).deathSaves,
    ).toEqual({ success: 0, failure: 3 });
    expect(
      validateDnd5eActorResourcesV1(request({ inspiration: true })).inspiration,
    ).toBe(true);
  });

  it("writes both counters and inspiration with the other counters in one update", async () => {
    const actor = fakeCharacter();
    await run(
      actor,
      request({
        hp: 0,
        deathSaves: { success: 2, failure: 1 },
        inspiration: true,
      }),
    );
    expect(actor.update).toHaveBeenCalledTimes(1);
    expect(counters(actor.updates[0])).toEqual({
      "system.attributes.hp.value": 0,
      "system.attributes.death.success": 2,
      "system.attributes.death.failure": 1,
      "system.attributes.inspiration": true,
    });
  });

  it("writes only the death counter and inspiration that differ", async () => {
    const actor = fakeCharacter();
    const attributes = actor.system.attributes as Record<string, unknown>;
    attributes.death = { success: 1, failure: 2 };
    attributes.inspiration = true;
    await run(
      actor,
      request({ deathSaves: { success: 1, failure: 0 }, inspiration: false }),
    );
    const keys = Object.keys(actor.updates[0]).filter(
      (k) => !k.startsWith("flags."),
    );
    expect(keys).toEqual([
      "system.attributes.death.failure",
      "system.attributes.inspiration",
    ]);
  });

  it("warns instead of writing when the Actor has no death save field", async () => {
    const actor = fakeCharacter();
    delete (actor.system.attributes as Record<string, unknown>).death;
    const result = await run(
      actor,
      request({ deathSaves: { success: 1, failure: 1 }, inspiration: true }),
    );
    expect((result as { warnings: string[] }).warnings).toEqual([
      "resource_unavailable:deathSaves",
    ]);
    expect(actor.updates[0]).not.toHaveProperty(
      "system.attributes.death.success",
    );
    expect(actor.updates[0]["system.attributes.inspiration"]).toBe(true);
  });
});

describe("dnd5e.resources.v1 hit dice", () => {
  const withClasses = () => {
    const actor = fakeCharacter() as FakeCharacter & {
      items: { contents: Array<Record<string, unknown>> };
      updateEmbeddedDocuments: ReturnType<typeof vi.fn>;
    };
    const cls = (id: string, denomination: string, levels: number) => ({
      id,
      type: "class",
      system: { levels, hd: { denomination, spent: 1 } },
    });
    actor.items = {
      contents: [cls("wizard", "d6", 3), cls("fighter", "d10", 2)],
    };
    actor.updateEmbeddedDocuments = vi.fn(
      async (_type: string, updates: Array<Record<string, unknown>>) => {
        for (const u of updates) {
          const item = actor.items.contents.find((i) => i.id === u._id)!;
          (item.system as { hd: { spent: unknown } }).hd.spent =
            u["system.hd.spent"];
        }
      },
    );
    return actor;
  };
  const spent = (actor: ReturnType<typeof withClasses>) =>
    actor.items.contents.map(
      (i) => (i.system as { hd: { spent: number } }).hd.spent,
    );

  // Three left of five: a d6 spent in the wizard, a d10 in the fighter.
  it.each([
    ["spends the largest die first", 1, [2, 2], []],
    ["recovers the largest die first", 4, [1, 0], []],
    ["recovers every die on a long rest", 5, [0, 0], []],
    ["stops at none left", 0, [3, 2], []],
    ["clamps above the total", 9, [0, 0], ["resource_clamped:hitDice"]],
  ])("%s", async (_label, hitDice, after, warnings) => {
    const actor = withClasses();
    stubWorld([actor]);
    const result = (await run(actor, request({ hitDice }))) as {
      warnings: string[];
    };
    expect(spent(actor)).toEqual(after);
    expect(result.warnings).toEqual(warnings);
  });
});

describe("dnd5e.resources.v1 conditions", () => {
  it("turns a condition on", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ conditions: ["prone"] }));
    expect(actor.toggles).toEqual([["prone", true]]);
    expect(held(actor)).toEqual(["prone"]);
  });

  it("turns a condition off", async () => {
    const actor = fakeCharacter([
      conditionEffect("prone"),
      conditionEffect("blinded"),
    ]);
    await run(actor, request({ conditions: ["blinded"] }));
    expect(actor.toggles).toEqual([["prone", false]]);
    expect(held(actor)).toEqual(["blinded"]);
  });

  it("leaves an already-present condition alone", async () => {
    const actor = fakeCharacter([conditionEffect("blinded")]);
    await run(actor, request({ conditions: ["blinded"] }));
    expect(actor.toggleStatusEffect).not.toHaveBeenCalled();
  });

  it("stunned keeps its implied incapacitated", async () => {
    // actor.statuses holds {stunned, incapacitated}; the app's set holds only
    // the primary id. Nothing may be toggled.
    const actor = fakeCharacter([conditionEffect("stunned")]);
    expect(actor.statuses.has("incapacitated")).toBe(true);
    await run(actor, request({ conditions: ["stunned"] }));
    expect(actor.toggleStatusEffect).not.toHaveBeenCalled();
    expect(held(actor)).toEqual(["stunned"]);
  });

  it("leaves concentrating, bloodied and non-condition effects untouched", async () => {
    const concentrating: FakeEffect = {
      _id: staticId("concentrating"),
      type: "base",
      system: {},
      statuses: ["concentrating"],
    };
    const bloodied: FakeEffect = {
      _id: staticId("bloodied"),
      type: "base",
      system: {},
      statuses: ["bloodied"],
    };
    const actor = fakeCharacter([
      concentrating,
      bloodied,
      conditionEffect("poisoned"),
    ]);
    await run(actor, request({ conditions: [] }));
    expect(actor.toggles).toEqual([["poisoned", false]]);
    expect(actor.effects.contents).toEqual([concentrating, bloodied]);
  });

  it("treats the set as the full set, and an absent set as hands-off", async () => {
    const actor = fakeCharacter([
      conditionEffect("blinded"),
      conditionEffect("charmed"),
    ]);
    await run(actor, request({ sequence: 1, hp: 5 }));
    expect(actor.toggleStatusEffect).not.toHaveBeenCalled();
    await run(
      actor,
      request({ sequence: 2, conditions: ["charmed", "restrained"] }),
    );
    expect(actor.toggles).toEqual([
      ["blinded", false],
      ["restrained", true],
    ]);
    expect(held(actor)).toEqual(["charmed", "restrained"]);
  });

  it("a retry after a failed toggle finishes the write", async () => {
    const actor = fakeCharacter();
    const toggle = actor.toggleStatusEffect.getMockImplementation()!;
    actor.toggleStatusEffect.mockImplementationOnce(toggle);
    actor.toggleStatusEffect.mockImplementationOnce(async () => {
      throw new Error("socket lost");
    });
    const req = request({ hp: 4, conditions: ["blinded", "prone"] });
    await expect(run(actor, req)).rejects.toThrow("socket lost");
    expect(actor.update).not.toHaveBeenCalled();
    await run(actor, req);
    expect(held(actor)).toEqual(["blinded", "prone"]);
    expect(actor.updates[0]["system.attributes.hp.value"]).toBe(4);
  });
});

describe("dnd5e.resources.v1 convergence", () => {
  it("replays the same sequence without writing", async () => {
    const actor = fakeCharacter();
    const req = request({ hp: 5, conditions: ["prone"] });
    const first = await run(actor, req);
    const second = await run(actor, req);
    expect(second).toEqual(first);
    expect(actor.update).toHaveBeenCalledTimes(1);
    expect(actor.toggleStatusEffect).toHaveBeenCalledTimes(1);
  });

  it("refuses an older sequence and a same-sequence edit", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ sequence: 5, hp: 5 }));
    await rejects(
      run(actor, request({ sequence: 4, hp: 6 })),
      "stale_revision",
    );
    await rejects(
      run(actor, request({ sequence: 5, hp: 6 })),
      "revision_conflict",
    );
  });

  it("a new sequence re-sending recorded values writes nothing", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ sequence: 1, hp: 5 }));
    await run(actor, request({ sequence: 2, hp: 5 }));
    expect(actor.update).toHaveBeenCalledTimes(1);
  });
});

describe("dnd5e.resources.v1 hpEffectiveMax", () => {
  it("reads the prepared effective maximum after the update, into the result and the flag", async () => {
    const actor = fakeCharacter();
    const write = actor.update.getMockImplementation()!;
    // Foundry prepares the Actor again after an update: here the exhaustion
    // write halves the maximum (exhaustion 4, legacy rules).
    actor.update.mockImplementation(async (changes) => {
      await write(changes);
      if ("system.attributes.exhaustion" in changes)
        (
          actor.system.attributes as { hp: Record<string, unknown> }
        ).hp.effectiveMax = 10;
    });
    const result = await run(actor, request({ exhaustion: 4 }));
    expect(result).toMatchObject({ hpEffectiveMax: 10 });
    expect(flagOf(actor)).toMatchObject({
      schemaVersion: 1,
      outcome: "updated",
      appliedRevision: 3,
      warnings: [],
      hpEffectiveMax: 10,
    });
    expect(flagOf(actor).contentDigest).toEqual(expect.any(String));
  });

  it("replays the stored value, and reports the current one when nothing is written", async () => {
    const actor = fakeCharacter();
    const req = request({ sequence: 1, hp: 5 });
    expect(await run(actor, req)).toMatchObject({ hpEffectiveMax: 20 });
    const hp = (actor.system.attributes as { hp: Record<string, unknown> }).hp;
    hp.effectiveMax = 18;
    expect(await run(actor, req)).toMatchObject({ hpEffectiveMax: 20 });
    expect(await run(actor, request({ sequence: 2, hp: 5 }))).toMatchObject({
      hpEffectiveMax: 18,
    });
  });

  it("floors at 0 and is absent without a finite prepared maximum", async () => {
    const actor = fakeCharacter();
    const hp = (actor.system.attributes as { hp: Record<string, unknown> }).hp;
    hp.effectiveMax = -3.5;
    expect(await run(actor, request({ sequence: 1, hp: 0 }))).toMatchObject({
      hpEffectiveMax: 0,
    });
    hp.effectiveMax = undefined;
    const result = await run(actor, request({ sequence: 2, hpTemp: 4 }));
    expect(result).not.toHaveProperty("hpEffectiveMax");
    expect(flagOf(actor)).not.toHaveProperty("hpEffectiveMax");
  });
});

/** What dnd5e does around an update (source-derived, dnd5e 6.0.6,
 * data/actor/templates/attributes.mjs): preUpdateHP zeroes the death saves of
 * a character healed up from 0 hit points, and the Actor is prepared again
 * from its stored data (`_source`): the effective maximum is `max + tempmax`,
 * and it caps the prepared hit points, not the stored ones; the pact slots are
 * capped at their maximum the same way. `bonus` is an Active Effect's on the
 * maximum. */
function likeDnd5e(actor: FakeCharacter, { bonus = 0 } = {}) {
  type Prepared = {
    attributes: { hp: Record<string, number>; death: Record<string, number> };
    spells: { pact: Record<string, number> };
  };
  const prepared = actor.system as Prepared;
  const stored = structuredClone(prepared);
  Object.assign(actor, { _source: { system: stored } });
  const write = actor.update.getMockImplementation()!;
  actor.update.mockImplementation(async (changes) => {
    const healed =
      prepared.attributes.hp.value <= 0 &&
      Number(changes["system.attributes.hp.value"]) > 0;
    await write(changes);
    applyUpdate({ system: stored, flags: {} }, changes);
    // Foundry expands the dotted keys of the object it is given, in place.
    const sent = changes[FLAG] as
      { written: Record<string, unknown> } | undefined;
    if (sent) {
      const expanded = {};
      applyUpdate(expanded, sent.written);
      for (const key of Object.keys(sent.written)) delete sent.written[key];
      Object.assign(sent.written, expanded);
    }
    if (healed) {
      const none = { success: 0, failure: 0 };
      Object.assign(prepared.attributes.death, none);
      Object.assign(stored.attributes.death, none);
    }
    const { hp } = prepared.attributes;
    hp.effectiveMax = Math.max(hp.max + hp.tempmax + bonus, 0);
    hp.value = Math.min(stored.attributes.hp.value, hp.effectiveMax);
    const { pact } = prepared.spells;
    pact.value = Math.min(stored.spells.pact.value, pact.max);
  });
  return {
    prepared,
    stored,
    /** A Gamemaster's edit in Foundry, left out of the lane's updates. */
    edit: async (changes: Record<string, unknown>) => {
      await actor.update(changes);
      actor.updates.pop();
    },
  };
}

describe("dnd5e.resources.v1 values and result flag together", () => {
  it("shows a reader no value without the sequence that wrote it", async () => {
    const actor = fakeCharacter();
    const { stored } = likeDnd5e(actor);
    const write = actor.update.getMockImplementation()!;
    const seen: unknown[] = [];
    actor.update.mockImplementation(async (changes) => {
      await write(changes);
      seen.push([stored.attributes.hp.value, flagOf(actor)?.appliedRevision]);
    });
    // Two quick hits, the second sent on a base from before the first.
    await run(actor, request({ sequence: 1, hp: 10, base: { hp: 12 } }));
    await run(actor, request({ sequence: 2, hp: 9, base: { hp: 12 } }));
    expect(seen).toEqual([
      [10, 1],
      [9, 2],
    ]);
  });

  it("predicts the effective maximum a new temporary maximum gives", async () => {
    const actor = fakeCharacter();
    likeDnd5e(actor);
    const result = await run(actor, request({ hp: 24, hpTempMax: 4 }));
    expect(result).toMatchObject({ hpEffectiveMax: 24 });
    expect(flagOf(actor)).toMatchObject({
      hpEffectiveMax: 24,
      written: { hp: 24, hpTempMax: 4 },
    });
    expect(actor.updates).toHaveLength(1);
  });

  it("records the death saves dnd5e zeroes on a heal from 0, in the same update", async () => {
    const actor = fakeCharacter();
    const { stored, edit } = likeDnd5e(actor);
    await edit({
      "system.attributes.hp.value": 0,
      "system.attributes.death.success": 1,
      "system.attributes.death.failure": 2,
    });
    await run(
      actor,
      request({ hp: 5, deathSaves: { success: 1, failure: 2 } }),
    );
    expect(stored.attributes.death).toMatchObject({ success: 0, failure: 0 });
    expect(flagOf(actor).written).toEqual({
      hp: 5,
      deathSaves: { success: 0, failure: 0 },
    });
    expect(actor.updates).toHaveLength(1);
  });

  it("corrects the flag alone when Foundry prepared something else", async () => {
    const actor = fakeCharacter();
    likeDnd5e(actor, { bonus: -2 });
    const result = await run(actor, request({ hp: 24, hpTempMax: 4 }));
    expect(result).toMatchObject({ hpEffectiveMax: 22 });
    expect(result).not.toHaveProperty("written");
    expect(flagOf(actor)).toMatchObject({
      appliedRevision: 3,
      hpEffectiveMax: 22,
      // The stored number, which is the one the app reads.
      written: { hp: 24, hpTempMax: 4 },
    });
    expect(actor.updates).toHaveLength(2);
    expect(Object.keys(actor.updates[1])).toEqual([FLAG]);
  });

  it("deletes a predicted maximum Foundry no longer prepares", async () => {
    const actor = fakeCharacter();
    const { hp } = actor.system.attributes as { hp: Record<string, unknown> };
    const write = actor.update.getMockImplementation()!;
    actor.update.mockImplementation(async (changes) => {
      await write(changes);
      hp.effectiveMax = undefined;
    });
    const result = await run(actor, request({ hp: 5 }));
    expect(result).not.toHaveProperty("hpEffectiveMax");
    expect(flagOf(actor)).not.toHaveProperty("hpEffectiveMax");
    expect(actor.updates).toHaveLength(2);
  });

  it("after a stop before the correction, replays the prediction, and the next write repairs it", async () => {
    const actor = fakeCharacter();
    const { stored } = likeDnd5e(actor, { bonus: -2 });
    const write = actor.update.getMockImplementation()!;
    actor.update.mockImplementationOnce(write);
    actor.update.mockImplementationOnce(async () => {
      throw new Error("socket lost");
    });
    const req = request({ sequence: 1, hp: 24, hpTempMax: 4 });
    await expect(run(actor, req)).rejects.toThrow("socket lost");
    expect(stored.attributes.hp.value).toBe(24);

    // Stale until the next write: the maximum.
    expect(await run(actor, req)).toMatchObject({
      appliedRevision: 1,
      hpEffectiveMax: 24,
    });
    expect(actor.update).toHaveBeenCalledTimes(2);

    expect(
      await run(
        actor,
        request({ sequence: 2, hp: 20, hpTempMax: 4, base: { hp: 12 } }),
      ),
    ).toMatchObject({ hpEffectiveMax: 22 });
    expect(flagOf(actor)).toMatchObject({
      appliedRevision: 2,
      hpEffectiveMax: 22,
      written: { hp: 20, hpTempMax: 4 },
    });
  });

  it("reports an update Foundry dropped, and records nothing", async () => {
    const actor = fakeCharacter();
    actor.update.mockImplementationOnce(async () => {});
    await rejects(run(actor, request({ hp: 5 })), "procedure_failed");
    expect(flagOf(actor)).toBeUndefined();
    await run(actor, request({ hp: 5 }));
    expect(flagOf(actor)).toMatchObject({ appliedRevision: 3 });
  });
});

describe("dnd5e.resources.v1 base (compare-and-set)", () => {
  it("validates base with the counters' keys and bounds", () => {
    expect(
      validateDnd5eActorResourcesV1(
        request({ hp: 10, base: { hp: 12, conditions: ["prone"] } }),
      ).base,
    ).toEqual({ hp: 12, conditions: ["prone"] });
    for (const [base, path] of [
      [{ sequence: 1 }, "base.sequence"],
      [{ exhaustion: 9 }, "base.exhaustion"],
      [{ slots: { spell1: 1 } }, "base.slots.spell2"],
      [{ conditions: ["dazed"] }, "base.conditions"],
    ] as const)
      expect(() =>
        validateDnd5eActorResourcesV1(request({ hp: 10, base: base as never })),
      ).toThrow(path);
  });

  it("writes when Foundry still holds the base", async () => {
    const actor = fakeCharacter();
    await run(
      actor,
      request({
        hp: 10,
        slots: { ...ALL_SLOTS, spell1: 3 },
        base: { hp: 12, slots: ALL_SLOTS, conditions: [] },
      }),
    );
    expect(actor.updates[0]).toMatchObject({
      "system.attributes.hp.value": 10,
      "system.spells.spell1.value": 3,
    });
  });

  it("refuses everything with base_conflict when hit points moved in Foundry", async () => {
    const actor = fakeCharacter();
    actor.system.attributes = {
      ...(actor.system.attributes as object),
      hp: { value: 7, max: 20, temp: 0, tempmax: 0, effectiveMax: 20 },
    };
    const pending = run(
      actor,
      request({
        hp: 10,
        conditions: ["blinded"],
        base: { hp: 12, conditions: [] },
      }),
    );
    await rejects(pending, "base_conflict");
    await expect(pending).rejects.toThrow(/Foundry changed hp first/);
    expect(actor.updates).toHaveLength(0);
    expect(actor.toggles).toHaveLength(0);
  });

  it("refuses when the GM added a condition in Foundry, keeping it", async () => {
    const actor = fakeCharacter([conditionEffect("prone")]);
    await rejects(
      run(
        actor,
        request({ conditions: ["blinded"], base: { conditions: [] } }),
      ),
      "base_conflict",
    );
    expect(held(actor)).toEqual(["prone"]);
    expect(actor.updates).toHaveLength(0);
  });

  it("compares a condition set regardless of order, and a slot by key", async () => {
    const actor = fakeCharacter([
      conditionEffect("prone"),
      conditionEffect("blinded"),
    ]);
    await run(
      actor,
      request({
        conditions: ["blinded"],
        base: { conditions: ["prone", "blinded"] },
      }),
    );
    expect(held(actor)).toEqual(["blinded"]);
    await rejects(
      run(
        fakeCharacter(),
        request({
          slots: { ...ALL_SLOTS, spell1: 2 },
          base: { slots: { ...ALL_SLOTS, spell1: 3 } },
        }),
      ),
      "base_conflict",
    );
  });

  it("ignores a base for a counter the request does not write", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ hp: 10, base: { hp: 12, hpTemp: 5 } }));
    expect(actor.updates[0]).toMatchObject({
      "system.attributes.hp.value": 10,
    });
  });

  it("without a base writes over a Foundry edit, as before", async () => {
    const actor = fakeCharacter([conditionEffect("prone")]);
    await run(actor, request({ conditions: ["blinded"] }));
    expect(held(actor)).toEqual(["blinded"]);
  });

  it("accepts a base read before the app's own previous write landed, not a later Foundry edit", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ sequence: 3, hp: 10, base: { hp: 12 } }));
    await run(actor, request({ sequence: 4, hp: 8, base: { hp: 12 } }));
    expect(actor.updates.at(-1)).toMatchObject({
      "system.attributes.hp.value": 8,
    });
    (actor.system.attributes as { hp: { value: number } }).hp.value = 15;
    await rejects(
      run(actor, request({ sequence: 5, hp: 6, base: { hp: 12 } })),
      "base_conflict",
    );
  });
});

describe("dnd5e.resources.v1 base on a counter dnd5e caps", () => {
  /** A temporary maximum of +10 that ended while the character held 30 hit
   * points: 30 stored, 20 prepared (the maximum), 30 on the app's side. */
  async function endedTemporaryMaximum() {
    const actor = fakeCharacter();
    const foundry = likeDnd5e(actor);
    await foundry.edit({
      "system.attributes.hp.tempmax": 10,
      "system.attributes.hp.value": 30,
    });
    await foundry.edit({ "system.attributes.hp.tempmax": 0 });
    expect(foundry.stored.attributes.hp.value).toBe(30);
    expect(foundry.prepared.attributes.hp.value).toBe(20);
    return { actor, ...foundry };
  }

  it("accepts the stored hit points after a temporary maximum ended, and later writes too", async () => {
    const { actor, stored } = await endedTemporaryMaximum();
    const base = { hp: 30, conditions: [] };
    const first = await run(
      actor,
      request({ sequence: 1, hp: 30, conditions: ["prone"], base }),
    );
    expect(first).toMatchObject({
      hpEffectiveMax: 20,
      warnings: ["resource_clamped:hp"],
    });
    expect(held(actor)).toEqual(["prone"]);
    expect(stored.attributes.hp.value).toBe(20);
    expect(flagOf(actor).written).toMatchObject({ hp: 20 });

    // Sent before the first one's result came back, then after it.
    await run(actor, request({ sequence: 2, hp: 18, base: { hp: 30 } }));
    await run(actor, request({ sequence: 3, hp: 17, base: { hp: 18 } }));
    expect(stored.attributes.hp.value).toBe(17);
  });

  it("still refuses when Foundry's hit points really moved", async () => {
    const { actor, stored, edit } = await endedTemporaryMaximum();
    await edit({ "system.attributes.hp.value": 15 });
    await rejects(
      run(actor, request({ hp: 30, base: { hp: 30 } })),
      "base_conflict",
    );
    expect(stored.attributes.hp.value).toBe(15);
    expect(actor.updates).toHaveLength(0);
  });

  it("accepts the capped hit points as a base, and stores the ones it writes", async () => {
    const { actor, stored, prepared, edit } = await endedTemporaryMaximum();
    await run(actor, request({ hp: 20, base: { hp: 20 } }));
    expect(stored.attributes.hp.value).toBe(20);
    // The old 30 does not come back with the next temporary maximum.
    await edit({ "system.attributes.hp.tempmax": 10 });
    expect(prepared.attributes.hp.value).toBe(20);
  });

  it("accepts the stored pact slots above a maximum that went down", async () => {
    const actor = fakeCharacter();
    const { stored, prepared, edit } = likeDnd5e(actor);
    await edit({ "system.spells.pact.value": 2 });
    prepared.spells.pact.max = 1;
    prepared.spells.pact.value = 1;
    const slots = { ...ALL_SLOTS, pact: 2 };
    await run(actor, request({ hp: 9, slots, base: { hp: 12, slots } }));
    expect(stored.attributes.hp.value).toBe(9);
    expect(stored.spells.pact.value).toBe(1);
  });

  it("compares exhaustion with its effect's level, never the stored number", async () => {
    const actor = fakeCharacter();
    likeDnd5e(actor);
    // The token's status menu moves the effect alone.
    (actor.system.attributes as Record<string, unknown>).exhaustion = 3;
    await rejects(
      run(actor, request({ exhaustion: 1, base: { exhaustion: 0 } })),
      "base_conflict",
    );
    await run(actor, request({ exhaustion: 1, base: { exhaustion: 3 } }));
    expect(counters(actor.updates.at(-1))).toEqual({
      "system.attributes.exhaustion": 1,
    });
  });
});

describe("the prepared maximum, kept in the flag", () => {
  const handlers: Record<string, Array<() => void>> = {};
  const fire = (hook: string) => handlers[hook]?.forEach((fn) => fn());

  /** Starts the watcher as a Gamemaster's tab does. Each Actor update fires its
   * hook, as Foundry does. */
  function watch(
    actors: FakeCharacter[],
    { responder = true, paired = true, ...world } = {} as {
      responder?: boolean;
      paired?: boolean;
    } & Parameters<typeof stubWorld>[1],
    { slotMaxima = false } = {},
  ) {
    for (const actor of actors) {
      // The slot maxima ride in the same flag: left out here, one test below.
      if (!slotMaxima)
        for (const slot of Object.values(
          (actor.system.spells ?? {}) as Record<string, { max?: number }>,
        ))
          delete slot.max;
      const write = actor.update.getMockImplementation()!;
      actor.update.mockImplementation(async (changes) => {
        await write(changes);
        fire("updateActor");
      });
    }
    const role = (now: { responder: boolean; paired: boolean }) => {
      stubWorld(actors, world);
      const { game } = globalThis as unknown as {
        game: { user: object; users: object; settings: { get: unknown } };
      };
      game.users = { activeGM: now.responder ? game.user : { id: "gm2" } };
      const get = game.settings.get as (ns: string, key: string) => unknown;
      game.settings.get = (ns: string, key: string) =>
        key === SETTING_AGENT_USER ? (now.paired ? "comp" : "") : get(ns, key);
    };
    role({ responder, paired });
    startDnd5eMaximumWatcher();
    return role;
  }

  const hpOf = (actor: FakeCharacter) =>
    (actor.system.attributes as { hp: Record<string, unknown> }).hp;
  const settle = () => vi.advanceTimersByTimeAsync(3000);
  const only = (value: unknown) => ({ [FLAG]: { hpEffectiveMax: value } });

  beforeEach(() => {
    for (const hook of Object.keys(handlers)) delete handlers[hook];
    vi.useFakeTimers();
    vi.stubGlobal("Hooks", {
      on: (hook: string, fn: () => void) => {
        (handlers[hook] ??= []).push(fn);
        return 0;
      },
    });
  });
  afterEach(() => vi.useRealTimers());

  it("is written at start on the characters that differ, one after the other, then nothing at rest", async () => {
    const actors = Array.from({ length: 30 }, (_, i) => {
      const actor = fakeCharacter();
      actor.id = `dnd5eActor${String(i).padStart(6, "0")}`;
      return actor;
    });
    for (const actor of actors.slice(3))
      (actor.flags[MODULE_ID] as Record<string, unknown>).dnd5eResourcesV1 = {
        hpEffectiveMax: 20,
      };
    const npc = fakeCharacter();
    npc.type = "npc";
    let running = 0;
    let most = 0;
    for (const actor of actors) {
      const write = actor.update.getMockImplementation()!;
      actor.update.mockImplementation(async (changes) => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 40));
        await write(changes);
        running--;
      });
    }
    watch([npc, ...actors]);
    await settle();
    expect(actors.slice(0, 3).map((actor) => actor.updates)).toEqual([
      [only(20)],
      [only(20)],
      [only(20)],
    ]);
    expect(most).toBe(1);
    for (const actor of [npc, ...actors.slice(3)])
      expect(actor.update).not.toHaveBeenCalled();
    await settle();
    expect(actors[0].updates).toHaveLength(1);
  });

  it("records the armor class and the initiative beside it, and only what moved", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ hp: 12 }));
    const written = structuredClone(flagOf(actor));
    const attributes = actor.system.attributes as Record<string, unknown>;
    attributes.ac = { value: 15 };
    attributes.init = { total: 3 };
    watch([actor]);
    await settle();
    expect(actor.updates.at(-1)).toEqual({ [FLAG]: { ac: 15, initiative: 3 } });
    expect(flagOf(actor)).toEqual({ ...written, ac: 15, initiative: 3 });
    // A shield, then a number dnd5e no longer prepares; nothing at rest.
    attributes.ac = { value: 17 };
    for (const fn of handlers.updateItem) fn();
    await settle();
    expect(actor.updates.at(-1)).toEqual({ [FLAG]: { ac: 17 } });
    attributes.init = {};
    for (const fn of handlers.updateActor) fn();
    await settle();
    expect(flagOf(actor)).toEqual({ ...written, ac: 17 });
    const writes = actor.updates.length;
    for (const fn of handlers.updateActor) fn();
    await settle();
    expect(actor.updates).toHaveLength(writes);
    // The next write of the app keeps them.
    await run(actor, request({ hp: 11, sequence: 99 } as never));
    expect(flagOf(actor)).toMatchObject({ ac: 17 });
  });

  it("records the hit dice and the other prepared numbers as one text", async () => {
    const actor = fakeCharacter();
    const system = actor.system as Record<string, Record<string, unknown>>;
    system.attributes.prof = 3;
    system.attributes.spellcasting = "int";
    system.attributes.spell = { dc: 14, attack: 6 };
    system.attributes.movement = { units: "m", speeds: { walk: 9 } };
    system.attributes.hd = { value: 3, max: 5, largestAvailable: "d10" };
    system.abilities = { str: { value: 8, mod: -1, save: { value: -1 } } };
    system.skills = { prc: { total: 5, passive: 15 } };
    watch([actor]);
    await settle();
    expect(flagOf(actor)).toMatchObject({
      hd: 3,
      hdMax: 5,
      numbers:
        "proficiency_bonus=3,speed=30,passive_perception=15," +
        "spellcasting_ability=intelligence,spell_save_dc=14,spell_attack_bonus=6," +
        "strength=8,strength_mod=-1,save_strength=-1,skill_perception=5," +
        "hit_die_size=d10",
    });
  });

  it("records the spell slot maxima, a level the character has not as 0", async () => {
    const actor = fakeCharacter();
    watch([actor], {}, { slotMaxima: true });
    await settle();
    expect(flagOf(actor)).toMatchObject({
      slotMax1: 4,
      slotMax2: 3,
      slotMax3: 0,
      slotMax9: 0,
      slotMaxPact: 2,
    });
    // The next write of the app keeps them.
    await run(actor, request({ hp: 11 }));
    expect(flagOf(actor)).toMatchObject({ slotMax1: 4, slotMaxPact: 2 });
  });

  it.each([
    ["Aid cast", "createActiveEffect", 25],
    ["Aid ended", "deleteActiveEffect", 15],
    ["an effect switched off or expired", "updateActiveEffect", 15],
    ["a level gained", "updateItem", 28],
    ["an item given", "createItem", 25],
    ["an item taken", "deleteItem", 15],
    ["a temporary maximum typed", "updateActor", 30],
    ["a character brought in", "createActor", 25],
    ["the world linked again", "updateSetting", 25],
  ])("follows %s", async (_label, hook, maximum) => {
    const actor = fakeCharacter();
    await run(actor, request({ hp: 12 }));
    const before = structuredClone(flagOf(actor));
    watch([actor]);
    await settle();
    expect(actor.updates).toHaveLength(1);

    // Foundry calls the hook of an effect before it prepares the Actor again.
    fire(hook);
    hpOf(actor).effectiveMax = maximum;
    await settle();
    expect(actor.updates.slice(1)).toEqual([only(maximum)]);
    expect(flagOf(actor)).toEqual({ ...before, hpEffectiveMax: maximum });
  });

  it("writes once for a burst of changes, and nothing when the number is the same", async () => {
    const actor = fakeCharacter();
    watch([actor]);
    await settle();
    actor.updates.length = 0;
    hpOf(actor).effectiveMax = 25;
    fire("createActiveEffect");
    await vi.advanceTimersByTimeAsync(200);
    fire("updateActor");
    await vi.advanceTimersByTimeAsync(200);
    expect(actor.updates).toEqual([]);
    hpOf(actor).effectiveMax = 30;
    fire("updateActor");
    await settle();
    expect(actor.updates).toEqual([only(30)]);
    fire("updateItem");
    await settle();
    expect(actor.updates).toHaveLength(1);
  });

  it("removes a maximum Foundry no longer prepares, and never writes an unknown one", async () => {
    const actor = fakeCharacter();
    hpOf(actor).effectiveMax = undefined;
    watch([actor]);
    await settle();
    expect(actor.update).not.toHaveBeenCalled();
    hpOf(actor).effectiveMax = 20;
    fire("updateActor");
    await settle();
    expect(flagOf(actor)).toEqual({ hpEffectiveMax: 20 });
    hpOf(actor).effectiveMax = undefined;
    fire("updateActor");
    await settle();
    expect(flagOf(actor)).toEqual({});
  });

  it("is written by the paired responder alone, also once it becomes so", async () => {
    const actor = fakeCharacter();
    const role = watch([actor], { responder: false });
    await settle();
    role({ responder: true, paired: false });
    fire("userConnected");
    await settle();
    expect(actor.update).not.toHaveBeenCalled();
    // The pairing is recorded in a world setting.
    role({ responder: true, paired: true });
    fire("createSetting");
    await settle();
    expect(actor.updates).toEqual([only(20)]);

    hpOf(actor).effectiveMax = 25;
    role({ responder: false, paired: true });
    fire("updateActor");
    await settle();
    expect(actor.updates).toHaveLength(1);
    role({ responder: true, paired: true });
    fire("userConnected");
    await settle();
    expect(actor.updates.at(-1)).toEqual(only(25));
  });

  it.each(["pf2e", "knight"])("does nothing in a %s world", async (id) => {
    const actor = fakeCharacter();
    watch([actor], { id });
    await settle();
    expect(handlers).toEqual({});
    expect(actor.update).not.toHaveBeenCalled();
  });

  it("alone is no applied write: the next write completes the record", async () => {
    const actor = fakeCharacter();
    watch([actor]);
    await settle();
    expect(flagOf(actor)).toEqual({ hpEffectiveMax: 20 });
    expect(
      await dnd5eResourcesV1(
        request({ sequence: 1, hp: 9, base: { hp: 12 } }),
        {} as never,
      ),
    ).toMatchObject({ appliedRevision: 1, hpEffectiveMax: 20 });
    expect(flagOf(actor)).toMatchObject({
      schemaVersion: 1,
      appliedRevision: 1,
      hpEffectiveMax: 20,
      written: { hp: 9 },
    });
    await settle();
    expect(actor.updates).toHaveLength(2);
  });

  it("waits for a request being applied", async () => {
    const actor = fakeCharacter();
    watch([actor]);
    await settle();
    actor.updates.length = 0;
    const toggle = actor.toggleStatusEffect.getMockImplementation()!;
    actor.toggleStatusEffect.mockImplementation(async (id, options) => {
      await toggle(id, options);
      hpOf(actor).effectiveMax = 25;
      fire("createActiveEffect");
      await new Promise((resolve) => setTimeout(resolve, 1000));
    });
    const applied = dnd5eResourcesV1(
      request({ hp: 9, conditions: ["prone"] }),
      {} as never,
    );
    await vi.waitFor(() => expect(actor.toggles).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(900);
    expect(actor.updates).toEqual([]);
    await settle();
    expect(await applied).toMatchObject({ hpEffectiveMax: 25 });
    expect(actor.updates).toHaveLength(1);
    expect(actor.updates[0]).toMatchObject({
      "system.attributes.hp.value": 9,
      [FLAG]: { appliedRevision: 3, hpEffectiveMax: 25 },
    });
  });

  it("goes on with the other characters after a refused write", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = fakeCharacter();
    const second = fakeCharacter();
    second.id = "dnd5eActor000002";
    first.update.mockRejectedValueOnce(new Error("gone"));
    watch([first, second]);
    await settle();
    expect(second.updates).toEqual([only(20)]);
  });
});

describe("dnd5e.resources.v1 on the sanitized dnd5e 6.0.6 character", () => {
  it("writes only paths the character's data model has", async () => {
    const actor = fakeCharacter(
      structuredClone(FIXTURE.actor.effects) as FakeEffect[],
    );
    stubWorld([actor], {
      id: FIXTURE.systemId,
      version: FIXTURE.systemVersion,
      generation: FIXTURE.foundryGeneration,
    });
    const result = (await dnd5eResourcesV1(
      request({
        hp: 9,
        hpTemp: 3,
        hpTempMax: 2,
        slots: { ...ALL_SLOTS, spell1: 1, pact: 0 },
        exhaustion: 1,
        conditions: ["blinded"],
        deathSaves: { success: 1, failure: 2 },
        inspiration: true,
      }),
      {} as never,
    )) as { warnings: string[] };

    const written = actor.updates.flatMap((u) => Object.keys(u));
    expect(written.length).toBeGreaterThanOrEqual(9);
    for (const key of written.filter((k) => k.startsWith("system.")))
      expect(hasFixturePath(FIXTURE.actor, key), key).toBe(true);
    // The fixture's prone condition goes; blinded comes.
    expect(actor.toggles).toEqual(
      expect.arrayContaining([
        ["blinded", true],
        ["prone", false],
      ]),
    );
    expect(result.warnings).toEqual([]);
  });
});

describe("with the backend's table gate", () => {
  afterEach(() => setAgentTableGate(false));

  const bind = (actor: FakeCharacter, binding: Record<string, unknown>) => {
    const flags = actor.flags[MODULE_ID] as Record<string, unknown>;
    flags.binding = { schemaVersion: 1, worldId: "world-1", ...binding };
    // Another table's record, its sequence far ahead of this table's.
    flags.dnd5eResourcesV1 = {
      schemaVersion: 1,
      resultDocId: ACTOR_ID,
      appliedRevision: 9_999_999_999_999,
      appliedDigest: "f".repeat(64),
      warnings: [],
    };
    return flags;
  };

  it("takes over an Actor another table holds, keeping its history", async () => {
    setAgentTableGate(true);
    const actor = fakeCharacter();
    const flags = bind(actor, {
      tableId: "table-2",
      characterId: "character-9",
    });
    await run(actor, request({ hp: 5 }));
    expect(flags.binding).toMatchObject({
      tableId: "table-1",
      characterId: "character-1",
      previous: [{ tableId: "table-2", characterId: "character-9" }],
    });
    expect(flags.dnd5eResourcesV1).toMatchObject({ appliedRevision: 3 });
  });

  it("takes over an Actor whose record holds the maximum alone", async () => {
    setAgentTableGate(true);
    const actor = fakeCharacter();
    const flags = bind(actor, {
      tableId: "table-2",
      characterId: "character-9",
    });
    flags.dnd5eResourcesV1 = { hpEffectiveMax: 25 };
    await run(actor, request({ hp: 5 }));
    expect(flags.binding).toMatchObject({ tableId: "table-1" });
    expect(flags.dnd5eResourcesV1).toMatchObject({
      appliedRevision: 3,
      hpEffectiveMax: 20,
    });
  });

  it("takes back an Actor whose history names this character", async () => {
    setAgentTableGate(true);
    const actor = fakeCharacter();
    const flags = bind(actor, {
      tableId: "table-2",
      characterId: "character-9",
      previous: [{ tableId: "table-1", characterId: "character-1", at: "x" }],
    });
    await run(actor, request({ hp: 5 }));
    expect(flags.binding).toMatchObject({
      tableId: "table-1",
      characterId: "character-1",
      previous: [{ tableId: "table-2", characterId: "character-9" }],
    });
  });

  it("still refuses another character of the same table", async () => {
    setAgentTableGate(true);
    const actor = fakeCharacter();
    bind(actor, { tableId: "table-1", characterId: "someone-else" });
    await rejects(run(actor, request({ hp: 5 })), "binding_conflict");
    expect(actor.updates).toHaveLength(0);
  });
});
