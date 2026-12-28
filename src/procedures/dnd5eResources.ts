import { MODULE_ID } from "../constants.js";
import {
  deletionEntry,
  dnd5eRulesVersion,
  foundryHooks,
  gameActors,
} from "../foundry/runtime.js";
import { RpcError } from "../rpc/errors.js";
import type { Procedure } from "../rpc/registry.js";
import { serialByKey } from "../rpc/serial.js";
import { isResponder } from "../setup/election.js";
import { pairedAgentUserId } from "../setup/identity.js";
import { canonicalize } from "../util/canonicalJson.js";
import { log } from "../util/log.js";
import {
  DND5E_RESOURCES_REQUIREMENT,
  FLAG_KEYS,
  LIVE_HEADER_KEYS,
  alreadyApplied,
  replayDigests,
  assertBase,
  assertLaneAuthority,
  canonicalDigest,
  contentsOf,
  docId,
  finiteAt,
  flagValue,
  hasPath,
  integer,
  invalid,
  linkedActor,
  liveHeader,
  liveSequence,
  parseStoredResult,
  record,
  recordedFields,
  supportsDnd5eResourcesV1Runtime,
  valueAt,
  writtenFields,
  type LiveHeaderV1,
  type ActorLike,
  type Dict,
  type StoredResultV1,
} from "./upsertShared.js";

/**
 * Live counters of a Fifth Edition (dnd5e) player character
 * (`dnd5e.resources.v1`): hit points, temporary hit points, spell slots
 * remaining, exhaustion, the standard conditions, death saves and inspiration.
 * Like `actor.resources.v1`
 * it touches ONLY the Actor bound to the character or, for a character
 * imported from Foundry, the unbound Actor the app names by id; re-sends
 * converge by sequence/digest.
 *
 * Every dnd5e path and behaviour below is source-derived (dnd5e 6.0.6, the
 * floor 6.0.0's latest patch), not confirmed against a live world. The writes run in the GM responder's client,
 * so dnd5e's own client-side follow-ups (the exhaustion effect, bloodied,
 * death-save reset, condition riders) run as they would for a GM edit.
 */

const PROCEDURE = "dnd5e.resources.v1";

/** dnd5e's player-character actor type (source-derived, dnd5e 6.0.6). */
const ACTOR_TYPE = "character";

/** The spell slot keys of `system.spells` (source-derived, dnd5e 6.0.6:
 * `spell1`…`spell9` and `pact`). */
export const DND5E_SLOT_KEYS = [
  "spell1",
  "spell2",
  "spell3",
  "spell4",
  "spell5",
  "spell6",
  "spell7",
  "spell8",
  "spell9",
  "pact",
] as const;
type SlotKey = (typeof DND5E_SLOT_KEYS)[number];

/** The standard condition ids this lane writes (source-derived, dnd5e 6.0.6
 * `CONFIG.DND5E.conditionTypes`, minus exhaustion — a level, written as a
 * number — and the pseudo conditions). Concentrating, bloodied, cover and the
 * other status effects are dnd5e's own and never touched. */
export const DND5E_CONDITION_IDS = [
  "blinded",
  "charmed",
  "deafened",
  "frightened",
  "grappled",
  "incapacitated",
  "invisible",
  "paralyzed",
  "petrified",
  "poisoned",
  "prone",
  "restrained",
  "stunned",
  "unconscious",
] as const;
const KNOWN_CONDITIONS: ReadonlySet<string> = new Set(DND5E_CONDITION_IDS);

/** dnd5e's exhaustion levels (source-derived, dnd5e 6.0.6: `levels: 6`). */
export const MAX_EXHAUSTION = 6;

/** Three successes or three failures end the death saves (dnd5e 6.0.6 rolls
 * them to 3; the schema itself has no max). */
const MAX_DEATH_SAVES = 3;

/** Bound of the temporary maximum hit points the lane accepts. dnd5e 6.0.6's
 * `hp.tempmax` is an integer with no min (a negative value lowers the max). */
const MAX_HP_TEMP_MAX = 9999;

