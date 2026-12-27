import {
  fighterValues,
  writeFighter,
  type CombatFighterV1,
} from "./combatLife.js";
import {
  appFighters,
  appTurnAt,
  appTurnsBetween,
  sameFighter,
} from "./combatGangs.js";
import { writeEffects, type CombatStatesV1 } from "./combatStates.js";
import { parseCustomStates, type Pf2eCustomStateV1 } from "./pf2eStates.js";
import { MODULE_ID } from "../constants.js";
import {
  combatImplementation,
  foundryGeneration,
  gameActors,
  gameCombats,
  gameSettings,
  systemId,
  viewedScene,
  type CombatLike,
  type CombatantLike,
  type SceneLike,
  type TokenLike,
} from "../foundry/runtime.js";
import { RpcError } from "../rpc/errors.js";
import type { Procedure } from "../rpc/registry.js";
import {
  beginCombat,
  playTurns,
  playsTurns,
  turnMoveOptions,
  turnsBetween,
} from "./combatTurns.js";
import {
  agentGatesByTable,
  SCHEMA_VERSION,
  alreadyApplied,
  assertGMResponder,
  bindingId,
  canonicalDigest,
  FLAG_KEYS,
  contentsOf,
  docId,
  flagRecord,
  flagValue,
  storedResultShape,
  identifier,
  integer,
  invalid,
  documentId,
  record,
  text,
  type Dict,
} from "./upsertShared.js";

/**
 * Mirror of the app's combat into a Foundry Combat (`combat.sync.v1`). Both
 * sides play the same combat, so a difference is merged, never refused: what
 * the app changed is written, and what changed in Foundry stays — since `base`,
 * the combat the app last read, or, without one, when the request only repeats
 * the values the app last wrote (`foundryKeeps`). The way back (Foundry → app)
 * is the `combat.state.v1` snapshot (combatSyncState.ts), which also tells the
 * app what stayed. A combat the app adopted from Foundry comes back
 * here with `foundryCombatId` / `foundryCombatantId` so that the existing
 * Combat and its combatants are taken over instead of created twice.
 * Combat and Combatant are core Foundry documents, so this runs on every game
 * system. The Combat is found by `flags["table-companion"].combatSync.combatId`
 * (never by name); combatants by `flags["table-companion"].key`, and combatants
 * without that flag (added by the GM in Foundry) are never touched. The turn is
 * set directly and quietly, except on the systems whose turns are played one by
 * one with Foundry's own `nextTurn()` (combatTurns.ts).
 * Re-sends converge by sequence/digest stored on the Combat's flag.
 */

/** Oldest Foundry generation the Combat/Combatant mapping runs on. */
export const MINIMUM_COMBAT_SYNC_FOUNDRY_GENERATION = 13;

const MAX_COMBATANTS = 64;
const MAX_NAME = 120;
const MAX_ROUND = 9999;
const MAX_INITIATIVE = 1_000_000;

interface CombatantSyncV1 extends CombatFighterV1 {
  key: string;
  actorId: string | null;
  name: string;
  initiative: number | null;
  hidden: boolean;
  /** Adopt this existing, not yet keyed Combatant for the entry. */
  foundryCombatantId?: string;
  /** The custom states a Pathfinder creature is to wear, whole; only when they
   * are no longer those `effectsKey` marks here. */
  effects?: Pf2eCustomStateV1[];
  /** The app's own mark of them; absent: it wears none. */
  effectsKey?: string;
}

export interface CombatSyncV1 {
  schemaVersion: 1;
  worldId: string;
  tableId: string;
  combatId: string;
  sequence: number;
  state: "active" | "ended";
  round: number;
  activeKey: string | null;
  combatants: CombatantSyncV1[];
  /** Adopt this existing Foundry Combat instead of creating one. */
  foundryCombatId?: string;
  /** Foundry's combat as the app last read it, with the sequence of ours it
   * carried then (0: none). */
  base?: CombatValuesV1 & { appliedSequence: number };
}

/** A combat's shared values: `base`, and what a request asks Foundry to show,
 * stored on the Combat's flag as `written`. An array and not a map by key:
 * Foundry merges the objects of an update, which would keep the entries that
 * left. */
export interface CombatValuesV1 {
  round: number;
  activeKey: string | null;
  combatants: CombatantValuesV1[];
}

type CombatantValuesV1 = Pick<
  CombatantSyncV1,
  | "key"
  | "name"
  | "initiative"
  | "hidden"
  | "life"
  | "defeated"
  | "states"
  | "effectsKey"
>;

