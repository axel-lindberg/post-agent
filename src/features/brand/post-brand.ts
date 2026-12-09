import "server-only";
import { z } from "zod";
import type { SafeFetch } from "@/lib/fetch/safe-fetch";
import type { LlmClient } from "@/lib/llm/client";
import { route as defaultRoute } from "@/lib/http/route";
import { brandSourceInputSchema, createBrandExtractor } from "./extract-brand";

export const postBrandBodySchema = z.object({ source: brandSourceInputSchema });

export interface PostBrandDeps {
  fetchPage: SafeFetch;
  /** Called per request, so env is only read when the endpoint is used. */
  getLlm: () => LlmClient;
  route?: typeof defaultRoute;
}

/**
 * `POST /api/brand`: extracts a brand profile from a website or a pasted
 * description. Lives here rather than in the route file because Next.js only
 * allows HTTP-method exports there, and tests need to inject dependencies.
 */
export function createPostBrandHandler(deps: PostBrandDeps) {
  const route = deps.route ?? defaultRoute;
  return route(
    { feature: "brand", body: postBrandBodySchema },
    async ({ body, ctx }) => {
      const extract = createBrandExtractor({
        fetchPage: deps.fetchPage,
        llm: deps.getLlm(),
      });
      return extract(body.source, ctx);
    },
  );
}
