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
import {
  setAgentReadsLife,
  setAgentReadsScores,
} from "../src/procedures/combatLife.js";
import { setAgentReadsStates } from "../src/procedures/combatStates.js";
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
  /** Its embedded documents, once they differ from the world's Actor's. */
  ownItems: Dict[] | undefined;
  ownEffects: Dict[] | undefined;
  immune = new Set<string>();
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
    if (id === "dead") return;
    this.ownEffects = this.effects.contents.filter((e) => e.id !== id);
    if (active) this.ownEffects.push(condition5e(id));
  }
  get effects(): { contents: Dict[] } {
    return {
      contents:
        this.ownEffects ??
        (this.base instanceof FakeActor ? this.base.effects.contents : []),
    };
  }
  get items(): { contents: Dict[] } {
    return {
      contents:
        this.ownItems ??
        (this.base instanceof FakeActor ? this.base.items.contents : []),
    };
  }
  async increaseCondition(slug: string, { value }: { value: number }) {
    order.push(`${this.label} ${slug} ${value}`);
    if (this.immune.has(slug)) return;
    this.ownItems = [...this.items.contents, conditionPf2e(slug, value)];
  }
  async createEmbeddedDocuments(_: string, data: Dict[]) {
    order.push(`${this.label} wears ${data.map((d) => d.name).join()}`);
    this.ownItems = [
      ...this.items.contents,
      ...data.map((d) => ({ ...d, id: d._id, update: async () => {} })),
    ];
  }
  async deleteEmbeddedDocuments(_: string, ids: string[]) {
    order.push(`${this.label} loses ${ids.length}`);
    this.ownItems = this.items.contents.filter(
      (i) => !ids.includes(i.id as string),
    );
  }
}

const condition5e = (id: string): Dict => ({
  id,
  type: "condition",
  system: { type: id },
  statuses: new Set([id]),
});

const VALUED = new Set(["frightened", "sickened", "drained"]);
let made = 0;
const conditionPf2e = (slug: string, value = 1, flags: Dict = {}): Dict => ({
  id: `cond${String(++made).padStart(12, "0")}`,
  type: "condition",
  flags,
  system: { slug, value: { value: VALUED.has(slug) ? value : null } },
});

interface FakeCombatant extends Dict {
  id: string;
  name: string;
  actor: FakeActor | null;
  defeated: boolean;
}

const HP = {
  attributes: {
    hp: { value: 7, max: 7, effectiveMax: 7, temp: null as number | null },
  },
};

let goblin: FakeActor;
let combat: Dict & {
  combatants: { contents: FakeCombatant[] };
  turns: FakeCombatant[];
};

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
type Asked = {
  life?: Dict;
  defeated?: boolean;
  states?: Dict;
  effects?: Dict[];
  effectsKey?: string;
};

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
  setAgentReadsStates(false);
  setAgentReadsWritten(true);
  setAgentTakesPf2eCombat(true);
  world();
});

