import type { connections } from "../lib/catalog";
import { ApiError } from "./submit";

type Connection = ReturnType<typeof connections>[number];
// `saved` tells from a fresh state whether the change arrived. The message stays until it did.
type Note = { error: string; saved?: (c: Connection) => boolean };
// Changes to one connection: whether one is on its way, and what is left to say about the last
// key change and the last toggle. They are separate, because one says nothing about the other.
export type Write = { busy: boolean; key?: Note; toggle?: Note };
type Expected = { revision: string | null; enabled: boolean };
export type Change = { key?: string | null; enabled: boolean };

// Drops every message that the fresh state has answered.
export function answered(write: Write, c: Connection): Write {
  const keep = (note?: Note) => (note?.saved?.(c) ? undefined : note);
  return { busy: write.busy, key: keep(write.key), toggle: keep(write.toggle) };
}

export async function change(
  body: Change,
  io: {
    // The connection and its messages as last shown.
    shown?: Connection;
    write?: Write;
    update: (next: (old: Write) => Write) => void;
    // The server refuses the change if the connection no longer matches `expected`.
    send: (body: Change & { expected?: Expected }) => Promise<unknown>;
    // Reads the connection again and drops the messages it answers.
    read: () => Promise<Connection | undefined>;
    t: (zh: string, en: string) => string;
  },
) {
  const { update, t } = io;
  const kind = body.key === undefined ? "toggle" : "key";
  const say = (note: Note) => update((old) => ({ ...old, [kind]: note }));
  update((old) => ({ ...old, busy: true }));
  try {
    let before = io.shown;
    // The state on screen can be older than the last change. Comparing with it could mistake
    // that change for this one, so read the current state first.
    if (io.write?.key?.saved || io.write?.toggle?.saved)
      try {
        before = await io.read();
      } catch {
        const error = t(
          "读不到最新状态，这次修改没有提交。请稍后重试。",
          "The current state could not be read, so this change was not sent. Try again later.",
        );
        // Never replace a warning that is still unanswered. This one is over once the state is read.
        update((old) => (old[kind]?.saved ? old : { ...old, [kind]: { error, saved: () => true } }));
        throw new Error(error);
      }
    // Removing a key says nothing about whether the connection is enabled.
    const wanted = { ...body, enabled: body.key === null && before ? before.enabled : body.enabled };
    const expected = before && { revision: before.revision ?? null, enabled: before.enabled };
    try {
      await io.send({ ...wanted, ...(expected ? { expected } : {}) });
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) {
        const refused = t("上次修改没有保存：", "The last change was not saved: ") + error.message;
        // An earlier change of the same kind can still be unconfirmed.
        update((old) => ({ ...old, [kind]: { error: refused, saved: old[kind]?.saved } }));
        // Someone else changed it, so what is on screen is old.
        if (error.status === 409) await io.read().catch(() => undefined);
        throw error;
      }
      const unclear =
        kind === "key"
          ? t(
              "连接中断，不确定密钥修改是否已保存。如果刷新后仍有这条提示，请重新修改一次。",
              "The connection dropped, so the key change may not be saved. If this stays after a refresh, make it again.",
            )
          : t(
              "连接中断，不确定启用或停用是否生效。如果刷新后仍有这条提示，请重新操作一次。",
              "The connection dropped, so it may not be enabled or disabled as asked. If this stays after a refresh, try again.",
            );
      // Connected looks the same with the old and the new key. Only the revision tells them apart.
      const saved = (c: Connection) =>
        kind === "key" ? c.revision !== before?.revision : c.enabled === body.enabled;
      say({ error: unclear, saved });
      const now = await io.read().catch(() => undefined);
      if (!now || !saved(now)) throw new Error(unclear);
      return;
    }
    const old = t(
      "修改已保存，但暂时读不到最新状态。请刷新。",
      "The change was saved, but the state shown is old. Refresh.",
    );
    // A saved key also sets whether the connection is enabled, so it answers an earlier toggle.
    update((write) => ({
      ...write,
      ...(kind === "key" ? { toggle: undefined } : {}),
      [kind]: { error: old, saved: () => true },
    }));
    await io.read().catch(() => undefined);
  } finally {
    update((old) => ({ ...old, busy: false }));
  }
}