export interface CombatSyncResultV1 {
  schemaVersion: 1;
  /** The Combat id; "" when an `ended` request found no mirrored Combat. */
  resultDocId: string;
  outcome: "created" | "updated" | "deleted";
  appliedRevision: number;
  appliedDigest: string;
  warnings: string[];
}

/** Systems whose worlds the backend never writes to: advertising the mirror
 * there would promise something every request is refused for. */
const COMBAT_SYNC_REFUSED_SYSTEMS: ReadonlySet<string> = new Set([
  "cyberpunk-red-core",
  "cpred",
]);

export function combatSyncRefusedSystem(): boolean {
  return COMBAT_SYNC_REFUSED_SYSTEMS.has(systemId());
}

export function supportsCombatSyncV1Runtime(): boolean {
  return (
    foundryGeneration() >= MINIMUM_COMBAT_SYNC_FOUNDRY_GENERATION &&
    !combatSyncRefusedSystem()
  );
}

/** Whether the paired backend said, on its last verified hello / hello.ack,
 * that it takes a Pathfinder 2e combat (`CAP_COMBAT_SYNC_PF2E`). */
let takesPf2e = false;

/** Recorded by the channel from each verified backend hello / hello.ack. True
 * when it changes what this world offers. */
export function setAgentTakesPf2eCombat(on: boolean): boolean {
  const changed = on !== takesPf2e;
  takesPf2e = on;
  return changed && systemId() === "pf2e";
}

/** False: this world's combat stays in the app, as the paired backend refuses
 * it (a Pathfinder 2e world, an older backend). */
export function combatSyncTaken(): boolean {
  return systemId() !== "pf2e" || takesPf2e;
}

const NAMES_SETTING = "metagame_tokenSetsNameVisibility";
/** `Setting#key` of the setting that hides names (`isNameless`). */
export const PF2E_NAMES_SETTING = `pf2e.${NAMES_SETTING}`;

/** A creature whose name a pf2e world keeps from its players (the setting
 * « tokens determine NPC name visibility »). Never a player's character. */
function isNameless(c: CombatantLike): boolean {
  if (systemId() !== "pf2e" || c.isNPC === false) return false;
  if (c.playersCanSeeName !== false) return false;
  try {
    return gameSettings()?.get("pf2e", NAMES_SETTING) === true;
  } catch {
    return false;
  }
}

/** Whether the app must keep this combatant from its players: hidden, or
 * nameless there. Only ever read: `hidden` is written when the app asks for
 * another value than this one, so a name kept secret never hides anybody. */
export function readsHidden(c: CombatantLike): boolean {
  return c.hidden === true || isNameless(c);
}

function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null || value === undefined ? null : parse(value);
}

const EFFECTS_KEY = /^[0-9a-f]{16}$/;

/** The custom states one creature wears at most. */
const MAX_EFFECTS = 4;

function combatantValues(p: Dict, path: string): CombatantValuesV1 {
  if (typeof p.hidden !== "boolean")
    invalid(`${path}.hidden must be a boolean`);
  return {
    key: identifier(p.key, `${path}.key`, bindingId),
    name: text(p.name ?? "", `${path}.name`, MAX_NAME),
    initiative: nullable(p.initiative, (v) => {
      if (
        typeof v !== "number" ||
        !Number.isFinite(v) ||
        Math.abs(v) > MAX_INITIATIVE
      )
        invalid(`${path}.initiative must be null or a number within ±1000000`);
      return v;
    }),
    hidden: p.hidden,
    // Present only when sent: an absent key keeps the digest as it was.
    ...fighterValues(p, path, invalid),
    ...(p.effectsKey !== undefined && {
      effectsKey: identifier(p.effectsKey, `${path}.effectsKey`, EFFECTS_KEY),
    }),
  };
}

function combatant(value: unknown, index: number): CombatantSyncV1 {
  const path = `combatants[${index}]`;
  const p = record(value, path, [
    "key",
    "actorId",
    "name",
    "initiative",
    "hidden",
    "foundryCombatantId",
    "life",
    "defeated",
    "states",
    "effects",
    "effectsKey",
  ]);
  const entry: CombatantSyncV1 = {
    ...combatantValues(p, path),
    actorId: nullable(p.actorId, (v) =>
      identifier(v, `${path}.actorId`, documentId),
    ),
  };
  // Present only when sent: an absent key keeps the request's digest as it was.
  if (p.foundryCombatantId !== undefined)
    entry.foundryCombatantId = identifier(
      p.foundryCombatantId,
      `${path}.foundryCombatantId`,
      documentId,
    );
  if (p.effects !== undefined) {
    entry.effects = parseCustomStates(p.effects, `${path}.effects`);
    if (entry.effects.length > MAX_EFFECTS)
      invalid(`${path}.effects holds more than ${MAX_EFFECTS} states`);
  }
  return entry;
}

