# API Hub

Find APIs and models across fal, Monid and treg. Compare who provides a service, which account may be charged and what each route accepts. Use the dashboard or ask your Rome agent in a private guardian conversation.

## Try it

1. Search **Explore** for `douyin.video.detail`, 抖音视频详情, XHS or FLUX. Browse the public catalog without a key.
2. Open a result. A video ID, a share link and a full URL can require different routes. **About** lists the price, limitations and input schema.
3. Add your own key for each platform in **Connections**. The estimated cost is next to **Run**. Fill in the inputs and choose **Run** to submit at that price. The provider’s response appears in the same dialog as returned, with clickable links.
4. Approve or reject an agent request in the original conversation or in Rome’s approvals. Use **Approvals** in API Hub to review parameters. Follow a pending job or check a receipt in **Activity**.

## Search and call

Start with `api-hub:search` and a public `query`. A shared operation name groups related tasks. Each `routeId` identifies a specific gateway and native endpoint. A model publisher may differ from the inference provider. Unknown providers and dynamically selected routes stay labeled. Response fields remain provider-specific.

Search returns the published inputs of each route and reads them live for connected platforms. Set `details=false` to skip that. Nested values appear as `json` inputs, with their full shape in `api-hub:inspect`. Use `api-hub:inspect` for extra detail or pass the selected `routeId` and flat `input` directly to `api-hub:call`. It previews by default. A submission needs `dryRun=false` and a unique `requestId`. Reuse the same ID on retries. Set `approvalOnly=true` to require a guardian decision even if the latest quote qualifies for automatic execution. A price that one rate cannot describe also shows the platform’s own pricing rule in **About** and in the approval. In the dashboard, **Run** submits the request and records your approval in one step. If the live price differs from the one on screen, nothing is sent and the new price is shown. The server still rechecks the connection, policy, contract, quote and budget. Review pending calls and their reasons in **Approvals**. Its count includes every pending request, with 30 per page independent of **Activity**. **Budget** controls spending limits and automatic reads. An approval cannot override a hard limit. Use `api-hub:get_run` with the local `runId` to check progress and `api-hub:budget` to read the policy and remaining funds. Large agent results keep receipt fields and replace only the output in `data` with a truncated preview.

When an agent submission needs confirmation, API Hub calls an explicit, approval-gated action. Rome creates a single decision for the original conversation and its central approvals. The card shows the operation, gateway, estimated price or maximum, and reason. In webchat expand the turn’s Trace and the API Hub call for the input. From central approvals, match the short request reference in **API Hub → Approvals** and open **View parameters** before deciding. The reference is for display only. The app forwards decisions on agent requests to Rome. Dashboard submissions use local approval. Previews, automatic reads and blocked requests create no cards.

Rome retains the original tool arguments for trace and replay. The card preview omits them. Never include secrets in inputs. Approval rechecks the connection, policy, contract, quote and budget before sending. An update to API Hub can void requests that were waiting for approval. Submit them again. A replay cannot submit a different request. A rejected request never reserves funds. API Hub reconciles rejections on status reads on hosts with approval lookup. Without that lookup the local pending copy expires after 15 minutes. The original Rome card may remain visible after expiry, but the request cannot run.

**Explore** lists the whole catalog until you search: connected platforms first, then the endpoints you use most. Search also matches common synonyms, and corrects a misspelled word when nothing in the catalog starts with it. `corrected` in the result shows the words used. The words you typed rank above synonyms. The dashboard shows very low prices per thousand or million units.

Search prioritizes direct keyword matches, then availability and approval status as known from the catalog. Successful calls in the last 30 days break ties. **Cheapest of identical routes first** compares routes on different gateways only if they resell the same provider’s endpoint. A path that one gateway lists several times stands for different operations and is not compared. Live inspection covers the visible page. It changes the order only for that comparison, because Monid names an endpoint’s HTTP method only to a connected account. Offers on different pages, or on Monid without a key, are not compared. Related platforms such as Douyin and TikTok are labeled separately.

Labels in **Explore** describe the route as it stands for you:

| Label | Meaning |
| --- | --- |
| Ready | The platform is connected and the budget allows the call. |
| Connect … | The platform has no active key. |
| Blocked by budget | The current spending policy refuses the call. |
| Unavailable | The platform retired the endpoint, publishes no inputs that API Hub can read and send, needs a file upload, or returns the content of a file, also as base64. **About** says which. |

