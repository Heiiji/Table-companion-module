import { canvasTokens, foundryGame, type Dict } from "../foundry/runtime.js";
import { RpcError } from "../rpc/errors.js";
import type { Procedure } from "../rpc/registry.js";
import { log } from "../util/log.js";
import { waitFor, within } from "../util/wait.js";
import {
  FLAG_KEYS,
  actorCollection,
  assertKnightUpsertAuthority,
  bindingId,
  contentsOf,
  docId,
  documentId,
  flagValue,
  identifier,
  integer,
  invalid,
  list,
  oneOf,
  record,
  supportsKnightActorUpsertV1Runtime,
  text,
  uuid,
  type ActorLike,
} from "./upsertShared.js";
import {
  cardAuthor,
  characterOf,
  players,
  stampedCard,
  visibilityOf,
  type CardMessage,
  type Player,
  type TokenObj,
} from "./chatCards.js";
import { combatantOf, fighterOf } from "./fighters.js";
import {
  CHAT_HOOKS,
  KNIGHT_STAMP_MS,
  armStamp,
  diceOf,
  join,
  oneAtATime,
  replay,
  stampFlags,
  stampResult,
  track,
  type RollState,
} from "./knightRollLane.js";

export { laneFlags, messages, type CardMessage } from "./chatCards.js";
export { facesOf, type RollLike } from "./knightRollLane.js";

/**
 * `knight.attack.v1`: a weapon attack the app started, run by the Knight
 * system's own roller (`game.knight.RollKnight`) in the responder GM's browser,
 * so the native card appears with its targets, per-target verdict and effects
 * and the damage / violence buttons. The app composes the pool (dice, flat
 * successes, characteristics, style); the system supplies the weapon (the Item
 * bound by `entryId`, else the one named by `itemId`), the targets' scores, the dice and the effects. No cost
 * is spent here: the app spends energy and hope itself.
 *
 * Idempotent by `eventId`: a card already stamped with it answers its stored
 * result with `alreadyRolled: true`, and the attack is never rolled twice.
 */

export const PROCEDURE = "knight.attack.v1";
export const ATTACK_LANE = "knight.attack";
/** How long the call waits for the card's Knight flags before answering. */
export const ATTACK_WAIT_MS = 8_000;
/** How long the card is still watched, after an unanswered call, to stamp its
 * result for a later import. */
export const ATTACK_STAMP_MS = KNIGHT_STAMP_MS;

const STYLE_KEY = /^[A-Za-z0-9_-]{1,32}$/;
const PAYLOAD_KEYS = [
  "eventId",
  "origin",
  "actorId",
  "entryId",
  "label",
  "dice",
  "bonus",
  "carac",
  "style",
  "surprise",
  "targetActorIds",
  "visibility",
] as const;
/** Optional: the weapon's Foundry Item id, for a weapon born in Foundry (no
 * `entryId` flag). Sent only to a build advertising `knightAttackItemIdV1`. */
const OPTIONAL_KEYS = [
  "itemId",
  "secondaryEntryId",
  "secondaryItemId",
  "secondaryAttackId",
  "dataStyle",
  "preciseCharacteristic",
  // A creature's attack in a combat (`CAP_KNIGHT_NPC_ATTACK`).
  "combatant",
  "target",
  "weaponName",
  "grip",
] as const;

const ORIGINS = ["app", "player"] as const;
const VISIBILITIES = ["public", "gm", "blind", "self"] as const;
/** The system's own two keys, as a sheet read names its attacks. */
const GRIPS = ["1main", "2main"] as const;
/** Weapon effects whose roll reads the GM's own targets, not the injected ones. */
const READS_USER_TARGETS = ["cadence", "chromeligneslumineuses"];