export interface Dnd5eActorResourcesV1 extends LiveHeaderV1<"character"> {
  sequence: number;
  hp?: number;
  hpTemp?: number;
  /** Temporary maximum hit points (`hp.tempmax`), -9999..9999. */
  hpTempMax?: number;
  /** Slots REMAINING per key; all ten keys when present. */
  slots?: Record<SlotKey, number>;
  exhaustion?: number;
  /** The FULL set of standard conditions the sheet holds; absent leaves
   * Foundry's conditions alone, empty clears them. */
  conditions?: string[];
  /** Death save successes and failures, both 0..3. */
  deathSaves?: { success: number; failure: number };
  inspiration?: boolean;
  /** Hit dice left, all classes together. */
  hitDice?: number;
  /** The values the app last saw in Foundry, same keys and bounds as the
   * counters above: the compare-and-set guard of every counter both name. */
  base?: Dnd5eCountersV1;
}

/** The counter keys a request writes and a `base` may name. */
const COUNTER_KEYS = [
  "hp",
  "hpTemp",
  "hpTempMax",
  "slots",
  "exhaustion",
  "conditions",
  "deathSaves",
  "inspiration",
  "hitDice",
] as const;
type Dnd5eCountersV1 = Pick<
  Dnd5eActorResourcesV1,
  (typeof COUNTER_KEYS)[number]
>;

/** The lane's result: the common stored fields plus the prepared maximum hit
 * points read after the write, when the Actor exposes a finite one. */
export interface Dnd5eResourcesResultV1 extends StoredResultV1 {
  hpEffectiveMax?: number;
}

const count = (value: unknown, path: string): number =>
  integer(value, path, 0, Number.MAX_SAFE_INTEGER);

/** The counters of a request (`at` "") or of its base (`at` "base."). */
function parseCounters(p: Dict, at: string): Dnd5eCountersV1 {
  const out: Dnd5eCountersV1 = {};
  if (p.hp !== undefined) out.hp = count(p.hp, `${at}hp`);
  if (p.hpTemp !== undefined) out.hpTemp = count(p.hpTemp, `${at}hpTemp`);
  if (p.hpTempMax !== undefined)
    out.hpTempMax = integer(
      p.hpTempMax,
      `${at}hpTempMax`,
      -MAX_HP_TEMP_MAX,
      MAX_HP_TEMP_MAX,
    );
  if (p.slots !== undefined) {
    const s = record(p.slots, `${at}slots`, DND5E_SLOT_KEYS);
    const slots = {} as Record<SlotKey, number>;
    for (const key of DND5E_SLOT_KEYS)
      slots[key] = count(s[key], `${at}slots.${key}`);
    out.slots = slots;
  }
  if (p.exhaustion !== undefined)
    out.exhaustion = integer(
      p.exhaustion,
      `${at}exhaustion`,
      0,
      MAX_EXHAUSTION,
    );
  if (p.conditions !== undefined) {
    if (!Array.isArray(p.conditions))
      invalid(`${at}conditions must be an array`);
    const seen = new Set<string>();
    for (const id of p.conditions as unknown[]) {
      if (typeof id !== "string" || !KNOWN_CONDITIONS.has(id))
        invalid(`${at}conditions holds an unknown condition id`);
      if (seen.has(id)) invalid(`${at}conditions holds a duplicate id`);
      seen.add(id);
    }
    out.conditions = [...seen];
  }
  if (p.deathSaves !== undefined) {
    const d = record(p.deathSaves, `${at}deathSaves`, ["success", "failure"]);
    out.deathSaves = {
      success: integer(
        d.success,
        `${at}deathSaves.success`,
        0,
        MAX_DEATH_SAVES,
      ),
      failure: integer(
        d.failure,
        `${at}deathSaves.failure`,
        0,
        MAX_DEATH_SAVES,
      ),
    };
  }
  if (p.inspiration !== undefined) {
    if (typeof p.inspiration !== "boolean")
      invalid(`${at}inspiration must be a boolean`);
    out.inspiration = p.inspiration;
  }
  if (p.hitDice !== undefined) out.hitDice = count(p.hitDice, `${at}hitDice`);
  return out;
}

