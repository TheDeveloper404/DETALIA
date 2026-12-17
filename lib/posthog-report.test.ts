import { DrizzleQueryError } from "drizzle-orm/errors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { reportServerEvent, reportServerException } from "@/lib/posthog-report";

const ORIGINAL_ENV = { ...process.env };

describe("reportServerEvent", () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = "test-token";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.unstubAllGlobals();
  });

  it("NU trimite către PostHog în afara producției (dev/preview)", () => {
    process.env.VERCEL_ENV = "preview";
    reportServerEvent("test_event");
    expect(fetch).not.toHaveBeenCalled();

    delete process.env.VERCEL_ENV;
    reportServerEvent("test_event");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("trimite către PostHog în producție", () => {
    process.env.VERCEL_ENV = "production";
    reportServerEvent("test_event", { foo: "bar" });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.event).toBe("test_event");
    expect(body.properties.foo).toBe("bar");
  });

  it("reportServerException nu trimite parametrii SQL ai unei erori Drizzle", () => {
    process.env.VERCEL_ENV = "production";
    const err = new DrizzleQueryError(
      'select "id" from "users" where "email" = $1',
      ["ana@example.com"],
      new Error("connection timeout"),
    );
    reportServerException(err);
    const [, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(init.body).not.toContain("ana@example.com");
    const body = JSON.parse(init.body);
    expect(body.properties.$exception_list[0].value).toContain("Failed query");
    expect(body.properties.cause).toBe("connection timeout");
  });
});
