import { defaultAgentSettings, hasAgentTriggers, phraseValidationError, validateAgentSettings, type LegacyTriggers } from "../lib/agent-settings.js";
import type {
  RomeAppApiHandler,
  RomeAppApiRequest,
  RomeAppContext,
} from "@rome-os/app-runtime";
import { createAppLogger } from "@rome-os/app-runtime";
import { execFile } from "child_process";
import { promisify } from "util";
import { createScanRepository, type ScanRepository } from "../db/repositories/repo.js";
import { isTriggerAccessMode } from "../lib/trigger-access.js";
import { PUBLIC_ORIGIN_SETTING, originToRemember } from "../lib/public-origin.js";
import { sanitizeCliError } from "../utils/cli-errors.js";
import {
  ensureRepoRoutines,
  listGithubRoutines,
  removeRepoRoutines,
  removeSharedRoutines,
  repoEventsStatus,
  type GithubRoutine,
  type RepoEventsStatus,
} from "../utils/github-events.js";

import { createPublicHistoryBudget } from "../lib/public-history-budget.js";
import { readPublishedPRHistory } from "../lib/published-pr-history.js";
import { publicPRHistory } from "../lib/public-pr-history.js";
import { queueReviews } from "../lib/queue-reviews.js";

const log = createAppLogger("code-review_api");
const execFileAsync = promisify(execFile);
const acquirePublicHistoryBudget = createPublicHistoryBudget();
class PublicHistoryBudgetExceeded extends Error {}

