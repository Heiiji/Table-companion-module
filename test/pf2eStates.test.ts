import { afterEach, describe, expect, it, vi } from "vitest";
import { MODULE_ID } from "../src/constants.js";
import {
  pf2eResourcesV1,
  validatePf2eActorResourcesV1,
} from "../src/procedures/pf2eResources.js";
import { pf2eStatisticsV1 } from "../src/procedures/pf2eStatistics.js";
import {
  effectIdOf,
  effectSource,
  parseCustomStates,
  readStates,
  type Pf2eCustomStateV1,
} from "../src/procedures/pf2eStates.js";
import { RpcError } from "../src/rpc/errors.js";
import { applyUpdate } from "./support/actorUpsertHarness.js";
import VECTORS from "./fixtures/pf2e-states-vectors.json";

// SYNTHETIC, shape-only: a prepared pf2e `character` of level 7 and its Items
// as the pf2e 8.7.0 sources describe them (source-derived, not a capture).
// `createEmbeddedDocuments` honours `keepId` and silently drops an effect or a
// condition the Actor is immune to; drained lowers the current and maximum
// hit points by level × value (its `LoseHitPoints` and `hp` rules); the death
// track's maxima follow doomed as `prepareDerivedData` sets them.

const ACTOR_ID = "pf2eActor0000001";
const OTHER_ID = "pf2eActor0000002";
const S1 = "0b6f4a0e-3c1d-4f6e-9a7b-2c8d1e5f6a01";
const S2 = "0b6f4a0e-3c1d-4f6e-9a7b-2c8d1e5f6a02";
const LEVEL = 7;
const BASE_MAX = 106;

interface FakeItem {
  _id: string;
  type: string;
  name: string;
  img?: string;
  system: Record<string, unknown>;
  flags: Record<string, unknown>;
  update: ReturnType<typeof vi.fn>;
  remainingDuration?: { remaining: number; expired: boolean };
  active?: boolean;
}

let nextId = 0;
const newId = () => `item${String(++nextId).padStart(12, "0")}`;

function item(src: Record<string, unknown>, owner?: FakeActor): FakeItem {
  const it: FakeItem = {
    _id: (src._id as string | undefined) ?? newId(),
    type: String(src.type),
    name: String(src.name ?? src.type),
    ...(src.img === undefined ? {} : { img: String(src.img) }),
    system: structuredClone((src.system ?? {}) as Record<string, unknown>),
    flags: structuredClone((src.flags ?? {}) as Record<string, unknown>),
    update: vi.fn(async (changes: Record<string, unknown>) => {
      applyUpdate(it as unknown as Record<string, unknown>, changes);
      owner?.prepare();
    }),
  };
  return it;
}

const VALUED = new Set(["frightened", "dying", "wounded", "doomed", "drained"]);

function conditionSource(slug: string, value: number | null) {
  return {
    type: "condition",
    name: slug,
    system: {
      slug,
      value: { isValued: value !== null, value },
      references: {},
    },
  };
}

type FakeActor = ReturnType<typeof fakeCharacter>;

