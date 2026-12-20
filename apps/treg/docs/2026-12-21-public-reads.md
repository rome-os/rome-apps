# treg public reads

The first release gives the guardian a catalog, a free request preview, an explicit one-request budget, a balance check and a local ledger. Both the UI and the five actions use the same validation and dispatch functions. The two apps ship separately, including their own assets and migrations.

## Trust and pricing

- The host must identify the guardian. Actions reject groups and missing attribution. Do not pass credentials via actions.
- The credential is stored in plain text in the app's settings table, following the existing TikHub deployment model. Only a configured flag is exposed. Protect database backups accordingly.
- Only the local public-read list can dispatch. The current contract is checked again on submission. The request is sent once to a fixed HTTPS origin without redirects. No catalog refresh expands that list.
- Routed POST and direct TikHub GET calls use the gateway ceiling. The app reads billed micro-USD from the response header. Misses may be billed, own keys can incur separate costs and fallback can use the team balance. Stored answers may be unavailable.
- Calls start with an unknown outcome. Input values, raw replies and error bodies are excluded from the ledger. Check upstream usage after an interruption. Result retrieval is limited to IDs recorded here.
- Verification covers local SQLite migrations, API and action guards, replay prevention, budget validation, projection and malformed responses. Checked 27 routed contracts and 11 direct contracts against the live catalog. Verified discovery, preview and balance lookup. Paid settlement and arbitrary future contracts remain outside this validation.

## References

- [treg calling and billing](https://treg.to/calling.md)
- [treg catalog and routing](https://treg.to/skill.md)
