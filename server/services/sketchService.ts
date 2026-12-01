// Service Schiță — state machine + authz (CRITICAL). Enforce pe SERVER (simplificat 2026-06-30):
//  - Doar AUTORUL schiței editează/publică; ștergerea o poate face autorul schiței SAU autorul detaliului-mamă.
//  - DRAFT ─publish→ PUBLISHED (direct, fără coadă). Moderare post-publicare prin ștergere.
//  - Un singur autor pe foaie. Stroke-uri normalizate 0..1, validate.
//  - actorUserId vine ÎNTOTDEAUNA din sesiune (apelantul) — fără IDOR.

import { cache } from "react";

import { isUsersBlobUrl } from "@/lib/blob-url";
import { deleteBlobs } from "@/lib/storage";
import { isUuid } from "@/server/domain/ids";
import {
  canAddAnnotation,
  composeStackStrokes,
  isSelfAnnotation,
  resolveSketchDeletionMode,
  resolveStackLayers,
  SKETCH_STATUS,
  type Stroke,
  validateBaseSketchIds,
  validateSketchNote,
  validateStrokes,
} from "@/server/domain/sketch";
import { getDetailById } from "@/server/repos/detailsRepo";
import { getRoleByUserId } from "@/server/repos/rolesRepo";
import {
  getSketchById,
  getResumableDraft,
  getStrokesByIds,
  insertDraft,
  countAnnotationsByDetail,
  deleteDraftByAuthor,
  deleteSketchCascade,
  filterPublishedSketchIds,
  finalizeStackBases,
  getPublicSketchTeaser,
  markAuthorRemoved,
  listAnnotationsByDetail,
  listDraftsByAuthor,
  listPublishedByDetail,
  publishFromDraft,
  updateStrokes,
} from "@/server/repos/sketchesRepo";
import { snapshotFromRole } from "@/server/domain/validation";
import { getNotificationActor } from "@/server/repos/usersRepo";
import { notifySketchDeleted, notifySketchProposed } from "@/server/services/notificationService";
import { canAccessProjectDetail } from "@/server/services/projectService";
import { recordSketchDisapproval } from "@/server/services/validationService";

type SketchError =
  | "NO_ROLE"
  | "DETAIL_NOT_FOUND"
  | "SKETCH_NOT_FOUND"
  | "FORBIDDEN"
  | "INVALID_STATE"
  | "EMPTY_STROKES"
  | "INVALID_STROKES"
  | "NOTE_TOO_LONG"
  | "ANNOTATION_LIMIT"
  | "INVALID_STACK"
  | "STACK_TOO_DEEP"
  // Foaie intrată într-o dezbatere (alții au construit peste ea): nu mai poate fi ștearsă. Distinct de
  // FORBIDDEN — actorul ARE dreptul de moderare, dar regula stack-ului primează. UI-ul explică de ce.
  | "SKETCH_LOCKED"
  // Adnotare folosită ca fundal de schița altcuiva — la fel ca SKETCH_LOCKED, dar mesaj distinct
  // (adnotarea n-are „nume de autor" de retras, spre deosebire de o schiță normală).
  | "ANNOTATION_LOCKED"
  // thumbnailUrl-ul primit nu e în namespace-ul autorului (SEC-N05) — nu se persistă.
  | "INVALID_THUMBNAIL";

export type SketchResult<T = undefined> =
  | (T extends undefined ? { ok: true } : { ok: true; value: T })
  | { ok: false; error: SketchError };

