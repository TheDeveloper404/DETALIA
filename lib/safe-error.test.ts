import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it } from "vitest";

import { safeErrorMessage } from "@/lib/safe-error";

describe("safeErrorMessage", () => {
  it("scoate parametrii dintr-o eroare Drizzle reală, păstrând query-ul", () => {
    const err = new DrizzleQueryError(
      'select "id" from "users" where "email" = $1',
      ["ana@example.com"],
      new Error("timeout"),
    );
    const msg = safeErrorMessage(err);
    expect(msg).toBe('Failed query: select "id" from "users" where "email" = $1');
    expect(msg).not.toContain("ana@example.com");
  });

  it("lasă neschimbat un mesaj obișnuit și convertește non-Error", () => {
    expect(safeErrorMessage(new Error("RATE_LIMITED"))).toBe("RATE_LIMITED");
    expect(safeErrorMessage("text")).toBe("text");
  });
});
