import { maxRequestBytes, type Endpoint, type Field } from "../lib/types";
import type { RunView } from "./ResultView";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    // The server looked for the request and found that it was never sent.
    readonly unsent = false,
  ) {
    super(message);
  }
}
// Orders whose outcome is not known yet, by route. They outlive the dialog that placed them,
// so opening the endpoint again checks the same request instead of placing another.
// The input definitions they were filled in for are kept too, and the endpoint as it was approved,
// because checking the request can still submit it at that price.
type Unresolved = { order: { routeId: string; requestId: string }; fields: Field[]; approved?: Endpoint };
const unresolved = new Map<string, Unresolved>();
export const unresolvedOrder = <T extends Unresolved["order"]>(routeId: string) =>
  unresolved.get(routeId) as { order: T; fields: Field[]; approved?: Endpoint } | undefined;
export function keepOrder(order: Unresolved["order"], fields: Field[], approved?: Endpoint) {
  unresolved.set(order.routeId, { order, fields, approved });
}
// A closed dialog cannot show the outcome, and a reopened one may be checking the same order.
// Only an open dialog may forget it.
export function settleOrder({ routeId, requestId }: Unresolved["order"], isOpen: boolean) {
  if (isOpen && unresolved.get(routeId)?.order.requestId === requestId) unresolved.delete(routeId);
}

type Api = <T>(path: string, args?: unknown) => Promise<T>;

// Any other error leaves the outcome open. An expired session, for example, is refused before
// the server looks for an earlier attempt with the same request ID.
export const refused = (error: unknown) => error instanceof ApiError && error.unsent;

// Previews an order. Without a result, the dialog was closed meanwhile and must not go on:
// a reopened one does not know about this order and could place it again.
export async function previewOrder<T>(api: Api, order: Record<string, unknown>, isOpen: () => boolean) {
  const preview = await api<T>("call", { ...order, dryRun: true });
  return isOpen() ? preview : undefined;
}

// The order is a little larger than its preview. Check it while the inputs can still be edited.
export const fits = (order: Record<string, unknown>) =>
  new TextEncoder().encode(JSON.stringify({ ...order, dryRun: false })).length <= maxRequestBytes;

// Submits one order and approves it, because pressing Run is the guardian's approval.
// Throws a refusal only when nothing was sent. After any other error the outcome is
// unknown, and calling this again with the same request ID checks the same request.
// A reopened dialog joins an attempt that is still under way. A second one could overtake it, be
// refused as never sent, and free the inputs for another order while the first still arrives.
const sending = new Map<string, Promise<RunView>>();
type Submission = { requestId: string } & Record<string, unknown>;
export function submitOrder(api: Api, order: Submission) {
  const { requestId } = order;
  const active = sending.get(requestId);
  if (active) return active;
  const attempt = send(api, order).finally(() => sending.delete(requestId));
  sending.set(requestId, attempt);
  return attempt;
}
async function send(api: Api, order: Submission) {
  const result = await api<RunView>("call", { ...order, dryRun: false });
  if (result.status !== "approval") return result;
  const { runId } = result;
  try {
    return await api<RunView>("resolve", { runId, approve: true });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status >= 500) throw error;
    // An earlier attempt can still be sending this request. Withdrawing it succeeds only if none did.
    try {
      await api("resolve", { runId, approve: false });
    } catch {
      const latest = await api<RunView>("get_run", { runId }).catch(() => undefined);
      if (!latest || latest.status === "approval") throw new Error("Unconfirmed request.");
      if (!["rejected", "expired"].includes(latest.status)) return latest;
    }
    throw new ApiError(error.status, error.message, true);
  }
}
