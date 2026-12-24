// Search terms that mean the same thing for finding an endpoint. These are general
// words, never platforms: related platforms are not interchangeable.
const synonyms = [
  ["detail", "info", "information", "metadata"],
  ["post", "posts", "note", "tweet", "tweets", "article", "articles"],
  ["comment", "comments", "reply", "replies"],
  ["user", "profile", "account", "accounts", "creator", "creators", "author"],
  ["follower", "followers", "fans"],
  ["search", "find", "lookup"],
  ["transcript", "transcripts", "transcription", "subtitle", "subtitles", "caption", "captions"],
  ["image", "photo", "photos", "picture", "pictures"],
  ["music", "song", "songs", "audio", "sound"],
  ["stats", "statistics", "analytics", "metrics", "engagement"],
  ["trending", "trends", "hot", "popular"],
  ["generate", "generation", "create"],
  ["news", "headlines"],
  ["product", "products", "item", "items"],
];
const groups = new Map(synonyms.flatMap((group) => group.map((word) => [word, group] as const)));
export const alternatives = (word: string) => (groups.get(word) ?? []).filter((other) => other !== word);

// Optimal string alignment: one typo is a missing, extra, wrong or swapped letter.
export function distance(a: string, b: string) {
  let older: number[] = [],
    last = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      row[j] = Math.min(last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + (same ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        row[j] = Math.min(row[j]!, older[j - 2]! + 1);
    }
    older = last;
    last = row;
  }
  return last[b.length]!;
}

// Short, mixed and known general words are used as typed.
export const correctable = (word: string) => /^[a-z]{4,}$/.test(word) && !groups.has(word);
// Correct a word only when nothing in the catalog starts with it.
export function correct(word: string, vocabulary: Map<string, number>) {
  if (!correctable(word)) return word;
  for (const known of vocabulary.keys()) if (known.startsWith(word)) return word;
  const limit = word.length < 8 ? 1 : 2;
  let best = { word, typos: limit + 1, count: 0 };
  for (const [known, count] of vocabulary) {
    if (!/^[a-z]{4,}$/.test(known) || Math.abs(known.length - word.length) > limit) continue;
    const typos = distance(word, known);
    if (typos < best.typos || (typos === best.typos && typos <= limit && count > best.count))
      best = { word: known, typos, count };
  }
  return best.word;
}
