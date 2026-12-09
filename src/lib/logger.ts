import "server-only";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** Returns a logger that adds `bindings` (e.g. `{ requestId }`) to every entry. */
  child(bindings: LogFields): Logger;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

// Matched against the key's *suffix* (case/separators ignored) so credentials
// like `accessToken` or `GITHUB_TOKEN` are hidden while usage
// metrics like `inputTokens` / `maxTokens` stay visible.
const SENSITIVE_KEY_SUFFIX =
  /(authorization|cookies?|apikey|token|secret|password)$/;

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, "");
  return SENSITIVE_KEY_SUFFIX.test(normalized);
}

// `scheme://user:password@host` (connection strings in errors): keep the user, hide the password.
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:)[^\s/@]*@/gi;
// OpenAI-style keys (`sk-...`, `sk-proj-...`) that end up inside free text,
// e.g. a provider error message, where key-name redaction can't see them.
const OPENAI_KEY_IN_TEXT = /\bsk-[A-Za-z0-9_-]{8,}/g;

const REDACTED = "[REDACTED]";
const MAX_DEPTH = 5;

export interface LoggerOptions {
  level: LogLevel;
  bindings?: LogFields;
  write?: (line: string, level: LogLevel) => void;
  now?: () => Date;
}

function defaultWrite(line: string, level: LogLevel): void {
  // console works in both the Node and Edge runtimes; warn/error go to stderr.
  if (level === "error" || level === "warn") console.error(line);
  else console.log(line);
}

export function createLogger(options: LoggerOptions): Logger {
  const {
    level,
    bindings = {},
    write = defaultWrite,
    now = () => new Date(),
  } = options;
  const minRank = LEVEL_RANK[level];

  const log = (entryLevel: LogLevel, message: string, fields?: LogFields) => {
    if (LEVEL_RANK[entryLevel] < minRank) return;
    // Reserved keys go last so caller fields can't spoof time/level/msg.
    const entry = {
      ...(sanitize(
        { ...bindings, ...fields },
        0,
        new WeakSet<object>(),
      ) as LogFields),
      time: now().toISOString(),
      level: entryLevel,
      msg: message,
    };
    write(serialize(entry), entryLevel);
  };

  return {
    debug: (message, fields) => log("debug", message, fields),
    info: (message, fields) => log("info", message, fields),
    warn: (message, fields) => log("warn", message, fields),
    error: (message, fields) => log("error", message, fields),
    child: (childBindings) =>
      createLogger({
        level,
        write,
        now,
        bindings: { ...bindings, ...childBindings },
      }),
  };
}

/** Logging must never throw: a failing log call would mask the real error. */
function serialize(entry: LogFields): string {
  try {
    return JSON.stringify(entry);
  } catch (error) {
    return JSON.stringify({
      time: entry.time,
      level: entry.level,
      msg: entry.msg,
      logSerializationError: error instanceof Error ? error.message : "unknown",
    });
  }
}

/**
 * Makes a value safe to log: redacts secrets, converts types JSON can't encode,
 * and cuts cycles. `ancestors` holds only the objects on the current path, so an
 * object referenced twice is logged twice and only true cycles become "[Circular]".
 */
function sanitize(
  value: unknown,
  depth: number,
  ancestors: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    return value
      .replace(URL_CREDENTIALS, `$1${REDACTED}@`)
      .replace(OPENAI_KEY_IN_TEXT, REDACTED);
  }
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }

  if (depth >= MAX_DEPTH) return "[Truncated]";
  if (ancestors.has(value)) return "[Circular]";

  ancestors.add(value);
  try {
    return sanitizeObject(value, depth, ancestors);
  } finally {
    ancestors.delete(value);
  }
}

function sanitizeObject(
  value: object,
  depth: number,
  ancestors: WeakSet<object>,
): unknown {
  const next = (inner: unknown) => sanitize(inner, depth + 1, ancestors);

  if (value instanceof Error) {
    return {
      name: value.name,
      message: next(value.message),
      // The stack repeats the message, so it needs the same redaction.
      stack: next(value.stack),
      ...(value.cause !== undefined && { cause: next(value.cause) }),
    };
  }
  if (Array.isArray(value) || value instanceof Set) {
    return [...value].map(next);
  }
  const entries: [string, unknown][] =
    value instanceof Map
      ? [...value.entries()].map(([key, inner]) => [String(key), inner])
      : Object.entries(value);

  return Object.fromEntries(
    entries.map(([key, inner]) => [
      key,
      isSensitiveKey(key) ? REDACTED : next(inner),
    ]),
  );
}

export function resolveLogLevel(raw: string | undefined): LogLevel {
  return raw === "debug" || raw === "info" || raw === "warn" || raw === "error"
    ? raw
    : "info";
}

/**
 * Root logger. Reads LOG_LEVEL directly instead of via `getEnv()` because the
 * logger must keep working when env validation itself fails (that is exactly
 * when we need to log). LOG_LEVEL is still declared and validated in env.ts.
 */
export const logger: Logger = createLogger({
  level: resolveLogLevel(process.env.LOG_LEVEL),
});