function fakeCharacter(
  id = ACTOR_ID,
  { immune = [] as string[], hp = 85 } = {},
) {
  const actor = {
    id,
    name: "Fixture Fighter",
    type: "character",
    flags: {} as Record<string, unknown>,
    system: {
      details: { level: { value: LEVEL } },
      attributes: {
        hp: { value: hp, max: BASE_MAX, temp: 0, unrecoverable: 0 },
        dying: { value: 0, max: 4 },
        wounded: { value: 0, max: 3 },
        doomed: { value: 0, max: 4 },
      },
      resources: { heroPoints: { value: 1, max: 3 } },
    } as Record<string, unknown>,
    items: { contents: [] as FakeItem[] },
    updates: [] as Record<string, unknown>[],
    hpAt: (): number =>
      (actor.system.attributes as { hp: { value: number } }).hp.value,
    valueOf(slug: string): number {
      const c = actor.items.contents.find(
        (i) => i.type === "condition" && i.system.slug === slug,
      );
      return Number((c?.system.value as { value?: unknown })?.value ?? 0);
    },
    /** pf2e's prepare: drained lowers the max; the death track's maxima. */
    prepare() {
      const a = actor.system.attributes as Record<
        string,
        { value: number; max: number }
      >;
      a.hp.max = BASE_MAX - LEVEL * actor.valueOf("drained");
      for (const slug of ["dying", "wounded", "doomed"])
        a[slug].value = actor.valueOf(slug);
      a.dying.max = 4 - actor.valueOf("doomed");
      a.wounded.max = Math.max(0, 4 - 1);
      a.doomed.max = 4;
    },
    update: vi.fn(async (changes: Record<string, unknown>) => {
      actor.updates.push(changes);
      applyUpdate(actor as unknown as Record<string, unknown>, changes);
    }),
    /** drained's LoseHitPoints: level × the value gained. */
    loseForDrained(gained: number) {
      const hpNow = actor.hpAt();
      (actor.system.attributes as { hp: { value: number } }).hp.value =
        Math.max(hpNow - LEVEL * gained, 0);
    },
    increaseCondition: vi.fn(
      async (slug: string, { value }: { value: number }) => {
        if (immune.includes(slug)) return null;
        actor.items.contents.push(
          item(conditionSource(slug, VALUED.has(slug) ? value : null), actor),
        );
        if (slug === "drained") actor.loseForDrained(value);
        actor.prepare();
        return null;
      },
    ),
    createEmbeddedDocuments: vi.fn(
      async (
        _type: string,
        sources: Record<string, unknown>[],
        options: { keepId?: boolean } = {},
      ) => {
        for (const s of sources) {
          if (immune.includes(String(s.type))) continue;
          const made = item(
            options.keepId ? s : { ...s, _id: undefined },
            actor,
          );
          actor.items.contents.push(made);
        }
        actor.prepare();
      },
    ),
    deleteEmbeddedDocuments: vi.fn(async (_type: string, ids: string[]) => {
      actor.items.contents = actor.items.contents.filter(
        (i) => !ids.includes(i._id),
      );
      actor.prepare();
    }),
  };
  actor.prepare();
  return actor;
}

function updateConditionValue(itemId: string, actor: FakeActor, value: number) {
  const target = actor.items.contents.find((i) => i._id === itemId);
  if (!target || target.type !== "condition") return Promise.resolve();
  if (value === 0) {
    actor.items.contents = actor.items.contents.filter((i) => i !== target);
    actor.prepare();
    return Promise.resolve();
  }
  const slug = String(target.system.slug);
  const attrs = actor.system.attributes as Record<string, { max: number }>;
  if (["dying", "wounded", "doomed"].includes(slug))
    value = Math.min(value, attrs[slug].max);
  const v = target.system.value as { value: number };
  if (slug === "drained" && value > v.value)
    actor.loseForDrained(value - v.value);
  v.value = value;
  actor.prepare();
  return Promise.resolve();
}

const conditionManager = { updateConditionValue: vi.fn(updateConditionValue) };

function stubWorld(
  actors: FakeActor[],
  {
    combats = [] as unknown[],
    workbench = null as null | Record<string, unknown>,
  } = {},
) {
  vi.stubGlobal("game", {
    user: { id: "gm", isGM: true },
    actors: {
      contents: actors,
      get: (actorId: string) => actors.find((a) => a.id === actorId),
    },
    system: { id: "pf2e", version: "8.5.1" },
    release: { generation: 14 },
    pf2e: { ConditionManager: conditionManager },
    items: { fromCompendium: (doc: unknown) => structuredClone(doc) },
    combats: { contents: combats },
    modules: {
      get: (id: string) =>
        id === "xdy-pf2e-workbench" && workbench ? { active: true } : undefined,
    },
    settings: {
      get: (ns: string, key: string) => {
        if (ns !== "xdy-pf2e-workbench" || !workbench || !(key in workbench))
          throw new Error(`unregistered ${ns}.${key}`);
        return workbench[key];
      },
    },
  });
}

let sequence = 0;
function request(extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    actorType: "character",
    worldId: "world-1",
    tableId: "table-1",
    characterId: "character-1",
    expectedActorId: ACTOR_ID,
    sequence: ++sequence,
    ...extra,
  };
}

type Result = {
  warnings: string[];
  created: Record<string, string>;
  hp?: number;
};

async function run(actor: FakeActor, req: unknown, others: FakeActor[] = []) {
  stubWorld([actor, ...others]);
  return (await pf2eResourcesV1(req, {} as never)) as Result;
}

