import type { Readable } from "node:stream";
import { UsageError } from "./commands/registry.js";

/** Pure: remove one pipe/file line ending, preserving password spaces and Unicode. */
export function parsePasswordInput(bytes: Uint8Array): { ok: true; password: string } | { ok: false; error: string } {
  let password: string;
  try {
    password = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r?\n$/, "");
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { ok: false, error: "Password input must be valid UTF-8." };
  }
  const length = new TextEncoder().encode(password).byteLength;
  if (length < 12 || length > 72 || password.includes("\0")) {
    return { ok: false, error: "Password must contain 12–72 UTF-8 bytes and no NUL characters." };
  }
  return { ok: true, password };
}

/** Bounded input, with no prompt, echo, command argument, or config persistence. */
export async function readPasswordStdin(input: Readable & { isTTY?: boolean }): Promise<string> {
  if (input.isTTY) throw new UsageError("Pipe the password into stdin or redirect a password file.");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > 74) throw new UsageError("Password input exceeds 72 UTF-8 bytes plus an optional line ending.");
    chunks.push(bytes);
  }
  const result = parsePasswordInput(Buffer.concat(chunks));
  if (!result.ok) throw new UsageError(result.error);
  return result.password;
}
