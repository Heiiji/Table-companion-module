import { MODULE_ID } from "../constants.js";
import { gameActors, gameUsers, type UserLike } from "../foundry/runtime.js";
import { RpcError } from "../rpc/errors.js";
import type { Procedure } from "../rpc/registry.js";
import { serialByKey } from "../rpc/serial.js";
import { pairedAgentUserId } from "../setup/identity.js";
import {
  FLAG_KEYS,
  OWNERSHIP_OWNER,
  SCHEMA_VERSION,
  alreadyApplied,
  assertGMResponder,
  bindingId,
  canonicalDigest,
  docId,
  documentId,
  foundryId,
  identifier,
  invalid,
  liveSequence,
  ownershipReplacement,
  parseStoredResult,
  record,
  type ActorLike,
  type StoredResultV1,
} from "./upsertShared.js";

/**
 * Who plays a world Actor (`actor.owner.v1`), as the companion app's
 * Gamemaster decided it: `userId` gets OWNER on that Actor and takes it as
 * their character when they have none; `previousUserId` loses its own
 * ownership entry and, if this Actor was their character, that too. Either may
 * be null (nobody). Any system.
 *
 * Never touched: a Gamemaster, the paired Companion user, the default
 * ownership, any other user's entry. Nothing is deleted.
 */

const PROCEDURE = "actor.owner.v1";

export interface ActorOwnerV1 {
  schemaVersion: 1;
  worldId: string;
  tableId: string;
  characterId: string;
  expectedActorId: string;
  sequence: number;
  userId: string | null;
  previousUserId: string | null;
}

export function validateActorOwnerV1(payload: unknown): ActorOwnerV1 {
  const p = record(payload, "actorOwner", [
    "schemaVersion",
    "worldId",
    "tableId",
    "characterId",
    "expectedActorId",
    "sequence",
    "userId",
    "previousUserId",
  ]);
  if (p.schemaVersion !== SCHEMA_VERSION) invalid("schemaVersion must be 1");
  const user = (value: unknown, path: string) =>
    value === null || value === undefined
      ? null
      : identifier(value, path, foundryId);
  const req: ActorOwnerV1 = {
    schemaVersion: 1,
    worldId: identifier(p.worldId, "worldId", bindingId),
    tableId: identifier(p.tableId, "tableId", bindingId),
    characterId: identifier(p.characterId, "characterId", bindingId),
    expectedActorId: identifier(
      p.expectedActorId,
      "expectedActorId",
      documentId,
    ),
    sequence: liveSequence(p),
    userId: user(p.userId, "userId"),
    previousUserId: user(p.previousUserId, "previousUserId"),
  };
  if (req.userId === null && req.previousUserId === null)
    invalid("userId or previousUserId must name a user");
  return req;
}

/** The id of a user's character (the Actor document, or its bare id). */
function characterOf(user: UserLike): string {
  const c = user.character;
  return typeof c === "string" ? c : docId(c);
}

/** Set a user's character and check Foundry applied it: it drops a refused
 * update without an error. */
async function setCharacter(
  user: UserLike,
  actorId: string | null,
  name: string,
): Promise<void> {
  await user.update?.({ character: actorId });
  if (characterOf(user) !== (actorId ?? ""))
    throw new RpcError(
      "procedure_failed",
      `Foundry did not set the character of a user for the Actor "${name}"`,
    );
}

/** One owner change at a time: two of them may name the same user. */
const inOrder = serialByKey();

export const actorOwnerV1: Procedure = async (payload) => {
  const req = validateActorOwnerV1(payload);
  assertGMResponder(PROCEDURE);
  return inOrder("owner", () => apply(req));
};

async function apply(req: ActorOwnerV1): Promise<StoredResultV1> {
  const actor = gameActors()?.get(req.expectedActorId) as ActorLike | undefined;
  if (!actor)
    throw new RpcError(
      "actor_not_found",
      `no world Actor ${req.expectedActorId}`,
    );
  const name = actor.name ?? req.expectedActorId;
  const id = docId(actor);
  const digest = await canonicalDigest(req);

  // The sequence is the app's, per character: a record left by another
  // character of the app says nothing about this one.
  const stored = parseStoredResult(actor, FLAG_KEYS.actorOwner);
  if (
    stored &&
    stored.flag.tableId === req.tableId &&
    stored.flag.characterId === req.characterId &&
    alreadyApplied(stored.result, req.sequence, digest, "sequence")
  )
    return stored.result;

  const warnings: string[] = [];
  const untouchable = (userId: string, user: UserLike | undefined) => {
    if (!user?.isGM && userId !== pairedAgentUserId()) return false;
    warnings.push("user_untouched:gamemaster_or_companion");
    return true;
  };
  let next: { id: string; user: UserLike } | undefined;
  if (req.userId !== null) {
    const user = gameUsers()?.get(req.userId);
    if (!user)
      throw new RpcError(
        "user_not_found",
        `no user ${req.userId} to play the Actor "${name}"`,
      );
    if (!untouchable(req.userId, user)) next = { id: req.userId, user };
  }
  // A previous user deleted since keeps only an orphan entry, removed too.
  let previous: { id: string; user: UserLike | undefined } | undefined;
  if (req.previousUserId !== null && req.previousUserId !== req.userId) {
    const user = gameUsers()?.get(req.previousUserId);
    if (!untouchable(req.previousUserId, user))
      previous = { id: req.previousUserId, user };
  }

  const ownership: Record<string, unknown> = { ...actor.ownership };
  if (previous) delete ownership[previous.id];
  if (next) ownership[next.id] = OWNERSHIP_OWNER;

  // Users first, the Actor and its record last, in one update: a failure
  // part-way leaves the sequence unrecorded and the retry finishes.
  if (previous?.user && characterOf(previous.user) === id)
    await setCharacter(previous.user, null, name);
  if (next && characterOf(next.user) === "")
    await setCharacter(next.user, id, name);

  const result: StoredResultV1 = {
    schemaVersion: 1,
    resultDocId: id,
    outcome: "updated",
    appliedRevision: req.sequence,
    appliedDigest: digest,
    warnings,
  };
  const changed =
    (previous !== undefined && previous.id in (actor.ownership ?? {})) ||
    (next !== undefined && actor.ownership?.[next.id] !== OWNERSHIP_OWNER);
  await actor.update({
    ...(changed && { ownership: ownershipReplacement(actor, ownership) }),
    [`flags.${MODULE_ID}.${FLAG_KEYS.actorOwner}`]: {
      ...result,
      tableId: req.tableId,
      characterId: req.characterId,
    },
  });
  if (
    parseStoredResult(actor, FLAG_KEYS.actorOwner)?.result.appliedDigest !==
      digest ||
    (next && actor.ownership?.[next.id] !== OWNERSHIP_OWNER) ||
    (previous && actor.ownership?.[previous.id] !== undefined)
  )
    throw new RpcError(
      "procedure_failed",
      `Foundry did not apply the owner change of the Actor "${name}"`,
    );
  return result;
}
