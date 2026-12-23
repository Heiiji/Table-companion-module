import { RpcError } from "./errors.js";

/** How long a run may hold the ones behind it. Foundry never answers a write
 * whose acknowledgement a short connection drop lost, so such a run never
 * settles. Far above the request deadline: a write that is only slow must not
 * overlap its own retry, which could add the same items twice. */
const STUCK_RUN_MS = 60_000;

/** Runs the tasks of one key one after the other, other keys beside them. A
 * run that has not settled after STUCK_RUN_MS is given up: the next task
 * starts at once, and the tasks still queued behind the lost run are refused,
 * their callers having long had their timeout. */
export function serialByKey(): <T>(
  key: string,
  task: () => T | Promise<T>,
) => Promise<T> {
  const lanes = new Map<string, { startedAt: number; tail: Promise<void> }>();
  return (key, task) => {
    let lane = lanes.get(key);
    if (!lane || Date.now() - lane.startedAt > STUCK_RUN_MS) {
      lane = { startedAt: Date.now(), tail: Promise.resolve() };
      lanes.set(key, lane);
    }
    const mine = lane;
    const run = mine.tail.then(() => {
      if (lanes.get(key) !== mine)
        throw new RpcError(
          "procedure_timeout",
          "the run this one waited for never settled",
        );
      mine.startedAt = Date.now();
      return task();
    });
    const done = () => {
      if (mine.tail === tail && lanes.get(key) === mine) lanes.delete(key);
    };
    const tail: Promise<void> = run.then(done, done);
    mine.tail = tail;
    return run;
  };
}