export interface KnightAttackV1 {
  eventId: string;
  origin: (typeof ORIGINS)[number];
  actorId: string;
  entryId: string;
  itemId?: string;
  secondaryEntryId?: string;
  secondaryItemId?: string;
  secondaryAttackId?: string;
  dataStyle?: { type: "degats" | "violence"; value: number };
  preciseCharacteristic?: string;
  /** The app's key of the combatant that attacks, and of the one it attacks.
   * The world's Actor stays `actorId`; the Gamemasters alone read the card. */
  combatant?: string;
  target?: string;
  /** The combatant's weapon by its name, when neither id finds it. */
  weaponName?: string;
  /** How the combatant holds a weapon made for one or two hands. Without it,
   * the grip its sheet shows. */
  grip?: (typeof GRIPS)[number];
  label: string;
  dice: number;
  bonus: number[];
  carac: string[];
  style: string;
  surprise: boolean;
  targetActorIds: string[];
  visibility: (typeof VISIBILITIES)[number];
}

export type TargetSource = "player" | "app" | "gm" | "none";

export interface KnightAttackTargetV1 {
  tokenId: string;
  actorId: string | null;
  name: string;
  versus: "defense" | "reaction" | null;
  difficulty: number;
  hit: boolean;
  margin: number | null;
  weakPoint: boolean;
  effects: string[];
}

export interface KnightAttackResultV1 {
  messageId: string;
  alreadyRolled: boolean;
  faces: number[];
  exploitFaces: number[] | null;
  successes: number;
  bonus: number;
  total: number;
  rollState: RollState;
  targetSource: TargetSource;
  targets: KnightAttackTargetV1[];
}

// ------------------------------------------------------- structural views

interface TokenLayer {
  get(id: string): TokenObj | undefined;
  placeables?: TokenObj[];
  setTargets?(ids: string[], options?: { mode?: string }): void;
}

interface Weapon {
  options?: { value?: string; active?: boolean }[];
  effets?: { raw?: string[] };
  structurelles?: { raw?: string[] };
  ornementales?: { raw?: string[] };
  distance?: { raw?: string[] };
}

interface RollKnightInstance {
  prepareWpnContact(item: unknown, modules: unknown): Weapon;
  prepareWpnDistance(item: unknown, modules: unknown): Weapon;
  doRoll(updates: Dict): Promise<unknown>;
}

type RollKnightClass = new (actor: unknown, data: Dict) => RollKnightInstance;

interface KnightTarget {
  id?: string;
  name?: string;
  difficulty?: number;
  hit?: boolean;
  marge?: number;
  ptsFaible?: boolean;
  defense?: string;
  effets?: { label?: unknown; hit?: unknown }[];
}

// ------------------------------------------------------------- validation

