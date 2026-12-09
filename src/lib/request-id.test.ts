import { describe, expect, it } from "vitest";
import { getRequestId } from "./request-id";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("getRequestId", () => {
  it("generates a UUID when no header is present", () => {
    expect(getRequestId(new Headers())).toMatch(UUID);
  });

  it("reuses a well-formed incoming id", () => {
    const headers = new Headers({ "x-request-id": "abc-123_def.456" });
    expect(getRequestId(headers)).toBe("abc-123_def.456");
  });

  it.each([
    ["too short", "abc"],
    ["log injection", 'abcdefgh\n{"level":"error"}'],
    ["too long", "a".repeat(129)],
  ])("replaces an invalid incoming id (%s)", (_label, value) => {
    const headers = new Headers();
    // Headers rejects raw newlines, so simulate by stubbing get().
    headers.get = () => value;
    expect(getRequestId(headers)).toMatch(UUID);
  });
});