const state = (
  id: string,
  name: string,
  value?: number,
  effects: Pf2eCustomStateV1["effects"] = [
    { target: "attack-roll", operation: "flat", amount: 1, type: "status" },
  ],
): Pf2eCustomStateV1 => ({
  id,
  name,
  ...(value === undefined ? {} : { value }),
  effects,
});

const effectsOf = (actor: FakeActor) =>
  actor.items.contents.filter((i) => i.type === "effect");

async function rejects(pending: unknown, code: string) {
  const promise = Promise.resolve(pending);
  await expect(promise).rejects.toBeInstanceOf(RpcError);
  await expect(promise).rejects.toMatchObject({ code });
}

afterEach(() => {
  vi.unstubAllGlobals();
  conditionManager.updateConditionValue.mockClear();
});

describe("pf2e states: the shared vectors", () => {
  it("derives every effect id", async () => {
    for (const { stateId, effectId } of VECTORS.effectIds)
      expect(await effectIdOf(stateId)).toBe(effectId);
  });

  it("builds every state's badge and rules", async () => {
    for (const c of VECTORS.states) {
      const [parsed] = parseCustomStates([c.state]);
      const id = await effectIdOf(parsed.id);
      expect(id, c.name).toBe(c.effectId);
      const source = effectSource(parsed, id) as {
        system: { badge: unknown; rules: unknown };
      };
      expect(source.system.badge, c.name).toEqual(c.badge);
      expect(source.system.rules, c.name).toEqual(c.rules);
    }
  });
});

describe("pf2e states: validation", () => {
  const valid = (effects: unknown) =>
    validatePf2eActorResourcesV1(request({ effects }));
  const refused = (effects: unknown) =>
    expect(() => valid(effects)).toThrow(RpcError);

  it("accepts an empty list alone, and a full one", () => {
    expect(valid([]).effects).toEqual([]);
    const many = Array.from({ length: 32 }, (_, i) =>
      state(`0b6f4a0e-3c1d-4f6e-9a7b-${String(i).padStart(12, "0")}`, "A", 99, [
        { target: "a".repeat(64), operation: "flat", amount: -20 },
        { target: "all", operation: "flat", amount: 20, perValue: false },
        { target: "all", operation: "rollMode", rollMode: "advantage" },
        {
          target: "ac",
          operation: "flat",
          scope: "against",
          situational: true,
        },
      ]),
    );
    expect(valid(many).effects).toHaveLength(32);
    expect(
      valid([{ ...state(S1, "x".repeat(64)), effects: [] }]).effects,
    ).toHaveLength(1);
  });

  it("refuses what breaks a bound", () => {
    refused({});
    refused(
      Array.from({ length: 33 }, (_, i) =>
        state(`0b6f4a0e-3c1d-4f6e-9a7b-${String(i).padStart(12, "0")}`, "A"),
      ),
    );
    refused([state(S1, "A"), state(S1, "B")]);
    refused([state(S1.toUpperCase(), "A")]);
    refused([state(S1, "")]);
    refused([state(S1, "x".repeat(65))]);
    refused([state(S1, "😀".repeat(33))]);
    refused([state(S1, "a\u0007b")]);
    refused([state(S1, "A", 100)]);
    refused([state(S1, "A", -1)]);
    refused([{ id: S1, name: "A" }]);
    refused([{ ...state(S1, "A"), duration: { unit: "rounds" } }]);
    const effect = (e: Record<string, unknown>) => [
      { id: S1, name: "A", effects: [e] },
    ];
    refused(effect({ target: "all", operation: "flat", amount: 21 }));
    refused(effect({ target: "all", operation: "flat", amount: 1.5 }));
    refused(effect({ target: "", operation: "flat" }));
    refused(effect({ target: "all" }));
    refused(effect({ target: "all", operation: "flat", type: "x".repeat(65) }));
    refused(effect({ target: "all", operation: "flat", perValue: "yes" }));
    refused(effect({ target: "all", operation: "flat", extra: 1 }));
    refused([
      {
        ...state(S1, "A"),
        effects: Array.from({ length: 5 }, () => ({
          target: "all",
          operation: "flat",
        })),
      },
    ]);
  });
});

