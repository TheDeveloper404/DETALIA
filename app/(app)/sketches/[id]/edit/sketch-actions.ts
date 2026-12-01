"use server";

import { redirect } from "next/navigation";

import { auth } from "@/lib/auth";
import { checkLimit, limiters } from "@/lib/rate-limit";
import { captureServerEvent, flushPostHogEvents } from "@/lib/posthog-server";
import { requireActiveUserId } from "@/lib/require-active-user";
import { isUsersBlobUrl } from "@/lib/blob-url";
import { reprocessBlobImage } from "@/lib/image-processing";
import { deleteBlobs } from "@/lib/storage";
import { publish, saveStrokes } from "@/server/services/sketchService";

export type SketchActionResult = { ok: boolean; error?: string };

const ERROR_MESSAGES: Record<string, string> = {
  SKETCH_NOT_FOUND: "Schița nu mai există.",
  DETAIL_NOT_FOUND: "Detaliul nu mai există.",
  FORBIDDEN: "Nu ai acces la această schiță.",
  INVALID_STATE: "Schița a fost deja publicată.",
  EMPTY_STROKES: "Desenează ceva înainte de a trimite.",
  INVALID_STROKES: "Desenul nu a putut fi salvat.",
  NOTE_TOO_LONG: "Explicația e prea lungă.",
  NO_ROLE: "Ai nevoie de un rol declarat.",
  ANNOTATION_LIMIT: "Ai deja numărul maxim de adnotări pe acest detaliu. Șterge una ca să adaugi alta.",
  RATE_LIMITED: "Prea multe trimiteri. Așteaptă un moment.",
  INVALID_THUMBNAIL: "Thumbnail-ul nu a putut fi salvat.",
};

function parseStrokes(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Salvează ciorna (autorul, doar cât e DRAFT). Nu redirecționează.
// SEC-04 — EXCEPȚIE DELIBERATĂ: autosave e hot-path (apelat la câteva secunde în editor), un SELECT de
// status per apel ar costa degeaba; ciorna e PRIVATĂ, iar singura ieșire publică (publish) e gardată
// cu requireActiveUserId. Rămâne pe auth() (sesiune), nu pe status proaspăt.
export async function saveStrokesAction(
  sketchId: string,
  strokesJson: string,
  note?: string,
): Promise<SketchActionResult> {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");

  // SEC-01: salvarea scrie în DB la fiecare apel (poate fi declanșată des din editor) → limită per user.
  if (!(await checkLimit(limiters.mutation, session.user.id)).ok) {
    return { ok: false, error: ERROR_MESSAGES.RATE_LIMITED };
  }

  const res = await saveStrokes({
    sketchId,
    authorId: session.user.id,
    strokes: parseStrokes(strokesJson),
    note,
  });
  if (!res.ok) return { ok: false, error: ERROR_MESSAGES[res.error] ?? "Nu am putut salva." };
  return { ok: true };
}

// Esecurile de publicare ajung in PostHog cu un cod (`reason`), ca sa le putem deosebi de lipsa de
// activitate. Fara continut din desen sau date personale.
async function capturePublishFailed(userId: string, sketchId: string, detailId: string, reason: string) {
  captureServerEvent(userId, "sketch_publish_failed", { sketch_id: sketchId, detail_id: detailId, reason });
  await flushPostHogEvents();
}

// Publica schita + thumbnail incarcat direct, fara bytes de imagine in Server Action.
export async function sendSketchAction(formData: FormData): Promise<SketchActionResult> {
  // SEC-04: re-check status proaspăt din DB (sesiune JWT stale) — cont suspendat nu poate publica schițe.
  const userId = await requireActiveUserId();

  const sketchId = String(formData.get("sketchId") ?? "");
  const detailId = String(formData.get("detailId") ?? "");

  // SEC-01: publicarea declanșează scrieri DB + email către autorul-mamă → limită per user.
  if (!(await checkLimit(limiters.mutation, userId)).ok) {
    await capturePublishFailed(userId, sketchId, detailId, "RATE_LIMITED");
    return { ok: false, error: ERROR_MESSAGES.RATE_LIMITED };
  }

  const strokes = parseStrokes(String(formData.get("strokes") ?? ""));
  const note = formData.get("note");

  let thumbnailUrl: string | null = null;
  const rawThumbnailUrl = String(formData.get("thumbnailUrl") ?? "");
  if (rawThumbnailUrl) {
    // Doar upload-uri temporare ale userului; transformarea sterge sursa, niciodata un thumbnail final.
    if (!isUsersBlobUrl(rawThumbnailUrl, userId) ||
        !new URL(rawThumbnailUrl).pathname.startsWith(`/u/${userId}/sketches/uploads/`)) {
      await capturePublishFailed(userId, sketchId, detailId, "INVALID_THUMBNAIL");
      return { ok: false, error: "Thumbnail-ul nu a putut fi salvat." };
    }
    // Thumbnail-ul e auxiliar: daca reprocesarea esueaza, schita se publica fara el.
    const upload = await reprocessBlobImage(rawThumbnailUrl, "sketches", userId);
    if (upload.ok) thumbnailUrl = upload.url;
  }

  const res = await publish({
    sketchId,
    authorId: userId,
    strokes,
    note: note === null ? undefined : String(note),
    thumbnailUrl,
  });
  if (!res.ok) {
    // Thumbnail-ul s-a urcat ÎNAINTE de verificările din publish (autor/stare/strokes) — dacă publicarea
    // a picat, îl ștergem, altfel rămâne blob orfan (risipă de storage la fiecare eșec).
    if (thumbnailUrl) await deleteBlobs([thumbnailUrl]);
    await capturePublishFailed(userId, sketchId, detailId, res.error);
    if (res.error === "NO_ROLE") redirect("/onboarding");
    return { ok: false, error: ERROR_MESSAGES[res.error] ?? "Nu am putut publica." };
  }

  captureServerEvent(userId, "sketch_published", {
    sketch_id: sketchId,
    detail_id: detailId,
    has_thumbnail: !!thumbnailUrl,
  });
  await flushPostHogEvents();

  redirect(`/details/${detailId}`);
}
