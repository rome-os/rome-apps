/**
 * How GitHub's events reach this app.
 *
 * Each followed repo has one routine per GitHub event. The routine names its
 * source (service, event and repo), and Rome has GitHub send that event for as
 * long as the routine is on. Deleting the routine ends it, so the app never
 * subscribes or unsubscribes itself.
 *
 *   GitHub -> Rome -> routine -> code-review_pr-webhook -> code-review_pr-review
 *
 * A routine hands the action the raw webhook body as `__triggerPayload`. The body
 * does not name its event, so the routine's `githubEvent` arg does.
 *
 * Before 0.44.0 one routine per event was shared by all repos and the app
 * subscribed to each repo itself. Those shared routines carry no `repo` arg. They
 * keep working until every followed repo has its own, then they are deleted.
 */
import type { RomeAppContext } from "@rome-os/app-runtime";

/**
 * `issues` is followed so new-issue activity reaches the app (design doc §6
 * Phase 2); standalone issue events are not auto-actioned. Issue *comments*
 * (`issue_comment`) drive the new flow.
 */
export const GITHUB_EVENTS = ["pull_request", "issue_comment", "issues"] as const;
export type GithubEvent = (typeof GITHUB_EVENTS)[number];

/** The action a routine fires when a GitHub event arrives. */
export const HANDLER_ACTION = "code-review:code-review_pr-webhook";
/** Its name before the `appId:name` convention, still on some shared routines. */
const BARE_HANDLER_ACTION = "code-review_pr-webhook";

export const CREATE_ROUTINE_ACTION = "system:create_routine";
export const DELETE_ROUTINE_ACTION = "system:delete_routine";

export type RoutineContext = Pick<RomeAppContext, "listRoutines"> & {
  runAction(name: string, args: Record<string, unknown>): Promise<{ status: string; error?: string }>;
};

/** Whether a repo's events reach the app: all of them, some, or none. */
export type RepoEventsStatus = "ready" | "incomplete" | "none";

export interface GithubRoutine {
  id: string;
  enabled: boolean;
  event: GithubEvent;
  /** Lower case. Absent on a routine shared by all repos. */
  repo?: string;
}

/** This app's GitHub routines. */
export async function listGithubRoutines(ctx: Pick<RoutineContext, "listRoutines">): Promise<GithubRoutine[]> {
  return (await ctx.listRoutines()).flatMap(({ id, enabled, actionName, args }) => {
    if (actionName !== HANDLER_ACTION && actionName !== BARE_HANDLER_ACTION) return [];
    const event = GITHUB_EVENTS.find((name) => name === args?.githubEvent);
    if (!event) return [];
    return [{ id, enabled, event, ...(typeof args.repo === "string" ? { repo: args.repo.toLowerCase() } : {}) }];
  });
}

/** Whether `repo` has its own routine for `event`, so a shared one must not act too. */
export function hasOwnRoutine(routines: GithubRoutine[], repo: string, event: string): boolean {
  return routines.some((r) => r.enabled && r.event === event && r.repo === repo.toLowerCase());
}

/** A shared routine counts: it serves a repo until the repo has its own. */
export function repoEventsStatus(routines: GithubRoutine[], repo: string): RepoEventsStatus {
  const reached = GITHUB_EVENTS.filter((event) =>
    routines.some((r) => r.enabled && r.event === event && (!r.repo || r.repo === repo.toLowerCase())),
  );
  if (reached.length === GITHUB_EVENTS.length) return "ready";
  return reached.length > 0 ? "incomplete" : "none";
}

/**
 * Give `repo` an enabled routine for each event. Healthy routines are left alone,
 * so it is safe to repeat. Throws the reason when GitHub's events cannot be had,
 * such as when GitHub is not connected.
 */
export async function ensureRepoRoutines(ctx: RoutineContext, repo: string): Promise<void> {
  const own = (await listGithubRoutines(ctx)).filter((r) => r.repo === repo.toLowerCase());
  for (const event of GITHUB_EVENTS) {
    const current = own.find((r) => r.event === event);
    if (current?.enabled) continue;
    // No action turns a routine back on, so a disabled one is made again.
    if (current) await deleteRoutine(ctx, current.id);
    const result = await ctx.runAction(CREATE_ROUTINE_ACTION, {
      name: `Code Review · ${repo} · ${event}`,
      key: `code-review:github:${repo.toLowerCase()}:${event}`,
      trigger: { type: "event-bus", service: "github", event, args: { repo } },
      actionName: HANDLER_ACTION,
      args: { githubEvent: event, repo },
      enabled: true,
    });
    if (result.status === "ok") continue;
    const error = result.error ?? `create_routine returned ${result.status}`;
    if (/routine with key .* already exists|UNIQUE constraint/i.test(error)) {
      // Someone else just made it, such as a save during a repair.
      if (hasOwnRoutine(await listGithubRoutines(ctx), repo, event)) continue;
      // Or it is the disabled one, which Rome would not delete.
      throw new Error(`Rome could not replace the disabled routine for ${event} events. Try again in a moment.`);
    }
    // An older Rome does not know `service` and asks for the event's full name.
    if (/trigger\.eventName/.test(error)) {
      throw new Error("This version of Code Review needs Rome 1.1.291 or later. Update Rome, then try again.");
    }
    throw new Error(error);
  }
}

/** Stop following `repo`. */
export async function removeRepoRoutines(ctx: RoutineContext, repo: string): Promise<void> {
  for (const r of await listGithubRoutines(ctx)) {
    if (r.repo === repo.toLowerCase()) await deleteRoutine(ctx, r.id);
  }
}

/** Delete the shared routines, once no repo depends on them. */
export async function removeSharedRoutines(ctx: RoutineContext): Promise<void> {
  for (const r of await listGithubRoutines(ctx)) {
    if (!r.repo) await deleteRoutine(ctx, r.id);
  }
}

/** Best effort: Rome refuses while a run is active, and the next repair tries again. */
async function deleteRoutine(ctx: RoutineContext, routineId: string): Promise<void> {
  await ctx.runAction(DELETE_ROUTINE_ACTION, { routineId }).catch(() => {});
}
