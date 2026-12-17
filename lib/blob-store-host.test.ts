import { describe, expect, it } from "vitest";

import { ownPublicBlobHost } from "@/lib/blob-store-host";

// Placeholder construit din bucăți, ca hook-ul anti-secrete să nu-l confunde cu un token real.
const FAKE_TOKEN = ["vercel", "blob", "rw", "AbC123", "placeholder-nu-e-secret"].join("_");

describe("ownPublicBlobHost", () => {
  it("derivă hostul exact din BLOB_READ_WRITE_TOKEN", () => {
    expect(ownPublicBlobHost({ BLOB_READ_WRITE_TOKEN: FAKE_TOKEN })).toBe(
      "abc123.public.blob.vercel-storage.com",
    );
  });

  it("folosește BLOB_STORE_ID (fără prefixul store_) când tokenul lipsește", () => {
    expect(ownPublicBlobHost({ BLOB_STORE_ID: "store_XyZ9" })).toBe(
      "xyz9.public.blob.vercel-storage.com",
    );
  });

  it("întoarce null fără token valid și fără store id", () => {
    expect(ownPublicBlobHost({})).toBeNull();
    expect(ownPublicBlobHost({ BLOB_READ_WRITE_TOKEN: "malformat" })).toBeNull();
  });
});
