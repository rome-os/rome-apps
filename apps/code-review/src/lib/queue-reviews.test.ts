import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RomeAppContext } from "@rome-os/app-runtime";
import { createHook } from "../hooks/app-started/index.js";
import { createScanRepository, MAX_RUNNING_REVIEWS, type ScanRepository } from "../db/repositories/repo.js";
import { queueReviews } from "./queue-reviews.js";
import { startWaitingReviews, withReviewSlot } from "./review-slots.js";

const MINUTE = 60_000;
let dir: string;
let sqlite: Database.Database;
let context: RomeAppContext;
let db: ScanRepository;
let dispatched: any[];
const runAction = vi.fn();

function openContext(connection: Database.Database): RomeAppContext {
  return {
    db: { connection: drizzle(connection), tablePrefix: "repo_guardian", tableName: (n: string) => `repo_guardian__${n}` },
    runAction,
  } as unknown as RomeAppContext;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "review-slots-"));
  sqlite = new Database(join(dir, "test.db"));
  const migrations = new URL("../db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
    for (const statement of readFileSync(new URL(file, migrations), "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.exec(statement);
    }
  }
  context = openContext(sqlite);
  db = createScanRepository(context.db);
  dispatched = [];
  runAction.mockReset().mockImplementation(async (_name, args) => {
    dispatched.push(args);
    return { executionId: "accepted" };
  });
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

const push = (prNumber: number, headSha = `sha-${prNumber}`) =>
  queueReviews(db, context.runAction, { repo: "o/r", prNumber, headSha, reviewAgentIds: ["review"] });
const statusOf = (id: string) => db.getPRReview(id)?.status;
const prs = () => dispatched.map((args) => args.prNumber);
/** Runs a dispatched review until the returned function ends its agent. */
function run(reviewId: string) {
  let end!: () => void;
  const agent = new Promise<void>((resolve) => { end = resolve; });
  const done = withReviewSlot(context, async (_db, takeSlot) => {
    const started = takeSlot(reviewId);
    if (started) await agent;
    return started;
  });
  return async () => { end(); return await done; };
}

describe("review queue", () => {
  it("dispatches at most three reviews and starts the longest waiting one when an agent ends", async () => {
    for (const pr of [1, 2, 3, 4, 5]) await push(pr);
    expect(MAX_RUNNING_REVIEWS).toBe(3);
    expect(prs()).toEqual([1, 2, 3]);
    const endFirst = run(dispatched[0].reviewId);
    expect(prs()).toEqual([1, 2, 3]);
    await endFirst();
    expect(prs()).toEqual([1, 2, 3, 4]);
  });

  it("counts each reviewer's run and keeps its snapshot", async () => {
    vi.spyOn(db, "listReviewLenses").mockReturnValue([
      { id: "design-alternatives", name: "Design & Alternatives", instructions: "Compare approaches", enabled: true },
      { id: "off", name: "Off", instructions: "", enabled: false },
      { id: "security", name: "Security", instructions: "Audit", enabled: true },
    ] as any);
    const rows = await queueReviews(db, context.runAction, { repo: "o/r", prNumber: 7 });
    expect(rows.map((row) => row.lensId)).toEqual([null, "design-alternatives", "security"]);
    expect(rows[1]).toMatchObject({ lensName: "Design & Alternatives", lensInstructions: "Compare approaches" });
    expect(dispatched).toHaveLength(3);
    const [only] = await queueReviews(db, context.runAction, { repo: "o/r", prNumber: 8, reviewAgentIds: ["security"] });
    expect(only.lensId).toBe("security");
    expect(dispatched).toHaveLength(3);
  });

  it("skips a waiting review when a new commit of the same PR arrives, but not a running one", async () => {
    for (const pr of [1, 2, 3]) await push(pr);
    const [old] = await push(4, "old");
    const [other] = await push(5);
    const [latest] = await push(4, "new");
    await push(1, "new");
    expect(statusOf(old.id)).toBe("skipped");
    expect(statusOf(other.id)).toBe("queued");
    expect(statusOf(latest.id)).toBe("queued");
    expect(statusOf(dispatched[0].reviewId)).toBe("queued");
    for (const { reviewId } of dispatched.slice(0, 3)) await run(reviewId)();
    expect(prs()).toEqual([1, 2, 3, 5, 4, 1]);
    expect(dispatched[4].reviewId).toBe(latest.id);
  });

  it("keeps a waiting review a person asked for, and passes on its comment and note", async () => {
    for (const pr of [1, 2, 3]) await push(pr);
    const [asked] = await queueReviews(db, context.runAction,
      { repo: "o/r", prNumber: 4, triggerCommentId: 12, requestNote: "check the migration", reviewAgentIds: ["review"] });
    await push(4, "new");
    expect(statusOf(asked.id)).toBe("queued");
    await run(dispatched[0].reviewId)();
    expect(dispatched[3]).toEqual({ repo: "o/r", prNumber: 4, reviewId: asked.id, triggerCommentId: 12, requestNote: "check the migration" });
  });

  it("keeps the slot of a stopped review until its agent ends", async () => {
    for (const pr of [1, 2, 3, 4]) await push(pr);
    const end = run(dispatched[0].reviewId);
    db.cancelPRReview(dispatched[0].reviewId);
    await startWaitingReviews(db, context.runAction);
    expect(prs()).toEqual([1, 2, 3]);
    await end();
    expect(prs()).toEqual([1, 2, 3, 4]);
  });

  it("gives back the slot of a review stopped before it started, and never starts one stopped while waiting", async () => {
    for (const pr of [1, 2, 3]) await push(pr);
    const [waiting] = await push(4);
    await push(5);
    db.cancelPRReview(waiting.id);
    db.cancelPRReview(dispatched[0].reviewId);
    await run(dispatched[0].reviewId)();
    expect(prs()).toEqual([1, 2, 3, 5]);
  });

  it("does not start a review called directly while all slots are taken", async () => {
    for (const pr of [1, 2, 3]) await push(pr);
    const direct = db.createQueuedPRReview({ repo: "o/r", prNumber: 9 });
    expect(await run(direct.id)()).toBe(false);
    await run(dispatched[0].reviewId)();
    expect(prs()).toEqual([1, 2, 3, 9]);
  });

  it("frees the slot when a dispatch fails, and starts the next", async () => {
    runAction.mockRejectedValueOnce(new Error("Rejected"));
    const [failed] = await push(1);
    expect(db.getPRReview(failed.id)).toMatchObject({ status: "failed", reviewComment: expect.stringContaining("Rejected") });
    for (const pr of [2, 3, 4, 5]) await push(pr);
    expect(prs()).toEqual([2, 3, 4]);
  });

  it("fails a review whose run ended early instead of starting it again", async () => {
    const [review] = await push(1);
    await run(review.id)();
    expect(statusOf(review.id)).toBe("failed");
    expect(prs()).toEqual([1]);
  });

  it("frees the slot of a run that stopped reporting, never of a live or a waiting one", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-23T07:00:00Z") });
    for (const pr of [1, 2, 3, 4, 5]) await push(pr);
    const [live, dead, dead2] = dispatched.map((args) => args.reviewId);
    const end = run(live);
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    await startWaitingReviews(db, context.runAction);
    expect([live, dead, dead2].map(statusOf)).toEqual(["queued", "failed", "failed"]);
    expect(prs()).toEqual([1, 2, 3, 4, 5]);
    // A dispatch that starts after it was given up does nothing.
    expect(await run(dead)()).toBe(false);
    await end();
  });

  it("at app start, frees only slots last seen before this Rome process started", async () => {
    for (const pr of [1, 2, 3, 4]) await push(pr);
    const [cutOff] = dispatched;
    sqlite.prepare("UPDATE repo_guardian__pr_reviews SET slot_seen_at = ? WHERE id = ?")
      .run(new Date(Date.now() - process.uptime() * 1000 - MINUTE).toISOString(), cutOff.reviewId);
    await createHook({ appId: "code-review", appContext: context } as any).onAppStarted({} as any);
    expect(statusOf(cutOff.reviewId)).toBe("failed");
    expect(prs()).toEqual([1, 2, 3, 4]);
  });

  it("never exceeds the limit when connections compete", async () => {
    for (let pr = 1; pr <= 9; pr++) db.createQueuedPRReview({ repo: "o/r", prNumber: pr });
    const others = [1, 2, 3].map(() => new Database(join(dir, "test.db")));
    await Promise.all(others.map((other) => startWaitingReviews(createScanRepository(openContext(other).db), context.runAction)));
    others.forEach((other) => other.close());
    expect(dispatched).toHaveLength(3);
    expect(new Set(prs()).size).toBe(3);
  });
});