A badge such as **treg & TikHub** names the gateway account first, then the service behind it when it is known and different. Hover over it to see who bills you and who provides the service. Names, descriptions and parameters come from the platform catalogs as published.

## Coverage and spending

API Hub maintains one adapter per platform and no list of endpoints. Every endpoint is recognized from what its platform publishes:

| Platform | Inputs | Price | Effect |
| --- | --- | --- | --- |
| fal | OpenAPI schema of the model | Account unit price | Reads, unless the model is named or listed as creating, uploading, cloning or training something |
| Monid | JSON Schema from an authenticated inspection | Published price, if it is a single rate | HTTP method and name. A POST stays unknown |
| treg | Input definitions in the catalog | Published cost | Tool kind, scope and HTTP method |

Basic types, choices, ranges and required values are checked before sending. The provider checks patterns and nested values. The dashboard asks for one extra confirmation if a call writes something or the platform does not say. Only a declared read with a fixed, capped price can run without approval. Prices come from the platforms and can differ from the final charge.


- Monid automatic reads require a GET endpoint, an enabled policy, a price strictly below the threshold and a fresh authenticated inspection. In [Monid’s OpenAPI schema](https://monid.ai/openapi.json), an InspectResponse without `byok` uses Monid’s key. Public listings alone never qualify. Metered prices, per-call quotes with additional rules, workspace keys and ambiguous inspections require individual approval without hard caps. An amount above a metered estimate does not pause spending. Monid’s `maxCost` cannot cap the vendor’s separate charge, even when fallback is disabled. If a run expected to use Monid’s key reveals workspace billing or an incomplete vendor call history, API Hub pauses new submissions and retains the hold. Every reported attempt must identify its credential source. A later platform label alone cannot clear that hold. Automatic settlement requires a verified vendor charge or an ordered workspace refusal and platform retry. Otherwise, confirm the total in **Activity**. A 202 acceptance or an in-progress run keeps its budget hold until a final receipt arrives, even if the provider reports an HTTP error. For large responses, the app requests a first output slice of up to 24 KiB so that the receipt and remote run ID remain available.
- treg includes routed tools and asynchronous tasks, which are followed through its task API. Checks keep to the interval that treg asks for, because a team key can be billed for them. Until the next one is due, **Check status** shows the last known state. Search displays treg’s USD conversions and grouped billing units. For very small rates, read the displayed quantity alongside the price. For example, a price of $0.0012 per 10,000 characters scales with the input length. A tool whose request body is a list takes that list as one JSON input. A tool is unavailable if treg cannot carry its inputs as published. A price that treg marks as its lowest is shown with “From”. NDJSON results become a list, and CSV or Markdown results stay text. A cost ceiling is sent only with a plain per-call USD price. treg caps routed calls itself. The app rechecks the entire quote before dispatch, even if the numeric price stays the same. Its gateway receipt may exclude charges to a team’s upstream key. If a synchronous result is unreadable, its status can be `unknown` even when the charge is confirmed.
- With a connected fal account, search looks up [unit prices](https://fal.ai/docs/platform-apis/v1/models/pricing) for the current page in one request. Account rates stay out of the public index. A unit price is indicative and the final charge can be unknown.
- Uncapped requests require individual approval. A daily or weekly limit or a per-request `maxCostUsd` blocks them. Limits cover calls through this app alone. The week begins Monday in the configured time zone.
- Replacing or removing a key prevents status checks on jobs submitted with its previous revision. In **Activity**, the signed-in guardian can choose **Stop tracking** immediately for these jobs. With the original key, **Check status** remains available and **Stop tracking** becomes an option 24 hours after submission. Time alone never stops tracking or settles a charge. The remote job may still run. API Hub keeps the remote ID and budget hold, marks the outcome as unknown and never resubmits the job. The next balance check takes over its estimate. Temporarily disabling a connection preserves its revision.
- A failed fal generation can still have incurred GPU charges. If fal confirms completion but fetching the result returns HTTP 404, the job moves to `unknown` with its ID and hold intact. A completed job whose result returns HTTP 422 or 499 is marked failed and keeps its hold. Its estimate counts until a balance check corrects it.
- Nobody has to look up single charges. API Hub reads the free balance of each connected platform and compares it with its own records. The difference is stored as a correction, without a cause: an estimate that was off, late billing, a top-up or the same key used elsewhere. Corrections count toward the daily and weekly totals. Money added to an account never raises a limit. Checks run beside normal use, at most every five minutes per platform, and with the daily refresh. They wait up to an hour for running jobs. **Budget** shows balances and corrections, and **Check now** runs one immediately. A key without permission to read billing keeps its estimates. On fal that permission is `billing:usage:read`. A new key starts from its first balance.
- New listings work without an app update. The app reads the live contract before each submission. If an outcome is uncertain, verify it with the provider before placing another order.

## Local data

Migration 0013 adds the last balance of each platform, the corrections, and a time on each run whose estimate a balance check took over.

Migration 0002 adds a policy revision and a per-run lookup lease. Budget saves must include the revision read with the form. A stale save returns HTTP 409 and the dashboard reloads the current policy for review. A dashboard or agent checking a Monid run already being polled gets the last stored state. The lease expires after 30 seconds if the worker stops.

Migration 0003 records whether a Monid run may have reached the provider. A later `BLOCKED` receipt cannot clear a reservation if any earlier response indicated an attempt or charge. Verify the total in **Activity** in that case. The same safeguard applies to Monid jobs already pending during upgrade because their earlier receipts are unavailable. A confirmed pre-dispatch block on a new job still releases the hold, even if Monid selected a workspace credential.

Migration 0004 retains the highest amounts reported by Monid and the vendor while a job is pending. API Hub rounds pending amounts up to the nearest microdollar for comparison only. Final charges must be exact to six decimal places or require guardian reconciliation. An amount above the reservation pauses submissions immediately. A later block cannot erase billed units, results or stored output. A platform retry cannot clear evidence of a successful workspace response or vendor charge. Pre-upgrade pending workspace runs with possible dispatch also keep their hold if a later receipt claims a fallback.

Migration 0005 records when Monid stops guaranteeing a previously confirmed ceiling. The app checks each acceptance and pending lookup against the original reservation, even after a catalog refresh. A missing or invalid quote, usage pricing or a higher per-call price pauses submissions. A later quote alone cannot restore available funds. A verified final charge or guardian reconciliation clears the hold. Review the bill before resuming submissions in **Budget**.

Migration 0006 marks outstanding Monid jobs as unconfirmed because older versions could discard the original quote. Under a daily or weekly limit, new submissions wait for the first stored receipt and stay blocked if the charge is unknown. If saving a receipt fails, API Hub tries to retain the remote ID and billing evidence so you can keep checking the job. It never resends the request. A `platform` label on a Monid run indicates a possible fallback. Check the total in **Activity** if the receipt lacks the original workspace refusal and retry.

Migration 0007 marks each Monid lookup as unconfirmed before sending it. If the lookup returns no receipt, the previous reservation stays in effect. If both receipt writes fail, a retry assumes the workspace may have been charged. A gateway charge, refusal or fallback alone cannot release the hold. A verified workspace total can settle the run. Otherwise, check both bills and record the combined total in **Activity**. This also protects pending Monid jobs during upgrade because earlier versions could lose a receipt.

Migration 0008 indexes unsettled runs. While a Monid submission or lookup has an outstanding receipt, automatic reads require approval even without daily or weekly limits and across period changes. Active spending limits still block submissions when the charge for that period is unknown.

Migration 0009 protects earlier Monid submissions that lost their response and pending workspace calls whose billed units were not retained. If a submission response is missing, verify the total in **Activity** before automatic reads resume. Workspace usage keeps the hold even if a later receipt reports a free platform retry.

Migration 0010 protects pending workspace attempts whose earlier HTTP status was lost. A vendor can bill a failed request. If a later platform retry contradicts a possible workspace charge, verify the combined total in **Activity**. A confirmed workspace refusal (401, 402, 403 or 429) still allows normal settlement of the platform retry.

If saving an automatic pause fails, the recovered run records the pause with its own policy revision. It blocks submissions even without periodic limits, after settlement and across budget periods. Review the bill, then open **Budget**, clear **Pause all submissions** and save the current policy to resume. An older form cannot clear a newer pause.

Migration 0011 makes cached listings available under the generic contracts and schedules a full catalog refresh. Approvals pending during the upgrade must be requested again.

Rome refreshes public metadata on startup and daily in batches. Catalog coverage is partial while scans progress. Search can look up known public keywords and refresh selected quotes. Indexing and ranking use no AI credits. Disable a platform to pause its synchronization and calls.

The app keeps its own encrypted credentials on this instance. It does not import keys from other apps. Only the signed-in guardian can manage keys, spending rules and approvals. Approval requests expire after 15 minutes. Encrypted results are cleared on subsequent activity after 24 hours. Usage records remain for budgeting and history. Keep the instance and its backups private.
