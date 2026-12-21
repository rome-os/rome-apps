# Monid

Compare public data APIs by price and availability. Try a Reddit search, look up a YouTube video, or find a provider for a social research task.

- Add a Monid API key in Settings to search the catalog and check wallet funds.
- Inspect input fields and pricing. Preview a request for free, then confirm a single lookup.
- Follow pending runs from History and see both provider status and reported charges.
- Use the same tools with your Rome agent in a private guardian conversation.

## Agent search

Start with `monid:monid_search_endpoints`. Try `抖音视频详情`, `dou yin video detail`, `XHS` or `RedNote`. Douyin and TikTok can appear as related platforms. Check the platform before using an ID.

Supported results include the USD price and typed fields from the reviewed input list. Send the ID and flat input directly to `monid:monid_call` for a preview or a single authorized lookup. The app checks the live contract again. Use `monid:monid_inspect_endpoint` for more detail.

## Before you call

The app checks the current fixed per-call quote against your budget before submitting. Monid determines the final charge. Variable-price tools are available for inspection only.

Only reviewed public reads are enabled. Other entries are for discovery. Do not provide login cookies or private data. Credentials are stored in plain text in the local app database. History stores metadata only. If a result is uncertain, check usage before sending another request.

[Monid documentation](https://docs.monid.ai/)
