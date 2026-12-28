import { MODULE_ID } from "../constants.js";
import {
  foundryGame,
  type ActorLike,
  type Dict,
  type TokenLike,
} from "../foundry/runtime.js";
import { RpcError, type RpcErrorCode } from "../rpc/errors.js";
import type { Procedure } from "../rpc/registry.js";
import { stampedAtBirth } from "./cardBirth.js";
import {
  cardAuthor,
  laneFlags,
  messages,
  runOnce,
  stampedCard,
  visibilityOf,
  type CardMessage,
  type CardVisibility,
} from "./chatCards.js";
import {
  attackResult,
  born,
  damageResult,
  messageFor,
  supportsDnd5eAttackV1Runtime,
  type Dnd5eAttackResultV1,
  type Dnd5eDamageResultV1,
} from "./dnd5eAttack.js";
import { aimingAt, combatantOf } from "./fighters.js";
import { oneAtATime } from "./knightRollLane.js";
import {
  DND5E_RESOURCES_REQUIREMENT,
  actorCollection,
  assertLaneAuthority,
  bindingId,
  contentsOf,
  docId,
  documentId,
  identifier,
  invalid,
  oneOf,
  record,
  uuid,
} from "./upsertShared.js";

/**
 * `dnd5e.hero.v1`: a Fifth Edition character's own actions, rolled and carded
 * by dnd5e in the responder Gamemaster's browser, in the combat or out of it:
 * an attack, its damage or healing, a spell cast (dnd5e spends the slot and
 * starts the concentration), and the refund of a cast. The cards are the
 * table's (`visibility: "gm"` whispers them), no window opens, and the
 * Gamemaster's targets are left as they were.
 *
 * One card by `eventId`; the stamped lane names the Actor and the kind, so a
 * request only ever finds, replays or follows its own Actor's cards.
 *
 * Source-derived (dnd5e 6.0.6, `dnd5e.mjs`): `AttackActivity#rollAttack`
 * (l. 21483) and `rollDamage` (l. 18274), `HealActivity#rollDamage` (l. 37073),
 * `Activity#use` (l. 17628) with `subsequentActions: false` so it rolls nothing
 * by itself and `create: false` so it places no template or summons
 * (`_prepareUsageConfig`, l. 17862), `Activity#refund` (l. 17802, the card's
 * own « refund » button, l. 18529), `Item5e#scaledClone` (l. 35309),
 * `requiresSpellSlot` (l. 20229), `WeaponData#attackModes` (l. 90651),
 * `ammunitionOptions` (l. 90624), `SpellData#canPrepare` (l. 34033), the save
 * of a `SaveActivity` (`save.ability`, `save.dc.value`, l. 37898).
 */

export const PROCEDURE = "dnd5e.hero.v1";
/** How long a player may take back their own cast; the Gamemaster has no limit. */
export const PLAYER_CANCEL_MS = 120_000;

const KINDS = ["attack", "damage", "cast", "cancel"] as const;
const ORIGINS = ["app", "player"] as const;
const MODES = ["normal", "advantage", "disadvantage"] as const;
const VISIBILITIES = ["public", "gm"] as const;
const SLOTS = /^(spell[1-9]|pact)$/;
const ATTACK_MODE = /^[A-Za-z-]{1,32}$/;

const BASE = ["eventId", "origin", "actorId", "kind"] as const;
const KEYS = {
  attack: [
    "itemId",
    "activityId",
    "mode",
    "attackMode",
    "ammunitionId",
    "target",
    "sourceEventId",
    "visibility",
  ],
  damage: ["sourceEventId", "activityId"],
  cast: ["itemId", "activityId", "slot", "target", "visibility"],
  cancel: ["sourceEventId"],
} as const;

export interface Dnd5eHeroV1 {
  eventId: string;
  origin: (typeof ORIGINS)[number];
  actorId: string;
  kind: (typeof KINDS)[number];
  itemId?: string;
  activityId?: string;
  mode?: (typeof MODES)[number];
  attackMode?: string;
  ammunitionId?: string;
  slot?: string;
  target?: string;
  sourceEventId?: string;
  visibility?: (typeof VISIBILITIES)[number];
}

export interface Dnd5eCastResultV1 {
  messageId: string;
  alreadyRolled: boolean;
  kind: "cast";
  activityId: string;
  /** The slot dnd5e spent (`spell3`, `pact`), or null. */
  slot: string | null;
  /** The level the spell is cast at: 0 for a cantrip. */
  level: number;
  ritual: boolean;
  concentration: boolean;
  /** What may follow this card, each null without it. */
  attack: { activityId: string } | null;
  save: { activityId: string; abilities: string[]; dc: number | null } | null;
  damage: { activityId: string; healing: boolean } | null;
}

