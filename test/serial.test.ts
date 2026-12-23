import { afterEach, describe, expect, it, vi } from "vitest";
import { serialByKey } from "../src/rpc/serial.js";

afterEach(() => vi.restoreAllMocks());

describe("serialByKey", () => {
  it("counts the minute from each run's own start, not from the first request", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const inOrder = serialByKey();
    const started: number[] = [];
    const finish: Array<() => void> = [];
    const task = () => {
      started.push(Date.now());
      return new Promise<void>((resolve) => finish.push(resolve));
    };
    const runs = [inOrder("a", task), inOrder("a", task)];
    await vi.waitFor(() => expect(started).toEqual([0]));
    now.mockReturnValue(50_000); // slow, but it settles
    finish[0]();
    await vi.waitFor(() => expect(started).toEqual([0, 50_000]));
    now.mockReturnValue(70_000);
    runs.push(inOrder("a", task));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toHaveLength(2);
    finish[1]();
    await vi.waitFor(() => expect(started).toHaveLength(3));
    finish[2]();
    await Promise.all(runs);
  });
});
