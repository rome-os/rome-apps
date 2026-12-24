import {
  filled,
  identified,
  identityNames,
  type Field,
  type Identity,
  type Input,
  type InputValue,
} from "./types.js";
import { callInput, fingerprint, publicInput, record, RequestError, text } from "./common.js";

// Reads the input contract a platform publishes. Nothing here knows about any
// particular endpoint: a new listing needs no code.
type Slot = Field["in"];
const basic = ["string", "integer", "number", "boolean"];
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const describeLimit = 8000;

// Only local references. Never fetch a schema address supplied by a listing.
function referenced(ref: string, root: Record<string, unknown>) {
  if (!ref.startsWith("#/")) return {};
  let target: unknown = root;
  for (const part of ref.slice(2).split("/"))
    target = record(target)[part.replaceAll("~1", "/").replaceAll("~0", "~")];
  return target;
}

function follow(raw: unknown, root: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const spec = record(raw);
  if (depth > 5) return {};
  if (typeof spec.$ref === "string") {
    const { $ref: ref, ...own } = spec;
    return { ...follow(referenced(ref as string, root), root, depth + 1), ...own };
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const options = Array.isArray(spec[key]) ? spec[key].filter((v) => record(v).type !== "null") : [];
    if (options.length === 1) {
      const { [key]: _options, ...own } = spec;
      return { ...follow(options[0], root, depth + 1), ...own };
    }
  }
  return spec;
}

// Replaces nested local references with their definitions, so a caller sees the full shape.
// A recursive or very large schema keeps its remaining references.
export function expand(raw: unknown, root: Record<string, unknown>) {
  let budget = 2000;
  function visit(value: unknown, open: string[]): unknown {
    if (!value || typeof value !== "object" || --budget < 0) return value;
    if (Array.isArray(value)) return value.map((v) => visit(v, open));
    const ref = record(value).$ref;
    if (typeof ref === "string") {
      const spec = follow(value, root);
      if (open.includes(ref) || open.length > 5 || !Object.keys(spec).length) return value;
      return visit(spec, [...open, ref]);
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v, open)]));
  }
  return visit(raw, []);
}

function allowsNull(raw: unknown, root: Record<string, unknown>, depth = 0): boolean {
  const spec = record(raw);
  if (depth > 5) return false;
  // Read the definition as published. Following it would leave out its null.
  if (typeof spec.$ref === "string" && allowsNull(referenced(spec.$ref, root), root, depth + 1)) return true;
  const options = [spec.anyOf, spec.oneOf].flatMap((list) => (Array.isArray(list) ? list : []));
  return (
    spec.nullable === true ||
    [spec.type].flat().includes("null") ||
    options.some((option) => allowsNull(option, root, depth + 1))
  );
}

// Every definition that a value refers to, directly or through another one.
export function definitions(raw: unknown, root: Record<string, unknown>) {
  const found: Record<string, unknown> = {};
  const open = [raw];
  while (open.length) {
    const value = open.pop();
    if (!value || typeof value !== "object") continue;
    const ref = record(value).$ref;
    if (typeof ref === "string" && !Object.hasOwn(found, ref)) open.push((found[ref] = follow(value, root)));
    open.push(...Object.values(value));
  }
  return found;
}

export function readField(
  name: string,
  raw: unknown,
  slot: Slot,
  required: boolean,
  root: Record<string, unknown> = {},
): Field {
  const spec = follow(raw, root);
  const types = (Array.isArray(spec.type) ? spec.type : [spec.type]).filter((t) => t !== "null");
  const choices = Array.isArray(spec.enum)
    ? spec.enum.filter((v) => ["string", "number", "boolean"].includes(typeof v))
    : [];
  const only = types.length === 1 && typeof types[0] === "string" ? types[0] : undefined;
  const guessed = !types[0] && choices.length ? typeof choices[0] : undefined;
  const type = [only, guessed].find((t) => t && basic.includes(t)) ?? "json";
  const field: Field = { name, in: slot, type, required };
  // An address has no null. There it would be sent as the word.
  if (slot === "body" && allowsNull(raw, root)) field.nullable = true;
  const description = text(spec.description) || text(spec.note);
  if (description) field.description = description;
  const sample = spec.example ?? (Array.isArray(spec.examples) ? spec.examples[0] : undefined);
  if (sample !== undefined && JSON.stringify(sample).length <= 2000) field.example = sample;
  if (spec.default !== undefined && JSON.stringify(spec.default).length <= 2000) field.default = spec.default;
  // Leaving the field out sends this text, so a change to it must void an approval too.
  else if (spec.default !== undefined) field.schemaDigest = fingerprint(spec.default);
  if (type === "json") {
    // A nested value is checked by the provider. Show its published shape to the caller.
    const full = expand(spec, root);
    field.schema = [full, spec].find((shape) => JSON.stringify(shape).length <= describeLimit);
    if (field.schema === undefined) delete field.schema;
    // Whatever is too long to show must still void an approval when it changes.
    if (field.schema !== full) field.schemaDigest = fingerprint([spec, definitions(spec, root)]);
    return field;
  }
  if (choices.length) field.enum = choices;
  if (type === "string") {
    field.minLength = number(spec.minLength);
    field.maxLength = number(spec.maxLength);
  } else if (type !== "boolean") {
    field.minimum = number(spec.minimum) ?? number(spec.min);
    field.maximum = number(spec.maximum) ?? number(spec.max);
    const above = number(spec.exclusiveMinimum),
      below = number(spec.exclusiveMaximum);
    if (type === "integer") {
      if (above !== undefined) field.minimum = Math.max(field.minimum ?? -Infinity, Math.floor(above) + 1);
      if (below !== undefined) field.maximum = Math.min(field.maximum ?? Infinity, Math.ceil(below) - 1);
    } else {
      field.above = above;
      field.below = below;
    }
  }
  for (const key of Object.keys(field) as (keyof Field)[]) if (field[key] === undefined) delete field[key];
  return field;
}

