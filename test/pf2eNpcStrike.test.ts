import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pf2eCheckV1,
  validatePf2eCheckV1,
} from "../src/procedures/pf2eCheck.js";
import { pf2eFollowupV1 } from "../src/procedures/pf2eFollowup.js";
import { MODULE_ID, SETTING_AGENT_USER } from "../src/constants.js";
import { RpcError } from "../src/rpc/errors.js";

type Dict = Record<string, any>;

// SYNTHETIC, shape-only: a creature's Strike as pf2e 8.7.0's
// `strikeFromMeleeItem` rolls it. It posts its own card, with the options it
// was given in the card's context, and answers the roll.
const EVENT = "0b6e3c1a-9f3d-4f2a-8c6b-1d2e3f4a5b6c";
const DAMAGE = "6f1c2a7e-4b1d-4c8e-9a51-2f0d7c3b9e10";
const GOBLIN = "goblinActor00001";
const HERO = "heroActor0000001";
const GM = "gmUser0000000001";
const GM2 = "gmUser0000000002";
const PLAYER = "player0000000001";
const COMPANION = "companion0000001";
const CLAW = "clawItem00000001";
const [ONE, TWO, ANNA] = [1, 2, 3].map(
  (n) => `00000000-0000-4000-8000-00000000000${n}`,
);

let world: Dict;
let hooks: Map<number, (...a: any[]) => unknown>;
let nextHook: number;
/** What the d20 shows; `null`: pf2e refuses to roll. */
let face: number | null;
let ranged: boolean;
/** Messages someone else creates just before pf2e's own card. */
let alsoCreate: Dict[];
/** Another module's hook vetoes the card, or a rule fails after it. */
let veto: boolean;
let failsAfter: boolean;
let rolls: { actor: string; map: number; params: Dict; gmTargets: number }[];

async function create(data: Dict, options: Dict = {}) {
  const doc: Dict = {
    ...structuredClone(data),
    updateSource(changes: Dict) {
      for (const [path, value] of Object.entries(changes)) {
        const keys = path.split(".");
        const last = keys.pop()!;
        let at = doc;
        for (const k of keys) at = at[k] ??= {};
        at[last] = value;
      }
    },
  };
  for (const fn of [...hooks.values()])
    if (fn(doc, data, options, GM) === false) return undefined;
  if (veto) return undefined;
  doc.id = options.keepId ? doc._id : `made${world.messages.contents.length}`;
  doc._source = { author: GM, whisper: doc.whisper, blind: doc.blind };
  doc._strike = goblinOf(doc.speaker.token)?.system.actions[0];
  world.messages.contents.push(doc);
  return doc;
}

const goblinOf = (token: string): Dict | undefined =>
  world.combats.contents[0].combatants.contents.find(
    (c: Dict) => c.tokenId === token,
  )?.actor;

/** `name` stands for the token's own state: which goblin strikes. */
function goblin(name: string, token: string): Dict {
  const card = (type: string, context: Dict, roll: Dict) =>
    create({
      author: GM,
      whisper: [], // the Gamemaster's own chat mode: public
      blind: false,
      speaker: { actor: GOBLIN, token, scene: "scene1" },
      rolls: [roll],
      flags: { pf2e: { context: { type, ...context } } },
    });
  const strike = (map: number) => async (params: Dict) => {
    const gmTargets = [...world.user.targets];
    rolls.push({ actor: name, map, params, gmTargets: gmTargets.length });
    const target = params.target?.document ?? gmTargets[0]?.document;
    if (face === null) return null;
    const total = face + 7;
    const roll = {
      total,
      dice: [{ faces: 20, results: [{ result: face, active: true }] }],
    };
    for (const other of alsoCreate) await create(other);
    const dc = params.dc ?? (target ? { slug: "ac", value: 18 } : null);
    await card(
      "attack-roll",
      {
        options: ["self:action:slug:strike", ...params.options],
        messageMode: "public",
        outcome: dc ? (total >= dc.value ? "success" : "failure") : null,
        unadjustedOutcome: null,
        dc,
        target: target ? { actor: "a", token: target.uuid } : null,
      },
      roll,
    );
    if (failsAfter) throw new Error("a rule element failed");
    return roll;
  };
  const damage = async (params: Dict) => {
    const gmTargets = [...world.user.targets];
    rolls.push({ actor: name, map: -1, params, gmTargets: gmTargets.length });
    for (const other of alsoCreate) await create(other);
    const roll = {
      formula: "1d6 + 2",
      total: 5,
      dice: [{ faces: 6, results: [{ result: 3, active: true }] }],
      kinds: ["damage"],
    };
    await card(
      "damage-roll",
      { options: ["self:action:slug:strike", ...(params.options ?? [])] },
      roll,
    );
    return roll;
  };
  return {
    id: GOBLIN,
    type: "npc",
    system: {
      actions: [
        {
          type: "strike",
          slug: "claw",
          item: { id: CLAW, isRanged: ranged },
          variants: [0, 1, 2].map((map) => ({ roll: strike(map) })),
          damage,
          critical: damage,
        },
      ],
    },
  };
}