// Creează o foaie nouă (DRAFT) peste un detaliu. Se ajunge din „Schițează" (contribuție
// neutră) SAU din fereastra de Dezaprob → „fă o schiță" (`disapprovesParent: true` → la publicare se
// materializează automat o dezaprobare pe detaliul-mamă, vezi `publish`).
export async function createDraft(input: {
  detailId: string;
  authorId: string;
  disapprovesParent?: boolean;
  // Foile aprinse pe ecran în momentul apăsării — devin fundalul înghețat al noii schițe.
  baseSketchIds?: unknown;
  // INTERN, folosit DOAR de `createAnnotation()` — niciun apel public (server action) nu-l setează.
  // Vezi `isAnnotation` (db/schema.ts) și redefinirea din domain/sketch.ts (2026-08-11).
  isAnnotation?: boolean;
}): Promise<SketchResult<{ sketchId: string }>> {
  if (!isUuid(input.detailId)) return { ok: false, error: "DETAIL_NOT_FOUND" }; // SEC-11
  if (!(await getRoleByUserId(input.authorId))) return { ok: false, error: "NO_ROLE" };
  const detail = await getDetailById(input.detailId);
  if (!detail) return { ok: false, error: "DETAIL_NOT_FOUND" };
  // Proiecte (2026-08-09): non-membru „nu vede" detaliul deloc (anti-enumerare) — altfel ar putea
  // porni o schiță pe conținut din afara graniței de acces a proiectului.
  if (detail.projectId && !(await canAccessProjectDetail({ projectId: detail.projectId, userId: input.authorId }))) {
    return { ok: false, error: "DETAIL_NOT_FOUND" };
  }

  // Rețeta stack-ului vine din CLIENT → validată structural (domain), apoi confruntată cu DB-ul:
  // id-urile trebuie să fie schițe PUBLISHED de pe ACEST detaliu. Fără verificarea de apartenență,
  // cineva ar putea trimite id-uri de pe alt detaliu și randa conținut străin peste imaginea asta.
  const stackValidation = validateBaseSketchIds(input.baseSketchIds);
  if (!stackValidation.ok) return { ok: false, error: stackValidation.error };
  const baseSketchIds = stackValidation.value.length
    ? await filterPublishedSketchIds(input.detailId, stackValidation.value)
    : [];

  // Plafonul de adnotări se verifică DOAR pentru `isAnnotation` (nu mai e derivat din identitatea
  // autorului, 2026-08-11 — vezi domain/sketch.ts). Un desen normal al autorului pe propriul detaliu,
  // prin „Schițează peste", NU mai e limitat și NU mai pornește forțat de la detaliul gol.
  if (input.isAnnotation) {
    const count = await countAnnotationsByDetail(input.detailId);
    if (!canAddAnnotation(count)) return { ok: false, error: "ANNOTATION_LIMIT" };
  } else {
    const existing = await getResumableDraft({
      detailId: input.detailId,
      authorId: input.authorId,
      disapprovesParent: input.disapprovesParent ?? false,
      baseSketchIds,
    });
    if (existing) return { ok: true, value: { sketchId: existing.id } };
  }

  const sketch = await insertDraft({
    detailId: input.detailId,
    authorId: input.authorId,
    strokesJson: null,
    disapprovesParent: input.disapprovesParent ?? false,
    // ADNOTAREA pornește MEREU de la detaliul gol: e nota autorului pe imaginea LUI, nu un răspuns
    // într-o dezbatere.
    baseSketchIds: input.isAnnotation ? [] : baseSketchIds,
    isAnnotation: input.isAnnotation ?? false,
  });
  return { ok: true, value: { sketchId: sketch.id } };
}

// Salvează stroke-urile (autosave) — doar autorul, doar cât e DRAFT. `note` opțional (undefined = nu se
// atinge) — explicația autorului, SEPARATĂ de desen (2026-07-16).
export async function saveStrokes(input: {
  sketchId: string;
  authorId: string;
  strokes: unknown;
  note?: unknown;
}): Promise<SketchResult> {
  if (!isUuid(input.sketchId)) return { ok: false, error: "SKETCH_NOT_FOUND" }; // SEC-11
  const sketch = await getSketchById(input.sketchId);
  if (!sketch) return { ok: false, error: "SKETCH_NOT_FOUND" };
  if (sketch.authorId !== input.authorId) return { ok: false, error: "FORBIDDEN" };
  if (sketch.status !== SKETCH_STATUS.DRAFT) return { ok: false, error: "INVALID_STATE" };

  const validation = validateStrokes(input.strokes);
  if (!validation.ok) {
    return { ok: false, error: validation.error === "EMPTY" ? "EMPTY_STROKES" : "INVALID_STROKES" };
  }
  let note: string | null | undefined;
  if (input.note !== undefined) {
    const noteValidation = validateSketchNote(input.note);
    if (!noteValidation.ok) return { ok: false, error: "NOTE_TOO_LONG" };
    note = noteValidation.value;
  }
  await updateStrokes(input.sketchId, validation.value, note);
  return { ok: true };
}

