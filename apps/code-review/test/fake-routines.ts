import {
  CREATE_ROUTINE_ACTION,
  DELETE_ROUTINE_ACTION,
  GITHUB_EVENTS,
  HANDLER_ACTION,
} from "../src/utils/github-events.js";

/** Test stand-in for Rome's routines: what an app creates, deletes and lists. */
export function fakeRoutines() {
  const stored = new Map<string, any>();
  let nextId = 0;
  const add = (routine: Record<string, unknown>) => {
    const id = `r${++nextId}`;
    stored.set(id, { id, enabled: true, actionName: HANDLER_ACTION, ...routine });
    return id;
  };
  const rome = {
    add,
    /** The routines that versions before 0.44.0 shared between all repos. */
    addShared: (actionName: string = HANDLER_ACTION) => {
      for (const githubEvent of GITHUB_EVENTS) {
        add({
          key: `code-review:github:${githubEvent}`,
          actionName,
          trigger: { type: "event-bus", eventName: `provider:event:github.${githubEvent}` },
          args: { githubEvent },
        });
      }
    },
    /** Why Rome refuses a routine for this repo and event, if it does. */
    refuse: (_repo: string, _event: string): string | undefined => undefined,
    /** Each enabled routine as `<repo> <event>`, with `shared` for no repo. */
    following: () =>
      [...stored.values()].filter((r) => r.enabled).map((r) => `${r.args.repo ?? "shared"} ${r.args.githubEvent}`),
    listRoutines: async () => [...stored.values()],
    runAction: async (name: string, args: Record<string, any>) => {
      if (name === DELETE_ROUTINE_ACTION) {
        stored.delete(args.routineId);
        return { status: "ok" };
      }
      if (name !== CREATE_ROUTINE_ACTION) throw new Error(`Unexpected action ${name}`);
      const error = [...stored.values()].some((r) => r.key === args.key)
        ? `a routine with key "${args.key}" already exists (id x); delete it first or use a different key`
        : rome.refuse(args.trigger.args.repo, args.trigger.event);
      return error ? { status: "error", error } : { status: "ok", data: { routineId: add(args) } };
    },
  };
  return rome;
}
