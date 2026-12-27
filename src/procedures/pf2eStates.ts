import { MODULE_ID } from "../constants.js";
import {
  gameCombats,
  gameModules,
  gameSettings,
  type ActorItemLike,
} from "../foundry/runtime.js";
import { RpcError } from "../rpc/errors.js";
import { canonicalize } from "../util/canonicalJson.js";
import {
  contentsOf,
  docId,
  identifier,
  integer,
  invalid,
  list,
  record,
  text,
  uuid,
  valueAt,
  type ActorLike,
  type Dict,
} from "./upsertShared.js";

/**
 * Custom states of a Pathfinder 2e character mirrored as pf2e `effect` Items
 * (the `effects` group of `pf2e.resources.v1`), and the read of what Foundry
 * holds beside them (the `states` member of `pf2e.statistics.v1`): its effect
 * Items, its persistent damage, whether an encounter is running with the
 * Actor in it, and which turn automations a world module runs.
 *
 * The app owns a custom state; Foundry holds its reflection. Each one is an
 * `effect` whose document id is derived from the state's id (`effectIdOf`),
 * created with `keepId`, so a reader that cannot see the module's flags still
 * recognises it, and carrying the module flag `customState` (the state's id).
 * The lane only ever updates or deletes an effect of the linked Actor whose id
 * AND flag both name one of the app's states. No duration is written: the app
 * counts a custom state's duration and removes the state itself.
 *
 * pf2e paths and behaviour below are source-derived from pf2e 8.7.0
 * (`EffectPF2e`, `EffectBadgeField`, `calculateRemainingDuration`, the
 * `FlatModifier` rule element, `ConditionPF2e.system.persistent`).
 */

/** Foundry's `randomID` alphabet, in its order. */
const ID_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
/** The text hashed to derive an effect id: this prefix, then the state id. */
const ID_PREFIX = "tc-state:";

/** The Item id of the effect mirroring the app state `stateId` (a lowercase
 * UUID): SHA-256 of the UTF-8 bytes of `"tc-state:" + stateId`, and for each
 * of the digest's first 16 bytes the alphabet letter at `byte % 62`. */
export async function effectIdOf(stateId: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(ID_PREFIX + stateId),
    ),
  );
  let out = "";
  for (let i = 0; i < 16; i++) out += ID_ALPHABET[digest[i] % 62];
  return out;
}

/** The module flag key naming the app state an effect mirrors. */
export const CUSTOM_STATE_FLAG = "customState";
/** pf2e's own default effect artwork. */
const EFFECT_IMG = "systems/pf2e/icons/default-icons/effect.svg";

const MAX_STATES = 32;
const MAX_STATE_EFFECTS = 4;
const MAX_NAME = 64;
const MAX_WORD = 64;
const STATE_KEYS = ["id", "name", "value", "effects"] as const;
const EFFECT_KEYS = [
  "target",
  "operation",
  "amount",
  "perValue",
  "rollMode",
  "type",
  "scope",
  "situational",
] as const;
/** C0 and C1 control characters, DEL included. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** One modifier of a custom state, the app's own words (open strings: an
 * unknown word is kept and simply not mapped). */
export interface Pf2eStateEffectV1 {
  target: string;
  operation: string;
  amount?: number;
  perValue?: boolean;
  rollMode?: string;
  type?: string;
  scope?: string;
  situational?: boolean;
}

/** One custom state of the character, as the app holds it. */
export interface Pf2eCustomStateV1 {
  id: string;
  name: string;
  value?: number;
  effects: Pf2eStateEffectV1[];
}

/** A word of at most 64 UTF-16 units, no control character. */
function word(v: unknown, path: string): string {
  if (typeof v !== "string" || v === "" || v.length > MAX_WORD)
    invalid(`${path} must be a string of 1-${MAX_WORD} characters`);
  if (CONTROL.test(v)) invalid(`${path} contains a control character`);
  return v;
}

function bool(v: unknown, path: string): boolean {
  if (typeof v !== "boolean") invalid(`${path} must be a boolean`);
  return v;
}

/** The `effects` group: every custom state the app holds for the character,
 * at most 32, ids unique. An empty list removes every effect the lane made. */