export interface Dnd5eCancelResultV1 {
  /** The cast's own card, which stays. */
  messageId: string;
  alreadyRolled: boolean;
  kind: "cancel";
  /** The slot given back, or null. */
  slot: string | null;
}

export type Dnd5eHeroResultV1 =
  | Dnd5eAttackResultV1
  | Dnd5eDamageResultV1
  | Dnd5eCastResultV1
  | Dnd5eCancelResultV1;

// ------------------------------------------------------------- validation

export function validateDnd5eHeroV1(payload: unknown): Dnd5eHeroV1 {
  const kind = oneOf((payload as Dict | null)?.kind, "kind", KINDS);
  const p = record(payload, "payload", [...BASE, ...KEYS[kind]]);
  const req: Dnd5eHeroV1 = {
    eventId: identifier(p.eventId, "eventId", uuid),
    origin: oneOf(p.origin, "origin", ORIGINS),
    actorId: identifier(p.actorId, "actorId", documentId),
    kind,
  };
  const optional = (key: string, pattern: RegExp) =>
    p[key] === undefined ? undefined : identifier(p[key], key, pattern);
  const activityId = optional("activityId", documentId);
  if (activityId) req.activityId = activityId;
  if (kind === "damage" || kind === "cancel" || p.sourceEventId !== undefined) {
    req.sourceEventId = identifier(p.sourceEventId, "sourceEventId", uuid);
    if (req.sourceEventId === req.eventId)
      invalid("eventId must differ from sourceEventId");
  }
  if (kind === "attack" || kind === "cast") {
    req.itemId = identifier(p.itemId, "itemId", documentId);
    req.visibility = oneOf(p.visibility, "visibility", VISIBILITIES);
    const target = optional("target", bindingId);
    if (target) req.target = target;
  }
  if (kind === "attack") {
    req.mode = oneOf(p.mode, "mode", MODES);
    const attackMode = optional("attackMode", ATTACK_MODE);
    if (attackMode) req.attackMode = attackMode;
    const ammunitionId = optional("ammunitionId", documentId);
    if (ammunitionId) req.ammunitionId = ammunitionId;
  }
  if (kind === "cast") {
    const slot = optional("slot", SLOTS);
    if (slot) req.slot = slot;
  }
  return req;
}

// ------------------------------------------------------- structural views

/** dnd5e's `Activity`, the members this lane calls. */
interface Activity {
  id: string;
  type?: string;
  canUse?: boolean;
  requiresSpellSlot?: boolean;
  consumption?: { spellSlot?: boolean };
  damage?: { parts?: unknown[] };
  save?: { ability?: Iterable<string>; dc?: { value?: number } };
  rollAttack(config: Dict, dialog: Dict, message: Dict): Promise<unknown>;
  rollDamage(config: Dict, dialog: Dict, message: Dict): Promise<unknown>;
  use(usage: Dict, dialog: Dict, message: Dict): Promise<unknown>;
  refund(deltas: unknown): Promise<unknown>;
}

interface Item {
  id?: string;
  type?: string;
  flags?: Dict;
  system?: {
    level?: number;
    prepared?: number | boolean;
    canPrepare?: boolean;
    properties?: { has(p: string): boolean };
    activities?: unknown;
    attackModes?: { value?: string }[];
    ammunitionOptions?: { value: string; disabled?: boolean }[];
  };
  scaledClone?(scaling: number): Item;
}

interface HeroActor extends ActorLike {
  system?: Dict;
  endConcentration?(effect: unknown): Promise<unknown>;
}

interface Card extends CardMessage {
  timestamp?: number;
  update?(changes: Dict): Promise<unknown>;
  system?: {
    targets?: { ac?: unknown }[];
    ability?: unknown;
    mode?: unknown;
    ammunitionItem?: unknown;
    deltas?: { actor?: { keyPath?: string; delta?: number }[] } | null;
    concentration?: unknown;
  };
}

/** The stamp of a card of this lane. */
interface Stamp extends Dict {
  itemId: string;
  activityId: string;
  scaling: number;
  target?: string;
  visibility: CardVisibility;
  cancelled?: boolean;
  followupOf?: string;
  result: Dnd5eHeroResultV1;
}

const refused = (why: string) =>
  new RpcError("roll_refused", `${PROCEDURE}: ${why}`);

const no = (code: RpcErrorCode, why: string): never => {
  throw new RpcError(code, `${PROCEDURE}: ${why}`);
};

