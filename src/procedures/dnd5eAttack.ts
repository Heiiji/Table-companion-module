import { MODULE_ID } from "../constants.js";
import {
  foundryGame,
  gameModules,
  type ActorLike,
  type CombatantLike,
  type Dict,
  type TokenLike,
} from "../foundry/runtime.js";
import { RpcError } from "../rpc/errors.js";
import type { Procedure } from "../rpc/registry.js";
import { stampedAtBirth } from "./cardBirth.js";
import {
  laneFlags,
  messages,
  runOnce,
  stampedCard,
  visibilityOf,
  type CardMessage,
} from "./chatCards.js";
import { combatantOf, fighterOf } from "./fighters.js";
import { oneAtATime } from "./knightRollLane.js";
import {
  DND5E_RESOURCES_REQUIREMENT,
  assertLaneAuthority,
  bindingId,
  contentsOf,
  docId,
  documentId,
  identifier,
  invalid,
  oneOf,
  record,
  supportsDnd5eResourcesV1Runtime,
  text,
  uuid,
} from "./upsertShared.js";

/**
 * `dnd5e.attack.v1`: a creature's attack in a combat, then its damage, rolled
 * by dnd5e itself in the responder Gamemaster's browser, from the combatant's
 * own token. dnd5e posts its own cards and consumes the ammunition of the
 * attack, as for a click; no window opens. The cards are for the Gamemasters
 * alone: a creature's total is not the players' to read.
 *
 * Idempotent by `eventId`, and one damage card for one attack.
 *
 * Source-derived (dnd5e 6.0.6): `AttackActivity#rollAttack(config, dialog,
 * message)` and `rollDamage`, `dialog.configure: false` in `buildConfigure`,
 * `message.data` laid on the card by `buildPost`, and the verdict of
 * `AttackMessageData#evaluatedTargets`.
 */

export const PROCEDURE = "dnd5e.attack.v1";
export const ATTACK_LANE = "dnd5e.attack";
export const DAMAGE_LANE = "dnd5e.damage";

const MODES = ["normal", "advantage", "disadvantage"] as const;
const MAX_ATTACK_NAME = 120;

interface AttackRequest {
  eventId: string;
  actorId: string;
  combatant: string;
  kind: "attack";
  target?: string;
  /** The weapon or action: by its Foundry Item, else by its name, as Foundry
   * shows it or as it was before a translation. */
  attack: { itemId?: string; name: string };
  mode: (typeof MODES)[number];
}

interface DamageRequest {
  eventId: string;
  actorId: string;
  combatant: string;
  kind: "damage";
  /** The attack it follows, whose critical it takes. */
  sourceEventId: string;
}

export type Dnd5eAttackV1 = AttackRequest | DamageRequest;

export interface Dnd5eAttackResultV1 {
  messageId: string;
  alreadyRolled: boolean;
  kind: "attack";
  faces: number[];
  kept: number;
  modifier: number;
  total: number;
  critical: boolean;
  fumble: boolean;
  /** Against the target's armor class; both null without one. */
  hit: boolean | null;
  targetAc: number | null;
}

export interface Dnd5eDamageResultV1 {
  messageId: string;
  alreadyRolled: boolean;
  kind: "damage";
  critical: boolean;
  total: number;
  parts: {
    /** dnd5e's damage type (« slashing »), or null. */
    type: string | null;
    formula: string;
    total: number;
    dice: { faces: number; results: number[] }[];
  }[];
}

// ------------------------------------------------------------- validation

const COMMON = ["eventId", "actorId", "combatant", "kind"] as const;

export function validateDnd5eAttackV1(payload: unknown): Dnd5eAttackV1 {
  const kind = oneOf((payload as Dict | null)?.kind, "kind", [
    "attack",
    "damage",
  ] as const);
  const p = record(
    payload,
    "payload",
    kind === "attack"
      ? [...COMMON, "target", "attack", "mode"]
      : [...COMMON, "sourceEventId"],
  );
  const common = {
    eventId: identifier(p.eventId, "eventId", uuid),
    actorId: identifier(p.actorId, "actorId", documentId),
    combatant: identifier(p.combatant, "combatant", bindingId),
  };
  if (kind === "damage") {
    const sourceEventId = identifier(p.sourceEventId, "sourceEventId", uuid);
    if (sourceEventId === common.eventId)
      invalid("eventId must differ from sourceEventId");
    return { ...common, kind, sourceEventId };
  }
  const attack = record(p.attack, "attack", ["itemId", "name"]);
  return {
    ...common,
    kind,
    ...(p.target !== undefined && {
      target: identifier(p.target, "target", bindingId),
    }),
    attack: {
      ...(attack.itemId !== undefined && {
        itemId: identifier(attack.itemId, "attack.itemId", documentId),
      }),
      name: text(attack.name, "attack.name", MAX_ATTACK_NAME, true),
    },
    mode: oneOf(p.mode, "mode", MODES),
  };
}

// ------------------------------------------------------- structural views

interface Die {
  faces?: number;
  results?: { result: number; active?: boolean; discarded?: boolean }[];
}