export function parseCustomStates(
  value: unknown,
  path = "effects",
): Pf2eCustomStateV1[] {
  const seen = new Set<string>();
  return list(value, path, MAX_STATES).map((raw, i) => {
    const at = `${path}[${i}]`;
    const s = record(raw, at, STATE_KEYS);
    const id = identifier(s.id, `${at}.id`, uuid);
    if (seen.has(id)) invalid(`${path} holds a duplicate id`);
    seen.add(id);
    const name = text(s.name, `${at}.name`, MAX_NAME, true);
    if (name.length > MAX_NAME)
      invalid(`${at}.name is longer than ${MAX_NAME} characters`);
    if (CONTROL.test(name)) invalid(`${at}.name contains a control character`);
    const state: Pf2eCustomStateV1 = { id, name, effects: [] };
    if (s.value !== undefined)
      state.value = integer(s.value, `${at}.value`, 0, 99);
    state.effects = list(s.effects, `${at}.effects`, MAX_STATE_EFFECTS).map(
      (rawEffect, j) => {
        const where = `${at}.effects[${j}]`;
        const e = record(rawEffect, where, EFFECT_KEYS);
        const out: Pf2eStateEffectV1 = {
          target: word(e.target, `${where}.target`),
          operation: word(e.operation, `${where}.operation`),
        };
        if (e.amount !== undefined)
          out.amount = integer(e.amount, `${where}.amount`, -20, 20);
        if (e.perValue !== undefined)
          out.perValue = bool(e.perValue, `${where}.perValue`);
        if (e.rollMode !== undefined)
          out.rollMode = word(e.rollMode, `${where}.rollMode`);
        if (e.type !== undefined) out.type = word(e.type, `${where}.type`);
        if (e.scope !== undefined) out.scope = word(e.scope, `${where}.scope`);
        if (e.situational !== undefined)
          out.situational = bool(e.situational, `${where}.situational`);
        return out;
      },
    );
    return state;
  });
}

const ATTRIBUTES = ["str", "dex", "con", "int", "wis", "cha"];
/** The app's Pathfinder 2e targets that are pf2e selectors of the same name
 * (`FlatModifier.selector`, as pf2e's own conditions use them). */
export const SELECTORS: ReadonlySet<string> = new Set([
  "all",
  "skill-check",
  "saving-throw",
  "fortitude",
  "reflex",
  "will",
  "perception",
  "attack-roll",
  "ac",
  "damage",
  "all-speeds",
  ...ATTRIBUTES.map((a) => `${a}-based`),
  ...ATTRIBUTES.map((a) => `${a}-damage`),
]);
/** The app's modifier types pf2e has (`untyped` when the app names none). */
const MODIFIER_TYPES: ReadonlySet<string> = new Set([
  "status",
  "circumstance",
  "item",
]);

/** The `FlatModifier` rule of one modifier, or null when pf2e cannot express
 * it: only a flat amount, on a known target, of a known type (or none), on
 * the bearer's own rolls, always applied, and not zero. */
export function ruleOf(
  effect: Pf2eStateEffectV1,
  index: number,
  state: Pf2eCustomStateV1,
  effectId: string,
): Dict | null {
  if (effect.operation !== "flat") return null;
  if (!SELECTORS.has(effect.target)) return null;
  if (effect.type !== undefined && !MODIFIER_TYPES.has(effect.type))
    return null;
  if ((effect.scope ?? "own") !== "own") return null;
  if (effect.situational === true) return null;
  const amount =
    (effect.amount ?? 0) * (effect.perValue === true ? (state.value ?? 0) : 1);
  if (amount === 0) return null;
  return {
    key: "FlatModifier",
    selector: effect.target,
    type: effect.type ?? "untyped",
    value: amount,
    // A slug per rule: pf2e keeps one modifier per slug on a statistic.
    slug: `tc-${effectId.toLowerCase()}-${index}`,
    label: state.name,
  };
}

const badgeOf = (state: Pf2eCustomStateV1): Dict | null =>
  state.value !== undefined && state.value >= 1
    ? { type: "counter", value: state.value }
    : null;

const rulesOf = (state: Pf2eCustomStateV1, effectId: string): Dict[] =>
  state.effects
    .map((e, i) => ruleOf(e, i, state, effectId))
    .filter((r): r is Dict => r !== null);

