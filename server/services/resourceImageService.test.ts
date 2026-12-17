import { beforeEach, describe, expect, it, vi } from "vitest";

const reprocessBlobImage = vi.fn();
const getBlobFileReferences = vi.fn();
const deleteBlobs = vi.fn();

vi.mock("@/lib/image-processing", () => ({ reprocessBlobImage }));
vi.mock("@/server/repos/blobFilesRepo", () => ({ getBlobFileReferences }));
vi.mock("@/lib/storage", () => ({ deleteBlobs }));
vi.mock("@/lib/blob-url", () => ({
  isUsersBlobUrl: (url: string, userId: string) => url.includes(`/u/${userId}/`),
}));

const { reprocessNewImageResources } = await import("@/server/services/resourceImageService");

const USER = "11111111-1111-4111-8111-111111111111";
const staging = (name: string) =>
  `https://s.private.blob.vercel-storage.com/u/${USER}/resources/${name}`;

// Regula (docs/SECURITATE.md, „Ce este solid"): „toate imaginile prin `sharp` (EXIF stripat)".
describe("reprocessNewImageResources", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getBlobFileReferences.mockResolvedValue([]);
    reprocessBlobImage.mockImplementation(async (url: string) => ({
      ok: true,
      url: url.replace("/resources/", "/resources/clean-"),
    }));
  });

  it("reprocesează o imagine nouă și întoarce URL-ul curat + originalul ca staging", async () => {
    const res = await reprocessNewImageResources([{ type: "IMAGE", url: staging("a.jpg") }], USER);
    expect(reprocessBlobImage).toHaveBeenCalledWith(staging("a.jpg"), "resources", USER, {
      preserveOriginal: true,
    });
    expect(res).toEqual({
      ok: true,
      resources: [{ type: "IMAGE", url: staging("clean-a.jpg") }],
      created: [staging("clean-a.jpg")],
      staging: [staging("a.jpg")],
    });
  });

  it("lasă neatinse PDF/CAD/LINK și imaginile deja salvate în DB", async () => {
    getBlobFileReferences.mockResolvedValue([{ url: staging("old.jpg") }]);
    const input = [
      { type: "PDF" as const, url: staging("doc.pdf") },
      { type: "LINK" as const, url: "https://example.com/normativ" },
      { type: "IMAGE" as const, url: staging("old.jpg") },
    ];
    const res = await reprocessNewImageResources(input, USER);
    expect(reprocessBlobImage).not.toHaveBeenCalled();
    expect(res).toEqual({ ok: true, resources: input, created: [], staging: [] });
  });

  it("la o imagine invalidă întoarce eroare și șterge copiile deja create", async () => {
    reprocessBlobImage
      .mockResolvedValueOnce({ ok: true, url: staging("clean-a.jpg") })
      .mockResolvedValueOnce({ ok: false });
    const res = await reprocessNewImageResources(
      [
        { type: "IMAGE", url: staging("a.jpg") },
        { type: "IMAGE", url: staging("bad.jpg") },
      ],
      USER,
    );
    expect(res).toEqual({ ok: false });
    expect(deleteBlobs).toHaveBeenCalledWith([staging("clean-a.jpg")]);
  });

  it("nu atinge URL-uri IMAGE ale altui user (le validează serviciul de detaliu)", async () => {
    const foreign = "https://s.private.blob.vercel-storage.com/u/altcineva/resources/x.jpg";
    const res = await reprocessNewImageResources([{ type: "IMAGE", url: foreign }], USER);
    expect(reprocessBlobImage).not.toHaveBeenCalled();
    expect(getBlobFileReferences).not.toHaveBeenCalled();
    expect(res.ok && res.resources[0].url).toBe(foreign);
  });
});