/** The strict payload: every key but `itemId` required, unknown keys refused. */
export function validateKnightAttackV1(payload: unknown): KnightAttackV1 {
  const p = record(payload, "payload", [...PAYLOAD_KEYS, ...OPTIONAL_KEYS]);
  for (const key of PAYLOAD_KEYS)
    if (!(key in p)) invalid(`payload.${key} is required`);
  if (typeof p.surprise !== "boolean") invalid("surprise must be a boolean");
  const dataStyle =
    "dataStyle" in p
      ? record(p.dataStyle, "dataStyle", ["type", "value"])
      : undefined;
  if (dataStyle && p.style !== "puissant")
    invalid("dataStyle is only accepted for puissant");
  if ("preciseCharacteristic" in p && p.style !== "precis")
    invalid("preciseCharacteristic is only accepted for precis");
  if (
    "secondaryEntryId" in p !== "secondaryAttackId" in p ||
    ("secondaryItemId" in p && !("secondaryEntryId" in p)) ||
    ("secondaryEntryId" in p &&
      (p.style !== "akimbo" || p.secondaryEntryId === p.entryId))
  )
    invalid("Akimbo needs a different second weapon and its attack mode");
  if (
    !("combatant" in p) &&
    ("target" in p || "weaponName" in p || "grip" in p)
  )
    invalid("target, weaponName and grip need a combatant");
  return {
    eventId: identifier(p.eventId, "eventId", uuid),
    origin: oneOf(p.origin, "origin", ORIGINS),
    actorId: identifier(p.actorId, "actorId", documentId),
    entryId: identifier(p.entryId, "entryId", uuid),
    ...("itemId" in p
      ? { itemId: identifier(p.itemId, "itemId", documentId) }
      : {}),
    ...("secondaryEntryId" in p
      ? {
          secondaryEntryId: identifier(
            p.secondaryEntryId,
            "secondaryEntryId",
            uuid,
          ),
          secondaryAttackId: text(
            p.secondaryAttackId,
            "secondaryAttackId",
            120,
            true,
          ),
        }
      : {}),
    ...("secondaryItemId" in p
      ? {
          secondaryItemId: identifier(
            p.secondaryItemId,
            "secondaryItemId",
            documentId,
          ),
        }
      : {}),
    ...(dataStyle
      ? {
          dataStyle: {
            type: oneOf(dataStyle.type, "dataStyle.type", [
              "degats",
              "violence",
            ] as const),
            value: integer(dataStyle.value, "dataStyle.value", 0, 6),
          },
        }
      : {}),
    ...("preciseCharacteristic" in p
      ? {
          preciseCharacteristic: oneOf(
            p.preciseCharacteristic,
            "preciseCharacteristic",
            [
              "masque_dexterite",
              "machine_savoir",
              "bete_instinct",
              "dame_sang_froid",
            ] as const,
          ),
        }
      : {}),
    ...("combatant" in p
      ? { combatant: identifier(p.combatant, "combatant", bindingId) }
      : {}),
    ...("target" in p
      ? { target: identifier(p.target, "target", bindingId) }
      : {}),
    ...("weaponName" in p
      ? { weaponName: text(p.weaponName, "weaponName", 120, true) }
      : {}),
    ...("grip" in p ? { grip: oneOf(p.grip, "grip", GRIPS) } : {}),
    label: text(p.label, "label", 120, true),
    dice: integer(p.dice, "dice", 1, 60),
    bonus: list(p.bonus, "bonus", 10).map((b, i) =>
      integer(b, `bonus[${i}]`, 0, 30),
    ),
    carac: list(p.carac, "carac", 6).map((c, i) =>
      text(c, `carac[${i}]`, 40, true),
    ),
    style: identifier(p.style, "style", STYLE_KEY),
    surprise: p.surprise as boolean,
    targetActorIds: list(p.targetActorIds, "targetActorIds", 20).map((id, i) =>
      identifier(id, `targetActorIds[${i}]`, documentId),
    ),
    visibility: oneOf(p.visibility, "visibility", VISIBILITIES),
  };
}

// ---------------------------------------------------------------- runtime

/** The Knight roller, when it has every member this lane calls. */
export function rollKnightClass(): RollKnightClass | undefined {
  const RollKnight = foundryGame()?.knight?.RollKnight as
    { prototype?: Partial<RollKnightInstance> } | undefined;
  const proto = RollKnight?.prototype;
  return typeof proto?.prepareWpnContact === "function" &&
    typeof proto.prepareWpnDistance === "function" &&
    typeof proto.doRoll === "function"
    ? (RollKnight as unknown as RollKnightClass)
    : undefined;
}

/** Registration gate: the Knight lanes' runtime floor plus the roller. */
export function supportsKnightAttackV1Runtime(): boolean {
  return supportsKnightActorUpsertV1Runtime() && !!rollKnightClass();
}

function tokens(): TokenLayer | undefined {
  return canvasTokens() as TokenLayer | undefined;
}

function cardOf(eventId: string): CardMessage | undefined {
  return stampedCard(eventId, ATTACK_LANE);
}

export function knightFlags(message: CardMessage): Dict | undefined {
  const knight = message.flags?.knight;
  return typeof knight === "object" && knight !== null
    ? (knight as Dict)
    : undefined;
}

