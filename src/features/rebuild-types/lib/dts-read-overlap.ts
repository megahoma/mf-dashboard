import { createHash } from "node:crypto";
import path from "node:path";
import { sha256 } from "../../../shared/lib/fingerprint.ts";
import { isRecord } from "../../../shared/lib/record.ts";

const maxProfilePaths = 32_768;
const maxBuildPaths = 131_072;
const maxBuildReads = 2 * maxBuildPaths;
type ReadCategory = "node_modules" | "source" | "@mf-types";
type FileRead = [
  pathHash: string,
  finishedUs: number,
  durationUs: number,
  category: ReadCategory,
  contentHash: string,
];
export type DtsReadProfile = { reads: FileRead[]; truncated: boolean };

function isDigest(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

export function readDtsReadProfile(value: unknown): DtsReadProfile | undefined {
  if (
    !isRecord(value) ||
    typeof value.truncated !== "boolean" ||
    !Array.isArray(value.reads) ||
    value.reads.length > maxProfilePaths
  )
    return;
  const paths = new Set<string>();
  const reads: FileRead[] = [];
  for (const entry of value.reads) {
    if (!Array.isArray(entry) || entry.length !== 5) return;
    const [key, finishedUs, durationUs, category, contentHash] = entry;
    if (
      !isDigest(key) ||
      paths.has(key) ||
      !Number.isSafeInteger(finishedUs) ||
      finishedUs < 0 ||
      !Number.isSafeInteger(durationUs) ||
      durationUs < 0 ||
      (category !== "node_modules" && category !== "source" && category !== "@mf-types") ||
      !isDigest(contentHash)
    )
      return;
    paths.add(key);
    reads.push([key, finishedUs, durationUs, category, contentHash]);
  }
  return { reads, truncated: value.truncated };
}

export function createDtsReadProfile() {
  const files = new Map<string, FileRead>();
  let truncated = false;
  const add = (read: FileRead) => {
    const existing = files.get(read[0]);
    if (existing) {
      if (read[1] < existing[1]) files.set(read[0], read);
    } else if (files.size < maxProfilePaths) files.set(read[0], read);
    else truncated = true;
  };
  return {
    record(file: string, contents: string, durationMs: number) {
      // SDK workers and generation processes share the host monotonic clock.
      const finishedUs = Number(process.hrtime.bigint() / 1000n);
      const absolute = path.resolve(file);
      const key = sha256(absolute);
      if (files.has(key)) return;
      if (files.size >= maxProfilePaths) {
        truncated = true;
        return;
      }
      const segments = absolute.split(path.sep);
      const category = segments.includes("@mf-types")
        ? "@mf-types"
        : segments.includes("node_modules")
          ? "node_modules"
          : "source";
      // Hash the text TypeScript received, including all UTF-16 code units.
      const contentHash = createHash("sha256").update(contents, "utf16le").digest("hex");
      files.set(key, [key, finishedUs, Math.round(durationMs * 1000), category, contentHash]);
    },
    merge(value: unknown) {
      const profile = readDtsReadProfile(value);
      if (!profile) return;
      truncated ||= profile.truncated;
      for (const read of profile.reads) add(read);
    },
    result(): DtsReadProfile | undefined {
      if (files.size || truncated) return { reads: [...files.values()], truncated };
    },
  };
}

type ReadTotals = { reads: number; durationUs: number };
type PathReads = ReadTotals & { first: FileRead; versions?: Map<string, ReadTotals> };

const emptyCategory = () => ({
  sharedPaths: 0,
  repeatedReads: 0,
  repeatedReadUs: 0,
  matchingReads: 0,
  matchingReadUs: 0,
});

export function createDtsReadOverlap() {
  const paths = new Map<string, PathReads>();
  let apps = 0;
  let reads = 0;
  let truncated = false;
  return {
    addApp(profile: DtsReadProfile) {
      apps++;
      truncated ||= profile.truncated;
      for (const read of profile.reads) {
        if (reads >= maxBuildReads) {
          truncated = true;
          break;
        }
        const [key, finishedUs, durationUs, , contentHash] = read;
        const entry = paths.get(key);
        if (!entry) {
          if (paths.size < maxBuildPaths) {
            paths.set(key, { first: read, reads: 1, durationUs });
            reads++;
          } else truncated = true;
          continue;
        }
        const firstHash = entry.first[4];
        if (entry.versions || contentHash !== firstHash) {
          const versions = (entry.versions ??= new Map([
            [firstHash, { reads: entry.reads, durationUs: entry.durationUs }],
          ]));
          const previous = versions.get(contentHash);
          if (previous) {
            previous.reads++;
            previous.durationUs += durationUs;
          } else versions.set(contentHash, { reads: 1, durationUs });
        }
        if (finishedUs < entry.first[1]) entry.first = read;
        entry.reads++;
        entry.durationUs += durationUs;
        reads++;
      }
    },
    result() {
      if (!apps) return;
      const categories = {
        node_modules: emptyCategory(),
        source: emptyCategory(),
        "@mf-types": emptyCategory(),
      };
      let sharedPaths = 0;
      let repeatedReadUs = 0;
      for (const entry of paths.values()) {
        if (entry.reads < 2) continue;
        const [, , firstDurationUs, category, firstHash] = entry.first;
        const totals = categories[category];
        const matching = entry.versions?.get(firstHash) ?? entry;
        const elapsedUs = entry.durationUs - firstDurationUs;
        totals.sharedPaths++;
        totals.repeatedReads += entry.reads - 1;
        totals.repeatedReadUs += elapsedUs;
        totals.matchingReads += matching.reads - 1;
        totals.matchingReadUs += matching.durationUs - firstDurationUs;
        sharedPaths++;
        repeatedReadUs += elapsedUs;
      }
      return {
        summary: {
          apps,
          reads,
          distinctPaths: paths.size,
          sharedPaths,
          repeatedReads: reads - paths.size,
          repeatedReadMs: Math.round(repeatedReadUs / 1000),
          truncated,
        },
        categories: Object.entries(categories).map(([category, totals]) => ({
          category,
          sharedPaths: totals.sharedPaths,
          repeatedReads: totals.repeatedReads,
          repeatedReadMs: Math.round(totals.repeatedReadUs / 1000),
          matchingReads: totals.matchingReads,
          matchingReadMs: Math.round(totals.matchingReadUs / 1000),
          changedReads: totals.repeatedReads - totals.matchingReads,
          changedReadMs: Math.round((totals.repeatedReadUs - totals.matchingReadUs) / 1000),
        })),
      };
    },
  };
}
