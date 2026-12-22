import { DROP_WARN_INTERVAL_MS } from "../constants.js";
import { log } from "../util/log.js";

/** The backend's event carrying the invite of the table linked to this world. */
const INVITE_EVENT = "table.invite";

/** The backend re-sends the invite about every minute: past this age it is
 * unknown, whatever it said. */
export const INVITE_STALE_MS = 3 * 60_000;

const CODE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;
const TABLE_KEY = /^[A-Za-z0-9_-]{43}$/;
const MAX_NAME_LENGTH = 80;

/** What a player needs to join. The code and the key open the table: they live
 * in memory only, never in a setting, a flag, a chat message or a log. */
export interface JoinInvite {
  code: string;
  tableKey: string;
  tableName?: string;
}

/** The last word of the backend: a joinable invite, a table that is closed, or
 * neither (`none`: the backend knows of no table to open). */
export interface TableInvite {
  join: JoinInvite | null;
  closed: boolean;
  tableName?: string;
}

type Dict = Record<string, unknown>;

/** A table name, or undefined when absent or blank; false on a violation. */
function parseName(v: unknown): string | undefined | false {
  if (v === undefined) return undefined;
  if (typeof v !== "string") return false;
  const name = v.trim();
  return name.length > MAX_NAME_LENGTH ? false : name || undefined;
}

/** The invite in `raw` (`code`, `tableKey`, `tableName`), or null on any
 * violation. Shared by the backend's event and the Gamemaster's broadcast. */
export function parseJoinInvite(raw: unknown): JoinInvite | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { code, tableKey, tableName } = raw as Dict;
  const name = parseName(tableName);
  if (typeof code !== "string" || !CODE.test(code)) return null;
  if (typeof tableKey !== "string" || !TABLE_KEY.test(tableKey)) return null;
  if (name === false) return null;
  return { code, tableKey, ...(name && { tableName: name }) };
}

/** A valid `table.invite` payload, or the kind of violation. The violation never
 * quotes the payload: it is logged. */
function parseTableInvite(payload: unknown): TableInvite | string {
  if (typeof payload !== "object" || payload === null) return "not an object";
  const { v, status, tableName } = payload as Dict;
  if (v !== 1) return "unsupported version";
  const name = parseName(tableName);
  if (name === false) return "invalid table name";
  if (status === "open") {
    const join = parseJoinInvite(payload);
    return join
      ? { join, closed: false, tableName: name }
      : "invalid code or key";
  }
  if (status !== "closed" && status !== "none") return "invalid status";
  return { join: null, closed: status === "closed", tableName: name };
}

/** The last valid `table.invite`, in this browser's memory only. Fed by the
 * channel's event listeners, after the signature, sender and world checks. */
export class InviteStore {
  private last: { invite: TableInvite; at: number } | null = null;
  private lastWarnAt = 0;

  /** The channel event listener: a malformed payload is dropped whole. */
  readonly onEvent = (proc: string, payload: unknown): void => {
    if (proc !== INVITE_EVENT) return;
    const invite = parseTableInvite(payload);
    const now = Date.now();
    if (typeof invite !== "string") {
      this.last = { invite, at: now };
    } else if (now - this.lastWarnAt >= DROP_WARN_INTERVAL_MS) {
      this.lastWarnAt = now;
      log.warn(`dropped table invite: ${invite}`);
    }
  };

  /** The last invite, or null when none arrived for INVITE_STALE_MS (a backend
   * that never sends one, or a link that went quiet). */
  get(): TableInvite | null {
    return this.last && Date.now() - this.last.at < INVITE_STALE_MS
      ? this.last.invite
      : null;
  }
}

/** This browser's store (the backend sends the event to Gamemasters only). */
export const tableInvite = new InviteStore();
