/** Shared SQL templates and bind facts used by the two native lowerings. */
import type { SqlNode as N } from "../../spec/domain/index.js";
const TOKEN = /"(?:[^"]|"")*"|'(?:[^']|'')*'|__\w+/g;
export function sql(text: string, subst: Record<string, N> = {}): N {
  const parts: (string | N)[] = [];
  let last = 0;
  // a placeholder is only ever unquoted: a quoted identifier or string is text, so a user's alias `n__q` cannot be spliced into
  for (const m of text.matchAll(TOKEN)) {
    if (!m[0].startsWith("__")) continue;
    const node = subst[m[0]];
    if (!node) throw new Error(`lowering template names ${m[0]} but was not given it`);
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push("(", structuredClone(node), ")");
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return { Raw: { parts } satisfies { readonly parts: readonly (string | N)[] } };
}

export const strConst = (n: N | undefined) => n?.A_Const?.sval?.sval as string | undefined;

/**
 * The latitude and longitude box that holds every point within `meters` of (__lat, __lng), on the sphere `haversine`
 * measures with: what near() reads from an index before the exact distance. Padded by 0.0001° (about 11 m) so a float32
 * R*Tree's rounding never drops a point at the edge; a circle that reaches a pole or crosses the antimeridian takes every
 * longitude, padded the same way. ponytail: that scans a full latitude band; split the box in two if such queries get slow.
 */
export const nearBox = (min: "min" | "least", meters: number) => {
  const arc = `(${meters} / 6371008.8)`;
  const dLat = `(degrees(${arc}) + 0.0001)`;
  const width = `(degrees(asin(${min}(1.0, sin(${arc}) / cos(radians(__lat))))) + 0.0001)`;
  const dLng = `(CASE WHEN abs(__lat) + ${dLat} >= 90 THEN 360.0001 WHEN abs(__lng) + ${width} >= 180 THEN 360.0001 ELSE ${width} END)`;
  return {
    minLat: `(__lat - ${dLat})`,
    maxLat: `(__lat + ${dLat})`,
    minLng: `(__lng - ${dLng})`,
    maxLng: `(__lng + ${dLng})`,
  };
};
export const haversine = (min: "min" | "least", lat1: string, lng1: string) =>
  `(2 * 6371008.8 * asin(${min}(1.0, sqrt(sin(radians(__lat - ${lat1}) / 2) * sin(radians(__lat - ${lat1}) / 2) + cos(radians(${lat1})) * cos(radians(__lat)) * sin(radians(__lng - ${lng1}) / 2) * sin(radians(__lng - ${lng1}) / 2)))))`;