export function validateDnd5eActorResourcesV1(
  payload: unknown,
): Dnd5eActorResourcesV1 {
  const p = record(payload, "dnd5eResources", [
    ...LIVE_HEADER_KEYS,
    "sequence",
    "hp",
    "hpTemp",
    "hpTempMax",
    "slots",
    "exhaustion",
    "conditions",
    "deathSaves",
    "inspiration",
    "hitDice",
    "base",
  ]);
  const req: Dnd5eActorResourcesV1 = {
    ...liveHeader(p, ACTOR_TYPE),
    sequence: liveSequence(p),
  };
  Object.assign(req, parseCounters(p, ""));
  if (p.base !== undefined)
    req.base = parseCounters(record(p.base, "base", COUNTER_KEYS), "base.");
  if (
    req.hp === undefined &&
    req.hpTemp === undefined &&
    req.hpTempMax === undefined &&
    req.slots === undefined &&
    req.exhaustion === undefined &&
    req.conditions === undefined &&
    req.deathSaves === undefined &&
    req.inspiration === undefined &&
    req.hitDice === undefined
  )
    invalid("dnd5eResources needs at least one value");
  return req;
}

/** The standard conditions the Actor holds: the PRIMARY id (`system.type`) of
 * each `condition`-type effect (source-derived, dnd5e 6.0.6). Never
 * `actor.statuses`: it also carries implied ids (a stunned effect implies
 * incapacitated), and comparing on it would delete the stunned effect when
 * the app's set lacks « incapacitated ». */
export function currentConditions(actor: ActorLike): Set<string> {
  const held = new Set<string>();
  for (const effect of contentsOf(actor.effects)) {
    if (effect.type !== "condition") continue;
    const id = valueAt(effect.system, "type");
    if (typeof id === "string" && KNOWN_CONDITIONS.has(id)) held.add(id);
  }
  return held;
}

/** Where each scalar counter lives (source-derived, dnd5e 6.0.6). */
const COUNTER_PATHS: Record<string, string> = {
  hp: "attributes.hp.value",
  hpTemp: "attributes.hp.temp",
  hpTempMax: "attributes.hp.tempmax",
  exhaustion: "attributes.exhaustion",
  "deathSaves.success": "attributes.death.success",
  "deathSaves.failure": "attributes.death.failure",
  inspiration: "attributes.inspiration",
};

/** Where a request field lives in `actor.system`; undefined for the conditions. */
function counterPath(field: string): string | undefined {
  return field.startsWith("slots.")
    ? `spells.${field.slice("slots.".length)}.value`
    : COUNTER_PATHS[field];
}

/** The counters dnd5e caps each time it prepares the Actor (source-derived,
 * dnd5e 6.0.6): hit points at the effective maximum (templates/attributes.mjs
 * L472), pact slots at theirs (spellcasting-model.mjs `prepareSlots`). The
 * stored number stays above the cap, when a temporary maximum ends for
 * instance, and it is the one the app reads. */
const CAPPED_PATHS = new Set(["attributes.hp.value", "spells.pact.value"]);

/** What Foundry holds at `path`: the stored number of a capped counter, the
 * prepared value otherwise. Exhaustion must stay the prepared one: the token's
 * status menu moves the effect it comes from, never the stored number. */
function heldAt(actor: ActorLike, path: string): unknown {
  return (
    (CAPPED_PATHS.has(path)
      ? valueAt(actor, `_source.system.${path}`)
      : undefined) ?? valueAt(actor.system, path)
  );
}

/** A character's class items with their hit dice, the largest die first.
 * source-derived (dnd5e 6.0.6): each class counts `system.hd.spent` of its
 * `system.levels` dice of `system.hd.denomination`; `attributes.hd` is derived
 * from them and never stored. */
function hitDiceClasses(actor: ActorLike) {
  return contentsOf(actor.items)
    .filter((item) => item.type === "class")
    .map((item) => ({
      id: docId(item),
      faces: Number(String(valueAt(item.system, "hd.denomination")).slice(1)),
      levels: finiteAt(item.system, "levels") ?? 0,
      spent: finiteAt(item.system, "hd.spent") ?? 0,
    }))
    .sort((a, b) => b.faces - a.faces);
}

/** The hit dice left, all classes together; undefined without a class. */
function hitDiceLeft(actor: ActorLike): number | undefined {
  const classes = hitDiceClasses(actor);
  return classes.length === 0
    ? undefined
    : classes.reduce((n, c) => n + Math.max(0, c.levels - c.spent), 0);
}

