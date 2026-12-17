// Hostname-ul public al store-ului NOSTRU de Vercel Blob. Fără importuri: îl folosește și `next.config.ts`.
// Token `vercel_blob_rw_<STOREID>_<secret>` → `<storeid>.public.blob.vercel-storage.com`.
// `null` = nici token, nici BLOB_STORE_ID (dev local fără Blob) → apelantul decide fallback-ul.
export function ownPublicBlobHost(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const fromToken = env.BLOB_READ_WRITE_TOKEN?.match(/^vercel_blob_rw_([A-Za-z0-9]+)_/)?.[1];
  const storeId = fromToken ?? env.BLOB_STORE_ID;
  if (!storeId) return null;
  return `${storeId.replace(/^store_/, "").toLowerCase()}.public.blob.vercel-storage.com`;
}