interface Dnd5eRoll {
  formula?: string;
  total?: number;
  dice?: Die[];
  options?: { type?: unknown };
  isCritical?: boolean;
  isFumble?: boolean;
}

/** dnd5e's `AttackActivity`. */
interface AttackActivity {
  id?: string;
  type?: string;
  rollAttack(config: Dict, dialog: Dict, message: Dict): Promise<unknown>;
  rollDamage(config: Dict, dialog: Dict, message: Dict): Promise<unknown>;
}

interface AttackCard extends CardMessage {
  system?: {
    targets?: { ac?: unknown }[];
    ability?: unknown;
    mode?: unknown;
    ammunitionItem?: unknown;
  };
}

type Item = { id?: string; name?: string; system?: Dict; flags?: Dict };

// ---------------------------------------------------------------- runtime

/** Midi-QOL rolls attacks its own way: the app keeps its own dice there. */
export function midiRollsAttacks(): boolean {
  return gameModules()?.get("midi-qol")?.active === true;
}

export function supportsDnd5eAttackV1Runtime(): boolean {
  return supportsDnd5eResourcesV1Runtime() && !midiRollsAttacks();
}

const refused = (why: string) =>
  new RpcError("roll_refused", `${PROCEDURE}: ${why}`);

/** « Lame d'os » and « lame-dos » are one name. */
const folded = (v: unknown): string =>
  typeof v === "string"
    ? v
        .normalize("NFKD")
        .replace(/[^\p{L}\p{N}]+/gu, "")
        .toLowerCase()
    : "";

const attackOf = (item: Item): AttackActivity | undefined =>
  (
    contentsOf(item.system?.activities as never) as unknown as AttackActivity[]
  ).find((a) => a.type === "attack" && typeof a.rollAttack === "function");

/** The one attack of the creature the app names: never a guess. */
function namedAttack(
  actor: ActorLike,
  { itemId, name }: AttackRequest["attack"],
): { item: Item; activity: AttackActivity } {
  const items = (contentsOf(actor.items) as Item[]).filter(attackOf);
  const wanted = folded(name);
  const named = items.filter((item) =>
    [
      item.name,
      item.system?.identifier,
      (item.flags?.babele as Dict | undefined)?.originalName,
    ].some((n) => wanted && folded(n) === wanted),
  );
  const item =
    items.find((i) => itemId !== undefined && docId(i) === itemId) ??
    (named.length === 1 ? named[0] : undefined);
  if (!item)
    throw new RpcError(
      "attack_not_found",
      `${PROCEDURE}: the creature has no single attack of that name`,
    );
  return { item, activity: attackOf(item)! };
}

/** dnd5e reads who is aimed at from the Gamemaster's own targets: lends it the
 * app's for the call, or nobody, and puts theirs back. */
async function aimingAt<T>(
  token: TokenLike | null | undefined,
  roll: () => Promise<T>,
): Promise<T> {
  const user = foundryGame()?.user as { targets?: unknown } | undefined;
  if (!user) return roll();
  const held = user.targets;
  user.targets = new Set(token ? [{ document: token }] : []);
  try {
    return await roll();
  } finally {
    user.targets = held;
  }
}

/** The changes every card of this lane takes: the Gamemasters alone read it. */
const forGamemasters = () =>
  visibilityOf("gm", foundryGame()?.user?.id ?? "") as Dict;

/** The card this lane's own call is making, by the event laid in its data. */
const born = (eventId: string) => (doc: CardMessage) =>
  laneFlags(doc)?.eventId === eventId;

const messageFor = (eventId: string): Dict => ({
  data: { flags: { [MODULE_ID]: { eventId } } },
});

function creature(req: Dnd5eAttackV1): {
  combatant: CombatantLike;
  actor: ActorLike;
} {
  const fighter = fighterOf(PROCEDURE, req.combatant, req.actorId);
  if (fighter.actor.type === "character")
    throw new RpcError(
      "unsupported_runtime",
      `${PROCEDURE}: a character rolls its own attacks`,
    );
  return fighter;
}

// ---------------------------------------------------------------- results

const activeResults = (die: Die): number[] =>
  (die.results ?? [])
    .filter((r) => r.active !== false && !r.discarded)
    .map((r) => r.result);

export function attackResult(
  card: AttackCard,
  messageId: string,
): Dnd5eAttackResultV1 {
  const roll = (card.rolls?.[0] ?? {}) as Dnd5eRoll;
  const d20 = roll.dice?.find((d) => d.faces === 20);
  const faces = (d20?.results ?? []).map((r) => r.result);
  const kept = d20 && activeResults(d20)[0];
  const { total } = roll;
  if (kept === undefined || !Number.isSafeInteger(total))
    throw refused("the roll has no single kept d20");
  const critical = roll.isCritical === true;
  const fumble = roll.isFumble === true;
  const ac = card.system?.targets?.[0]?.ac;
  const targetAc = Number.isSafeInteger(ac) ? (ac as number) : null;
  return {
    messageId,
    alreadyRolled: false,
    kind: "attack",
    faces,
    kept,
    modifier: total! - kept,
    total: total!,
    critical,
    fumble,
    hit: targetAc === null ? null : critical || (!fumble && total! >= targetAc),
    targetAc,
  };
}

