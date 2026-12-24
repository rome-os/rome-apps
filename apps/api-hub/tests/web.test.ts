import { describe, expect, it } from "vitest";
import type { Candidate } from "../src/lib/catalog";
import { alternatives, correct } from "../src/lib/expand";
import { words } from "../src/lib/terms";
import { access, billerText, brandLabel, headings, priceText, providerText } from "../src/web/labels";
import { exampleInput, splitLinks } from "../src/web/result";

const zh = (text: string) => text;

describe("route labels", () => {
  it("names the payer first and the provider only when it is known and different", () => {
    expect(brandLabel({ gateway: "treg", provider: "tikhub", providerName: "TikHub" })).toBe("treg & TikHub");
    expect(brandLabel({ gateway: "treg", provider: "tikhub" })).toBe("treg & tikhub");
    expect(brandLabel({ gateway: "monid", provider: "Monid" })).toBe("Monid");
    expect(brandLabel({ gateway: "fal", provider: "unknown" })).toBe("fal");
    expect(brandLabel({ gateway: "treg", provider: "dynamic" })).toBe("treg");
  });
  it("spells out the biller and provider", () => {
    expect(billerText("treg / upstream key", zh)).toBe("treg / 上游密钥账户");
    expect(providerText({ gateway: "treg", provider: "dynamic" }, zh)).toBe("由平台自动选择");
    expect(providerText({ gateway: "fal", provider: "unknown" }, zh)).toBe("平台未披露");
  });
  it("uses the catalog name, or the operation when the route has none", () => {
    const route = { name: "Video details", description: "One video", operation: "a.video", provider: "x" };
    expect(headings(route)).toEqual({ title: "Video details", subtitle: "One video" });
    expect(headings({ ...route, provider: "dynamic" }).title).toBe("a.video");
    expect(headings({ ...route, name: "/a/video" }).title).toBe("a.video");
    expect(headings({ ...route, description: route.name }).subtitle).toBe("");
  });
  it("quotes tiny prices per thousand or million units", () => {
    expect(priceText(0.000806, "call", zh)).toBe("$0.806 / 千次");
    expect(priceText(0.001, "call", zh)).toBe("$1.00 / 千次");
    expect(priceText(0.000002, "result", zh)).toBe("$2.00 / 百万条结果");
    expect(priceText(0.0012, "10,000 characters", zh)).toBe("$0.12 / 百万 characters");
    expect(priceText(0.014, "1000 tokens", zh)).toBe("$0.014 / 千 tokens");
    expect(priceText(0.05, "call", zh)).toBe("$0.05 / 次");
    expect(priceText(0, "call", zh)).toBe("$0.00 / 次");
    expect(priceText(0.000806, "PER_CALL", (_, en) => en)).toBe("$0.806 / 1K per call");
  });
  it("distinguishes a missing key from an unsupported route", () => {
    const route = (availability: string) => ({ gateway: "monid", availability }) as Candidate;
    expect(access(route("connect"), zh).label).toBe("需接入 Monid");
    expect(access(route("catalog_only"), zh).label).toBe("暂不支持运行");
  });
});

describe("search words", () => {
  const vocabulary = new Map([
    ["douyin", 9],
    ["instagram", 5],
    ["seedance", 3],
    ["comments", 4],
    ["weather", 1],
  ]);
  it("corrects typos only when nothing starts with the word", () => {
    for (const [typo, word] of [
      ["douyn", "douyin"],
      ["duoyin", "douyin"],
      ["instagarm", "instagram"],
      ["seadance", "seedance"],
      ["insta", "insta"],
      ["zzzzzz", "zzzzzz"],
      ["abc", "abc"],
    ] as const)
      expect(correct(typo, vocabulary)).toBe(word);
  });
  it("reads a platform abbreviation before any word for a task", () => {
    expect(words("yt transcript")).toEqual(["youtube", "transcript"]);
    expect(words("yt subtitles")).toEqual(["youtube", "subtitles"]);
    expect(words("ig account")).toEqual(["instagram", "account"]);
    expect(words("x ray")).toEqual(["x", "ray"]);
    expect(words("ig粉丝")).toEqual(["instagram", "followers"]);
    expect(words("ig fans")).toEqual(["instagram", "fans"]);
    expect(words("ig photos")).toEqual(["instagram", "photos"]);
    expect(words("ig analytics")).toEqual(words("instagram analytics"));
    expect(words("yt 热门")).toEqual(words("youtube 热门"));
    expect(words("tt songs")).toEqual(words("tiktok songs"));
    expect(words("ig直播")).toEqual(words("instagram 直播"));
    expect(words("yt 下载")).toEqual(words("youtube 下载"));
    expect(words("ig products")).toEqual(words("instagram products"));
    expect(words("yt news")).toEqual(words("youtube news"));
    for (const verb of ["search", "find", "lookup"])
      expect(words(verb + " yt subtitles")).toEqual([verb, "youtube", "subtitles"]);
  });
  it("knows general synonyms but never swaps platforms", () => {
    expect(alternatives("profile")).toContain("user");
    expect(alternatives("douyin")).toEqual([]);
  });
});

describe("response", () => {
  it("links web addresses in any field and nothing else", () => {
    const url = "https://cdn.example/a.mp4?x=1&y=2";
    const text = JSON.stringify({ any: { field: [url] }, bad: "javascript:alert(1)", note: 'see "' + url });
    const parts = splitLinks(text);
    expect(parts.map((p) => p.text).join("")).toBe(text);
    expect(parts.filter((p) => p.link).map((p) => p.text)).toEqual([url, url]);
  });
  it("leaves the punctuation around an address out of the link", () => {
    const url = "https://example.com/a";
    const links = (text: string) => {
      const parts = splitLinks(text);
      expect(parts.map((p) => p.text).join("")).toBe(text);
      return parts.filter((p) => p.link).map((p) => p.text);
    };
    for (const text of [`See ${url}.`, `(${url}), then`, `[doc](${url})`, `见 ${url}。`, `**${url}**`])
      expect(links(text)).toEqual([url]);
    expect(links(JSON.stringify({ url: url + "?q=Who." }))).toEqual([url + "?q=Who."]);
    expect(links(url + "?q=Hello!")).toEqual([url + "?q=Hello!"]);
    const name = "https://example.com/O'Brien";
    expect(links(JSON.stringify({ name }))).toEqual([name]);
    expect(links(name)).toEqual([name]);
    expect(links(`<a href='${url}'>`)).toEqual([url]);
    const wiki = "https://en.wikipedia.org/wiki/Mercury_(planet)";
    expect(links(`(${wiki})`)).toEqual([wiki]);
    expect(links(`${url}?q=1&b=x, ${url}/`)).toEqual([url + "?q=1&b=x", url + "/"]);
  });
  it("reads sample values from either part of the input contract", () => {
    expect(exampleInput({ queryParams: { aweme_id: { example: "744" } } }, "aweme_id")).toBe("744");
    expect(exampleInput({ body: { limit: { example: 5 } } }, "limit")).toBe("5");
    // Monid publishes a JSON Schema object for each slot.
    const url = { type: "string", example: "https://example.com" };
    expect(exampleInput({ body: { type: "object", properties: { url } } }, "url")).toBe(url.example);
    expect(exampleInput(null, "limit")).toBeUndefined();
  });
});