describe("pf2e states: custom state → effect", () => {
  it("creates the effect once, with the derived id, the flag, a badge and its rule", async () => {
    const actor = fakeCharacter();
    const req = request({ effects: [state(S1, "Blessing", 2)] });
    const result = await run(actor, req);
    expect(result.warnings).toEqual([]);
    expect(result.hp).toBeUndefined();
    const id = await effectIdOf(S1);
    expect(actor.createEmbeddedDocuments).toHaveBeenCalledTimes(1);
    expect(actor.createEmbeddedDocuments.mock.calls[0][2]).toEqual({
      keepId: true,
    });
    const [made] = effectsOf(actor);
    expect(made._id).toBe(id);
    expect(made.name).toBe("Blessing");
    expect(made.flags).toEqual({ [MODULE_ID]: { customState: S1 } });
    expect(made.system.badge).toEqual({ type: "counter", value: 2 });
    expect(made.system.tokenIcon).toEqual({ show: true });
    expect(made.system.duration).toMatchObject({ unit: "unlimited" });
    expect(made.system.rules).toEqual([
      {
        key: "FlatModifier",
        selector: "attack-roll",
        type: "status",
        value: 1,
        slug: `tc-${id.toLowerCase()}-0`,
        label: "Blessing",
      },
    ]);

    // The same sequence replays; a new one with the same content writes nothing.
    await run(actor, req);
    await run(actor, { ...req, sequence: ++sequence });
    expect(actor.createEmbeddedDocuments).toHaveBeenCalledTimes(1);
    expect(made.update).not.toHaveBeenCalled();
    expect(effectsOf(actor)).toHaveLength(1);
  });

  it("updates only what changed, and recognises the effect read back without flags", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ effects: [state(S1, "Blessing", 2)] }));
    const [made] = effectsOf(actor);
    await run(actor, request({ effects: [state(S1, "Blessing", 3)] }));
    expect(made.update).toHaveBeenCalledTimes(1);
    expect(made.update.mock.calls[0][0]).toEqual({
      "system.badge": { type: "counter", value: 3 },
    });
    await run(
      actor,
      request({
        effects: [
          state(S1, "Bless", undefined, [
            { target: "ac", operation: "flat", amount: 1, type: "status" },
          ]),
        ],
      }),
    );
    expect(Object.keys(made.update.mock.calls[1][0]).sort()).toEqual([
      "name",
      "system.badge",
      "system.rules",
    ]);
    expect(made.system.badge).toBeNull();
    // A player's read carries no flags: the derived id alone names the state.
    expect(made._id).toBe(await effectIdOf(S1));
    expect(effectsOf(actor)).toHaveLength(1);
  });

  it("deletes the effect of a state the app no longer holds, and only the lane's", async () => {
    const actor = fakeCharacter();
    const foreign = item({
      type: "effect",
      name: "Spell Effect: Bless",
      system: { badge: null, rules: [] },
    });
    actor.items.contents.push(foreign, item(conditionSource("prone", null)));
    await run(
      actor,
      request({ effects: [state(S1, "Blessing"), state(S2, "Dread", 1)] }),
    );
    expect(effectsOf(actor)).toHaveLength(3);
    await run(actor, request({ effects: [state(S2, "Dread", 1)] }));
    expect(
      effectsOf(actor)
        .map((i) => i._id)
        .sort(),
    ).toEqual([foreign._id, await effectIdOf(S2)].sort());
    await run(actor, request({ effects: [] }));
    expect(effectsOf(actor)).toEqual([foreign]);
    expect(actor.items.contents).toHaveLength(2);
  });

  it("never touches a second owner's document carrying the same id", async () => {
    const id = await effectIdOf(S1);
    const other = fakeCharacter(OTHER_ID);
    const copy = item(effectSource(state(S1, "Old copy", 5), id));
    other.items.contents.push(copy);
    const actor = fakeCharacter();
    await run(actor, request({ effects: [state(S1, "Blessing", 2)] }), [other]);
    await run(actor, request({ effects: [] }), [other]);
    expect(other.items.contents).toEqual([copy]);
    expect(copy.update).not.toHaveBeenCalled();
    expect(copy.name).toBe("Old copy");
    expect(other.createEmbeddedDocuments).not.toHaveBeenCalled();
    expect(other.deleteEmbeddedDocuments).not.toHaveBeenCalled();
  });

  it("refuses a document of the same Actor that carries the id without being the lane's", async () => {
    const id = await effectIdOf(S1);
    const actor = fakeCharacter();
    const squatter = item({
      _id: id,
      type: "effect",
      name: "Someone else's",
      system: { badge: null, rules: [] },
    });
    actor.items.contents.push(squatter);
    const result = await run(
      actor,
      request({ effects: [state(S1, "Blessing")] }),
    );
    expect(result.warnings).toEqual([`effect_conflict:${S1}`]);
    expect(squatter.update).not.toHaveBeenCalled();
    await run(actor, request({ effects: [] }));
    expect(actor.items.contents).toEqual([squatter]);
    expect(actor.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  it("leaves a duplicate of the lane's effect (same flag, another id) to Foundry", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ effects: [state(S1, "Blessing")] }));
    const duplicate = item({
      ...effectSource(state(S1, "Blessing"), "dupl000000000001"),
    });
    actor.items.contents.push(duplicate);
    await run(actor, request({ effects: [] }));
    expect(effectsOf(actor)).toEqual([duplicate]);
  });

  it("reports an effect pf2e drops as refused, and does not retry it while the content is unchanged", async () => {
    const actor = fakeCharacter(ACTOR_ID, { immune: ["effect"] });
    const req = request({ effects: [state(S1, "Blessing")] });
    expect((await run(actor, req)).warnings).toEqual([`effect_refused:${S1}`]);
    const again = await run(actor, { ...req, sequence: ++sequence });
    expect(again.warnings).toEqual([`effect_refused:${S1}`]);
    expect(actor.createEmbeddedDocuments).toHaveBeenCalledTimes(1);
    await run(actor, request({ effects: [state(S1, "Blessing", 2)] }));
    expect(actor.createEmbeddedDocuments).toHaveBeenCalledTimes(2);
  });

  it("converges whatever the order: a newer snapshot wins, an older one is refused", async () => {
    const actor = fakeCharacter();
    const first = request({ effects: [state(S1, "Blessing")] });
    const second = request({ effects: [] });
    await run(actor, second);
    await rejects(run(actor, first), "stale_revision");
    expect(effectsOf(actor)).toEqual([]);
    await run(actor, second);
    expect(actor.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  it("a request without effects (an older app) leaves the effects alone and answers as before", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ effects: [state(S1, "Blessing")] }));
    const result = await run(actor, request({ conditions: { prone: 1 } }));
    expect(effectsOf(actor)).toHaveLength(1);
    expect(Object.keys(result).sort()).toEqual([
      "appliedDigest",
      "appliedRevision",
      "created",
      "outcome",
      "resultDocId",
      "schemaVersion",
      "warnings",
    ]);
  });
});