function onCanvas(ids: Iterable<string>): string[] {
  const layer = tokens();
  return [...new Set(ids)].filter((id) => !!layer?.get(id));
}

/** The Actor that attacks: the world's, or a combatant's own. A gang does not
 * roll to hit. */
function attacker(req: KnightAttackV1): ActorLike {
  if (req.combatant === undefined) {
    const actor = actorCollection().get(req.actorId);
    if (!actor)
      throw new RpcError("actor_not_found", `${PROCEDURE}: no such Actor`);
    return actor;
  }
  const { actor } = fighterOf(PROCEDURE, req.combatant, req.actorId);
  if (actor.type === "bande" || actor.type === "knight")
    throw new RpcError(
      "unsupported_runtime",
      `${PROCEDURE}: combatant is for a creature that rolls to hit`,
    );
  return actor;
}

/** The one the combatant attacks, if the Gamemaster's canvas shows its token:
 * the system reads its scores there. Never the Gamemaster's own target. */
function combatTarget(key: string | undefined): {
  ids: string[];
  source: TargetSource;
} {
  const tokenId = key === undefined ? undefined : combatantOf(key)?.tokenId;
  const ids = tokenId ? onCanvas([tokenId]) : [];
  return { ids, source: ids.length ? "app" : "none" };
}

/** The first non-empty source wins: the PC's player, the app chip, the GM. */
function resolveTargets(
  actor: ActorLike,
  targetActorIds: string[],
): { ids: string[]; source: TargetSource } {
  const owner = players().find((u) => u.active && characterOf(u) === actor.id);
  const fromPlayer = onCanvas([...(owner?.targets ?? [])].map((t) => t.id));
  if (fromPlayer.length) return { ids: fromPlayer, source: "player" };
  const placeables = tokens()?.placeables ?? [];
  const fromApp = targetActorIds.flatMap((actorId) => {
    const token = placeables.find((t) => t.document?.actorId === actorId);
    return token ? [token.id] : [];
  });
  if (fromApp.length) return { ids: onCanvas(fromApp), source: "app" };
  const fromGm = onCanvas(
    [...((foundryGame()?.user as Player | undefined)?.targets ?? [])].map(
      (t) => t.id,
    ),
  );
  return fromGm.length
    ? { ids: fromGm, source: "gm" }
    : { ids: [], source: "none" };
}

function readsUserTargets(weapon: Weapon): boolean {
  const raw = [
    ...(weapon.effets?.raw ?? []),
    ...(weapon.structurelles?.raw ?? []),
    ...(weapon.ornementales?.raw ?? []),
    ...(weapon.distance?.raw ?? []),
  ];
  return raw.some((e) => READS_USER_TARGETS.includes(e.split(" ")[0] ?? ""));
}

/** Whether the system's `doRoll` treats `name` as active on this weapon: in
 * its effects (base, structural, ornamental), and on unless an option turns it off. */
function effectActive(weapon: Weapon, name: string): boolean {
  const raw = [
    ...(weapon.effets?.raw ?? []),
    ...(weapon.structurelles?.raw ?? []),
    ...(weapon.ornementales?.raw ?? []),
  ];
  if (!raw.some((e) => e.split(" ")[0] === name)) return false;
  const option = weapon.options?.find((o) => o.value === name);
  return !option || option.active === true;
}

/** The single weapon called `name`, whatever its case. */
function onlyNamed<T>(weapons: T[], name: string | undefined): T | undefined {
  const wanted = name?.trim().toLowerCase();
  const named = weapons.filter(
    (w) =>
      wanted && (w as { name?: string }).name?.trim().toLowerCase() === wanted,
  );
  return named.length === 1 ? named[0] : undefined;
}

function gmTargetIds(): string[] {
  return [...((foundryGame()?.user as Player | undefined)?.targets ?? [])].map(
    (t) => t.id,
  );
}

function cardTimeout(): RpcError {
  return new RpcError(
    "attack_card_timeout",
    `${PROCEDURE}: the Knight card did not complete within ${ATTACK_WAIT_MS} ms`,
  );
}

