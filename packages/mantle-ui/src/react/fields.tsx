import * as React from "react";
import { CalendarIcon, LockKeyhole, Plus, Trash2, X } from "lucide-react";
import { Button } from "../kit/components/ui/button.js";
import { Calendar } from "../kit/components/ui/calendar.js";
import { Checkbox } from "../kit/components/ui/checkbox.js";
import { Input } from "../kit/components/ui/input.js";
import { Popover, PopoverContent, PopoverTrigger } from "../kit/components/ui/popover.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../kit/components/ui/select.js";
import { Textarea } from "../kit/components/ui/textarea.js";
import {
  dateFromFieldValue,
  enumOptions,
  formatMoneyMinor,
  formatQuantity,
  formatTimestampMs,
  moneyMinorHint,
  optionLabel,
  propertyDescription,
  propertyLabel,
  timestampHint,
  type FieldSchema,
} from "./values.js";

/**
 * A form over a JSON Schema: one control per property, by type, format, `x-mcp-hint` and option list. Admin's entry
 * editor, its operation dialogs and an MCP App render the same fields; what only one host can do (a media library,
 * a rich text editor) comes in through `renderField`.
 */

/** Every string the fields render; hosts pass their own translations. */
export interface FieldLabels {
  readonly emptyOption: string;
  /** The choice that clears an optional enum; a host label set without it falls back to `emptyOption`. */
  readonly clearOption?: string;
  readonly chooseOption: string;
  /** The button that clears an optional date and time; a host label set without it falls back to `clearOption`. */
  readonly clear?: string;
  readonly boolean: string;
  readonly dateTimeSelect: string;
  readonly dateTimeTime: string;
  readonly removeItem: string;
  readonly addItem: string;
}

export const defaultFieldLabels: FieldLabels = {
  emptyOption: "No value",
  clearOption: "Not set",
  chooseOption: "Choose…",
  clear: "Clear",
  boolean: "Yes",
  dateTimeSelect: "Pick a date",
  dateTimeTime: "Time",
  removeItem: "Remove",
  addItem: "Add item",
};

/** One field as a host's own control sees it. */
export interface FieldSlot {
  readonly name: string;
  readonly schema: FieldSchema;
  readonly path: readonly string[];
  readonly value: unknown;
  readonly label: string;
  readonly required: boolean;
  /** Whether the field offers a way to empty it (a Not set choice, a clear button): optional, or null is one of its values. */
  readonly clearable: boolean;
  /** What an emptied field writes: null in a record form or where null is one of its values, else undefined (left out).
   *  An emptied text control writes null where this is null, else ""; a reference or media id is never `""`. */
  readonly cleared: null | undefined;
  /** The string widget the field asks for: `input`, `textarea`, `markdown` or `html`. */
  readonly widget: StringWidget;
  readonly setValue: (next: unknown) => void;
  /** The control the field has without `renderField`, optionally for another value and setter, so a host can wrap it. */
  readonly renderDefault: (next?: {
    readonly value: unknown;
    readonly setValue: (next: unknown) => void;
  }) => React.ReactNode;
}

/** A host's control for a field, or undefined to keep the default one. */
export type RenderField = (field: FieldSlot) => React.ReactNode | undefined;

export type StringWidget = "input" | "textarea" | "markdown" | "html";

export interface SchemaFieldsProps {
  readonly schema: FieldSchema;
  /** A Schema or Procedure `uiSchema`: `fields.<name>.widget: textarea`. */
  readonly uiSchema?: Readonly<Record<string, unknown>> | null;
  /** The whole value the fields edit; `path` points into it. */
  readonly value: Readonly<Record<string, unknown>>;
  readonly path?: readonly string[];
  readonly onChange: (value: Record<string, unknown>) => void;
  readonly language: string;
  readonly canonical?: string | null;
  /** Root properties not shown (bound inputs, a translation's key). */
  readonly hiddenRootFields?: readonly string[];
  /**
   * A record form: clearing a root field, required or not, writes null. The entry PATCH clears a column only on null and keeps
   * a key JSON leaves out, so `undefined` would not clear it. Elsewhere (an operation's input) a cleared field is left
   * out unless null is one of its values.
   */
  readonly clearToNull?: boolean;
  readonly labels?: FieldLabels;
  readonly renderField?: RenderField;
  /** How a field's label reads; defaults to its `title`, else its name humanized. */
  readonly propertyLabel?: (
    name: string,
    schema: FieldSchema | undefined,
    language: string,
    canonical: string | null,
  ) => string;
}

