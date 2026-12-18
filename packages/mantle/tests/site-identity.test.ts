import { expect, test } from "bun:test";
import { checkLogo, checkShareImage, imageUrl, readLogo, readShareImage } from "../src/kernel/site-identity.js";

const refused = expect.objectContaining({ code: "INPUT_VALIDATION_FAILED" });

test("an update names a media asset, never a URL", () => {
  expect(checkLogo({ asset: "abc_123" })).toEqual({ asset: "abc_123" });
  for (const bad of [
    null,
    "abc_123",
    [],
    {},
    { asset: "" },
    { asset: "a b" },
    { asset: 1 },
    { url: "https://x.test/a.png" },
  ])
    expect(() => checkLogo(bad)).toThrow(refused);
  expect(checkShareImage({ asset: "a", width: 1200, height: 630, alt: "Site" })).toEqual({
    asset: "a",
    width: 1200,
    height: 630,
    alt: "Site",
  });
  expect(checkShareImage({ asset: "a", alt: "" })).toEqual({ asset: "a" });
  for (const bad of [
    { url: "https://x.test/og.png" },
    { asset: "a", url: "https://x.test/og.png" },
    { asset: "a", width: 0 },
    { asset: "a", height: 1.5 },
    { asset: "a", width: 10001 },
    { asset: "a", alt: "x".repeat(301) },
  ])
    expect(() => checkShareImage(bad)).toThrow(refused);
});

test("the asset must be a public image served over https, http only on a loopback host", async () => {
  const variant = (mimeType: string, publicUrl?: string) => [
    { mimeType, role: "primary", storageKey: "k", byteSize: 1, ...(publicUrl ? { publicUrl } : {}) },
  ];
  const rows: Record<string, unknown> = {
    png: variant("image/png", "https://media.test/a.png"),
    local: variant("image/png", "http://127.0.0.1:8787/a.png"),
    plain: variant("image/png", "http://media.test/a.png"),
    private: variant("image/png"),
    pdf: variant("application/pdf", "https://media.test/a.pdf"),
    untyped: [{ role: "primary", storageKey: "k", byteSize: 1, publicUrl: "https://media.test/a.png" }],
  };
  const db = {
    read: (_sql: string, binds: unknown[]) => {
      const found = rows[String(binds[0])];
      return found ? [{ variants: JSON.stringify(found) }] : [];
    },
    write: async () => [],
  };
  const url = (id: string) => imageUrl(db, index => "?" + index, id, "logo");
  expect(await url("png")).toBe("https://media.test/a.png");
  expect(await url("local")).toBe("http://127.0.0.1:8787/a.png");
  for (const id of ["missing", "plain", "private", "pdf", "untyped"])
    await expect(url(id)).rejects.toMatchObject(refused);
});

test("a stored logo or share image that no longer validates reads as none", () => {
  expect(readLogo(undefined)).toBeNull();
  expect(readLogo('"https://x.test/a.png"')).toBeNull();
  expect(readLogo('{"asset":"a","url":"/a.png"}')).toBeNull();
  expect(readLogo('{"asset":"a","url":"https://x.test/a.png"}')).toEqual({ asset: "a", url: "https://x.test/a.png" });
  expect(readShareImage(undefined)).toBeNull();
  expect(readShareImage("{")).toBeNull();
  expect(readShareImage('{"asset":"a","url":"https://x.test/og.png","extra":1}')).toBeNull();
  expect(readShareImage('{"asset":"a","url":"https://x.test/og.png","width":1200}')).toEqual({
    asset: "a",
    url: "https://x.test/og.png",
    width: 1200,
  });
});
