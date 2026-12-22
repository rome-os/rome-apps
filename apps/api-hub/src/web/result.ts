// Split text so that web addresses can be shown as links, whatever the provider or field.
// Provider content is untrusted: only http and https addresses match, and quotes end them.
export function splitLinks(text: string) {
  return text.split(/(https?:\/\/[^\s"'<>\\]+)/i).map((part, i) => ({ text: part, link: i % 2 === 1 }));
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
// The published input contract may carry a sample value. Show it as a hint only.
export function exampleInput(schema: unknown, name: string) {
  if (!isObject(schema)) return;
  for (const part of [schema.queryParams, schema.body, schema.properties, schema]) {
    const field = isObject(part) ? part[name] : undefined;
    const example = isObject(field) ? field.example : undefined;
    if (typeof example === "string" || typeof example === "number") return String(example).slice(0, 120);
  }
}
