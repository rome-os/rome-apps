import type { Field } from "../lib/types";

// Values that still belong to the same input after the endpoint's definition changed.
// Anything else would be sent without being visible in the new form.
export function keepInput<T>(values: Record<string, T>, before: Field[], after: Field[]) {
  const shape = (fields: Field[], name: string) => {
    const field = fields.find((f) => f.name === name);
    return field && JSON.stringify({ ...field, description: undefined, example: undefined });
  };
  return Object.fromEntries(
    Object.entries(values).filter(([name]) => {
      const now = shape(after, name);
      return now !== undefined && now === shape(before, name);
    }),
  );
}
export function sameInput(a: Record<string, unknown>, b: Record<string, unknown>) {
  const sorted = (input: Record<string, unknown>) =>
    JSON.stringify(Object.entries(input).sort(([x], [y]) => (x < y ? -1 : 1)));
  return sorted(a) === sorted(b);
}
// Split text so that web addresses can be shown as links, whatever the provider or field.
// Provider content is untrusted: only http and https addresses match, and quotes end them.
export function splitLinks(text: string) {
  // A quoted value ends at its quote, and a text can be nothing but an address, so an apostrophe can be part of the address.
  const parts = text.split(
    /(^https?:\/\/[^\s"<>\\]+$|(?<=")https?:\/\/[^\s"<>\\]+(?=")|https?:\/\/[^\s"'<>\\]+)/i,
  );
  for (let i = 1; i < parts.length; i += 2) {
    // Between quotes, or alone, it is a whole value, so every character belongs to the address.
    const whole = text === parts[i] || (parts[i - 1]!.endsWith('"') && parts[i + 1]!.startsWith('"'));
    const url = whole ? parts[i]! : withoutPunctuation(parts[i]!);
    parts[i + 1] = parts[i]!.slice(url.length) + parts[i + 1]!;
    parts[i] = url;
  }
  return parts.map((part, i) => ({ text: part, link: i % 2 === 1 }));
}
// Punctuation after an address belongs to the sentence. A closing bracket belongs to the address
// only if it was opened there.
function withoutPunctuation(url: string) {
  for (;;) {
    const last = url.at(-1)!;
    const opening = { ")": "(", "]": "[", "}": "{" }[last];
    const unopened = opening && url.split(last).length > url.split(opening).length;
    if (!unopened && !/[.,;:!?*`，。；：！？、）】》」』”’]/.test(last)) return url;
    url = url.slice(0, -1);
  }
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
// The published input contract may carry a sample value. Show it as a hint only.
export function exampleInput(schema: unknown, name: string) {
  if (!isObject(schema)) return;
  const slots = [schema.queryParams, schema.pathParams, schema.body];
  // Monid keeps the fields of each slot one level deeper, under `properties`.
  const nested = slots.map((slot) => (isObject(slot) ? slot.properties : undefined));
  for (const part of [...nested, ...slots, schema.properties, schema]) {
    const field = isObject(part) ? part[name] : undefined;
    const example = isObject(field) ? field.example : undefined;
    if (typeof example === "string" || typeof example === "number") return String(example).slice(0, 120);
  }
}
