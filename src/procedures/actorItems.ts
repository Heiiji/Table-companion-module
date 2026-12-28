import { MODULE_ID } from "../constants.js";
import { gameItems, gamePacks } from "../foundry/runtime.js";
import { KNIGHT_EQUIPMENT_CROSSWALK_V14_0_1 } from "../refdata/knightCompendiumCrosswalkV14_0_1.js";
import { KNIGHT_WEAPON_CROSSWALK_V14_0_1 } from "../refdata/knightWeaponCrosswalkV14_0_1.js";
import { RpcError } from "../rpc/errors.js";
import type { Procedure } from "../rpc/registry.js";
import { pairedAgentUser } from "../setup/identity.js";
import { paragraphsHtml } from "../util/html.js";
import {
  compendiumAvailabilityWarning,
  foldArmourTwins,
  isArmourOf,
} from "./actorUpsert.equipment.js";
import { readable } from "./compendium.js";
import {
  assertKnightUpsertAuthority,
  canonicalDigest,
  contentsOf,
  docId,
  FLAG_KEYS,
  flagValue,
  linkedActor,
  takeoverPatch,
  bindingOf,
  sameCharacter,
  type ActorLike,
  type Dict,
} from "./upsertShared.js";
import {
  type ItemDoc,
  isDict,
  sameName,
  readFields,
  holds,
  sameField,
  armourGuarded,
} from "./actorItems.read.js";
import {
  type ItemKind,
  FOUNDRY_TYPE,
  type ItemSourceV1,
  type ItemFieldsV1,
  type ActorItemsOpV1,
  validateKnightActorItemsV1,
  PROCEDURE,
  ACTOR_TYPE,
  type ActorItemsResultV1,
  OVERDRIVES,
  SLOT_KEYS,
  SLOTS,
} from "./actorItems.validate.js";
import { fieldPatch, weaponFill } from "./actorItems.patch.js";

/**
 * Modules and weapons of a linked Knight player character
 * (`actor.items.v1`), one op per request: `add`, `update` or `remove` one
 * Item. Targeting is `actor.resources.v1`'s (the bound Actor, else the unbound
 * Knight Actor the app names); nothing is created, bound or matched by name.
 *
 * Each op converges on its own, so a re-send is harmless: an `add` whose
 * `entryId` already flags an Item updates that Item; an `update` is a
 * compare-and-set on the fields it moves (`item_conflict` when Foundry moved
 * one first, `item_missing` when the Item is gone); a `remove` of a missing
 * Item is applied, of a renamed one is `item_conflict`. Only the Item named by
 * id or `entryId` is ever touched. Created Items carry the `entryId` flag and
 * never the equipment-catalog flags, so `actor.upsert.v1` never reconciles
 * them away (its equipment step adopts the armour by type instead).
 *
 * The armour (kind `armour`, `add` only) is the actor's FIRST `armure` Item,
 * the one the Knight system reads. The same armour already there (made by
 * actor.upsert's equipment step, or copied by hand from the same compendium
 * document) is adopted: its flags gain the entry id. Another one is replaced: compare-and-set on its
 * name (`expectedName`), refused with `armour_guarded` when it holds what a
 * delete would lose for good (applied evolutions, their archives, an active
 * capacity) unless `force` is set, then deleted and the new armour created.
 * A re-send after a failure between the delete and the create finds no armour
 * and creates it; a re-send after the create finds it flagged and writes
 * nothing. It never writes `system.wear` nor any other Item.
 */

// ------------------------------------------------------------- the procedure

const entryFlagPath = `flags.${MODULE_ID}.${FLAG_KEYS.entryId}`;

function actorItems(actor: ActorLike): ItemDoc[] {
  return contentsOf(actor.items) as ItemDoc[];
}

/** The Item to write, refused when it is not of the op's kind. */
function ofKind(item: ItemDoc, kind: ItemKind): ItemDoc {
  if (item.type !== FOUNDRY_TYPE[kind])
    throw new RpcError("item_conflict", `the Item is not a ${kind}`);
  return item;
}

async function applyPatch(item: ItemDoc, patch: Dict): Promise<void> {
  if (Object.keys(patch).length === 0) return;
  if (typeof item.update !== "function")
    throw new RpcError("unsupported_runtime", "Item.update is unavailable");
  await item.update(patch);
}

function dropped(): never {
  throw new RpcError(
    "procedure_failed",
    `${PROCEDURE}: Foundry did not apply the update`,
  );
}

/** A dotted update as the nested source `createEmbeddedDocuments` takes. */
function expand(patch: Dict): Dict {
  const out: Dict = {};
  for (const [path, value] of Object.entries(patch)) {
    const parts = path.split(".");
    let node = out;
    for (const part of parts.slice(0, -1))
      node = (node[part] = isDict(node[part]) ? node[part] : {}) as Dict;
    node[parts.at(-1)!] = value;
  }
  return out;
}