// ---------------------------------------------------------------- results

/** The result of an attack card whose Knight flags have landed. */
export function buildAttackResult(
  message: CardMessage,
  targetSource: TargetSource,
): KnightAttackResultV1 {
  const knight = knightFlags(message) ?? {};
  const content = (Array.isArray(knight.content) ? knight.content : []) as {
    total?: number;
    targets?: KnightTarget[];
  }[];
  const rollData = (knight.rollData ?? {}) as { bonus?: unknown };
  const bonus = (Array.isArray(rollData.bonus) ? rollData.bonus : [])
    .filter((b): b is number => typeof b === "number")
    .reduce((a, b) => a + b, 0);
  // A cadence card rolls once per target: the first is read.
  const { faces, exploitFaces, successes, rollState } = diceOf(message);
  const first = content[0];
  const total =
    typeof first?.total === "number" ? first.total : successes + bonus;
  const localize = (key: string) => foundryGame()?.i18n?.localize(key) ?? key;
  const vsDefense = localize("KNIGHT.JETS.RESULTATS.VsDefense");
  const vsReaction = localize("KNIGHT.JETS.RESULTATS.VsReaction");
  const surprise = knight.surprise === true;
  const layer = tokens();

  const targets = content
    .flatMap((c) => c.targets ?? [])
    .map((t) => {
      const tokenId = String(t.id ?? "");
      const defense = String(t.defense ?? "");
      const hit = t.hit === true;
      return {
        tokenId,
        actorId: layer?.get(tokenId)?.document?.actorId ?? null,
        name: String(t.name ?? ""),
        versus: surprise
          ? null
          : defense.startsWith(vsDefense)
            ? "defense"
            : defense.startsWith(vsReaction)
              ? "reaction"
              : null,
        difficulty: typeof t.difficulty === "number" ? t.difficulty : 0,
        hit,
        margin: hit && typeof t.marge === "number" ? t.marge : null,
        weakPoint: t.ptsFaible === true,
        // Only what landed: Foundry keeps a resisted effect on the line with `hit: false`.
        effects: (t.effets ?? [])
          .filter((e) => e.hit !== false)
          .map((e) => e.label)
          .filter((l): l is string => typeof l === "string"),
      } satisfies KnightAttackTargetV1;
    });

  return {
    messageId: message.id ?? "",
    alreadyRolled: false,
    faces,
    exploitFaces,
    successes,
    bonus,
    total,
    rollState,
    targetSource,
    targets,
  };
}

/** Build and stamp the result once the card's Knight flags are there. */
function stamp(
  message: CardMessage,
  targetSource: TargetSource,
): Promise<KnightAttackResultV1> {
  return stampResult(
    message,
    "attackResult",
    buildAttackResult(message, targetSource),
  );
}

const flagsLanded = (eventId: string) => {
  const card = cardOf(eventId);
  return card && Array.isArray(knightFlags(card)?.content) ? card : null;
};

