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
