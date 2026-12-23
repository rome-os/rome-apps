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
// Split text so that web addresses can be shown as links, whatever the provider or field.
// Provider content is untrusted: only http and https addresses match, and quotes end them.
export function splitLinks(text: string) {
  return text.split(/(https?:\/\/[^\s"'<>\\]+)/i).map((part, i) => ({ text: part, link: i % 2 === 1 }));
}
