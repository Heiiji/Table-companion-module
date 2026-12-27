import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appInitiative,
  combatSyncV1,
  setAgentTakesPf2eCombat,
  validateCombatSyncV1,
  type CombatSyncResultV1,
  type CombatSyncV1,
} from "../src/procedures/combatSync.js";
import {
  combatStateV1Snapshot,
  setAgentReadsWritten,
} from "../src/procedures/combatSyncState.js";
import { startLateClickGuard } from "../src/procedures/combatTurns.js";
import { MODULE_ID } from "../src/constants.js";
import { setAgentTableGate } from "../src/procedures/upsertShared.js";
import { RpcError } from "../src/rpc/errors.js";
import { applyUpdate } from "./support/actorUpsertHarness.js";

afterEach(() => {
  setAgentTakesPf2eCombat(false);
  vi.unstubAllGlobals();
});

const HERO = "actorHero0000001";
const DRAGON = "actorDragon00001";
const SCENE = {
  id: "scene00000000001",
  tokens: { contents: [{ id: "tokenHero0000001", actorId: HERO }] },
};

type Dict = Record<string, unknown>;

interface FakeCombatant {
  id: string;
  name: string;
  initiative: number | null;
  hidden: boolean;
  actorId: string | null;
  tokenId: string | null;
  sceneId?: string;
  flags: Dict;
  isNPC?: boolean;
  playersCanSeeName?: boolean;
  isDefeated?: boolean;
}

let nextId = 0;
const newId = (prefix: string) =>
  `${prefix}${String(++nextId).padStart(16 - prefix.length, "0")}`;

/** A Combat that applies its embedded writes and orders turns like Foundry:
 * initiative descending (unrolled last), then name. Like Foundry's
 * `_onCreateDescendantDocuments`/`_onDeleteDescendantDocuments`, a create or
 * delete keeps the current combatant by emitting its own `update({turn})`,
 * turn events on, when that combatant's index moved. */
class FakeCombat {
  id = newId("combat");
  flags: Dict;
  scene: typeof SCENE | null;
  list: FakeCombatant[] = [];
  turns: FakeCombatant[] = [];
  active = false;
  round = 0;
  turn: number | null = null;
  updates: { changes: Dict; options?: Dict }[] = [];
  embeddedWrites = 0;
  deleted = false;

  constructor(flags: Dict, scene: typeof SCENE | null) {
    this.flags = flags;
    this.scene = scene;
  }
  get combatants() {
    return { contents: this.list };
  }
  setupTurns() {
    this.turns = [...this.list].sort(
      (a, b) =>
        (b.initiative ?? -Infinity) - (a.initiative ?? -Infinity) ||
        a.name.localeCompare(b.name),
    );
    return this.turns;
  }
  async update(changes: Dict, options?: Dict) {
    this.updates.push({ changes, options });
    if (changes.active === true) this.activate();
    if ("round" in changes) this.round = changes.round as number;
    if ("turn" in changes) this.turn = changes.turn as number | null;
    const flags = Object.fromEntries(
      Object.entries(changes).filter(([key]) => key.startsWith("flags.")),
    );
    applyUpdate(this as unknown as Dict, flags);
  }
  /** Foundry holds one active Combat at most. */
  activate() {
    for (const c of combats) c.active = false;
    this.active = true;
  }
  async delete() {
    this.deleted = true;
    combats.splice(combats.indexOf(this), 1);
  }
  private async keepCurrent(write: () => void) {
    const current = this.turn === null ? undefined : this.turns[this.turn];
    write();
    this.setupTurns();
    if (!current) return;
    const turn = Math.max(
      this.turns.findIndex((c) => c.id === current.id),
      0,
    );
    if (turn !== this.turn) await this.update({ turn });
  }
  async createEmbeddedDocuments(_type: string, data: Dict[]) {
    this.embeddedWrites++;
    await this.keepCurrent(() => {
      for (const d of data.filter((d) => d.name !== refusedName))
        this.list.push({ id: newId("cbt"), ...(d as object) } as FakeCombatant);
    });
  }
  async updateEmbeddedDocuments(_type: string, data: Dict[]) {
    this.embeddedWrites++;
    for (const d of data)
      Object.assign(
        this.list.find((c) => c.id === d._id)!,
        d,
      );
  }
  async deleteEmbeddedDocuments(_type: string, ids: string[]) {
    this.embeddedWrites++;
    await this.keepCurrent(() => {
      this.list = this.list.filter((c) => !ids.includes(c.id));
    });
  }
}

let combats: FakeCombat[] = [];
/** The system takes no combatant of this name, like pf2e a minion's token. */
let refusedName: string | null = null;
let create: ReturnType<typeof vi.fn>;

function stub({
  isGM = true,
  generation = 14,
  scene = SCENE as typeof SCENE | null,
  system = "knight",
  hidesNames = false,
  made = FakeCombat,
} = {}) {
  combats = [];
  refusedName = null;
  create = vi.fn(async (data: Dict) => {
    const combat = new made(
      structuredClone(data.flags) as Dict,
      data.scene ? scene : null,
    );
    combats.push(combat);
    if (data.active === true) combat.activate();
    return combat;
  });
  vi.stubGlobal("game", {
    user: { isGM },
    release: { generation },
    system: { id: system },
    settings: {
      get: (scope: string, key: string) =>
        scope === "pf2e" &&
        key === "metagame_tokenSetsNameVisibility" &&
        hidesNames,
    },
    combats: {
      get contents() {
        return combats;
      },
    },
    actors: {
      get: (id: string) => ([HERO, DRAGON].includes(id) ? { id } : undefined),
    },
    scenes: { viewed: scene },
  });
  vi.stubGlobal("Combat", { implementation: { create } });
}

function request(overrides: Partial<CombatSyncV1> = {}): CombatSyncV1 {
  return {
    schemaVersion: 1,
    worldId: "world-1",
    tableId: "table-1",
    combatId: "c0ffee00-0000-4000-8000-000000000001",
    sequence: 1,
    state: "active",
    round: 1,
    activeKey: "goblin",
    // The app's turn order: not Foundry's (initiative-descending) order.
    combatants: [
      {
        key: "goblin",
        actorId: null,
        name: "Goblin",
        initiative: 8,
        hidden: false,
      },
      {
        key: "hero",
        actorId: HERO,
        name: "Hero",
        initiative: 17,
        hidden: false,
      },
      {
        key: "dragon",
        actorId: DRAGON,
        name: "Dragon",
        initiative: 12.5,
        hidden: true,
      },
    ],
    ...overrides,
  };
}

async function apply(req: unknown): Promise<CombatSyncResultV1> {
  return (await combatSyncV1(req, {} as never)) as CombatSyncResultV1;
}

async function rpcCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RpcError) return error.code;
    throw error;
  }
  throw new Error("expected an RpcError");
}

const keyOf = (c: FakeCombatant) => (c.flags[MODULE_ID] as Dict).key;

describe("validateCombatSyncV1", () => {
  it("accepts the wire shape and normalizes absent nullables to null", () => {
    const req = request();
    expect(validateCombatSyncV1(req)).toEqual(req);
    const noActive: Partial<CombatSyncV1> = request({
      combatants: [{ key: "a", name: "A", hidden: false } as never],
    });
    delete noActive.activeKey;
    expect(validateCombatSyncV1(noActive)).toMatchObject({
      activeKey: null,
      combatants: [{ key: "a", actorId: null, initiative: null }],
    });
  });

  const value = { key: "a", name: "A", initiative: null, hidden: false };
  const entry = { ...value, actorId: null };
  const base = {
    appliedSequence: 0,
    round: 1,
    activeKey: null,
    combatants: [value],
  };

  it("accepts a base, and leaves a request without one as it was", () => {
    expect(validateCombatSyncV1({ ...request(), base }).base).toEqual(base);
    expect("base" in validateCombatSyncV1(request())).toBe(false);
  });

  it.each([
    ["unknown top-level key", { scene: "x" }],
    ["unknown combatant key", { combatants: [{ ...entry, tokenId: "x" }] }],
    ["wrong schema", { schemaVersion: 2 }],
    ["bad state", { state: "paused" }],
    ["fractional round", { round: 1.5 }],
    ["negative round", { round: -1 }],
    ["zero sequence", { sequence: 0 }],
    ["bad combat id", { combatId: "a b" }],
    ["bad active key", { activeKey: "" }],
    ["combatants not an array", { combatants: {} }],
    [
      "65 combatants",
      {
        combatants: Array.from({ length: 65 }, (_, i) => ({
          ...entry,
          key: `k${i}`,
        })),
      },
    ],
    ["duplicate key", { combatants: [entry, entry] }],
    ["short actor id", { combatants: [{ ...entry, actorId: "abc" }] }],
    ["long name", { combatants: [{ ...entry, name: "é".repeat(121) }] }],
    ["NUL in name", { combatants: [{ ...entry, name: "a\0b" }] }],
    ["string initiative", { combatants: [{ ...entry, initiative: "12" }] }],
    ["huge initiative", { combatants: [{ ...entry, initiative: 1e9 }] }],
    ["missing hidden", { combatants: [{ ...entry, hidden: undefined }] }],
    ["base not an object", { base: [] }],
    ["unknown base key", { base: { ...base, sequence: 1 } }],
    ["bad base round", { base: { ...base, round: -1 } }],
    ["base without combatants", { base: { ...base, combatants: undefined } }],
    [
      "base without a sequence",
      { base: { ...base, appliedSequence: undefined } },
    ],
    ["negative base sequence", { base: { ...base, appliedSequence: -1 } }],
    ["null base sequence", { base: { ...base, appliedSequence: null } }],
    ["actor in base", { base: { ...base, combatants: [entry] } }],
    [
      "fractional base initiative",
      { base: { ...base, combatants: [{ ...value, initiative: 1.5 }] } },
    ],
    ["duplicate base key", { base: { ...base, combatants: [value, value] } }],
  ])("refuses %s", (_name, overrides) => {
    expect(() => validateCombatSyncV1({ ...request(), ...overrides })).toThrow(
      RpcError,
    );
  });
});