/** The round, the active key and the combatants of a request or of its shared
 * values, each combatant read by `parse`. */
function combatFields<T extends CombatantValuesV1>(
  p: Dict,
  parse: (value: unknown, index: number) => T,
): Omit<CombatValuesV1, "combatants"> & { combatants: T[] } {
  if (!Array.isArray(p.combatants) || p.combatants.length > MAX_COMBATANTS)
    invalid(`combatants must be an array with at most ${MAX_COMBATANTS}`);
  const combatants = p.combatants.map(parse);
  if (new Set(combatants.map((c) => c.key)).size !== combatants.length)
    invalid("combatants contains a duplicate key");
  return {
    round: integer(p.round, "round", 0, MAX_ROUND),
    activeKey: nullable(p.activeKey, (v) =>
      identifier(v, "activeKey", bindingId),
    ),
    combatants,
  };
}

/** The combat values `value` carries, initiatives as the app's integers. */
function combatValues(value: unknown, path: string): CombatValuesV1 {
  const p = record(value, path, ["round", "activeKey", "combatants"]);
  return combatFields(p, (c, index) => {
    const at = `${path}.combatants[${index}]`;
    const values = combatantValues(
      record(c, at, [
        "key",
        "name",
        "initiative",
        "hidden",
        "life",
        "defeated",
        "states",
        "effectsKey",
      ]),
      at,
    );
    if (values.initiative !== null && !Number.isInteger(values.initiative))
      invalid(`${at}.initiative must be an integer`);
    return values;
  });
}