/** The class updates that leave `wanted` hit dice: the largest dice are spent
 * first, and recovered first, as dnd5e's own rest does. */
function hitDiceUpdates(
  actor: ActorLike,
  wanted: number,
  warnings: string[],
): Dict[] {
  const left = hitDiceLeft(actor);
  if (left === undefined) {
    warnings.push("resource_unavailable:hitDice");
    return [];
  }
  let toSpend = left - wanted;
  const updates: Dict[] = [];
  for (const c of hitDiceClasses(actor)) {
    const delta =
      toSpend > 0
        ? Math.min(toSpend, Math.max(0, c.levels - c.spent))
        : -Math.min(-toSpend, c.spent);
    if (delta === 0) continue;
    toSpend -= delta;
    updates.push({ _id: c.id, "system.hd.spent": c.spent + delta });
  }
  if (toSpend !== 0) warnings.push("resource_clamped:hitDice");
  return updates;
}

/** Foundry's current value of a `base` field, in the request's terms. */
function currentCounter(actor: ActorLike, field: string): unknown {
  if (field === "conditions") return [...currentConditions(actor)].sort();
  if (field === "hitDice") return hitDiceLeft(actor);
  // The legacy rules keep their own exhaustion: never written, never compared.
  if (field === "exhaustion" && dnd5eRulesVersion() === "legacy")
    return undefined;
  const path = counterPath(field);
  return path === undefined ? undefined : heldAt(actor, path);
}

/** source-derived (dnd5e 6.0.6, data/actor/templates/attributes.mjs L471):
 * the PREPARED `attributes.hp.effectiveMax` (`max + tempmax`, floored at 0) —
 * the stored `hp.max` is only an override, null unless the GM typed one.
 * With `patch`, the one the Actor has once that update lands. */
function effectiveMaxOf(
  actor: ActorLike,
  patch: Dict = {},
): { hpEffectiveMax?: number } {
  const tempMax = patch["system.attributes.hp.tempmax"];
  const max =
    tempMax === undefined
      ? (finiteAt(actor.system, "attributes.hp.effectiveMax") ?? NaN)
      : (finiteAt(actor.system, "attributes.hp.max") ?? NaN) + Number(tempMax);
  return Number.isNaN(max)
    ? {}
    : { hpEffectiveMax: Math.max(0, Math.floor(max)) };
}

/** Numbers dnd5e prepares and stores nowhere, which the companion apps show:
 * the armor class, the initiative bonus, the hit dice and the spell slot maxima
 * (a level the character does not have prepares 0). source-derived (dnd5e
 * 6.0.6: `attributes.ac.value`, `attributes.init.total`, `attributes.hd`,
 * `spells.<key>.max`). Read there alone, never written by an app. */
const STATED: Record<string, string> = {
  ac: "attributes.ac.value",
  initiative: "attributes.init.total",
  hd: "attributes.hd.value",
  hdMax: "attributes.hd.max",
  ...Object.fromEntries(
    DND5E_SLOT_KEYS.map((key) => [
      key === "pact" ? "slotMaxPact" : `slotMax${key.slice("spell".length)}`,
      `spells.${key}.max`,
    ]),
  ),
};

/** dnd5e's ability and skill ids, and the names the companion apps give them
 * (source-derived, dnd5e 6.0.6 `CONFIG.DND5E.abilities` / `.skills`). */
const ABILITIES: Record<string, string> = {
  str: "strength",
  dex: "dexterity",
  con: "constitution",
  int: "intelligence",
  wis: "wisdom",
  cha: "charisma",
};
const SKILLS: Record<string, string> = {
  acr: "acrobatics",
  ani: "animal_handling",
  arc: "arcana",
  ath: "athletics",
  dec: "deception",
  his: "history",
  ins: "insight",
  itm: "intimidation",
  inv: "investigation",
  med: "medicine",
  nat: "nature",
  prc: "perception",
  prf: "performance",
  per: "persuasion",
  rel: "religion",
  slt: "sleight_of_hand",
  ste: "stealth",
  sur: "survival",
};

