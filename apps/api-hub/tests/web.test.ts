import { describe, expect, it } from "vitest";
import type { Candidate } from "../src/lib/catalog";
import { access, billerText, brandLabel, headings, inputHint, providerText } from "../src/web/labels";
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
  it("lists the inputs a route needs", () => {
    expect(inputHint({ fields: [], identity: ["video_id", "url"] }, zh)).toBe("需要：video_id 或 url");
    expect(inputHint({ fields: [] }, zh)).toBe("");
  });
  it("distinguishes a missing key from an unsupported route", () => {
    const route = (availability: string) => ({ gateway: "monid", availability }) as Candidate;
    expect(access(route("connect"), zh).label).toBe("需接入 Monid");
    expect(access(route("catalog_only"), zh).label).toBe("仅供查阅");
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
  it("reads sample values from either part of the input contract", () => {
    expect(exampleInput({ queryParams: { aweme_id: { example: "744" } } }, "aweme_id")).toBe("744");
    expect(exampleInput({ body: { limit: { example: 5 } } }, "limit")).toBe("5");
    expect(exampleInput(null, "limit")).toBeUndefined();
  });
});
