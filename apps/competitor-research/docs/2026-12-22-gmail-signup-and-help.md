# Gmail sign-up and asking for help

- Accounts are made with the connected Gmail address plus a `+research` suffix; the agent reads only the mail that sign-up caused, with `core:gmail_read` (read-only). Without a Gmail connection it skips account steps and says so in the report.
- When only a person can do a step (phone number or SMS code, "prove you are human"), the agent sets the research to `waiting`, leaves the browser page open and stops.
- Browser sessions: `opencli` closes an idle `browser` session after 10 minutes (extension default, 600 s). The agent starts the session with `OPENCLI_BROWSER_IDLE_TIMEOUT=43200` (seconds) in front of the command, so a waiting page stays up for 12 hours after its last command.
- `drag <source> <target>` exists (element centre to element centre); native HTML5 drops may not complete.
