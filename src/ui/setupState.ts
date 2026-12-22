import { CLOCK_SKEW_WARN_MS, LINK_STALE_MS } from "../constants.js";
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
  lastHelloAt: number | null;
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
  | { kind: "closed"; tableName?: string };

/** The one thing the window shows: the first that holds, from « nothing can
 * work » to « ready ». */
export function setupState(f: SetupFacts): SetupState {
  if (f.support === "insecure-context") return { kind: "insecure" };
  if (f.support !== "ok") return { kind: "problem", problem: "browser" };
  if (!f.hasUser) return { kind: "noUser" };
  if (f.password !== null) return { kind: "phone", password: f.password };
  if (f.pending) return { kind: "request", ...f.pending };
  const problem = linkProblem(f);
  if (problem === "otherGm")
    return { kind: "problem", problem, gm: f.otherGm ?? "" };
  if (problem) return { kind: "problem", problem };
  if (f.invite?.join) return { kind: "open", invite: f.invite.join };
  return { kind: "closed", tableName: f.invite?.tableName };
}

function linkProblem(f: SetupFacts): Problem | null {
  // Before the pairing: past the freshness window nothing gets through, so a
  // drifted clock would read as a link that never completes.
  if (f.online && Math.abs(f.skewMs ?? 0) > CLOCK_SKEW_WARN_MS) return "clock";
  if (!f.paired) {
    if (!f.online) return "unlinked";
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
  if (f.lastHelloAt === null || f.now - f.lastHelloAt >= LINK_STALE_MS)
    return "silent";
  return null;
}