describe("combat.sync.v1", () => {
  it("creates the Combat on the viewed scene and sets the turn from Foundry's order", async () => {
    stub();
    const result = await apply(request());

    expect(create).toHaveBeenCalledWith(
      {
        scene: SCENE.id,
        active: true,
        flags: {
          [MODULE_ID]: {
            combatSync: { schemaVersion: 1, combatId: request().combatId },
          },
        },
      },
      { renderSheet: false },
    );
    const combat = combats[0];
    expect(result).toMatchObject({
      schemaVersion: 1,
      resultDocId: combat.id,
      outcome: "created",
      appliedRevision: 1,
      warnings: ["combatant_without_token:dragon"],
    });
    expect(result.appliedDigest).toMatch(/^[0-9a-f]{64}$/);
    const hero = combat.list.find((c) => keyOf(c) === "hero")!;
    expect(hero).toMatchObject({
      actorId: HERO,
      tokenId: "tokenHero0000001",
      sceneId: SCENE.id,
      initiative: 17,
    });
    expect(combat.list.find((c) => keyOf(c) === "dragon")).toMatchObject({
      actorId: DRAGON,
      tokenId: null,
      hidden: true,
    });
    // Foundry's order: Hero 17, Dragon 12.5, Goblin 8 — the active Goblin is turn 2, not the app's index 0.
    expect(combat.updates).toHaveLength(1);
    expect(combat.updates[0].changes).toMatchObject({ round: 1, turn: 2 });
    expect(combat.updates[0].options).toEqual({ turnEvents: false });
    expect((combat.flags[MODULE_ID] as Dict).combatSync).toMatchObject({
      combatId: request().combatId,
      appliedRevision: 1,
      appliedDigest: result.appliedDigest,
    });
  });

  it("creates an unlinked Combat when no scene is viewed", async () => {
    stub({ scene: null });
    const result = await apply(
      request({ combatants: [request().combatants[1]], activeKey: "hero" }),
    );
    expect(create.mock.calls[0][0]).toMatchObject({ scene: null });
    expect(result.warnings).toEqual(["combatant_without_token:hero"]);
  });

  it("upserts its own combatants by key, deletes the gone ones and never touches the GM's", async () => {
    stub();
    await apply(request());
    const combat = combats[0];
    combat.list.push({
      id: "gmOwn00000000001",
      name: "Ambush",
      initiative: 30,
      hidden: false,
      actorId: null,
      tokenId: null,
      flags: {},
    });
    const goblinId = combat.list.find((c) => keyOf(c) === "goblin")!.id;

    const result = await apply(
      request({
        sequence: 2,
        round: 2,
        activeKey: "goblin",
        combatants: [
          {
            key: "goblin",
            actorId: null,
            name: "Goblin chief",
            initiative: 20,
            hidden: false,
          },
          {
            key: "hero",
            actorId: HERO,
            name: "Hero",
            initiative: 17,
            hidden: false,
          },
        ],
      }),
    );

    expect(result).toMatchObject({
      outcome: "updated",
      resultDocId: combat.id,
      appliedRevision: 2,
      warnings: [],
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(combat.list.map((c) => c.name).sort()).toEqual([
      "Ambush",
      "Goblin chief",
      "Hero",
    ]);
    expect(combat.list.find((c) => keyOf(c) === "goblin")!.id).toBe(goblinId);
    // Ambush 30, Goblin chief 20, Hero 17: the GM's own combatant counts in Foundry's order.
    expect(combat.updates.at(-1)!.changes).toMatchObject({ round: 2, turn: 1 });
  });

  it("emits no turn update with turn events on when the list changes, and no reset when it does not", async () => {
    stub();
    await apply(request()); // Hero 17, Dragon 12.5, Goblin 8: Goblin active at 2
    const combat = combats[0];
    expect(combat.turn).toBe(2);
    combat.updates = [];

    // Dragon leaves and a 30 Ambush joins: Foundry would shift Goblin's index.
    const [goblin, hero] = request().combatants;
    const ambush = {
      ...hero,
      key: "ambush",
      actorId: null,
      name: "Ambush",
      initiative: 30,
    };
    await apply(request({ sequence: 2, combatants: [goblin, hero, ambush] }));
    expect(combat.updates.map((u) => u.options)).toEqual([
      { turnEvents: false },
      { turnEvents: false },
    ]);
    expect(combat.updates[0].changes).toEqual({ turn: null });
    expect(combat.updates[1].changes).toMatchObject({ turn: 2 });
    expect(combat.turn).toBe(2);

    combat.updates = [];
    await apply(
      request({ sequence: 3, round: 2, combatants: [goblin, hero, ambush] }),
    );
    expect(combat.updates).toHaveLength(1);
    expect(combat.updates[0]).toMatchObject({
      changes: { round: 2, turn: 2 },
      options: { turnEvents: false },
    });
  });

  // Foundry persists no turn of its own on a Combatant update (rollInitiative
  // and resetAll take `updateTurn` to do it themselves), so an initiative-only
  // change needs no reset: the final quiet update sets the re-sorted index.
  it("re-sorts on an initiative-only change without a turn reset", async () => {
    stub();
    await apply(request()); // Hero 17, Dragon 12.5, Goblin 8: Goblin active at 2
    const combat = combats[0];
    combat.updates = [];
    const [goblin, hero, dragon] = request().combatants;
    await apply(
      request({
        sequence: 2,
        combatants: [{ ...goblin, initiative: 20 }, hero, dragon],
      }),
    );
    expect(combat.updates).toHaveLength(1);
    expect(combat.updates[0]).toMatchObject({
      changes: { round: 1, turn: 0 },
      options: { turnEvents: false },
    });
    expect(combat.turns[0].name).toBe("Goblin");
  });

  it("links each combatant of one actor to a token of its own", async () => {
    const scene = {
      ...SCENE,
      tokens: {
        contents: [
          { id: "tokenHero0000001", actorId: HERO },
          { id: "tokenHero0000002", actorId: HERO },
        ],
      },
    };
    stub({ scene });
    const [, hero] = request().combatants;
    const entry = (n: string) => ({ ...hero, key: n, name: n });
    const tokens = () =>
      Object.fromEntries(combats[0].list.map((c) => [keyOf(c), c.tokenId]));
    let result = await apply(
      request({ activeKey: "a", combatants: [entry("a")] }),
    );
    expect(tokens()).toEqual({ a: "tokenHero0000001" });
    // A later entry skips the token a combatant already has; a third one finds
    // none left.
    result = await apply(
      request({
        sequence: 2,
        activeKey: "a",
        combatants: [entry("a"), entry("b"), entry("c")],
      }),
    );
    expect(result.warnings).toEqual(["combatant_without_token:c"]);
    expect(tokens()).toEqual({
      a: "tokenHero0000001",
      b: "tokenHero0000002",
      c: null,
    });
    // The token of a combatant this request removes is free again.
    result = await apply(
      request({
        sequence: 3,
        activeKey: "b",
        combatants: [entry("b"), entry("d")],
      }),
    );
    expect(result.warnings).toEqual([]);
    expect(tokens()).toEqual({
      b: "tokenHero0000002",
      d: "tokenHero0000001",
    });
  });

  it("keeps an initiative rolled in Foundry when the app's entry has none", async () => {
    stub();
    await apply(request());
    const combat = combats[0];
    const hero = combat.list.find((c) => keyOf(c) === "hero")!;
    hero.initiative = 14; // rolled in Foundry
    const spy = vi.spyOn(combat, "updateEmbeddedDocuments");

    await apply(
      request({
        sequence: 2,
        combatants: [
          {
            key: "hero",
            actorId: HERO,
            name: "Hero",
            initiative: null,
            hidden: false,
          },
        ],
      }),
    );

    const [, data] = spy.mock.calls[0];
    const update = data.find((d) => d._id === hero.id)!;
    expect(update).not.toHaveProperty("initiative");
    expect(hero.initiative).toBe(14);
  });

  it("replays the stored result without writing, and refuses stale or conflicting sequences", async () => {
    stub();
    const first = await apply(request({ sequence: 5 }));
    const combat = combats[0];
    const writes = [combat.updates.length, combat.embeddedWrites];

    await expect(apply(request({ sequence: 5 }))).resolves.toEqual(first);
    expect([combat.updates.length, combat.embeddedWrites]).toEqual(writes);
    expect(await rpcCode(apply(request({ sequence: 4 })))).toBe(
      "stale_revision",
    );
    expect(await rpcCode(apply(request({ sequence: 5, round: 3 })))).toBe(
      "revision_conflict",
    );
    expect(await rpcCode(apply(request({ sequence: 4, state: "ended" })))).toBe(
      "stale_revision",
    );
    expect(combats).toHaveLength(1);
  });

  it("deletes the mirrored Combat when the fight ends, and converges when it is already gone", async () => {
    stub();
    await apply(request());
    const combat = combats[0];
    const ended = request({
      sequence: 2,
      state: "ended",
      activeKey: null,
      combatants: [],
    });

    const result = await apply(ended);
    expect(combat.deleted).toBe(true);
    expect(result).toMatchObject({
      outcome: "deleted",
      resultDocId: combat.id,
      appliedRevision: 2,
      warnings: [],
    });

    const replay = await apply(ended);
    expect(replay).toEqual({ ...result, resultDocId: "" });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("ends only its own Combat while another one is active in the world", async () => {
    stub();
    await apply(request());
    const mirrored = combats[0];
    const other = new FakeCombat({}, SCENE); // the GM's own encounter
    other.list.push({
      id: newId("cbt"),
      name: "Orc",
      initiative: 5,
      hidden: false,
      actorId: null,
      tokenId: null,
      flags: {},
    });
    other.turn = 0;
    combats.push(other);

    await apply(
      request({
        sequence: 2,
        state: "ended",
        activeKey: null,
        combatants: [],
      }),
    );
    expect(mirrored.deleted).toBe(true);
    expect(combats).toEqual([other]);
    expect(other).toMatchObject({
      deleted: false,
      updates: [],
      embeddedWrites: 0,
      turn: 0,
    });
    expect(other.list).toHaveLength(1);
  });

  it("creates a combatant by name only when its actor is not in the world", async () => {
    stub();
    const result = await apply(
      request({
        activeKey: "ghost",
        combatants: [
          {
            key: "ghost",
            actorId: "actorGone0000001",
            name: "Ghost",
            initiative: null,
            hidden: false,
          },
        ],
      }),
    );
    expect(result.warnings).toEqual(["combatant_actor_missing:ghost"]);
    expect(combats[0].list[0]).toMatchObject({
      name: "Ghost",
      actorId: null,
      tokenId: null,
    });
    expect(combats[0].updates[0].changes).toMatchObject({ turn: 0 });
  });

  it("warns when the active key is not a combatant", async () => {
    stub();
    const result = await apply(request({ activeKey: "nobody" }));
    expect(result.warnings).toContain("active_combatant_missing");
    expect(combats[0].updates[0].changes).toMatchObject({ turn: 0 });
    stub();
    await apply(request({ activeKey: null, combatants: [] }));
    expect(combats[0].updates[0].changes).toMatchObject({
      turn: null,
      round: 1,
    });
  });

  it("refuses a non-GM responder, Foundry before 13 and two Combats with the same id", async () => {
    stub({ isGM: false });
    expect(await rpcCode(apply(request()))).toBe("permission_denied");
    stub({ generation: 12 });
    expect(await rpcCode(apply(request()))).toBe("unsupported_runtime");
    stub();
    const flags = {
      [MODULE_ID]: {
        combatSync: { schemaVersion: 1, combatId: request().combatId },
      },
    };
    combats.push(
      new FakeCombat(flags, SCENE),
      new FakeCombat(structuredClone(flags), SCENE),
    );
    expect(await rpcCode(apply(request()))).toBe("binding_collision");
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses an invalid request before touching the world", async () => {
    stub();
    expect(await rpcCode(apply({ ...request(), flags: {} }))).toBe(
      "invalid_args",
    );
    expect(create).not.toHaveBeenCalled();
  });
});

describe("combat.sync.v1 adopting a Combat started in Foundry", () => {
  const OTHER_SCENE = {
    id: "scene00000000002",
    tokens: { contents: [{ id: "tokenHero0000002", actorId: HERO }] },
  };

  /** A Combat the GM started in Foundry, on a scene the responder tab does
   * not view: a linked hero with its token and an NPC Actor of no app sheet. */
  function foundryCombat(): FakeCombat {
    const combat = new FakeCombat({}, OTHER_SCENE as typeof SCENE);
    combat.list.push(
      {
        id: "cbtHero000000001",
        name: "Hero",
        initiative: 14.5,
        hidden: false,
        actorId: HERO,
        tokenId: "tokenHero0000002",
        flags: {},
      },
      {
        id: "cbtOrc0000000001",
        name: "Orc",
        initiative: 9,
        hidden: true,
        actorId: "actorOrcNpc00001",
        tokenId: "tokenOrc00000001",
        flags: {},
      },
    );
    combat.setupTurns();
    combat.round = 1;
    combat.turn = 0;
    combats.push(combat);
    return combat;
  }

  /** The app's request after adopting it: a bound hero, the orc as a plain
   * entry (no Actor), both born from Foundry combatants. */
  function adoption(combat: FakeCombat, overrides: Partial<CombatSyncV1> = {}) {
    return request({
      foundryCombatId: combat.id,
      activeKey: "hero-entry",
      combatants: [
        {
          key: "hero-entry",
          actorId: HERO,
          name: "Hero",
          initiative: 15,
          hidden: false,
          foundryCombatantId: "cbtHero000000001",
        },
        {
          key: "orc-entry",
          actorId: null,
          name: "Orc",
          initiative: 9,
          hidden: true,
          foundryCombatantId: "cbtOrc0000000001",
        },
      ],
      ...overrides,
    });
  }

  it("keys the existing Combat and combatants in place, on any scene, without touching their links", async () => {
    stub();
    const combat = foundryCombat();
    const result = await apply(adoption(combat));

    expect(create).not.toHaveBeenCalled();
    expect(combats).toEqual([combat]);
    expect(result).toMatchObject({
      resultDocId: combat.id,
      outcome: "updated",
      appliedRevision: 1,
      warnings: [],
    });
    expect(combat.list).toHaveLength(2);
    expect(combat.list.map(keyOf)).toEqual(["hero-entry", "orc-entry"]);
    // The NPC sent as a plain entry keeps its Actor and token; the hero its
    // token on the other scene; 14.5 survives the app's rounded 15.
    expect(combat.list[0]).toMatchObject({
      actorId: HERO,
      tokenId: "tokenHero0000002",
      initiative: 14.5,
    });
    expect(combat.list[1]).toMatchObject({
      actorId: "actorOrcNpc00001",
      tokenId: "tokenOrc00000001",
      hidden: true,
    });
    expect((combat.flags[MODULE_ID] as Dict).combatSync).toMatchObject({
      combatId: request().combatId,
      appliedRevision: 1,
    });
    expect(combat.updates.at(-1)?.changes).toMatchObject({ round: 1, turn: 0 });

    // The next sequence finds it by its flag; no second combatant appears.
    await apply(adoption(combat, { sequence: 2, round: 2 }));
    expect(combat.list).toHaveLength(2);
    expect(combat.round).toBe(2);
  });

  it("makes the Combat it takes over active again once its own is gone", async () => {
    stub();
    const combat = foundryCombat();
    combat.activate();
    // The app's own fight, sent before it read that one: Foundry's loses its place.
    const own = "c0ffee00-0000-4000-8000-000000000002";
    await apply(request({ combatId: own }));
    expect(combats.map((c) => c.active)).toEqual([false, true]);
    await apply(
      request({
        combatId: own,
        sequence: 2,
        state: "ended",
        activeKey: null,
        combatants: [],
      }),
    );
    await apply(adoption(combat));
    expect(combats).toEqual([combat]);
    expect(combat.active).toBe(true);

    // Another Combat the Gamemaster made active keeps its place.
    const other = foundryCombat();
    other.activate();
    await apply(adoption(combat, { sequence: 2, round: 2 }));
    expect(combats.map((c) => c.active)).toEqual([false, true]);
  });

  it("adds an app entry next to the adopted ones and sets a new initiative", async () => {
    stub();
    const combat = foundryCombat();
    const req = adoption(combat);
    req.combatants[0].initiative = 20;
    req.combatants.push({
      key: "goblin",
      actorId: null,
      name: "Goblin",
      initiative: 3,
      hidden: false,
    });
    await apply(req);
    expect(combat.list).toHaveLength(3);
    expect(combat.list[0].initiative).toBe(20);
    expect(combat.list.find((c) => keyOf(c) === "goblin")).toMatchObject({
      name: "Goblin",
      actorId: null,
    });
  });

  it("refuses a Combat that is gone or mirrors another app combat", async () => {
    stub();
    const combat = foundryCombat();
    const req = adoption(combat);
    await combat.delete();
    expect(await rpcCode(apply(req))).toBe("not_found");
    expect(create).not.toHaveBeenCalled();

    stub();
    const taken = foundryCombat();
    taken.flags = {
      [MODULE_ID]: { combatSync: { schemaVersion: 1, combatId: "another" } },
    };
    expect(await rpcCode(apply(adoption(taken)))).toBe("binding_conflict");
    expect(taken.updates).toEqual([]);
  });

  it("deletes the adopted Combat when the app ends it before it was keyed", async () => {
    stub();
    const combat = foundryCombat();
    const result = await apply(
      adoption(combat, { state: "ended", activeKey: null, combatants: [] }),
    );
    expect(combat.deleted).toBe(true);
    expect(result).toMatchObject({
      outcome: "deleted",
      resultDocId: combat.id,
    });
  });

  it("validates the adoption fields and leaves an old-shape request's digest alone", async () => {
    const bad = request({ foundryCombatId: "short" });
    expect(() => validateCombatSyncV1(bad)).toThrow(RpcError);
    const entry = {
      ...request().combatants[0],
      foundryCombatantId: "x".repeat(17),
    };
    expect(() =>
      validateCombatSyncV1(request({ combatants: [entry] })),
    ).toThrow(RpcError);
    expect("foundryCombatId" in validateCombatSyncV1(request())).toBe(false);
    expect(
      "foundryCombatantId" in validateCombatSyncV1(request()).combatants[0],
    ).toBe(false);
  });

  describe("with the backend's table gate", () => {
    afterEach(() => setAgentTableGate(false));

    it("re-flags a running Combat another table's combat mirrors", async () => {
      setAgentTableGate(true);
      stub();
      const taken = foundryCombat();
      taken.flags = {
        [MODULE_ID]: { combatSync: { schemaVersion: 1, combatId: "another" } },
      };
      // The other table keyed its combatants; this table matches them by id.
      taken.list[0].flags = { [MODULE_ID]: { key: "their-hero" } };
      const req = adoption(taken);
      const result = await apply(req);
      expect(result.resultDocId).toBe(taken.id);
      expect((taken.flags[MODULE_ID] as Dict).combatSync).toMatchObject({
        combatId: req.combatId,
      });
      expect(create).not.toHaveBeenCalled();
      expect(taken.list).toHaveLength(2);
      expect(taken.list.map(keyOf).sort()).toEqual(["hero-entry", "orc-entry"]);
    });
  });
});

/** Hero 17 (active, round 1), Dragon 12.5 hidden, Goblin 8, as the app sent
 * them with sequence 1. */
async function heroTurn(): Promise<FakeCombat> {
  stub();
  await apply(request({ activeKey: "hero" }));
  return combats[0];
}
const byKey = (combat: FakeCombat, key: string) =>
  combat.list.find((c) => keyOf(c) === key)!;
/** The round and the active combatant's name. */
const turnOf = (combat: FakeCombat) => [
  combat.round,
  combat.turn === null ? null : combat.turns[combat.turn].name,
];
const syncFlag = (combat: FakeCombat) =>
  (combat.flags[MODULE_ID] as Dict).combatSync as Dict;

describe("combat.sync.v1 repeating what Foundry changed since", () => {
  it("stores what the app asked for with its sequence, without the entries that left", async () => {
    const combat = await heroTurn();
    expect(syncFlag(combat)).toMatchObject({
      appliedRevision: 1,
      written: {
        round: 1,
        activeKey: "hero",
        combatants: [
          { key: "goblin", name: "Goblin", initiative: 8, hidden: false },
          { key: "hero", name: "Hero", initiative: 17, hidden: false },
          { key: "dragon", name: "Dragon", initiative: 13, hidden: true },
        ],
      },
    });
    // Foundry's values are all kept: the app's are stored all the same.
    await combat.update({ round: 3, turn: 1 });
    byKey(combat, "goblin").name = "Boss";
    const [goblin, hero] = request().combatants;
    await apply(
      request({ sequence: 2, activeKey: "hero", combatants: [goblin, hero] }),
    );
    expect(syncFlag(combat)).toMatchObject({ appliedRevision: 2 });
    expect(syncFlag(combat).written).toEqual({
      round: 1,
      activeKey: "hero",
      combatants: [
        { key: "goblin", name: "Goblin", initiative: 8, hidden: false },
        { key: "hero", name: "Hero", initiative: 17, hidden: false },
      ],
    });
  });

  it("keeps the turn played in Foundry, and writes the app's next one", async () => {
    const combat = await heroTurn();
    await combat.update({ round: 3, turn: 1 });
    const result = await apply(request({ sequence: 2, activeKey: "hero" }));
    expect(turnOf(combat)).toEqual([3, "Dragon"]);
    expect(result).toMatchObject({ outcome: "updated", appliedRevision: 2 });
    expect(result.warnings).toEqual(["combatant_without_token:dragon"]);
    // The app followed Foundry, then moved on: not the turn it last asked for.
    await apply(request({ sequence: 3, round: 3, activeKey: "goblin" }));
    expect(turnOf(combat)).toEqual([3, "Goblin"]);
  });

  it("keeps Foundry's current combatant while others join and leave around it", async () => {
    const combat = await heroTurn();
    await combat.update({ round: 2, turn: 2 }); // Goblin
    combat.updates = [];
    const [goblin, hero] = request().combatants;
    await apply(
      request({
        sequence: 2,
        activeKey: "hero",
        combatants: [
          goblin,
          hero,
          { ...goblin, key: "ambush", name: "Ambush", initiative: 30 },
          { ...goblin, key: "wolf", name: "Wolf", initiative: 5 },
        ],
      }),
    );
    expect(combat.turns.map((c) => c.name)).toEqual([
      "Ambush",
      "Hero",
      "Goblin",
      "Wolf",
    ]);
    expect(turnOf(combat)).toEqual([2, "Goblin"]);
    expect(combat.updates.map((u) => u.options)).toEqual([
      { turnEvents: false },
      { turnEvents: false },
    ]);
  });

  it("hands the turn over as Foundry does when the app removes its combatant", async () => {
    const [goblin, hero, dragon] = request().combatants;
    // The next in Foundry's order, else the one before.
    for (const [turn, combatants, heir] of [
      [1, [goblin, hero], "Goblin"], // Dragon leaves
      [2, [hero, dragon], "Dragon"], // Goblin, the last one, leaves
    ] as const) {
      const combat = await heroTurn();
      await combat.update({ round: 3, turn });
      await apply(
        request({
          sequence: 2,
          activeKey: "hero",
          combatants: [...combatants],
        }),
      );
      expect(turnOf(combat)).toEqual([3, heir]);
    }
  });

  it("keeps a name, a reveal and an initiative changed in Foundry, and writes what the app changed", async () => {
    const combat = await heroTurn();
    byKey(combat, "hero").initiative = 21.4;
    byKey(combat, "dragon").hidden = false;
    byKey(combat, "goblin").name = "Boss";
    const [goblin, hero, dragon] = request().combatants;
    const next = {
      activeKey: "hero",
      combatants: [{ ...goblin, initiative: 9 }, hero, dragon],
    };
    await apply(request({ ...next, sequence: 2 }));
    expect(byKey(combat, "hero").initiative).toBe(21.4);
    expect(byKey(combat, "dragon").hidden).toBe(false);
    expect(byKey(combat, "goblin")).toMatchObject({
      name: "Boss",
      initiative: 9,
    });
    // The app renames it: no longer the name it last asked for.
    next.combatants[0].name = "Warlord";
    await apply(request({ ...next, sequence: 3 }));
    expect(byKey(combat, "goblin").name).toBe("Warlord");
  });

  it("does not bring back a combatant deleted in Foundry, even the active one", async () => {
    const combat = await heroTurn();
    const { id } = byKey(combat, "hero");
    await combat.deleteEmbeddedDocuments("Combatant", [id]);
    expect(turnOf(combat)).toEqual([1, "Dragon"]);
    for (const [sequence, round] of [
      [2, 1], // the same turn again
      [3, 2], // a new one, still on the combatant Foundry deleted
    ]) {
      const result = await apply(
        request({ sequence, round, activeKey: "hero" }),
      );
      expect(combat.list.map(keyOf)).toEqual(["goblin", "dragon"]);
      expect(turnOf(combat)).toEqual([1, "Dragon"]);
      expect(result.warnings).toEqual(["combatant_without_token:dragon"]);
    }
  });

  it("takes no turn from a Combat that is before its first round", async () => {
    // Taken back before the start, without or with a combatant selected.
    for (const turn of [null, 1]) {
      const combat = await heroTurn();
      await combat.update({ round: 0, turn });
      await apply(request({ sequence: 2, activeKey: "hero" }));
      expect(turnOf(combat)).toEqual([1, "Hero"]);
    }
  });

  it("sets the turn again after a write that stopped halfway", async () => {
    const combat = await heroTurn();
    combat.turn = null; // cleared before a change of the list, never set back
    await apply(request({ sequence: 2, activeKey: "hero" }));
    expect(turnOf(combat)).toEqual([1, "Hero"]);
  });

  it("keeps the turn of a combatant the Gamemaster added", async () => {
    const combat = await heroTurn();
    combat.list.push({
      id: newId("cbt"),
      name: "Ogre",
      initiative: 25,
      hidden: false,
      actorId: null,
      tokenId: null,
      flags: {},
    });
    combat.setupTurns();
    await combat.update({ round: 2, turn: 0 });
    await apply(request({ sequence: 2, activeKey: "hero" }));
    expect(turnOf(combat)).toEqual([2, "Ogre"]);
  });

  it("replays the same sequence without writing, whatever Foundry did since", async () => {
    const combat = await heroTurn();
    await combat.update({ round: 3, turn: 1 });
    const before = [combat.updates.length, combat.embeddedWrites];
    await apply(request({ activeKey: "hero" }));
    expect([combat.updates.length, combat.embeddedWrites]).toEqual(before);
    expect(turnOf(combat)).toEqual([3, "Dragon"]);
  });

  it("writes everything over a Combat an older build mirrored", async () => {
    const combat = await heroTurn();
    delete syncFlag(combat).written;
    await combat.update({ round: 3, turn: 1 });
    byKey(combat, "goblin").name = "Boss";
    await apply(request({ sequence: 2, activeKey: "hero" }));
    expect(turnOf(combat)).toEqual([1, "Hero"]);
    expect(byKey(combat, "goblin").name).toBe("Goblin");
  });

  it("ignores what another table asked for on a Combat it takes over", async () => {
    const combat = await heroTurn();
    setAgentTableGate(true);
    try {
      byKey(combat, "goblin").name = "Boss";
      await combat.update({ round: 3, turn: 1 });
      const combatants = request().combatants.map((entry) => ({
        ...entry,
        foundryCombatantId: byKey(combat, entry.key).id,
      }));
      await apply(
        request({
          combatId: "another-table",
          foundryCombatId: combat.id,
          activeKey: "hero",
          combatants,
        }),
      );
      expect(turnOf(combat)).toEqual([1, "Hero"]);
      expect(byKey(combat, "goblin").name).toBe("Goblin");
    } finally {
      setAgentTableGate(false);
    }
  });
});

/** Foundry's combat now, as an app that read it sends it back in `base`; the
 * ids of combatants without a key stand for the keys the app gave them. */
function baseNow(): NonNullable<CombatSyncV1["base"]> {
  const [state] = combatStateV1Snapshot().combats;
  const keys = new Map(state.combatants.map((c) => [c.id, c.appKey ?? c.id]));
  return {
    appliedSequence: state.appliedSequence ?? 0,
    round: state.round,
    activeKey: keys.get(state.activeCombatantId ?? "") ?? null,
    combatants: state.combatants.map((c) => ({
      key: keys.get(c.id)!,
      name: c.name,
      initiative: c.initiative === null ? null : appInitiative(c.initiative),
      hidden: c.hidden,
    })),
  };
}

describe("combat.sync.v1 with the combat the app last read (`base`)", () => {
  it("writes two quick turns sent with the same base", async () => {
    const combat = await heroTurn();
    const base = baseNow();
    await apply(request({ sequence: 2, activeKey: "dragon", base }));
    await apply(request({ sequence: 3, activeKey: "goblin", base }));
    expect(turnOf(combat)).toEqual([1, "Goblin"]);
  });

  it("keeps the turn Foundry moved to between two quick turns", async () => {
    const combat = await heroTurn();
    const base = baseNow();
    await apply(request({ sequence: 2, activeKey: "dragon", base }));
    await combat.update({ round: 2, turn: 0 }); // the GM plays on: Hero
    const result = await apply(
      request({ sequence: 3, activeKey: "goblin", base }),
    );
    expect(turnOf(combat)).toEqual([2, "Hero"]);
    expect(result).toMatchObject({ outcome: "updated", appliedRevision: 3 });
    expect(syncFlag(combat)).toMatchObject({
      appliedRevision: 3,
      written: { round: 1, activeKey: "goblin" },
    });
  });

  it("keeps what the Gamemaster took back after the app read it", async () => {
    const combat = await heroTurn(); // Hero's turn, Dragon hidden
    await combat.update({ turn: 1 });
    byKey(combat, "dragon").hidden = false;
    // The app follows both, then its user changes an initiative; meanwhile the
    // Gamemaster goes back to what the app wrote before all this.
    const base = baseNow();
    await combat.update({ turn: 0 });
    byKey(combat, "dragon").hidden = true;
    const [goblin, hero, dragon] = request().combatants;
    await apply(
      request({
        sequence: 2,
        activeKey: "dragon",
        combatants: [
          { ...goblin, initiative: 4 },
          hero,
          { ...dragon, hidden: false },
        ],
        base,
      }),
    );
    expect(turnOf(combat)).toEqual([1, "Hero"]);
    expect(byKey(combat, "dragon").hidden).toBe(true);
    expect(byKey(combat, "goblin").initiative).toBe(4);
  });

  it.each([
    ["with a base", true],
    ["without one", false],
  ])(
    "writes the turn when a run died after clearing it, %s",
    async (_, based) => {
      const combat = await heroTurn();
      const [goblin] = request().combatants;
      const req = request({
        sequence: 2,
        activeKey: "hero",
        combatants: [
          ...request().combatants,
          { ...goblin, key: "wolf", name: "Wolf", initiative: 5 },
        ],
        ...(based && { base: baseNow() }),
      });
      vi.spyOn(combat, "createEmbeddedDocuments").mockRejectedValueOnce(
        new Error("lost"),
      );
      await expect(apply(req)).rejects.toThrow("lost");
      expect(combat.turn).toBeNull();
      await apply(req);
      expect(turnOf(combat)).toEqual([1, "Hero"]);
      expect(combat.list).toHaveLength(4);
    },
  );

  it("keeps what changed in Foundry since the base, even against a new value", async () => {
    const combat = await heroTurn();
    const base = baseNow();
    byKey(combat, "hero").initiative = 21;
    byKey(combat, "dragon").hidden = false;
    const [goblin, hero, dragon] = request().combatants;
    await apply(
      request({
        sequence: 2,
        activeKey: "hero",
        combatants: [
          { ...goblin, name: "Boss", initiative: 4 },
          { ...hero, initiative: 12 },
          dragon,
        ],
        base,
      }),
    );
    expect(byKey(combat, "hero").initiative).toBe(21);
    expect(byKey(combat, "dragon").hidden).toBe(false);
    expect(byKey(combat, "goblin")).toMatchObject({
      name: "Boss",
      initiative: 4,
    });
  });

  it("writes back a value the app read and changed, though it asked for it before", async () => {
    const combat = await heroTurn();
    await combat.update({ round: 2, turn: 1 });
    byKey(combat, "goblin").name = "Boss";
    // The app shows Foundry's turn and name, then its user undoes both.
    await apply(request({ sequence: 2, activeKey: "hero", base: baseNow() }));
    expect(turnOf(combat)).toEqual([1, "Hero"]);
    expect(byKey(combat, "goblin").name).toBe("Goblin");
  });

  it("does not bring back a combatant of the base Foundry deleted, but adds one the base has not", async () => {
    const combat = await heroTurn();
    const stale = baseNow();
    await combat.deleteEmbeddedDocuments("Combatant", [
      byKey(combat, "goblin").id,
    ]);
    await apply(request({ sequence: 2, activeKey: "hero", base: stale }));
    expect(combat.list.map(keyOf)).toEqual(["hero", "dragon"]);
    // The app read that it is gone, then its user put it back.
    await apply(request({ sequence: 3, activeKey: "hero", base: baseNow() }));
    expect(combat.list.map(keyOf)).toEqual(["hero", "dragon", "goblin"]);
  });

  it("does not bring back its own new combatant deleted before the app read it", async () => {
    const combat = await heroTurn();
    const base = baseNow();
    const [goblin] = request().combatants;
    const wolf = { ...goblin, key: "wolf", name: "Wolf" };
    const combatants = [...request().combatants, wolf];
    const quick = { activeKey: "hero", base };
    await apply(request({ ...quick, sequence: 2, combatants }));
    await combat.deleteEmbeddedDocuments("Combatant", [
      byKey(combat, "wolf").id,
    ]);
    // Sent before the app read Foundry again; the bear is new in it.
    combatants.push({ ...goblin, key: "bear", name: "Bear" });
    await apply(request({ ...quick, sequence: 3, combatants }));
    expect(combat.list.map(keyOf)).toEqual([
      "goblin",
      "hero",
      "dragon",
      "bear",
    ]);
  });

  it("adds a combatant another table had on a Combat it takes over", async () => {
    const combat = await heroTurn();
    await combat.deleteEmbeddedDocuments("Combatant", [
      byKey(combat, "goblin").id,
    ]);
    setAgentTableGate(true);
    try {
      await apply(
        request({
          combatId: "another-table",
          foundryCombatId: combat.id,
          sequence: 2,
          base: { ...baseNow(), appliedSequence: 0 },
          combatants: request().combatants.map((entry) => ({
            ...entry,
            ...(entry.key !== "goblin" && {
              foundryCombatantId: byKey(combat, entry.key).id,
            }),
          })),
        }),
      );
      expect(combat.list.map(keyOf)).toEqual(["hero", "dragon", "goblin"]);
    } finally {
      setAgentTableGate(false);
    }
  });

  it("moves the turn off a combatant the app removes", async () => {
    const combat = await heroTurn();
    await combat.update({ round: 3, turn: 1 }); // Dragon
    const [goblin, hero] = request().combatants;
    await apply(
      request({
        sequence: 2,
        round: 4,
        activeKey: "hero",
        combatants: [goblin, hero],
        base: baseNow(),
      }),
    );
    expect(turnOf(combat)).toEqual([4, "Hero"]);
  });

  it("knows the turn of an adopted combatant that carries no key yet", async () => {
    stub();
    const combat = new FakeCombat({}, SCENE);
    for (const [name, initiative] of [
      ["Orc", 12],
      ["Wolf", 5],
    ] as const)
      combat.list.push({
        id: newId("cbt"),
        name,
        initiative,
        hidden: false,
        actorId: null,
        tokenId: null,
        flags: {},
      });
    combat.setupTurns();
    combat.round = 2;
    combat.turn = 0;
    combats.push(combat);
    const [orc, wolf] = combat.list.map((c) => c.id);
    const base = baseNow();
    const combatants = base.combatants.map((c) => ({
      ...c,
      actorId: null,
      foundryCombatantId: c.key,
    }));
    const adopt = { foundryCombatId: combat.id, round: 2, combatants, base };
    // Foundry still shows the orc's turn: the app's next turn is written.
    await apply(request({ ...adopt, activeKey: wolf }));
    expect(turnOf(combat)).toEqual([2, "Wolf"]);
    expect(combat.list.map(keyOf)).toEqual([orc, wolf]);
    // A quick second turn, sent before the app read that its first one landed.
    expect(base.appliedSequence).toBe(0);
    await apply(request({ ...adopt, sequence: 2, round: 3, activeKey: orc }));
    expect(turnOf(combat)).toEqual([3, "Orc"]);
  });

  it("refuses a Combat Foundry deleted, and never creates it again", async () => {
    const combat = await heroTurn();
    const base = baseNow();
    await combat.delete();
    const req = request({ sequence: 2, activeKey: "dragon", base });
    expect(await rpcCode(apply(req))).toBe("not_found");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("replays the same sequence without writing", async () => {
    const combat = await heroTurn();
    const req = request({ sequence: 2, activeKey: "dragon", base: baseNow() });
    const first = await apply(req);
    const writes = [combat.updates.length, combat.embeddedWrites];
    await combat.update({ round: 5, turn: 0 });
    await expect(apply(req)).resolves.toEqual(first);
    expect([combat.updates.length - 1, combat.embeddedWrites]).toEqual(writes);
    expect(turnOf(combat)).toEqual([5, "Hero"]);
  });
});

describe("combat.state.v1 after the mirror wrote (echo)", () => {
  it("names the app combat, the applied sequence and the entry keys of its own Combat", async () => {
    stub();
    await apply(request());
    await apply(request({ sequence: 2, activeKey: "hero" }));
    const combat = combats[0];
    const [state] = combatStateV1Snapshot().combats;
    expect(state).toMatchObject({
      id: combat.id,
      round: 1,
      appCombatId: request().combatId,
      appliedSequence: 2,
    });
    // Foundry's order, the active one by id, every entry keyed.
    expect(state.combatants.map((c) => c.appKey)).toEqual([
      "hero",
      "dragon",
      "goblin",
    ]);
    expect(state.activeCombatantId).toBe(
      combat.list.find((c) => keyOf(c) === "hero")!.id,
    );
  });

  it("carries what the app last asked for, to a backend that reads it only", async () => {
    const combat = await heroTurn();
    expect(combatStateV1Snapshot().combats[0]).not.toHaveProperty("written");
    setAgentReadsWritten(true);
    try {
      expect(combatStateV1Snapshot().combats[0].written).toEqual(
        syncFlag(combat).written,
      );
      // Malformed or not stored yet: absent, as the backend refuses the rest.
      syncFlag(combat).written = { round: 1 };
      expect(combatStateV1Snapshot().combats[0]).not.toHaveProperty("written");
      delete syncFlag(combat).written;
      expect(combatStateV1Snapshot().combats[0]).not.toHaveProperty("written");
    } finally {
      setAgentReadsWritten(false);
    }
  });

  it("names the app combat from the create itself, before any combatant", async () => {
    stub();
    let seen: unknown;
    vi.stubGlobal("Combat", {
      implementation: {
        create: async (data: Dict) => {
          const made = await (
            create as unknown as (d: Dict) => Promise<FakeCombat>
          )(data);
          seen = combatStateV1Snapshot().combats[0];
          return made;
        },
      },
    });
    await apply(request());
    expect(seen).toMatchObject({
      round: 0,
      appCombatId: request().combatId,
      appliedSequence: null,
      combatants: [],
    });
  });
});

describe("combat.sync.v1 on Pathfinder 2e", () => {
  const goblinOf = (combat: FakeCombat) =>
    combat.list.find((c) => keyOf(c) === "goblin")!;
  const shown = () => {
    setAgentReadsWritten(true);
    try {
      const [state] = combatStateV1Snapshot().combats;
      const hidden = (list: { hidden: boolean }[], i: number) =>
        list[i]?.hidden;
      const at = state.combatants.findIndex((c) => c.appKey === "goblin");
      const asked = state.written!.combatants.findIndex(
        (c) => c.key === "goblin",
      );
      return {
        read: hidden(state.combatants, at),
        written: hidden(state.written!.combatants, asked),
        inFoundry: goblinOf(combats[0]).hidden,
      };
    } finally {
      setAgentReadsWritten(false);
    }
  };
  const base = (over: Partial<CombatSyncV1>, hidden: boolean) => {
    const req = request(over);
    return {
      ...req,
      base: {
        appliedSequence: req.sequence - 1,
        round: 1,
        activeKey: "goblin",
        combatants: req.combatants.map(({ key, name, initiative }) => ({
          key,
          name,
          initiative: initiative === null ? null : appInitiative(initiative),
          hidden: key === "goblin" ? hidden : key === "dragon",
        })),
      },
    };
  };
  const goblin = (hidden: boolean) =>
    request().combatants.map((c) =>
      c.key === "goblin" ? { ...c, hidden } : c,
    );

  it("refuses the combat while the backend does not take it", async () => {
    stub({ system: "pf2e" });
    expect(await rpcCode(apply(request()))).toBe("unsupported_runtime");
    expect(combats).toHaveLength(0);
    setAgentTakesPf2eCombat(true);
    expect((await apply(request())).outcome).toBe("created");
  });

  it("says a creature whose name the players may not see is hidden, and hides nobody for it", async () => {
    stub({ system: "pf2e", hidesNames: true });
    setAgentTakesPf2eCombat(true);
    await apply(request());
    Object.assign(goblinOf(combats[0]), {
      isNPC: true,
      playersCanSeeName: false,
    });
    const hero = combats[0].list.find((c) => keyOf(c) === "hero")!;
    Object.assign(hero, { isNPC: false, playersCanSeeName: false });
    expect(shown().read).toBe(true);
    expect(
      combatStateV1Snapshot().combats[0].combatants.find(
        (c) => c.appKey === "hero",
      )!.hidden,
    ).toBe(false);

    // The app took it as hidden: an ordinary write leaves Foundry's as it is.
    await apply(base({ sequence: 2, combatants: goblin(true) }, true));
    expect(shown()).toEqual({ read: true, written: true, inFoundry: false });
    // The Gamemaster shows it in the app: nothing moves here, and what is said
    // to have been written is what is read, so the app does not take it back.
    await apply(base({ sequence: 3, combatants: goblin(false) }, true));
    expect(shown()).toEqual({ read: true, written: true, inFoundry: false });
    // Really hidden, then shown in the app: written.
    goblinOf(combats[0]).hidden = true;
    await apply(base({ sequence: 4, combatants: goblin(false) }, true));
    expect(shown()).toEqual({ read: true, written: true, inFoundry: false });
    // Its name shown: the app's own choice to hide it is written.
    goblinOf(combats[0]).playersCanSeeName = true;
    expect(shown().read).toBe(false);
    await apply(base({ sequence: 5, combatants: goblin(true) }, false));
    expect(shown()).toEqual({ read: true, written: true, inFoundry: true });
  });

  it("does not take a name hidden since the app's last read for something the app knows", async () => {
    stub({ system: "pf2e", hidesNames: true });
    setAgentTakesPf2eCombat(true);
    await apply(request());
    Object.assign(goblinOf(combats[0]), {
      isNPC: true,
      playersCanSeeName: false,
    });
    // The app read it shown, and ends a turn: what it reads next must differ
    // from what is said to be its own, or its players keep the name.
    await apply(base({ sequence: 2, activeKey: "hero" }, false));
    expect(shown()).toEqual({ read: true, written: false, inFoundry: false });
  });

  it("reads names from the setting alone", async () => {
    stub({ system: "pf2e" });
    setAgentTakesPf2eCombat(true);
    await apply(request());
    Object.assign(goblinOf(combats[0]), {
      isNPC: true,
      playersCanSeeName: false,
    });
    expect(shown().read).toBe(false);
  });

  it("does not say it wrote a combatant the system refused, and holds the turn during its own", async () => {
    stub({ system: "pf2e" });
    setAgentTakesPf2eCombat(true);
    refusedName = "Goblin";
    const first = await apply(request({ activeKey: "hero" }));
    expect(first.warnings).toContain("combatant_refused:goblin");
    setAgentReadsWritten(true);
    const written = () => combatStateV1Snapshot().combats[0].written!;
    expect(written().combatants.map((c) => c.key)).toEqual(["hero", "dragon"]);
    // The app's order: hero, dragon, goblin; Foundry holds the first two.
    await apply(request({ sequence: 2, activeKey: "dragon" }));
    await apply(request({ sequence: 3, activeKey: "goblin" }));
    expect(combats[0]).toMatchObject({ round: 1, turn: 1 });
    expect(written()).toMatchObject({ round: 1, activeKey: "dragon" });
    await apply(request({ sequence: 4, round: 2, activeKey: "hero" }));
    expect(combats[0]).toMatchObject({ round: 2, turn: 0 });
    expect(written()).toMatchObject({ round: 2, activeKey: "hero" });
    setAgentReadsWritten(false);
  });
});

/** A pf2e Combat with Foundry's own buttons. A turn that moves with its events
 * on runs the world's automations after the update, one after the other, then
 * `combatTurnChange`; like pf2e, a start notes the round it finds. */
class PlayedCombat extends FakeCombat {
  seen: string[] = [];
  clock = 0;
  /** What a module put in the way of « next turn ». */
  inTheWay: (() => void) | null = null;
  private automations = Promise.resolve();

  override async update(changes: Dict, options: Dict = {}) {
    const was = [this.round, this.turn, this.turns[this.turn ?? -1]] as const;
    await super.update(changes, options);
    this.clock +=
      (options.worldTime as { delta: number } | undefined)?.delta ?? 0;
    fire("updateCombat", this, changes, options);
    if (options.turnEvents === false) return;
    if (was[0] === this.round && was[1] === this.turn) return;
    const forward =
      this.round > was[0] ||
      (this.round === was[0] && (this.turn ?? -1) > (was[1] ?? -1));
    const now = this.turns[this.turn ?? -1];
    this.automations = this.automations.then(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (forward && was[2]) this.seen.push(`end ${was[2].name}`);
      if (forward && now) this.seen.push(`start ${now.name} r${this.round}`);
      fire("combatTurnChange", this);
    });
  }
  getTimeDelta(fromRound: number, _t: unknown, toRound: number) {
    return (Math.max(toRound, 1) - Math.max(fromRound, 1)) * 6;
  }
  private async go(hook: string, round: number, turn: number, direction = 1) {
    this.inTheWay?.();
    const delta = this.getTimeDelta(this.round, null, round);
    const data: Dict = { round, turn };
    const options: Dict = { direction, worldTime: { delta } };
    fire(hook, this, data, options);
    await this.update(data, options);
  }
  async nextTurn() {
    const next = this.turns.findIndex(
      (c, i) => i > (this.turn ?? -1) && !c.isDefeated,
    );
    if (next >= 0) return this.go("combatTurn", this.round, next);
    const first = this.turns.findIndex((c) => !c.isDefeated);
    return this.go("combatRound", this.round + 1, Math.max(first, 0));
  }
  async startCombat() {
    return this.go("combatStart", 1, 0);
  }
}

const listeners = new Map<
  number,
  [string, (...args: unknown[]) => void, boolean]
>();
function fire(hook: string, ...args: unknown[]) {
  for (const [name, fn] of [...listeners.values()])
    if (name === hook) fn(...args);
}

describe("turns played in Pathfinder 2e", () => {
  function play() {
    stub({ system: "pf2e", made: PlayedCombat });
    listeners.clear();
    let id = 0;
    vi.stubGlobal("Hooks", {
      on: (name: string, fn: (...args: unknown[]) => void) => {
        listeners.set(++id, [name, fn, false]);
        return id;
      },
      off: (_name: string, which: number) => listeners.delete(which),
    });
    setAgentTakesPf2eCombat(true);
  }
  // Foundry's order: Hero 17, Dragon 12.5, Goblin 8.
  const combat = () => combats[0] as PlayedCombat;
  const flag = () => (combat().flags[MODULE_ID] as Dict).combatSync as Dict;
  let sequence = 0;
  const to = (activeKey: string, round = 1, over: Partial<CombatSyncV1> = {}) =>
    apply(request({ sequence: (sequence += 1000), activeKey, round, ...over }));
  const seen = () => combat().seen.splice(0);

  it("begins a combat as Foundry's button does, the first turn included", async () => {
    play();
    await to("hero");
    expect(seen()).toEqual(["start Hero r1"]);
    expect(combat()).toMatchObject({ round: 1, turn: 0 });
    expect(flag()).toMatchObject({ appliedRevision: sequence });
    expect(listeners.size).toBe(0);
  });

  it("plays one turn, its mark in the same update, and says nothing twice", async () => {
    play();
    await to("hero");
    seen();
    combat().updates.length = 0;
    await to("dragon");
    expect(seen()).toEqual(["end Hero", "start Dragon r1"]);
    expect(combat().updates).toHaveLength(1);
    expect(flag()).toMatchObject({
      appliedRevision: sequence,
      written: { round: 1, activeKey: "dragon" },
    });
    // Sent again, and a change that moves no turn: no automation.
    await apply(request({ sequence, activeKey: "dragon" }));
    await to("dragon", 1, {
      combatants: request().combatants.map((c) => ({ ...c, hidden: false })),
    });
    expect(seen()).toEqual([]);
  });

  it("catches up turn by turn, each under its own number, and moves the clock with the round", async () => {
    play();
    await to("hero");
    seen();
    const marks: unknown[] = [];
    const update = combat().update.bind(combat());
    combat().update = async (changes, options) => {
      await update(changes, options);
      const { appliedRevision, written } = flag() as {
        appliedRevision: number;
        written: { round: number; activeKey: string };
      };
      marks.push([
        sequence - appliedRevision,
        written.round,
        written.activeKey,
      ]);
    };
    await to("hero", 2);
    expect(seen()).toEqual([
      "end Hero",
      "start Dragon r1",
      "end Dragon",
      "start Goblin r1",
      "end Goblin",
      "start Hero r2",
    ]);
    expect(marks).toEqual([
      [2, 1, "dragon"],
      [1, 1, "goblin"],
      [0, 2, "hero"],
    ]);
    expect(combat().clock).toBe(6);
  });

  it("only sets the turn after more than a round, or in a combat put aside", async () => {
    play();
    await to("hero");
    seen();
    await to("dragon", 2);
    expect(combat()).toMatchObject({ round: 2, turn: 1 });
    expect(seen()).toEqual([]);
    combat().active = false;
    combats.push(new PlayedCombat({}, SCENE));
    combats[1].activate();
    await to("goblin", 2);
    expect(combat()).toMatchObject({ round: 2, turn: 2 });
    expect(seen()).toEqual([]);
  });

  it("goes back without playing anything, and gives the time back", async () => {
    play();
    await to("hero");
    await to("dragon");
    await to("goblin");
    await to("hero", 2);
    seen();
    await to("goblin");
    expect(combat()).toMatchObject({ round: 1, turn: 2, clock: 0 });
    expect(seen()).toEqual([]);
  });

  it("stops where Foundry lands when it passes over a defeated combatant", async () => {
    play();
    await to("hero");
    combat().list.find((c) => c.name === "Dragon")!.isDefeated = true;
    seen();
    await to("dragon");
    expect(seen()).toEqual(["end Hero", "start Goblin r1"]);
    // The turn asked is what is said to be written: the app reads another one,
    // Foundry's, and follows it.
    expect(combat()).toMatchObject({ round: 1, turn: 2 });
    expect(flag()).toMatchObject({
      appliedRevision: sequence,
      written: { round: 1, activeKey: "dragon" },
    });
    // Everybody else down: one next round, never a second.
    combat().list.find((c) => c.name === "Goblin")!.isDefeated = true;
    await to("hero", 2);
    seen();
    await to("dragon", 2);
    expect(combat()).toMatchObject({ round: 3, turn: 0 });
    expect(seen()).toEqual(["end Hero", "start Hero r3"]);
  });

  it("leaves the Gamemaster's own move alone", async () => {
    play();
    await to("hero");
    seen();
    // While the first of two turns plays, the Gamemaster goes back.
    let moved = false;
    const on = (
      globalThis as unknown as {
        Hooks: { on: (name: string, fn: () => void) => number };
      }
    ).Hooks.on;
    on("combatTurnChange", () => {
      if (moved) return;
      moved = true;
      combat().turn = 0;
    });
    await to("goblin");
    expect(combat()).toMatchObject({ round: 1, turn: 0 });
    expect(seen()).toEqual(["end Hero", "start Dragon r1"]);
    expect(flag()).toMatchObject({
      appliedRevision: sequence,
      written: { round: 1, activeKey: "goblin" },
    });
  });

  it("sets the turn itself when a module holds Foundry's button", async () => {
    play();
    await to("hero");
    seen();
    combat().nextTurn = async () => undefined;
    await to("dragon");
    expect(combat()).toMatchObject({ round: 1, turn: 1 });
    expect(flag()).toMatchObject({ appliedRevision: sequence });
    expect(listeners.size).toBe(0);
  });

  it("puts the turn back after a combatant came or left, then plays the next one", async () => {
    play();
    await to("hero");
    seen();
    const wolf = {
      key: "wolf",
      actorId: null,
      name: "Wolf",
      initiative: 20,
      hidden: false,
    };
    await to("hero", 1, { combatants: [...request().combatants, wolf] });
    expect(combat()).toMatchObject({ round: 1, turn: 1 });
    expect(seen()).toEqual([]);
    await to("dragon", 1);
    expect(combat()).toMatchObject({ round: 1, turn: 1 });
    expect(seen()).toEqual(["end Hero", "start Dragon r1"]);
  });

  it("never waits more than five seconds in all for automations that do not end", async () => {
    play();
    await to("hero");
    const { on } = (
      globalThis as unknown as {
        Hooks: { on: (name: string, fn: () => void) => number };
      }
    ).Hooks;
    vi.stubGlobal("Hooks", {
      on: (name: string, fn: () => void) =>
        name === "combatTurnChange" ? -1 : on(name, fn),
      off: (_name: string, which: number) => listeners.delete(which),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const turns: number[] = [];
      on("updateCombat", () => turns.push(Date.now()));
      let ended = 0;
      void to("hero", 2).then(() => (ended = Date.now()));
      while (!ended) {
        await vi.advanceTimersByTimeAsync(50);
        await new Promise((resolve) => setImmediate(resolve));
      }
      // Two seconds for one turn, two for the next, then what is left of five.
      expect(turns).toHaveLength(3);
      expect(ended - turns[0]).toBeGreaterThanOrEqual(4_900);
      expect(ended - turns[0]).toBeLessThanOrEqual(5_200);
      expect(combat()).toMatchObject({ round: 2, turn: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("plays no turn when only an initiative moved the order", async () => {
    play();
    await to("hero");
    await to("dragon");
    seen();
    // The one whose turn it is goes last, then first: the index names another.
    for (const initiative of [1, 30]) {
      const combatants = request().combatants.map((c) =>
        c.key === "dragon" ? { ...c, initiative } : c,
      );
      await to("dragon", 1, { combatants });
      expect(seen()).toEqual([]);
      expect(combat().turns[combat().turn!].name).toBe("Dragon");
    }
    // And then ends their turn: one, from their new place.
    const combatants = request().combatants.map((c) =>
      c.key === "dragon" ? { ...c, initiative: 16 } : c,
    );
    await to("goblin", 1, { combatants });
    expect(seen()).toEqual(["end Dragon", "start Goblin r1"]);
  });

  it.each(["dnd5e", "knight"])("plays them on %s too", async (id) => {
    play();
    (globalThis as unknown as { game: Dict }).game.system = { id };
    await to("hero");
    await to("dragon");
    expect(seen()).toEqual(["start Hero r1", "end Hero", "start Dragon r1"]);
  });

  it("plays nothing on another system", async () => {
    play();
    (globalThis as unknown as { game: Dict }).game.system = { id: "swade" };
    await to("hero");
    await to("dragon");
    expect(combat()).toMatchObject({ round: 1, turn: 1 });
    expect(seen()).toEqual([]);
  });

  it("holds back a click on the tracker just after a turn came from the app, and nothing else", async () => {
    play();
    const clicks: Array<(event: object) => void> = [];
    vi.stubGlobal("document", {
      addEventListener: (_t: string, fn: (event: object) => void) =>
        clicks.push(fn),
    });
    startLateClickGuard();
    const click = (action: string) => {
      const event = {
        target: {
          closest: (selector: string) =>
            selector.includes(`"${action}"`) ? {} : null,
        },
        preventDefault: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      };
      clicks[0](event);
      return event.stopImmediatePropagation.mock.calls.length === 1;
    };
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(10_000);
      await to("hero");
      now.mockReturnValue(20_000);
      expect(click("nextTurn")).toBe(false);
      await to("dragon");
      now.mockReturnValue(20_399);
      expect(click("nextTurn")).toBe(true);
      expect(click("nextRound")).toBe(true);
      expect(click("previousTurn")).toBe(false);
      now.mockReturnValue(20_400);
      expect(click("nextTurn")).toBe(false);
      // The Gamemaster's own turns never hold the next click.
      await combat().nextTurn();
      expect(click("nextTurn")).toBe(false);
    } finally {
      now.mockRestore();
    }
  });
});

describe("a Knight gang of linked tokens", () => {
  const GANG = "actorGang0000001";
  const actor = {
    type: "bande",
    system: { sante: { value: 250, max: 250 } },
    effects: { contents: [] },
  };
  const combat = () => combats[0] as PlayedCombat;
  const goblinOf = (c: FakeCombat) =>
    c.list.find((held) => held.name === "Goblin")!;
  const token = (name: string, initiative: number, over: Dict = {}): Dict => ({
    id: newId("cbt"),
    name,
    initiative,
    actorId: GANG,
    tokenId: newId("tok"),
    token: { actorLink: true },
    actor,
    flags: {},
    ...over,
  });
  let sequence = 0;
  const to = (activeKey: string, round = 1, over: Partial<CombatSyncV1> = {}) =>
    apply(request({ sequence: ++sequence, activeKey, round, ...over }));
  const flag = () => (combat().flags[MODULE_ID] as Dict).combatSync as Dict;

  /** Foundry's order: Hero, Rank 2, Dragon, Rank 3, Goblin (the app's own). */
  async function play(over: Dict = {}) {
    stub({ made: PlayedCombat });
    vi.stubGlobal("Hooks", {
      on: (name: string, fn: (...args: unknown[]) => void) => {
        listeners.set(listeners.size + 1, [name, fn, false]);
        return listeners.size;
      },
      off: (_name: string, which: number) => listeners.delete(which),
    });
    listeners.clear();
    sequence = 0;
    await to("hero");
    Object.assign(
      goblinOf(combat()),
      token("Goblin", 8, { flags: goblinOf(combat()).flags, ...over }),
    );
    combat().list.push(
      ...([
        token("Rank 2", 15, over),
        token("Rank 3", 10, over),
      ] as unknown as FakeCombatant[]),
    );
    combat().setupTurns();
  }
  const shown = () => {
    const state = combatStateV1Snapshot().combats[0];
    return {
      names: state.combatants.map((c) => c.name),
      active: state.combatants.find((c) => c.id === state.activeCombatantId)
        ?.name,
    };
  };

  it("is one fighter, whose turn is its first token's", async () => {
    await play();
    expect(shown()).toEqual({
      names: ["Hero", "Goblin", "Dragon"],
      active: "Hero",
    });
    await to("goblin");
    expect(combat().turn).toBe(1);
    expect(shown().active).toBe("Goblin");
    await to("dragon");
    expect(combat().turn).toBe(2);
    // The Gamemaster goes on: the gang's other tokens change nothing.
    await combat().nextTurn();
    expect(shown().active).toBe("Dragon");
    await combat().nextTurn();
    expect(shown().active).toBe("Dragon");
    await combat().nextTurn();
    expect(shown().active).toBe("Hero");
  });

  it("has its other tokens passed one by one, under numbers the app gave", async () => {
    await play();
    await to("goblin");
    await to("dragon");
    combat().seen.length = 0;
    const marks: unknown[] = [];
    const update = combat().update.bind(combat());
    combat().update = async (changes, options) => {
      await update(changes, options);
      const { appliedRevision, written } = flag() as {
        appliedRevision: number;
        written: { round: number; activeKey: string };
      };
      marks.push([appliedRevision, written.round, written.activeKey]);
    };
    await to("hero", 2);
    expect(combat()).toMatchObject({ round: 2, turn: 0 });
    expect(combat().seen).toEqual([
      "end Dragon",
      "start Rank 3 r1",
      "end Rank 3",
      "start Goblin r1",
      "end Goblin",
      "start Hero r2",
    ]);
    expect(marks).toEqual([
      [3, 1, "dragon"],
      [3, 1, "dragon"],
      [4, 2, "hero"],
    ]);
  });

  it("leaves Foundry on another of its tokens when the app moves no turn", async () => {
    await play();
    await to("goblin");
    await to("dragon");
    await combat().nextTurn();
    await to("dragon", 1, {
      base: {
        appliedSequence: sequence,
        round: 1,
        activeKey: "dragon",
        combatants: request().combatants.map(
          ({ key, name, initiative, hidden }) => ({
            key,
            name,
            initiative: Math.floor(initiative!),
            hidden,
          }),
        ),
      },
    });
    expect(combat()).toMatchObject({ round: 1, turn: 3 });
    expect(flag()).toMatchObject({ written: { activeKey: "dragon" } });
  });

  it("stays the one the app knows when the order changes, and loses no token", async () => {
    await play();
    const third = combat().list.find((c) => c.name === "Rank 3")!;
    third.flags = { [MODULE_ID]: { key: "from-another-day" } };
    goblinOf(combat()).initiative = 20;
    combat().setupTurns();
    expect(shown().names).toEqual(["Goblin", "Hero", "Dragon"]);
    await to("hero");
    expect(combat().list).toHaveLength(5);
  });

  it("leaves with all its tokens", async () => {
    await play();
    await to("hero", 1, {
      combatants: request().combatants.filter((c) => c.key !== "goblin"),
    });
    expect(combat().list.map((c) => c.name)).toEqual(["Hero", "Dragon"]);
    expect(shown().names).toEqual(["Hero", "Dragon"]);
  });

  it("is hidden, and moved in the order, with all its tokens", async () => {
    await play();
    const gang = () => combat().list.filter((c) => c.actorId === GANG);
    await to("hero", 1, {
      combatants: request().combatants.map((c) =>
        c.key === "goblin" ? { ...c, hidden: true, initiative: 3 } : c,
      ),
    });
    expect(gang().map((c) => [c.hidden, c.initiative])).toEqual([
      [true, 3],
      [true, 3],
      [true, 3],
    ]);
    expect(shown().names).toEqual(["Hero", "Dragon", "Goblin"]);
  });

  it("keeps the app's turn when the order changes under another of its tokens", async () => {
    await play();
    await to("goblin");
    await to("dragon");
    await combat().nextTurn();
    combat().seen.length = 0;
    // The Dragon goes up, before everybody: Rank 3 now follows Rank 2.
    await to("dragon", 1, {
      combatants: request().combatants.map((c) =>
        c.key === "dragon" ? { ...c, initiative: 30 } : c,
      ),
    });
    expect(shown()).toMatchObject({ active: "Dragon" });
    expect(combat()).toMatchObject({ round: 1, turn: 0 });
    expect(combat().seen).toEqual([]);
  });

  it("is as many gangs as it has unlinked tokens", async () => {
    await play({ token: { actorLink: false } });
    expect(shown().names).toHaveLength(5);
  });
});
