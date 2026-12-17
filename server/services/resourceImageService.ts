import { isUsersBlobUrl } from "@/lib/blob-url";
import { reprocessBlobImage } from "@/lib/image-processing";
import { deleteBlobs } from "@/lib/storage";
import type { DetailResourceInput } from "@/server/domain/detail";
import { getBlobFileReferences } from "@/server/repos/blobFilesRepo";
import { canUseBlobUrls } from "@/server/services/blobFileService";

// Copiile curate stau în folderul lor: calea spune dacă o imagine a trecut deja prin sharp.
export const CLEAN_RESOURCE_FOLDER = "resources-clean";

export type ReprocessResourcesResult =
  | { ok: true; resources: DetailResourceInput[]; created: string[]; staging: string[] }
  | { ok: false };

// SEC-02 extins la resursele IMAGE: urcate brut din browser, păstrau EXIF/GPS. Orice imagine a userului
// care nu e încă în `resources-clean` se reprocesează — și upload-urile noi, și cele salvate înainte de
// 2026-12-17 (curățate la prima editare). O imagine veche care nu se poate citi rămâne neschimbată, ca
// editarea detaliului să nu se blocheze; un upload nou invalid oprește salvarea.
// `created` = copiile curate (de șters de apelant dacă salvarea pică); `staging` = originalele (de șters
// cu `deleteStagingBlobs` după salvare — care păstrează orice fișier încă referit).
export async function reprocessNewImageResources(
  resources: DetailResourceInput[],
  userId: string,
): Promise<ReprocessResourcesResult> {
  const cleanPrefix = `/u/${userId}/${CLEAN_RESOURCE_FOLDER}/`;
  const candidates = resources
    .filter(
      (r) =>
        r.type === "IMAGE" &&
        !!r.url &&
        isUsersBlobUrl(r.url, userId) &&
        !new URL(r.url).pathname.startsWith(cleanPrefix),
    )
    .map((r) => r.url as string);
  if (!candidates.length) return { ok: true, resources, created: [], staging: [] };
  // Accesul curent se verifică ÎNAINTE de copiere: altfel un membru scos din proiect ar putea obține o
  // copie curată (deci nereferită, acceptată mai departe) a unei imagini private din detaliul proiectului.
  if (!(await canUseBlobUrls(candidates, userId))) return { ok: false };

  const saved = new Set((await getBlobFileReferences(candidates)).map((ref) => ref.url));
  const pending = new Set(candidates);

  const created: string[] = [];
  const staging: string[] = [];
  const out: DetailResourceInput[] = [];
  for (const resource of resources) {
    if (resource.type !== "IMAGE" || !resource.url || !pending.has(resource.url)) {
      out.push(resource);
      continue;
    }
    const processed = await reprocessBlobImage(resource.url, CLEAN_RESOURCE_FOLDER, userId, {
      preserveOriginal: true,
    });
    if (!processed.ok) {
      if (saved.has(resource.url)) {
        out.push(resource);
        continue;
      }
      await deleteBlobs(created);
      return { ok: false };
    }
    created.push(processed.url);
    staging.push(resource.url);
    out.push({ ...resource, url: processed.url });
  }
  return { ok: true, resources: out, created, staging };
}
