import {
  defineAction,
  getCurrentActionContext,
  type ActionConfig,
  type AppActionRuntimeDeps,
  type CurrentActionContext,
  type z,
} from "@rome-os/app-runtime";
import { Store, message } from "./runtime.js";

export function action<S extends z.ZodType>(op: { schema: S; run(store: Store, args: z.infer<S>): Promise<unknown> }) {
  return (config: ActionConfig, deps: AppActionRuntimeDeps) =>
    defineAction({
      config,
      schema: op.schema,
      async execute(args) {
        // Older SDK types omit the actorKind supplied by Core. Fail closed without it.
        const ctx = getCurrentActionContext() as (CurrentActionContext & { actorKind?: string }) | undefined;
        const channel = ctx?.channelContext;
        if (
          ctx?.actorKind !== "guardian" ||
          (channel !== undefined &&
            (channel?.threadType !== "private" ||
              (channel.senderBondLevel !== undefined && channel.senderBondLevel !== "guardian")))
        ) {
          return { status: "error", error: "Private guardian context required." };
        }
        try {
          if (Buffer.byteLength(JSON.stringify(args)) > 65536) return { status: "error", error: "Input too large." };
          const data = await op.run(new Store(deps.appContext.db, "agent"), args);
          if (
            data &&
            typeof data === "object" &&
            "status" in data &&
            (data.status === "failed" || data.status === "unknown")
          ) {
            return { status: "error", error: JSON.stringify(data) };
          }
          // Catalog descriptions and schemas can be much larger than one tool response.
          const json = JSON.stringify(data);
          if (json.length > 64_000) {
            return { status: "ok", data: { truncated: true, preview: json.slice(0, 60_000) } };
          }
          return { status: "ok", data };
        } catch (error) {
          return { status: "error", error: message(error) };
        }
      },
    });
}
