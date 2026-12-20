# Monid public reads

The first release gives the guardian a catalog, a free request preview, an explicit one-request budget, a balance check and a local ledger. Both the UI and the five actions use the same validation and dispatch functions. The two apps ship separately, including their own assets and migrations.

## Trust and pricing

- The host must identify the guardian. Actions reject groups and missing attribution. Do not pass credentials via actions.
- The credential is stored in plain text in the app's settings table, following the existing TikHub deployment model. Only a configured flag is exposed. Protect database backups accordingly.
- Only the local public-read list can dispatch. The current contract is checked again on submission. The request is sent once to a fixed HTTPS origin without redirects. No catalog refresh expands that list.
- Only fixed USD per-call quotes are executable. A changed quote above the accepted amount blocks submission. There is no server-enforced price guarantee. A completed run with an unsuccessful provider HTTP status is a failed read. Check a pending run by its existing ID.
- Calls start with an unknown outcome. Input values, raw replies and error bodies are excluded from the ledger. Check upstream usage after an interruption. Result retrieval is limited to IDs recorded here.
- Verification covers local SQLite migrations, API and action guards, replay prevention, budget validation, projection and malformed responses. Checked 28 live contracts with Monid discovery and inspection. A free CLI lookup and result check supplied the response shapes for a local replay. Paid settlement and arbitrary future contracts remain outside this validation.

## References

- [Monid API](https://docs.monid.ai/api/run.html)
- [Monid CLI](https://github.com/monid-ai/cli)