const laneOf = (actorId: string, kind: string) =>
  `dnd5e.hero:${actorId}:${kind}`;

// ---------------------------------------------------------------- lookups

function hero(req: Dnd5eHeroV1): HeroActor {
  const actor = actorCollection().get(req.actorId) as HeroActor | undefined;
  if (!actor) return no("actor_not_found", "no such Actor");
  if (actor.type !== "character")
    no("unsupported_runtime", "a creature goes by dnd5e.attack.v1");
  return actor;
}

function itemOf(actor: ActorLike, id: string): Item {
  const item = (contentsOf(actor.items) as Item[]).find((i) => docId(i) === id);
  return item ?? no("item_not_found", "the character has no such Item");
}

const activitiesOf = (item: Item): Activity[] =>
  contentsOf(item.system?.activities as never) as unknown as Activity[];

/** The activity the request names, else the first one that `fits`. */
function activityOf(
  item: Item,
  id: string | undefined,
  fits: (a: Activity) => boolean,
): Activity {
  const found = activitiesOf(item).find(
    (a) => (id === undefined || docId(a) === id) && fits(a),
  );
  return found ?? no("activity_not_found", "the Item has no such activity");
}

const isAttack = (a: Activity) =>
  a.type === "attack" && typeof a.rollAttack === "function";

/** An activity with a damage or a healing roll. */
const isDamaging = (a: Activity) =>
  typeof a.rollDamage === "function" &&
  (a.type === "heal" || (a.damage?.parts?.length ?? 0) > 0);

const needsSlot = (item: Item, a: Activity) =>
  a.requiresSpellSlot === true &&
  a.consumption?.spellSlot !== false &&
  !(item.flags?.dnd5e as Dict | undefined)?.cachedFor;

/** The card of this very Actor that `sourceEventId` names, with its stamp. */
function sourceCard(
  actorId: string,
  eventId: string,
  kinds: ("attack" | "cast")[],
): { card: Card; stamp: Stamp; kind: "attack" | "cast" } {
  for (const kind of kinds) {
    const card = stampedCard(eventId, laneOf(actorId, kind)) as
      Card | undefined;
    if (card) return { card, stamp: laneFlags(card) as unknown as Stamp, kind };
  }
  return no("source_not_found", "no card of that character carries it");
}

/** The combatant the request aims at. A player never aims at a hidden one:
 * nothing of it is judged or written. */
function targetToken(req: {
  origin: string;
  target?: string;
}): TokenLike | undefined {
  if (!req.target) return undefined;
  const combatant = combatantOf(req.target);
  const token = combatant?.token as (TokenLike & { hidden?: boolean }) | null;
  if (req.origin === "player" && (combatant?.hidden || token?.hidden))
    return undefined;
  return token ?? undefined;
}

/** The item as it was cast, at its level. */
const atScale = (item: Item, scaling: number): Item =>
  scaling > 0 && item.scaledClone ? item.scaledClone(scaling) : item;

/** The card's author and readers. */
function cardChanges(
  actor: ActorLike,
  origin: string,
  visibility: CardVisibility,
): Dict {
  const author = cardAuthor(actor, visibility, origin === "player");
  const authorId = author?.id ?? foundryGame()?.user?.id ?? "";
  return {
    ...(author?.id && { author: author.id }),
    ...visibilityOf(visibility, authorId),
  };
}

// ------------------------------------------------------------------ rolls

async function attack(req: Dnd5eHeroV1): Promise<Dnd5eAttackResultV1> {
  const actor = hero(req);
  const item = itemOf(actor, req.itemId!);
  let scaling = 0;
  if (req.sourceEventId) {
    const { stamp } = sourceCard(req.actorId, req.sourceEventId, ["cast"]);
    if (stamp.itemId !== req.itemId)
      no("source_not_found", "that cast is of another spell");
    if (stamp.cancelled) no("cast_cancelled", "that cast was taken back");
    scaling = stamp.scaling;
  }
  const scaled = atScale(item, scaling);
  const activity = activityOf(scaled, req.activityId, isAttack);
  if (!req.sourceEventId && needsSlot(item, activity))
    no("cast_required", "cast the spell first: its attack follows the cast");
  if (
    req.attackMode &&
    !item.system?.attackModes?.some((m) => m.value === req.attackMode)
  )
    no("attack_mode_not_available", "this weapon is not used that way");
  if (
    req.ammunitionId &&
    !item.system?.ammunitionOptions?.some(
      (a) => a.value === req.ammunitionId && !a.disabled,
    )
  )
    no("ammunition_not_available", "no such ammunition is left for it");
  const token = targetToken(req);
  return stampedAtBirth<Dnd5eAttackResultV1>(
    born(req.eventId),
    (doc, messageId) => ({
      stamp: {
        eventId: req.eventId,
        origin: req.origin,
        lane: laneOf(req.actorId, "attack"),
        itemId: req.itemId,
        activityId: docId(activity),
        scaling,
        visibility: req.visibility,
        ...(req.sourceEventId && { castOf: req.sourceEventId }),
        ...(token && { target: req.target }),
        result: attackResult(doc as never, messageId),
      },
      changes: cardChanges(actor, req.origin, req.visibility!),
    }),
    () =>
      aimingAt(token, () =>
        activity.rollAttack(
          {
            advantage: req.mode === "advantage",
            disadvantage: req.mode === "disadvantage",
            ...(req.attackMode && { attackMode: req.attackMode }),
            ...(req.ammunitionId && { ammunition: req.ammunitionId }),
          },
          { configure: false },
          messageFor(req.eventId),
        ),
      ),
    refused,
    () => refused("dnd5e did not roll"),
  );
}

