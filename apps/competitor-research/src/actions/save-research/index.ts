import {
  defineAction,
  getCurrentActionContext,
  z,
  type Action,
  type ActionConfig,
  type ActionResult,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";
import { saveResearch } from "../../lib/save.js";
import { StoreError, dataRoot } from "../../lib/store.js";

const input = z.object({
  id: z.string().optional().describe("Id of the research. Leave out to create a new one."),
  status: z.enum(["running", "waiting", "done"]).optional().describe("running: you are working. waiting: the user has to do something first. done: the report is finished."),
  statusLine: z.string().optional().describe("One short sentence about what is happening now, or (waiting) what the user needs to do."),
  title: z.string().optional().describe("Title of the research. Required to create; the report's title when done."),
  conclusion: z.string().optional().describe("Required when done: the finding in one sentence, shown in the history."),
  cover: z.string().optional().describe("Required when done: path of one of your screenshots, relative to the research folder, e.g. shots/home.png."),
  reportPath: z.string().optional().describe("Required when done: the report HTML you wrote, relative to the research folder, e.g. source.html. Images are embedded when it is saved."),
});

export function createAction(config: ActionConfig, _deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: input,
    execute: async (args): Promise<ActionResult> => {
      try {
        const ctx = getCurrentActionContext();
        const sessionId = ctx?.channelContext?.romeSessionId ?? ctx?.sessionId;
        const data = saveResearch(dataRoot(), args, { sessionId });
        return { status: "ok", data };
      } catch (err) {
        if (err instanceof StoreError) return { status: "error", error: err.message };
        throw err;
      }
    },
  });
}
