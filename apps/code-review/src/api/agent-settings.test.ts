import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiHandler } from "./index.js";
import { createScanRepository } from "../db/repositories/repo.js";
import { decideAgentTrigger } from "../actions/pr-webhook/agent-decision.js";
import { NEW_REPO_AGENT_SETTINGS, NEW_REPO_REVIEWERS } from "../lib/agent-settings.js";
import { GITHUB_EVENTS } from "../utils/github-events.js";
import { fakeRoutines } from "../../test/fake-routines.js";

let version = 0;
const followed = (repo: string) => GITHUB_EVENTS.map((event) => `${repo} ${event}`);

describe("per-agent settings API", () => {
  let sqlite: Database.Database;
  let ctx: any;
  let rome: ReturnType<typeof fakeRoutines>;
  let handler: ReturnType<typeof createApiHandler>;
  beforeEach(() => {
    sqlite = new Database(":memory:");
    const dir = new URL("../db/migrations/", import.meta.url);
    for (const file of readdirSync(dir).filter(n => n.endsWith(".sql")).sort()) {
      for (const sql of readFileSync(new URL(file, dir), "utf8").split("--> statement-breakpoint")) if (sql.trim()) sqlite.exec(sql);
    }
    rome = fakeRoutines();
    // A version of its own per test, as the self-heal runs once per version.
    ctx = { app: { id: "code-review", version: `test-${++version}` }, db: { connection: drizzle(sqlite), tablePrefix: "repo_guardian" },
      listRoutines: rome.listRoutines, runAction: vi.fn(rome.runAction) };
    handler = createApiHandler(ctx);
    vi.spyOn(handler as any, "_readGitHubLogin").mockResolvedValue("bot");
  });
  afterEach(() => sqlite.close());
  function save(body: unknown) {
    return handler.handle({ method: "POST", path: ["pr-review-settings"], query: new URLSearchParams(), caller: { kind: "guardian" },
      body: new TextEncoder().encode(JSON.stringify(body)), headers: {} } as any);
  }
  function settings() { return createScanRepository(ctx.db).upsertPRReviewSettings("o/r", { autoReviewEnabled: false, triggerOnRequest: false }); }
  it("saves the new-repo defaults (rome-os/rome's setup) for a repo with no settings", async () => {
    const response = await save({ repo: "o/new", autoReviewEnabled: true, triggerOnCreate: true, manualTriggerEnabled: true,
      triggerOnReviewRequest: true, triggerOnMention: true, triggerOnPush: true, triggerAccessMode: "blocklist",
      triggerAllowlist: [], triggerBlocklist: [], mentionTriggerPhrase: "PTAL", summaryTriggerPhrase: "summary",
      customRules: null, agentSettings: NEW_REPO_AGENT_SETTINGS, reviewerEnabled: NEW_REPO_REVIEWERS });
    expect(response.status).toBe(200);
    expect(createScanRepository(ctx.db).getPRReviewSettings("o/new")).toMatchObject({ autoReviewEnabled: true,
      triggerAccessMode: "blocklist", triggerBlocklist: [], agentSettings: NEW_REPO_AGENT_SETTINGS });
    expect(rome.following()).toEqual(followed("o/new"));
    expect(createScanRepository(ctx.db).listReviewLenses("o/new").every(l => l.enabled)).toBe(true);
  });
  it("validates before touching routines or stored settings", async () => {
    const original = settings();
    const invalid = [ { mentionTriggerPhrase: " " }, { summaryTriggerPhrase: "pTaL" }, { mentionTriggerPhrase: 3 },
      { agentSettings: {} }, { agentSettings: { ...original.agentSettings, assistant: { enabled: false, onMention: true, phrase: "summary" } } },
      { reviewerEnabled: { security: true } } ];
    for (const bad of invalid) {
      expect((await save({ repo: "o/r", ...bad })).status).toBe(400);
      expect(createScanRepository(ctx.db).getPRReviewSettings("o/r")).toEqual(original);
    }
    expect(ctx.runAction).not.toHaveBeenCalled();
  });
  it.each(["security", "design-alternatives"])("wires first-enabled and unwires last-disabled %s through project settings", async (id) => {
    const s = settings(); s.agentSettings.reviewEnabled = false;
    s.agentSettings.security.onPush = true; s.agentSettings.designAlternatives.onPush = true;
    const db = createScanRepository(ctx.db);
    db.upsertPRReviewSettings("o/r", { agentSettings: s.agentSettings });
    const reviewerEnabled = { security: id === "security", "design-alternatives": id === "design-alternatives" };
    const response = await save({ repo: "o/r", reviewerEnabled });
    expect(response.status).toBe(200);
    expect((await response.json()).settings).toMatchObject({ autoReviewEnabled: false, triggerOnRequest: false,
      eventsStatus: "ready", triggerWiringHealthy: true, agentSettings: s.agentSettings,
      reviewers: [{ id: "design-alternatives", enabled: reviewerEnabled["design-alternatives"] }, { id: "security", enabled: reviewerEnabled.security }] });
    expect(rome.following()).toEqual(followed("o/r"));

    const disabled = await save({ repo: "o/r", reviewerEnabled: { security: false, "design-alternatives": false } });
    expect(disabled.status).toBe(200);
    expect((await disabled.json()).settings).toMatchObject({ eventsStatus: "none", triggerWiringHealthy: false });
    expect(db.listReviewLenses("o/r").every(l => !l.enabled)).toBe(true);
    expect(db.getPRReviewSettings("o/r")?.agentSettings).toEqual(s.agentSettings); // preferences survive
    expect(rome.following()).toEqual([]);
  });
  it.each([false, true])("uses post-update legacy defaults but preserves explicit agent config (stored=%s)", async (stored) => {
    const db = createScanRepository(ctx.db);
    const original = db.upsertPRReviewSettings("o/r", {
      autoReviewEnabled: true, triggerOnRequest: true,
    });
    db.setReviewLensEnabled("o/r", "security", true);
    if (stored) db.upsertPRReviewSettings("o/r", { agentSettings: original.agentSettings });
    const response = await save({ repo: "o/r", autoReviewEnabled: false, manualTriggerEnabled: false });
    expect(response.status).toBe(200);
    const reloaded = db.getPRReviewSettings("o/r")!;
    expect(reloaded).toMatchObject({ autoReviewEnabled: false, triggerOnRequest: false });
    expect(reloaded.agentSettings.summary.enabled).toBe(stored);
    expect(reloaded.agentSettings.security.onPush).toBe(stored);
    expect(sqlite.prepare("SELECT agent_settings FROM repo_guardian__pr_review_settings").get()).toEqual({
      agent_settings: stored ? JSON.stringify(original.agentSettings) : null,
    });
    // The self-heal started by the same request must not bring them back.
    await vi.waitFor(() => expect(rome.following()).toEqual(stored ? followed("o/r") : []));
  });
  it("keeps Summary wired when Code Review is off, and removes wiring only after all agents are off", async () => {
    const s = settings(); s.agentSettings.reviewEnabled = false; s.agentSettings.summary.enabled = true;
    expect((await save({ repo: "o/r", agentSettings: s.agentSettings })).status).toBe(200);
    expect(rome.following()).toEqual(followed("o/r"));
    s.agentSettings.summary.enabled = false;
    expect((await save({ repo: "o/r", agentSettings: s.agentSettings })).status).toBe(200);
    expect(rome.following()).toEqual([]);
  });
  it("preserves automatic triggers while the last agent is disabled, then resumes them on re-enable", async () => {
    const db = createScanRepository(ctx.db);
    const original = db.upsertPRReviewSettings("o/r", {
      autoReviewEnabled: true, triggerOnCreate: true, triggerOnPush: true,
      triggerOnRequest: true, triggerOnReviewRequest: false, triggerOnMention: true,
    });
    const agents = { ...original.agentSettings, summary: { enabled: false, onMention: true } };
    const route = (action: string) => decideAgentTrigger({
      githubEvent: "pull_request", currentGitHubLogin: "bot", lenses: [],
      settings: db.getPRReviewSettings("o/r"),
      payload: { action, repository: { full_name: "o/r" }, sender: { login: "alice" },
        pull_request: { number: 3, user: { login: "alice" } } },
    });
    expect((await save({ repo: "o/r", agentSettings: { ...agents, reviewEnabled: false } })).status).toBe(200);
    const disabled = db.getPRReviewSettings("o/r")!;
    expect(disabled).toMatchObject({
      autoReviewEnabled: true, triggerOnCreate: true, triggerOnPush: true,
      triggerOnRequest: true, triggerOnReviewRequest: false, triggerOnMention: true,
    });
    await vi.waitFor(() => expect(rome.following()).toEqual([]));
    for (const action of ["opened", "synchronize"]) expect(route(action).kind).toBe("skip");

    expect((await save({ repo: "o/r", agentSettings: { ...disabled.agentSettings, reviewEnabled: true } })).status).toBe(200);
    expect(rome.following()).toEqual(followed("o/r"));
    expect(db.getPRReviewSettings("o/r")).toMatchObject({
      autoReviewEnabled: true, triggerOnCreate: true, triggerOnPush: true,
      triggerOnRequest: true, triggerOnReviewRequest: false, triggerOnMention: true,
    });
    for (const action of ["opened", "synchronize"]) {
      expect(route(action)).toMatchObject({ kind: "trigger", reviewAgentIds: ["review"] });
    }
  });

  const repair = () => handler.handle({ method: "POST", path: ["connection", "repair"], query: new URLSearchParams(), caller: { kind: "guardian" }, headers: {} } as any);
  function follow(...repos: string[]) {
    for (const repo of repos) createScanRepository(ctx.db).upsertPRReviewSettings(repo, { autoReviewEnabled: true, githubWebhookId: "hook-1" });
  }
  it("moves every repo from the shared routines onto its own", async () => {
    follow("o/a", "o/b");
    rome.addShared();
    expect((await repair()).status).toBe(200);
    expect(rome.following().sort()).toEqual([...followed("o/a"), ...followed("o/b")].sort());
    expect(ctx.runAction.mock.calls.every(([name]: [string]) => name.startsWith("system:"))).toBe(true); // no subscribe tool
  });
  it("keeps the shared routines while one repo cannot get its own, and says why", async () => {
    follow("o/a", "o/b");
    rome.addShared();
    rome.refuse = (repo) => repo === "o/b" ? "GitHub App is not installed: this repository doesn't exist for it" : undefined;
    const response = await repair();
    expect(response.status).toBe(500);
    expect((await response.json()).error).toContain("o/b: GitHub App is not installed");
    expect(rome.following().sort()).toEqual([...followed("o/a"), ...followed("shared")].sort());
  });
  it("on an older Rome saves a followed repo's settings, but follows no new one", async () => {
    follow("o/a");
    rome.addShared();
    rome.refuse = () => "trigger.eventName: Invalid input: expected string, received undefined";
    expect((await save({ repo: "o/a", customRules: "be kind" })).status).toBe(200);
    expect(createScanRepository(ctx.db).getPRReviewSettings("o/a")?.customRules).toBe("be kind");
    const response = await save({ repo: "o/new", autoReviewEnabled: true });
    expect(response.status).toBe(500);
    expect((await response.json()).error).toContain("needs Rome 1.1.291");
    expect(createScanRepository(ctx.db).getPRReviewSettings("o/new")).toBeFalsy();
    expect(rome.following()).toEqual(followed("shared"));
  });
  it("leaves no routine behind when a new repo can only be followed in part", async () => {
    rome.refuse = (_repo, event) => event === "issues" ? "GitHub did not answer" : undefined;
    expect((await save({ repo: "o/new", autoReviewEnabled: true })).status).toBe(500);
    expect(rome.following()).toEqual([]);
  });
});