function baseValues(value: unknown): CombatSyncV1["base"] {
  const { appliedSequence, ...values } = record(value, "base", [
    "appliedSequence",
    "round",
    "activeKey",
    "combatants",
  ]);
  return {
    appliedSequence: integer(
      appliedSequence,
      "base.appliedSequence",
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    ...combatValues(values, "base"),
  };
}

/** What the app last asked `combat` to show (the flag's `written`), or null:
 * none stored yet, or malformed. */
export function writtenValues(combat: CombatLike): CombatValuesV1 | null {
  const flag = flagValue(combat, FLAG_KEYS.combatSync) as Dict | undefined;
  try {
    return combatValues(flag?.written, "written");
  } catch {
    return null;
  }
}

/** The states `combat`'s creatures did not take from the last request, by the
 * app's key: an immunity, not asked again of Foundry, which tells the
 * Gamemaster of each one. */
function refusedStates(combat: CombatLike): Map<string, string[]> {
  const flag = flagValue(combat, FLAG_KEYS.combatSync) as Dict | undefined;
  const refused = new Map<string, string[]>();
  if (!Array.isArray(flag?.refusedStates)) return refused;
  for (const entry of flag.refusedStates) {
    const at = String(entry).lastIndexOf(":");
    const key = String(entry).slice(0, at);
    refused.set(key, [
      ...(refused.get(key) ?? []),
      String(entry).slice(at + 1),
    ]);
  }
  return refused;
}

/** What `req` asks Foundry to show, as `written` stores it. */
function askedValues(req: CombatSyncV1): CombatValuesV1 {
  return {
    round: req.round,
    activeKey: req.activeKey,
    combatants: req.combatants.map(
      ({
        key,
        name,
        initiative,
        hidden,
        life,
        defeated,
        states,
        effectsKey,
      }) => ({
        key,
        name,
        initiative: initiative === null ? null : appInitiative(initiative),
        hidden,
        ...(life && { life }),
        ...(defeated !== undefined && { defeated }),
        ...(states && { states }),
        ...(effectsKey && { effectsKey }),
      }),
    ),
  };
}

/** True when Foundry keeps its own value (`now`) over the one `asked`. The value
 * of `written`, what the app last asked for, is the app's own; the caller leaves
 * it out when `base` was read after it landed, since a Gamemaster who went back
 * to it has changed Foundry again. Any other value came from Foundry: it stays
 * if the app had not read it (`base`) or, without a base, if the request only
 * repeats `written`.
 * ponytail: with two of the app's writes since `base`, a Foundry edit back to
 * exactly the last one passes for the app's own. */
function foundryKeeps<T>(
  now: T,
  asked: T,
  written: T | undefined,
  base: T | undefined,
): boolean {
  if (now === written) return false;
  return base === undefined ? asked === written : now !== base;
}

/** The round and the active key are one value: a turn. */
const turnValue = (v: Pick<CombatValuesV1, "round" | "activeKey">) =>
  `${v.round}:${v.activeKey ?? ""}`;

export function validateCombatSyncV1(payload: unknown): CombatSyncV1 {
  const p = record(payload, "combatSync", [
    "schemaVersion",
    "worldId",
    "tableId",
    "combatId",
    "sequence",
    "state",
    "round",
    "activeKey",
    "combatants",
    "foundryCombatId",
    "base",
  ]);
  if (p.schemaVersion !== SCHEMA_VERSION) invalid("schemaVersion must be 1");
  if (p.state !== "active" && p.state !== "ended")
    invalid("state must be active or ended");
  const req: CombatSyncV1 = {
    schemaVersion: 1,
    worldId: identifier(p.worldId, "worldId", bindingId),
    tableId: identifier(p.tableId, "tableId", bindingId),
    combatId: identifier(p.combatId, "combatId", bindingId),
    sequence: integer(p.sequence, "sequence", 1, Number.MAX_SAFE_INTEGER),
    state: p.state,
    ...combatFields(p, combatant),
  };
  if (p.foundryCombatId !== undefined)
    req.foundryCombatId = identifier(
      p.foundryCombatId,
      "foundryCombatId",
      documentId,
    );
  if (p.base !== undefined) req.base = baseValues(p.base);
  return req;
}

function mirroredCombat(combatId: string): CombatLike | undefined {
  const combats = gameCombats();
  if (!combats)
    throw new RpcError(
      "unsupported_runtime",
      "Foundry game.combats is unavailable",
    );
  const matches = contentsOf(combats).filter((combat) => {
    const flag = flagValue(combat, FLAG_KEYS.combatSync);
    return (
      typeof flag === "object" &&
      flag !== null &&
      (flag as Dict).combatId === combatId
    );
  });
  if (matches.length > 1)
    throw new RpcError(
      "binding_collision",
      "multiple Combats carry this Table Companion combat id",
    );
  return matches[0];
}

/** The app's key of a combatant, or undefined when it carries none. */
function keyOf(c: CombatantLike): string | undefined {
  const key = flagValue(c, FLAG_KEYS.combatantKey);
  return typeof key === "string" ? key : undefined;
}

/** The Combat id flagged on `combat`, or undefined when it carries none. */
function flaggedCombatId(combat: CombatLike): unknown {
  const flag = flagValue(combat, FLAG_KEYS.combatSync);
  return typeof flag === "object" && flag !== null
    ? (flag as Dict).combatId
    : undefined;
}

/** The existing Foundry Combat an adopting request names, or undefined when
 * it is gone. A Combat already mirroring another app combat is never taken —
 * unless the backend gates writes by table: only the table the world follows
 * reaches this lane then, so Foundry's running Combat is re-flagged to it. */
function adoptedCombat(req: CombatSyncV1): CombatLike | undefined {
  if (!req.foundryCombatId) return undefined;
  const combat = contentsOf(gameCombats()).find(
    (c) => docId(c) === req.foundryCombatId,
  );
  if (!combat) return undefined;
  const owner = flaggedCombatId(combat);
  if (owner !== undefined && owner !== req.combatId && !agentGatesByTable())
    throw new RpcError(
      "binding_conflict",
      "the Foundry Combat already mirrors another Table Companion combat",
    );
  return combat;
}

/** The result a previous apply stored on the Combat, or null. */
function storedResult(combat: CombatLike): CombatSyncResultV1 | null {
  const p = flagRecord(combat, FLAG_KEYS.combatSync, (p) =>
    storedResultShape(p, ["created", "updated"]),
  );
  if (!p) return null;
  return {
    schemaVersion: 1,
    resultDocId: docId(combat),
    outcome: p.outcome as "created" | "updated",
    appliedRevision: p.appliedRevision as number,
    appliedDigest: p.appliedDigest as string,
    warnings: [...(p.warnings as string[])],
  };
}

async function createCombat(combatId: string): Promise<CombatLike> {
  const factory = combatImplementation();
  if (!factory?.create)
    throw new RpcError(
      "unsupported_runtime",
      "Combat.implementation.create is unavailable",
    );
  const sceneId = docId(viewedScene());
  const created = await factory.create(
    {
      scene: sceneId || null,
      active: true,
      flags: {
        [MODULE_ID]: { [FLAG_KEYS.combatSync]: { schemaVersion: 1, combatId } },
      },
    },
    { renderSheet: false },
  );
  const combat = Array.isArray(created) ? created[0] : created;
  if (
    typeof combat !== "object" ||
    combat === null ||
    typeof (combat as CombatLike).update !== "function"
  )
    throw new Error("Foundry did not return the created Combat");
  return combat as CombatLike;
}

/** Combatant fields for one requested entry, plus its warning if any. An
 * Actor with several tokens gives each entry one not in `usedTokens` yet. */
function combatantData(
  entry: CombatantSyncV1,
  scene: SceneLike | null,
  usedTokens: Set<string>,
  warnings: string[],
): Dict {
  const data: Dict = {
    name: entry.name,
    initiative: entry.initiative,
    hidden: entry.hidden,
    actorId: null,
    tokenId: null,
  };
  if (entry.actorId === null) return data;
  if (!gameActors()?.get(entry.actorId)) {
    warnings.push(`combatant_actor_missing:${entry.key}`);
    return data;
  }
  data.actorId = entry.actorId;
  const token = contentsOf<TokenLike>(scene?.tokens).find(
    (t) => t.actorId === entry.actorId && !usedTokens.has(docId(t)),
  );
  if (token && scene) {
    usedTokens.add(docId(token));
    data.tokenId = docId(token);
    data.sceneId = docId(scene);
  } else {
    warnings.push(`combatant_without_token:${entry.key}`);
  }
  return data;
}

/** Foundry's initiative as the app's integer: rounded half away from zero. */
export function appInitiative(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value));
}

