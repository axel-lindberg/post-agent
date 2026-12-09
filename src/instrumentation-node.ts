import { EnvValidationError, getEnv } from "@/lib/env";
import { logger } from "@/lib/logger";

/**
 * Validating env at startup makes the server refuse to boot with a missing or
 * malformed variable, instead of failing on the first request that needs it.
 */
export function registerNode(): void {
  try {
    getEnv();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      logger.error("env.invalid", { problems: error.problems });
      // Throwing alone only makes Next log "Failed to prepare server" and keep
      // listening, answering every request with a 500. Exit so the failure is loud.
      process.exit(1);
    }
    throw error;
  }
}
