import { test, expect } from "bun:test";
import { r2MediaStorage, type R2Bucket } from "../src/kernel/r2-media.js";

const MiB = 2 ** 20;
const tick = () => new Promise(r => setTimeout(r, 1));

/** A bucket that records call order, the most calls of each kind in flight, and what happened to every opened body. */
function recordingBucket(
  stored: Record<string, { type: string; size: number }>,
  { failGet, failPut }: { failGet?: string; failPut?: string } = {},
) {
  const calls: string[] = [];
  const inFlight = { get: 0, put: 0 },
    peak = { get: 0, put: 0 };
  const bodies: { key: string; read: boolean; canceled: boolean }[] = [];
  const published = new Map<string, unknown>();
  const enter = (kind: "get" | "put") => {
    inFlight[kind]++;
    peak[kind] = Math.max(peak[kind], inFlight[kind]);
  };
  const bucket: R2Bucket = {
    async get(key) {
      calls.push(`get ${key}`);
      enter("get");
      try {
        await tick();
        if (failGet && key.endsWith(failGet)) throw Error("get failed");
      } finally {
        inFlight.get--;
      }
      const o = stored[key];
      if (!o) return null;
      const state = { key, read: false, canceled: false };
      bodies.push(state);
      // one byte stands in for the object: a size of MiBs is declared, not allocated
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            state.read = true;
            controller.close();
          } else {
            sent = true;
            controller.enqueue(new Uint8Array(1));
          }
        },
        cancel() {
          state.canceled = true;
        },
      });
      return { size: o.size, httpMetadata: { contentType: o.type }, customMetadata: { origin: "upload" }, body };
    },
    async put(key, body, options) {
      calls.push(`put ${key}`);
      enter("put");
      try {
        await tick();
        if (failPut && key.endsWith(failPut)) throw Error("put failed");
        await new Response(body).arrayBuffer();
        published.set(key, options);
      } finally {
        inFlight.put--;
      }
    },
    async delete(keys) {
      for (const key of typeof keys === "string" ? [keys] : keys) {
        calls.push(`delete ${key}`);
        published.delete(key);
      }
    },
  };
  const storage = r2MediaStorage({
    bucket,
    endpoint: "https://r2.test",
    publicBase: "https://media.test",
    signer: {
      async sign(url) {
        return { url };
      },
    },
  });
  // every opened body was read to the end or canceled
  const released = () => bodies.every(b => b.read || b.canceled);
  return { storage, calls, peak, bodies, published, released };
}

const ROLES = ["primary", "alternate", "fallback"] as const;
function group(count: number, size = 10, maxBytes = 100) {
  const stored: Record<string, { type: string; size: number }> = {};
  const variants = ROLES.slice(0, count).map(role => {
    const storageKey = `uploads/cover/g/${role}.png`;
    stored[storageKey] = { type: "image/png", size };
    return { mimeType: "image/png", role, storageKey, maxBytes };
  });
  return { stored, args: { uploadGroupId: "g", filename: "x.png", now: 1000, variants } };
}
const kinds = (calls: string[]) => calls.map(c => c.split(" ")[0]);

for (const count of [1, 2, 3])
  test(`commit of ${count} variant(s) runs every GET together, then every put together`, async () => {
    const { stored, args } = group(count);
    const r = recordingBucket(stored);
    const asset = await r.storage.commitUpload(args);
    expect(kinds(r.calls)).toEqual([...Array(count).fill("get"), ...Array(count).fill("put")]);
    expect(r.peak).toEqual({ get: count, put: count });
    expect(asset.variants.map(v => v.role)).toEqual([...ROLES.slice(0, count)]);
    expect(asset.variants.every(v => r.published.has(v.storageKey))).toBe(true);
    // the copy rewrites metadata: committedAt tells upload-prefix cleanup the object was committed
    expect(r.published.get(asset.variants[0]!.storageKey)).toMatchObject({
      customMetadata: { origin: "upload", committedAt: "1000", role: "primary", uploadGroupId: "g" },
    });
    expect(r.released()).toBe(true);
  });

for (const [name, code, change] of [
  ["a MIME mismatch", "MEDIA_MIME_REJECTED", (s: { type: string }) => (s.type = "image/webp")],
  ["an oversized variant", "MEDIA_VARIANT_SIZE_EXCEEDED", (s: { size: number }) => (s.size = 101)],
  ["a missing variant", "MEDIA_OBJECT_NOT_FOUND", null],
] as const)
  test(`${name} rejects the group, publishes nothing and cancels every opened body`, async () => {
    const { stored, args } = group(3);
    const last = "uploads/cover/g/fallback.png";
    if (change) change(stored[last] as never);
    else delete stored[last];
    const r = recordingBucket(stored);
    await expect(r.storage.commitUpload(args)).rejects.toMatchObject({ code });
    expect(kinds(r.calls)).toEqual(["get", "get", "get"]);
    expect(r.published.size).toBe(0);
    expect(r.bodies.length).toBe(change ? 3 : 2);
    expect(r.bodies.every(b => b.canceled)).toBe(true);
  });

test("a failed GET rejects the group and cancels the bodies the other GETs opened", async () => {
  const { stored, args } = group(3);
  const r = recordingBucket(stored, { failGet: "alternate.png" });
  await expect(r.storage.commitUpload(args)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(kinds(r.calls)).toEqual(["get", "get", "get"]);
  expect(r.bodies.length).toBe(2);
  expect(r.bodies.every(b => b.canceled)).toBe(true);
});

test("a failed put waits for the other puts, removes every copy and releases every body", async () => {
  const { stored, args } = group(3);
  const r = recordingBucket(stored, { failPut: "alternate.png" });
  await expect(r.storage.commitUpload(args)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(r.peak.put).toBe(3);
  expect(r.published.size).toBe(0);
  // cleanup starts only after all three puts settled
  const firstDelete = r.calls.findIndex(c => c.startsWith("delete"));
  expect(kinds(r.calls.slice(0, firstDelete))).toEqual(["get", "get", "get", "put", "put", "put"]);
  expect(r.calls.filter(c => c.startsWith("delete")).length).toBe(3);
  expect(r.released()).toBe(true);
});

test("above 24 MiB in one group the puts run one at a time, after every check", async () => {
  const { stored, args } = group(3, 9 * MiB, 10 * MiB);
  const r = recordingBucket(stored);
  const asset = await r.storage.commitUpload(args);
  expect(r.peak).toEqual({ get: 3, put: 1 });
  expect(kinds(r.calls)).toEqual(["get", "get", "get", "put", "put", "put"]);
  expect(asset.variants.map(v => v.role)).toEqual([...ROLES]);
  expect(r.released()).toBe(true);

  // a sequential put failure stops the rest, removes what may have been copied and cancels the bodies never sent
  const failing = recordingBucket(stored, { failPut: "alternate.png" });
  await expect(failing.storage.commitUpload(args)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(kinds(failing.calls)).toEqual(["get", "get", "get", "put", "put", "delete", "delete"]);
  expect(failing.published.size).toBe(0);
  expect(failing.released()).toBe(true);
});

test("exactly 24 MiB still copies in parallel", async () => {
  const { stored, args } = group(3, 8 * MiB, 10 * MiB);
  const r = recordingBucket(stored);
  await r.storage.commitUpload(args);
  expect(r.peak).toEqual({ get: 3, put: 3 });
});