// PUBLISH: DRAFT → PUBLISHED (autor schiță). Intră DIRECT în teanc (fără coadă de acceptare). Notifică
// autorul detaliului-mamă (in-app + email). thumbnailUrl = PNG randat client-side (schița peste imaginea-mamă
// slabă), pt liste/hover. Dacă schița a pornit din „Dezaprob → fă schiță" (`disapprovesParent`), la publicare
// se materializează automat o dezaprobare pe detaliul-mamă (poziție + comentariu-justificare).
export async function publish(input: {
  sketchId: string;
  authorId: string;
  strokes?: unknown;
  note?: unknown;
  thumbnailUrl?: string | null;
}): Promise<SketchResult> {
  if (!isUuid(input.sketchId)) return { ok: false, error: "SKETCH_NOT_FOUND" }; // SEC-11
  const sketch = await getSketchById(input.sketchId);
  if (!sketch) return { ok: false, error: "SKETCH_NOT_FOUND" };
  if (sketch.authorId !== input.authorId) return { ok: false, error: "FORBIDDEN" };
  if (sketch.status !== SKETCH_STATUS.DRAFT) return { ok: false, error: "INVALID_STATE" };
  // SEC-N05 (audit 2026-12-01): ownership-ul thumbnail-ului se verifică AICI, lângă sink-ul
  // publishFromDraft — nu doar în action. Un URL al altui user persistat pe schiță ar fi șters
  // împreună cu ea (clasa SEC-N01). Action-ul trimite deja un thumbnail reprocesat în namespace-ul lui.
  if (input.thumbnailUrl && !isUsersBlobUrl(input.thumbnailUrl, input.authorId)) {
    return { ok: false, error: "INVALID_THUMBNAIL" };
  }

  let note: string | null | undefined;
  if (input.note !== undefined) {
    const noteValidation = validateSketchNote(input.note);
    if (!noteValidation.ok) return { ok: false, error: "NOTE_TOO_LONG" };
    note = noteValidation.value;
  }

  // Stroke-urile pot veni odată cu PUBLISH (salvare finală) sau să fie deja persistate.
  let strokes = sketch.strokesJson as Stroke[] | null;
  if (input.strokes !== undefined) {
    const validation = validateStrokes(input.strokes);
    if (!validation.ok) {
      return { ok: false, error: validation.error === "EMPTY" ? "EMPTY_STROKES" : "INVALID_STROKES" };
    }
    strokes = validation.value;
    await updateStrokes(input.sketchId, strokes, note);
  } else if (note !== undefined && strokes) {
    await updateStrokes(input.sketchId, strokes, note);
  }
  if (!strokes || strokes.length === 0) return { ok: false, error: "EMPTY_STROKES" };

  const detail = await getDetailById(sketch.detailId);
  if (!detail) return { ok: false, error: "DETAIL_NOT_FOUND" };
  // Proiecte (2026-08-09, gol găsit la /code-review): autorul putea fi eliminat din proiect ÎNTRE
  // createDraft (gardat) și publish — draftul rămas i-ar fi permis să injecteze conținut PUBLICAT
  // într-un proiect din care nu mai face parte. Re-verificăm la fiecare tranziție DRAFT→PUBLISHED.
  if (
    detail.projectId &&
    !(await canAccessProjectDetail({ projectId: detail.projectId, userId: input.authorId }))
  ) {
    return { ok: false, error: "DETAIL_NOT_FOUND" };
  }

  // PLAFONUL de adnotări — impus pe server, ÎNAINTE de tranziție, DOAR pentru draftul creat prin
  // `createAnnotation()` (`sketch.isAnnotation`, 2026-08-11 — nu mai e derivat din identitatea autorului:
  // un desen normal ulterior al autorului pe propriul detaliu nu e limitat). Draftul curent e încă DRAFT,
  // deci nu se numără pe el însuși. Cursă acceptată conștient: două publicări simultane ale ACELUIAȘI
  // draft de adnotare pot trece amândouă de check — fără consecință distructivă, remediul (blocare la
  // nivel de rând) nu justifică complexitatea. Ștergerea rămâne oricând la îndemâna autorului.
  if (sketch.isAnnotation) {
    const count = await countAnnotationsByDetail(sketch.detailId);
    if (!canAddAnnotation(count)) return { ok: false, error: "ANNOTATION_LIMIT" };
  }

  // Tranziție atomică DRAFT → PUBLISHED (guard pe status + autor). Două PUBLISH concurente: doar primul prinde
  // rândul → doar el notifică / materializează. Al doilea iese cu INVALID_STATE, fără efecte duble.
  const authorRole = await getRoleByUserId(sketch.authorId);
  const transitioned = await publishFromDraft(input.sketchId, input.authorId, {
    thumbnailUrl: input.thumbnailUrl ?? null,
    publishedAt: new Date(),
    roleSnapshot: authorRole ? snapshotFromRole(authorRole) : null,
  });
  if (!transitioned) return { ok: false, error: "INVALID_STATE" };

  // STACK: foile pe care s-a construit devin BLOCATE acum — din acest moment intră într-o dezbatere
  // și nu mai pot dispărea complet de sub desenul de deasupra.
  //
  // Între apăsarea „Schițează peste" (când s-a înghețat rețeta) și publicare pot trece ore, iar o foaie
  // din fundal poate fi ștearsă între timp — încă nu era blocată, deci ștergerea era permisă. Reverificăm
  // ACUM ce mai există și curățăm rețeta, ca schița publicată să nu rămână cu referințe moarte pe care
  // randarea le-ar sări tăcut. Se face DUPĂ tranziția atomică: dacă publicarea eșuează, n-am blocat
  // degeaba foile altcuiva.
  const declaredBases = (sketch.baseSketchIds as string[] | null) ?? [];
  if (declaredBases.length > 0) {
    const aliveBases = await filterPublishedSketchIds(sketch.detailId, declaredBases);
    // Rescrierea rețetei + blocarea foilor rămase, ATOMIC (fix 2026-08-11) — vezi `finalizeStackBases`.
    await finalizeStackBases(sketch.id, aliveBases, new Date());
  }

  // Dezaprobare-prin-schiță: acum (la publicare) materializăm poziția + justificarea pe detaliul-mamă.
  // Dacă userul abandonase editorul, nu se ajungea aici → nicio dezaprobare „mută".
  if (sketch.disapprovesParent) {
    await recordSketchDisapproval({ userId: sketch.authorId, detailId: sketch.detailId });
  }

  // ADNOTARE (autorul pe propriul detaliu) → nimeni de anunțat: destinatarul ar fi chiar el. Notificarea
  // are sens doar la o contribuție PRIMITĂ de la altcineva. Vezi `isSelfAnnotation` (domain/sketch.ts).
  //
  // Proiecte (gol găsit la /code-review, 2026-08-09): destinatarul e `detail.ownerId`, NU cel verificat
  // mai sus (publisher-ul schiței) — dacă owner-ul detaliului a fost între timp eliminat din proiect,
  // notificarea (email + clopoțel persistat) i-ar scurge titlul unui detaliu la care nu mai are acces.
  // Notificarea este auxiliară: schița este deja publicată. Dezaprobarea obligatorie de mai sus
  // rămâne în afara acestui catch, ca o eroare de business să nu fie ascunsă.
  try {
    const recipients = new Set<string>();
    if (!detail.isAnonymized && !isSelfAnnotation({ sketchAuthorId: sketch.authorId, detailAuthorId: detail.ownerId })) recipients.add(detail.ownerId);
    // Ultimul ID din reteta initiala este parintele direct; nu promovam un stramos daca a disparut.
    const directBaseId = declaredBases.at(-1);
    const directBase = directBaseId ? await getSketchById(directBaseId) : null;
    if (directBase && directBase.detailId === detail.id && directBase.status === "PUBLISHED"
      && !directBase.hiddenAfterRelease && !directBase.authorRemoved && directBase.authorId !== sketch.authorId) recipients.add(directBase.authorId);
    if (recipients.size > 0 && !sketch.isAnnotation) {
      const author = await getNotificationActor(sketch.authorId);
      for (const recipientUserId of recipients) {
        if (detail.projectId && !await canAccessProjectDetail({ projectId: detail.projectId, userId: recipientUserId })) continue;
        await notifySketchProposed({
          recipientUserId,
          sketchId: sketch.id,
          detailId: sketch.detailId,
          detailTitle: detail.title,
          sketchAuthorName: author?.name ?? null,
          sketchAuthorRole: author?.roleMain ?? null,
          sketchAuthorSubRole: author?.subRole ?? null,
          sketchAuthorVerified: author?.verification === "VERIFIED",
        });
      }
    }
  } catch {
    console.error("[sketchService] notificare eșuată (non-fatal)", {
      sketchId: sketch.id,
      detailId: sketch.detailId,
    });
  }
  return { ok: true };
}