const token = (n: number) => ({
  id: `token${n}`,
  uuid: `Scene.scene1.Token.token${n}`,
  parent: { id: "scene1" },
});

function fighter(key: string, n: number, actor: Dict, over: Dict = {}): Dict {
  return {
    id: `combatant${n}`,
    actorId: actor.id,
    tokenId: `token${n}`,
    token: token(n),
    actor,
    flags: { [MODULE_ID]: { key } },
    ...over,
  };
}

beforeEach(() => {
  [hooks, nextHook] = [new Map(), 0];
  [face, ranged, veto, failsAfter, alsoCreate, rolls] = [
    14,
    false,
    false,
    false,
    [],
    [],
  ];
  const users: Dict[] = [
    { id: GM, isGM: true, settings: { showCheckDialogs: true } },
    { id: GM2, isGM: true },
    { id: PLAYER, isGM: false, character: { id: HERO } },
    { id: COMPANION, isGM: false },
  ];
  users[0].targets = new Set([{ document: token(9) }]);
  const base = goblin("the world's Actor", "none");
  world = {
    system: { id: "pf2e", version: "8.7.0" },
    release: { generation: 14 },
    user: users[0],
    users: {
      contents: users,
      get: (id: string) => users.find((u) => u.id === id),
    },
    actors: { get: (id: string) => (id === GOBLIN ? base : undefined) },
    combats: {
      contents: [
        {
          combatants: {
            contents: [
              fighter(ONE, 1, goblin("one", "token1")),
              fighter(TWO, 2, goblin("two", "token2")),
              fighter(ANNA, 3, { id: HERO, type: "character" }),
            ],
          },
        },
      ],
    },
    messages: { contents: [] },
    pf2e: { Check: {} },
    settings: {
      get: (_: string, key: string) =>
        key === SETTING_AGENT_USER ? COMPANION : true,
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
  vi.stubGlobal("fromUuidSync", (uuid: string) =>
    [1, 2, 3].map(token).find((t) => t.uuid === uuid),
  );
  vi.stubGlobal(
    "PointerEvent",
    class {
      constructor(
        readonly type: string,
        init: Dict,
      ) {
        Object.assign(this, init);
      }
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

const payload = (over: Dict = {}): Dict => ({
  eventId: EVENT,
  origin: "app",
  actorId: GOBLIN,
  kind: "strike",
  statistic: null,
  strike: { itemId: CLAW, slug: "claw" },
  spell: null,
  mapIncreases: 0,
  dc: null,
  rollTwice: null,
  targetActorIds: [],
  visibility: "public",
  combatant: TWO,
  target: ANNA,
  ...over,
});
const call = (over: Dict = {}) =>
  Promise.resolve().then(() =>
    pf2eCheckV1(payload(over), {} as never),
  ) as Promise<Dict>;
const followup = (over: Dict = {}) =>
  Promise.resolve().then(() =>
    pf2eFollowupV1(
      {
        eventId: DAMAGE,
        origin: "app",
        actorId: GOBLIN,
        kind: "damage",
        sourceEventId: EVENT,
        ...over,
      },
      {} as never,
    ),
  ) as Promise<Dict>;
const rejects = async (pending: Promise<unknown>, code: string) => {
  await expect(pending).rejects.toBeInstanceOf(RpcError);
  await expect(pending).rejects.toMatchObject({ code });
};
const cards = () => world.messages.contents as Dict[];

describe("a creature's Strike in a combat", () => {
  it("is rolled by that combatant, at the target the app names, on a card the Gamemasters alone read", async () => {
    const result = await call({ mapIncreases: 1, rollTwice: "keep-lower" });
    expect(rolls).toHaveLength(1);
    expect(rolls[0]).toMatchObject({ actor: "two", map: 1 });
    expect(rolls[0].params).toMatchObject({
      rollTwice: "keep-lower",
      event: { shiftKey: true },
      target: { document: { id: "token3" } },
    });
    expect(result).toEqual({
      messageId: expect.stringMatching(/^[A-Za-z0-9]{16}$/),
      alreadyRolled: false,
      faces: [14],
      kept: 14,
      modifier: 7,
      total: 21,
      degree: "success",
      unadjustedDegree: "success",
      degreeSource: "target",
      resultsShown: true,
      messageMode: "gm",
      dcValue: 18,
    });
    expect(cards()).toHaveLength(1);
    const card = cards()[0];
    expect(card.id).toBe(result.messageId);
    // The request said public.
    expect(card.whisper).toEqual([GM, GM2, COMPANION]);
    expect(card.blind).toBe(false);
    expect(card.flags[MODULE_ID]).toMatchObject({
      eventId: EVENT,
      lane: "pf2e.check",
      combatant: TWO,
    });
    expect(card.flags["xdy-pf2e-workbench"]).toEqual({
      noAutoDamageRoll: true,
    });
    expect(hooks.size).toBe(0);
  });

  it("answers the same request with the card already there, even in a reloaded browser", async () => {
    const [first, joined] = await Promise.all([call(), call()]);
    const again = await call();
    expect(rolls).toHaveLength(1);
    for (const r of [joined, again])
      expect(r).toEqual({ ...first, alreadyRolled: true });
  });

  it("names its token when the Gamemaster looks at another scene", async () => {
    world.combats.contents[0].combatants.contents[1].actor = goblin("two", "");
    await call();
    expect(cards()[0].speaker).toMatchObject({
      token: "token2",
      scene: "scene1",
    });
  });

  it.each([
    ["no target", { target: undefined }],
    ["a target gone from the combat", { target: "gone" }],
  ])(
    "is judged by nobody with %s, never by the Gamemaster's own target",
    async (_, over) => {
      const sent = payload(over);
      if (sent.target === undefined) delete sent.target;
      const result = (await pf2eCheckV1(sent, {} as never)) as Dict;
      expect(rolls[0].gmTargets).toBe(0);
      expect(rolls[0].params).not.toHaveProperty("target");
      expect(result).toMatchObject({ degree: null, dcValue: null, total: 21 });
      expect(world.user.targets.size).toBe(1);
    },
  );

  it("never takes another Strike of the same goblins for its own", async () => {
    const other = {
      whisper: [],
      speaker: { actor: GOBLIN, token: "token2" },
      rolls: [{ total: 3, dice: [] }],
      flags: { pf2e: { context: { type: "attack-roll", options: ["x"] } } },
    };
    alsoCreate = [other];
    await call();
    expect(cards()).toHaveLength(2);
    expect(cards()[0].flags).not.toHaveProperty([MODULE_ID]);
    expect(cards()[0].whisper).toEqual([]);
    expect(cards()[1].flags[MODULE_ID].eventId).toBe(EVENT);
  });

  it("answers its card when what follows it fails", async () => {
    failsAfter = true;
    expect(await call()).toMatchObject({ total: 21, alreadyRolled: false });
  });

  it("refuses before the dice, and says why", async () => {
    await rejects(call({ combatant: "gone" }), "combatant_not_found");
    // The key of a hero, and that of a creature of another Actor.
    await rejects(call({ combatant: ANNA }), "combatant_not_found");
    await rejects(
      call({ combatant: ANNA, actorId: HERO }),
      "unsupported_runtime",
    );
    await rejects(
      call({ strike: { itemId: CLAW, slug: "bite" } }),
      "strike_not_found",
    );
    expect(rolls).toHaveLength(0);
    face = null;
    await rejects(call(), "roll_refused");
    const two = world.combats.contents[0].combatants.contents[1];
    ranged = true;
    two.actor = goblin("two", "token2");
    await rejects(call(), "target_out_of_range");
    expect(cards()).toHaveLength(0);
    expect(hooks.size).toBe(0);
  });

  it("refuses when no card was made, and leaves the outcome open when one may be there", async () => {
    veto = true;
    await rejects(call(), "roll_refused");
    veto = false;
    hooks.set(0, () => undefined);
    world.combats.contents[0].combatants.contents[1].actor.system.actions[0].variants[0].roll =
      async () => ({ total: 21 });
    await rejects(call(), "procedure_failed");
  });

  it("strikes with its only step when it suffers no multiple attack penalty", async () => {
    const two = world.combats.contents[0].combatants.contents[1].actor;
    two.system.actions[0].variants.length = 1;
    await call({ mapIncreases: 2 });
    expect(rolls[0].map).toBe(0);
  });

  it("takes the two keys for a Strike alone", () => {
    const alone = payload();
    delete alone.target;
    expect(validatePf2eCheckV1(alone)).toEqual(alone);
    expect(validatePf2eCheckV1(payload())).toEqual(payload());
    const orphan = payload();
    delete orphan.combatant;
    expect(() => validatePf2eCheckV1(orphan)).toThrow(/needs a combatant/);
    expect(() =>
      validatePf2eCheckV1(
        payload({ kind: "statistic", statistic: "stealth", strike: null }),
      ),
    ).toThrow(/for a strike/);
    expect(() => validatePf2eCheckV1(payload({ combatant: "a b" }))).toThrow(
      RpcError,
    );
  });
});

describe("its damage", () => {
  it("is that goblin's, on the one it struck, for the readers of the Strike", async () => {
    await call();
    // Another goblin's damage card at the same moment.
    alsoCreate = [
      {
        whisper: [],
        speaker: { actor: GOBLIN, token: "token1" },
        rolls: [],
        flags: {
          pf2e: { context: { type: "damage-roll", options: ["x"] } },
        },
      },
    ];
    const result = await followup();
    expect(result).toMatchObject({ total: 5, messageMode: "gm" });
    expect(rolls[1]).toMatchObject({ actor: "two" });
    expect(rolls[1].params.target).toEqual({
      document: expect.objectContaining({ id: "token3" }),
    });
    const [, other, card] = cards();
    expect(other.flags).not.toHaveProperty([MODULE_ID]);
    expect(card.whisper).toEqual([GM, GM2, COMPANION]);
    expect(card.flags[MODULE_ID]).toMatchObject({
      eventId: DAMAGE,
      followupOf: EVENT,
    });
  });

  it("is known when pf2e names no token, or another one of the same Actor", async () => {
    await call();
    for (const shown of [null, "token1"]) {
      // A linked creature, the Gamemaster on another scene, or two tokens.
      world.messages.contents[0]._strike = {
        damage: async (params: Dict) => {
          const roll = {
            formula: "1d6 + 2",
            total: 5,
            dice: [],
            kinds: ["damage"],
          };
          await create({
            whisper: [],
            speaker: { actor: GOBLIN, token: shown, scene: null },
            rolls: [roll],
            flags: {
              pf2e: {
                context: { type: "damage-roll", options: params.options },
              },
            },
          });
          return roll;
        },
      };
      const eventId = DAMAGE.replace("6f1c", shown ? "8f1c" : "7f1c");
      expect(await followup({ eventId })).toMatchObject({ total: 5 });
      const card = cards().at(-1)!;
      expect(card.whisper).toEqual([GM, GM2, COMPANION]);
      expect(card.speaker).toMatchObject({ token: "token2", scene: "scene1" });
    }
    expect(cards()).toHaveLength(3);
  });

  it("leaves the outcome open when a damage card may be there, never a refusal", async () => {
    await call();
    world.messages.contents[0]._strike = { damage: async () => ({ total: 5 }) };
    await rejects(followup(), "procedure_failed");
    world.messages.contents[0]._strike = { damage: async () => null };
    await rejects(followup(), "followup_refused");
    world.messages.contents[0]._strike = null;
    await rejects(followup(), "followup_refused");
  });

  it("leaves the Gamemaster's target alone when nobody was named", async () => {
    await call({ target: "gone" });
    await followup();
    expect(rolls[1].gmTargets).toBe(0);
    expect(rolls[1].params).not.toHaveProperty("target");
  });
});
