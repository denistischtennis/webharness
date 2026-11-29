import assert from "node:assert/strict";
import { test } from "node:test";
import { browserUuid } from "../src/web/uuid.ts";

const uuidV4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("browser UUID generation works when randomUUID is unavailable", () => {
  const original = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: undefined,
  });
  try {
    assert.match(browserUuid(), uuidV4);
  } finally {
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: original,
    });
  }
});

test("browser UUID generation uses getRandomValues without randomUUID", () => {
  const original = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: {
      getRandomValues(bytes: Uint8Array) {
        bytes.fill(1);
        return bytes;
      },
    },
  });
  try {
    assert.equal(browserUuid(), "01010101-0101-4101-8101-010101010101");
  } finally {
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: original,
    });
  }
});
