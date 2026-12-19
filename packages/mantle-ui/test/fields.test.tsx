import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  renderDataValue,
  fieldLabel,
  propertyDescription,
  formatMoneyMinor,
  dateFromFieldValue,
  type FieldSchema,
} from "../src/index.js";
import { SchemaFields } from "../src/kit/index.js";

const schema: FieldSchema = {
  type: "object",
  required: ["decision"],
  properties: {
    decision: {
      type: "string",
      title: { en: "Decision", "zh-TW": "決定" },
      oneOf: [{ const: "approved", title: { "zh-TW": "核准" } }, { const: "rejected" }],
    },
    note: { type: "string", "x-mcp-hint": "markdown" },
    total: { type: "integer", "x-mcp-hint": "money-minor" },
    cover: { type: "string", "x-mantle-ref": { schema: "media_assets", field: "id" } },
  },
};
const render = (props: Partial<Parameters<typeof SchemaFields>[0]> = {}) =>
  renderToStaticMarkup(
    <SchemaFields
      schema={schema}
      value={{ total: 12345, currency: "TWD" }}
      onChange={() => {}}
      language="zh-TW"
      {...props}
    />,
  );

describe("SchemaFields", () => {
  it("labels fields by title in the language and previews money", () => {
    const html = render();
    expect(html).toContain("決定");
    expect(html).toMatch(/= .*123\.45/);
    expect(formatMoneyMinor(128000, "USD")).not.toBe(formatMoneyMinor(128000, "TWD"));
    for (const currency of [undefined, "NOT_A_CURRENCY"])
      expect(formatMoneyMinor(128000, currency)).toBe(new Intl.NumberFormat().format(1280));
    expect(formatMoneyMinor("128000", "USD")).toBeNull();
    expect(dateFromFieldValue(1786405800000)?.getTime()).toBe(1786405800000);
    expect(dateFromFieldValue("2026-08-12T09:30:00.000Z")?.toISOString()).toBe("2026-08-12T09:30:00.000Z");
    expect(dateFromFieldValue("invalid")).toBeUndefined();
  });

  it("lets a host render a field itself, and falls back to a textarea for markdown without one", () => {
    expect(render()).toContain("<textarea");
    const html = render({
      renderField: f =>
        f.name === "cover" ? <em>media-picker</em> : f.widget === "markdown" ? <em>editor</em> : undefined,
    });
    expect(html).toContain("<em>media-picker</em>");
    expect(html).toContain("<em>editor</em>");
    expect(html).not.toContain("<textarea");
  });

  it("lets a host wrap a field's own control, with its own value", () => {
    const html = render({
      renderField: f =>
        f.name === "total" ? <div data-wrapped>{f.renderDefault({ value: 7, setValue: f.setValue })}</div> : undefined,
    });
    // the number input shows the host's value, not the form's
    expect(html).toMatch(/data-wrapped[^]*value="7"/);
    expect(html).not.toContain('value="12345"');
    expect(render()).not.toContain("data-wrapped");
  });

  it("hides root fields a host binds", () => {
    expect(render({ hiddenRootFields: ["decision"] })).not.toContain("決定");
  });
});

describe("renderDataValue", () => {
  it("groups the digits of a quantity only when the field asks, and previews it beside the input", () => {
    const quantity: FieldSchema = { type: "integer", "x-mcp-hint": "quantity" };
    expect(renderDataValue(quantity, 900000, "en")).toBe("900,000");
    expect(renderDataValue(quantity, "9007199254740993", "en")).toBe("9,007,199,254,740,993");
    expect(renderDataValue(quantity, 1234567, "de")).toBe("1.234.567");
    expect(renderDataValue(quantity, 900000, "not a tag!")).toBe(new Intl.NumberFormat().format(900000));
    expect(renderDataValue({ type: "integer" }, 900000, "en")).toBe("900000");
    expect(renderToStaticMarkup(<>{renderDataValue(quantity, null, "en")}</>)).toContain(">-<");
    const html = renderToStaticMarkup(
      <SchemaFields
        schema={{ type: "object", properties: { impressions: quantity } }}
        value={{ impressions: 900000 }}
        onChange={() => {}}
        language="en"
      />,
    );
    expect(html).toContain('value="900000"');
    expect(html).toContain("= 900,000");
  });

  it("formats native bigint and whole numbers only, previews in the form's language, and groups read-only fields", () => {
    const quantity: FieldSchema = { type: "integer", "x-mcp-hint": "quantity" };
    expect(renderDataValue(quantity, 9007199254740993n, "en")).toBe("9,007,199,254,740,993");
    expect(renderDataValue({ type: "integer" }, 12n, "en")).toBe("12");
    expect(renderDataValue(quantity, 1234.5678, "en")).toBe("1234.5678");
    const form = (value: unknown, field: FieldSchema = quantity) =>
      renderToStaticMarkup(
        <SchemaFields
          schema={{ type: "object", properties: { n: field } }}
          value={{ n: value }}
          onChange={() => {}}
          language="de"
        />,
      );
    expect(form(1234567)).toContain("= 1.234.567");
    expect(form(9007199254740993n)).toContain('value="9007199254740993"');
    expect(form(999)).not.toContain("= ");
    const locked = form(1234567, { ...quantity, readOnly: true });
    expect(locked).toContain("1.234.567");
    expect(locked).not.toContain("= ");
  });

  it("shows an option's title and a placeholder for nothing", () => {
    expect(renderToStaticMarkup(<>{renderDataValue(schema.properties!.decision, "approved", "zh-TW")}</>)).toBe("核准");
    expect(renderToStaticMarkup(<>{renderDataValue(schema.properties!.decision, "", "zh-TW")}</>)).toContain(">-<");
  });
});

