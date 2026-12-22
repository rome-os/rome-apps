import { describe, expect, it } from "vitest";
import type { Candidate } from "../src/lib/catalog";
import { access, brandLabel, headings, taskLabel } from "../src/web/labels";
import { exampleInput, repairJson, summarize, unwrap, webUrl } from "../src/web/result";

const zh = (text: string) => text;
const en = (_: string, text: string) => text;
const candidate = (patch: Partial<Candidate>) =>
  ({
    gateway: "treg",
    provider: "tikhub",
    operation: "douyin.video.detail",
    name: "Douyin video details by video id",
    description: "Get single video data",
    availability: "callable",
    ...patch,
  }) as Candidate;

describe("route labels", () => {
  it("names the payer first and the provider only when it is known and different", () => {
    expect(brandLabel({ gateway: "treg", provider: "tikhub" })).toBe("treg & TikHub");
    expect(brandLabel({ gateway: "monid", provider: "Monid" })).toBe("Monid");
    expect(brandLabel({ gateway: "fal", provider: "unknown" })).toBe("fal");
    expect(brandLabel({ gateway: "treg", provider: "dynamic" })).toBe("treg");
  });
  it("shows one title and one line of explanation", () => {
    expect(headings(candidate({}), zh)).toEqual({
      title: "抖音视频详情",
      subtitle: "Douyin video details by video id",
    });
    const routed = candidate({ provider: "dynamic", name: "routed: best of 8 providers" });
    expect(headings(routed, zh).subtitle).toBe("treg 从 8 家提供方中自动选择");
    expect(headings(candidate({ operation: "video.generate.text", name: "Seedance" }), en).title).toBe(
      "Seedance",
    );
    expect(taskLabel("reddit.search.posts", zh)).toBe("Reddit 帖子搜索");
    expect(taskLabel("constructor.video.detail", zh)).toBeNull();
  });
  it("distinguishes a missing key from an unsupported route", () => {
    expect(access(candidate({ availability: "connect" }), zh).label).toBe("需接入 treg");
    expect(access(candidate({ availability: "catalog_only" }), zh).label).toBe("仅供查阅");
  });
});

describe("result summary", () => {
  const detail = {
    code: 200,
    data: {
      aweme_detail: {
        desc: "A video",
        author: { nickname: "Creator", avatar_thumb: { url_list: ["https://cdn.example/avatar.jpg"] } },
        statistics: { digg_count: 12, comment_count: 3, play_count: 0 },
        music: { title: "Song", play_url: { url_list: ["https://cdn.example/song.mp3"] } },
        video: {
          play_addr: { url_list: ["http://cdn.example/play.mp4", "https://backup.example/play.mp4"] },
          bit_rate: [{ play_addr: { url_list: ["https://cdn.example/low.mp4"] } }],
        },
      },
    },
  };
  it("finds the video, its author and counts in a nested provider response, omitting withheld plays", () => {
    expect(summarize(detail)).toEqual({
      title: "A video",
      author: "Creator",
      stats: [
        { name: "likes", value: 12 },
        { name: "comments", value: 3 },
      ],
      media: [{ kind: "video", url: "https://cdn.example/play.mp4" }],
    });
  });
  it("lists generated images", () => {
    expect(summarize({ images: [{ url: "https://fal.media/a.png" }], seed: 1 })?.media).toEqual([
      { kind: "image", url: "https://fal.media/a.png" },
    ]);
  });
  it("does not present the first search result as the answer", () => {
    expect(summarize({ data: { videos: [detail.data.aweme_detail] } })).toBeNull();
    expect(summarize("text")).toBeNull();
  });
  it("only links to web addresses", () => {
    for (const url of ["javascript:alert(1)", "data:text/html,x", "https://u:p@example.com", "/local", 1])
      expect(webUrl(url)).toBeUndefined();
  });
  it("recovers complete fields from a response cut at any point", () => {
    const text = JSON.stringify(detail);
    for (let i = 1; i < text.length; i++) expect(repairJson(text.slice(0, i))).toBeTypeOf("object");
    const cut = { truncated: true, preview: text.slice(0, text.indexOf("bit_rate")) };
    expect(unwrap(cut).truncated).toBe(true);
    expect(summarize(cut)?.media).toHaveLength(1);
  });
  it("reads sample values from either part of the input contract", () => {
    expect(exampleInput({ queryParams: { aweme_id: { example: "744" } } }, "aweme_id")).toBe("744");
    expect(exampleInput({ body: { limit: { example: 5 } } }, "limit")).toBe("5");
    expect(exampleInput(null, "limit")).toBeUndefined();
  });
});