/** The Foundry source of the effect mirroring `state`. */
export function effectSource(state: Pf2eCustomStateV1, effectId: string): Dict {
  return {
    _id: effectId,
    name: state.name,
    type: "effect",
    img: EFFECT_IMG,
    system: {
      badge: badgeOf(state),
      duration: {
        value: -1,
        unit: "unlimited",
        expiry: null,
        sustained: false,
      },
      tokenIcon: { show: true },
      unidentified: false,
      rules: rulesOf(state, effectId),
      description: { value: "" },
    },
    flags: { [MODULE_ID]: { [CUSTOM_STATE_FLAG]: state.id } },
  };
}

const itemsOf = (actor: ActorLike): ActorItemLike[] => contentsOf(actor.items);

/** The stored source of an Item's system data when the runtime exposes it,
 * else its prepared data (pf2e prepares a badge's min, max and label). */
const sourceSystem = (item: ActorItemLike): unknown =>
  valueAt(item, "_source.system") ?? item.system;

const flaggedState = (item: ActorItemLike): unknown =>
  valueAt(item.flags, `${MODULE_ID}.${CUSTOM_STATE_FLAG}`);

/** The app state an Item mirrors, when the lane made it: an `effect` whose
 * flag names a state and whose id is that state's derived id. */
export async function ownStateOf(item: ActorItemLike): Promise<string | null> {
  const state = flaggedState(item);
  if (item.type !== "effect" || typeof state !== "string" || !uuid.test(state))
    return null;
  return (await effectIdOf(state)) === docId(item) ? state : null;
}

/** The changes that bring a held effect to `state`, or an empty object. */
function effectPatch(
  item: ActorItemLike,
  state: Pf2eCustomStateV1,
  effectId: string,
): Dict {
  const patch: Dict = {};
  const stored = sourceSystem(item);
  if (valueAt(item, "name") !== state.name) patch.name = state.name;
  const badge = badgeOf(state);
  const held = valueAt(stored, "badge");
  const heldValue =
    valueAt(held, "type") === "counter" ? valueAt(held, "value") : undefined;
  if (
    badge === null
      ? held !== null && held !== undefined
      : heldValue !== badge.value
  )
    patch["system.badge"] = badge;
  const rules = rulesOf(state, effectId);
  if (canonicalize(valueAt(stored, "rules") ?? []) !== canonicalize(rules))
    patch["system.rules"] = rules;
  return patch;
}

type Write = () => Promise<void>;

/** The writes bringing the linked Actor's lane-made effects to `states`:
 * deletions of the ones the app no longer holds, updates of the ones that
 * differ, then one `keepId` create of the missing ones. A document of the
 * Actor that carries a derived id without being the lane's is reported as
 * `effect_conflict:<state>` and never touched; an effect pf2e did not keep
 * (refused last time with the same content) as `effect_refused:<state>`. */
export async function effectWrites(
  actor: ActorLike,
  states: Pf2eCustomStateV1[],
  refusedBefore: ReadonlySet<string>,
  warnings: string[],
): Promise<Write[]> {
  const items = itemsOf(actor);
  const ids = await Promise.all(states.map((s) => effectIdOf(s.id)));
  const wanted = new Set(states.map((s) => s.id));
  const stale: string[] = [];
  for (const item of items) {
    const state = await ownStateOf(item);
    if (state !== null && !wanted.has(state)) stale.push(docId(item));
  }
  const writes: Write[] = [];
  if (stale.length > 0)
    writes.push(async () => {
      await actor.deleteEmbeddedDocuments!("Item", stale);
    });
  const creates: Array<{ state: Pf2eCustomStateV1; id: string }> = [];
  states.forEach((state, i) => {
    const id = ids[i];
    const held = items.find((item) => docId(item) === id);
    if (!held) {
      if (refusedBefore.has(state.id))
        warnings.push(`effect_refused:${state.id}`);
      else creates.push({ state, id });
      return;
    }
    if (held.type !== "effect" || flaggedState(held) !== state.id) {
      warnings.push(`effect_conflict:${state.id}`);
      return;
    }
    const patch = effectPatch(held, state, id);
    if (Object.keys(patch).length > 0)
      writes.push(async () => {
        await held.update!(patch);
      });
  });
  if (creates.length > 0)
    writes.push(async () => {
      await actor.createEmbeddedDocuments!(
        "Item",
        creates.map(({ state, id }) => effectSource(state, id)),
        { keepId: true },
      );
      // pf2e drops an effect the Actor is immune to without an error.
      const now = new Set(itemsOf(actor).map(docId));
      for (const { state, id } of creates)
        if (!now.has(id)) warnings.push(`effect_refused:${state.id}`);
    });
  return writes;
}

