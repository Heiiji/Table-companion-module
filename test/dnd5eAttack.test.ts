import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dnd5eAttackV1,
  validateDnd5eAttackV1,
} from "../src/procedures/dnd5eAttack.js";
import { aimingAt } from "../src/procedures/fighters.js";
import { registerBuiltinProcedures } from "../src/procedures/index.js";
import { ProcedureRegistry } from "../src/rpc/registry.js";
import { MODULE_ID, SETTING_AGENT_USER } from "../src/constants.js";
import { RpcError } from "../src/rpc/errors.js";

type Dict = Record<string, any>;

// SYNTHETIC, shape-only: dnd5e 6.0.6's `AttackActivity`. It reads who is aimed
// at from the Gamemaster's targets as it is called, and posts its own card with
// the `message.data` it was given.
const EVENT = "0b6e3c1a-9f3d-4f2a-8c6b-1d2e3f4a5b6c";
const DAMAGE = "6f1c2a7e-4b1d-4c8e-9a51-2f0d7c3b9e10";
const GOBLIN = "goblinActor00001";
const HERO = "heroActor0000001";
const [GM, GM2, PLAYER, COMPANION] = ["gm1", "gm2", "player", "companion"];
const [ONE, TWO, ANNA] = [1, 2, 3].map(
  (n) => `00000000-0000-4000-8000-00000000000${n}`,
);

let world: Dict;
let hooks: Map<number, (...a: any[]) => unknown>;
let nextHook: number;
let faces: number[];
let calls: Dict[];
let veto: boolean;
let alsoCreate: Dict[];
/** A hook of another module refuses the roll before the dice. */
let refuses: boolean;
let modules: string[];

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
  if (veto) return undefined;
  doc.id = options.keepId ? doc._id : `made${world.messages.contents.length}`;
  world.messages.contents.push(doc);
  return doc;
}

const token = (n: number, ac: number | null = 15) => ({
  id: `token${n}`,
  uuid: `Scene.s.Token.t${n}`,
  ac,
});

/** `name` stands for the token's own state: which goblin attacks. */
function goblin(name: string): Dict {
  const aimed = () =>
    [...world.user.targets].map((t: Dict) => ({
      token: t.document.uuid,
      ac: t.document.ac,
    }));
  const activity = (id: string) => ({
    id,
    type: "attack",
    async rollAttack(config: Dict, dialog: Dict, message: Dict) {
      calls.push({ name, id, config, dialog, targets: aimed() });
      const targets = aimed();
      if (refuses) return null;
      for (const other of alsoCreate) await create(other);
      const pick = config.disadvantage ? Math.min : Math.max;
      const kept = pick(...faces);
      const roll = {
        total: kept + 4,
        formula: "1d20 + 4",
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
        whisper: [],
        system: {
          targets,
          ability: "dex",
          mode: "oneHanded",
          ammunitionItem: undefined,
        },
      });
      return [roll];
    },
    async rollDamage(config: Dict, dialog: Dict, message: Dict) {
      calls.push({ name, id, config, dialog, targets: aimed() });
      const n = config.isCritical ? 2 : 1;
      const rolls = [
        {
          formula: `${n}d6 + 2`,
          total: 3 * n + 2,
          options: { type: "slashing" },
          dice: [
            {
              faces: 6,
              results: Array.from({ length: n }, () => ({ result: 3 })),
            },
          ],
        },
        { formula: "1d4", total: 2, options: { type: "poison" }, dice: [] },
      ];
      await create({ ...message.data, rolls, whisper: [], system: {} });
      return rolls;
    },
  });
  const item = (id: string, itemName: string, over: Dict = {}) => ({
    id,
    name: itemName,
    system: { activities: { contents: [activity(id)] }, ...over.system },
    flags: over.flags,
  });
  return {
    id: GOBLIN,
    type: "npc",
    items: {
      contents: [
        item("scimitar00000001", "Cimeterre", {
          system: { identifier: "scimitar" },
        }),
        item("bow0000000000001", "Arc court", {
          flags: { babele: { originalName: "Shortbow" } },
        }),
        item("claw000000000001", "Claw"),
        item("claw000000000002", "Claw"),
        {
          id: "nimble0000000001",
          name: "Nimble Escape",
          system: { activities: { contents: [{ type: "utility" }] } },
        },
      ],
    },
  };
}

