import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PLAYER_CANCEL_MS,
  dnd5eHeroV1,
  validateDnd5eHeroV1,
} from "../src/procedures/dnd5eHero.js";
import { registerBuiltinProcedures } from "../src/procedures/index.js";
import { ProcedureRegistry } from "../src/rpc/registry.js";
import { MODULE_ID, SETTING_AGENT_USER } from "../src/constants.js";
import { RpcError } from "../src/rpc/errors.js";

type Dict = Record<string, any>;

// SYNTHETIC, shape-only: a dnd5e 6.0.6 character's activities. They read who is
// aimed at from the Gamemaster's targets, post their own card with the
// `message.data` they were given, and `use` spends a slot as dnd5e does.
const [E1, E2, E3, E4] = [1, 2, 3, 4].map(
  (n) => `0b6e3c1a-9f3d-4f2a-8c6b-00000000000${n}`,
);
const [HERO, OTHER, GOBLIN] = [
  "heroActor0000001",
  "heroActor0000002",
  "goblinActor00001",
];
const [GM, PLAYER, SECOND, COMPANION] = ["gm1", "player", "p2", "companion"];
const [FOE, LURKER] = [1, 2].map(
  (n) => `00000000-0000-4000-8000-00000000000${n}`,
);
const SWORD = "sword00000000001";
const BOW = "bow0000000000001";
const ARROW = "arrow00000000001";
const FIREBALL = "fireball00000001";
const BOLT = "firebolt00000001";
const CURE = "curewounds000001";
const BLESS = "bless00000000001";
const DETECT = "detectmagic00001";

let world: Dict;
let hooks: Map<number, (...a: any[]) => unknown>;
let nextHook: number;
let faces: number[];
let calls: Dict[];
let modules: string[];
let actors: Map<string, Dict>;

async function create(data: Dict, options: Dict = {}) {
  const doc: Dict = {
    ...data,
    flags: structuredClone(data.flags ?? {}),
    updateSource(changes: Dict) {
      for (const [k, v] of Object.entries(changes)) {
        if (k.startsWith("flags.")) doc.flags[k.slice(6)] = v;
        else doc[k] = v;
      }
    },
  };
  for (const fn of [...hooks.values()])
    if (fn(doc, data, options, GM) === false) return undefined;
  doc.id = options.keepId ? doc._id : `made${world.messages.contents.length}`;
  doc.timestamp = Date.now();
  doc.setFlag = async (ns: string, key: string, value: unknown) => {
    doc.flags[ns][key] = value;
  };
  doc.update = async (changes: Dict) => {
    if ("system.deltas" in changes) doc.system.deltas = null;
  };
  world.messages.contents.push(doc);
  return doc;
}

const aimed = () =>
  [...world.user.targets].map((t: Dict) => t.document.uuid as string);

