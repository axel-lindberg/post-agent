import { getRequestId, REQUEST_ID_HEADER } from "@/lib/request-id";

// TODO(health): check Redis and DB connectivity once those clients exist.
export function GET(request: Request): Response {
  const requestId = getRequestId(request.headers);
  return Response.json(
    { status: "ok" },
    {
      headers: { [REQUEST_ID_HEADER]: requestId, "cache-control": "no-store" },
    },
  );
}