export function SchemaFields(props: SchemaFieldsProps): React.ReactElement {
  const path = props.path ?? [];
  const required = new Set(props.schema.required ?? []);
  return (
    <div className="space-y-5">
      {Object.entries(props.schema.properties ?? {})
        .filter(([name]) => path.length > 0 || !(props.hiddenRootFields ?? []).includes(name))
        .map(([name, fieldSchema]) => (
          <SchemaField
            key={[...path, name].join(".")}
            {...props}
            name={name}
            fieldSchema={fieldSchema}
            widget={path.length === 0 ? fieldWidget(props.uiSchema ?? null, name) : null}
            required={required.has(name)}
            path={[...path, name]}
          />
        ))}
    </div>
  );
}

function SchemaField(
  props: SchemaFieldsProps & {
    readonly name: string;
    readonly fieldSchema: FieldSchema;
    readonly widget: "textarea" | null;
    readonly required: boolean;
    readonly path: readonly string[];
  },
): React.ReactElement {
  const { name, fieldSchema: schema, required, path, language } = props;
  const canonical = props.canonical ?? null;
  const labels = props.labels ?? defaultFieldLabels;
  const rootValue = props.value;
  const value = readPath(rootValue, path);
  const type = schemaType(schema);
  const label = (props.propertyLabel ?? propertyLabel)(name, schema, language, canonical);
  const description = propertyDescription(schema, language, canonical);
  const setValue = (next: unknown): void => props.onChange(writePath(rootValue, path, next));
  // the runtime owns bound values, and a readOnly property is not the client's to set: the form shows both, read-only
  const readOnly = typeof schema["x-mantle-bind"] === "string" || schema.readOnly === true;
  const nullable = isNullable(schema);
  // In a record form every emptied field is null, text too. A record created without it stores NULL (the create route
  // drops null), so "" would be a second "unset"; "" also fails minLength, pattern, a format (email, uri, date,
  // date-time) and collides in a unique index where NULLs do not. A required one too: left out, the PATCH would keep the
  // old value and Save would bring it back; null is refused visibly, or clears it in a draft (which Publish refuses).
  // Outside a record form text stays "" and anything else is left out, unless null is one of its values.
  const cleared = props.clearToNull === true ? null : clearedValue(schema);
  const clearable = !required || nullable;
  const id = React.useId();
  const labelId = `${id}-label`;
  const descriptionId = `${id}-description`;
  // the label names the control, its description describes it, and a required field says so
  const control = {
    id,
    "aria-describedby": description ? descriptionId : undefined,
    "aria-required": required && !readOnly ? true : undefined,
  } as const;
  // a JSON column's own properties are checked whole: a nested null is not a cleared column
  const nested = (childSchema: FieldSchema, childPath: readonly string[]) => (
    <SchemaFields {...props} clearToNull={false} schema={childSchema} path={childPath} />
  );

  /** The field's own control for `value`. A host's `renderField` asks for it through `renderDefault`, with its own value and setter. */
  const renderControl = (value: unknown, setValue: (next: unknown) => void): React.ReactNode =>
    readOnly ? (
      <p
        {...control}
        role="textbox"
        aria-readonly="true"
        className="flex min-h-9 cursor-not-allowed items-center justify-between gap-3 rounded-lg border border-transparent bg-muted px-3 py-2 text-sm text-muted-foreground"
      >
        <span>
          {(timestampHint(schema)
            ? formatTimestampMs(value)
            : (formatQuantity(schema, value, language) ?? stringForInput(value))) || labels.emptyOption}
        </span>
        <LockKeyhole className="size-4 shrink-0" aria-hidden="true" />
      </p>
    ) : schema.enum || enumOptions(schema) ? (
      <Select
        // a required field has no empty choice unless null is one of its values: it starts unchosen and the person picks one
        value={stringForInput(value) || (required && !nullable ? "" : "__empty__")}
        // the option's declared value, so a number stays a number
        onValueChange={next => setValue(next === "__empty__" ? cleared : optionValue(schema, next))}
      >
        <SelectTrigger {...control} className="w-full" aria-label={label}>
          <SelectValue placeholder={labels.chooseOption} />
        </SelectTrigger>
        <SelectContent>
          {required && !nullable ? null : (
            <SelectItem value="__empty__">{labels.clearOption ?? labels.emptyOption}</SelectItem>
          )}
          {(enumOptions(schema) ?? schema.enum!.filter(v => v !== null).map(v => ({ value: String(v) }))).map(
            option => (
              <SelectItem key={option.value} value={option.value}>
                {optionLabel(schema, option.value, language, canonical)}
              </SelectItem>
            ),
          )}
        </SelectContent>
      </Select>
    ) : type === "boolean" ? (
      <div className="flex items-center gap-2">
        <label className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          <Checkbox
            {...control}
            aria-labelledby={labelId}
            checked={Boolean(value)}
            onCheckedChange={checked => setValue(checked === true)}
          />
          {labels.boolean}
        </label>
        {clearable && value != null ? (
          <Button type="button" variant="ghost" size="sm" onClick={() => setValue(cleared)}>
            {labels.clear ?? labels.clearOption ?? labels.emptyOption}
          </Button>
        ) : null}
      </div>
    ) : type === "number" || type === "integer" ? (
      <div className="space-y-1">
        {timestampHint(schema) ? (
          <DateTimePicker
            control={control}
            label={label}
            labels={labels}
            value={value}
            onChange={date => setValue(date.getTime())}
            onClear={clearable ? () => setValue(cleared) : undefined}
          />
        ) : (
          <Input
            {...control}
            type="number"
            aria-label={label}
            value={numberForInput(value)}
            min={schema.minimum}
            max={schema.maximum}
            onChange={event => {
              const raw = event.target.value;
              setValue(raw === "" ? cleared : Number(raw));
            }}
          />
        )}
        <NumberFieldPreview schema={schema} value={value} rootValue={rootValue} language={language} />
      </div>
    ) : type === "object" ? (
      <div className="rounded-lg border bg-muted/20 p-4">
        {schema.properties ? (
          nested(schema, path)
        ) : (
          <JsonEditor value={value} onChange={setValue} onEmpty={clearable ? () => setValue(cleared) : undefined} />
        )}
      </div>
    ) : type === "array" ? (
      <ArrayField
        schema={schema}
        value={Array.isArray(value) ? value : []}
        path={path}
        labels={labels}
        setArray={next => setValue(next)}
        nested={nested}
      />
    ) : (
      <StringFieldControl
        control={control}
        schema={schema}
        widget={props.widget}
        value={value}
        label={label}
        labels={labels}
        onChange={setValue}
        cleared={cleared}
        clearable={clearable}
      />
    );

  const custom = readOnly
    ? undefined
    : props.renderField?.({
        name,
        schema,
        path,
        value,
        label,
        required,
        clearable,
        cleared,
        widget: stringFieldWidget(schema, props.widget),
        setValue,
        renderDefault: next => renderControl(next ? next.value : value, next ? next.setValue : setValue),
      });

  return (
    <div className="space-y-2">
      <label id={labelId} htmlFor={id} className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
        {label}
        {required && !readOnly ? <span className="text-destructive">*</span> : null}
      </label>
      {description ? (
        <p id={descriptionId} className="text-xs leading-5 text-muted-foreground">
          {description}
        </p>
      ) : null}
      {custom !== undefined ? custom : renderControl(value, setValue)}
    </div>
  );
}

