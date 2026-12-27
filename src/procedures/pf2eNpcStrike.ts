import { MODULE_ID } from "../constants.js";
import {
  foundryGame,
  foundryHooks,
  type CombatantLike,
  type Dict,
} from "../foundry/runtime.js";
import { RpcError } from "../rpc/errors.js";
import {
  newDocumentId,
  stampedCard,
  visibilityOf,
  type CardMessage,
} from "./chatCards.js";
import { combatantOf, fighterOf } from "./fighters.js";
import {
  CHECK_LANE,
  PROCEDURE,
  cardContext,
  checkResult,
  dcOf,
  dcValueOf,
  refused,
  skipDialogEvent,
  strikeOf,
  withoutGmTargets,
  type CheckRoll,
  type Pf2eCheckResultV1,
  type Pf2eCheckStampV1,
  type Pf2eCheckV1,
} from "./pf2eCheck.js";

/**
 * A creature's Strike in a combat (`pf2e.check.v1` with `combatant`), rolled
 * by the combatant's own Actor against the target the app names.
 *
 * pf2e posts this card itself: source-derived (pf2e 8.7.0,
 * `strikeFromMeleeItem`), a creature's Strike does not hand its callback the
 * unposted card, as a character's does. It is stamped at birth by a one-shot
 * hook, which knows it by an option this lane adds to the roll and pf2e copies
 * to the card: a Strike the Gamemaster clicks meanwhile is never taken for it.
 *
 * Its readers are the Gamemasters, whatever the request says: a creature's
 * total is not the players' to read. The Gamemaster reveals it in Foundry.
 */

/** PF2e Workbench rolls the damage of a hit by itself, unless the card says
 * not to (its README). The app asks for it (`pf2e.followup.v1`): one card. */
const NO_AUTOMATIC_DAMAGE = {
  "flags.xdy-pf2e-workbench": { noAutoDamageRoll: true },
};

/** The speaker of a combatant's card: pf2e names a token only on the scene the
 * Gamemaster looks at, and the damage would be the world Actor's. */
function speakerOf(c: CombatantLike): Dict {
  const scene = c.token?.parent?.id;
  return c.tokenId && scene
    ? { "speaker.token": c.tokenId, "speaker.scene": scene }
    : {};
}

export async function npcStrike(req: Pf2eCheckV1): Promise<Pf2eCheckResultV1> {
  const { combatant, actor } = fighterOf(
    PROCEDURE,
    req.combatant!,
    req.actorId,
  );
  if (actor.type === "character")
    throw new RpcError(
      "unsupported_runtime",
      `${PROCEDURE}: combatant is for a creature, not a character`,
    );
  const hooks = foundryHooks();
  if (!hooks)
    throw new RpcError(
      "unsupported_runtime",
      `${PROCEDURE}: Foundry Hooks are unavailable`,
    );
  const { strike, roll } = strikeOf(actor, req);
  // A target without a token has no armor class here: no verdict, the app's own.
  const token = req.target ? combatantOf(req.target)?.token : undefined;

  const mark = `${MODULE_ID}:${req.eventId}`;
  let isSeen = false;
  let result: Pf2eCheckStampV1 | undefined;
  let context: Dict = {};
  const { whisper, blind } = visibilityOf("gm", foundryGame()?.user?.id ?? "");
  const hookId = hooks.on(
    "preCreateChatMessage",
    (doc: CardMessage, _data: Dict, options: Dict) => {
      const marks = cardContext(doc).options;
      if (isSeen || !Array.isArray(marks) || !marks.includes(mark)) return;
      isSeen = true;
      context = cardContext(doc);
      try {
        const messageId = newDocumentId();
        result = checkResult(
          req,
          doc.rolls?.[0] as CheckRoll,
          context,
          messageId,
        );
        options.keepId = true; // the id its stamped result names
        doc.updateSource?.({
          _id: messageId,
          whisper,
          blind,
          ...speakerOf(combatant),
          ...NO_AUTOMATIC_DAMAGE,
          [`flags.${MODULE_ID}`]: {
            eventId: req.eventId,
            origin: req.origin,
            lane: CHECK_LANE,
            combatant: req.combatant,
            result,
          },
        });
      } catch {
        // Never a card the app cannot read back: the roll is refused.
        result = undefined;
        return false;
      }
    },
  );
  const run = () =>
    roll({
      rollTwice: req.rollTwice ?? false,
      dc: dcOf(req),
      options: [mark],
      event: skipDialogEvent(),
      ...(token ? { target: { document: token } } : {}),
    });
  let rolled: unknown;
  let failure: unknown;
  try {
    rolled = await (token ? run() : withoutGmTargets(run));
  } catch (error) {
    failure = error; // what follows a card already posted may fail
  } finally {
    hooks.off?.("preCreateChatMessage", hookId);
  }
  if (result && stampedCard(req.eventId, CHECK_LANE))
    return { ...result, dcValue: dcValueOf(context) };
  if (failure) throw failure;
  if (!rolled)
    throw token && (strike.item as { isRanged?: unknown }).isRanged === true
      ? new RpcError(
          "target_out_of_range",
          `${PROCEDURE}: the target is out of the Strike's range`,
        )
      : refused("pf2e did not roll");
  if (isSeen) throw refused("Foundry did not create the card");
  // Its card is on the chat without our stamp: never a second roll.
  throw new RpcError(
    "procedure_failed",
    `${PROCEDURE}: pf2e's card could not be recognised`,
  );
}
