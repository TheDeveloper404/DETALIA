import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => {
  const { createTestDb } = await import("@/db/test-db");
  const test = await createTestDb();
  // PGlite nu are `batch` ca Neon HTTP: rulăm query-urile reale în ordine.
  Object.assign(test.db, {
    batch: async (queries: PromiseLike<unknown>[]) => {
      const results: unknown[] = [];
      for (const query of queries) results.push(await query);
      return results;
    },
  });
  return test;
});

const { db, client } = (await import("@/db")) as typeof import("@/db") & {
  client: { close: () => Promise<void> };
};
const { users, details, projects } = await import("@/db/schema");
const { insertComment, listCommentsForTarget, toggleCommentLike } = await import("./commentsRepo");
const { releaseDetailToCommunity } = await import("./detailsRepo");
afterAll(() => client.close());

let author: string;
let member: string;
let visitor: string;
let detailId: string;
let commentId: string;

async function authorComment() {
  const [row] = await listCommentsForTarget("DETAIL", detailId, visitor);
  return row;
}

// Regula (docs/SECURITATE.md, DET-04 + „Reguli care trebuie păstrate"): la release, conținutul ALTOR
// membri decât autorul nu devine public — inclusiv numele lor în lista „cine a apreciat".
describe("voturile pe comentarii la „Scoate în comunitate”", () => {
  beforeAll(async () => {
    const suffix = crypto.randomUUID();
    const [a, m, v] = await db
      .insert(users)
      .values([
        { email: `author-${suffix}@test.local`, name: "Autor" },
        { email: `member-${suffix}@test.local`, name: "Membru" },
        { email: `visitor-${suffix}@test.local`, name: "Vizitator" },
      ])
      .returning({ id: users.id });
    author = a.id;
    member = m.id;
    visitor = v.id;
    const [project] = await db
      .insert(projects)
      .values({ ownerId: author, name: "Proiect", inviteToken: crypto.randomUUID() })
      .returning({ id: projects.id });
    const [detail] = await db
      .insert(details)
      .values({ title: "D", authorId: author, projectId: project.id })
      .returning({ id: details.id });
    detailId = detail.id;
    commentId = (
      await insertComment({ targetType: "DETAIL", targetId: detailId, authorId: author, body: "x" })
    ).id;

    await toggleCommentLike(commentId, member, "UP");
    await releaseDetailToCommunity(detailId, author, project.id);
  });

  it("votul membrului dat în proiect nu apare în contor și nici în lista „cine a apreciat”", async () => {
    const row = await authorComment();
    expect(row.upvoteCount).toBe(0);
    expect(row.likers).toEqual([]);
    const [asMember] = await listCommentsForTarget("DETAIL", detailId, member);
    expect(asMember.myVote).toBeNull();
  });

  it("un vot public dat după release apare normal", async () => {
    await toggleCommentLike(commentId, visitor, "UP");
    const row = await authorComment();
    expect(row.upvoteCount).toBe(1);
    expect(row.likers.map((l) => l.id)).toEqual([visitor]);
  });

  it("membrul care votează din nou după release devine vizibil (votul ascuns e înlocuit)", async () => {
    expect(await toggleCommentLike(commentId, member, "UP")).toBe("UP");
    const row = await authorComment();
    expect(row.upvoteCount).toBe(2);
    expect(row.likers.map((l) => l.id).sort()).toEqual([member, visitor].sort());
  });
});
