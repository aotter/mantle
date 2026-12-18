import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Badge } from "../src/kit/index.js";

test("Badge has the status variants, each a tinted surface of its own token", () => {
  for (const variant of ["success", "warning", "info"] as const) {
    const html = renderToStaticMarkup(<Badge variant={variant}>x</Badge>);
    expect(html).toContain(`data-variant="${variant}"`);
    expect(html).toContain(`bg-${variant}/`);
  }
});