// ---------------------------------------------------------------------------
// The read: `states` of pf2e.statistics.v1.

const MAX_READ_EFFECTS = 64;
const MAX_READ_PERSISTENT = 20;
const MAX_READ_CONDITIONS = 64;
const MAX_CONDITION_VALUE = 99;
const CONDITION_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_LABEL = 120;
const MAX_IMG = 512;
const MAX_INT = 999_999_999;

/** The world modules whose turn automations the read reports, with the world
 * or client setting of each automation (source-derived, PF2e Workbench 7.7.5
 * `settings`: `decreaseFrightenedConditionEachTurn` is a CLIENT setting, so
 * the value read is this Gamemaster browser's). */
const AUTOMATIONS: Array<{
  module: string;
  settings: Partial<Record<keyof Pf2eAutomationV1, string>>;
}> = [
  {
    module: "xdy-pf2e-workbench",
    settings: {
      frightened: "decreaseFrightenedConditionEachTurn",
      stunned: "autoReduceStunned",
      persistentDamage: "applyPersistentDamage",
    },
  },
];

/** Whether a world module lowers or applies this at a turn boundary. */
export interface Pf2eAutomationV1 {
  frightened: boolean;
  stunned: boolean;
  persistentDamage: boolean;
}

export interface Pf2eReadEffectV1 {
  id: string;
  name: string;
  img: string | null;
  badge: {
    type: "counter" | "value" | "formula";
    value: number | string;
    label: string | null;
  } | null;
  duration: {
    unit: string;
    value: number | null;
    expiry: string | null;
    /** Seconds of world time left as pf2e computes them; null when the
     * duration is unlimited or lasts the encounter. */
    remaining: number | null;
    expired: boolean;
  };
  unidentified: boolean;
  /** The app state this effect mirrors when the lane made it, else null. */
  stateId: string | null;
}

export interface Pf2ePersistentV1 {
  id: string;
  damageType: string;
  formula: string;
  dc: number;
  active: boolean;
}

export interface Pf2eStatesV1 {
  effects: Pf2eReadEffectV1[];
  persistent: Pf2ePersistentV1[];
  /** A started Combat holds a combatant of this Actor. */
  encounter: boolean;
  automation: Pf2eAutomationV1;
  /** The modules among `AUTOMATIONS` that are active in the world. */
  automationModules: string[];
  /** The Actor's active conditions when this read was taken, by pf2e slug
   * (an unvalued condition reads 1; persistent damage is `persistent`): the
   * very set the totals of the same reply already count. */
  conditions: Record<string, number>;
}

const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]/g;

function label(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const clean = v
    .replace(/<[^>]*>/g, "")
    .replace(CONTROL_ALL, "")
    .trim();
  if (clean === "") return null;
  let out = "";
  for (const ch of clean) {
    if (out.length + ch.length > MAX_LABEL) break;
    out += ch;
  }
  return out;
}

const int = (v: unknown): number | null =>
  Number.isSafeInteger(v) && Math.abs(v as number) <= MAX_INT
    ? (v as number)
    : null;

function safely<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

function readBadge(item: ActorItemLike): Pf2eReadEffectV1["badge"] {
  const b = valueAt(item, "badge") ?? valueAt(item.system, "badge");
  const type = valueAt(b, "type");
  if (type !== "counter" && type !== "value" && type !== "formula") return null;
  const raw = valueAt(b, "value");
  const value =
    type === "formula" ? label(raw) : typeof raw === "number" ? int(raw) : null;
  if (value === null) return null;
  return { type, value, label: label(valueAt(b, "label")) };
}

function readDuration(item: ActorItemLike): Pf2eReadEffectV1["duration"] {
  const d = valueAt(item.system, "duration");
  const unit =
    typeof valueAt(d, "unit") === "string"
      ? String(valueAt(d, "unit"))
      : "unlimited";
  const left = safely(() => valueAt(item, "remainingDuration"));
  const remaining = valueAt(left, "remaining");
  const expiry = valueAt(d, "expiry");
  return {
    unit: label(unit) ?? "unlimited",
    value: int(valueAt(d, "value")),
    expiry: typeof expiry === "string" ? label(expiry) : null,
    remaining:
      unit === "unlimited" || unit === "encounter"
        ? null
        : typeof remaining === "number" && Number.isFinite(remaining)
          ? int(Math.trunc(remaining))
          : null,
    expired:
      valueAt(left, "expired") === true ||
      valueAt(item.system, "expired") === true,
  };
}

