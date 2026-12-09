/**
 * Eval runner entry point (`pnpm eval`, `pnpm eval:smoke`).
 * Not implemented yet: fixtures, checks and the judge arrive with the first
 * prompt. Exits 0 so the scripts and CI wiring can exist ahead of it.
 */
const isSmoke = process.argv.includes("--smoke");

console.log(
  `eval${isSmoke ? ":smoke" : ""}: not implemented yet (no prompts to evaluate).`,
);