describe("pf2e states: hit points pf2e moves on a condition write", () => {
  it("keeps drained's loss and tells an app that sends effects", async () => {
    const actor = fakeCharacter();
    const req = request({ hp: 85, conditions: { drained: 1 }, effects: [] });
    const result = await run(actor, req);
    expect(actor.hpAt()).toBe(78);
    expect(result.hp).toBe(78);
    expect(result.warnings).toEqual([]);
    const flag = (actor.flags[MODULE_ID] as Record<string, unknown>)
      .pf2eResourcesV1 as { hp?: number };
    expect(flag.hp).toBe(78);
    // A replay answers the same.
    const replay = await run(actor, req);
    expect(replay.hp).toBe(78);
    expect(actor.hpAt()).toBe(78);
  });

  it("adds the app's own damage to drained's loss, clamped to the new maximum", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ hp: 80, conditions: { drained: 1 } }));
    expect(actor.hpAt()).toBe(73);
    const full = fakeCharacter(ACTOR_ID, { hp: 100 });
    const result = await run(
      full,
      request({ hp: 106, conditions: { drained: 2 }, effects: [] }),
    );
    expect(full.hpAt()).toBe(92);
    expect(result.hp).toBe(92);
    expect(result.warnings).toEqual([]);
  });

  it("an older app's next write is a base conflict, never an undo; a reading app's passes", async () => {
    const actor = fakeCharacter();
    await run(
      actor,
      request({ hp: 85, conditions: { drained: 1 }, base: { hp: 85 } }),
    );
    expect(actor.hpAt()).toBe(78);
    // The older app: its L is the hp it sent.
    await rejects(
      run(
        actor,
        request({ hp: 85, conditions: { drained: 1 }, base: { hp: 85 } }),
      ),
      "base_conflict",
    );
    expect(actor.hpAt()).toBe(78);
    // The app that took `hp` from the result (or re-read): no hit points
    // written, only the lane's record.
    const updates = actor.updates.length;
    await run(
      actor,
      request({
        hp: 78,
        conditions: { drained: 1 },
        base: { hp: 78, conditions: { drained: 1 } },
        effects: [],
      }),
    );
    expect(actor.updates).toHaveLength(updates + 1);
    expect(Object.keys(actor.updates.at(-1)!)).toEqual([
      `flags.${MODULE_ID}.pf2eResourcesV1`,
    ]);
    expect(actor.hpAt()).toBe(78);
  });

  it("answers no hp when nothing moved them", async () => {
    const actor = fakeCharacter();
    const result = await run(
      actor,
      request({ conditions: { frightened: 2 }, effects: [] }),
    );
    expect(result.hp).toBeUndefined();
  });
});

