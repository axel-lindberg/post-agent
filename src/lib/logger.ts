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
// like `accessToken` or `UPSTASH_REDIS_REST_TOKEN` are hidden while usage
// metrics like `inputTokens` / `maxTokens` stay visible.
const SENSITIVE_KEY_SUFFIX =
  /(authorization|cookies?|apikey|token|secret|password)$/;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_SUFFIX.test(key.toLowerCase().replace(/[-_]/g, ""));
}
const REDACTED = "[REDACTED]";
const MAX_DEPTH = 5;

export interface LoggerOptions {
  level: LogLevel;
  bindings?: LogFields;
  write?: (line: string, level: LogLevel) => void;
  now?: () => Date;
}

function defaultWrite(line: string, level: LogLevel): void {
  // console works in both the Node and Edge runtimes, and Vercel collects both streams.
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
    const entry = {
      time: now().toISOString(),
      level: entryLevel,
      msg: message,
      ...(sanitize({ ...bindings, ...fields }, 0) as LogFields),
    };
    write(JSON.stringify(entry), entryLevel);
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

function sanitize(value: unknown, depth: number): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
      ...(value.cause !== undefined && {
        cause: sanitize(value.cause, depth + 1),
      }),
    };
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[Truncated]";
  if (Array.isArray(value))
    return value.map((item) => sanitize(item, depth + 1));

  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      isSensitiveKey(key) ? REDACTED : sanitize(inner, depth + 1),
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