/** A character's Actor: `slots` are spell slots, `spent` what `use` took. */
function hero(id: string): Dict {
  const actor: Dict = {
    id,
    type: "character",
    system: {
      spells: {
        spell1: { value: 2, level: 1 },
        spell4: { value: 1, level: 4 },
        spell5: { value: 0, level: 5 },
      },
    },
    testUserPermission: (u: Dict) => u.id === PLAYER,
    ended: [] as unknown[],
    async endConcentration(effect: unknown) {
      actor.ended.push(effect);
    },
  };
  const activity = (item: Dict, spec: Dict): Dict => ({
    requiresSpellSlot: item.type === "spell" && item.system.level > 0,
    consumption: { spellSlot: true },
    ...spec,
    async rollAttack(config: Dict, dialog: Dict, message: Dict) {
      calls.push({ actor: id, item: item.id, config, dialog, aimed: aimed() });
      const kept = Math.max(...faces);
      const roll = {
        total: kept + 5,
        dice: [
          {
            faces: 20,
            results: faces.map((result) => ({
              result,
              active: result === kept,
            })),
          },
        ],
        isCritical: kept === 20,
        isFumble: kept === 1,
      };
      await create({
        ...message.data,
        rolls: [roll],
        system: {
          targets: aimed().map(() => ({ ac: 15 })),
          ability: "str",
          mode: config.attackMode ?? "oneHanded",
        },
      });
      return [roll];
    },
    async rollDamage(config: Dict, dialog: Dict, message: Dict) {
      calls.push({
        actor: id,
        item: item.id,
        damage: spec.id,
        scaling: item.scaling ?? 0,
        config,
        dialog,
        aimed: aimed(),
      });
      const rolls = [
        {
          formula: "1d10 + 3",
          total: 9,
          options: { type: spec.type === "heal" ? "healing" : "slashing" },
          dice: [{ faces: 10, results: [{ result: 6 }] }],
        },
      ];
      await create({ ...message.data, rolls, system: {} });
      return rolls;
    },
    async use(usage: Dict, dialog: Dict, message: Dict) {
      calls.push({ actor: id, item: item.id, usage, dialog, aimed: aimed() });
      const slot = usage.spell?.slot;
      const deltas = slot
        ? { actor: [{ keyPath: `system.spells.${slot}.value`, delta: -1 }] }
        : {};
      if (slot) actor.system.spells[slot].value -= 1;
      await create({
        ...message.data,
        system: {
          deltas,
          ...(spec.concentrates && { concentration: "effect0000000001" }),
        },
      });
      return { message: {} };
    },
    async refund(consumed: Dict) {
      for (const { keyPath, delta } of consumed.actor ?? []) {
        const [, , key] = keyPath.split(".");
        actor.system.spells[key].value -= delta;
      }
    },
  });
  const item = (
    itemId: string,
    type: string,
    system: Dict,
    specs: Dict[],
  ): Dict => {
    const make = (scaling: number): Dict => {
      const it: Dict = {
        id: itemId,
        type,
        scaling,
        system: { ...system, activities: { contents: [] as Dict[] } },
        scaledClone: (n: number) => make(n),
      };
      it.system.activities.contents = specs.map((s) => activity(it, s));
      return it;
    };
    return make(0);
  };
  const spell = (level: number, extra: Dict = {}) => ({
    level,
    canPrepare: true,
    prepared: 1,
    properties: new Set<string>(),
    ...extra,
  });
  actor.items = {
    contents: [
      item(
        SWORD,
        "weapon",
        { attackModes: [{ value: "oneHanded" }, { value: "twoHanded" }] },
        [{ id: "swordAttack00001", type: "attack", damage: { parts: [1] } }],
      ),
      item(
        BOW,
        "weapon",
        {
          attackModes: [],
          ammunitionOptions: [
            { value: ARROW, disabled: false },
            { value: "emptyarrow000001", disabled: true },
          ],
        },
        [{ id: "bowAttack0000001", type: "attack", damage: { parts: [1] } }],
      ),
      item(FIREBALL, "spell", spell(3), [
        {
          id: "fireballSave0001",
          type: "save",
          damage: { parts: [1] },
          save: { ability: new Set(["dex"]), dc: { value: 15 } },
        },
      ]),
      item(BOLT, "spell", spell(0), [
        { id: "boltAttack000001", type: "attack", damage: { parts: [1] } },
      ]),
      item(CURE, "spell", spell(1), [{ id: "cureHeal00000001", type: "heal" }]),
      item(BLESS, "spell", spell(1), [
        { id: "blessUse00000001", type: "utility", concentrates: true },
      ]),
      item(
        DETECT,
        "spell",
        spell(1, { prepared: 0, properties: new Set(["ritual"]) }),
        [{ id: "detectUse0000001", type: "utility" }],
      ),
    ],
  };
  return actor;
}