/** The other prepared numbers of a character (speed in feet, abilities, saves,
 * skills, passive Perception, spellcasting, hit die), as one « name=value » text
 * the companion apps read: one flag member, and one value for their servers to
 * keep. Empty when dnd5e prepares none. source-derived (dnd5e 6.0.6):
 * `attributes.prof`, `.movement`, `.spell`, `.spellcasting`, `.hd`,
 * `abilities.<id>.{value,mod,save}`, `skills.<id>.{total,passive}`. */
export function preparedNumbers(actor: ActorLike): string {
  const out: string[] = [];
  const at = (path: string) => finiteAt(actor.system, path);
  const add = (name: string, value: number | undefined) => {
    if (value !== undefined) out.push(`${name}=${Math.floor(value)}`);
  };
  add("proficiency_bonus", at("attributes.prof"));
  // The apps count in feet; dnd5e's own metric conversion is 5 ft = 1.5 m.
  const walk =
    at("attributes.movement.speeds.walk") ?? at("attributes.movement.walk");
  add(
    "speed",
    walk === undefined ||
      valueAt(actor.system, "attributes.movement.units") !== "m"
      ? walk
      : Math.round((walk * 10) / 3),
  );
  add("passive_perception", at("skills.prc.passive"));
  const casting =
    ABILITIES[String(valueAt(actor.system, "attributes.spellcasting"))];
  if (casting) {
    out.push(`spellcasting_ability=${casting}`);
    add("spell_save_dc", at("attributes.spell.dc"));
    add("spell_attack_bonus", at("attributes.spell.attack"));
  }
  for (const [id, name] of Object.entries(ABILITIES)) {
    add(name, at(`abilities.${id}.value`));
    add(`${name}_mod`, at(`abilities.${id}.mod`));
    add(
      `save_${name}`,
      at(`abilities.${id}.save.value`) ?? at(`abilities.${id}.save`),
    );
  }
  for (const [id, name] of Object.entries(SKILLS))
    add(`skill_${name}`, at(`skills.${id}.total`));
  // The die the next rest spends: the largest one left.
  for (const die of [
    "attributes.hd.largestAvailable",
    "attributes.hd.largest",
  ]) {
    const size = valueAt(actor.system, die);
    if (typeof size === "string" && /^d(4|6|8|10|12)$/.test(size)) {
      out.push(`hit_die_size=${size}`);
      break;
    }
  }
  return out.join(",");
}

/** The members of the flag that differ from what Foundry prepares now; an
 * unknown number is deleted. */
function statedUpdate(actor: ActorLike, flag: unknown): Dict {
  const changed: Dict = {};
  for (const [member, path] of Object.entries(STATED)) {
    const value = finiteAt(actor.system, path);
    const now = value === undefined ? undefined : Math.floor(value);
    if (valueAt(flag, member) === now) continue;
    if (now === undefined) {
      const [key, deletion] = deletionEntry(member);
      changed[key] = deletion;
    } else changed[member] = now;
  }
  const numbers = preparedNumbers(actor) || undefined;
  if (valueAt(flag, "numbers") !== numbers) {
    if (numbers === undefined) {
      const [key, deletion] = deletionEntry("numbers");
      changed[key] = deletion;
    } else changed.numbers = numbers;
  }
  return changed;
}

/** The flag member that records `max`. Foundry merges the stored flag: an
 * unknown maximum must be deleted, or the previous one would stay. */
function maximumMember(max: number | undefined): Dict {
  return max === undefined
    ? Object.fromEntries([deletionEntry("hpEffectiveMax")])
    : { hpEffectiveMax: max };
}

/** The `hpEffectiveMax` a stored flag recorded, when well-formed. */
function storedEffectiveMax(flag: Dict): { hpEffectiveMax?: number } {
  const max = flag.hpEffectiveMax;
  return Number.isSafeInteger(max) && (max as number) >= 0
    ? { hpEffectiveMax: max as number }
    : {};
}