// ȘTERGE o schiță (moderare post-publicare). Permis dacă actorul e AUTORUL schiței (orice status al ei)
// SAU AUTORUL detaliului-mamă (moderare pe detaliul lui). Cascadă: validări + comentarii pe schiță + blob.
// Notifică autorul schiței doar dacă a șters-o altcineva (autorul-mamă).
export async function deleteSketch(input: {
  sketchId: string;
  actorUserId: string;
}): Promise<SketchResult> {
  if (!isUuid(input.sketchId)) return { ok: false, error: "SKETCH_NOT_FOUND" }; // SEC-11
  const sketch = await getSketchById(input.sketchId);
  if (!sketch) return { ok: false, error: "SKETCH_NOT_FOUND" };

  const detail = await getDetailById(sketch.detailId);

  // SEC-02 (audit 2026-08-22): gol în clasa SEC-009 — un actor eliminat din proiect nu mai are voie
  // să scrie pe conținutul rămas acolo, la fel ca la publish()/updateDetail()/deleteDetail(). Fără
  // gardă aici, un ex-membru putea șterge propria schiță publicată în proiect după ce a fost eliminat
  // (avea încă `sketchId`-ul din istoric/notificări, chiar dacă pagina detaliului îl blochează).
  if (
    detail?.projectId &&
    !(await canAccessProjectDetail({ projectId: detail.projectId, userId: input.actorUserId }))
  ) {
    return { ok: false, error: "SKETCH_NOT_FOUND" };
  }

  const isSketchAuthor = sketch.authorId === input.actorUserId;
  // `ownerId` (proprietarul real), NU `authorId` (mascat de anonimizare, poate fi null) — altfel
  // autorul unui detaliu retras pierde dreptul de moderare pe propriile schițe.
  const isDetailAuthor = detail?.ownerId === input.actorUserId;

  // STACK, Faza B: o foaie pe care alții au construit nu mai dispare complet. Regula (și cine ce poate
  // face pe ea) e pură și trăiește în domain — vezi `resolveSketchDeletionMode`.
  const mode = resolveSketchDeletionMode({
    lockedAt: sketch.lockedAt,
    isSketchAuthor,
    isDetailAuthor,
  });
  if (mode === "FORBIDDEN") {
    // Două cauze distincte, două erori distincte: un străin nu are ce căuta aici (FORBIDDEN), iar
    // moderatorul unei foi blocate primește un refuz EXPLICABIL în UI, nu unul de permisiuni.
    return {
      ok: false,
      error: !isSketchAuthor && !isDetailAuthor ? "FORBIDDEN" : "SKETCH_LOCKED",
    };
  }

  if (mode === "PARTIAL") {
    // O adnotare NU are concept de „identitate retrasă" vizibil — nu arată niciodată un nume de autor
    // separat, spre deosebire de o schiță normală (unde tab-ul trece la „Autor retras"). Retragerea
    // parțială n-ar schimba nimic pe ecran: `listAnnotationsByDetail` nici nu citește `authorRemoved`.
    // Fără gardă, userul apasă „Șterge", primește „succes" de la server și nu vede nicio schimbare —
    // bug real găsit 2026-08-16 (rând orfan în producție: adnotare `PUBLISHED`, `authorRemoved=true`,
    // vizual neschimbată). Tratăm explicit ca blocată, la fel ca refuzul unei schițe normale blocate.
    if (sketch.isAnnotation) {
      return { ok: false, error: "ANNOTATION_LOCKED" };
    }
    // Nu se șterge nimic: nici rândul, nici thumbnail-ul, nici validările/comentariile de pe foaie.
    // Pozițiile altora rămân valide — desenul pe care s-au pronunțat e încă acolo, doar semnătura nu.
    await markAuthorRemoved(input.sketchId);
    return { ok: true };
  }

  const thumbnailUrl = await deleteSketchCascade(input.sketchId);
  await deleteBlobs([thumbnailUrl]);

  // Autorul-mamă a șters schița altui user → îl anunțăm. Dacă autorul și-a șters propria schiță, fără notificare.
  //
  // Proiecte (2026-08-09): destinatarul e `sketch.authorId`, NU actorul verificat mai sus — aceeași
  // gardă ca la notifySketchProposed/notifySupplierOffered. Autorul schiței poate fi între timp eliminat
  // din proiect; fără verificare, notificarea (email + clopoțel persistat) i-ar scurge titlul unui
  // detaliu la care nu mai are acces.
  const recipientHasAccess =
    !detail?.projectId ||
    (await canAccessProjectDetail({ projectId: detail.projectId, userId: sketch.authorId }));
  if (isDetailAuthor && !isSketchAuthor && detail && recipientHasAccess) {
    await notifySketchDeleted({
      recipientUserId: sketch.authorId,
      detailId: sketch.detailId,
      detailTitle: detail.title,
    });
  }
  return { ok: true };
}

