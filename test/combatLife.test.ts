import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  combatSyncV1,
  setAgentTakesPf2eCombat,
  validateCombatSyncV1,
} from "../src/procedures/combatSync.js";
import {
  COMBAT_STATE_EVENT,
  combatStateV1,
  combatStateV1Snapshot,
  setAgentReadsWritten,
  startCombatStateWatcher,
  type CombatStateV1,
} from "../src/procedures/combatSyncState.js";
import { setAgentReadsLife } from "../src/procedures/combatLife.js";
import { MODULE_ID, SETTING_AGENT_USER } from "../src/constants.js";
import type { Channel } from "../src/rpc/channel.js";
import { RpcError } from "../src/rpc/errors.js";
import { applyUpdate } from "./support/actorUpsertHarness.js";

type Dict = Record<string, unknown>;

const COMBAT = "combatFoundry001";
const APP_COMBAT = "c0ffee00-0000-4000-8000-000000000001";
const GOBLIN = "actorGoblin00001";

const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
const fire = (hook: string, ...args: unknown[]) => {
  for (const fn of handlers[hook] ?? []) fn(...args);
};

const order: string[] = [];

/** An Actor of the world, or a token's own one: it reads the world's until it is
 * changed, as Foundry's ActorDelta does. */
class FakeActor {
  statuses = new Set<string>();
  updates: Dict[] = [];
  own: Dict = {};
  /** A system or a module refuses the update: Foundry then resolves all the same. */
  refuses = false;
  hold: Promise<void> | undefined;
  constructor(
    readonly id: string,
    readonly type: string,
    private readonly base: Dict | FakeActor,
    readonly label = id,
  ) {}
  get system(): Dict {
    const base = this.base instanceof FakeActor ? this.base.system : this.base;
    const merged = { system: structuredClone(base) };
    applyUpdate(merged as Dict, this.own);
    return merged.system;
  }
  async update(changes: Dict) {
    await this.hold;
    this.updates.push(changes);
    order.push(`${this.label} ${JSON.stringify(changes)}`);
    if (!this.refuses) Object.assign(this.own, changes);
    fire("updateActor", this, { system: {} });
  }
  async toggleStatusEffect(id: string, { active }: { active: boolean }) {
    order.push(`${this.label} ${id} ${active}`);
    if (active) this.statuses.add(id);
    else this.statuses.delete(id);
  }
}

interface FakeCombatant extends Dict {
  id: string;
  name: string;
  actor: FakeActor | null;
  defeated: boolean;
}

const HP = { attributes: { hp: { value: 7, max: 7, effectiveMax: 7 } } };

let goblin: FakeActor;
let combat: Dict & { combatants: { contents: FakeCombatant[] } };

function fighter(
  key: string,
  actor: FakeActor | null,
  token: Dict | null,
): FakeCombatant {
  return {
    id: `cbt${key.padStart(13, "0")}`,
    name: key,
    initiative: 10,
    hidden: false,
    actorId: actor?.id ?? null,
    tokenId: token ? "token00000000001" : null,
    token,
    actor,
    defeated: false,
    get isDefeated() {
      return this.defeated || !!this.actor?.statuses.has("dead");
    },
    flags: { [MODULE_ID]: { key } },
  };
}

/** Three tokens of one goblin, in a combat the app shares: `a` and `b` have
 * their own hit points, `c` is linked. */
