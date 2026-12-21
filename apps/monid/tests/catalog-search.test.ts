import { expect, test, vi } from "vitest";
import { catalogQuery, searchCatalog } from "../src/lib/catalog-search";

test("normalizes platform aliases, mixed scripts, and common intents without matching inside words", () => {
  for (const name of ["抖音", "Douyin", "Dou Yin", "dy", "ＤＹ"]) {
    expect(catalogQuery(name + "视频详情")).toBe("douyin video detail");
  }
  for (const name of [
    "小红书",
    "小紅書",
    "小红薯",
    "xiaohongshu",
    "Xiao Hong Shu",
    "XHS",
    "RedNote",
    "RedNode",
    "RedBook",
    "Little Red Book",
  ]) {
    expect(catalogQuery(name + "笔记评论")).toBe("xiaohongshu note comments");
  }
  expect(catalogQuery("抖音国际版 视频")).toBe("tiktok video");
  expect(catalogQuery("获取抖音视频的评论")).toBe("douyin video comments");
  expect(catalogQuery("B站用户主页")).toBe("bilibili profile");
  expect(catalogQuery("study next steps on reddit")).toBe("study next steps on reddit");
});

test("keeps primary matches first and marks related platforms even if the catalog mixes them", async () => {
  const douyin = { id: "everyinfra:/douyin/video", supported: true };
  const tiktok = { id: "treg.tiktok.video.detail", supported: true };
  const other = { id: "other.douyin.unreviewed", supported: false };
  const lookup = vi.fn(async (text: string) =>
    text.startsWith("douyin") ? [tiktok, other, douyin, douyin] : [tiktok, douyin],
  );
  expect(await searchCatalog("抖音视频", 3, lookup)).toEqual([douyin, other, { ...tiktok, relatedPlatform: "tiktok" }]);
  expect(lookup.mock.calls.map(([q]) => q)).toEqual(["douyin video", "tiktok video"]);
  expect(await searchCatalog("Tik Tok video", 2, lookup)).toEqual([tiktok, { ...douyin, relatedPlatform: "douyin" }]);
  expect(await searchCatalog("抖音", 1, lookup)).toEqual([douyin]);
  expect(await searchCatalog("Douyin TikTok", 3, lookup)).toEqual([tiktok, douyin, other]);
  expect(lookup).toHaveBeenCalledTimes(6);
});

test("an unavailable related catalog does not hide results or mask a primary failure", async () => {
  const result = { id: "tikhub.douyin-app-v3-fetch-one-video", supported: true };
  const lookup = async (text: string) => {
    if (text === "tiktok") throw new Error("offline");
    return [result];
  };
  expect(await searchCatalog("抖音", 10, lookup)).toEqual([result]);
  await expect(searchCatalog("TikTok", 10, lookup)).rejects.toThrow("offline");
});

test("only expand ambiguous aliases in clear platform queries", async () => {
  for (const text of ["1920 x 1080", "x.com posts", "搜狐", "搜狗", "YouTube plug-ins", "Audi TT", "TT racing"]) {
    const lookup = vi.fn(async () => []);
    await searchCatalog(text, 20, lookup);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(text, 20);
  }
  expect(catalogQuery("X")).toBe("twitter");
  expect(catalogQuery("X posts")).toBe("twitter posts");
  expect(catalogQuery("search TT videos")).toBe("search tiktok videos");
  expect(catalogQuery("IG用户主页")).toBe("instagram profile");
  expect(catalogQuery("yt transcript")).toBe("youtube transcript");
  expect(catalogQuery("KS视频")).toBe("kuaishou video");
  expect(catalogQuery("搜抖音视频")).toBe("search douyin video");
});

test("related matches never displace callable matches for the requested platform", async () => {
  const first = { id: "everyinfra:/douyin/video", supported: true };
  const second = { id: "tikhub.douyin-app-v3-fetch-one-video", supported: true };
  const related = { id: "treg.tiktok.video.detail", supported: false };
  const lookup = async (text: string) => (text.startsWith("douyin") ? [first, second] : [related]);
  expect(await searchCatalog("抖音", 2, lookup)).toEqual([first, second]);
  expect(await searchCatalog("抖音", 3, lookup)).toEqual([first, second, { ...related, relatedPlatform: "tiktok" }]);
  for (const supported of [true, false]) {
    const extra = { ...related, supported };
    const fallback = { ...second, supported: false };
    const mixed = async (text: string) => (text.startsWith("douyin") ? [first, fallback] : [extra]);
    expect(await searchCatalog("抖音", 2, mixed)).toEqual([
      first,
      supported ? { ...extra, relatedPlatform: "tiktok" } : fallback,
    ]);
  }
});

test("keep requested results ahead of unrelated primary hits, even for inspect-only matches", async () => {
  const unrelated = { id: "treg.youtube.video.detail", supported: true };
  const requested = { id: "treg.douyin.video.detail", supported: false };
  const related = { id: "everyinfra:/tiktok/video", supported: true };
  const lookup = async (text: string) => (text.startsWith("douyin") ? [unrelated, requested] : [related]);
  const marked = { ...related, relatedPlatform: "tiktok" };
  expect(await searchCatalog("抖音", 1, lookup)).toEqual([requested]);
  expect(await searchCatalog("抖音", 2, lookup)).toEqual([requested, marked]);
  expect(await searchCatalog("抖音", 2, async (text) => (text.startsWith("douyin") ? [] : [related]))).toEqual([
    marked,
  ]);
});
