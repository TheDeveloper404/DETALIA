ALTER TABLE "comment_likes" ADD COLUMN "hidden_after_release" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Backfill (rulat manual pe preview/dev si production, 2026-12-17): voturile membrilor proiectului pe
-- comentariile detaliilor eliberate inainte de aceasta migratie. Autorul detaliului si vizitatorii raman.
UPDATE "comment_likes" cl SET "hidden_after_release" = true
FROM "comments" c, "details" d
WHERE c."id" = cl."comment_id" AND d."released_from_project_id" IS NOT NULL
  AND ((c."target_type" = 'DETAIL' AND c."target_id" = d."id")
    OR (c."target_type" = 'SKETCH' AND c."target_id" IN (SELECT s."id" FROM "sketches" s WHERE s."detail_id" = d."id")))
  AND cl."user_id" <> d."author_id" AND cl."hidden_after_release" = false
  AND (EXISTS (SELECT 1 FROM "project_members" pm WHERE pm."project_id" = d."released_from_project_id" AND pm."user_id" = cl."user_id")
    OR EXISTS (SELECT 1 FROM "projects" p WHERE p."id" = d."released_from_project_id" AND p."owner_id" = cl."user_id"));