beforeEach(() => {
  [hooks, nextHook, calls, faces, modules] = [new Map(), 0, [], [12], []];
  actors = new Map([
    [HERO, hero(HERO)],
    [OTHER, hero(OTHER)],
    [GOBLIN, { id: GOBLIN, type: "npc", items: { contents: [] } }],
  ]);
  const users: Dict[] = [
    { id: GM, isGM: true, targets: new Set([{ document: { uuid: "gm's" } }]) },
    { id: PLAYER, isGM: false, active: true, character: { id: HERO } },
    { id: SECOND, isGM: false, active: true, character: { id: OTHER } },
    { id: COMPANION, isGM: false },
  ];
  const combatant = (key: string, n: number, hidden: boolean) => ({
    id: `combatant${n}`,
    hidden,
    token: { id: `token${n}`, uuid: `Scene.s.Token.t${n}` },
    actor: actors.get(GOBLIN),
    flags: { [MODULE_ID]: { key } },
  });
  world = {
    system: { id: "dnd5e", version: "6.0.6" },
    release: { generation: 14 },
    user: users[0],
    users: { contents: users, activeGM: users[0] },
    actors: { get: (id: string) => actors.get(id) },
    modules: { get: (id: string) => ({ active: modules.includes(id) }) },
    combats: {
      contents: [
        {
          combatants: {
            contents: [combatant(FOE, 1, false), combatant(LURKER, 2, true)],
          },
        },
      ],
    },
    messages: { contents: [] },
    settings: {
      get: (_: string, key: string) =>
        key === SETTING_AGENT_USER ? COMPANION : undefined,
    },
  };
  vi.stubGlobal("game", world);
  vi.stubGlobal("Hooks", {
    on: (_: string, fn: (...a: any[]) => unknown) => {
      hooks.set(++nextHook, fn);
      return nextHook;
    },
    off: (_: string, id: number) => hooks.delete(id),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const send = (p: Dict) =>
  Promise.resolve().then(() => dnd5eHeroV1(p, {} as never)) as Promise<Dict>;
const base = (eventId: string, kind: string) => ({
  eventId,
  origin: "player",
  actorId: HERO,
  kind,
});
const attack = (over: Dict = {}) =>
  send({
    ...base(E1!, "attack"),
    itemId: SWORD,
    mode: "normal",
    visibility: "public",
    ...over,
  });
const damage = (over: Dict = {}) =>
  send({ ...base(E2!, "damage"), sourceEventId: E1, ...over });
const cast = (over: Dict = {}) =>
  send({
    ...base(E3!, "cast"),
    itemId: FIREBALL,
    slot: "spell4",
    visibility: "public",
    ...over,
  });
const cancel = (over: Dict = {}) =>
  send({ ...base(E4!, "cancel"), sourceEventId: E3, ...over });
const rejects = async (pending: Promise<unknown>, code: string) => {
  await expect(pending).rejects.toBeInstanceOf(RpcError);
  await expect(pending).rejects.toMatchObject({ code });
};
const cards = () => world.messages.contents as Dict[];
const slots = (id = HERO) => actors.get(id)!.system.spells;

describe("a Fifth Edition character's attack", () => {
  it("is rolled by dnd5e on the table's card, out of combat, with no window", async () => {
    const result = await attack({ attackMode: "twoHanded", mode: "advantage" });
    expect(result).toMatchObject({ kind: "attack", total: 17, hit: null });
    expect(calls[0]).toMatchObject({
      config: { advantage: true, disadvantage: false, attackMode: "twoHanded" },
      dialog: { configure: false },
      aimed: [],
    });
    expect(cards()[0]).toMatchObject({ author: PLAYER, whisper: [] });
    // The Gamemaster still aims at whom they had.
    expect(aimed()).toEqual(["gm's"]);
    expect(hooks.size).toBe(0);
  });

  it("is judged against a foe the player sees, never a hidden one", async () => {
    expect(await attack({ target: FOE })).toMatchObject({
      hit: true,
      targetAc: 15,
    });
    expect(await attack({ eventId: E2, target: LURKER })).toMatchObject({
      hit: null,
      targetAc: null,
    });
    expect(calls[1]!.aimed).toEqual([]);
    // The Gamemaster's own request aims where it says.
    await attack({ eventId: E3, origin: "app", target: LURKER });
    expect(calls[2]!.aimed).toEqual(["Scene.s.Token.t2"]);
  });

  it("goes for the Gamemaster's eyes when asked", async () => {
    await attack({ visibility: "gm" });
    expect(cards()[0]!.whisper).toEqual([GM, COMPANION]);
  });

  it("refuses before the dice what the character cannot do", async () => {
    await rejects(attack({ actorId: GOBLIN }), "unsupported_runtime");
    await rejects(attack({ actorId: "nobody0000000000" }), "actor_not_found");
    await rejects(attack({ itemId: "gone000000000000" }), "item_not_found");
    await rejects(attack({ itemId: CURE }), "activity_not_found");
    await rejects(
      attack({ attackMode: "offhand" }),
      "attack_mode_not_available",
    );
    for (const ammunitionId of ["emptyarrow000001", "gone000000000000"])
      await rejects(
        attack({ itemId: BOW, ammunitionId }),
        "ammunition_not_available",
      );
    expect(calls).toHaveLength(0);
    await attack({ itemId: BOW, ammunitionId: ARROW });
    expect(calls[0]!.config.ammunition).toBe(ARROW);
  });

  it("is rolled once for one request", async () => {
    const [first, joined] = await Promise.all([attack(), attack()]);
    expect(joined).toEqual({ ...first, alreadyRolled: true });
    expect(await attack()).toEqual({ ...first, alreadyRolled: true });
    expect(calls).toHaveLength(1);
  });
});

describe("a second owner", () => {
  it("never reads nor follows another character's card", async () => {
    faces = [20];
    await attack();
    await cast();
    await rejects(damage({ actorId: OTHER }), "source_not_found");
    await rejects(cancel({ actorId: OTHER }), "source_not_found");
    // The same event id from another character rolls its own.
    faces = [3];
    const theirs = await attack({ actorId: OTHER });
    expect(theirs).toMatchObject({ alreadyRolled: false, kept: 3 });
    expect(slots(OTHER).spell4.value).toBe(1);
  });
});

describe("its damage", () => {
  it("takes the attack's critical and mode, once for one attack", async () => {
    faces = [20];
    await attack({ target: FOE, attackMode: "twoHanded" });
    const first = await damage();
    expect(first).toMatchObject({ kind: "damage", critical: true, total: 9 });
    expect(calls[1]).toMatchObject({
      config: { isCritical: true, attackMode: "twoHanded" },
      aimed: ["Scene.s.Token.t1"],
    });
    expect(await damage({ eventId: E3 })).toEqual({
      ...first,
      alreadyRolled: true,
    });
    expect(cards()).toHaveLength(2);
  });

  it("follows a save spell at the level it was cast, and again while it lasts", async () => {
    await cast();
    await damage({ sourceEventId: E3 });
    await damage({ eventId: E4, sourceEventId: E3 });
    expect(calls.slice(1)).toMatchObject([
      { damage: "fireballSave0001", scaling: 1 },
      { damage: "fireballSave0001", scaling: 1 },
    ]);
  });

  it("heals after a healing spell", async () => {
    await cast({ itemId: CURE, slot: "spell1" });
    const result = await damage({ sourceEventId: E3 });
    expect(result.parts[0].type).toBe("healing");
  });

  it("follows nothing it did not make", async () => {
    await rejects(damage(), "source_not_found");
  });
});

describe("casting", () => {
  it("lets dnd5e spend the slot, and says what follows", async () => {
    const result = await cast();
    expect(result).toEqual({
      messageId: cards()[0]!.id,
      alreadyRolled: false,
      kind: "cast",
      activityId: "fireballSave0001",
      slot: "spell4",
      level: 4,
      ritual: false,
      concentration: false,
      attack: null,
      save: { activityId: "fireballSave0001", abilities: ["dex"], dc: 15 },
      damage: { activityId: "fireballSave0001", healing: false },
    });
    expect(calls[0]).toMatchObject({
      usage: {
        subsequentActions: false,
        create: false,
        spell: { slot: "spell4" },
      },
      dialog: { configure: false },
    });
    expect(slots().spell4.value).toBe(0);
    expect(await cast()).toEqual({ ...result, alreadyRolled: true });
    expect(calls).toHaveLength(1);
  });

  it("casts a cantrip, a ritual and a concentration spell", async () => {
    expect(
      await cast({ itemId: BOLT, slot: undefined, eventId: E1 }),
    ).toMatchObject({ level: 0, slot: null, attack: {}, save: null });
    expect(
      await cast({ itemId: DETECT, slot: undefined, eventId: E2 }),
    ).toMatchObject({ ritual: true, slot: null });
    expect(calls[1]!.usage.consume).toEqual({ spellSlot: false });
    expect(await cast({ itemId: BLESS, slot: "spell1" })).toMatchObject({
      concentration: true,
      attack: null,
      damage: null,
    });
  });

  it("attacks with a cantrip at will, with a slot spell only after its cast", async () => {
    await attack({ itemId: BOLT });
    expect(calls).toHaveLength(1);
    await rejects(
      attack({ eventId: E2, sourceEventId: E3 }),
      "source_not_found",
    );
    await rejects(attack({ eventId: E2, itemId: CURE }), "activity_not_found");
  });

  it.each([
    [{ slot: undefined }, "slot_required"],
    [{ slot: "spell5" }, "no_slot_left"],
    [{ slot: "pact" }, "no_slot_left"],
    [{ slot: "spell1" }, "slot_too_low"],
    [{ itemId: BOLT }, "slot_not_allowed"],
    [{ itemId: DETECT, slot: "spell1" }, "spell_not_prepared"],
    [{ itemId: SWORD }, "item_not_found"],
    [{ itemId: "gone000000000000" }, "item_not_found"],
  ])("spends nothing on %o", async (over, code) => {
    await rejects(cast(over), code);
    expect(calls).toHaveLength(0);
    expect(slots().spell4.value).toBe(1);
  });
});

describe("taking a cast back", () => {
  it("gives the slot back and ends the concentration, once", async () => {
    await cast({ itemId: BLESS, slot: "spell1" });
    expect(slots().spell1.value).toBe(1);
    const result = await cancel();
    expect(result).toEqual({
      messageId: cards()[0]!.id,
      alreadyRolled: false,
      kind: "cancel",
      slot: "spell1",
    });
    expect(slots().spell1.value).toBe(2);
    expect(actors.get(HERO)!.ended).toEqual(["effect0000000001"]);
    expect(await cancel()).toEqual({ ...result, alreadyRolled: true });
    expect(await cancel({ eventId: E2 })).toEqual({
      ...result,
      alreadyRolled: true,
    });
    expect(slots().spell1.value).toBe(2);
    await rejects(damage({ sourceEventId: E3 }), "cast_cancelled");
  });

  it("is refused once the spell's roll is on the table", async () => {
    await cast();
    await damage({ sourceEventId: E3 });
    await rejects(cancel(), "already_used");
    expect(slots().spell4.value).toBe(0);
  });

  it("is the Gamemaster's alone after a while", async () => {
    await cast();
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + PLAYER_CANCEL_MS + 1000);
    await rejects(cancel(), "too_late");
    await cancel({ origin: "app" });
    expect(slots().spell4.value).toBe(1);
  });
});

describe("dnd5e.hero.v1", () => {
  const shared = JSON.parse(
    readFileSync(
      new URL("./fixtures/dnd5e-hero-v1.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, { request: Dict; result: Dict }>;

  it("answers the very keys the backend and the apps read", async () => {
    for (const { request } of Object.values(shared))
      expect(validateDnd5eHeroV1(request)).toEqual(request);
    const keys = (v: Dict) => Object.keys(v).sort();
    faces = [4, 17];
    expect(keys(await attack({ target: FOE }))).toEqual(
      keys(shared.attack!.result),
    );
    expect(keys(await damage())).toEqual(keys(shared.damage!.result));
    expect(keys(await cast())).toEqual(keys(shared.cast!.result));
    expect(keys(await cancel())).toEqual(keys(shared.cancel!.result));
  });

  it("takes the documented payloads and nothing else", () => {
    for (const over of [
      { kind: "heal" },
      { mode: "lucky" },
      { origin: "gm" },
      { visibility: undefined },
      { slot: "spell1" },
      { bonus: 3 },
      { target: "a b" },
      { sourceEventId: shared.attack!.request.eventId },
    ])
      expect(() =>
        validateDnd5eHeroV1({ ...shared.attack!.request, ...over }),
      ).toThrow(RpcError);
    expect(() =>
      validateDnd5eHeroV1({ ...shared.cast!.request, slot: "spell0" }),
    ).toThrow(RpcError);
    expect(() => validateDnd5eHeroV1(null)).toThrow(RpcError);
  });

  it("is not offered where Midi-QOL is active", () => {
    const registry = () => {
      const r = new ProcedureRegistry();
      registerBuiltinProcedures(r);
      return r;
    };
    expect(registry().capabilities()).toContain("dnd5e.hero.v1");
    modules = ["midi-qol"];
    expect(registry().capabilities()).not.toContain("dnd5e.hero.v1");
    expect(registry().unsupported()["dnd5e.hero.v1"]).toMatch(/Midi-QOL/);
  });
});
