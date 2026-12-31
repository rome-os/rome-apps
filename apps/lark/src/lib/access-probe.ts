import type { Identity } from "../shared/catalog.js";
import type { LarkService } from "./service.js";

export async function checkDocumentAccess(
  service: LarkService,
  input: { connectionId: string; identity: Identity; doc: string },
) {
  const result = await service.invoke(
    {
      connectionId: input.connectionId,
      identity: input.identity,
      command: "docs.fetch",
      parameters: { doc: input.doc, scope: "full" },
    },
    "check_access",
  );
  if ("approval" in result)
    return { ...result, access: "pending_approval" as const };
  const error = "error" in result ? result.error : undefined;
  const skipped = "operation" in result && result.status === "approval_required";
  return {
    connectionId: input.connectionId,
    identity: input.identity,
    resource: input.doc,
    checkedAt: new Date().toISOString(),
    access: result.ok
      ? "confirmed"
      : error &&
          /(?:permission_denied|access_denied|resource_denied|forbidden)/i.test(
            error,
          )
        ? "denied"
        : "unknown",
    error,
    ...(skipped && {
      status: result.status,
      operation: result.operation,
      instruction:
        "This operation requires approval for each call. The probe was skipped to keep document content out of the approval replay. Use docs.fetch when you are ready to request approval to read the document.",
    }),
    // Content is deliberately discarded. This proves effective read access to
    // one document, not a global ACL inventory or write permission.
  };
}