async function readPublicHistoryPage(endpoint: string): Promise<string> {
  const release = acquirePublicHistoryBudget();
  if (!release) throw new PublicHistoryBudgetExceeded();
  try {
    const { stdout } = await execFileAsync("gh", ["api", endpoint], {
      encoding: "utf-8", timeout: 10000, maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } finally {
    release();
  }
}

/**
 * Process-lifetime guard for the boot self-heal reconcile.
 *
 * `createApiHandler` builds a fresh `GuardianApiHandler` on EVERY request to
 * `/api/apps/code-review/*` (the core dispatcher has no handler cache). The
 * guardian-request self-heal must therefore NOT run per-request: a dashboard tab
 * polling every ~12s would otherwise retry every repo whose routines cannot be
 * made on each poll, and each retry asks GitHub (risking secondary rate limits).
 *
 * Keyed by `appId@version` so the reconcile runs at most once per process, and
 * re-runs exactly once after an app upgrade (whose new version may follow more
 * GitHub events). Stores the in-flight promise so concurrent
 * first requests share the single run.
 */
const reconcileOnce = new Map<string, Promise<void>>();

function json(data: unknown, init?: ResponseInit): Response {
  return Response.json(data, init);
}

function readJson(request: RomeAppApiRequest): any {
  try {
    if (!request.body || request.body.length === 0) return {};
    const text = new TextDecoder().decode(request.body);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function normalizeGitHubLogin(login: unknown): string | null {
  if (typeof login !== "string") return null;
  const normalized = login.trim().replace(/^@+/, "").toLowerCase();
  return normalized ? normalized : null;
}

function sanitizeGitHubLoginList(value: unknown, guardianLogin: string | null): string[] {
  const rawItems = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : [];
  const guardian = normalizeGitHubLogin(guardianLogin);
  const seen = new Set<string>();
  const logins: string[] = [];
  for (const item of rawItems) {
    const login = normalizeGitHubLogin(item);
    if (!login || login === guardian || seen.has(login)) continue;
    seen.add(login);
    logins.push(login);
  }
  return logins;
}

function isValidGitHubLogin(login: string): boolean {
  return /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(login);
}

/** A normalized activity item spanning PR reviews and new-flow mention tasks. */
interface ActivityItem {
  kind: "review" | "mention";
  /** Filter type: review | question | memory | code-task. */
  type: string;
  /** Human-readable tag shown on the item. */
  tag: string;
  lensName?: string | null;
  id: string;
  repo: string;
  surface: "pr" | "issue";
  number: number;
  title: string;
  intent: string | null;
  status: string;
  actor: string | null;
  /** GitHub link to the PR/issue. */
  url: string;
  /** GitHub link to the landed result (review / reply / PR), if any. */
  resultUrl: string | null;
  hasSession: boolean;
  createdAt: string;
  completedAt: string | null;
}

const INTENT_TO_TYPE: Record<string, { type: string; tag: string }> = {
  "update-memory": { type: "memory", tag: "Memory update" },
  "code-task": { type: "code-task", tag: "Code task" },
  general: { type: "question", tag: "Question" },
};

function resultRefUrl(resultRef: string | null): string | null {
  if (!resultRef) return null;
  try {
    const r = JSON.parse(resultRef) as Record<string, unknown>;
    return (r.prUrl as string) || (r.url as string) || (r.replyUrl as string) || null;
  } catch {
    return null;
  }
}

/**
 * Build the merged activity feed from both tables (recent-capped), newest first.
 * Reviews and mention tasks are normalized to a common shape so the UI renders
 * one list with per-item type tags and a single filter.
 */
function buildActivityItems(repo: ScanRepository): ActivityItem[] {
  const reviews = repo.listPRReviews(200).map<ActivityItem>((r) => ({
    kind: "review",
    type: "review",
    tag: "Review",
    lensName: r.lensName,
    id: r.id,
    repo: r.repo,
    surface: "pr",
    number: r.prNumber,
    title: r.prTitle,
    intent: null,
    status: r.status,
    actor: r.prAuthor,
    url: r.prUrl,
    resultUrl: r.githubCommentUrl,
    hasSession: !!r.romeSession,
    createdAt: r.startedAt,
    completedAt: r.completedAt,
  }));

  const tasks = repo.listMentionTasks(200).map<ActivityItem>((t) => {
    const meta = INTENT_TO_TYPE[t.intent] ?? { type: t.intent, tag: t.intent };
    const body = (t.commentBody || "").replace(/\s+/g, " ").trim();
    const title = body ? (body.length > 120 ? `${body.slice(0, 120)}…` : body) : meta.tag;
    const url = t.surface === "pr"
      ? `https://github.com/${t.repo}/pull/${t.number}`
      : `https://github.com/${t.repo}/issues/${t.number}`;
    return {
      kind: "mention",
      type: meta.type,
      tag: meta.tag,
      id: t.id,
      repo: t.repo,
      surface: t.surface,
      number: t.number,
      title,
      intent: t.intent,
      status: t.status,
      actor: t.actorLogin,
      url,
      resultUrl: resultRefUrl(t.resultRef),
      hasSession: !!t.romeSession,
      createdAt: t.createdAt,
      completedAt: t.completedAt,
    };
  });

  return [...reviews, ...tasks].sort((a, b) => {
    const ta = new Date(a.createdAt).getTime();
    const tb = new Date(b.createdAt).getTime();
    return tb - ta;
  });
}

/** The activity filter types shown as tabs, plus the "all" total. */
type ActivityCounts = { all: number; review: number; question: number; memory: number; "code-task": number };

/** Tally activity items by filter type so the dashboard tabs can show counts. */
function computeActivityCounts(items: ActivityItem[]): ActivityCounts {
  const counts: ActivityCounts = { all: items.length, review: 0, question: 0, memory: 0, "code-task": 0 };
  for (const item of items) {
    if (item.type === "review" || item.type === "question" || item.type === "memory" || item.type === "code-task") {
      counts[item.type] += 1;
    }
  }
  return counts;
}

async function loadScanRepository(ctx: RomeAppContext): Promise<ScanRepository> {
  const modUrl = new URL("../db/repositories/repo.js", import.meta.url);
  const mod = await import(`${modUrl.href}?v=${Date.now()}`);
  return mod.createScanRepository(ctx.db);
}

// ---------------------------------------------------------------------------
// API Handler
// ---------------------------------------------------------------------------
//
// GitHub PR events reach this app through one routine per followed repo and
// event (see utils/github-events.ts). This handler only keeps those routines in
// line with the settings. The events themselves go to the pr-webhook action.

type GithubUserResult = { login: string; name: string | null; avatarUrl: string | null; htmlUrl: string | null };

/** Cache a successfully-resolved GitHub user for a day; cache a miss briefly. */
const GH_USER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export type RepoVisibility = "public" | "private" | "internal";

/**
 * Process-lifetime cache of GitHub repo visibility, keyed by lowercased
 * owner/repo. Module-level because a fresh handler is built per request, and
 * the dashboard polls; visibility rarely changes, so a few hours is fine.
 */
const repoVisibilityCache = new Map<string, { visibility: RepoVisibility | null; expiresAt: number }>();
const REPO_VISIBILITY_TTL_MS = 6 * 60 * 60 * 1000;
const REPO_VISIBILITY_MISS_TTL_MS = 10 * 60 * 1000;

function parseRepoVisibility(value: unknown): RepoVisibility | null {
  return value === "public" || value === "private" || value === "internal" ? value : null;
}

async function readRepoVisibility(repoName: string, refresh = false): Promise<RepoVisibility | null> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repoName)) return null;
  const key = repoName.toLowerCase();
  const cached = repoVisibilityCache.get(key);
  if (!refresh && cached && cached.expiresAt > Date.now()) return cached.visibility;
  let visibility: RepoVisibility | null = null;
  try {
    const { stdout } = await execFileAsync("gh", ["api", `repos/${repoName}`, "--jq", ".visibility"], {
      encoding: "utf-8",
      timeout: 10000,
    });
    visibility = parseRepoVisibility(stdout.trim());
  } catch (err) {
    log.info("gh repo visibility lookup failed", { repo: repoName, error: sanitizeCliError(err) });
  }
  repoVisibilityCache.set(key, {
    visibility,
    expiresAt: Date.now() + (visibility ? REPO_VISIBILITY_TTL_MS : REPO_VISIBILITY_MISS_TTL_MS),
  });
  return visibility;
}
const GH_USER_CACHE_MISS_TTL_MS = 5 * 60 * 1000;

class GuardianApiHandler implements RomeAppApiHandler {
  /**
   * Process-lifetime cache of resolved GitHub users. The dashboard resolves the
   * same handful of logins (repo owners + PR authors) on every load; caching
   * here means the `gh api users/<login>` round-trip runs at most once per login
   * per day instead of once per request, which is the server layer of the avatar
   * caching chain (client localStorage + CDN cache are the other two).
   */
  private readonly githubUserCache = new Map<string, { user: GithubUserResult | null; expiresAt: number }>();

  constructor(private readonly ctx: RomeAppContext) {}

  /**
   * Best-effort removal of a legacy smee.io GitHub webhook (registered by the
   * old gh-CLI path) when migrating a repo onto the event bus. Never throws —
   * a leftover dead-channel hook is harmless, just clutter.
   */
  private async _removeLegacyWebhook(repoSlug: string, webhookId: string): Promise<void> {
    if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repoSlug) || !/^\d+$/.test(webhookId)) return;
    try {
      await execFileAsync("gh", ["api", `repos/${repoSlug}/hooks/${webhookId}`, "--method", "DELETE"], {
        encoding: "utf-8",
        timeout: 15000,
      });
      log.info("Removed legacy smee webhook", { repo: repoSlug, webhookId });
    } catch (err) {
      log.warn("Failed to remove legacy smee webhook (continuing)", { repo: repoSlug, webhookId, error: sanitizeCliError(err) });
    }
  }

  private async _ensureRoutinesIfNeeded(): Promise<void> {
    try {
      await this._reconcileConnection(await loadScanRepository(this.ctx));
    } catch (err) {
      log.error("Failed to reconcile connection on init", { error: String(err) });
    }
  }

  /**
   * Give every repo with an active agent its own routines, then delete the
   * routines that older versions shared between repos. Those stay while any repo
   * could not get its own, because they may still serve it.
   *
   * Legacy smee-era repos (non-null webhookChannelUrl) are skipped: saving their
   * settings migrates them. One failing repo never blocks the rest. Answers the
   * failures, one line per repo.
   */
  private async _reconcileConnection(repo: ScanRepository): Promise<string[]> {
    const errors: string[] = [];
    const isFollowed = (name: string) => {
      const s = repo.getPRReviewSettings(name);
      return !!s && !s.webhookChannelUrl && hasAgentTriggers(s, repo.listReviewLenses(name));
    };
    for (const { repo: name } of repo.listAllPRReviewSettings()) {
      if (!isFollowed(name)) continue;
      try {
        await ensureRepoRoutines(this.ctx, name);
        // Its last agent may have been turned off meanwhile.
        if (!isFollowed(name)) await removeRepoRoutines(this.ctx, name);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        errors.push(`${name}: ${error}`);
        log.warn("Could not follow a repo's GitHub events", { repo: name, error });
      }
    }
    if (errors.length === 0) await removeSharedRoutines(this.ctx);
    return errors;
  }

  private async _readGitHubLogin(): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync("gh", ["api", "user", "--jq", ".login"], {
        encoding: "utf-8",
        timeout: 10000,
      });
      const login = stdout.trim();
      return normalizeGitHubLogin(login);
    } catch (err) {
      log.info("gh auth status check failed", { error: sanitizeCliError(err) });
      return null;
    }
  }

  private async _readGitHubUser(login: string): Promise<GithubUserResult | null> {
    const normalized = normalizeGitHubLogin(login);
    if (!normalized || !isValidGitHubLogin(normalized)) return null;

    const cached = this.githubUserCache.get(normalized);
    if (cached && cached.expiresAt > Date.now()) return cached.user;

    const user = await this._fetchGitHubUser(normalized);
    this.githubUserCache.set(normalized, {
      user,
      expiresAt: Date.now() + (user ? GH_USER_CACHE_TTL_MS : GH_USER_CACHE_MISS_TTL_MS),
    });
    return user;
  }

  private async _fetchGitHubUser(normalized: string): Promise<GithubUserResult | null> {
    try {
      const { stdout } = await execFileAsync("gh", ["api", `users/${normalized}`], {
        encoding: "utf-8",
        timeout: 10000,
      });
      const data = JSON.parse(stdout) as Record<string, unknown>;
      const githubLogin = normalizeGitHubLogin(data.login);
      if (!githubLogin) return null;
      return {
        login: githubLogin,
        name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : null,
        avatarUrl: typeof data.avatar_url === "string" && data.avatar_url ? data.avatar_url : null,
        htmlUrl: typeof data.html_url === "string" && data.html_url ? data.html_url : null,
      };
    } catch (err) {
      log.info("gh user lookup failed", { login: normalized, error: sanitizeCliError(err) });
      return null;
    }
  }

  /** The app's GitHub routines, or null when they cannot be read. Changes nothing. */
  private async _readRoutines(): Promise<GithubRoutine[] | null> {
    try {
      return await listGithubRoutines(this.ctx);
    } catch (err) {
      log.warn("Failed to read GitHub event routines", { error: String(err) });
      return null;
    }
  }

  private _augmentSettings<T extends LegacyTriggers & { repo: string; webhookChannelUrl: string | null }>(
    settings: T,
    routines: GithubRoutine[] | null,
    guardianGithubLogin: string | null,
  ): T & { guardianGithubLogin: string | null; eventsStatus: RepoEventsStatus | null; triggerWiringHealthy: boolean; autoReviewHealthy: boolean } {
    const lenses = createScanRepository(this.ctx.db).listReviewLenses(settings.repo);
    // A legacy smee.io repo gets nothing until its settings are saved again.
    const eventsStatus = settings.webhookChannelUrl ? "none" : routines && repoEventsStatus(routines, settings.repo);
    const triggerWiringHealthy = hasAgentTriggers(settings, lenses) && eventsStatus === "ready";
    return {
      ...settings,
      reviewers: lenses.map(({ id, enabled }) => ({ id, enabled })),
      guardianGithubLogin,
      eventsStatus,
      triggerWiringHealthy,
      autoReviewHealthy: triggerWiringHealthy,
    };
  }

  async handle(request: RomeAppApiRequest): Promise<Response> {
    const route = request.path.join("/");

    const isGuardian = request.caller.kind === "guardian";
    // Public app access opens both API transports at the edge. Trust only the
    // host-supplied caller (never identity headers). One exact read is public.
    // Keep this guard ahead of all other dispatch,
    // DB reads, CLI calls and reconciliation, including future endpoints.
    if (!isGuardian && !(request.method === "GET" && route === "pr-history")) {
      return json({ error: "forbidden" }, { status: 403 });
    }

    if (isGuardian) {
      // Self-heal on the first guardian request: after an app upgrade this also
      // moves repos onto routines of their own. Best-effort and fire-and-forget.
      //
      // Guarded to run at most ONCE per process (per app version), because
      // handlers are rebuilt per request. See `reconcileOnce`.
      const key = `${this.ctx.app.id}@${this.ctx.app.version}`;
      if (!reconcileOnce.has(key)) {
        reconcileOnce.set(key, this._ensureRoutinesIfNeeded());
      }
    }

    // --- PR history: every review run and mention task for one repo + PR pair ---
    if (request.method === "GET" && route === "pr-history") {
      const repoName = (request.query.get("repo") || "").trim();
      const number = request.query.get("number") || "";
      const prNumber = /^\d+$/.test(number) ? Number(number) : NaN;
      if (!/^[\w.-]+\/[\w.-]+$/.test(repoName) || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
        return json({ error: "repo (owner/name) and a positive PR number are required" }, { status: 400 });
      }
      // Authorization must not reuse a cached public result after a repository
      // turns private. Reuse the dashboard helper, but refresh for public reads.
      if (!isGuardian) {
        const release = acquirePublicHistoryBudget();
        if (!release) {
          return json({ error: "too_many_requests" }, {
            status: 429, headers: { "retry-after": "60", "cache-control": "no-store" },
          });
        }
        try {
          if (await readRepoVisibility(repoName, true) !== "public") {
            return json({ error: "not_found" }, { status: 404, headers: { "cache-control": "no-store" } });
          }
        } finally {
          release();
        }
      }
      try {
        const repo = await loadScanRepository(this.ctx);
        const reviews = repo.listPRReviewsForPR(repoName, prNumber);
        const tasks = repo.listMentionTasksForPR(repoName, prNumber);
        if (!isGuardian) {
          const metadata = publicPRHistory(repoName, prNumber, reviews, tasks);
          const hasPublishedReference = metadata.reviews.some(r => r.status === "completed" && r.githubCommentUrl)
            || metadata.tasks.some(t => t.status === "completed" && t.resultRef);
          const history = hasPublishedReference
            ? publicPRHistory(repoName, prNumber, reviews, tasks,
                await readPublishedPRHistory(repoName, prNumber, readPublicHistoryPage))
            : metadata;
          return json(history, {
            headers: { "cache-control": "no-store" },
          });
        }
        const latest = reviews.filter((r) => !r.lensId).at(-1) ?? reviews.at(-1);
        return json({
          repo: repoName,
          number: prNumber,
          title: latest?.prTitle ?? null,
          author: latest?.prAuthor ?? null,
          url: latest?.prUrl ?? `https://github.com/${repoName}/pull/${prNumber}`,
          reviews,
          tasks,
        }, { headers: { "cache-control": "no-store" } });
      } catch (error) {
        if (isGuardian) throw error;
        if (error instanceof PublicHistoryBudgetExceeded) {
          return json({ error: "too_many_requests" }, {
            status: 429, headers: { "retry-after": "60", "cache-control": "no-store" },
          });
        }
        // Core's generic dispatch error includes exception messages. Keep DB or
        // module-loader details out of the public response as well as row data.
        log.error("Public PR history read failed");
        return json({ error: "history_unavailable" }, {
          status: 500, headers: { "cache-control": "no-store" },
        });
      }
    }

    // --- GitHub CLI auth status ---
    // Lightweight check the UI calls on load to decide whether to surface a
    // "connect GitHub" guidance prompt. Does not need the DB.
    if (request.method === "GET" && route === "gh-auth-status") {
      const login = await this._readGitHubLogin();
      return json({ loggedIn: Boolean(login), login });
    }

    if (
      request.method === "GET" &&
      request.path.length === 2 &&
      request.path[0] === "github-users"
    ) {
      const login = normalizeGitHubLogin(decodeURIComponent(request.path[1]));
      if (!login || !isValidGitHubLogin(login)) {
        return json({ error: "Invalid GitHub login." }, { status: 400 });
      }
      const user = await this._readGitHubUser(login);
      if (!user) {
        return json({ error: `GitHub user @${login} was not found or GitHub is not connected.` }, { status: 404 });
      }
      // Let the browser HTTP-cache the resolution too (complements the client
      // localStorage cache and the server-side in-memory cache).
      return json({ user }, { headers: { "cache-control": "private, max-age=86400" } });
    }

    const repo = await loadScanRepository(this.ctx);

    // --- App info ---
    if (request.method === "GET" && request.path.length === 0) {
      return json({
        appId: this.ctx.app.id,
        version: this.ctx.app.version,
        status: "ok",
      });
    }

    // --- Repositories CRUD ---
    if (request.method === "GET" && route === "repositories") {
      return json({ repositories: repo.listRepositories() });
    }

    if (request.method === "POST" && route === "repositories") {
      const body = readJson(request);
      const url = (body.url || "").trim();
      const name = (body.name || "").trim();
      if (!url) {
        return json({ error: "url is required" }, { status: 400 });
      }
      const repoName = name || url.replace(/^https?:\/\/github\.com\//, "").replace(/\.git\/?$/, "");
      const added = repo.addRepository(url, repoName);
      return json({ repository: added }, { status: 201 });
    }

    if (
      request.method === "DELETE" &&
      request.path.length === 2 &&
      request.path[0] === "repositories"
    ) {
      repo.removeRepository(request.path[1]);
      return json({ ok: true });
    }

    // --- PR Reviews ---
    if (request.method === "GET" && route === "pr-reviews") {
      const limitParam = parseInt(request.query.get("limit") || "20", 10);
      const limit = Number.isFinite(limitParam) && limitParam > 0 && limitParam <= 100 ? limitParam : 20;
      const offsetParam = parseInt(request.query.get("offset") || "0", 10);
      const offset = Number.isFinite(offsetParam) && offsetParam >= 0 ? offsetParam : 0;
      const reviews = repo.listPRReviews(limit, offset);
      const total = repo.countPRReviews();
      return json({ reviews, total, limit, offset, hasMore: offset + reviews.length < total });
    }

    if (
      request.method === "GET" &&
      request.path.length === 2 &&
      request.path[0] === "pr-reviews"
    ) {
      const review = repo.getPRReview(request.path[1]);
      if (!review) return json({ error: "not_found" }, { status: 404 });
      return json({ review });
    }

    if (
      request.method === "POST" &&
      request.path.length === 3 &&
      request.path[0] === "pr-reviews" &&
      request.path[2] === "cancel"
    ) {
      const reviewId = request.path[1];
      const review = repo.getPRReview(reviewId);
      if (!review) return json({ error: "not_found" }, { status: 404 });

      const cancelledReview = repo.cancelPRReview(reviewId);

      return json({
        ok: true,
        review: cancelledReview ?? repo.getPRReview(reviewId),
      });
    }

    // Trigger a manual PR review
    if (request.method === "POST" && route === "pr-reviews") {
      const body = readJson(request);
      const prUrl = (body.prUrl || "").trim();
      const prNumberInput = body.prNumber;
      const repoInput = (body.repo || "").trim();

      let repoSlug = "";
      let prNumber = 0;

      if (prUrl) {
        const match = prUrl.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
        if (!match) {
          return json({ error: "Invalid PR URL. Expected format: https://github.com/owner/repo/pull/123" }, { status: 400 });
        }
        repoSlug = match[1];
        prNumber = parseInt(match[2], 10);
      } else if (repoInput && prNumberInput) {
        repoSlug = repoInput.replace(/^https?:\/\/github\.com\//, "").replace(/\.git\/?$/, "");
        prNumber = parseInt(String(prNumberInput), 10);
      } else {
        return json({ error: "Either prUrl or both repo and prNumber are required." }, { status: 400 });
      }

      if (!prNumber || isNaN(prNumber)) {
        return json({ error: "Invalid PR number." }, { status: 400 });
      }

      const reviews = await queueReviews(repo, this.ctx.runAction.bind(this.ctx), { repo: repoSlug, prNumber });
      return json({ queued: true, reviewId: reviews[0].id, reviewIds: reviews.map((r) => r.id), repo: repoSlug, prNumber }, { status: 202 });
    }

    // --- PR Review Settings ---
    if (
      request.method === "GET" &&
      request.path.length === 2 &&
      request.path[0] === "pr-review-settings"
    ) {
      const repoId = decodeURIComponent(request.path[1]);
      const settings = repo.getPRReviewSettings(repoId);
      const routines = await this._readRoutines();
      const guardianGithubLogin = await this._readGitHubLogin();
      return json({ settings: settings ? this._augmentSettings(settings, routines, guardianGithubLogin) : null });
    }

    if (request.method === "GET" && route === "pr-review-settings") {
      const allSettings = repo.listAllPRReviewSettings();
      const routines = await this._readRoutines();
      const guardianGithubLogin = await this._readGitHubLogin();
      const augmented = allSettings.map((s) => this._augmentSettings(s, routines, guardianGithubLogin));
      return json({ settings: augmented });
    }

    // Repair the connection: make the missing routines of every enabled repo. An
    // explicit, guardian-only,
    // mutation-only entry point behind the dashboard's "Repair" affordance —
    // the GET status paths stay read-only.
    if (request.method === "POST" && route === "connection/repair") {
      if (request.caller.kind !== "guardian") {
        return json({ error: "forbidden" }, { status: 401 });
      }
      try {
        const errors = await this._reconcileConnection(repo);
        if (errors.length > 0) {
          return json({ error: `Connection repair failed: ${errors.join("; ")}` }, { status: 500 });
        }
        const routines = await this._readRoutines();
        const guardianGithubLogin = await this._readGitHubLogin();
        const settings = repo
          .listAllPRReviewSettings()
          .map((s) => this._augmentSettings(s, routines, guardianGithubLogin));
        return json({
          ok: true,
          settings,
        });
      } catch (err) {
        log.error("Connection repair failed", { error: String(err) });
        return json({ error: `Connection repair failed: ${String(err)}` }, { status: 500 });
      }
    }

    // Enable/update PR review settings, and follow or stop following the repo's GitHub events.
    if (request.method === "POST" && route === "pr-review-settings") {
      if (request.caller.kind !== "guardian") return json({ error: "forbidden" }, { status: 401 });
      const body = readJson(request);
      const repoName = (body.repo || "").trim();
      if (!repoName) {
        return json({ error: "repo is required" }, { status: 400 });
      }

      const existingSettings = repo.getPRReviewSettings(repoName);
      const enableAutoReview = body.autoReviewEnabled === undefined ? existingSettings?.autoReviewEnabled ?? false : !!body.autoReviewEnabled;
      const triggerOnCreate = body.triggerOnCreate !== undefined ? !!body.triggerOnCreate : undefined;
      const manualTriggerEnabled =
        body.manualTriggerEnabled !== undefined
          ? !!body.manualTriggerEnabled
          : body.triggerOnRequest !== undefined
            ? !!body.triggerOnRequest
            : undefined;
      const triggerOnReviewRequest = body.triggerOnReviewRequest !== undefined ? !!body.triggerOnReviewRequest : undefined;
      const triggerOnMention = body.triggerOnMention !== undefined ? !!body.triggerOnMention : undefined;
      if (["mentionTriggerPhrase", "summaryTriggerPhrase"].some(key => body[key] !== undefined && typeof body[key] !== "string")) {
        return json({ error: "Trigger phrases must be strings." }, { status: 400 });
      }
      const mentionTriggerPhrase =
        typeof body.mentionTriggerPhrase === "string"
          ? body.mentionTriggerPhrase.trim()
          : undefined;
      const summaryTriggerPhrase =
        typeof body.summaryTriggerPhrase === "string"
          ? body.summaryTriggerPhrase.trim()
          : undefined;
      const triggerOnPush = body.triggerOnPush !== undefined ? !!body.triggerOnPush : undefined;
      const customRules = body.customRules === undefined ? undefined : body.customRules ?? null;
      if (body.agentSettings !== undefined && !validateAgentSettings(body.agentSettings)) {
        return json({ error: "Invalid agent settings." }, { status: 400 });
      }
      if (body.reviewerEnabled !== undefined && (!body.reviewerEnabled || typeof body.reviewerEnabled !== "object"
        || Object.keys(body.reviewerEnabled).length !== 2
        || typeof body.reviewerEnabled.security !== "boolean" || typeof body.reviewerEnabled["design-alternatives"] !== "boolean")) {
        return json({ error: "reviewerEnabled must contain the two built-in reviewer switches." }, { status: 400 });
      }
      const effectiveSettings = { triggerOnCreate: true, triggerOnPush: true,
        triggerOnRequest: true, triggerOnReviewRequest: true, triggerOnMention: true, ...existingSettings,
        autoReviewEnabled: enableAutoReview,
        ...(triggerOnCreate !== undefined ? { triggerOnCreate } : {}),
        ...(triggerOnPush !== undefined ? { triggerOnPush } : {}),
        ...(manualTriggerEnabled !== undefined ? { triggerOnRequest: manualTriggerEnabled } : {}),
        ...(triggerOnReviewRequest !== undefined ? { triggerOnReviewRequest } : {}),
        ...(triggerOnMention !== undefined ? { triggerOnMention } : {}),
      };
      const agentSettings = body.agentSettings ?? repo.getStoredAgentSettings(repoName) ?? defaultAgentSettings(effectiveSettings);
      const phraseError = phraseValidationError(mentionTriggerPhrase ?? existingSettings?.mentionTriggerPhrase ?? "PTAL",
        summaryTriggerPhrase ?? existingSettings?.summaryTriggerPhrase ?? "summary", agentSettings);
      // Unrelated legacy API writes may keep old collisions; editing commands
      // or agent controls always requires a fully unambiguous configuration.
      if (phraseError && (body.agentSettings !== undefined || body.mentionTriggerPhrase !== undefined || body.summaryTriggerPhrase !== undefined)) {
        return json({ error: phraseError }, { status: 400 });
      }
      const guardianGithubLogin = await this._readGitHubLogin();
      const triggerAccessMode = body.triggerAccessMode === undefined
        ? undefined
        : isTriggerAccessMode(body.triggerAccessMode)
          ? body.triggerAccessMode
          : null;
      if (body.triggerAccessMode !== undefined && !triggerAccessMode) {
        return json({ error: "triggerAccessMode must be 'allowlist' or 'blocklist'." }, { status: 400 });
      }
      const triggerAllowlistInput = body.triggerAllowlist !== undefined ? body.triggerAllowlist : body.manualTriggerAllowlist;
      const triggerAllowlist = triggerAllowlistInput !== undefined
        ? sanitizeGitHubLoginList(triggerAllowlistInput, guardianGithubLogin)
        : undefined;
      const triggerBlocklist = body.triggerBlocklist !== undefined
        ? sanitizeGitHubLoginList(body.triggerBlocklist, guardianGithubLogin)
        : undefined;
      const nextLenses = repo.listReviewLenses(repoName).map(l => ({ ...l,
        enabled: body.reviewerEnabled?.[l.id] ?? l.enabled }));
      const triggerWiringEnabled = hasAgentTriggers({ ...effectiveSettings, agentSettings }, nextLenses);

      if (triggerWiringEnabled) {
        try {
          await ensureRepoRoutines(this.ctx, repoName);
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          log.error("Could not follow the repo's GitHub events", { repo: repoName, error });
          // A repo whose events already arrive keeps them, so its other settings can still be saved.
          const wasFollowed = !!existingSettings && !existingSettings.webhookChannelUrl
            && hasAgentTriggers(existingSettings, repo.listReviewLenses(repoName));
          const routines = await this._readRoutines();
          if (!wasFollowed || !routines || repoEventsStatus(routines, repoName) !== "ready") {
            if (!wasFollowed) await removeRepoRoutines(this.ctx, repoName);
            return json({ error: `Could not follow GitHub events for ${repoName}: ${error}` }, { status: 500 });
          }
        }
        // A non-null webhookChannelUrl marks a legacy smee-era setting, whose
        // stored githubWebhookId is a smee.io hook on GitHub.
        if (existingSettings?.webhookChannelUrl && existingSettings.githubWebhookId) {
          await this._removeLegacyWebhook(repoName, existingSettings.githubWebhookId);
        }

        const settings = repo.saveSettingsAndReviewers(repoName, {
          autoReviewEnabled: enableAutoReview,
          triggerOnCreate,
          triggerOnRequest: manualTriggerEnabled,
          triggerOnReviewRequest,
          triggerOnMention,
          triggerOnPush,
          triggerAccessMode: triggerAccessMode ?? undefined,
          triggerAllowlist,
          triggerBlocklist,
          mentionTriggerPhrase,
          summaryTriggerPhrase,
          agentSettings: body.agentSettings,
          customRules,
          webhookChannelUrl: null,
          githubWebhookId: null,
        }, body.reviewerEnabled);

        return json({
          settings: this._augmentSettings(settings, await this._readRoutines(), guardianGithubLogin),
        });
      }

      // Also clean up any lingering legacy smee.io hook on this repo.
      if (existingSettings?.webhookChannelUrl && existingSettings?.githubWebhookId) {
        await this._removeLegacyWebhook(repoName, existingSettings.githubWebhookId);
      }

      const settings = repo.saveSettingsAndReviewers(repoName, {
        autoReviewEnabled: enableAutoReview,
        triggerOnCreate,
        triggerOnRequest: manualTriggerEnabled,
        triggerOnReviewRequest,
        triggerOnMention,
        triggerOnPush,
        triggerAccessMode: triggerAccessMode ?? undefined,
        triggerAllowlist,
        triggerBlocklist,
        mentionTriggerPhrase,
        summaryTriggerPhrase,
        agentSettings: body.agentSettings,
        customRules,
        webhookChannelUrl: null,
        githubWebhookId: null,
      }, body.reviewerEnabled);

      // Stop following the repo, but keep the saved agent trigger preferences.
      // This comes after the save, so a repair under way sees that it is off.
      await removeRepoRoutines(this.ctx, repoName);
      // With no followed repo left, no repo needs the shared routines either.
      const stillEnabled = repo.listAllPRReviewSettings().some((s) => hasAgentTriggers(s, repo.listReviewLenses(s.repo)));
      if (!stillEnabled) {
        await removeSharedRoutines(this.ctx).catch((err) =>
          log.warn("Failed to remove event routines", { error: String(err) }),
        );
      }

      return json({
        settings: this._augmentSettings(settings, await this._readRoutines(), guardianGithubLogin),
      });
    }

    // --- Project memory (new flow) ---
    // Read the current per-repo project memory + its append-only audit trail.
    if (request.method === "GET" && route === "project-memory") {
      const repoName = (request.query.get("repo") || "").trim();
      if (!repoName) return json({ error: "repo query param is required" }, { status: 400 });
      const settings = repo.getPRReviewSettings(repoName);
      const edits = repo.listMemoryEdits(repoName, 50);
      return json({ repo: repoName, projectMemory: settings?.projectMemory ?? null, edits });
    }

    // Save project memory through the single write entry (the action), never the
    // DB directly — so every change flows through one audit trail (design §5③).
    if (request.method === "POST" && route === "project-memory") {
      if (request.caller.kind !== "guardian") {
        return json({ error: "forbidden" }, { status: 401 });
      }
      const body = readJson(request);
      const repoName = (body.repo || "").trim();
      if (!repoName) return json({ error: "repo is required" }, { status: 400 });
      const content = typeof body.content === "string" ? body.content : body.content == null ? null : String(body.content);
      const summary = typeof body.summary === "string" && body.summary.trim() ? body.summary.trim() : "Edited in dashboard";
      const result = await this.ctx.runAction("code-review:code-review_update_project_memory", { repo: repoName, content, summary });
      if (result.status !== "ok") {
        const error = result.status === "error" ? result.error : `update_project_memory returned ${result.status}`;
        return json({ error }, { status: 500 });
      }
      const edits = repo.listMemoryEdits(repoName, 50);
      return json({ ok: true, result: result.data, edits });
    }

    // --- New-flow mention tasks (read-only activity feed) ---
    if (request.method === "GET" && route === "mention-tasks") {
      const limitParam = parseInt(request.query.get("limit") || "20", 10);
      const limit = Number.isFinite(limitParam) && limitParam > 0 && limitParam <= 100 ? limitParam : 20;
      return json({ tasks: repo.listMentionTasks(limit) });
    }

    // Single mention task (for the activity detail page).
    if (
      request.method === "GET" &&
      request.path.length === 2 &&
      request.path[0] === "mention-tasks"
    ) {
      const task = repo.getMentionTask(request.path[1]);
      if (!task) return json({ error: "not_found" }, { status: 404 });
      return json({ task });
    }

    // --- Unified activity feed (PR reviews + new-flow mention tasks) ---
    // Merges both sources into one normalized, filterable, paginated list so the
    // dashboard can show every trigger (review / question / memory / code task)
    // in a single timeline-backed feed.
    if (request.method === "GET" && route === "activity") {
      const type = (request.query.get("type") || "all").trim();
      const limitParam = parseInt(request.query.get("limit") || "20", 10);
      const limit = Number.isFinite(limitParam) && limitParam > 0 && limitParam <= 100 ? limitParam : 20;
      const offsetParam = parseInt(request.query.get("offset") || "0", 10);
      const offset = Number.isFinite(offsetParam) && offsetParam >= 0 ? offsetParam : 0;

      const items = buildActivityItems(repo);
      const counts = computeActivityCounts(items);
      const filtered = type === "all" ? items : items.filter((i) => i.type === type);
      const total = filtered.length;
      const page = filtered.slice(offset, offset + limit);
      return json({ items: page, total, counts, limit, offset, hasMore: offset + page.length < total });
    }

    // --- Dashboard ---
    if (request.method === "GET" && route === "dashboard") {
      // Remember the public origin so GitHub review footers can link back here
      // (guardian browser sessions only; see originToRemember).
      const origin = originToRemember(request);
      if (origin && repo.getAppSetting(PUBLIC_ORIGIN_SETTING) !== origin) {
        repo.setAppSetting(PUBLIC_ORIGIN_SETTING, origin);
      }
      const repositories = await Promise.all(
        repo.listRepositories().map(async (r) => ({ ...r, visibility: await readRepoVisibility(r.name) })),
      );
      const initialPageSize = 20;
      const prReviews = repo.listPRReviews(initialPageSize);
      const totalPRReviews = repo.countPRReviews();
      const allSettings = repo.listAllPRReviewSettings();

      const routines = await this._readRoutines();
      const guardianGithubLogin = await this._readGitHubLogin();
      const augmentedSettings = allSettings.map((s) => this._augmentSettings(s, routines, guardianGithubLogin));

      const recentMentionTasks = repo.listMentionTasks(10);
      const repoStats = repo.getRepoStats(14);
      const activityCounts = computeActivityCounts(buildActivityItems(repo));

      return json({
        repositories,
        recentPRReviews: prReviews,
        prReviewSettings: augmentedSettings,
        recentMentionTasks,
        repoStats,
        activityCounts,
        stats: {
          totalRepos: repositories.length,
          totalPRReviews,
        },
      });
    }

    return json(
      { error: "not_found", message: `Unknown route: /${route}` },
      { status: 404 },
    );
  }
}

export function createApiHandler(ctx: RomeAppContext): RomeAppApiHandler {
  return new GuardianApiHandler(ctx);
}