// ADNOTAREA autorului, creată ÎNTR-UN PAS la publicarea detaliului (fără ciornă intermediară vizibilă):
// autorul a desenat peste propria imagine în formular, deci intenția e deja finală. Compune fluxul
// existent (createDraft → publish) ca să moștenească TOATE gardurile lui — nu le duplicăm.
//
// Authz (server, fără IDOR): doar AUTORUL detaliului poate adnota acel detaliu. Un `detailId` străin →
// FORBIDDEN, nu creăm nimic.
export async function createAnnotation(input: {
  detailId: string;
  authorId: string;
  strokes: unknown;
  // Explicația în cuvinte, opțională (2026-08-02) — validată în `publish` prin `validateSketchNote`.
  note?: unknown;
}): Promise<SketchResult<{ sketchId: string }>> {
  if (!isUuid(input.detailId)) return { ok: false, error: "DETAIL_NOT_FOUND" }; // SEC-11

  // Validăm stroke-urile ÎNAINTE de a insera ceva: altfel un payload invalid ar lăsa în urmă o ciornă
  // goală, orfană, vizibilă userului în „Ciornele mele" pentru un pas pe care nu l-a început niciodată.
  const validation = validateStrokes(input.strokes);
  if (!validation.ok) {
    return { ok: false, error: validation.error === "EMPTY" ? "EMPTY_STROKES" : "INVALID_STROKES" };
  }

  const detail = await getDetailById(input.detailId);
  if (!detail) return { ok: false, error: "DETAIL_NOT_FOUND" };
  if (!isSelfAnnotation({ sketchAuthorId: input.authorId, detailAuthorId: detail.ownerId })) {
    return { ok: false, error: "FORBIDDEN" };
  }

  const created = await createDraft({
    detailId: input.detailId,
    authorId: input.authorId,
    isAnnotation: true,
  });
  if (!created.ok) return created;

  // Fără thumbnail: adnotarea nu apare în liste/teanc/teaser public (singurii consumatori de
  // `thumbnailUrl`) → n-am randa un PNG pe care nu-l vede nimeni.
  const published = await publish({
    sketchId: created.value.sketchId,
    authorId: input.authorId,
    strokes: validation.value,
    note: input.note,
  });
  if (!published.ok) return published;
  return { ok: true, value: { sketchId: created.value.sketchId } };
}

