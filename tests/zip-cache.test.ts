import assert from "node:assert/strict";
import test from "node:test";
import {
  appProbeId,
  createProbeBook,
  createProbeCycle,
  type Net,
} from "../src/entities/microfrontend/index.ts";
import { localApp } from "./support/app.ts";
const manifest = {
  metaData: { publicPath: "http://127.0.0.1:4100/", types: { zip: "types.zip" } },
};
const bytes = new Uint8Array([1, 2, 3]);
const input = {
  apps: [localApp("widget", "/widget")],
  links: [
    {
      consumer: "shell",
      alias: "widget",
      remoteName: "widget",
      url: "http://127.0.0.1:4100/mf-manifest.json",
    },
  ],
  extraManifestUrls: [],
};
test("a shared ZIP survives cycles and uses a conditional request", async () => {
  const book = createProbeBook();
  let bodies = 0;
  const net: Net = {
    connect: async () => true,
    get: async (url, init) => {
      if (url.endsWith(".json"))
        return { ok: true, json: manifest, body: null, lastModified: null };
      if (init?.ifModifiedSince === 1000)
        return {
          ok: true,
          status: 304,
          notModified: true,
          json: null,
          body: null,
          lastModified: 1000,
        };
      bodies++;
      return { ok: true, json: null, body: bytes, lastModified: 1000 };
    },
  };
  await createProbeCycle(net, book).start(input);
  const hash = book.apps.get(appProbeId("widget"))?.zipHash;
  await createProbeCycle(net, book).start(input);
  assert.equal(bodies, 1);
  assert.equal(book.apps.get(appProbeId("widget"))?.zipHash, hash);
});

test("a changed archive replaces its fact, while missing Last-Modified downloads every cycle", async () => {
  const book = createProbeBook();
  let modified: number | null = 1000;
  let body = bytes;
  const headers: (number | undefined)[] = [];
  const net: Net = {
    connect: async () => true,
    get: async (url, init) => {
      if (url.endsWith(".json"))
        return { ok: true, json: manifest, body: null, lastModified: null };
      headers.push(init?.ifModifiedSince);
      return { ok: true, json: null, body, lastModified: modified };
    },
  };
  await createProbeCycle(net, book).start(input);
  const first = book.apps.get(appProbeId("widget"))?.zipHash;
  modified = 2000;
  body = new Uint8Array([4, 5]);
  await createProbeCycle(net, book).start(input);
  assert.notEqual(book.apps.get(appProbeId("widget"))?.zipHash, first);
  modified = null;
  await createProbeCycle(net, book).start(input);
  await createProbeCycle(net, book).start(input);
  assert.deepEqual(headers, [undefined, 1000, 2000, undefined]);
});

test("an unsolicited 304 never invents a hash and unused zip facts are pruned", async () => {
  const book = createProbeBook();
  const net: Net = {
    connect: async () => true,
    get: async (url) =>
      url.endsWith(".json")
        ? { ok: true, json: manifest, body: null, lastModified: null }
        : { ok: true, status: 304, notModified: true, json: null, body: null, lastModified: 1000 },
  };
  await createProbeCycle(net, book).start(input);
  assert.equal(book.apps.get(appProbeId("widget"))?.zipHash, null);
  assert.equal(book.zips.size, 0);
  book.zips.set("https://unused.example/types.zip", { zipHash: "old", zipMtime: 1000 });
  await createProbeCycle(net, book).start({ apps: [], links: [], extraManifestUrls: [] });
  assert.equal(book.zips.size, 0);
});

test("loopback transport sends the HTTP date and ignores a 304 response body", async (t) => {
  const { createLoopbackNet } = await import("../src/entities/microfrontend/lib/net.ts");
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    assert.equal(
      new Headers(init?.headers).get("If-Modified-Since"),
      "Thu, 01 Jan 1970 00:00:01 GMT",
    );
    return {
      status: 304,
      ok: false,
      headers: new Headers(),
      arrayBuffer: async () => {
        reads++;
        throw new Error("unexpected body");
      },
      body: null,
    } as unknown as Response;
  });
  const response = await createLoopbackNet().get("https://example.com/types.zip", {
    ifModifiedSince: 1000,
  });
  assert.equal(response.notModified, true);
  assert.equal(response.body, null);
  assert.equal(reads, 0);
});

