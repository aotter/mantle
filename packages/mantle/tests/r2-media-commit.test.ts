import { test, expect } from "bun:test";
import { r2MediaStorage, type R2Bucket } from "../src/kernel/r2-media.js";

const MiB = 2 ** 20;
const tick = () => new Promise(r => setTimeout(r, 1));
type Stored = Record<string, { type?: string; size: number; version?: string }>;

/**
 * A bucket that records call order, the most calls of each kind in flight, the most bodies open at once (and while a
 * put runs), and what happened to every opened body. `maxOpen` refuses a GET past that many open bodies, as a host
 * that counts an open body against its connections would stall.
 */
function recordingBucket(
  stored: Stored,
  {
    failGet,
    throwGet,
    failPut,
    throwDelete,
    maxOpen = Infinity,
    afterGet,
  }: {
    failGet?: string;
    throwGet?: string;
    failPut?: string;
    throwDelete?: string;
    maxOpen?: number;
    afterGet?: (key: string, count: number) => void;
  } = {},
) {
  const calls: string[] = [];
  const inFlight = { get: 0, put: 0 },
    peak = { get: 0, put: 0, open: 0, openDuringPut: 0 };
  const bodies: { key: string; read: boolean; canceled: boolean }[] = [];
  const published = new Map<string, unknown>();
  let open = 0;
  const gets = new Map<string, number>();
  const enter = (kind: "get" | "put") => {
    inFlight[kind]++;
    peak[kind] = Math.max(peak[kind], inFlight[kind]);
  };
  const bucket: R2Bucket = {
    async head() {
      throw Error("commit does not HEAD");
    },
    async get(key) {
      calls.push(`get ${key}`);
      enter("get");
      try {
        await tick();
        if (failGet && key.endsWith(failGet)) throw Error("get failed");
        if (open >= maxOpen) throw Error("too many open bodies");
      } finally {
        inFlight.get--;
      }
      gets.set(key, (gets.get(key) ?? 0) + 1);
      const o = stored[key];
      afterGet?.(key, gets.get(key)!);
      if (!o) return null;
      const state = { key, read: false, canceled: false };
      bodies.push(state);
      open++;
      peak.open = Math.max(peak.open, open);
      // one byte stands in for the object: a size of MiBs is declared, not allocated
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            state.read = true;
            open--;
            controller.close();
          } else {
            sent = true;
            controller.enqueue(new Uint8Array(1));
          }
        },
        cancel() {
          state.canceled = true;
          open--;
        },
      });
      return {
        size: o.size,
        httpMetadata: o.type ? { contentType: o.type } : {},
        customMetadata: { origin: "upload" },
        ...(o.version ? { version: o.version } : {}),
        body,
      };
    },
    async put(key, body, options) {
      calls.push(`put ${key}`);
      enter("put");
      peak.openDuringPut = Math.max(peak.openDuringPut, open);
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
  if (throwDelete) {
    const remove = bucket.delete;
    bucket.delete = keys => {
      if (typeof keys === "string" && keys.endsWith(throwDelete)) throw Error("delete threw");
      return remove(keys);
    };
  }
  if (throwGet) {
    const get = bucket.get;
    bucket.get = key => {
      if (key.endsWith(throwGet)) throw Error("get threw");
      return get(key);
    };
  }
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
  const stored: Stored = {};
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
    expect(r.peak).toMatchObject({ get: count, put: count });
    expect(asset.variants.map(v => v.role)).toEqual([...ROLES.slice(0, count)]);
    expect(asset.variants.every(v => r.published.has(v.storageKey))).toBe(true);
    // the copy rewrites metadata: committedAt tells upload-prefix cleanup the object was committed
    expect(r.published.get(asset.variants[0]!.storageKey)).toMatchObject({
      customMetadata: { origin: "upload", committedAt: "1000", role: "primary", uploadGroupId: "g" },
    });
    expect(r.released()).toBe(true);
  });