/** The `actor.update` keys whose value differs from what the Actor holds. */
function counterPatch(
  actor: ActorLike,
  req: Dnd5eActorResourcesV1,
  warnings: string[],
): Dict {
  const patch: Dict = {};
  const set = (path: string, value: number | boolean) => {
    if (heldAt(actor, path) !== value) patch[`system.${path}`] = value;
  };
  // source-derived (dnd5e 6.0.6): `attributes.hp.tempmax`, written in the same
  // update; the hit point ceiling below is the effective maximum after it.
  if (req.hpTempMax !== undefined) {
    if (!hasPath(actor.system, "attributes.hp"))
      warnings.push("resource_unavailable:hpTempMax");
    else set("attributes.hp.tempmax", req.hpTempMax);
  }
  // source-derived (dnd5e 6.0.6): `attributes.hp.value` has min 0 and no
  // schema max; the prepared `hp.effectiveMax` is the ceiling dnd5e displays.
  if (req.hp !== undefined) {
    if (!hasPath(actor.system, "attributes.hp")) {
      warnings.push("resource_unavailable:hp");
    } else {
      let hp = req.hp;
      const max = effectiveMaxOf(actor, patch).hpEffectiveMax;
      if (max !== undefined && hp > max) {
        hp = max;
        warnings.push("resource_clamped:hp");
      }
      set("attributes.hp.value", hp);
    }
  }
  // source-derived (dnd5e 6.0.6): `attributes.hp.temp`, written as an absolute
  // value (dnd5e's applyTempHP only ever raises it).
  if (req.hpTemp !== undefined) {
    if (!hasPath(actor.system, "attributes.hp"))
      warnings.push("resource_unavailable:hpTemp");
    else set("attributes.hp.temp", req.hpTemp);
  }
  // source-derived (dnd5e 6.0.6): `spells.<key>.value` is the slots REMAINING;
  // `max` is prepared, never stored. A key without a prepared max above 0 is
  // a slot level the character does not have: skipped.
  if (req.slots) {
    for (const key of DND5E_SLOT_KEYS) {
      const max = finiteAt(actor.system, `spells.${key}.max`);
      if (max === undefined || max <= 0) continue;
      let value = req.slots[key];
      if (value > max) {
        value = Math.floor(max);
        warnings.push(`resource_clamped:${key}`);
      }
      set(`spells.${key}.value`, value);
    }
  }
  // source-derived (dnd5e 6.0.6): exhaustion is the stored number
  // `attributes.exhaustion`; dnd5e's own update hook (Actor5e
  // `_onUpdateExhaustion`) moves the exhaustion effect by the difference, and
  // the prepared value is that effect's level. Never toggled as a status: dnd5e ignores `active` for a levelled
  // condition and ADDS a level. The app counts the 2024 levels; a world on the
  // 2014 rules (`rulesVersion` "legacy") keeps its own: left to Foundry.
  if (req.exhaustion !== undefined) {
    if (dnd5eRulesVersion() === "legacy")
      warnings.push("exhaustion_unavailable:legacy_rules");
    else set("attributes.exhaustion", req.exhaustion);
  }
  // source-derived (dnd5e 6.0.6, data/actor/character.mjs L73-83): stored
  // `attributes.death.success` / `.failure` (integers, min 0) and the boolean
  // `attributes.inspiration`. dnd5e's preUpdateHP (templates/attributes.mjs
  // L665-669) zeroes both death counters when the same update heals a
  // character up from 0 hit points, whatever the request says: sent as 0, so
  // the flag records what Foundry holds.
  if (req.deathSaves) {
    if (!hasPath(actor.system, "attributes.death")) {
      warnings.push("resource_unavailable:deathSaves");
    } else {
      const healed =
        Number(patch["system.attributes.hp.value"]) > 0 &&
        Number(valueAt(actor.system, "attributes.hp.value")) <= 0;
      set("attributes.death.success", healed ? 0 : req.deathSaves.success);
      set("attributes.death.failure", healed ? 0 : req.deathSaves.failure);
    }
  }
  if (req.inspiration !== undefined) {
    if (!hasPath(actor.system, "attributes"))
      warnings.push("resource_unavailable:inspiration");
    else set("attributes.inspiration", req.inspiration);
  }
  return patch;
}

/** One write of this file at a time per Actor: the watcher below must not
 * touch the flag between the conditions and the counters of a request. */
const onActor = serialByKey();

