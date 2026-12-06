import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

const WINDOWS_RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_MAX_RENAME_ATTEMPTS = 4;

export interface AtomicWriteOptions {
  /** File mode applied on POSIX (default 0o600). */
  readonly mode?: number;
  /** Directory mode applied when creating parent directories (default 0o700). */
  readonly dirMode?: number;
}

function getErrnoCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Atomically writes UTF-8 text to `filePath` via a sibling temporary file created
 * exclusively (`O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`), verified via `fstat`
 * to be a regular file, synced/closed, and renamed into place with bounded
 * Windows `EPERM`/`EBUSY` retries.
 */
export async function writeTextFileAtomic(
  filePath: string,
  content: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const mode = options.mode ?? 0o600;
  const dirMode = options.dirMode ?? 0o700;
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  await mkdir(dir, { recursive: true, mode: dirMode });

  const suffix = randomBytes(8).toString("hex");
  const tempPath = path.join(dir, `.${base}.${process.pid}.${suffix}.tmp`);

  const flags =
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_WRONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tempPath, flags, mode);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`Refusing atomic write to non-regular temporary file: ${tempPath}`);
    }
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = undefined;

    if (process.platform !== "win32") {
      await chmod(tempPath, mode).catch(() => {});
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= DEFAULT_MAX_RENAME_ATTEMPTS; attempt += 1) {
      try {
        await rename(tempPath, filePath);
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        const code = getErrnoCode(error);
        if (
          process.platform === "win32" &&
          code !== undefined &&
          WINDOWS_RETRYABLE_RENAME_CODES.has(code) &&
          attempt < DEFAULT_MAX_RENAME_ATTEMPTS
        ) {
          await sleepMs(15 * attempt);
          continue;
        }
        throw error;
      }
    }
    if (lastError !== undefined) {
      throw lastError instanceof Error
        ? lastError
        : new Error(typeof lastError === "string" ? lastError : "Atomic file write failed");
    }
  } catch (error) {
    if (handle !== undefined) {
      await handle.close().catch(() => {});
    }
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

/** Atomically writes a pretty-printed JSON payload with a trailing newline. */
export async function writeJsonFileAtomic(
  filePath: string,
  payload: unknown,
  options: AtomicWriteOptions = {},
): Promise<void> {
  await writeTextFileAtomic(filePath, `${JSON.stringify(payload, null, 2)}\n`, options);
}