for (const [name, code, change] of [
  ["a MIME mismatch", "MEDIA_MIME_REJECTED", (s: { type?: string }) => (s.type = "image/webp")],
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

test("an object stored without a content type never matches, not even application/octet-stream", async () => {
  const stored: Stored = { "uploads/files/g/primary.bin": { size: 10 } };
  const r = recordingBucket(stored);
  await expect(
    r.storage.commitUpload({
      uploadGroupId: "g",
      filename: "x.bin",
      now: 1000,
      variants: [
        {
          mimeType: "application/octet-stream",
          role: "primary",
          storageKey: "uploads/files/g/primary.bin",
          maxBytes: 100,
        },
      ],
    }),
  ).rejects.toMatchObject({ code: "MEDIA_MIME_REJECTED" });
  expect(r.published.size).toBe(0);
  expect(r.released()).toBe(true);
});

for (const [how, option] of [
  ["rejects", { failGet: "alternate.png" }],
  ["throws synchronously", { throwGet: "alternate.png" }],
] as const)
  test(`a GET that ${how} rejects the group and cancels the bodies the other GETs opened`, async () => {
    const { stored, args } = group(3);
    const r = recordingBucket(stored, option);
    await expect(r.storage.commitUpload(args)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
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

test("above 24 MiB each variant is copied alone from a fresh GET, after every check", async () => {
  const { stored, args } = group(3, 9 * MiB, 10 * MiB);
  const r = recordingBucket(stored);
  const asset = await r.storage.commitUpload(args);
  expect(kinds(r.calls)).toEqual(["get", "get", "get", "get", "put", "get", "put", "get", "put"]);
  // the checked bodies are released before any put: no idle body waits behind an earlier put
  expect(r.peak).toMatchObject({ put: 1, openDuringPut: 1 });
  expect(asset.variants.map(v => v.role)).toEqual([...ROLES]);
  expect(r.released()).toBe(true);

  // a put failure stops the rest, removes what may have been copied and releases every body
  const failing = recordingBucket(stored, { failPut: "alternate.png" });
  await expect(failing.storage.commitUpload(args)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(kinds(failing.calls)).toEqual(["get", "get", "get", "get", "put", "get", "put", "delete", "delete"]);
  expect(failing.published.size).toBe(0);
  expect(failing.released()).toBe(true);
});

test("an object replaced between the check and its copy is refused and nothing stays published", async () => {
  const { stored, args } = group(2, 13 * MiB, 20 * MiB);
  const r = recordingBucket(stored, {
    // an upload URL PUTs again after the check GET of the alternate
    afterGet: (key, count) => {
      if (key.endsWith("alternate.png") && count === 1) stored[key] = { ...stored[key]!, size: 12 * MiB };
    },
  });
  await expect(r.storage.commitUpload(args)).rejects.toMatchObject({ code: "MEDIA_OBJECT_NOT_FOUND" });
  expect(r.published.size).toBe(0);
  expect(r.released()).toBe(true);
});

test("a same-size, same-type replacement between the check and its copy is refused by its R2 version", async () => {
  const { stored, args } = group(2, 13 * MiB, 20 * MiB);
  for (const o of Object.values(stored)) o.version = "v1";
  const r = recordingBucket(stored, {
    afterGet: (key, count) => {
      if (key.endsWith("alternate.png") && count === 1) stored[key] = { ...stored[key]!, version: "v2" };
    },
  });
  await expect(r.storage.commitUpload(args)).rejects.toMatchObject({ code: "MEDIA_OBJECT_NOT_FOUND" });
  expect(r.published.size).toBe(0);
  expect(r.released()).toBe(true);
});

test("a rollback delete that throws synchronously still attempts every delete and reports PARTIAL_FAILURE", async () => {
  const { stored, args } = group(3);
  const r = recordingBucket(stored, { failPut: "fallback.png", throwDelete: "primary.png" });
  await expect(r.storage.commitUpload(args)).rejects.toMatchObject({ code: "PARTIAL_FAILURE" });
  // the primary's delete threw before it was recorded; the other two still ran
  expect(r.calls.filter(c => c.startsWith("delete")).map(c => c.split("/").pop())).toEqual([
    "alternate.png",
    "fallback.png",
  ]);
  expect(r.released()).toBe(true);
});

test("a host that allows two open bodies still commits six variants and a group above 24 MiB", async () => {
  const types = ["image/png", "image/jpeg", "image/webp", "image/avif", "image/gif", "application/pdf"];
  const stored: Stored = {};
  const variants = types.map((mimeType, i) => {
    const storageKey = `uploads/cover/g/v${i}`;
    stored[storageKey] = { type: mimeType, size: 10 };
    return { mimeType, role: i ? ("alternate" as const) : ("primary" as const), storageKey, maxBytes: 100 };
  });
  const six = recordingBucket(stored, { maxOpen: 2 });
  const asset = await six.storage.commitUpload({ uploadGroupId: "g", filename: "x", now: 1000, variants });
  expect(asset.variants).toHaveLength(6);
  expect(six.peak).toMatchObject({ open: 1, put: 1 });
  expect(six.published.size).toBe(6);
  expect(six.released()).toBe(true);

  const big = group(2, 13 * MiB, 20 * MiB);
  const large = recordingBucket(big.stored, { maxOpen: 2 });
  await large.storage.commitUpload(big.args);
  expect(large.peak).toMatchObject({ put: 1, openDuringPut: 1 });
  expect(large.published.size).toBe(2);
  expect(large.released()).toBe(true);
});

test("exactly 24 MiB in four variants still copies in parallel", async () => {
  const stored: Stored = {};
  const types = ["image/png", "image/jpeg", "image/webp", "image/avif"];
  const variants = types.map((mimeType, i) => {
    const storageKey = `uploads/cover/g/v${i}`;
    stored[storageKey] = { type: mimeType, size: 6 * MiB };
    return { mimeType, role: i ? ("alternate" as const) : ("primary" as const), storageKey, maxBytes: 10 * MiB };
  });
  const r = recordingBucket(stored);
  await r.storage.commitUpload({ uploadGroupId: "g", filename: "x", now: 1000, variants });
  expect(r.peak).toMatchObject({ get: 4, put: 4 });
});