function bounded<T>(items: T[], max: number, what: string): T[] {
  if (items.length > max)
    throw new RpcError(
      "payload_too_large",
      `${what}: ${items.length} entries, at most ${max}`,
    );
  return items;
}

/** What the world's own modules lower or apply at a turn boundary. */
export function readAutomation(): {
  automation: Pf2eAutomationV1;
  automationModules: string[];
} {
  const automation: Pf2eAutomationV1 = {
    frightened: false,
    stunned: false,
    persistentDamage: false,
  };
  const automationModules: string[] = [];
  for (const { module, settings } of AUTOMATIONS) {
    if (gameModules()?.get(module)?.active !== true) continue;
    automationModules.push(module);
    for (const [key, setting] of Object.entries(settings) as Array<
      [keyof Pf2eAutomationV1, string]
    >)
      if (safely(() => gameSettings()?.get(module, setting)) === true)
        automation[key] = true;
  }
  return { automation, automationModules };
}

/** Whether a changed setting (`module.key`) may be one of theirs. */
export function isAutomationSetting(key: unknown): boolean {
  return (
    typeof key === "string" &&
    AUTOMATIONS.some(({ module }) => key.startsWith(`${module}.`))
  );
}

/** The read of what Foundry holds beside the app's conditions. */
export async function readStates(actor: ActorLike): Promise<Pf2eStatesV1> {
  const items = itemsOf(actor);
  const effects: Pf2eReadEffectV1[] = [];
  for (const item of items) {
    if (item.type !== "effect") continue;
    const id = docId(item);
    const img = valueAt(item, "img");
    effects.push({
      id,
      name: label(valueAt(item, "name")) ?? id,
      img:
        typeof img === "string" && img !== "" && img.length <= MAX_IMG
          ? img
          : null,
      badge: readBadge(item),
      duration: readDuration(item),
      unidentified: valueAt(item.system, "unidentified") === true,
      stateId: await ownStateOf(item),
    });
  }
  const persistent: Pf2ePersistentV1[] = [];
  for (const item of items) {
    if (item.type !== "condition") continue;
    const p = valueAt(sourceSystem(item), "persistent");
    const damageType = label(valueAt(p, "damageType"));
    const formula = label(valueAt(p, "formula"));
    if (damageType === null || formula === null) continue;
    persistent.push({
      id: docId(item),
      damageType,
      formula,
      dc: int(valueAt(p, "dc")) ?? 15,
      active: valueAt(item, "active") !== false,
    });
  }
  const conditions: Record<string, number> = {};
  for (const item of items) {
    if (item.type !== "condition" || valueAt(item, "active") === false)
      continue;
    // A condition another Item grants (Unconscious under Dying, Off-Guard under
    // Grabbed) is part of its parent: a reader that holds the parent only must
    // not see it as a condition of its own.
    if (
      valueAt(item, "flags.pf2e.grantedBy") != null ||
      valueAt(item.system, "references.parent") != null
    )
      continue;
    const slug = valueAt(item.system, "slug");
    if (
      typeof slug !== "string" ||
      slug.length > MAX_WORD ||
      !CONDITION_SLUG.test(slug) ||
      slug === "persistent-damage"
    )
      continue;
    const raw = valueAt(item.system, "value.value");
    const value =
      Number.isSafeInteger(raw) && (raw as number) >= 1
        ? Math.min(raw as number, MAX_CONDITION_VALUE)
        : 1;
    conditions[slug] = Math.max(conditions[slug] ?? 0, value);
  }
  bounded(Object.keys(conditions), MAX_READ_CONDITIONS, "conditions");
  const actorId = docId(actor);
  const encounter = contentsOf(gameCombats()).some(
    (combat) =>
      (combat.round ?? 0) > 0 &&
      contentsOf(combat.combatants).some((c) => c.actorId === actorId),
  );
  const { automation, automationModules } = readAutomation();
  return {
    effects: bounded(effects, MAX_READ_EFFECTS, "effects"),
    persistent: bounded(persistent, MAX_READ_PERSISTENT, "persistent"),
    encounter,
    automation,
    automationModules,
    conditions,
  };
}