/** The source document an `add` copies, or undefined when it must be built. */
async function copiedSource(
  source: ItemSourceV1,
  kind: ItemKind,
): Promise<{ raw: unknown; level?: number } | undefined> {
  if ("custom" in source) return undefined;
  if ("live" in source) {
    // The read lanes' visibility: only what the paired service user may
    // observe is copied; anything else is built from the app's fields.
    const { pack, docId: id } = source.live;
    const agent = pairedAgentUser();
    if (pack === "") {
      const doc = gameItems()?.get?.(id);
      return agent && doc?.testUserPermission?.(agent, "OBSERVER") === true
        ? { raw: doc.toObject() }
        : undefined;
    }
    const compendium = gamePacks()?.get(pack);
    if (!compendium || !readable(compendium, agent)) return undefined;
    const doc = await compendium.getDocument(id);
    return doc ? { raw: doc.toObject() } : undefined;
  }
  if (kind === "weapon") {
    // A weapon copies the one document that carries its first attack.
    const weapon = KNIGHT_WEAPON_CROSSWALK_V14_0_1[source.catalogId];
    if (!weapon || compendiumAvailabilityWarning() !== null) return undefined;
    const doc = await gamePacks()
      ?.get(weapon.pack)
      ?.getDocument(weapon.documentId);
    return doc ? { raw: doc.toObject() } : undefined;
  }
  const mapped = KNIGHT_EQUIPMENT_CROSSWALK_V14_0_1[source.catalogId];
  // One app row is one Item: a catalog entry made of several documents, or
  // of another type, is built instead.
  if (
    mapped?.length !== 1 ||
    mapped[0].itemType !== FOUNDRY_TYPE[kind] ||
    compendiumAvailabilityWarning() !== null
  )
    return undefined;
  const doc = await gamePacks()
    ?.get(mapped[0].pack)
    ?.getDocument(mapped[0].documentId);
  return doc
    ? { raw: doc.toObject(), level: mapped[0].moduleLevel }
    : undefined;
}

async function addItem(
  actor: ActorLike,
  add: Extract<ActorItemsOpV1, { add: unknown }>["add"],
  warnings: string[],
): Promise<string> {
  // Foundry's duplication copies the flag: the lowest id is the one.
  const flagged = actorItems(actor)
    .filter((item) => flagValue(item, FLAG_KEYS.entryId) === add.entryId)
    .sort((a, b) =>
      docId(a) < docId(b) ? -1 : docId(a) > docId(b) ? 1 : 0,
    )[0];
  if (flagged) {
    // A re-send: the Item is already there, so the add converges as an
    // update; a weapon only fills what Foundry does not carry.
    const item = ofKind(flagged, add.kind);
    await applyPatch(
      item,
      add.kind === "weapon"
        ? weaponFill(item, add.item, warnings)
        : fieldPatch(item, add.kind, add.item, false, warnings),
    );
    return docId(item);
  }
  if (typeof actor.createEmbeddedDocuments !== "function")
    throw new RpcError(
      "unsupported_runtime",
      "Actor.createEmbeddedDocuments is unavailable",
    );
  const copy = await copiedSource(add.source, add.kind);
  const type = FOUNDRY_TYPE[add.kind];
  let source: Dict;
  if (copy && isDict(copy.raw) && copy.raw.type === type) {
    source = { ...copy.raw };
    delete source._id;
    delete source._stats;
    delete source.folder;
    delete source.ownership;
  } else {
    warnings.push("item_built");
    // A weapon is created whole, so a re-send never meets a half-built one.
    source =
      add.kind === "weapon"
        ? expand(fieldPatch({ system: {} }, add.kind, add.item, true, warnings))
        : { name: add.item.name, type, system: {} };
    source.type = type;
  }
  // Only the entry identity: never the equipment-catalog flags, which would
  // hand the Item to actor.upsert's reconciliation.
  source.flags = {
    ...(isDict(source.flags) ? source.flags : {}),
    [MODULE_ID]: { [FLAG_KEYS.entryId]: add.entryId },
  };
  const created = await actor.createEmbeddedDocuments("Item", [source]);
  const item =
    (Array.isArray(created)
      ? (created[0] as ItemDoc | undefined)
      : undefined) ??
    actorItems(actor).find(
      (i) => flagValue(i, FLAG_KEYS.entryId) === add.entryId,
    );
  if (!item) throw new Error("Foundry did not return the created Item");
  if (add.kind === "weapon") {
    if (!warnings.includes("item_built"))
      await applyPatch(item, weaponFill(item, add.item, warnings));
    return docId(item);
  }
  const fields =
    add.item.level === undefined && copy?.level !== undefined
      ? { ...add.item, level: copy.level }
      : add.item;
  await applyPatch(
    item,
    fieldPatch(
      item,
      add.kind,
      fields,
      warnings.includes("item_built"),
      warnings,
    ),
  );
  return docId(item);
}

