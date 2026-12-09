/**
 * Runs once when the Next.js server starts. Node-only startup work lives in
 * instrumentation-node.ts so it is never bundled for the Edge runtime.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { registerNode } = await import("./instrumentation-node");
    registerNode();
  }
}
