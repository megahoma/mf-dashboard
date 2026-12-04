import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  createDtsReadOverlap,
  createDtsReadProfile,
  readDtsReadProfile,
} from "../src/features/rebuild-types/lib/dts-read-overlap.ts";

test("the read profile merges equivalent paths within the same application", () => {
  const parent = createDtsReadProfile();
  const worker = createDtsReadProfile();
  worker.record(path.resolve("fixture/types.d.ts"), "export type Value = number;", 2);
  parent.record("fixture/types.d.ts", "export type Value = string;", 5);
  const workerResult = worker.result()!;
  workerResult.reads[0][1] = 0;
  parent.merge(workerResult);
  const result = parent.result();
  assert.equal(result?.reads.length, 1);
  assert.match(result!.reads[0][0], /^[0-9a-f]{64}$/);
  assert.equal(result!.reads[0][2], 2000);
  assert.equal(result!.reads[0][4], workerResult.reads[0][4]);
});

test("workspace categories compare repeated reads with the earliest content", () => {
  const profile = (
    reads: Array<[file: string, content: string, finishedUs: number, durationMs: number]>,
  ) => {
    const recorder = createDtsReadProfile();
    for (const [file, content, , durationMs] of reads) recorder.record(file, content, durationMs);
    const result = recorder.result()!;
    for (const [index, read] of result.reads.entries()) read[1] = reads[index][2];
    return readDtsReadProfile(result)!;
  };
  const source = "fixture/src/a.ts";
  const dependency = "fixture/node_modules/dep/b.d.ts";
  const generated = "fixture/node_modules/example/@mf-types/c.d.ts";
  const overlap = createDtsReadOverlap();
  overlap.addApp(
    profile([
      [source, "later content", 9000, 4],
      [dependency, "unchanged", 6000, 1],
      [generated, "new types", 7000, 2],
    ]),
  );
  overlap.addApp(
    profile([
      [source, "first content", 8000, 3],
      [dependency, "unchanged", 7000, 2],
      [generated, "old types", 4000, 1],
    ]),
  );
  overlap.addApp(profile([[source, "first content", 4000, 2]]));
  const result = overlap.result()!;
  assert.deepEqual(result.summary, {
    apps: 3,
    reads: 7,
    distinctPaths: 3,
    sharedPaths: 3,
    repeatedReads: 4,
    repeatedReadMs: 11,
    truncated: false,
  });
  assert.deepEqual(
    result.categories.map(
      ({ category, sharedPaths, matchingReads, matchingReadMs, changedReads, changedReadMs }) => [
        category,
        sharedPaths,
        matchingReads,
        matchingReadMs,
        changedReads,
        changedReadMs,
      ],
    ),
    [
      ["node_modules", 1, 1, 2, 0, 0],
      ["source", 1, 1, 3, 1, 4],
      ["@mf-types", 1, 0, 0, 1, 2],
    ],
  );

  const { reads } = profile([[source, "first content", 4000, 2]]);
  assert.equal(readDtsReadProfile({ reads: [reads[0], reads[0]], truncated: false }), undefined);
  assert.equal(
    readDtsReadProfile({ reads: [[...reads[0].slice(0, 4), "raw content"]], truncated: false }),
    undefined,
  );
});