export function damageResult(
  rolls: unknown[],
  messageId: string,
  critical: boolean,
): Dnd5eDamageResultV1 {
  const parts = (rolls as Dnd5eRoll[]).map((roll) => {
    if (!Number.isFinite(roll.total) || typeof roll.formula !== "string")
      throw refused("a damage roll has no total");
    const type = roll.options?.type;
    return {
      type: typeof type === "string" && type ? type : null,
      formula: roll.formula.slice(0, 200),
      total: Math.max(0, Math.floor(roll.total!)),
      dice: (roll.dice ?? []).map((die) => ({
        faces: die.faces ?? 0,
        results: activeResults(die),
      })),
    };
  });
  if (parts.length === 0) throw refused("the attack deals no damage");
  return {
    messageId,
    alreadyRolled: false,
    kind: "damage",
    critical,
    total: parts.reduce((sum, part) => sum + part.total, 0),
    parts,
  };
}

// ------------------------------------------------------------------ rolls

async function attack(req: AttackRequest): Promise<Dnd5eAttackResultV1> {
  const { actor } = creature(req);
  const { item, activity } = namedAttack(actor, req.attack);
  const token = req.target ? combatantOf(req.target)?.token : undefined;
  return stampedAtBirth<Dnd5eAttackResultV1>(
    born(req.eventId),
    (doc, messageId) => ({
      stamp: {
        eventId: req.eventId,
        origin: "app",
        lane: ATTACK_LANE,
        combatant: req.combatant,
        ...(req.target && { target: req.target }),
        itemId: docId(item),
        result: attackResult(doc as AttackCard, messageId),
      },
      changes: forGamemasters(),
    }),
    () =>
      aimingAt(token, () =>
        activity.rollAttack(
          {
            advantage: req.mode === "advantage",
            disadvantage: req.mode === "disadvantage",
          },
          { configure: false },
          messageFor(req.eventId),
        ),
      ),
    refused,
    () => refused("dnd5e did not roll"),
  );
}

async function damage(req: DamageRequest): Promise<Dnd5eDamageResultV1> {
  const source = stampedCard(req.sourceEventId, ATTACK_LANE) as
    AttackCard | undefined;
  const stamp = source && laneFlags(source);
  if (!source || stamp?.combatant !== req.combatant)
    throw new RpcError(
      "source_not_found",
      `${PROCEDURE}: no attack of that creature carries sourceEventId`,
    );
  const previous = messages().find((m) => {
    const flags = laneFlags(m);
    return (
      flags?.lane === DAMAGE_LANE && flags.followupOf === req.sourceEventId
    );
  });
  if (previous)
    return {
      ...(laneFlags(previous)!.result as Dnd5eDamageResultV1),
      alreadyRolled: true,
    };
  const { actor } = creature(req);
  const item = (contentsOf(actor.items) as Item[]).find(
    (i) => docId(i) === stamp.itemId,
  );
  const activity = item && attackOf(item);
  if (!activity)
    throw new RpcError(
      "attack_not_found",
      `${PROCEDURE}: the creature no longer has that attack`,
    );
  const isCritical = (stamp.result as Dnd5eAttackResultV1).critical;
  const token =
    typeof stamp.target === "string"
      ? combatantOf(stamp.target)?.token
      : undefined;
  return stampedAtBirth<Dnd5eDamageResultV1>(
    born(req.eventId),
    (doc, messageId) => ({
      stamp: {
        eventId: req.eventId,
        origin: "app",
        lane: DAMAGE_LANE,
        followupOf: req.sourceEventId,
        result: damageResult(doc.rolls ?? [], messageId, isCritical),
      },
      changes: forGamemasters(),
    }),
    () =>
      aimingAt(token, () =>
        // What the card's own button passes (`AttackActivity.#rollDamage`).
        activity.rollDamage(
          {
            ability: source.system?.ability,
            ammunition: source.system?.ammunitionItem,
            attackMode: source.system?.mode,
            isCritical,
          },
          { configure: false },
          messageFor(req.eventId),
        ),
      ),
    refused,
    () => refused("the attack deals no damage"),
  );
}

export const dnd5eAttackV1: Procedure = (payload) => {
  const req = validateDnd5eAttackV1(payload);
  assertLaneAuthority(
    PROCEDURE,
    supportsDnd5eAttackV1Runtime,
    DND5E_RESOURCES_REQUIREMENT,
  );
  // One at a time: each call borrows the Gamemaster's targets.
  return runOnce<Dnd5eAttackResultV1 | Dnd5eDamageResultV1>(
    req.kind === "attack" ? ATTACK_LANE : DAMAGE_LANE,
    req.eventId,
    (r) => ({ ...r, alreadyRolled: true }),
    () =>
      oneAtATime<Dnd5eAttackResultV1 | Dnd5eDamageResultV1>(() =>
        req.kind === "attack" ? attack(req) : damage(req),
      ),
  );
};