export const dnd5eResourcesV1: Procedure = async (payload) => {
  const req = validateDnd5eActorResourcesV1(payload);
  assertLaneAuthority(
    PROCEDURE,
    supportsDnd5eResourcesV1Runtime,
    DND5E_RESOURCES_REQUIREMENT,
  );
  const actor = await linkedActor(req, ACTOR_TYPE);
  return onActor(docId(actor), () => applyResources(actor, req));
};

async function applyResources(
  actor: ActorLike,
  req: Dnd5eActorResourcesV1,
): Promise<Dnd5eResourcesResultV1> {
  const digest = await canonicalDigest(req);
  const id = docId(actor);
  const stored = parseStoredResult(actor, FLAG_KEYS.dnd5eResources);
  const previous = stored?.result ?? null;
  if (
    previous &&
    alreadyApplied(
      previous,
      req.sequence,
      await replayDigests(req, actor, digest),
      "sequence",
    )
  )
    return {
      ...previous,
      warnings: [...previous.warnings],
      ...storedEffectiveMax(stored!.flag),
    };

  // The app bounds the hit points it reads by the last maximum it was told, so
  // a base may also name the capped number.
  const base = recordedFields(req.base);
  assertBase(
    req,
    req.base,
    (field) =>
      valueAt(actor.system, counterPath(field) ?? "") === base[field]
        ? base[field]
        : currentCounter(actor, field),
    stored?.flag.written,
  );
  const warnings: string[] = [];
  const patch = counterPatch(actor, req, warnings);
  const toggles: Array<[string, boolean]> = [];
  if (req.conditions) {
    const wanted = new Set(req.conditions);
    const held = currentConditions(actor);
    for (const cid of DND5E_CONDITION_IDS)
      if (wanted.has(cid) !== held.has(cid))
        toggles.push([cid, wanted.has(cid)]);
  }
  if (toggles.length > 0 && typeof actor.toggleStatusEffect !== "function")
    throw new RpcError(
      "unsupported_runtime",
      "Actor#toggleStatusEffect is unavailable",
    );

  const result: StoredResultV1 = {
    schemaVersion: 1,
    resultDocId: id,
    outcome: "updated",
    appliedRevision: req.sequence,
    appliedDigest: digest,
    warnings,
  };
  // Loop breaker, as actor.resources.v1: a new sequence re-sending what the
  // flag already records, with nothing to change, writes nothing.
  const contentDigest = await canonicalDigest({
    ...req,
    sequence: 0,
    base: undefined,
  });
  const hitDice =
    req.hitDice === undefined
      ? []
      : hitDiceUpdates(actor, req.hitDice, warnings);
  if (hitDice.length > 0 && typeof actor.updateEmbeddedDocuments !== "function")
    throw new RpcError(
      "unsupported_runtime",
      "Actor#updateEmbeddedDocuments is unavailable",
    );
  if (
    Object.keys(patch).length === 0 &&
    toggles.length === 0 &&
    hitDice.length === 0 &&
    stored?.flag.contentDigest === contentDigest
  )
    return { ...result, ...effectiveMaxOf(actor) };

  // Conditions first, then ONE update carrying the counters AND the result
  // flag: a reader between two updates would see the new values with the old
  // sequence, and take the app's own write for a Foundry edit. A failure
  // part-way leaves the sequence unrecorded, so the retry recomputes and
  // finishes (an explicit `active` toggle is idempotent).
  for (const [cid, active] of toggles)
    await actor.toggleStatusEffect!(cid, { active });
  // The class items before the flag, like the conditions.
  if (hitDice.length > 0) await actor.updateEmbeddedDocuments!("Item", hitDice);
  // What the flag records of the Actor: the prepared maximum, and what Foundry
  // holds for the next base compare. A path in `sent` counts at its sent value.
  const stateWith = (sent: Dict) => ({
    ...effectiveMaxOf(actor, sent),
    written: writtenFields(req, (field) => {
      const path = `system.${counterPath(field)}`;
      return path in sent ? sent[path] : currentCounter(actor, field);
    }),
  });
  const flagWith = (state: ReturnType<typeof stateWith>): Dict => ({
    [`flags.${MODULE_ID}.${FLAG_KEYS.dnd5eResources}`]: {
      ...result,
      ...maximumMember(state.hpEffectiveMax),
      // The dice left, told with the write that spent them.
      ...(req.hitDice !== undefined &&
        hitDiceLeft(actor) !== undefined && { hd: hitDiceLeft(actor) }),
      written: state.written,
      contentDigest,
    },
  });
  const state = stateWith(patch);
  // Taken now: Foundry expands the object it is given in place.
  const predicted = canonicalize(state);
  await actor.update({ ...patch, ...flagWith(state) });
  // Foundry drops a refused update whole, without an error.
  if (
    parseStoredResult(actor, FLAG_KEYS.dnd5eResources)?.result
      .appliedRevision !== req.sequence
  )
    throw new RpcError("procedure_failed", "Foundry did not apply the update");

  // Foundry may prepare another value than the one sent (an Active Effect on
  // the maximum): the flag alone is corrected. A stop before this leaves the
  // prediction for a replay, until the watcher below or the next write.
  // dnd5e 6.0.x prepares `attributes.exhaustion` from the exhaustion effect,
  // which its update hook moves without awaiting: the prepared value still
  // lags here, so the sent level stands.
  const exhaustion = "system.attributes.exhaustion";
  const actual = stateWith(
    exhaustion in patch ? { [exhaustion]: patch[exhaustion] } : {},
  );
  if (canonicalize(actual) !== predicted) await actor.update(flagWith(actual));
  return { ...result, ...effectiveMaxOf(actor) };
}