function world(system = "dnd5e", type = "npc", data: Dict = HP) {
  goblin = new FakeActor(GOBLIN, type, structuredClone(data), "base");
  const list = [
    fighter("a", new FakeActor(GOBLIN, type, goblin, "a"), {
      actorLink: false,
    }),
    fighter("b", new FakeActor(GOBLIN, type, goblin, "b"), {
      actorLink: false,
    }),
    fighter("c", goblin, { actorLink: true }),
  ];
  combat = {
    id: COMBAT,
    active: true,
    round: 1,
    turn: 0,
    turns: list,
    combatants: { contents: list },
    flags: { [MODULE_ID]: { combatSync: { combatId: APP_COMBAT } } },
    setupTurns: () => list,
    getTimeDelta: () => 0,
    async update(changes: Dict) {
      order.push("combat");
      const { round, turn, ...rest } = changes;
      if (round !== undefined) this.round = round;
      if (turn !== undefined) this.turn = turn;
      applyUpdate(this as unknown as Dict, rest);
    },
    async updateEmbeddedDocuments(_: string, data: Dict[]) {
      for (const { _id, ...d } of data) {
        if ("defeated" in d) order.push(`combatant ${_id} ${d.defeated}`);
        Object.assign(
          list.find((c) => c.id === _id)!,
          d,
        );
      }
    },
  };
  const me = { id: "gm1", isGM: true, active: true };
  vi.stubGlobal("game", {
    user: me,
    users: { activeGM: me, contents: [me] },
    release: { generation: 14 },
    system: { id: system },
    settings: {
      get: (_: string, key: string) =>
        key === SETTING_AGENT_USER ? "comp" : undefined,
    },
    combats: { contents: [combat] },
    actors: { get: (id: string) => (id === GOBLIN ? goblin : undefined) },
    scenes: { viewed: null },
  });
}

const at = (key: string) =>
  combat.combatants.contents.find((c) => c.name === key)!;
const hpOf = (key: string) =>
  (at(key).actor!.system as typeof HP).attributes.hp.value;

let sequence = 0;
type Asked = { life?: Dict; defeated?: boolean };

function request(asked: Record<string, Asked>, base?: Record<string, Asked>) {
  const entry = (key: string, f?: Asked) => ({
    key,
    name: key,
    initiative: 10,
    hidden: false,
    ...f,
  });
  return {
    schemaVersion: 1,
    worldId: "world-1",
    tableId: "table-1",
    combatId: APP_COMBAT,
    sequence: ++sequence,
    state: "active",
    round: 1,
    activeKey: "a",
    combatants: ["a", "b", "c"].map((key) => ({
      ...entry(key, asked[key]),
      actorId: null,
    })),
    ...(base && {
      base: {
        appliedSequence: sequence - 1,
        round: 1,
        activeKey: "a",
        combatants: ["a", "b", "c"].map((key) => entry(key, base[key])),
      },
    }),
  };
}

const apply = (req: unknown) => combatSyncV1(req, {} as never);

function state(): Record<string, Dict> {
  const [first] = combatStateV1Snapshot().combats;
  return Object.fromEntries(
    first.combatants.map((c) => {
      const { linked, life, defeated, lifeMax } = c;
      return [c.name, { linked, life, defeated, lifeMax }];
    }),
  );
}

beforeEach(() => {
  sequence = 0;
  order.length = 0;
  for (const k of Object.keys(handlers)) delete handlers[k];
  vi.stubGlobal("Hooks", {
    on: (hook: string, fn: () => void) => {
      (handlers[hook] ??= []).push(fn);
      return 0;
    },
  });
  setAgentReadsLife(true);
  setAgentReadsWritten(true);
  setAgentTakesPf2eCombat(true);
  world();
});