// Editează adnotarea EXISTENTĂ (din pagina de Editare detaliu) — singura schiță care rămâne editabilă
// după publicare: e parte din datele detaliului (ca titlu/descriere), nu o contribuție imuabilă într-o
// dezbatere. Nu creează un rând nou — înlocuiește desenul/nota PE LOC (2026-08-11, decizie de produs:
// se editează la fel ca nume/descriere/date tehnice, nu doar prin ștergere + redesenare).
export async function updateAnnotation(input: {
  detailId: string;
  sketchId: string;
  authorId: string;
  strokes: unknown;
  note?: unknown;
}): Promise<SketchResult> {
  if (!isUuid(input.sketchId)) return { ok: false, error: "SKETCH_NOT_FOUND" }; // SEC-11
  const sketch = await getSketchById(input.sketchId);
  if (!sketch) return { ok: false, error: "SKETCH_NOT_FOUND" };
  if (sketch.authorId !== input.authorId) return { ok: false, error: "FORBIDDEN" };
  // `annotationSketchId` vine dintr-un câmp ascuns, client-controlat (formularul de Editare detaliu) —
  // fără verificarea asta, un autor cu MAI MULTE detalii ar putea trimite id-ul adnotării de pe alt
  // detaliu al lui și i-ar suprascrie silențios desenul cu cel de aici (găsit la /code-review, 2026-08-11).
  if (sketch.detailId !== input.detailId) return { ok: false, error: "FORBIDDEN" };
  // Doar rândul de adnotare e editabil așa — o schiță normală rămâne imuabilă după publicare.
  if (!sketch.isAnnotation) return { ok: false, error: "FORBIDDEN" };
  if (sketch.status !== SKETCH_STATUS.PUBLISHED) return { ok: false, error: "INVALID_STATE" };

  // SEC-02 (audit 2026-08-22): gol în clasa SEC-009 — un autor eliminat din proiect nu mai are voie să
  // rescrie adnotarea rămasă acolo, la fel ca la publish()/deleteSketch()/updateDetail().
  const detail = await getDetailById(sketch.detailId);
  if (
    detail?.projectId &&
    !(await canAccessProjectDetail({ projectId: detail.projectId, userId: input.authorId }))
  ) {
    return { ok: false, error: "SKETCH_NOT_FOUND" };
  }

  const validation = validateStrokes(input.strokes);
  if (!validation.ok) {
    return { ok: false, error: validation.error === "EMPTY" ? "EMPTY_STROKES" : "INVALID_STROKES" };
  }
  let note: string | null | undefined;
  if (input.note !== undefined) {
    const noteValidation = validateSketchNote(input.note);
    if (!noteValidation.ok) return { ok: false, error: "NOTE_TOO_LONG" };
    note = noteValidation.value;
  }
  await updateStrokes(input.sketchId, validation.value, note);
  return { ok: true };
}

