import {
  PayloadTooLargeError,
  UnsupportedMediaTypeError,
  ValidationError,
} from "@/lib/errors";

export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

export interface JsonBody {
  value: unknown;
  bytes: number;
}

/**
 * Reads a JSON request body without ever buffering more than `maxBytes`.
 * The declared Content-Length is checked first (cheap rejection), and the
 * stream is counted while reading because the header can be absent or wrong.
 */
export async function readJsonBody(
  request: Request,
  maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<JsonBody> {
  if (!isJsonContentType(request.headers.get("content-type"))) {
    throw new UnsupportedMediaTypeError(
      "Send the request body as JSON (Content-Type: application/json).",
    );
  }

  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw tooLarge(maxBytes);
  }

  const bytes = await readBytesWithLimit(request, maxBytes);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ValidationError("Request body is not valid UTF-8.");
  }

  if (text.trim() === "") {
    throw new ValidationError("Request body is empty.");
  }
  try {
    return { value: JSON.parse(text), bytes: bytes.byteLength };
  } catch {
    throw new ValidationError("Request body is not valid JSON.");
  }
}

function isJsonContentType(header: string | null): boolean {
  const mediaType = header?.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

async function readBytesWithLimit(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      // Stop pulling from the client instead of draining the rest of the upload.
      await reader.cancel();
      throw tooLarge(maxBytes);
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function tooLarge(maxBytes: number): PayloadTooLargeError {
  return new PayloadTooLargeError(
    `Request body is too large (limit ${Math.floor(maxBytes / 1024)} KiB).`,
  );
}