afterEach(() => {
  setAgentReadsLife(false);
  setAgentReadsWritten(false);
  setAgentTakesPf2eCombat(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a creature's life in combat.state.v1", () => {
  it("says each token's own hit points, and whether it is linked", () => {
    at("a").actor!.own["system.attributes.hp.value"] = 3;
    expect(state()).toEqual({
      a: {
        linked: false,
        life: { hp: 3 },
        defeated: false,
        lifeMax: { hp: 7 },
      },
      b: {
        linked: false,
        life: { hp: 7 },
        defeated: false,
        lifeMax: { hp: 7 },
      },
      c: { linked: true, life: { hp: 7 }, defeated: false, lifeMax: { hp: 7 } },
    });
  });

  it("reads a combatant without a token as the world's Actor", () => {
    at("a").token = null;
    expect(state().a.linked).toBe(true);
  });

  it("counts the status of the fallen, which a system sets without the combatant", () => {
    at("b").actor!.statuses.add("dead");
    expect(at("b").defeated).toBe(false);
    expect(state().b.defeated).toBe(true);
  });

  it.each([
    ["dnd5e", "character"],
    ["pf2e", "character"],
    ["pf2e", "familiar"],
    ["knight", "knight"],
    ["other", "npc"],
  ])("says nothing of a %s %s", (system, type) => {
    world(system, type);
    expect(state().a).toEqual({});
  });

  it.each([
    ["pnj", {}, { hp: 5, armour: 9, energy: 2 }],
    ["creature", { armure: false }, { hp: 5, energy: 2 }],
    ["bande", {}, { hp: 5 }],
    ["vehicule", {}, { armour: 9, energy: 2 }],
  ])("reads the gauges of a Knight %s", (type, options, life) => {
    const gauge = (value: number) => ({ value, max: value + 1 });
    world("knight", type, {
      options,
      sante: gauge(5),
      armure: gauge(9),
      energie: gauge(2),
    });
    expect(state().a.life).toEqual(life);
    expect(state().a.lifeMax).toEqual(
      Object.fromEntries(Object.entries(life).map(([k, v]) => [k, v + 1])),
    );
  });

  it("keeps it, and what was asked of it, from a backend that does not read it", async () => {
    await apply(request({ a: { life: { hp: 3 }, defeated: false } }));
    const written = () => combatStateV1Snapshot().combats[0].written;
    expect(written()?.combatants[0]).toMatchObject({ life: { hp: 3 } });
    setAgentReadsLife(false);
    expect(state().a).toEqual({});
    expect(JSON.stringify(written())).not.toMatch(/life|defeated/);
  });
});

describe("a creature's life in combat.sync.v1", () => {
  it.each(["dnd5e", "pf2e"])(
    "writes it on that token alone (%s)",
    async (system) => {
      world(system);
      await apply(request({ a: { life: { hp: 7 } }, b: { life: { hp: 2 } } }));
      expect([hpOf("a"), hpOf("b"), hpOf("c")]).toEqual([7, 2, 7]);
      expect(goblin.updates).toEqual([]);
      expect(at("a").actor!.updates).toEqual([]);
      expect(at("b").actor!.updates).toEqual([
        { "system.attributes.hp.value": 2 },
      ]);
    },
  );

  it("writes the world's Actor for a linked token", async () => {
    await apply(request({ c: { life: { hp: 4 } } }));
    expect(goblin.updates).toEqual([{ "system.attributes.hp.value": 4 }]);
  });

  it("writes Knight's gauges in one update, never above their maximum", async () => {
    world("knight", "pnj", {
      sante: { value: 5, max: 6 },
      armure: { value: 9, max: 9 },
      energie: { value: 2, max: 2 },
    });
    await apply(request({ a: { life: { hp: 20, armour: 1, energy: 2 } } }));
    expect(at("a").actor!.updates).toEqual([
      { "system.sante.value": 6, "system.armure.value": 1 },
    ]);
  });

  it("keeps what the Gamemaster changed since the app read it, gauge by gauge", async () => {
    await apply(request({ a: { life: { hp: 5 } }, b: { life: { hp: 7 } } }));
    at("a").actor!.own["system.attributes.hp.value"] = 1;
    await apply(
      request(
        { a: { life: { hp: 4 } }, b: { life: { hp: 6 } } },
        { a: { life: { hp: 5 } }, b: { life: { hp: 7 } } },
      ),
    );
    expect([hpOf("a"), hpOf("b")]).toEqual([1, 6]);
  });

  it("marks the fall as the combat tracker does, and takes it back", async () => {
    await apply(request({ b: { life: { hp: 0 }, defeated: true } }));
    expect(at("b").defeated).toBe(true);
    expect([...at("b").actor!.statuses]).toEqual(["dead"]);
    expect(goblin.statuses.size).toBe(0);
    await apply(
      request(
        { b: { life: { hp: 3 }, defeated: false } },
        { b: { life: { hp: 0 }, defeated: true } },
      ),
    );
    expect(at("b").isDefeated).toBe(false);
    expect(at("b").actor!.statuses.size).toBe(0);
  });

  it("lifts a fall only the status says", async () => {
    at("b").actor!.statuses.add("dead");
    await apply(request({ b: { defeated: false } }, { b: { defeated: true } }));
    expect(at("b").isDefeated).toBe(false);
    expect(order.filter((o) => o.startsWith("combatant"))).toEqual([]);
  });

  it("does it before the turn and the mark of the request", async () => {
    await apply(request({ a: { life: { hp: 1 }, defeated: true } }));
    expect(order).toEqual([
      'a {"system.attributes.hp.value":1}',
      `combatant ${at("a").id} true`,
      "a dead true",
      "combat",
    ]);
  });

  it("shows Foundry's own value when the update was refused", async () => {
    at("a").actor!.refuses = true;
    await apply(request({ a: { life: { hp: 2 } } }));
    expect(state().a.life).toEqual({ hp: 7 });
  });

  it("says nothing new for a request that carries none", () => {
    const req = validateCombatSyncV1(request({}));
    expect(JSON.stringify(req)).not.toMatch(/life|defeated/);
  });

  it.each([
    [{ life: {} }],
    [{ life: { hp: -1 } }],
    [{ life: { hp: 1.5 } }],
    [{ life: { hp: 1_000_001 } }],
    [{ life: { temp: 1 } }],
    [{ life: 3 }],
    [{ defeated: "yes" }],
  ])("refuses %j", (asked) => {
    for (const req of [
      request({ a: asked as Asked }),
      request({}, { a: asked as Asked }),
    ])
      expect(() => validateCombatSyncV1(req)).toThrow(RpcError);
  });
});

describe("reading while a request is applied", () => {
  const read = () => combatStateV1({}, {} as never) as Promise<CombatStateV1>;

  it("waits for its mark, so a blow of the app never passes for Foundry's", async () => {
    let release = () => {};
    at("b").actor!.hold = new Promise((resolve) => (release = resolve));
    const run = apply(
      request({ a: { life: { hp: 3 } }, b: { life: { hp: 3 } } }),
    );
    await vi.waitFor(() => expect(hpOf("a")).toBe(3));
    let seen: CombatStateV1 | undefined;
    const reading = read().then((s) => (seen = s));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toBeUndefined();
    release();
    await Promise.all([run, reading]);
    expect(seen!.combats[0].appliedSequence).toBe(1);
    expect(seen!.combats[0].combatants[0].life).toEqual({ hp: 3 });
  });

  it("does not wait for ever, nor after a request that failed", async () => {
    vi.useFakeTimers();
    at("a").actor!.hold = new Promise(() => {});
    void apply(request({ a: { life: { hp: 3 } } }));
    await vi.advanceTimersByTimeAsync(0);
    const reading = read();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(reading).resolves.toMatchObject({ schemaVersion: 1 });
    await expect(apply({ bad: true })).rejects.toThrow(RpcError);
    await expect(read()).resolves.toMatchObject({ schemaVersion: 1 });
  });
});

describe("the « combats changed » nudge", () => {
  let events: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    events = [];
    startCombatStateWatcher({
      emitEvent: (name: string) => events.push(name),
    } as unknown as Channel);
    vi.advanceTimersByTime(2000);
    events = [];
  });

  const nudged = () => {
    vi.advanceTimersByTime(1000);
    const seen = events.length;
    events = [];
    return seen;
  };

  it("follows a creature of the combat, its token's Actor included", () => {
    fire("updateActor", at("a").actor, { system: {} });
    expect(events).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([COMBAT_STATE_EVENT]);
    events = [];
    fire("createActiveEffect", { parent: at("b").actor });
    expect(nudged()).toBe(1);
    fire("updateToken", {}, { actorLink: true });
    expect(nudged()).toBe(1);
  });

  it("ignores a hero, a creature elsewhere, another change, and an older backend", () => {
    fire(
      "updateActor",
      { id: "x", type: "character", system: HP },
      { system: {} },
    );
    fire(
      "updateActor",
      { id: "actorElsewhere01", type: "npc", system: HP },
      { system: {} },
    );
    fire("updateActor", at("a").actor, { name: "Gob" });
    fire("createActiveEffect", { parent: null });
    expect(nudged()).toBe(0);
    setAgentReadsLife(false);
    fire("updateActor", at("a").actor, { system: {} });
    expect(nudged()).toBe(0);
  });
});
