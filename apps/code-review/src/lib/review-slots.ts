import { createAppLogger, type RomeAppContext } from "@rome-os/app-runtime";
import { createScanRepository, type ScanRepository } from "../db/repositories/repo.js";

const log = createAppLogger("code-review_slots");

const HEARTBEAT_MS = 10_000;
/** Longer than Rome lets an accepted action wait for a worker (10 minutes), so
 * a dispatched review that has not started yet is not taken for dead. */
const DEAD_AFTER_MS = 15 * 60_000;

/** Free the slots of dead reviews, then start waiting reviews while slots are free. */
export async function startWaitingReviews(
  db: ScanRepository,
  runAction: RomeAppContext["runAction"],
  deadIfSeenBefore = new Date(Date.now() - DEAD_AFTER_MS),
): Promise<void> {
  const reaped = db.reapDeadReviews(deadIfSeenBefore);
  if (reaped > 0) log.info("Freed the slots of dead reviews", { reaped });

  for (let review = db.claimNextWaitingReview(); review; review = db.claimNextWaitingReview()) {
    const { id: reviewId, repo, prNumber, triggerCommentId, requestNote } = review;
    try {
      await runAction(
        "code-review:code-review_pr-review",
        {
          repo,
          prNumber,
          reviewId,
          ...(triggerCommentId ? { triggerCommentId } : {}),
          ...(requestNote ? { requestNote } : {}),
        },
        { detached: true },
      );
    } catch (error) {
      db.failPRReview(reviewId, `Failed to dispatch review: ${String(error)}`);
      db.releaseReviewSlot(reviewId);
    }
  }
}

/**
 * Run one review. `takeSlot` returns false when the review may not run now.
 * The slot is held until `work` settles, then passes to the next waiting review.
 */
export async function withReviewSlot<T>(
  appContext: RomeAppContext,
  work: (db: ScanRepository, takeSlot: (reviewId: string) => boolean) => Promise<T>,
): Promise<T> {
  const db = createScanRepository(appContext.db);
  let held: { reviewId: string; heartbeat: NodeJS.Timeout } | undefined;
  try {
    return await work(db, (reviewId) => {
      if (!db.takeReviewSlot(reviewId)) return false;
      const heartbeat = setInterval(() => {
        try {
          db.touchReviewSlot(reviewId);
        } catch (error) {
          log.warn("Review heartbeat failed", { reviewId, error: String(error) });
        }
      }, HEARTBEAT_MS);
      held = { reviewId, heartbeat };
      return true;
    });
  } finally {
    if (held) {
      clearInterval(held.heartbeat);
      try {
        db.releaseReviewSlot(held.reviewId);
        await startWaitingReviews(db, appContext.runAction.bind(appContext));
      } catch (error) {
        log.warn("Could not pass on the review slot", { reviewId: held.reviewId, error: String(error) });
      }
    }
  }
}