/** The `armure` source built from the app's fields: no capacities, no
 * evolutions. */
function builtArmour(f: ItemFieldsV1): Dict {
  const overdrives: Dict = {};
  for (const key of f.overdrives!) {
    const [aspect, , c] = OVERDRIVES[key].split(".");
    ((overdrives[aspect] ??= { liste: {} }) as { liste: Dict }).liste[c] = {
      value: 1,
    };
  }
  return {
    name: f.name,
    type: FOUNDRY_TYPE.armour,
    system: {
      generation: f.generation,
      armure: { base: f.armourBase },
      energie: { base: f.energyBase },
      champDeForce: { base: f.forceFieldBase },
      slots: Object.fromEntries(
        SLOT_KEYS.map((k) => [SLOTS[k], { value: f.slots![k] }]),
      ),
      overdrives,
      description: paragraphsHtml(f.description!),
    },
  };
}

async function addArmour(
  actor: ActorLike,
  add: Extract<ActorItemsOpV1, { add: unknown }>["add"],
  warnings: string[],
): Promise<string> {
  const catalogId = (add.source as { catalogId: string }).catalogId;
  // Module-made twins of one armour (an older module's two lanes) are folded
  // into one first, so a stuck lane heals at its next add.
  const armours = (await foldArmourTwins(actor, warnings)) as ItemDoc[];
  const [current] = armours;
  if (
    armours.length === 1 &&
    flagValue(current, FLAG_KEYS.entryId) === add.entryId &&
    flagValue(current, FLAG_KEYS.armourCatalogId) === catalogId
  )
    return docId(current);
  if (armours.length > 1)
    throw new RpcError(
      "item_conflict",
      `the Actor carries several armours (${armours.map(docId).join(", ")}): the Knight system reads only the first`,
    );
  // The same armour made by actor.upsert's equipment step, or copied by hand
  // from the same compendium document, is adopted, never replaced: the entry
  // id and catalog id are stamped, every other flag kept.
  if (
    current &&
    isArmourOf(current, catalogId) &&
    [undefined, add.entryId].includes(
      flagValue(current, FLAG_KEYS.entryId) as string | undefined,
    )
  ) {
    if (typeof actor.updateEmbeddedDocuments !== "function")
      throw new RpcError(
        "unsupported_runtime",
        "Actor.updateEmbeddedDocuments is unavailable",
      );
    await actor.updateEmbeddedDocuments("Item", [
      {
        _id: docId(current),
        [entryFlagPath]: add.entryId,
        [`flags.${MODULE_ID}.${FLAG_KEYS.armourCatalogId}`]: catalogId,
      },
    ]);
    return docId(current);
  }
  if (current) {
    if (
      add.expectedName === undefined ||
      !sameName(current, add.expectedName, true)
    )
      throw new RpcError("item_conflict", "the armour changed in Foundry");
    if (armourGuarded(current)) {
      if (add.force !== true)
        throw new RpcError(
          "armour_guarded",
          "the armour has evolutions, archives or an active capacity",
        );
      warnings.push("armour_replaced_guarded");
    }
    if (typeof actor.deleteEmbeddedDocuments !== "function")
      throw new RpcError(
        "unsupported_runtime",
        "Actor.deleteEmbeddedDocuments is unavailable",
      );
  }
  if (typeof actor.createEmbeddedDocuments !== "function")
    throw new RpcError(
      "unsupported_runtime",
      "Actor.createEmbeddedDocuments is unavailable",
    );
  const mapped = KNIGHT_EQUIPMENT_CROSSWALK_V14_0_1[catalogId][0];
  const doc =
    compendiumAvailabilityWarning() === null
      ? await gamePacks()?.get(mapped.pack)?.getDocument(mapped.documentId)
      : undefined;
  const fromCompendium = gameItems()?.fromCompendium;
  // fromCompendium stamps `_stats.compendiumSource` (the Item's identity).
  const raw = doc
    ? typeof fromCompendium === "function"
      ? fromCompendium.call(gameItems(), doc)
      : doc.toObject()
    : undefined;
  let source: Dict;
  if (isDict(raw) && raw.type === FOUNDRY_TYPE.armour) {
    source = { ...raw, name: add.item.name };
    delete source._id;
    delete source.folder;
    delete source.ownership;
  } else {
    warnings.push("item_built");
    source = builtArmour(add.item);
  }
  // Never the equipment-catalog flags, which would hand the armour to
  // actor.upsert's reconciliation.
  source.flags = {
    ...(isDict(source.flags) ? source.flags : {}),
    [MODULE_ID]: {
      [FLAG_KEYS.entryId]: add.entryId,
      [FLAG_KEYS.armourCatalogId]: catalogId,
    },
  };
  // The new armour is fully prepared above: only now is the old one deleted, so
  // a swap that cannot be built never leaves the Actor without its armour.
  if (current) await actor.deleteEmbeddedDocuments!("Item", [docId(current)]);
  const created = await actor.createEmbeddedDocuments("Item", [source]);
  const item =
    (Array.isArray(created)
      ? (created[0] as ItemDoc | undefined)
      : undefined) ??
    actorItems(actor).find(
      (i) => flagValue(i, FLAG_KEYS.armourCatalogId) === catalogId,
    );
  if (!item) throw new Error("Foundry did not return the created Item");
  return docId(item);
}

