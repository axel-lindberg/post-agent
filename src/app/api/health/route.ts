import { getRequestId, REQUEST_ID_HEADER } from "@/lib/request-id";

// TODO(health): check DB connectivity once the database client exists.
export function GET(request: Request): Response {
  const requestId = getRequestId(request.headers);
  return Response.json(
    { status: "ok" },
    {
      headers: { [REQUEST_ID_HEADER]: requestId, "cache-control": "no-store" },
    },
  );
}