describe("the root entry", () => {
  it("needs only React: the kit-built form lives on /kit", async () => {
    const root = await import("../src/index.js");
    expect(root).not.toHaveProperty("SchemaFields");
    expect(root).toHaveProperty("renderDataValue");
  });
});

describe("SchemaFields labels", () => {
  it("reads a label the host resolves", () => {
    const html = renderToStaticMarkup(
      <SchemaFields
        schema={{ type: "object", properties: { createdAt: { type: "string" } } }}
        value={{}}
        onChange={() => {}}
        language="en"
        propertyLabel={name => (name === "createdAt" ? "Created" : name)}
      />,
    );
    expect(html).toContain("Created");
  });
});

describe("SchemaFields values and access", () => {
  it("keeps an option's declared type, and clears to null only where null is a value", async () => {
    const { clearedValue, optionValue } = await import("../src/react/fields.js");
    expect(optionValue({ type: "integer", enum: [1, 2, 3] }, "2")).toBe(2);
    expect(optionValue({ type: "string", oneOf: [{ const: "a" }] }, "a")).toBe("a");
    expect(clearedValue({ type: "integer" })).toBeUndefined();
    expect(clearedValue({ type: ["integer", "null"] })).toBeNull();
    expect(clearedValue({ type: "string", enum: ["a", null] })).toBeNull();
  });

  it("shows a readOnly property read-only, and links each label to its control and description", () => {
    const html = renderToStaticMarkup(
      <SchemaFields
        schema={{
          type: "object",
          required: ["note"],
          properties: { locked: { type: "string", readOnly: true }, note: { type: "string", description: "Why" } },
        }}
        value={{ locked: "x" }}
        onChange={() => {}}
        language="en"
      />,
    );
    expect(html).toMatch(/role="textbox" aria-readonly="true"/);
    const id = /<label id="([^"]+)-label" for="\1"[^>]*>Note/.exec(html)?.[1];
    expect(id).toBeTruthy();
    expect(html).toContain(`id="${id}" aria-describedby="${id}-description" aria-required="true"`);
  });
});

describe("resolveLocalizedText", () => {
  it("finds a region's language, ignores case, then the canonical language, then English, then the first", async () => {
    const { resolveLocalizedText } = await import("../src/react/values.js");
    const t = { "zh-TW": "品項", en: "Item" };
    expect(resolveLocalizedText(t, "en-US")).toBe("Item");
    expect(resolveLocalizedText(t, "zh-tw")).toBe("品項");
    expect(resolveLocalizedText(t, "fr")).toBe("Item");
    expect(resolveLocalizedText({ "zh-TW": "品項", ja: "品目" }, "fr", "ja")).toBe("品目");
    expect(resolveLocalizedText({ "zh-TW": "品項" }, "fr")).toBe("品項");
    expect(resolveLocalizedText("Plain", "en")).toBe("Plain");
    expect(resolveLocalizedText(undefined, "en")).toBeNull();
    expect(["orderStatus", "subtotal_minor", "cover-asset-id"].map(fieldLabel)).toEqual([
      "Order Status",
      "Subtotal Minor",
      "Cover Asset Id",
    ]);
    expect(propertyDescription({ description: "Plain" }, "en", null)).toBe("Plain");
    expect(propertyDescription({ description: { "zh-TW": "說明" } }, "en", "zh-TW")).toBe("說明");
    expect(propertyDescription(undefined, "en", null)).toBeUndefined();
  });
});

it("renders boolean values in the reader's language", () => {
  expect(renderDataValue({ type: "boolean" }, true, "zh-TW")).toBe("是");
  expect(renderDataValue({ type: "boolean" }, false, "zh-TW")).toBe("否");
  expect(renderDataValue({ type: "boolean" }, false, "en")).toBe("No");
});