/** A Foundry name within the app's bounds. */
export function appName(value: unknown): string {
  return [...String(value ?? "").replaceAll("\0", "")]
    .slice(0, MAX_NAME)
    .join("");
}

/** The update of a combatant that already exists in Foundry. What Foundry
 * holds and the app cannot improve on is left alone: an entry without an
 * Actor (a plain app entry of a Foundry NPC) keeps the combatant's Actor and
 * token, the same Actor keeps its token link, an initiative the app has not
 * set or only rounded keeps Foundry's (a roll, its decimals). So is what
 * changed in Foundry since the app last read or wrote it (`foundryKeeps`). */
function existingCombatantData(
  entry: CombatantSyncV1,
  written: CombatantValuesV1 | undefined,
  base: CombatantValuesV1 | undefined,
  current: CombatantLike,
  scene: SceneLike | null,
  usedTokens: Set<string>,
  warnings: string[],
): Dict {
  const keepsLink =
    entry.actorId === null ||
    (entry.actorId === current.actorId && !!current.tokenId);
  const data: Dict = keepsLink
    ? { name: entry.name, hidden: entry.hidden }
    : combatantData(entry, scene, usedTokens, warnings);
  const name = appName(current.name);
  if (foundryKeeps(name, entry.name, written?.name, base?.name))
    delete data.name;
  const hidden = readsHidden(current);
  if (
    hidden === entry.hidden ||
    foundryKeeps(hidden, entry.hidden, written?.hidden, base?.hidden)
  )
    delete data.hidden;
  delete data.initiative;
  if (entry.initiative !== null) {
    const held = current.initiative;
    const now = typeof held === "number" ? appInitiative(held) : null;
    const asked = appInitiative(entry.initiative);
    if (
      now !== asked &&
      !foundryKeeps(now, asked, written?.initiative, base?.initiative)
    )
      data.initiative = entry.initiative;
  }
  return data;
}

/** The request being applied: its creatures, its turns, then its mark. */
let running: Promise<unknown> | undefined;

/** How long a reading waits for it. */
const SETTLE_MS = 5000;

/** Resolves once no request is being applied, `SETTLE_MS` at most: read halfway,
 * a creature the app has just hurt would pass for the Gamemaster's own doing. */
export async function combatSyncSettled(): Promise<void> {
  if (!running) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, SETTLE_MS);
  });
  await Promise.race([running, late]);
  clearTimeout(timer);
}

export const combatSyncV1: Procedure = async (payload) => {
  const run = applyCombatSync(payload);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  running = settled;
  try {
    return await run;
  } finally {
    if (running === settled) running = undefined;
  }
};