describe("pf2e states: the death track from the list", () => {
  it("caps dying at the maximum the same request's doomed leaves", async () => {
    const actor = fakeCharacter();
    await run(
      actor,
      request({ conditions: { doomed: 2, dying: 3, wounded: 1 } }),
    );
    expect(actor.valueOf("doomed")).toBe(2);
    expect(actor.valueOf("dying")).toBe(2);
    expect(actor.valueOf("wounded")).toBe(1);
  });

  it("raises, lowers and removes each value from the list", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ conditions: { dying: 1, wounded: 1 } }));
    await run(
      actor,
      request({ conditions: { dying: 3, wounded: 2, doomed: 1 } }),
    );
    expect([
      actor.valueOf("dying"),
      actor.valueOf("wounded"),
      actor.valueOf("doomed"),
    ]).toEqual([3, 2, 1]);
    await run(
      actor,
      request({ conditions: { dying: 0, wounded: 1, doomed: 0 } }),
    );
    expect([
      actor.valueOf("dying"),
      actor.valueOf("wounded"),
      actor.valueOf("doomed"),
    ]).toEqual([0, 1, 0]);
    // Doomed raised while dying is held: dying is capped at its new max.
    await run(actor, request({ conditions: { dying: 3 } }));
    await run(actor, request({ conditions: { doomed: 3, dying: 3 } }));
    expect(actor.valueOf("dying")).toBe(1);
  });
});