beforeEach(() => {
  [hooks, nextHook, calls, faces, alsoCreate, modules] = [
    new Map(),
    0,
    [],
    [12],
    [],
    [],
  ];
  [veto, refuses] = [false, false];
  const users: Dict[] = [
    { id: GM, isGM: true },
    { id: GM2, isGM: true },
    { id: PLAYER, isGM: false, character: { id: HERO } },
    { id: COMPANION, isGM: false },
  ];
  users[0].targets = new Set([{ document: token(9, 5) }]);
  const fighter = (key: string, n: number, actor: Dict, over = {}) => ({
    id: `combatant${n}`,
    tokenId: `token${n}`,
    token: token(n),
    actor,
    flags: { [MODULE_ID]: { key } },
    ...over,
  });
  world = {
    system: { id: "dnd5e", version: "6.0.6" },
    release: { generation: 14 },
    user: users[0],
    users: { contents: users, activeGM: users[0] },
    modules: { get: (id: string) => ({ active: modules.includes(id) }) },
    combats: {
      contents: [
        {
          combatants: {
            contents: [
              fighter(ONE, 1, goblin("one")),
              fighter(TWO, 2, goblin("two")),
              fighter(ANNA, 3, { id: HERO, type: "character" }),
            ],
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
afterEach(() => vi.unstubAllGlobals());

const payload = (over: Dict = {}): Dict => ({
  eventId: EVENT,
  actorId: GOBLIN,
  combatant: TWO,
  kind: "attack",
  target: ANNA,
  attack: { name: "Scimitar" },
  mode: "normal",
  ...over,
});
const send = (p: Dict) =>
  Promise.resolve().then(() => dnd5eAttackV1(p, {} as never)) as Promise<Dict>;
const call = (over: Dict = {}) => send(payload(over));
const damage = (over: Dict = {}) =>
  send({
    eventId: DAMAGE,
    actorId: GOBLIN,
    combatant: TWO,
    kind: "damage",
    sourceEventId: EVENT,
    ...over,
  });
const rejects = async (pending: Promise<unknown>, code: string) => {
  await expect(pending).rejects.toBeInstanceOf(RpcError);
  await expect(pending).rejects.toMatchObject({ code });
};
const cards = () => world.messages.contents as Dict[];

describe("a creature's attack in Fifth Edition", () => {
  it("is rolled by that combatant, at the target the app names, for the Gamemasters alone", async () => {
    const result = await call();
    expect(calls).toEqual([
      expect.objectContaining({
        name: "two",
        id: "scimitar00000001",
        dialog: { configure: false },
        targets: [{ token: "Scene.s.Token.t3", ac: 15 }],
      }),
    ]);
    expect(result).toEqual({
      messageId: expect.stringMatching(/^[A-Za-z0-9]{16}$/),
      alreadyRolled: false,
      kind: "attack",
      faces: [12],
      kept: 12,
      modifier: 4,
      total: 16,
      critical: false,
      fumble: false,
      hit: true,
      targetAc: 15,
    });
    expect(cards()).toHaveLength(1);
    expect(cards()[0].id).toBe(result.messageId);
    expect(cards()[0].whisper).toEqual([GM, GM2, COMPANION]);
    expect(cards()[0].flags[MODULE_ID]).toMatchObject({
      eventId: EVENT,
      lane: "dnd5e.attack",
      origin: "app",
    });
    // The Gamemaster still aims at whom they had.
    expect([...world.user.targets][0].document.id).toBe("token9");
    expect(hooks.size).toBe(0);
  });

  it.each([
    ["advantage", [4, 17], 17, true],
    ["disadvantage", [4, 17], 4, false],
  ])("rolls with %s", async (mode, dice, kept, hit) => {
    faces = dice as number[];
    const result = await call({ mode });
    expect(calls[0].config).toEqual({
      advantage: mode === "advantage",
      disadvantage: mode === "disadvantage",
    });
    expect(result).toMatchObject({ faces: dice, kept, hit });
  });

  it("hits on a 20 and misses on a 1 whatever the armor class", async () => {
    faces = [20];
    world.combats.contents[0].combatants.contents[2].token = token(3, 40);
    expect(await call()).toMatchObject({ critical: true, hit: true });
    faces = [1];
    world.combats.contents[0].combatants.contents[2].token = token(3, 2);
    expect(await call({ eventId: DAMAGE })).toMatchObject({
      fumble: true,
      hit: false,
    });
  });

  it.each([
    ["nobody named", undefined],
    ["a target gone from the combat", "gone"],
  ])(
    "judges nothing with %s, and never the Gamemaster's target",
    async (_, target) => {
      const p = payload({ target });
      if (!target) delete p.target;
      const result = await send(p);
      expect(calls[0].targets).toEqual([]);
      expect(result).toMatchObject({ hit: null, targetAc: null, total: 16 });
    },
  );

  it("finds the attack by its item, its name here, its identifier or its name before a translation", async () => {
    const used = async (attack: Dict, n: number) => {
      await call({ attack, eventId: EVENT.replace("0b6e", `000${n}`) });
      return calls.at(-1)!.id;
    };
    expect(await used({ name: "cimeterre " }, 1)).toBe("scimitar00000001");
    expect(await used({ name: "Shortbow" }, 2)).toBe("bow0000000000001");
    expect(await used({ itemId: "claw000000000002", name: "Claw" }, 3)).toBe(
      "claw000000000002",
    );
    // An item gone since: its name still tells.
    expect(
      await used({ itemId: "gone000000000001", name: "Scimitar" }, 4),
    ).toBe("scimitar00000001");
  });

  it("refuses before the dice rather than guess", async () => {
    await rejects(call({ attack: { name: "Claw" } }), "attack_not_found");
    await rejects(call({ attack: { name: "Bite" } }), "attack_not_found");
    await rejects(
      call({ attack: { name: "Nimble Escape" } }),
      "attack_not_found",
    );
    await rejects(call({ attack: { name: "…" } }), "attack_not_found");
    await rejects(call({ combatant: "gone" }), "combatant_not_found");
    await rejects(
      call({ combatant: ANNA, actorId: HERO }),
      "unsupported_runtime",
    );
    expect(calls).toHaveLength(0);
    refuses = true;
    await rejects(call(), "roll_refused");
    refuses = false;
    veto = true;
    await rejects(call(), "roll_refused");
    expect(cards()).toHaveLength(0);
  });

  it("answers the same request with the card already there", async () => {
    const [first, joined] = await Promise.all([call(), call()]);
    expect(await call()).toEqual({ ...first, alreadyRolled: true });
    expect(joined).toEqual({ ...first, alreadyRolled: true });
    expect(calls).toHaveLength(1);
  });

  it("gives the Gamemaster's targets back once, however the rolls overlap", async () => {
    const mine = world.user.targets;
    const ends: (() => void)[] = [];
    const rolling = () =>
      aimingAt(token(1) as never, () => new Promise<void>((r) => ends.push(r)));
    const [first, second] = [rolling(), rolling()];
    ends[0]();
    await first;
    expect(world.user.targets).not.toBe(mine);
    ends[1]();
    await second;
    expect(world.user.targets).toBe(mine);
  });

  it("never takes another card for its own", async () => {
    alsoCreate = [{ rolls: [], whisper: [], flags: {} }];
    await call();
    expect(cards()[0].flags).toEqual({});
    expect(cards()[1].flags[MODULE_ID].eventId).toBe(EVENT);
  });
});

describe("its damage", () => {
  it("doubles the dice of a critical, by type, on the one it hit, for the same readers", async () => {
    faces = [20];
    await call();
    const result = await damage();
    expect(calls[1]).toMatchObject({
      name: "two",
      config: { isCritical: true, ability: "dex", attackMode: "oneHanded" },
      dialog: { configure: false },
      targets: [{ token: "Scene.s.Token.t3" }],
    });
    expect(result).toEqual({
      messageId: expect.any(String),
      alreadyRolled: false,
      kind: "damage",
      critical: true,
      total: 10,
      parts: [
        {
          type: "slashing",
          formula: "2d6 + 2",
          total: 8,
          dice: [{ faces: 6, results: [3, 3] }],
        },
        { type: "poison", formula: "1d4", total: 2, dice: [] },
      ],
    });
    expect(cards()[1].whisper).toEqual([GM, GM2, COMPANION]);
  });

  it("is rolled once for one attack, whatever the request's number", async () => {
    await call();
    const first = await damage();
    const other = DAMAGE.replace("6f1c", "7f1c");
    for (const eventId of [DAMAGE, other])
      expect(await damage({ eventId })).toEqual({
        ...first,
        alreadyRolled: true,
      });
    expect(cards()).toHaveLength(2);
  });

  it("follows an attack of that very creature only", async () => {
    await rejects(damage(), "source_not_found");
    await call();
    await rejects(damage({ combatant: ONE }), "source_not_found");
  });
});

describe("dnd5e.attack.v1", () => {
  it("answers the very keys the backend and the apps read", async () => {
    const shared = JSON.parse(
      readFileSync(
        new URL("./fixtures/dnd5e-attack-v1.json", import.meta.url),
        "utf8",
      ),
    );
    const shape = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.slice(0, 1).map(shape)
        : v && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)]))
          : typeof v;
    for (const { request } of Object.values<Dict>(shared))
      expect(validateDnd5eAttackV1(request)).toEqual(request);
    faces = [4, 20];
    expect(shape(await call())).toEqual(shape(shared.attack.result));
    expect(shape(await damage())).toEqual(shape(shared.damage.result));
  });

  it("takes the documented payloads and nothing else", () => {
    expect(validateDnd5eAttackV1(payload())).toEqual(payload());
    for (const over of [
      { kind: "heal" },
      { mode: "lucky" },
      { attack: { name: "" } },
      { attack: { name: "Claw", bonus: 3 } },
      { visibility: "public" },
      { sourceEventId: DAMAGE },
      { target: "a b" },
    ])
      expect(() => validateDnd5eAttackV1(payload(over))).toThrow(RpcError);
    expect(() => validateDnd5eAttackV1(null)).toThrow(RpcError);
  });

  it("leaves the attacks to Midi-QOL where it is active, and says so", () => {
    const names = () => {
      const registry = new ProcedureRegistry();
      registerBuiltinProcedures(registry);
      return registry;
    };
    expect(names().capabilities()).toContain("dnd5e.attack.v1");
    modules = ["midi-qol"];
    expect(names().capabilities()).not.toContain("dnd5e.attack.v1");
    expect(names().unsupported()["dnd5e.attack.v1"]).toMatch(/Midi-QOL/);
  });
});
