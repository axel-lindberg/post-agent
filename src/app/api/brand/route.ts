import { createPostBrandHandler } from "@/features/brand/post-brand";
import { safeFetch } from "@/lib/fetch/safe-fetch";
import { getLlmClient } from "@/lib/llm/client";

export const POST = createPostBrandHandler({
  fetchPage: safeFetch,
  getLlm: getLlmClient,
});