afterEach(() => {
  setAgentReadsLife(false);
  setAgentReadsScores(false);
  setAgentReadsStates(false);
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
        life: { hp: 3, temp: 0 },
        defeated: false,
        lifeMax: { hp: 7 },
      },
      b: {
        linked: false,
        life: { hp: 7, temp: 0 },
        defeated: false,
        lifeMax: { hp: 7 },
      },
      c: {
        linked: true,
        life: { hp: 7, temp: 0 },
        defeated: false,
        lifeMax: { hp: 7 },
      },
    });
  });

  it("is the world's Actor without a token only when its tokens would be", async () => {
    at("a").token = null;
    // As every new token of it would be born wounded, nothing is said nor done.
    expect(state().a.life).toBeUndefined();
    await apply(request({ a: { life: { hp: 0 }, defeated: true } }));
    expect(order).toEqual(["combat"]);
    Object.assign(at("a").actor!, { prototypeToken: { actorLink: true } });
    expect(state().a).toMatchObject({ linked: true, life: { hp: 7 } });
  });

  it.each([
    [
      "dnd5e",
      "npc",
      { attributes: { ...HP.attributes, ac: { value: 15.5 } } },
      { defense: 15 },
    ],
    [
      "pf2e",
      "npc",
      { attributes: { ...HP.attributes, ac: { value: 16 } } },
      { defense: 16 },
    ],
    [
      "knight",
      "pnj",
      {
        sante: { value: 5, max: 5 },
        defense: { value: 4 },
        reaction: { value: 0 },
      },
      { defense: 4, reaction: 0 },
    ],
  ])(
    "says what it takes to touch a creature of %s, that token's own, to a backend that reads it",
    (system, type, values, scores) => {
      world(system, type, values);
      const said = () =>
        combatStateV1Snapshot().combats[0].combatants.map((c) => c.scores);
      expect(said()).toEqual([undefined, undefined, undefined]);
      setAgentReadsScores(true);
      expect(said()).toEqual([scores, scores, scores]);
      const path =
        system === "knight"
          ? "system.defense.value"
          : "system.attributes.ac.value";
      at("b").actor!.own[path] = 12;
      expect(said().map((s) => s?.defense)).toEqual([
        scores.defense,
        12,
        scores.defense,
      ]);
      // Nothing prepared: nothing said, never 0.
      at("a").actor!.own[path] = null;
      expect(said()[0]?.defense).toBeUndefined();
    },
  );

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

  it.each(["dnd5e", "pf2e"])(
    "takes the temporary hit points and the others in one update (%s)",
    async (system) => {
      world(system);
      const actor = at("a").actor!;
      actor.own["system.attributes.hp.temp"] = 5;
      expect(state().a).toMatchObject({
        life: { hp: 7, temp: 5 },
        lifeMax: { hp: 7 },
      });
      await apply(
        request(
          { a: { life: { hp: 3, temp: 0 } } },
          { a: { life: { hp: 7, temp: 5 } } },
        ),
      );
      expect(actor.updates).toEqual([
        { "system.attributes.hp.value": 3, "system.attributes.hp.temp": 0 },
      ]);
      expect(state().a.life).toEqual({ hp: 3, temp: 0 });
      // Given back, above the maximum of the others; empty is 0.
      await apply(
        request(
          { a: { life: { hp: 7, temp: 9 } }, b: { life: { hp: 7, temp: 0 } } },
          { a: { life: { hp: 3, temp: 0 } } },
        ),
      );
      expect(state().a.life).toEqual({ hp: 7, temp: 9 });
      expect(at("b").actor!.updates).toEqual([]);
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

  it("marks a linked creature in this combat alone, and lifts a status it has", async () => {
    await apply(request({ c: { life: { hp: 0 }, defeated: true } }));
    expect(at("c").defeated).toBe(true);
    expect(order.join()).not.toContain("dead");
    at("c").actor!.statuses.add("dead");
    await apply(
      request(
        { c: { life: { hp: 3 }, defeated: false } },
        { c: { life: { hp: 0 }, defeated: true } },
      ),
    );
    expect(at("c").defeated).toBe(false);
    expect(at("c").actor!.statuses.has("dead")).toBe(false);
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
    expect(state().a.life).toMatchObject({ hp: 7 });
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
    [{ life: { shield: 1 } }],
    [{ life: { temp: -1 } }],
    [{ life: 3 }],
    [{ defeated: "yes" }],
    [{ states: ["prone"] }],
    [{ states: { prone: 0 } }],
    [{ states: { prone: 100 } }],
    [{ states: { "Prone!": 1 } }],
    [
      {
        states: Object.fromEntries(
          Array.from({ length: 65 }, (_, i) => [`s${i}`, 1]),
        ),
      },
    ],
    [{ effectsKey: "xyz" }],
  ])("refuses %j", (asked) => {
    for (const req of [
      request({ a: asked as Asked }),
      request({}, { a: asked as Asked }),
    ])
      expect(() => validateCombatSyncV1(req)).toThrow(RpcError);
  });
});