async function applyCombatSync(payload: unknown): Promise<CombatSyncResultV1> {
  const req = validateCombatSyncV1(payload);
  assertGMResponder("combat.sync.v1");
  if (!supportsCombatSyncV1Runtime() || !combatSyncTaken())
    throw new RpcError(
      "unsupported_runtime",
      combatSyncRefusedSystem() || !combatSyncTaken()
        ? `combat.sync.v1 is not available on ${systemId()}`
        : `combat.sync.v1 requires Foundry ${MINIMUM_COMBAT_SYNC_FOUNDRY_GENERATION} or later`,
    );
  const digest = await canonicalDigest(req);
  let combat = mirroredCombat(req.combatId);

  if (req.state === "ended") {
    combat ??= adoptedCombat(req);
    if (combat) {
      alreadyApplied(storedResult(combat), req.sequence, digest, "sequence");
      await combat.delete();
    }
    return {
      schemaVersion: 1,
      resultDocId: docId(combat),
      outcome: "deleted",
      appliedRevision: req.sequence,
      appliedDigest: digest,
      warnings: [],
    } satisfies CombatSyncResultV1;
  }

  let outcome: CombatSyncResultV1["outcome"] = "updated";
  // A Combat re-flagged from another table's combat (table gate): that
  // table's combatant keys mean nothing here, so its combatants are matched
  // by Foundry id like unkeyed ones, and none is removed for its key.
  let reflagged = false;
  if (combat) {
    const previous = storedResult(combat);
    if (previous && alreadyApplied(previous, req.sequence, digest, "sequence"))
      return previous;
  } else if (req.foundryCombatId || req.base) {
    // A Combat adopted or read in Foundry is never re-created: if Foundry
    // deleted it first, the app learns it from the next snapshot and ends its
    // combat.
    combat = adoptedCombat(req);
    if (!combat)
      throw new RpcError("not_found", "the Foundry Combat no longer exists");
    const owner = flaggedCombatId(combat);
    reflagged = owner !== undefined && owner !== req.combatId;
  } else {
    combat = await createCombat(req.combatId);
    outcome = "created";
  }

  const scene = combat.scene ?? null;
  const warnings: string[] = [];
  const asked = askedValues(req);
  // With a base, `written` only counts for a write that landed after the app
  // read that base (two quick turns).
  const landed = storedResult(combat)?.appliedRevision ?? 0;
  const written =
    reflagged || (req.base && landed <= req.base.appliedSequence)
      ? null
      : writtenValues(combat);
  const writtenByKey = new Map(written?.combatants.map((c) => [c.key, c]));
  const baseByKey = new Map(req.base?.combatants.map((c) => [c.key, c]));
  // Foundry's turn, read before anything is written: its current combatant,
  // then those Foundry hands the turn to when it leaves (the next ones, else
  // the one before).
  const round = combat.round ?? 0;
  const order = (combat.turns ?? []).map(docId);
  const playing =
    combat.turn == null
      ? undefined
      : appTurnAt(combat.turns ?? [], combat.turn);
  const queue =
    combat.turn == null
      ? []
      : [...order.slice(combat.turn), ...order.slice(0, combat.turn).reverse()];
  const keyById = new Map<string, string>();
  const existing = new Map<string, CombatantLike>();
  const unkeyed = new Map<string, CombatantLike>();
  for (const c of contentsOf(combat.combatants)) {
    const key = flagValue(c, FLAG_KEYS.combatantKey);
    if (typeof key === "string" && !reflagged) {
      existing.set(key, c);
      keyById.set(docId(c), key);
    } else unkeyed.set(docId(c), c);
  }
  const wanted = new Set(req.combatants.map((c) => c.key));
  // A gang leaves with all its tokens. Another token of one still in the fight
  // is nobody's to remove: the app does not see it.
  const all = contentsOf(combat.combatants);
  const seen = new Set(appFighters(all));
  const removals = [
    ...new Set(
      [...existing]
        .filter(([key, c]) => !wanted.has(key) && (seen.has(c) || !c.tokenId))
        .flatMap(([, c]) => (seen.has(c) ? sameFighter(all, c) : [c]))
        .map(docId),
    ),
  ];
  const usedTokens = new Set(
    contentsOf(combat.combatants)
      .filter((c) => c.tokenId && !removals.includes(docId(c)))
      .map((c) => c.tokenId!),
  );
  const creates: Dict[] = [];
  const updates: Dict[] = [];
  let activeDeleted = false;
  for (const entry of req.combatants) {
    let current = existing.get(entry.key);
    let adopt = false;
    if (!current && entry.foundryCombatantId) {
      current = unkeyed.get(entry.foundryCombatantId);
      adopt = current !== undefined;
    }
    if (current) {
      const data = existingCombatantData(
        entry,
        writtenByKey.get(entry.key),
        baseByKey.get(entry.key),
        current,
        scene,
        usedTokens,
        warnings,
      );
      // An adopted combatant is keyed in place: never a second combatant.
      if (adopt) {
        keyById.set(docId(current), entry.key);
        data.flags = { [MODULE_ID]: { [FLAG_KEYS.combatantKey]: entry.key } };
      }
      updates.push({ _id: docId(current), ...data });
      // Hidden, or moved in the order, a gang is so with all its tokens.
      const { hidden, initiative } = data;
      if (hidden !== undefined || initiative !== undefined)
        for (const c of sameFighter(all, current))
          if (c !== current)
            updates.push({
              _id: docId(c),
              ...(hidden !== undefined && { hidden }),
              ...(initiative !== undefined && { initiative }),
            });
    } else if (baseByKey.has(entry.key) || writtenByKey.has(entry.key)) {
      // Foundry had it and has it no more: the Gamemaster deleted it there.
      activeDeleted ||= entry.key === req.activeKey;
    } else {
      const data = combatantData(entry, scene, usedTokens, warnings);
      creates.push({
        ...data,
        flags: { [MODULE_ID]: { [FLAG_KEYS.combatantKey]: entry.key } },
      });
    }
  }
  // Foundry keeps the current combatant across a create or delete by emitting
  // its own `update({turn})`, with turn events on. Clearing the turn first
  // leaves it nothing to shift; the final update below sets it quietly.
  if ((removals.length || creates.length) && combat.turn != null)
    await combat.update({ turn: null }, { turnEvents: false });
  if (removals.length)
    await combat.deleteEmbeddedDocuments("Combatant", removals);
  if (updates.length)
    await combat.updateEmbeddedDocuments("Combatant", updates);
  if (creates.length)
    await combat.createEmbeddedDocuments("Combatant", creates);

  // Before any turn is played: what the app did came first, and what Foundry
  // runs at the end of that turn comes after it.
  const landedByKey = new Map(
    contentsOf(combat.combatants).map((c) => [keyOf(c), c]),
  );
  const refusedBefore = refusedStates(combat);
  const refusedNow: string[] = [];
  // What each creature took of the states asked: an immune one has none.
  const tookByKey = new Map<string, CombatStatesV1>();
  for (const entry of req.combatants) {
    const c = landedByKey.get(entry.key);
    const carries = entry.life ?? entry.states ?? entry.defeated;
    if (!c || (carries === undefined && !entry.effects)) continue;
    const last = writtenByKey.get(entry.key);
    const read = baseByKey.get(entry.key);
    const states = await writeFighter(
      combat,
      c,
      entry,
      (now, value, of) =>
        foundryKeeps(now, value, last && of(last), read && of(read)),
      new Set(refusedBefore.get(entry.key)),
    );
    if (states) {
      tookByKey.set(entry.key, states.took);
      refusedNow.push(
        ...states.refused.map((state) => `${entry.key}:${state}`),
      );
    }
    if (entry.effects && c.actor) await writeEffects(c.actor, entry.effects);
  }

  // Foundry orders turns itself (initiative, then name, then id): the active
  // index is read from its order after the initiatives landed.
  const turns = combat.setupTurns?.() ?? combat.turns ?? [];
  let turn: number | null = turns.length ? 0 : null;
  const keyAt = (index: number): string | null => {
    const fighter = appTurnAt(turns, index);
    return (fighter && keyOf(fighter)) ?? null;
  };
  const seatOf = (key: string): number | undefined => {
    const index = appFighters(turns).findIndex((c) => c && keyOf(c) === key);
    return index < 0 ? undefined : index;
  };
  const byKey = new Map(turns.map((c) => [keyOf(c), c]));
  // A system may refuse a combatant (pf2e: a minion whose token is in view). It
  // stays in the app alone: said here, it would read as deleted in Foundry.
  const refused = new Set(
    creates
      .map((c) => keyOf(c as CombatantLike))
      .filter((key) => !byKey.has(key)),
  );
  for (const key of refused) warnings.push(`combatant_refused:${key}`);
  const activeRefused = refused.has(req.activeKey ?? undefined);
  const heldKey = (playing && keyById.get(docId(playing))) ?? null;
  // A Combat without an active combatant (not started, or a write that stopped
  // halfway) has no turn of its own to keep.
  const keepsTurn =
    round >= 1 &&
    queue.length > 0 &&
    (activeDeleted ||
      activeRefused ||
      // A gang plays again: to the app, the turn before goes on.
      (playing !== undefined &&
        docId(playing) !== queue[0] &&
        turnValue({ round, activeKey: heldKey }) === turnValue(asked)) ||
      foundryKeeps(
        turnValue({ round, activeKey: heldKey }),
        turnValue(asked),
        written ? turnValue(written) : undefined,
        req.base && turnValue(req.base),
      ));
  if (keepsTurn) {
    // The same combatant, whatever its index is now, else its successor.
    const held = queue
      .map((id) => turns.findIndex((c) => docId(c) === id))
      .find((index) => index >= 0);
    turn = held ?? turn;
    // To the app too: another token of a gang may now follow somebody else.
    if (heldKey !== null && turn !== null && keyAt(turn) !== heldKey)
      turn = seatOf(heldKey) ?? turn;
  } else if (req.activeKey !== null) {
    const index = seatOf(req.activeKey);
    if (index !== undefined) turn = index;
    else warnings.push("active_combatant_missing");
  }

  // What was asked, as Foundry shows it now: the combatants it took, a nameless
  // one hidden. During the turn of one it refused, its own turn stands.
  const shownValues = (): CombatValuesV1 => ({
    ...asked,
    ...(activeRefused && {
      round: keepsTurn ? round : req.round,
      activeKey: turn === null ? null : keyAt(turn),
    }),
    combatants: asked.combatants
      .filter((c) => !refused.has(c.key))
      .map((c) => {
        // Not one the app read as shown: its name is hidden since, and the
        // app must see that as a change made here.
        const known =
          baseByKey.get(c.key)?.hidden ?? writtenByKey.get(c.key)?.hidden;
        const held = byKey.get(c.key);
        const states = tookByKey.get(c.key);
        return {
          ...c,
          ...(states && { states }),
          ...(held && isNameless(held) && known !== false && { hidden: true }),
        };
      }),
  });

  const result: CombatSyncResultV1 = {
    schemaVersion: 1,
    resultDocId: docId(combat),
    outcome,
    appliedRevision: req.sequence,
    appliedDigest: digest,
    warnings,
  };
  // The mark of this request, or of a turn on the way to it: `left` turns
  // short, under a lower number, so that a run cut there is finished by the next.
  const mark = (at?: { round: number; turn: number; left: number }): Dict => ({
    [`flags.${MODULE_ID}.${FLAG_KEYS.combatSync}`]: {
      ...result,
      combatId: req.combatId,
      refusedStates: refusedNow,
      ...(at?.left
        ? {
            appliedRevision: req.sequence - at.left,
            written: {
              ...shownValues(),
              round: at.round,
              activeKey: keyAt(at.turn),
            },
          }
        : { written: shownValues() }),
    },
  });

  let toRound = keepsTurn ? round : req.round;
  let quietly: Dict = { turnEvents: false };
  if (playsTurns() && !keepsTurn && turn !== null) {
    if (round < 1 && toRound === 1 && turn === 0 && combat.startCombat) {
      if (await beginCombat(combat, () => mark())) return result;
    } else if (round >= 1 && queue.length > 0 && !reflagged) {
      // Counted from the combatant whose turn it was, or the next one: the index
      // Foundry holds was cleared above, or names another since the initiatives.
      const held =
        queue
          .map((id) => turns.findIndex((c) => docId(c) === id))
          .find((index) => index >= 0) ?? turn;
      const to: [number, number] = [toRound, turn];
      const ahead = turnsBetween(combat, [round, held], to);
      const counted = (from: [number, number]) =>
        ahead >= 1 && ahead <= turns.length
          ? appTurnsBetween(turns, from, to)
          : ahead;
      const steps = counted([round, held]);
      if (ahead !== 0 && combat.turn !== held)
        await combat.update({ turn: held }, { turnEvents: false });
      // A whole round at most: after a longer absence the turn is only set. So
      // is one the app cannot number (`mark`), or of a Combat put aside.
      if (
        ahead >= 1 &&
        ahead <= turns.length &&
        (steps === 1 || req.sequence - steps >= landed) &&
        combat.active &&
        combat.nextTurn
      ) {
        const target = docId(turns[turn]);
        const end = await playTurns(combat, toRound, target, (r, t, left) =>
          mark({ round: r, turn: t, left: left && counted([r, t]) }),
        );
        if (end === "arrived") return result;
        // The Gamemaster's own move stands: the app reads that it differs.
        if (end === "taken") {
          toRound = combat.round ?? toRound;
          turn = combat.turn ?? turn;
        }
      } else if (ahead < 0) {
        quietly = turnMoveOptions(combat, toRound, turn);
      }
    }
  }
  // Foundry holds one active Combat (its turn sounds, the first its tracker opens
  // on). One this lane created took that from the one it now writes, then was deleted.
  const isNoneActive = !contentsOf(gameCombats()).some((c) => c.active);
  // `turnEvents: false`: the app already ran its own turn effects.
  await combat.update(
    {
      ...(isNoneActive && { active: true }),
      round: toRound,
      turn,
      ...mark(),
    },
    quietly,
  );
  return result;
}
