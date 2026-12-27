import { MODULE_ID } from "../constants.js";
import { foundryHooks, type Dict } from "../foundry/runtime.js";
import { RpcError } from "../rpc/errors.js";
import { newDocumentId, stampedCard, type CardMessage } from "./chatCards.js";

/** What the module lays on a card at its birth: its stamp, with the result the
 * reply gives, and what else it changes of it. */
interface Birth<T> {
  stamp: Dict & { eventId: string; lane: string; result: T };
  changes: Dict;
}

/**
 * Runs `roll`, a call by which a system rolls AND posts its own card, and
 * stamps that card before it exists. `isOurs` knows it among every message
 * created meanwhile. Answers the stamped result once the card is on the chat.
 *
 * Without one: `refused` when no card was made, so the app may roll its own
 * dice; `procedure_failed`, the outcome unknown, when the system rolled a card
 * that was not recognised. `onSilence` says why nothing was rolled.
 */
export async function stampedAtBirth<T extends object>(
  isOurs: (doc: CardMessage) => boolean,
  birth: (doc: CardMessage, messageId: string) => Birth<T>,
  roll: () => Promise<unknown>,
  refused: (why: string) => RpcError,
  onSilence: () => RpcError,
): Promise<T> {
  const hooks = foundryHooks();
  if (!hooks)
    throw new RpcError("unsupported_runtime", "Foundry Hooks are unavailable");
  let isSeen = false;
  let stamp: Birth<T>["stamp"] | undefined;
  const hookId = hooks.on(
    "preCreateChatMessage",
    (doc: CardMessage, _data: Dict, options: Dict) => {
      if (isSeen || !isOurs(doc)) return;
      isSeen = true;
      try {
        const messageId = newDocumentId();
        const born = birth(doc, messageId);
        options.keepId = true; // the id its stamped result names
        doc.updateSource?.({
          _id: messageId,
          ...born.changes,
          [`flags.${MODULE_ID}`]: born.stamp,
        });
        stamp = born.stamp;
      } catch {
        // Never a card the app cannot read back: the roll is refused.
        return false;
      }
    },
  );
  let rolled: unknown;
  let failure: unknown;
  try {
    rolled = await roll();
  } catch (error) {
    failure = error; // what follows a card already posted may fail
  } finally {
    hooks.off?.("preCreateChatMessage", hookId);
  }
  if (stamp && stampedCard(stamp.eventId, stamp.lane)) return stamp.result;
  if (failure) throw failure;
  if (!rolled) throw onSilence();
  if (isSeen) throw refused("Foundry did not create the card");
  // Its card is on the chat without our stamp: never a second roll.
  throw new RpcError("procedure_failed", "the card could not be recognised");
}
