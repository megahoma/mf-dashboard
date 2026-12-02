import assert from "node:assert/strict";
import test from "node:test";
import { readLimitedBody } from "../src/shared/lib/http-body.ts";

test("readLimitedBody rejects a body past the limit", async () => {
  const small = new Response("hi");
  assert.equal(new TextDecoder().decode(await readLimitedBody(small, 4)), "hi");
  let cancelled = false;
  const declared = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
    { headers: { "content-length": "5" } },
  );
  await assert.rejects(readLimitedBody(declared, 4), /exceeds 4 bytes/);
  assert.equal(cancelled, true);
  const stream = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("hello"));
        controller.close();
      },
    }),
  );
  await assert.rejects(readLimitedBody(stream, 4), /exceeds 4 bytes/);
});
