import { describe, expect, it, vi } from "vitest";
import { fakeRoutines } from "../../test/fake-routines.js";
import {
  CREATE_ROUTINE_ACTION,
  DELETE_ROUTINE_ACTION,
  GITHUB_EVENTS,
  HANDLER_ACTION,
  ensureRepoRoutines,
  hasOwnRoutine,
  listGithubRoutines,
  removeRepoRoutines,
  removeSharedRoutines,
  repoEventsStatus,
} from "./github-events.js";

const followed = (repo: string) => GITHUB_EVENTS.map((event) => `${repo} ${event}`);

describe("a repo's routines", () => {
  it("name the event's source, so Rome has GitHub send it", async () => {
    const rome = fakeRoutines();
    const runAction = vi.fn(rome.runAction);
    await ensureRepoRoutines({ ...rome, runAction }, "Acme/Web");
    expect(rome.following()).toEqual(followed("Acme/Web"));
    expect(runAction).toHaveBeenCalledWith(CREATE_ROUTINE_ACTION, expect.objectContaining({
      key: "code-review:github:acme/web:pull_request",
      trigger: { type: "event-bus", service: "github", event: "pull_request", args: { repo: "Acme/Web" } },
      actionName: HANDLER_ACTION,
      args: { githubEvent: "pull_request", repo: "Acme/Web" },
    }));
  });

  it("are left alone when healthy, in any case of the repo's name", async () => {
    const rome = fakeRoutines();
    await ensureRepoRoutines(rome, "Acme/Web");
    const runAction = vi.fn(rome.runAction);
    await ensureRepoRoutines({ ...rome, runAction }, "acme/web");
    expect(runAction).not.toHaveBeenCalled();
  });

  it("are made again when missing or disabled", async () => {
    const rome = fakeRoutines();
    const key = "code-review:github:o/r:issues";
    rome.add({ key, enabled: false, args: { githubEvent: "issues", repo: "o/r" } });
    await ensureRepoRoutines(rome, "o/r");
    expect(rome.following()).toEqual(followed("o/r"));
  });

  it("are deleted for that repo only", async () => {
    const rome = fakeRoutines();
    await ensureRepoRoutines(rome, "o/a");
    await ensureRepoRoutines(rome, "o/b");
    await removeRepoRoutines(rome, "o/a");
    expect(rome.following()).toEqual(followed("o/b"));
  });

  it("report GitHub's reason, also one that says something does not exist", async () => {
    const rome = fakeRoutines();
    rome.refuse = () => "The repository does not exist";
    await expect(ensureRepoRoutines(rome, "o/r")).rejects.toThrow("The repository does not exist");
  });

  it("may have been made by a save at the same time", async () => {
    const rome = fakeRoutines();
    await ensureRepoRoutines(rome, "o/r");
    const listRoutines = vi.fn(rome.listRoutines).mockResolvedValueOnce([]);
    await expect(ensureRepoRoutines({ ...rome, listRoutines }, "o/r")).resolves.toBeUndefined();
  });

  it("are not in place while Rome refuses to delete a disabled one", async () => {
    const rome = fakeRoutines();
    rome.add({ key: "code-review:github:o/r:issues", enabled: false, args: { githubEvent: "issues", repo: "o/r" } });
    const runAction: typeof rome.runAction = async (name, args) =>
      name === DELETE_ROUTINE_ACTION ? { status: "error", error: "a run is active" } : rome.runAction(name, args);
    await expect(ensureRepoRoutines({ ...rome, runAction }, "o/r")).rejects.toThrow("could not replace the disabled routine");
  });
});

describe("the older shared routines", () => {
  it.each([HANDLER_ACTION, "code-review_pr-webhook"])("serve every repo until deleted (%s)", async (actionName) => {
    const rome = fakeRoutines();
    rome.addShared(actionName);
    expect(repoEventsStatus(await listGithubRoutines(rome), "o/r")).toBe("ready");
    expect(hasOwnRoutine(await listGithubRoutines(rome), "o/r", "issues")).toBe(false);
    await ensureRepoRoutines(rome, "o/r");
    expect(hasOwnRoutine(await listGithubRoutines(rome), "O/R", "issues")).toBe(true);
    await removeSharedRoutines(rome);
    expect(rome.following()).toEqual(followed("o/r"));
    expect(repoEventsStatus(await listGithubRoutines(rome), "o/other")).toBe("none");
  });
});