type Control = {
  readonly id: string;
  readonly "aria-describedby": string | undefined;
  readonly "aria-required": true | undefined;
};

/** A date and time; `onClear`, for an optional field, adds a button that empties it. */
function DateTimePicker({
  control,
  label,
  labels,
  value,
  onChange,
  onClear,
}: {
  control?: Control;
  label: string;
  labels: FieldLabels;
  value: unknown;
  onChange: (date: Date) => void;
  onClear: (() => void) | undefined;
}): React.ReactElement {
  const selected = dateFromFieldValue(value);
  const timeId = React.useId();
  const clear = labels.clear ?? labels.clearOption ?? labels.emptyOption;
  return (
    <Popover>
      <div className="flex items-center gap-2">
        <PopoverTrigger asChild>
          <Button
            {...control}
            type="button"
            variant="outline"
            className="min-w-0 flex-1 justify-start font-normal"
            aria-label={label}
          >
            <CalendarIcon />
            {selected ? formatTimestampMs(selected.getTime()) : labels.dateTimeSelect}
          </Button>
        </PopoverTrigger>
        {onClear && selected ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onClear}
            aria-label={`${clear}: ${label}`}
            title={clear}
          >
            <X aria-hidden />
          </Button>
        ) : null}
      </div>
      <PopoverContent className="w-auto p-0" align="start">
        <Calendar
          mode="single"
          selected={selected}
          defaultMonth={selected}
          onSelect={day => {
            if (!day) return;
            const next = new Date(day);
            next.setHours(selected?.getHours() ?? 0, selected?.getMinutes() ?? 0, 0, 0);
            onChange(next);
          }}
        />
        <div className="flex items-center gap-3 border-t p-3">
          <label className="text-sm font-medium" htmlFor={timeId}>
            {labels.dateTimeTime}
          </label>
          <Input
            id={timeId}
            type="time"
            className="w-32"
            disabled={!selected}
            value={
              selected
                ? `${String(selected.getHours()).padStart(2, "0")}:${String(selected.getMinutes()).padStart(2, "0")}`
                : ""
            }
            onChange={event => {
              const [hours, minutes] = event.target.value.split(":").map(Number);
              // a cleared time input reads "": keep the time already chosen
              if (!selected || !Number.isFinite(hours) || !Number.isFinite(minutes)) return;
              const next = new Date(selected);
              next.setHours(hours!, minutes!, 0, 0);
              onChange(next);
            }}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** A muted preview beside a money, timestamp or quantity number, in the sibling `currency` when the value has one. */
