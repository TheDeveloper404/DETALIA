import { isUsersBlobUrl } from "@/lib/blob-url";
import { reprocessBlobImage } from "@/lib/image-processing";
import { deleteBlobs } from "@/lib/storage";
import type { DetailResourceInput } from "@/server/domain/detail";
import { getBlobFileReferences } from "@/server/repos/blobFilesRepo";

export type ReprocessResourcesResult =
  | { ok: true; resources: DetailResourceInput[]; created: string[]; staging: string[] }
  | { ok: false };

// SEC-02 extins la resursele IMAGE: urcate brut din browser, păstrau EXIF/GPS. Reprocesăm doar
// upload-urile NOI ale userului (nereferite încă în DB); cele deja salvate au fost tratate la salvarea lor.
// `created` = copiile curate (de șters de apelant dacă salvarea pică); `staging` = originalele (de șters
// cu `deleteStagingBlobs` după salvare).
export async function reprocessNewImageResources(
  resources: DetailResourceInput[],
  userId: string,
): Promise<ReprocessResourcesResult> {
  const candidates = resources
    .filter((r) => r.type === "IMAGE" && !!r.url && isUsersBlobUrl(r.url, userId))
    .map((r) => r.url as string);
  if (!candidates.length) return { ok: true, resources, created: [], staging: [] };

  const referenced = new Set((await getBlobFileReferences(candidates)).map((ref) => ref.url));
  const fresh = new Set(candidates.filter((url) => !referenced.has(url)));

  const created: string[] = [];
  const staging: string[] = [];
  const out: DetailResourceInput[] = [];
  for (const resource of resources) {
    if (resource.type !== "IMAGE" || !resource.url || !fresh.has(resource.url)) {
      out.push(resource);
      continue;
    }
    const processed = await reprocessBlobImage(resource.url, "resources", userId, {
      preserveOriginal: true,
    });
    if (!processed.ok) {
      await deleteBlobs(created);
      return { ok: false };
    }
    created.push(processed.url);
    staging.push(resource.url);
    out.push({ ...resource, url: processed.url });
  }
  return { ok: true, resources: out, created, staging };
}