/** The damage or healing that follows an attack (one card for one attack, its
 * critical taken) or a cast (rolled again for a spell that lasts). */
async function damage(req: Dnd5eHeroV1): Promise<Dnd5eDamageResultV1> {
  const actor = hero(req);
  const { card, stamp, kind } = sourceCard(req.actorId, req.sourceEventId!, [
    "attack",
    "cast",
  ]);
  const lane = laneOf(req.actorId, "damage");
  if (kind === "attack") {
    const previous = messages().find((m) => {
      const flags = laneFlags(m);
      return flags?.lane === lane && flags.followupOf === req.sourceEventId;
    });
    if (previous)
      return {
        ...(laneFlags(previous)!.result as Dnd5eDamageResultV1),
        alreadyRolled: true,
      };
  }
  if (stamp.cancelled) no("cast_cancelled", "that cast was taken back");
  const item = atScale(itemOf(actor, stamp.itemId), stamp.scaling);
  // The attack's own activity; after a cast, the one named, else the cast one
  // if it deals damage, else the spell's first that does.
  const own = activitiesOf(item).find(
    (x) => docId(x) === stamp.activityId && isDamaging(x),
  );
  const activity =
    own && (kind === "attack" || req.activityId === undefined)
      ? own
      : activityOf(
          item,
          kind === "attack" ? stamp.activityId : req.activityId,
          isDamaging,
        );
  const isCritical =
    kind === "attack" && (stamp.result as Dnd5eAttackResultV1).critical;
  const token = stamp.target ? combatantOf(stamp.target)?.token : undefined;
  return stampedAtBirth<Dnd5eDamageResultV1>(
    born(req.eventId),
    (doc, messageId) => ({
      stamp: {
        eventId: req.eventId,
        origin: req.origin,
        lane,
        followupOf: req.sourceEventId,
        result: damageResult(doc.rolls ?? [], messageId, isCritical),
      },
      changes: cardChanges(actor, req.origin, stamp.visibility),
    }),
    () =>
      aimingAt(token, () =>
        // What the card's own button passes (`AttackActivity.#rollDamage`).
        activity.rollDamage(
          kind === "attack"
            ? {
                ability: card.system?.ability,
                ammunition: card.system?.ammunitionItem,
                attackMode: card.system?.mode,
                isCritical,
              }
            : {},
          { configure: false },
          messageFor(req.eventId),
        ),
      ),
    refused,
    () => refused("nothing deals damage here"),
  );
}

/** What the app may do after the card of a cast. */
function follows(
  item: Item,
): Pick<Dnd5eCastResultV1, "attack" | "save" | "damage"> {
  const all = activitiesOf(item);
  const attackActivity = all.find(isAttack);
  const saving = all.find((a) => a.type === "save");
  const harming = all.find(isDamaging);
  const dc = saving?.save?.dc?.value;
  return {
    attack: attackActivity ? { activityId: docId(attackActivity) } : null,
    save: saving
      ? {
          activityId: docId(saving),
          abilities: [...(saving.save?.ability ?? [])],
          dc: Number.isSafeInteger(dc) ? dc! : null,
        }
      : null,
    damage: harming
      ? { activityId: docId(harming), healing: harming.type === "heal" }
      : null,
  };
}

