// Split text so that web addresses can be shown as links, whatever the provider or field.
// Provider content is untrusted: only http and https addresses match, and quotes end them.
export function splitLinks(text: string) {
  return text.split(/(https?:\/\/[^\s"'<>\\]+)/i).map((part, i) => ({ text: part, link: i % 2 === 1 }));
}
