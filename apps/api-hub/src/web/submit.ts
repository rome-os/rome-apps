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
type Api = <T>(path: string, args?: unknown) => Promise<T>;

// Any other error leaves the outcome open. An expired session, for example, is refused before
// the server looks for an earlier attempt with the same request ID.
export const refused = (error: unknown) => error instanceof ApiError && error.unsent;

// Submits one order and approves it, because pressing Run is the guardian's approval.
// Throws a refusal only when nothing was sent. After any other error the outcome is
// unknown, and calling this again with the same request ID checks the same request.
export async function submitOrder(api: Api, order: { requestId: string } & Record<string, unknown>) {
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