async function attack(req: KnightAttackV1): Promise<KnightAttackResultV1> {
  assertKnightUpsertAuthority(PROCEDURE);
  const RollKnight = rollKnightClass();
  if (!RollKnight)
    throw new RpcError(
      "knight_api_missing",
      `${PROCEDURE}: game.knight.RollKnight is unavailable`,
    );
  if (cardOf(req.eventId))
    return replay(
      ATTACK_LANE,
      req.eventId,
      "attackResult",
      (card) => Array.isArray(knightFlags(card)?.content),
      // ponytail: a card left unstamped (the GM reloaded mid-attack) is rebuilt
      // without its target source; stamp it under the card's flags if it matters.
      (card) =>
        buildAttackResult(
          card,
          (knightFlags(card)?.content as { targets?: unknown[] }[])?.some(
            (c) => c.targets?.length,
          )
            ? "gm"
            : "none",
        ),
      ATTACK_WAIT_MS,
      cardTimeout,
    );
  // A retry while this attack's card is still on its way (the first call
  // timed out, its stamping hook still armed): join it, never roll again.
  const joined = await join<KnightAttackResultV1>(
    ATTACK_LANE,
    req.eventId,
    ATTACK_WAIT_MS,
    cardTimeout,
  );
  if (joined) return joined;

  const actor = attacker(req);
  // The app's own weapon (flagged with its row id), else the Foundry-born
  // weapon the app names by Item id. By name for a creature alone, which the
  // app may know from its bestiary, and only when one weapon has it.
  const weapons = contentsOf(actor.items).filter((i) => i.type === "arme");
  const item =
    weapons.find((i) => flagValue(i, FLAG_KEYS.entryId) === req.entryId) ??
    (req.itemId ? weapons.find((i) => docId(i) === req.itemId) : undefined) ??
    onlyNamed(weapons, req.weaponName);
  if (!item)
    throw new RpcError(
      "weapon_not_found",
      `${PROCEDURE}: no weapon bound to that entry`,
    );

  const builder = new RollKnight(actor, {});
  const isRanged =
    (item.system as { type?: unknown } | undefined)?.type === "distance";
  // ponytail: no module bonuses (`modules = {}`): the dialog's module damage
  // and violence bonuses are not applied; pass them here if the app sends them.
  const preparedItem = (entry: typeof item) => {
    const system = structuredClone(entry.system ?? {}) as Dict;
    if (req.secondaryEntryId && (system.tourelle as Dict | undefined)?.has)
      throw new RpcError(
        "weapon_unsupported",
        "Akimbo does not add turret damage",
      );
    if (req.secondaryEntryId && (system.options2mains as Dict | undefined)?.has)
      (system.options2mains as Dict).actuel = "1main";
    if (
      req.preciseCharacteristic &&
      (system.options2mains as Dict | undefined)?.has
    )
      (system.options2mains as Dict).actuel = "2main";
    if (req.grip) {
      if (isRanged || !(system.options2mains as Dict | undefined)?.has)
        throw new RpcError(
          "weapon_unsupported",
          `${PROCEDURE}: that weapon has one grip`,
        );
      (system.options2mains as Dict).actuel = req.grip;
    }
    return {
      id: docId(entry),
      name: (entry as { name?: string }).name,
      system,
    };
  };
  const weapon = isRanged
    ? builder.prepareWpnDistance(preparedItem(item), {})
    : builder.prepareWpnContact(preparedItem(item), {});
  if (
    req.preciseCharacteristic &&
    (isRanged || !weapon.effets?.raw?.includes("deuxmains"))
  )
    throw new RpcError(
      "weapon_unsupported",
      "Precise requires a two-handed melee weapon",
    );
  if (
    req.dataStyle?.value &&
    (isRanged || !weapon.effets?.raw?.includes("lourd"))
  )
    throw new RpcError(
      "weapon_unsupported",
      "Powerful requires a heavy melee weapon",
    );
  let secondWpn: Weapon | undefined;
  if (req.secondaryEntryId) {
    const second =
      weapons.find(
        (i) => flagValue(i, FLAG_KEYS.entryId) === req.secondaryEntryId,
      ) ??
      (req.secondaryItemId
        ? weapons.find((i) => docId(i) === req.secondaryItemId)
        : undefined);
    if (!second || docId(second) === docId(item))
      throw new RpcError(
        "weapon_not_found",
        "Akimbo requires a distinct second weapon on the actor",
      );
    secondWpn =
      (second.system as Dict | undefined)?.type === "distance"
        ? builder.prepareWpnDistance(preparedItem(second), {})
        : builder.prepareWpnContact(preparedItem(second), {});
    for (const candidate of [weapon, secondWpn]) {
      if (
        [
          ...(candidate.effets?.raw ?? []),
          ...(candidate.structurelles?.raw ?? []),
          ...(candidate.ornementales?.raw ?? []),
        ].some((e) => e === "deuxmains") ||
        (candidate as Dict).type === "tourelle"
      )
        throw new RpcError(
          "weapon_unsupported",
          "Akimbo requires weapons held in one hand",
        );
    }
  }
  // The request is an attack, never a barrage: turn the option off, as the
  // sheet's roll dialog defaults it (ranged preparation defaults it on). A
  // barrage left active (no option to turn off) posts a card with no attack
  // roll: nothing for the app to resolve, so it stays on the app's engine.
  for (const option of weapon.options ?? [])
    if (option.value === "barrage") option.active = false;
  if (effectActive(weapon, "barrage"))
    throw new RpcError(
      "weapon_unsupported",
      `${PROCEDURE}: a barrage weapon has no attack roll`,
    );
  // Only the system's dialog looks at the magazine, never its roller.
  if (
    req.combatant !== undefined &&
    effectActive(weapon, "chargeur") &&
    (item.system as { hasMunition?: unknown } | undefined)?.hasMunition ===
      false
  )
    throw new RpcError(
      "magazine_empty",
      `${PROCEDURE}: the weapon's magazine is empty`,
    );
  const { ids, source } =
    req.combatant === undefined
      ? resolveTargets(actor, req.targetActorIds)
      : combatTarget(req.target);
  const visibility = req.combatant === undefined ? req.visibility : "gm";
  const author = cardAuthor(actor, visibility, req.origin === "player");
  const authorId = author?.id ?? foundryGame()?.user?.id ?? "";
  const { whisper, blind } = visibilityOf(visibility, authorId);

  const disarm = armStamp(req.actorId, req.dice, {
    ...(author?.id ? { author: author.id } : {}),
    whisper,
    blind,
    ...stampFlags(req.eventId, req.origin, ATTACK_LANE, req.combatant),
  });

  // Cadence weapons read the GM's own targets: lend them for the roll.
  const layer = tokens();
  const previous = gmTargetIds();
  const lend =
    readsUserTargets(weapon) && source !== "gm" && !!layer?.setTargets;
  let settle!: (result: KnightAttackResultV1 | null) => void;
  const done = new Promise<KnightAttackResultV1 | null>((r) => (settle = r));
  track(ATTACK_LANE, req.eventId, done);
  try {
    if (lend) layer.setTargets!(ids, { mode: "replace" });
    await new RollKnight(actor, {
      name: req.label,
      dices: `${req.dice}D6`,
      carac: req.carac,
      bonus: req.bonus,
      weapon,
      style: req.style,
      surprise: req.surprise,
      targets: ids.map((id) => ({ id })),
      dataStyle: req.dataStyle ?? {},
      dataMod: {
        degats: { dice: 0, fixe: 0 },
        violence: { dice: 0, fixe: 0 },
      },
      maximize: { degats: false, violence: false },
      ...(secondWpn ? { addFlags: { secondWpn } } : {}),
    }).doRoll({});
  } catch (error) {
    disarm(); // the roller failed: no card is coming
    settle(null);
    throw error;
  } finally {
    if (lend) layer.setTargets!(previous, { mode: "replace" });
  }
  // doRoll does not await the card; it is created, then its Knight flags
  // written. Keep watching past the answer so a late card is still stamped.
  void waitFor(() => flagsLanded(req.eventId), CHAT_HOOKS, ATTACK_STAMP_MS)
    .then((card) => (card ? stamp(card, source) : null))
    .catch((error: unknown) => {
      log.warn(`${PROCEDURE}: stamping failed`, error);
      return null;
    })
    .then(settle);
  const result = await within(done, ATTACK_WAIT_MS);
  if (!result) throw cardTimeout();
  return result;
}

/** One Knight roll at a time (attacks and tests share the stamp hook). */
export const knightAttackV1: Procedure = (payload) => {
  const req = validateKnightAttackV1(payload);
  return oneAtATime(() => attack(req));
};
