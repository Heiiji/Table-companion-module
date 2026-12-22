import { LINK_STALE_MS, REPLAY_WINDOW_MS } from "../constants.js";
import type { SignatureSupport } from "../rpc/signatureSupport.js";
import type { JoinInvite, TableInvite } from "../setup/invite.js";

/** Everything the window's content depends on, read at one moment. */
export interface SetupFacts {
  now: number;
  /** Whether this browser can verify the backend at all. */
  support: SignatureSupport;
  hasUser: boolean;
  /** The Companion user is logged in to this world. */
  online: boolean;
  /** The password just generated, until the phone used it. */
  password: string | null;
  pending: { userName: string; fingerprint: string } | null;
  /** The Gamemaster ignored a pairing request. */
  ignored: boolean;
  paired: boolean;
  /** The Gamemaster whose browser answers the app, when it is not this one. */
  otherGm: string | null;
  /** This browser has a reply key it signs with. */
  signs: boolean;
  pairingIssue: string | null;
  /** The backend lists the keys it enrolled (it takes several browsers). */
  listsKeys: boolean;
  /** Whether this browser's key is in that list; null when unknown. */
  keyEnrolled: boolean | null;
  skewMs: number | null;
  /** When the backend was last heard, or this page loaded. */
  lastHeardAt: number;
  invite: TableInvite | null;
}

/** What prevents an existing link from working. Each has its own sentence. */
export type Problem =
  | "clock"
  | "linking"
  | "otherGm"
  | "unlinked"
  | "offline"
  | "world"
  | "repair"
  | "enrolling"
  | "browser"
  | "silent";

export type SetupState =
  | { kind: "insecure" }
  | { kind: "noUser" }
  | { kind: "phone"; password: string }
  | { kind: "request"; userName: string; fingerprint: string }
  | { kind: "problem"; problem: Problem; gm?: string }
  | { kind: "open"; invite: JoinInvite }
  | { kind: "closed"; tableName?: string }
  | { kind: "unknown" };

/** The one thing the window shows: the first that holds, from « nothing can
 * work » to « ready ». */
export function setupState(f: SetupFacts): SetupState {
  if (f.support === "insecure-context") return { kind: "insecure" };
  if (f.support !== "ok") return { kind: "problem", problem: "browser" };
  // The app may log in as a user the GM made by hand: then only its request
  // needs an answer.
  if (!f.hasUser && !f.pending) return { kind: "noUser" };
  if (f.hasUser && f.password !== null)
    return { kind: "phone", password: f.password };
  if (f.pending) return { kind: "request", ...f.pending };
  const problem = linkProblem(f);
  if (problem === "otherGm")
    return { kind: "problem", problem, gm: f.otherGm ?? "" };
  if (problem) return { kind: "problem", problem };
  if (f.invite?.join) return { kind: "open", invite: f.invite.join };
  if (f.invite?.closed)
    return { kind: "closed", tableName: f.invite.tableName };
  // No table, a backend that never says, or one that no longer does.
  return { kind: "unknown" };
}

function linkProblem(f: SetupFacts): Problem | null {
  // Before the pairing: past the freshness window nothing gets through, so a
  // drifted clock would read as a link that never completes.
  if (f.online && Math.abs(f.skewMs ?? 0) > REPLAY_WINDOW_MS) return "clock";
  if (!f.paired) {
    if (!f.online || f.ignored) return "unlinked";
    return f.otherGm === null ? "linking" : "otherGm";
  }
  if (!f.online) return "offline";
  if (f.pairingIssue === "world_mismatch") return "world";
  if (f.otherGm === null) {
    // The backend's verdict is about the key of the browser that answers.
    if (f.pairingIssue === "response_key_mismatch")
      return f.listsKeys ? "enrolling" : "repair";
    if (!f.signs) return "browser";
  } else if (f.keyEnrolled === false) return "enrolling";
  if (f.now - f.lastHeardAt < LINK_STALE_MS) return null;
  // Only the browser that answers the app can call it.
  return f.otherGm === null ? "silent" : "otherGm";
}