/** The update that brings the recorded maximum and the `STATED` numbers to the
 * prepared ones; undefined when they agree. */
function maximumUpdate(actor: ActorLike): Dict | undefined {
  const { hpEffectiveMax } = effectiveMaxOf(actor);
  const flag = flagValue(actor, FLAG_KEYS.dnd5eResources);
  const members = {
    ...(valueAt(flag, "hpEffectiveMax") !== hpEffectiveMax &&
      maximumMember(hpEffectiveMax)),
    ...statedUpdate(actor, flag),
  };
  if (Object.keys(members).length === 0) return undefined;
  return { [`flags.${MODULE_ID}.${FLAG_KEYS.dnd5eResources}`]: members };
}

/** Everything that moves the prepared maximum is one of these writes: the
 * Actor (temporary maximum, abilities), its effects, its items (class levels,
 * an equipped item's own effect). Foundry 14 records an expired effect on the
 * effect itself. The pairing is a world setting. */
const MAXIMUM_HOOKS = [
  "createActor",
  "updateActor",
  "createActiveEffect",
  "updateActiveEffect",
  "deleteActiveEffect",
  "createItem",
  "updateItem",
  "deleteItem",
  "createSetting",
  "updateSetting",
];
const DEBOUNCE_MS = 250;

/**
 * Keep the prepared maximum of every character in its result flag, with the
 * `STATED` numbers, where the companion apps read them: dnd5e never stores it, and a write of theirs is not
 * the only thing that moves it (the Aid spell cast in Foundry). From the
 * elected responder only and once paired, one Actor after the other, and only
 * where the number differs. A flag that holds nothing else is no applied write
 * (`parseStoredResult`); the next one completes it. Debounced, for bursts and
 * because Foundry calls the hooks of an effect before it prepares its Actor
 * again. Also run shortly after start and when a user (dis)connects (a new
 * responder takes over).
 */
export function startDnd5eMaximumWatcher(): void {
  if (!supportsDnd5eResourcesV1Runtime()) return;
  const compare = async () => {
    if (!isResponder() || !pairedAgentUserId()) return;
    for (const actor of contentsOf(gameActors())) {
      if (actor.type !== ACTOR_TYPE || !maximumUpdate(actor)) continue;
      try {
        await onActor(docId(actor), async () => {
          const update = maximumUpdate(actor);
          if (update) await actor.update(update);
        });
      } catch (err) {
        log.warn("could not record the maximum hit points of an Actor", err);
      }
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (delay = DEBOUNCE_MS) => {
    clearTimeout(timer);
    timer = setTimeout(() => void compare(), delay);
  };
  const hooks = foundryHooks();
  for (const hook of MAXIMUM_HOOKS) hooks?.on(hook, () => schedule());
  hooks?.on("userConnected", () => schedule(1000));
  schedule(1000);
}