describe("pf2e states: the read (pf2e.statistics.v1 states)", () => {
  function statisticsActor(actor: FakeActor) {
    return Object.assign(actor, {
      perception: { mod: 1, dc: { value: 11 }, rank: 1 },
      saves: {},
      skills: {},
      armorClass: { value: 20 },
      system: { ...actor.system, actions: [] },
    });
  }

  const call = (payload: Record<string, unknown>) =>
    pf2eStatisticsV1(
      {
        schemaVersion: 1,
        worldId: "world-1",
        expectedActorId: ACTOR_ID,
        actorType: "character",
        ...payload,
      },
      {} as never,
    ) as Promise<Record<string, unknown>>;

  it("is absent unless asked, and asked only with true", async () => {
    const actor = statisticsActor(fakeCharacter());
    stubWorld([actor]);
    expect(await call({})).not.toHaveProperty("states");
    await rejects(call({ states: false }), "invalid_args");
    expect(await call({ states: true })).toHaveProperty("states");
  });

  it("reads effects, persistent damage, the encounter and the automations", async () => {
    const actor = fakeCharacter();
    await run(actor, request({ effects: [state(S1, "Blessing", 2)] }));
    const spell = item({
      type: "effect",
      name: "Spell Effect: <b>Heroism</b>",
      img: "icons/heroism.webp",
      system: {
        badge: { type: "value", value: 1, label: "Rank 3" },
        duration: { value: 10, unit: "minutes", expiry: "turn-start" },
      },
    });
    spell.remainingDuration = { remaining: 540.5, expired: false };
    const hidden = item({
      type: "effect",
      name: "Curse",
      system: {
        unidentified: true,
        duration: { value: -1, unit: "unlimited" },
      },
    });
    const burn = item({
      type: "condition",
      name: "Persistent Damage",
      system: {
        slug: "persistent-damage",
        persistent: { formula: "2d6", damageType: "fire", dc: 15 },
      },
    });
    const bleed = item({
      type: "condition",
      name: "Persistent Damage",
      system: {
        slug: "persistent-damage",
        persistent: { formula: "1d4", damageType: "bleed", dc: 20 },
      },
    });
    bleed.active = false;
    actor.items.contents.push(spell, hidden, burn, bleed);
    stubWorld([actor], {
      combats: [
        { round: 0, combatants: { contents: [{ actorId: ACTOR_ID }] } },
        { round: 2, combatants: { contents: [{ actorId: OTHER_ID }] } },
      ],
    });
    const quiet = await readStates(actor as never);
    expect(quiet.encounter).toBe(false);
    expect(quiet.automation).toEqual({
      frightened: false,
      stunned: false,
      persistentDamage: false,
    });
    expect(quiet.automationModules).toEqual([]);
    expect(quiet.effects).toEqual([
      {
        id: await effectIdOf(S1),
        name: "Blessing",
        img: "systems/pf2e/icons/default-icons/effect.svg",
        badge: { type: "counter", value: 2, label: null },
        duration: {
          unit: "unlimited",
          value: -1,
          expiry: null,
          remaining: null,
          expired: false,
        },
        unidentified: false,
        stateId: S1,
      },
      {
        id: spell._id,
        name: "Spell Effect: Heroism",
        img: "icons/heroism.webp",
        badge: { type: "value", value: 1, label: "Rank 3" },
        duration: {
          unit: "minutes",
          value: 10,
          expiry: "turn-start",
          remaining: 540,
          expired: false,
        },
        unidentified: false,
        stateId: null,
      },
      {
        id: hidden._id,
        name: "Curse",
        img: null,
        badge: null,
        duration: {
          unit: "unlimited",
          value: -1,
          expiry: null,
          remaining: null,
          expired: false,
        },
        unidentified: true,
        stateId: null,
      },
    ]);
    expect(quiet.persistent).toEqual([
      {
        id: burn._id,
        damageType: "fire",
        formula: "2d6",
        dc: 15,
        active: true,
      },
      {
        id: bleed._id,
        damageType: "bleed",
        formula: "1d4",
        dc: 20,
        active: false,
      },
    ]);

    stubWorld([actor], {
      combats: [{ round: 1, combatants: [{ actorId: ACTOR_ID }] }],
      workbench: {
        decreaseFrightenedConditionEachTurn: true,
        autoReduceStunned: false,
      },
    });
    const live = await readStates(actor as never);
    expect(live.encounter).toBe(true);
    expect(live.automation).toEqual({
      frightened: true,
      stunned: false,
      persistentDamage: false,
    });
    expect(live.automationModules).toEqual(["xdy-pf2e-workbench"]);
  });

  it("reads the conditions the reply's totals already count", async () => {
    const actor = fakeCharacter();
    const frightened = item(conditionSource("frightened", 2));
    const lower = item(conditionSource("frightened", 1));
    lower.active = false;
    const offGuard = item(conditionSource("off-guard", null));
    const burn = item({
      type: "condition",
      name: "Persistent Damage",
      system: {
        slug: "persistent-damage",
        persistent: { formula: "2d6", damageType: "fire", dc: 15 },
      },
    });
    const odd = item(conditionSource("Not A Slug", 1));
    const dying = item(conditionSource("dying", 1));
    const granted = item({
      ...conditionSource("unconscious", null),
      flags: { pf2e: { grantedBy: { id: "dying", onDelete: "cascade" } } },
    });
    const child = item(conditionSource("blinded", null));
    (child.system as { references?: unknown }).references = {
      parent: { id: "unconscious", type: "condition" },
    };
    actor.items.contents.push(
      frightened,
      lower,
      offGuard,
      burn,
      odd,
      dying,
      granted,
      child,
    );
    stubWorld([actor]);
    expect((await readStates(actor as never)).conditions).toEqual({
      dying: 1,
      frightened: 2,
      "off-guard": 1,
    });
    stubWorld([statisticsActor(fakeCharacter())]);
    const reply = await call({ states: true });
    expect((reply.states as { conditions: unknown }).conditions).toEqual({});
  });

  it("refuses rather than truncates too many effects", async () => {
    const actor = fakeCharacter();
    for (let i = 0; i < 65; i++)
      actor.items.contents.push(
        item({ type: "effect", name: `E${i}`, system: {} }),
      );
    stubWorld([actor]);
    await rejects(readStates(actor as never), "payload_too_large");
  });
});