function NumberFieldPreview({
  schema,
  value,
  rootValue,
  language,
}: {
  schema: FieldSchema;
  value: unknown;
  rootValue: Readonly<Record<string, unknown>>;
  language: string;
}): React.ReactElement | null {
  const formatted = moneyMinorHint(schema)
    ? formatMoneyMinor(value, rootValue["currency"])
    : timestampHint(schema)
      ? formatTimestampMs(value)
      : formatQuantity(schema, value, language);
  // a quantity that reads the same as the input (under 1000) needs no preview
  return formatted && formatted !== String(value) ? (
    <p className="text-xs text-muted-foreground">= {formatted}</p>
  ) : null;
}

function ArrayField({
  schema,
  value,
  path,
  labels,
  setArray,
  nested,
}: {
  schema: FieldSchema;
  value: unknown[];
  path: readonly string[];
  labels: FieldLabels;
  setArray: (next: unknown[]) => void;
  nested: (schema: FieldSchema, path: readonly string[]) => React.ReactNode;
}): React.ReactElement {
  const itemSchema = schema.items ?? {};
  return (
    <div className="space-y-3 rounded-lg border bg-muted/20 p-3">
      {value.map((item, index) => (
        <div key={index} className="rounded-lg border border-border/70 bg-card/50 p-3">
          <div className="mb-3 flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-muted-foreground">#{index + 1}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              title={labels.removeItem}
              aria-label={labels.removeItem}
              onClick={() => setArray(value.filter((_, i) => i !== index))}
            >
              <Trash2 className="size-3.5" aria-hidden />
            </Button>
          </div>
          {schemaType(itemSchema) === "object" && itemSchema.properties ? (
            nested(itemSchema, [...path, String(index)])
          ) : (
            <Input
              value={stringForInput(item)}
              onChange={event => {
                const next = [...value];
                next[index] = event.target.value;
                setArray(next);
              }}
            />
          )}
        </div>
      ))}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={() => setArray([...value, defaultValueForSchema(itemSchema)])}
      >
        <Plus className="size-3.5" aria-hidden />
        {labels.addItem}
      </Button>
    </div>
  );
}

/** JSON as text; `onEmpty`, for an optional field, makes an empty box clear it (else empty text is invalid JSON, and an
 *  unset value shows `{}` as before). */
