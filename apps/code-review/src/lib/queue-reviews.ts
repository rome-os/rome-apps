import type { RomeAppContext } from "@rome-os/app-runtime";
import type { ScanRepository } from "../db/repositories/repo.js";
import { startWaitingReviews } from "./review-slots.js";

/** Persist all runs, then start as many as there are free slots. Each run
 * replaces an older one of the same PR and reviewer that still waits. */
export async function queueReviews(
  db: ScanRepository,
  runAction: RomeAppContext["runAction"],
  input: Parameters<ScanRepository["createQueuedPRReview"]>[0] & { reviewAgentIds?: string[] },
) {
  const { reviewAgentIds, ...metadata } = input;
  const reviews = [
    ...(!reviewAgentIds || reviewAgentIds.includes("review") ? [db.createQueuedPRReview(metadata)] : []),
    ...db.listReviewLenses(input.repo).filter((lens) => lens.enabled && (!reviewAgentIds || reviewAgentIds.includes(lens.id))).map((lens) =>
      db.createQueuedPRReview({
        ...metadata,
        lensId: lens.id,
        lensName: lens.name,
        lensInstructions: lens.instructions,
      }),
    ),
  ];
  for (const review of reviews) db.skipReviewsReplacedBy(review.id);
  await startWaitingReviews(db, runAction);
  return reviews;
}
