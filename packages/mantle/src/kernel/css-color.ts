/**
 * The CSS colours Mantle writes into a stylesheet from plain settings (`authRoutes`' brand, a site theme): only these
 * tokens pass, so a value can never close a declaration or a rule. A number with an optional percent or angle unit, or
 * `none`; three separated by spaces with an optional `/ alpha`, or three or four separated by commas.
 */
const PART = String.raw`(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?:%|deg|g?rad|turn)?|none)`;
export const CSS_COLOR = new RegExp(
  String.raw`^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|(?:rgba?|hsla?|oklch|oklab|lab|lch)\(\s*(?:${PART}(?:\s*,\s*${PART}){2,3}|${PART}(?:\s+${PART}){2}(?:\s*/\s*${PART})?)\s*\))$`,
  "i",
);
export const CSS_COLOR_FORMS =
  "a hex colour (3, 4, 6 or 8 digits) or rgb(), rgba(), hsl(), hsla(), lab(), lch(), oklab() or oklch() of three numbers, percentages, angles (deg, rad, grad, turn) or none, separated by spaces with an optional / alpha, or by commas with an optional fourth";
