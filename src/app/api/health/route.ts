import { route } from "@/lib/http/route";

// TODO(health): check DB connectivity once the database client exists.
export const GET = route({ feature: "health" }, async () => ({ status: "ok" }));