// Something is published here, but it is not a definition.
export const malformed = (raw: unknown) => raw != null && (typeof raw !== "object" || Array.isArray(raw));

// JSON Schema object: { type: "object", properties, required }.
export function objectFields(schema: unknown, slot: Slot, root = record(schema)): Field[] | null {
  if (malformed(schema)) return null;
  const spec = follow(schema, root);
  // An absent slot takes no input. A definition that cannot be read is not the same thing.
  if (!Object.keys(spec).length) return Object.keys(record(schema)).length ? null : [];
  const props = record(spec.properties);
  if (spec.type !== undefined && spec.type !== "object") return null;
  const required = Array.isArray(spec.required) ? spec.required : [];
  // Never drop a required value that has no published definition.
  if (required.some((name) => typeof name !== "string" || !Object.hasOwn(props, name))) return null;
  if (!Object.keys(props).length) return spec.additionalProperties === false ? [] : null;
  return Object.entries(props).map(([name, raw]) =>
    readField(name, raw, slot, required.includes(name), root),
  );
}

// The same name can appear in the path and the body. Keep both addressable.
export function distinct(fields: Field[]) {
  const published = new Set(fields.map((f) => f.name)),
    seen = new Set<string>();
  return fields.map((field) => {
    let name = field.name;
    if (seen.has(name))
      do name = field.in + "." + name;
      while (seen.has(name) || published.has(name));
    seen.add(name);
    return name === field.name ? field : { ...field, name, key: field.name };
  });
}

export function split(fields: Field[], input: Input) {
  const slots: Record<Slot, [string, InputValue][]> = { path: [], query: [], body: [] };
  for (const field of fields)
    if (Object.hasOwn(input, field.name)) slots[field.in].push([field.key ?? field.name, input[field.name]!]);
  const whole = fields.find((f) => f.whole);
  return {
    path: Object.fromEntries(slots.path),
    query: Object.fromEntries(slots.query),
    body: whole ? input[whole.name] : Object.fromEntries(slots.body),
  };
}

// JSON Schema counts Unicode code points rather than UTF-16 code units.
export function withinLength(value: string, min = 0, max = Infinity) {
  let count = 0;
  for (const _ of value) if (++count > max) return false;
  return count >= min;
}

function checkText(value: unknown): void {
  if (typeof value === "string") {
    callInput(value);
    if (!/^https?:\/\/\S+$/i.test(value)) return;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new RequestError("Use a complete public link.");
    }
    if (url.username || url.password) throw new RequestError("Use a public link without a login.");
    for (const [name, v] of url.searchParams) publicInput(name + "=" + v);
  } else if (value && typeof value === "object") Object.values(value).forEach(checkText);
}

// Only an address that names a PDF can be recognized before the call.
function namesPdf(value: unknown): boolean {
  if (value && typeof value === "object") return Object.values(value).some(namesPdf);
  if (typeof value !== "string") return false;
  const address = value.trim();
  const url = URL.parse(address) ?? URL.parse("https://" + address);
  return !!url && /\.pdf\/?$/i.test(url.pathname);
}

// A body without a declared outer type can be an object or a list.
const wholeBody = (value: unknown, type: unknown) =>
  !!value &&
  typeof value === "object" &&
  (type !== "array" || Array.isArray(value)) &&
  (type !== "object" || !Array.isArray(value));

export function validate(fields: Field[], identity: Identity | undefined, input: Input) {
  const unknown = Object.keys(input).find((k) => !fields.some((f) => f.name === k));
  if (unknown !== undefined) throw new RequestError("Unknown parameter " + unknown);
  if (!identified(identity, input))
    throw new RequestError("Provide one of " + identityNames(identity!).join(", "));
  for (const f of fields) {
    const v = input[f.name];
    if (v === undefined && !f.required) continue;
    if (v === null && f.nullable && !f.whole) continue;
    const typed =
      f.type === "json"
        ? v !== undefined && v !== null && (!f.whole || wholeBody(v, record(f.schema).type))
        : f.type === "integer"
          ? Number.isSafeInteger(v)
          : f.type === "number"
            ? typeof v === "number" && Number.isFinite(v)
            : typeof v === f.type;
    if (
      !typed ||
      (f.required && v === "") ||
      (f.nonEmpty && !filled(v)) ||
      (f.enum && !f.enum.includes(v as string)) ||
      (typeof v === "number" && (v < (f.minimum ?? -Infinity) || v > (f.maximum ?? Infinity))) ||
      (typeof v === "number" && (v <= (f.above ?? -Infinity) || v >= (f.below ?? Infinity))) ||
      (typeof v === "string" && f.type === "string" && !withinLength(v, f.minLength, f.maxLength))
    )
      throw new RequestError("Missing or invalid parameter " + f.name);
    checkText(v);
    if (f.noPdf && namesPdf(v))
      throw new RequestError(
        "This tool returns PDFs as encoded files, which API Hub cannot keep. Use a web page.",
      );
  }
}