test("a redirected ZIP 304 is retried without the old HTTP date", async (t) => {
  const { createLoopbackNet } = await import("../src/entities/microfrontend/lib/net.ts");
  const requests: Headers[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    requests.push(new Headers(init?.headers));
    if (requests.length > 1) return new Response(new Uint8Array([4, 5]));
    const response = new Response(null, { status: 304 });
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  });
  const response = await createLoopbackNet().get("https://example.com/types.zip", {
    ifModifiedSince: 1000,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, new Uint8Array([4, 5]));
  assert.equal(requests.length, 2);
  assert.equal(requests[0].has("If-Modified-Since"), true);
  assert.equal(requests[1].has("If-Modified-Since"), false);
});

test("loopback transport cancels the unread body of a failed request", async (t) => {
  const { createLoopbackNet } = await import("../src/entities/microfrontend/lib/net.ts");
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  t.mock.method(globalThis, "fetch", async () => new Response(body, { status: 503 }));
  const response = await createLoopbackNet().get("https://example.com/types.zip");
  assert.equal(response.status, 503);
  assert.equal(cancelled, true);
});

test("ZIP reuses 304 only while the resource behind its URL stays the same", async (t) => {
  const { createLoopbackNet } = await import("../src/entities/microfrontend/lib/net.ts");
  const book = createProbeBook();
  const original = "http://127.0.0.1:4100/types.zip";
  let finalUrl = "https://cdn.example.test/stable.zip";
  let bytes = new Uint8Array([1]);
  const requests: { finalUrl: string; conditional: boolean }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith(".json")) return Response.json(manifest);
    assert.equal(url, original);
    const conditional = new Headers(init?.headers).has("If-Modified-Since");
    requests.push({ finalUrl, conditional });
    const headers = { "Last-Modified": new Date(2000).toUTCString() };
    const response = conditional
      ? new Response(null, { status: 304, headers })
      : new Response(bytes, { headers });
    Object.defineProperties(response, {
      url: { value: finalUrl },
      redirected: { value: finalUrl !== url },
    });
    return response;
  });
  const cycle = createProbeCycle(createLoopbackNet(), book);
  const linksOnly = { ...input, apps: [] };
  await cycle.start(linksOnly);
  const first = book.zips.get(original);
  assert.ok(first);
  assert.equal(first.validatorUrl, finalUrl);
  await cycle.start(linksOnly);
  assert.deepEqual(requests.splice(0), [
    { finalUrl, conditional: false },
    { finalUrl, conditional: true },
  ]);
  assert.equal(book.zips.get(original), first);

  finalUrl = "https://cdn.example.test/replacement.zip";
  bytes = new Uint8Array([2]);
  await cycle.start(linksOnly);
  assert.deepEqual(requests.splice(0), [
    { finalUrl, conditional: true },
    { finalUrl, conditional: false },
  ]);
  const second = book.zips.get(original);
  assert.ok(second);
  assert.equal(second.validatorUrl, finalUrl);
  assert.notEqual(second.zipHash, first.zipHash);

  finalUrl = original;
  bytes = new Uint8Array([3]);
  await cycle.start(linksOnly);
  assert.deepEqual(requests, [
    { finalUrl, conditional: true },
    { finalUrl, conditional: false },
  ]);
  assert.notEqual(book.zips.get(original)?.zipHash, second.zipHash);
});

test("the date of a ZIP with an unknown redirect target is not reused", async (t) => {
  const { createLoopbackNet } = await import("../src/entities/microfrontend/lib/net.ts");
  const book = createProbeBook();
  let zipRequests = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith(".json")) return Response.json(manifest);
    zipRequests++;
    const headers = { "Last-Modified": new Date(zipRequests === 1 ? 2000 : 1000).toUTCString() };
    if (new Headers(init?.headers).has("If-Modified-Since"))
      return new Response(null, { status: 304, headers });
    const response = new Response(new Uint8Array([zipRequests]), { headers });
    if (zipRequests === 1) Object.defineProperty(response, "redirected", { value: true });
    return response;
  });
  const cycle = createProbeCycle(createLoopbackNet(), book);
  const linksOnly = { ...input, apps: [] };
  await cycle.start(linksOnly);
  const first = book.zips.get("http://127.0.0.1:4100/types.zip");
  assert.equal(first?.zipMtime, 2000);
  await cycle.start(linksOnly);
  const second = book.zips.get("http://127.0.0.1:4100/types.zip");
  assert.equal(second?.zipMtime, 1000);
  assert.notEqual(first?.zipHash, second?.zipHash);
});
