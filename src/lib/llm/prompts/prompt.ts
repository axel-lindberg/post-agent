import type { ModelMessage } from "../transport";

/** A rendered prompt, ready to send. Built by a versioned prompt module. */
export interface Prompt {
  /**
   * Bumped on any change that affects behaviour, e.g. "brand@3". Logged with
   * every call and recorded in eval reports.
   */
  version: string;
  /** System-level instructions. Never contains untrusted content. */
  instructions: string;
  /** User-turn content; untrusted data goes here, inside delimited blocks. */
  input: readonly ModelMessage[];
}