// ── Citiri ──────────────────────────────────────────────────────────────────

// Teancul public = schițele PUBLISHED ale ALTOR useri (model fork/PR). Adnotarea autorului pe propriul
// detaliu e exclusă de repo — se citește separat cu `getAnnotation`.
export function getTeanc(detailId: string) {
  if (!isUuid(detailId)) return Promise.resolve([]); // SEC-11
  return listPublishedByDetail(detailId);
}

// Export doar cu foile capturate, in ordinea vizibila. Accesul la detaliu se verifica INAINTE.
// 20 fundaluri + foaia activa sunt valide la randare, exact ca in workspace.
export async function getPrintStack(detailId: string, visibleIds: unknown, activeSketchId?: string) {
  if (!isUuid(detailId) || (activeSketchId !== undefined && !isUuid(activeSketchId))) return null;
  if (visibleIds !== undefined && !Array.isArray(visibleIds)) return null;
  if (Array.isArray(visibleIds) && activeSketchId && !visibleIds.includes(activeSketchId)) return null;
  const requested = visibleIds === undefined ? null : validateBaseSketchIds(
    activeSketchId ? (visibleIds as unknown[]).filter((id) => id !== activeSketchId) : visibleIds,
  );
  if (requested && !requested.ok) return null;
  const [teanc, annotations] = await Promise.all([
    listPublishedByDetail(detailId),
    listAnnotationsByDetail(detailId),
  ]);
  const activeSketch = activeSketchId ? teanc.find((s) => s.id === activeSketchId) : null;
  if (activeSketchId && !activeSketch) return null;
  const bases = requested ?? validateBaseSketchIds(activeSketch?.baseSketchIds ?? []);
  if (!bases.ok) return null;
  const ids = activeSketchId ? [...bases.value, activeSketchId] : bases.value;
  const layers = resolveStackLayers(
    ids,
    new Map(teanc.map((s) => [s.id, s])),
    new Map(annotations.map((a) => [a.id, a])),
  );
  return { activeSketch: activeSketch ?? null, layers,
    printStrokes: composeStackStrokes(layers.map(({ layer }) => ({ strokes: layer.strokesJson as Stroke[] | null }))) };
}

