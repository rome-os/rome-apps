# Initial competitor research

- One page: history list plus report view. No database; one folder per research under `apps/data/competitor-research/<id>/` (meta.json, source.html, report.html, notes.md, shots/).
- Action `save_research` creates a research, updates its status (running / waiting / done) and saves the finished report. It refuses `done` when the report embeds no screenshot. Local images are inlined into report.html on save. The chat id comes from the action's channel context (`romeSessionId`).
- A research still `running` after 30 minutes without an update shows as "stopped" in the history; it is never changed or deleted. `waiting` never expires.
- API (host-authenticated): list, read report, cover, delete, PDF export. PDF is made by the machine's Chrome on a sanitized copy (no scripts, CSP, dead proxy, throwaway profile, 60 s limit).
- Agent `research` with four skills: analysis-method, access-product, product-walkthrough, illustrated-report (no template: the agent designs each report itself; the skill only states what must hold). Skills adapt three MIT-licensed sources, see ATTRIBUTION.md.
- Not done: screenshot downscaling (no image tool available without a new dependency).