function JsonEditor({
  value,
  onChange,
  onEmpty,
}: {
  value: unknown;
  onChange: (value: unknown) => void;
  onEmpty: (() => void) | undefined;
}): React.ReactElement {
  const text = (next: unknown) => (next == null && onEmpty ? "" : JSON.stringify(next ?? {}, null, 2));
  const [draft, setDraft] = React.useState(text(value));
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => setDraft(text(value)), [value]);
  return (
    <div className="space-y-2">
      <Textarea
        className="min-h-32 font-mono"
        value={draft}
        onChange={event => {
          const next = event.target.value;
          setDraft(next);
          if (onEmpty && next.trim() === "") {
            onEmpty();
            setError(null);
            return;
          }
          try {
            onChange(JSON.parse(next) as unknown);
            setError(null);
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
        }}
      />
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

/** Markdown and HTML need a host's editor (`renderField`); without one they are a plain textarea. */
function StringFieldControl({
  control,
  schema,
  widget,
  value,
  label,
  labels,
  onChange,
  cleared,
  clearable,
}: {
  control: Control;
  schema: FieldSchema;
  widget: "textarea" | null;
  value: unknown;
  label: string;
  labels: FieldLabels;
  onChange: (next: unknown) => void;
  cleared: null | undefined;
  clearable: boolean;
}): React.ReactElement {
  const kind = stringFieldWidget(schema, widget);
  const text = stringForInput(value);
  // emptied: null where the field clears to null, else "" as typed
  const onText = (next: string) => onChange(next === "" ? (cleared === null ? null : "") : next);
  if (kind !== "input")
    return (
      <Textarea
        {...control}
        aria-label={label}
        className="min-h-24"
        value={text}
        maxLength={schema.maxLength}
        onChange={event => onText(event.target.value)}
      />
    );
  if (schema.format === "date-time")
    return (
      <DateTimePicker
        control={control}
        label={label}
        labels={labels}
        value={value}
        onChange={date => onChange(date.toISOString())}
        onClear={clearable ? () => onChange(cleared) : undefined}
      />
    );
  return (
    <Input {...control} type="text" aria-label={label} value={text} onChange={event => onText(event.target.value)} />
  );
}

/** The string widget a field asks for: its `x-mcp-hint`, else the uiSchema widget, else an input. */
export function stringFieldWidget(schema: FieldSchema, widget: "textarea" | null): StringWidget {
  const hint = typeof schema["x-mcp-hint"] === "string" ? schema["x-mcp-hint"] : "";
  if (hint === "markdown" || hint === "html") return hint;
  if (hint === "richtext") return "textarea";
  return widget ?? "input";
}

function fieldWidget(uiSchema: Readonly<Record<string, unknown>> | null, name: string): "textarea" | null {
  const fields = uiSchema?.["fields"];
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return null;
  const config = (fields as Record<string, unknown>)[name];
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  return (config as Record<string, unknown>)["widget"] === "textarea" ? "textarea" : null;
}

function schemaType(schema: FieldSchema): string {
  const raw = Array.isArray(schema.type) ? schema.type.find(item => item !== "null") : schema.type;
  if (typeof raw === "string") return raw;
  if (schema.properties) return "object";
  if (schema.items) return "array";
  return "string";
}

function stringForInput(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  return JSON.stringify(value);
}

function numberForInput(value: unknown): string | number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString(); // exact decimal text
  return "";
}

function defaultValueForSchema(schema: FieldSchema): unknown {
  if (schema.default !== undefined) return schema.default;
  const type = schemaType(schema);
  if (type === "object") return {};
  if (type === "array") return [];
  if (type === "boolean") return false;
  if (type === "number" || type === "integer") return 0;
  return "";
}

function readPath(root: Readonly<Record<string, unknown>>, path: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of path) {
    if (Array.isArray(current)) current = current[Number(segment)];
    else if (typeof current === "object" && current !== null) current = (current as Record<string, unknown>)[segment];
    else return undefined;
  }
  return current;
}

function writePath(
  root: Readonly<Record<string, unknown>>,
  path: readonly string[],
  value: unknown,
): Record<string, unknown> {
  if (path.length === 0)
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const clone = structuredClone(root) as Record<string, unknown>;
  let current: unknown = clone;
  for (let index = 0; index < path.length - 1; index += 1) {
    const segment = path[index]!;
    const nextIsIndex = /^\d+$/.test(path[index + 1]!);
    if (Array.isArray(current)) {
      const i = Number(segment);
      current[i] = current[i] ?? (nextIsIndex ? [] : {});
      current = current[i];
    } else if (typeof current === "object" && current !== null) {
      const record = current as Record<string, unknown>;
      record[segment] = record[segment] ?? (nextIsIndex ? [] : {});
      current = record[segment];
    }
  }
  const last = path[path.length - 1]!;
  if (Array.isArray(current)) current[Number(last)] = value;
  else if (typeof current === "object" && current !== null) (current as Record<string, unknown>)[last] = value;
  return clone;
}

/** The edits a SchemaFields change makes: it hands back a cloned value, and only fields that really changed are edits, so
 *  untouched fields keep following a newer review. */
export function applyFieldEdits(
  controller: { edit(field: string, value: unknown): void },
  before: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): void {
  for (const [field, value] of Object.entries(next)) {
    if (JSON.stringify(before[field]) !== JSON.stringify(value)) controller.edit(field, value);
  }
}

const isNullable = (schema: FieldSchema) =>
  schema.nullable === true || (schema.enum ?? []).includes(null) || [schema.type].flat().includes("null");

/** A cleared field: null where null is one of its values, else left out of the input. */
export function clearedValue(schema: FieldSchema): null | undefined {
  return isNullable(schema) ? null : undefined;
}

/** A chosen option as the field declares it: a Select hands back text, so `2` of `enum: [1, 2]` is the number again. */
export function optionValue(schema: FieldSchema, chosen: string): unknown {
  return schema.enum?.find(v => v !== null && String(v) === chosen) ?? chosen;
}
