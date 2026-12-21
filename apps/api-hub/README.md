# API Hub

Find APIs and models across fal, Monid and treg. Compare who provides a service, which account may be charged and what each route accepts. Use the dashboard or ask your Rome agent in a private guardian conversation.

## Try it

1. Search **Explore** for `douyin.video.detail`, 抖音视频详情, XHS or FLUX. Browse the public catalog without a key.
2. Expand a result to check its native inputs, price, output description and limitations. A video ID, a share link and a full URL can require different routes.
3. Add your own key for each platform in **Connections**. Preview a supported request, then review its spending decision.
4. Approve or reject an agent request in the original conversation or in Rome’s approvals. Use **Approvals** in API Hub for dashboard requests and to review parameters. Follow a pending job or check a receipt in **Activity**.

## Search and call

Start with `api-hub:search` and a public `query`. A shared operation name groups related tasks. Each `routeId` identifies a specific gateway and native endpoint. A model publisher may differ from the inference provider. Unknown providers and dynamically selected routes stay labeled. Response fields remain provider-specific.

Search returns typed inputs for supported routes. Use `api-hub:inspect` for extra detail or pass the selected `routeId` and flat `input` directly to `api-hub:call`. It previews by default. A submission needs `dryRun=false` and a unique `requestId`. Reuse the same ID on retries. Set `approvalOnly=true` to require a guardian decision even if the latest quote qualifies for automatic execution. The dashboard’s **Request approval** button always sets this flag. Review pending calls and their reasons in **Approvals**. Its count includes every pending request, with 30 per page independent of **Activity**. **Budget** controls spending limits and automatic reads. An approval cannot override a hard limit. Use `api-hub:get_run` with the local `runId` to check progress and `api-hub:budget` to read the policy and remaining funds. Large agent results keep receipt fields and replace only the output in `data` with a truncated preview.

When an agent submission needs confirmation, API Hub calls an explicit, approval-gated action. Rome creates a single decision for the original conversation and its central approvals. The card shows the operation, gateway, estimated price or maximum, and reason. In webchat expand the turn’s Trace and the API Hub call for the input. From central approvals, match the short request reference in **API Hub → Approvals** and expand **Parameters & route** before deciding. The reference is for display only. The app forwards decisions on agent requests to Rome. Dashboard submissions use local approval. Previews, automatic reads and blocked requests create no cards.

Rome retains the original tool arguments for trace and replay. The card preview omits them. Never include secrets in inputs. Approval rechecks the connection, policy, contract, quote and budget before sending. A replay cannot submit a different request. A rejected request never reserves funds. API Hub reconciles rejections on status reads on hosts with approval lookup. Without that lookup the local pending copy expires after 15 minutes. The original Rome card may remain visible after expiry, but the request cannot run.

Search prioritizes direct keyword matches, availability and approval status. Successful calls in the last 30 days break ties. Price comparisons apply only to equivalent reviewed contracts. API Hub verifies connected Monid and fal routes in batches of up to five. It ranks all equally relevant candidates together before pagination and applies the billing filter to inspected identities. Results can change between requests if the catalog, usage or availability changes. Related platforms such as Douyin and TikTok are labeled separately.

## Coverage and spending

- Monid supports selected fixed-price public lookups. Automatic reads require an enabled policy, a price strictly below the threshold and a fresh authenticated inspection. In [Monid’s OpenAPI schema](https://monid.ai/openapi.json), an InspectResponse without `byok` uses Monid’s key. Public listings alone never qualify. Workspace keys and ambiguous inspections require individual approval without hard caps. Monid’s `maxCost` cannot cap the vendor’s separate charge, even when fallback is disabled. A zero Monid charge does not establish the vendor cost. A 202 response remains pending until a poll returns the full receipt. For large responses, the app requests a first output slice of up to 24 KiB so that the receipt and remote run ID remain available.
- treg supports selected public lookups, including dynamic routing. Its gateway receipt may exclude charges to a team’s upstream key. If a synchronous result is unreadable, its status can be `unknown` even when the charge is confirmed. fal supports one 512 × 512 image per request through FLUX Schnell. A unit price is indicative and the final charge can be unknown.
- Uncapped requests require individual approval. A daily or weekly limit or a per-request `maxCostUsd` blocks them. Limits cover calls through this app alone. The week begins Monday in the configured time zone.
- Replacing or removing a key prevents status checks on jobs submitted with its previous revision. In **Activity**, the signed-in guardian can choose **Stop tracking** for these jobs. The remote job may still run. API Hub keeps the remote ID and budget hold, marks the outcome as unknown and never resubmits the job. Wait for the final bill before recording the charge. Temporarily disabling a connection preserves its revision.
- A failed fal generation can still have incurred GPU charges. Unconfirmed uncapped charges prevent further spending under hard limits. After verifying the total with all billers, the signed-in guardian can record it once in **Activity** on a finished request. This updates the local ledger only. The original outcome and estimate remain available. Migration 0001 adds a nullable timestamp for this confirmation.
- Other models and operations are available for discovery. New listings do not gain execution privileges automatically. The app checks the live contract before submission. If an outcome is uncertain, verify it with the provider before placing another order.

## Local data

Rome refreshes public metadata on startup and daily in batches. Catalog coverage is partial while scans progress. Search can look up known public keywords and refresh selected quotes. Indexing and ranking use no AI credits. Disable a platform to pause its synchronization and calls.

The app keeps its own encrypted credentials on this instance. It does not import keys from other apps. Only the signed-in guardian can manage keys, spending rules and approvals. Approval requests expire after 15 minutes. Encrypted results are cleared on subsequent activity after 24 hours. Usage records remain for budgeting and history. Keep the instance and its backups private.