// ADNOTĂRILE autorului peste propriul detaliu (0..MAX_ANNOTATIONS_PER_DETAIL, în ordinea desenării).
// Nu sunt taburi în teanc — se randează peste imaginea de bază, una câte una, la cererea cititorului.
// Vezi `isSelfAnnotation` (server/domain/sketch.ts) pentru semantică.
export function getAnnotations(detailId: string) {
  if (!isUuid(detailId)) return Promise.resolve([]); // SEC-11
  return listAnnotationsByDetail(detailId);
}

// Teaser PUBLIC (fără sesiune) — DOAR schițe PUBLISHED (repo-ul filtrează; o schiță ștearsă/DRAFT
// întoarce null, uniform, fără să distingem cauza — anti-enumerare, la fel ca restul platformei).
// React `cache()`: `generateMetadata` ȘI pagina /s/[id] îl cheamă cu același id pe același request (ca `getDetail`).
export const getPublicSketch = cache(async (sketchId: string) => {
  if (!isUuid(sketchId)) return null;
  return getPublicSketchTeaser(sketchId);
});

// Ciornele userului curent (DRAFT) — pentru pagina „Ciornele mele" (reluare oricând).
export function getMyDrafts(userId: string) {
  return listDraftsByAuthor(userId);
}

// Șterge o ciornă a userului curent (doar DRAFT, doar a lui). Întoarce dacă s-a șters ceva.
export function deleteDraft(input: { sketchId: string; authorId: string }): Promise<boolean> {
  if (!isUuid(input.sketchId)) return Promise.resolve(false); // SEC-11
  return deleteDraftByAuthor(input.sketchId, input.authorId);
}

// Schița pentru editare — doar autorul, doar DRAFT.
export async function getDraftForEdit(
  sketchId: string,
  authorId: string,
): Promise<
  SketchResult<{
    detailId: string;
    strokes: Stroke[];
    note: string | null;
    // Foile de fundal ÎNGHEȚATE la „Schițează peste" (baseSketchIds) — randate FIX, needitabile, sub
    // desenul propriu. Fără ele, autorul desenează orb, fără să vadă pe ce se construiește (bug găsit
    // 2026-08-11: `getDraftForEdit` întorcea doar strokes proprii, niciodată fundalul).
    backgroundStrokes: Stroke[];
  }>
> {
  if (!isUuid(sketchId)) return { ok: false, error: "SKETCH_NOT_FOUND" }; // SEC-11
  const sketch = await getSketchById(sketchId);
  if (!sketch) return { ok: false, error: "SKETCH_NOT_FOUND" };
  if (sketch.authorId !== authorId) return { ok: false, error: "FORBIDDEN" };
  if (sketch.status !== SKETCH_STATUS.DRAFT) return { ok: false, error: "INVALID_STATE" };
  const baseSketchIds = (sketch.baseSketchIds as string[] | null) ?? [];
  const baseLayers = baseSketchIds.length ? await getStrokesByIds(baseSketchIds) : [];
  return {
    ok: true,
    value: {
      detailId: sketch.detailId,
      strokes: (sketch.strokesJson as Stroke[] | null) ?? [],
      note: sketch.note,
      backgroundStrokes: composeStackStrokes(baseLayers),
    },
  };
}