export const actorItemsV1: Procedure = async (payload) => {
  const req = validateKnightActorItemsV1(payload);
  assertKnightUpsertAuthority(PROCEDURE);
  const digest = await canonicalDigest(req);
  const actor = await linkedActor(req, ACTOR_TYPE, { takeover: true });
  const warnings: string[] = [];
  // Another table's Actor is taken over first: this lane writes Items, not
  // the Actor, so the binding rides an update of its own, checked by reading
  // the binding back (Foundry drops a refused update without an error).
  const takeover = takeoverPatch(actor, req);
  if (takeover) {
    await actor.update(takeover);
    if (!sameCharacter(bindingOf(actor), req))
      throw new RpcError(
        "procedure_failed",
        `${PROCEDURE}: Foundry did not apply the update`,
      );
    warnings.push("binding_taken_over");
  }
  const result = (itemId: string): ActorItemsResultV1 => ({
    schemaVersion: 1,
    resultDocId: docId(actor),
    outcome: "updated",
    appliedDigest: digest,
    warnings,
    itemId,
  });
  const op = req.op;
  if ("add" in op)
    return result(
      op.add.kind === "armour"
        ? await addArmour(actor, op.add, warnings)
        : await addItem(actor, op.add, warnings),
    );

  const { itemId, kind } = "update" in op ? op.update : op.remove;
  const found = actorItems(actor).find((item) => docId(item) === itemId);
  if ("remove" in op) {
    if (!found) return result(itemId);
    const item = ofKind(found, kind);
    if (!sameName(item, op.remove.expectedName, true))
      throw new RpcError("item_conflict", "the Item was renamed in Foundry");
    if (typeof actor.deleteEmbeddedDocuments !== "function")
      throw new RpcError(
        "unsupported_runtime",
        "Actor.deleteEmbeddedDocuments is unavailable",
      );
    await actor.deleteEmbeddedDocuments("Item", [itemId]);
    // Foundry drops a refused deletion without an error.
    if (actorItems(actor).some((item) => docId(item) === itemId)) dropped();
    return result(itemId);
  }

  const { item: fields, expected, entryId } = op.update;
  if (!found) throw new RpcError("item_missing", "the Item no longer exists");
  const item = ofKind(found, kind);
  const current = readFields(item, kind) as Dict;
  // An update that already landed (a re-send after a timeout) is applied, not
  // a conflict: only the entry stamp, if still missing, is written.
  if (
    Object.entries(fields).every(([key, v]) => holds(item, current, key, v))
  ) {
    if (entryId !== undefined && flagValue(item, FLAG_KEYS.entryId) !== entryId)
      await applyPatch(item, { [entryFlagPath]: entryId });
    return result(itemId);
  }
  for (const [key, value] of Object.entries(expected))
    if (
      key === "name"
        ? !sameName(item, value, true)
        : !sameField(key, current[key], value)
    )
      throw new RpcError("item_conflict", `the Item's ${key} moved in Foundry`);
  const patch = fieldPatch(item, kind, fields, false, warnings);
  if (entryId !== undefined) patch[entryFlagPath] = entryId;
  // Not every field reads back (a description, a value Foundry prepares), so
  // a stamp of this write rides the patch and proves it landed.
  const stamp = Object.keys(patch).some((key) => key !== entryFlagPath)
    ? crypto.randomUUID()
    : undefined;
  if (stamp) patch[`flags.${MODULE_ID}.${FLAG_KEYS.writeStamp}`] = stamp;
  await applyPatch(item, patch);
  const after = actorItems(actor).find((i) => docId(i) === itemId) ?? item;
  if (stamp && flagValue(after, FLAG_KEYS.writeStamp) !== stamp) dropped();
  return result(itemId);
};
