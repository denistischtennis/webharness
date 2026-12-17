import assert from "node:assert/strict";
import { test } from "node:test";
import { schedulePolling } from "../src/web/resource.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("schedulePolling repeats until the task stops", async () => {
  let calls = 0;
  const done = new Promise<void>((resolve) => {
    schedulePolling(
      async () => {
        calls++;
        if (calls >= 3) {
          resolve();
          return "stop";
        }
        return "continue";
      },
      { initialDelayMs: 1, intervalMs: 1, errorIntervalMs: 1 },
    );
  });
  await done;
  await wait(10);
  assert.equal(calls, 3);
});

test("schedulePolling reports errors and retries until success", async () => {
  let calls = 0;
  const errors: unknown[] = [];
  const done = new Promise<void>((resolve) => {
    schedulePolling(
      async () => {
        calls++;
        if (calls < 3) throw new Error(`boom ${calls}`);
        resolve();
        return "stop";
      },
      {
        initialDelayMs: 1,
        intervalMs: 1,
        errorIntervalMs: 1,
        onError: (error) => errors.push(error),
      },
    );
  });
  await done;
  assert.equal(calls, 3);
  assert.equal(errors.length, 2);
  assert.match(String(errors[0]), /boom 1/);
});

test("schedulePolling cancellation prevents further runs", async () => {
  let calls = 0;
  const cancel = schedulePolling(
    async () => {
      calls++;
      return "continue";
    },
    { initialDelayMs: 1, intervalMs: 1, errorIntervalMs: 1 },
  );
  await wait(10);
  cancel();
  const atCancel = calls;
  assert.ok(atCancel >= 1);
  await wait(10);
  assert.equal(calls, atCancel);
});
