import {
  getCurrentActionContext,
  type ActionResult,
  type AppActionRuntimeDeps,
  type CurrentActionContext,
  type DrizzleDb,
  type PreviewPayload,
  type z,
} from "@rome-os/app-runtime";
import { and, eq } from "drizzle-orm";
import { runs, type Run } from "../db/schema.js";
import { price, reason, requestRef } from "./approval-text.js";
import { RequestError } from "./common.js";
import { extraCharges } from "./types.js";
import {
  approvalTtl,
  approvalView,
  bindApproval,
  call,
  type callSchema,
  closeApproval,
  find,
  getRun,
  unpack,
} from "./runs.js";

const confirmation = "api-hub:approve_call";
export function privateGuardian(ctx: CurrentActionContext | undefined) {
  const channel = ctx?.channelContext;
  return (
    ctx?.actorKind === "guardian" &&
    (channel === undefined ||
      (channel?.threadType === "private" &&
        (channel.senderBondLevel === undefined || channel.senderBondLevel === "guardian")))
  );
}

function originalRequest(db: DrizzleDb, runId: string) {
  const ctx = getCurrentActionContext();
  if (
    !privateGuardian(ctx) ||
    ctx?.callerAppId !== "api-hub" ||
    ctx.parentActionName !== "api-hub:call" ||
    !ctx.rootExecutionId
  )
    throw new RequestError("Only the original API Hub call can request approval.");
  const row = find(db, runId);
  const pending = unpack(row);
  if (pending.rome?.root !== ctx.rootExecutionId)
    throw new RequestError("This request belongs to another execution.");
  return { ctx, row, pending };
}

export function approvalPreview(db: DrizzleDb, runId: string): PreviewPayload {
  try {
    const { row } = originalRequest(db, runId);
    const r = approvalView(row);
    const en = (_zh: string, english: string) => english;
    return {
      kind: "generic",
      title: r.operation + " · " + (r.gateway === "monid" ? "Monid" : r.gateway),
      // Rome renders generic previews as plain text. Point to the matching
      // expandable inputs without copying prompts or URLs into the summary.
      summary: [
        price(r, en),
        reason(r, en),
        ...extraCharges(r.limitations),
        "Inputs → API Hub / Approvals " + requestRef(runId),
      ].join("\n"),
    };
  } catch {
    return {
      kind: "generic",
      title: "API Hub · Request unavailable",
      summary: "Reject this request. It cannot run.",
    };
  }
}

// Only the engine can resume this exact nested action. The guardian's choice
// never comes from a tool argument, a chat message, or a second approval API.
export async function executeApproved(db: DrizzleDb, runId: string) {
  const { ctx, pending } = originalRequest(db, runId);
  if (!pending.rome?.id || ctx.initiator !== "approval:" + pending.rome.id)
    throw new RequestError("Rome approval required.");
  try {
    return await call(db, pending.call, "agent", { approvalId: runId });
  } catch (error) {
    // A changed quote, policy or key requires a fresh decision. Never clear
    // an in-flight reservation if another replay already claimed it.
    if (find(db, runId).status === "approval") closeApproval(db, runId, "failed");
    throw error;
  }
}

export function waitingForRome(db: DrizzleDb) {
  return db
    .select()
    .from(runs)
    .where(and(eq(runs.status, "approval"), eq(runs.source, "agent")));
}

// Rome replays an approval but does not invoke the action on rejection.
// approvalsRepo is a deprecated host port. Replace it when the public
// app SDK exposes a per-approval status lookup. Never use it to authorize.
// Absence of that port can never authorize a call. The local expiry still applies.
type Reader = { findById(id: string): Promise<{ status: string; executionState?: string | null } | null> };
export async function reconcile(db: DrizzleDb, deps: AppActionRuntimeDeps, row: Run) {
  if (row.status !== "approval" || row.source !== "agent") return;
  if (Date.now() - row.created >= approvalTtl) return;
  const id = unpack(row).rome?.id;
  if (!id) return;
  const reader = deps.approvalsRepo as Reader | undefined;
  if (!reader?.findById) return;
  const record = await reader.findById(id).catch(() => null);
  if (record?.status === "rejected" || record?.executionState === "failed") {
    if (find(db, row.id).status === "approval")
      closeApproval(db, row.id, record.status === "rejected" ? "rejected" : "failed");
  }
}

export async function submit(
  deps: AppActionRuntimeDeps,
  args: z.infer<typeof callSchema>,
): Promise<ActionResult> {
  const ctx = getCurrentActionContext();
  const root = ctx?.rootExecutionId;
  const db = deps.appContext.db.connection;
  if (!args.dryRun && !root) throw new RequestError("Rome execution context required.");
  const replaying = ctx?.initiator?.startsWith("approval:") === true;
  const result = await call(db, args, "agent", { root, replaying });
  if (result.status !== "approval" || !root) return { status: "ok", data: result };
  const runId = result.runId;
  const row = find(db, runId);
  const owner = unpack(row).rome;
  // A retry with the same requestId in a new turn is a status check. Only
  // replaying the original journal can reach the original approval.
  if (owner?.root !== root || (!replaying && !("newApproval" in result))) {
    await reconcile(db, deps, row);
    return { status: "ok", data: await getRun(db, runId) };
  }
  if (replaying && (!owner.id || ctx?.initiator !== "approval:" + owner.id))
    throw new RequestError("Approval does not match the original request.");
  try {
    const response = await deps.appContext.runAction(confirmation, { runId });
    if (response.status === "pending_approval") {
      bindApproval(db, runId, root, response.approval.approvalId);
      return response;
    }
    if (!replaying) throw new RequestError("Rome did not create an approval.");
    return response;
  } catch (error) {
    if (find(db, runId).status === "approval") closeApproval(db, runId, "failed");
    throw error;
  }
}
