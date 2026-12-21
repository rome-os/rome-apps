import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { RequestError } from "./common.js";

// Separate from the shared Rome database. A backup of SQLite alone cannot recover keys.
export function masterKey() {
  const dir = join(homedir(), ".rome", process.env.ROME_PROFILE || "default", "apps", "data", "api-hub");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "storage.key");
  try {
    writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  return readFileSync(file);
}
export function seal(key: Buffer, scope: string, plain: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(scope));
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}
export function open(key: Buffer, scope: string, encrypted: string) {
  try {
    const data = Buffer.from(encrypted, "base64");
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    cipher.setAAD(Buffer.from(scope));
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8");
  } catch {
    throw new RequestError("Cannot unlock stored data. Reconnect the account.");
  }
}
