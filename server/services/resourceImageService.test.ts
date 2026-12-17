import { beforeEach, describe, expect, it, vi } from "vitest";

const reprocessBlobImage = vi.fn();
const getBlobFileReferences = vi.fn();
const deleteBlobs = vi.fn();
const canUseBlobUrls = vi.fn();

vi.mock("@/lib/image-processing", () => ({ reprocessBlobImage }));
vi.mock("@/server/repos/blobFilesRepo", () => ({ getBlobFileReferences }));
vi.mock("@/lib/storage", () => ({ deleteBlobs }));
vi.mock("@/server/services/blobFileService", () => ({ canUseBlobUrls }));
vi.mock("@/lib/blob-url", () => ({
  isUsersBlobUrl: (url: string, userId: string) => url.includes(`/u/${userId}/`),
}));

const { reprocessNewImageResources } = await import("@/server/services/resourceImageService");

const USER = "11111111-1111-4111-8111-111111111111";
const staging = (name: string) =>
  `https://s.private.blob.vercel-storage.com/u/${USER}/resources/${name}`;
const clean = (name: string) =>
  `https://s.private.blob.vercel-storage.com/u/${USER}/resources-clean/${name}`;

// Regula (docs/SECURITATE.md, „Ce este solid"): „toate imaginile prin `sharp` (EXIF stripat)".
describe("reprocessNewImageResources", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getBlobFileReferences.mockResolvedValue([]);
    canUseBlobUrls.mockResolvedValue(true);
    reprocessBlobImage.mockImplementation(async (url: string) => ({
      ok: true,
      url: url.replace("/resources/", "/resources-clean/"),
    }));
  });

  it("reprocesează o imagine nouă și întoarce URL-ul curat + originalul ca staging", async () => {
    const res = await reprocessNewImageResources([{ type: "IMAGE", url: staging("a.jpg") }], USER);
    expect(reprocessBlobImage).toHaveBeenCalledWith(staging("a.jpg"), "resources-clean", USER, {
      preserveOriginal: true,
    });
    expect(res).toEqual({
      ok: true,
      resources: [{ type: "IMAGE", url: clean("a.jpg") }],
      created: [clean("a.jpg")],
      staging: [staging("a.jpg")],
    });
  });

  it("lasă neatinse PDF/CAD/LINK și imaginile deja curățate", async () => {
    const input = [
      { type: "PDF" as const, url: staging("doc.pdf") },
      { type: "LINK" as const, url: "https://example.com/normativ" },
      { type: "IMAGE" as const, url: clean("done.jpg") },
    ];
    const res = await reprocessNewImageResources(input, USER);
    expect(reprocessBlobImage).not.toHaveBeenCalled();
    expect(res).toEqual({ ok: true, resources: input, created: [], staging: [] });
  });

  it("curăță și o imagine veche, salvată înainte de fix (Greptile P1)", async () => {
    getBlobFileReferences.mockResolvedValue([{ url: staging("old.jpg") }]);
    const res = await reprocessNewImageResources(
      [{ type: "IMAGE", url: staging("old.jpg") }],
      USER,
    );
    expect(res).toEqual({
      ok: true,
      resources: [{ type: "IMAGE", url: clean("old.jpg") }],
      created: [clean("old.jpg")],
      staging: [staging("old.jpg")],
    });
  });

  it("o imagine veche care nu se poate citi rămâne neschimbată, fără să blocheze salvarea", async () => {
    getBlobFileReferences.mockResolvedValue([{ url: staging("old.jpg") }]);
    reprocessBlobImage.mockResolvedValueOnce({ ok: false });
    const input = [{ type: "IMAGE" as const, url: staging("old.jpg") }];
    const res = await reprocessNewImageResources(input, USER);
    expect(res).toEqual({ ok: true, resources: input, created: [], staging: [] });
  });

  it("la o imagine invalidă întoarce eroare și șterge copiile deja create", async () => {
    reprocessBlobImage
      .mockResolvedValueOnce({ ok: true, url: clean("a.jpg") })
      .mockResolvedValueOnce({ ok: false });
    const res = await reprocessNewImageResources(
      [
        { type: "IMAGE", url: staging("a.jpg") },
        { type: "IMAGE", url: staging("bad.jpg") },
      ],
      USER,
    );
    expect(res).toEqual({ ok: false });
    expect(deleteBlobs).toHaveBeenCalledWith([clean("a.jpg")]);
  });

  it("nu atinge URL-uri IMAGE ale altui user (le validează serviciul de detaliu)", async () => {
    const foreign = "https://s.private.blob.vercel-storage.com/u/altcineva/resources/x.jpg";
    const res = await reprocessNewImageResources([{ type: "IMAGE", url: foreign }], USER);
    expect(reprocessBlobImage).not.toHaveBeenCalled();
    expect(getBlobFileReferences).not.toHaveBeenCalled();
    expect(res.ok && res.resources[0].url).toBe(foreign);
  });

  // Vercel Security Review detalia/1: un membru scos din proiect nu poate obține o copie a unei imagini
  // private dintr-un detaliu de proiect trimițând-o ca resursă.
  it("fără acces curent la imagine nu copiază nimic și refuză salvarea", async () => {
    canUseBlobUrls.mockResolvedValue(false);
    getBlobFileReferences.mockResolvedValue([{ url: staging("proiect.jpg") }]);
    const res = await reprocessNewImageResources(
      [{ type: "IMAGE", url: staging("proiect.jpg") }],
      USER,
    );
    expect(canUseBlobUrls).toHaveBeenCalledWith([staging("proiect.jpg")], USER);
    expect(reprocessBlobImage).not.toHaveBeenCalled();
    expect(res).toEqual({ ok: false });
  });
});
