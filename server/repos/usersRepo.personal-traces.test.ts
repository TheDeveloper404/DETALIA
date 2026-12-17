import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";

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
const {
  users,
  details,
  materialOffers,
  materialOfferFiles,
  notificationEmailDeliveries,
  verificationTokens,
} = await import("@/db/schema");
const { deleteUserPersonalTraces, getUserEmail } = await import("./usersRepo");
afterAll(() => client.close());

// Regula (accountService.ts): „Ștergem datele personale din DB și revocăm accesul, dar PĂSTRĂM
// conținutul (detalii, schițe, comentarii, validări)".
describe("deleteUserPersonalTraces — ștergerea contului (GDPR)", () => {
  it("șterge tokenurile cu emailul, emailurile programate și ofertele userului; restul rămâne", async () => {
    const suffix = crypto.randomUUID();
    const [gone, other, owner] = await db
      .insert(users)
      .values([
        { email: `Gone-${suffix}@test.local` },
        { email: `other-${suffix}@test.local` },
        { email: `owner-${suffix}@test.local` },
      ])
      .returning();
    const [detail] = await db
      .insert(details)
      .values({ authorId: owner.id, title: "Detaliu" })
      .returning();
    const [goneOffer, otherOffer] = await db
      .insert(materialOffers)
      .values([
        { detailId: detail.id, supplierId: gone.id, message: "Tel 0700 000 000" },
        { detailId: detail.id, supplierId: other.id, message: "Alt furnizor" },
      ])
      .returning();
    await db.insert(materialOfferFiles).values({
      offerId: goneOffer.id,
      url: `https://store.test/u/${gone.id}/materials/a.pdf`,
      fileName: "a.pdf",
      fileSize: 10,
    });
    await db.insert(notificationEmailDeliveries).values([
      { recipientUserId: gone.id, mode: "DAILY" },
      { recipientUserId: other.id, mode: "DAILY" },
    ]);
    const expires = new Date(Date.now() + 60_000);
    await db.insert(verificationTokens).values([
      { identifier: `gone-${suffix}@test.local`, token: `t1-${suffix}`, expires },
      { identifier: `other-${suffix}@test.local`, token: `t2-${suffix}`, expires },
    ]);

    const email = await getUserEmail(gone.id);
    await deleteUserPersonalTraces(gone.id, email);

    expect(
      await db.select().from(materialOffers).where(eq(materialOffers.id, goneOffer.id)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(materialOfferFiles)
        .where(eq(materialOfferFiles.offerId, goneOffer.id)),
    ).toEqual([]);
    expect(
      await db.select().from(materialOffers).where(eq(materialOffers.id, otherOffer.id)),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(notificationEmailDeliveries)
        .where(eq(notificationEmailDeliveries.recipientUserId, gone.id)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(notificationEmailDeliveries)
        .where(eq(notificationEmailDeliveries.recipientUserId, other.id)),
    ).toHaveLength(1);
    const tokens = await db.select().from(verificationTokens);
    expect(tokens.map((t) => t.identifier)).not.toContain(`gone-${suffix}@test.local`);
    expect(tokens.map((t) => t.identifier)).toContain(`other-${suffix}@test.local`);
    expect(await db.select().from(details).where(eq(details.id, detail.id))).toHaveLength(1);
  });
});