async function cast(req: Dnd5eHeroV1): Promise<Dnd5eCastResultV1> {
  const actor = hero(req);
  const item = itemOf(actor, req.itemId!);
  if (item.type !== "spell") no("item_not_found", "that Item is not a spell");
  const activity = activityOf(
    item,
    req.activityId,
    // A transformation asks which form in a window of its own.
    (a) => typeof a.use === "function" && a.type !== "transform",
  );
  if (activity.canUse === false) refused("the spell cannot be used now");
  const level = item.system?.level ?? 0;
  const needs = needsSlot(item, activity);
  const ritual =
    needs && !req.slot && item.system?.properties?.has("ritual") === true;
  if (needs && !req.slot && !ritual) no("slot_required", "name a spell slot");
  if (!needs && req.slot) no("slot_not_allowed", "this spell takes no slot");
  if (level > 0 && item.system?.canPrepare && !item.system.prepared && !ritual)
    no("spell_not_prepared", "the spell is not prepared");
  let castLevel = level;
  if (req.slot) {
    const slot = (actor.system?.spells as Dict | undefined)?.[req.slot] as
      { value?: number; level?: number } | undefined;
    if (!slot || !((slot.value ?? 0) > 0))
      no("no_slot_left", "no slot of that kind is left");
    if ((slot!.level ?? 0) < level)
      no("slot_too_low", "that slot is below the spell's level");
    castLevel = slot!.level!;
  }
  const token = targetToken(req);
  const scaling = castLevel - level;
  return stampedAtBirth<Dnd5eCastResultV1>(
    born(req.eventId),
    (doc, messageId) => ({
      stamp: {
        eventId: req.eventId,
        origin: req.origin,
        lane: laneOf(req.actorId, "cast"),
        itemId: req.itemId,
        activityId: docId(activity),
        scaling,
        visibility: req.visibility,
        ...(token && { target: req.target }),
        result: {
          messageId,
          alreadyRolled: false,
          kind: "cast",
          activityId: docId(activity),
          slot: req.slot ?? null,
          level: castLevel,
          ritual,
          concentration: !!(doc as Card).system?.concentration,
          ...follows(item),
        },
      },
      changes: cardChanges(actor, req.origin, req.visibility!),
    }),
    () =>
      aimingAt(token, () =>
        activity.use(
          {
            subsequentActions: false,
            create: false,
            ...(req.slot && { spell: { slot: req.slot } }),
            ...(ritual && { consume: { spellSlot: false } }),
          },
          { configure: false },
          messageFor(req.eventId),
        ),
      ),
    refused,
    () => refused("dnd5e did not cast it"),
  );
}

/** dnd5e's own « refund » on the cast's card: what it spent comes back and the
 * concentration it began ends. The concentration it replaced does not. */
async function cancel(req: Dnd5eHeroV1): Promise<Dnd5eCancelResultV1> {
  const actor = hero(req);
  const { card, stamp } = sourceCard(req.actorId, req.sourceEventId!, ["cast"]);
  const slot = (stamp.result as Dnd5eCastResultV1).slot;
  const result = {
    messageId: card.id ?? "",
    alreadyRolled: false,
    kind: "cancel" as const,
    slot,
  };
  if (stamp.cancelled) return { ...result, alreadyRolled: true };
  const used = messages().some((m) => {
    const flags = laneFlags(m);
    return [flags?.followupOf, flags?.castOf].includes(req.sourceEventId);
  });
  if (used) no("already_used", "the spell's roll is on the table");
  if (
    req.origin === "player" &&
    Date.now() - (card.timestamp ?? 0) > PLAYER_CANCEL_MS
  )
    no("too_late", "only the Gamemaster can take it back now");
  const item = itemOf(actor, stamp.itemId);
  const activity = activityOf(item, stamp.activityId, () => true);
  if (card.system?.deltas) {
    await activity.refund(card.system.deltas);
    await card.update?.({ "system.deltas": null });
  }
  if (card.system?.concentration)
    await actor.endConcentration?.(card.system.concentration);
  await card.setFlag?.(MODULE_ID, "cancelled", true);
  return result;
}

const RUN = { attack, damage, cast, cancel };

export const dnd5eHeroV1: Procedure = (payload) => {
  const req = validateDnd5eHeroV1(payload);
  assertLaneAuthority(
    PROCEDURE,
    supportsDnd5eAttackV1Runtime,
    DND5E_RESOURCES_REQUIREMENT,
  );
  return runOnce<Dnd5eHeroResultV1>(
    laneOf(req.actorId, req.kind),
    req.eventId,
    (r) => ({ ...r, alreadyRolled: true }),
    // One at a time: dnd5e reads who is aimed at from the Gamemaster's own
    // targets, and spends the character's slots.
    () => oneAtATime<Dnd5eHeroResultV1>(() => RUN[req.kind](req)),
  );
};