describe("a creature's states", () => {
  const statesOf = (key: string) => state5(key).states;
  const state5 = (key: string) =>
    combatStateV1Snapshot().combats[0].combatants.find((c) => c.name === key)!;
  const custom = (n: number): Dict => ({
    id: `0b8f1a52-0000-4000-8000-00000000000${n}`,
    name: `Marked ${n}`,
    effects: [],
  });

  beforeEach(() => setAgentReadsStates(true));

  const settings: Dict = {};
  function pathfinder() {
    world("pf2e");
    Object.assign((globalThis as unknown as { game: Dict }).game, {
      modules: new Map([["xdy-pf2e-workbench", { active: true }]]),
      pf2e: {
        ConditionManager: {
          updateConditionValue: async (
            id: string,
            actor: FakeActor,
            value: number,
          ) => {
            actor.ownItems = actor.items.contents.map((i) =>
              i.id === id
                ? {
                    ...i,
                    system: { ...(i.system as Dict), value: { value } },
                  }
                : i,
            );
          },
        },
      },
      settings: { get: (_: string, key: string) => settings[key] },
    });
  }

  it("reads each token's own, not what another state grants", () => {
    pathfinder();
    at("a").actor!.ownItems = [
      conditionPf2e("grabbed"),
      conditionPf2e("off-guard", 1, { pf2e: { grantedBy: { id: "x" } } }),
      conditionPf2e("frightened", 2),
    ];
    expect(statesOf("a")).toEqual({ grabbed: 1, frightened: 2 });
    expect(statesOf("b")).toEqual({});
    expect(statesOf("c")).toEqual({});
  });

  it("reads Fifth Edition's conditions and the 2024 exhaustion", () => {
    world("dnd5e", "npc", {
      attributes: { ...HP.attributes, exhaustion: 2 },
    });
    at("a").actor!.ownEffects = [condition5e("prone"), condition5e("bloodied")];
    expect(statesOf("a")).toEqual({ prone: 1, exhaustion: 2 });
    (globalThis as unknown as { game: Dict }).game.settings = {
      get: (_: string, key: string) =>
        key === "rulesVersion" ? "legacy" : undefined,
    };
    expect(statesOf("a")).toEqual({ prone: 1 });
  });

  it("says nothing to a backend that does not read them", async () => {
    await apply(request({ a: { life: { hp: 7 }, states: { prone: 1 } } }));
    setAgentReadsStates(false);
    const read = JSON.stringify(combatStateV1Snapshot());
    expect(read).toContain("life");
    expect(read).not.toMatch(/states|automation|effectsKey/);
  });

  it("puts one creature alone under Knight's statuses, there or not", async () => {
    world("knight", "creature", { sante: { value: 5, max: 5 } });
    const worn = (...statuses: string[]) => ({ statuses: new Set(statuses) });
    at("a").actor!.ownEffects = [
      worn("choc"),
      worn("peur", "lumiere"),
      worn("dead"),
      { ...worn("barrage"), disabled: true },
    ];
    expect(statesOf("a")).toEqual({ choc: 1 });
    expect(statesOf("b")).toEqual({});
    await apply(
      request(
        { b: { states: { immobilisation: 1, choc: 1 } } },
        { b: { states: {} } },
      ),
    );
    expect(statesOf("b")).toEqual({ immobilisation: 1, choc: 1 });
    expect(goblin.ownEffects).toBeUndefined();
  });

  it("puts to sleep one goblin alone (Fifth Edition)", async () => {
    await apply(request({ a: { states: { unconscious: 1, exhaustion: 3 } } }));
    expect(at("a").actor!.updates).toEqual([
      { "system.attributes.exhaustion": 3 },
    ]);
    expect(statesOf("a")).toMatchObject({ unconscious: 1 });
    expect(statesOf("b")).toEqual({});
    expect(goblin.updates).toEqual([]);
    expect(goblin.ownEffects).toBeUndefined();
  });

  it("raises, lowers and removes one goblin's alone (Pathfinder)", async () => {
    pathfinder();
    await apply(request({ b: { states: { frightened: 2, prone: 1 } } }));
    expect(statesOf("b")).toEqual({ frightened: 2, prone: 1 });
    await apply(
      request(
        { b: { states: { frightened: 1 } } },
        { b: { states: { frightened: 2, prone: 1 } } },
      ),
    );
    expect(statesOf("b")).toEqual({ frightened: 1 });
    expect(goblin.ownItems).toBeUndefined();
    expect(statesOf("a")).toEqual({});
  });

  it("keeps what the Gamemaster set since the app read it, state by state", async () => {
    pathfinder();
    await apply(request({ a: { states: { frightened: 2 } } }));
    at("a").actor!.ownItems = [
      conditionPf2e("frightened", 1),
      conditionPf2e("sickened", 2),
      // The app does not know it, so it never says it.
      conditionPf2e("friendly"),
    ];
    await apply(
      request(
        { a: { states: { frightened: 3, prone: 1 } } },
        { a: { states: { frightened: 2 } } },
      ),
    );
    expect(statesOf("a")).toEqual({
      frightened: 1,
      sickened: 2,
      friendly: 1,
      prone: 1,
    });
    // Kept there, still asked by the app: the next reading tells it apart.
    expect(
      combatStateV1Snapshot().combats[0].written!.combatants[0].states,
    ).toEqual({ frightened: 3, prone: 1 });
  });

  it("says what an immune creature took, and does not ask it again", async () => {
    pathfinder();
    at("a").actor!.immune.add("prone");
    const asked = { a: { states: { prone: 1, frightened: 1 } } };
    await apply(request(asked));
    const written = () =>
      combatStateV1Snapshot().combats[0].written!.combatants[0].states;
    expect(written()).toEqual({ frightened: 1 });
    order.length = 0;
    await apply(request(asked, { a: { states: { frightened: 1 } } }));
    expect(order).toEqual(["combat"]);
    expect(written()).toEqual({ frightened: 1 });
    // Asked for no more, then again: tried again.
    await apply(
      request(
        { a: { states: { frightened: 1 } } },
        { a: { states: { frightened: 1 } } },
      ),
    );
    at("a").actor!.immune.clear();
    await apply(request(asked, { a: { states: { frightened: 1 } } }));
    expect(statesOf("a")).toEqual({ prone: 1, frightened: 1 });
  });

  it("writes the states before the turn, and lifts the fall last", async () => {
    await apply(
      request({
        a: { life: { hp: 0 }, states: { prone: 1 }, defeated: true },
      }),
    );
    expect(order).toEqual([
      'a {"system.attributes.hp.value":0}',
      "a prone true",
      `combatant ${at("a").id} true`,
      "a dead true",
      "combat",
    ]);
  });

  it("has one creature wear the custom states it is given, whole", async () => {
    pathfinder();
    await apply(
      request({
        a: {
          states: {},
          effects: [custom(1), custom(2)],
          effectsKey: "0123456789abcdef",
        },
      }),
    );
    expect(order).toContain("a wears Marked 1,Marked 2");
    expect(goblin.ownItems).toBeUndefined();
    const written = combatStateV1Snapshot().combats[0].written!.combatants[0];
    expect(written.effectsKey).toBe("0123456789abcdef");
    expect(JSON.stringify(written)).not.toContain("Marked");
    order.length = 0;
    await apply(request({ a: { states: {}, effectsKey: "0123456789abcdef" } }));
    expect(order).toEqual(["combat"]);
    await apply(request({ a: { states: {}, effects: [] } }));
    expect(order).toContain("a loses 2");
    expect(() =>
      validateCombatSyncV1(
        request({ a: { effects: [1, 2, 3, 4, 5].map(custom) } }),
      ),
    ).toThrow(RpcError);
  });

  it("names the states a Pathfinder world lowers itself", () => {
    expect(combatStateV1Snapshot()).not.toHaveProperty("automation");
    pathfinder();
    settings.decreaseFrightenedConditionEachTurn = true;
    expect(combatStateV1Snapshot().automation).toEqual({
      frightened: true,
      stunned: false,
    });
  });

  it("leaves the states out of a reading too heavy for the envelope", () => {
    pathfinder();
    const crowd = (key: string) => {
      const actor = new FakeActor(GOBLIN, "npc", goblin, key);
      actor.ownItems = [
        "blinded",
        "clumsy",
        "concealed",
        "confused",
        "controlled",
        "dazzled",
        "deafened",
        "encumbered",
        "enfeebled",
        "fascinated",
        "fatigued",
        "fleeing",
        "immobilized",
        "invisible",
        "paralyzed",
        "petrified",
        "quickened",
        "restrained",
        "stupefied",
        "unconscious",
        "undetected",
        "unnoticed",
      ].map((slug) => conditionPf2e(slug));
      return fighter(key, actor, { actorLink: false });
    };
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => crowd(`${n}n${i}`));
    const other = (n: number) => ({
      ...combat,
      id: `combatFoundry00${n}`,
      flags: {},
      turns: many(63),
    });
    combat.turns = many(20);
    const game = (globalThis as unknown as { game: Dict }).game;
    game.combats = { contents: [other(2), combat, other(3), other(4)] };
    const [first, ...others] = combatStateV1Snapshot().combats;
    expect(first.combatants.every((c) => c.states)).toBe(true);
    expect(others.flatMap((o) => o.combatants).some((c) => c.states)).toBe(
      false,
    );
    // The app's own, and what it asked of it.
    const turns = many(64);
    combat.turns = turns;
    const states = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`state-number-${i}`, 1]),
    );
    (combat.flags as Dict)[MODULE_ID] = {
      combatSync: {
        combatId: APP_COMBAT,
        written: {
          round: 1,
          activeKey: null,
          combatants: turns.map(({ name }) => ({
            key: name,
            name,
            initiative: 1,
            hidden: false,
            states,
          })),
        },
      },
    };
    game.combats = { contents: [combat] };
    const alone = combatStateV1Snapshot();
    expect(alone.combats[0].written!.combatants).toHaveLength(64);
    expect(JSON.stringify(alone)).not.toContain("states");
    expect(alone.combats[0].combatants[0].life).toMatchObject({ hp: 7 });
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
    expect(seen!.combats[0].combatants[0].life).toMatchObject({ hp: 3 });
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

  it("follows a creature's states, and who counts them down", () => {
    setAgentReadsStates(true);
    world("pf2e");
    const parent = at("a").actor;
    fire("createItem", { type: "condition", parent });
    expect(nudged()).toBe(1);
    fire("clientSettingChanged", "xdy-pf2e-workbench.autoReduceStunned", true);
    expect(nudged()).toBe(1);
    fire("updateSetting", { key: "xdy-pf2e-workbench.autoReduceStunned" });
    expect(nudged()).toBe(1);
    fire("createItem", { type: "weapon", parent });
    fire("clientSettingChanged", "core.fontSize", 5);
    expect(nudged()).toBe(0);
    setAgentReadsStates(false);
    fire("deleteItem", { type: "condition", parent });
    fire("clientSettingChanged", "xdy-pf2e-workbench.autoReduceStunned", true);
    expect(nudged()).toBe(0);
  });

  it("follows what a creature wears, for a backend that reads its defense", () => {
    const parent = at("a").actor;
    fire("updateItem", { type: "equipment", parent });
    expect(nudged()).toBe(0);
    setAgentReadsScores(true);
    fire("updateItem", { type: "equipment", parent });
    expect(nudged()).toBe(1);
    fire("updateItem", { type: "equipment", parent: { type: "npc" } });
    expect(nudged()).toBe(0);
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
