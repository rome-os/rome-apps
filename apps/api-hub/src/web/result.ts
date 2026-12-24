import type { Field } from "../lib/types";

// Nested inputs are typed as JSON. Anything else is sent as plain text, including whole
// numbers too long for JavaScript, which would silently become a different ID.
export function parseInput(text: string) {
  let unsafe = false;
  try {
    const value = JSON.parse(text, (_, v) => {
      if (typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v)) unsafe = true;
      return v;
    });
    if (!unsafe) return value ?? undefined;
    // Inside a list or object, keep the digits as text.
    return typeof value === "object"
      ? JSON.parse(
          text.replace(/"(?:[^"\\]|\\.)*"|-?\d{16,}(?![\d.eE])/g, (part) =>
            part.startsWith('"') || Number.isSafeInteger(Number(part)) ? part : '"' + part + '"',
          ),
        )
      : text.trim();
  } catch {
    return text;
  }
}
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
