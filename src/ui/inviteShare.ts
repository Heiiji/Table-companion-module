import { CHANNEL, INVITE_TAG } from "../constants.js";
import {
  foundryGame,
  foundryHooks,
  gameSocket,
  gameUsers,
  type UserLike,
} from "../foundry/runtime.js";
import { isServiceUserId, userById } from "../setup/identity.js";
import { parseJoinInvite, type JoinInvite } from "../setup/invite.js";
import { escapeHtml } from "../util/html.js";
import { localize, log } from "../util/log.js";
import { joinLink, qrImg } from "./links.js";
import { announce, createWindow, paint, type ModuleWindow } from "./window.js";

/**
 * « Show to players »: a Gamemaster's browser sends the invite over the module
 * socket to the connected players, and each browser draws its own window.
 *
 * Foundry's server attests who sent a frame, so one is applied only when that
 * sender is a Gamemaster. The code and the key stay in memory on both sides.
 */

type InviteFrame =
  /** `update`: the invite changed; a player who closed the window keeps it
   * closed. */
  | { kind: "show" | "update"; invite: JoinInvite }
  | { kind: "hide" }
  /** A player's browser that just loaded: is an invite on show? */
  | { kind: "ask" };

/** Parse a raw socket payload as an invite frame, or null. */
export function parseInviteFrame(raw: unknown): InviteFrame | null {
  if (typeof raw !== "object" || raw === null) return null;
  const kind = (raw as Record<string, unknown>)[INVITE_TAG];
  if (kind === "hide" || kind === "ask") return { kind };
  if (kind !== "show" && kind !== "update") return null;
  const invite = parseJoinInvite(raw);
  return invite && { kind, invite };
}

// --- The Gamemaster's side -------------------------------------------------

/** What this browser is showing, and to whom. */
let sharing: { invite: JoinInvite; users: string[] } | null = null;

function connectedPlayers(): string[] {
  return (gameUsers()?.contents ?? [])
    .filter((u) => u.active && !u.isGM && !isServiceUserId(u.id))
    .map((u) => u.id ?? "");
}

function send(kind: "show" | "update", invite: JoinInvite, users: string[]) {
  // To these players only: not to the backend's user, nor other Gamemasters.
  gameSocket()?.emit(
    CHANNEL,
    { [INVITE_TAG]: kind, ...invite },
    { recipients: users },
  );
}

/** Show the invite to every connected player. False when there is none. */
export function showInvite(invite: JoinInvite): boolean {
  const users = connectedPlayers();
  if (users.length === 0) return false;
  sharing = { invite, users };
  send("show", invite, users);
  return true;
}

/** Answer a player who arrived after the click, and nobody else: they learn only
 * what every other player is being shown. */
function answer(senderId: string): void {
  const user = userById(senderId);
  if (!sharing || !user || user.isGM || isServiceUserId(senderId)) return;
  if (!sharing.users.includes(senderId)) sharing.users.push(senderId);
  send("show", sharing.invite, [senderId]);
}

/** Close it on every player's screen. The frame carries nothing private. */
export function hideInvite(): void {
  if (!sharing) return;
  sharing = null;
  gameSocket()?.emit(CHANNEL, { [INVITE_TAG]: "hide" });
}

/** How many connected players were shown the invite, or null when it is not
 * shown. */
export function sharedWith(): number | null {
  if (!sharing) return null;
  const now = new Set(connectedPlayers());
  return sharing.users.filter((id) => now.has(id)).length;
}

/** Follow the backend: an invite that changed is sent again, one that closed
 * (or went stale) is hidden. */
export function syncInvite(invite: JoinInvite | null): void {
  if (!sharing) return;
  if (!invite) return hideInvite();
  const shown = sharing.invite;
  if (
    shown.code === invite.code &&
    shown.tableKey === invite.tableKey &&
    shown.tableName === invite.tableName
  )
    return;
  sharing = { ...sharing, invite };
  send("update", invite, sharing.users);
}

// --- The players' side -----------------------------------------------------

/** The window's content. PURE; every Gamemaster string is escaped. */
export function playerInviteHtml(invite: JoinInvite): string {
  const title = invite.tableName
    ? `${escapeHtml(localize("setup.join.title"))} <br>${escapeHtml(invite.tableName)}`
    : escapeHtml(localize("setup.join.titleUnnamed"));
  return (
    `<div class="tca-main">` +
    `<h2 tabindex="-1">${title}</h2>` +
    qrImg(joinLink(invite), localize("setup.invite.qr")) +
    `<p>${escapeHtml(localize("setup.join.type"))}</p>` +
    `<div class="tca-code">${escapeHtml(invite.code)}</div>` +
    `</div>`
  );
}

let shown: { win: ModuleWindow; by: string } | null = null;

function closeWindow(): void {
  const { win } = shown ?? {};
  shown = null;
  void win?.close();
}

function openWindow(invite: JoinInvite, by: string): void {
  const html = playerInviteHtml(invite);
  if (shown) {
    shown.by = by;
    paint(shown.win, html);
    shown.win.bringToFront?.();
    return;
  }
  const win = createWindow({
    cls: "tca-join",
    width: 460,
    html,
    onClose: () => {
      if (shown?.win === win) shown = null;
    },
  });
  shown = { win, by };
  // The focus stays where it is: the player may be typing in the chat.
  win.render({ force: true }).then(
    () =>
      announce(
        win,
        invite.tableName
          ? `${localize("setup.join.title")} ${invite.tableName}`
          : localize("setup.join.titleUnnamed"),
      ),
    (err: unknown) => {
      if (shown?.win === win) shown = null;
      log.error("could not open the invite window", err);
    },
  );
}

/** Every client, at `ready`: apply a Gamemaster's invite frames, and ask for the
 * one already on show. */
export function startInviteListener(): void {
  gameSocket()?.on(CHANNEL, (raw, senderId) => {
    const frame = parseInviteFrame(raw);
    if (!frame || typeof senderId !== "string") return;
    const isGM = foundryGame()?.user?.isGM;
    if (frame.kind === "ask") return isGM ? answer(senderId) : undefined;
    if (!userById(senderId)?.isGM) return;
    if (isGM) {
      // Hidden from another Gamemaster's tab: this one shows it no more either.
      if (frame.kind === "hide") sharing = null;
      return;
    }
    try {
      if (frame.kind === "hide") closeWindow();
      else if (frame.kind === "show" || shown)
        openWindow(frame.invite, senderId);
    } catch (err) {
      log.error("could not show the invite", err);
    }
  });
  // Nobody is left to hide or update it once that Gamemaster is gone.
  foundryHooks()?.on("userConnected", (user: UserLike, connected: boolean) => {
    if (!connected && shown && user.id === shown.by) closeWindow();
  });
  if (foundryGame()?.user?.isGM) return;
  const gms = (gameUsers()?.contents ?? [])
    .filter((u) => u.active && u.isGM)
    .map((u) => u.id ?? "");
  if (gms.length > 0)
    gameSocket()?.emit(CHANNEL, { [INVITE_TAG]: "ask" }, { recipients: gms });
}
