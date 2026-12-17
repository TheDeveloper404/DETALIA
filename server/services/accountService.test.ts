import { describe, expect, it, vi } from "vitest";

const { setUserStatus: setUserStatusRow } = vi.hoisted(() => ({
  setUserStatus: vi.fn(),
}));

vi.mock("@/server/repos/usersRepo", () => ({
  setUserStatus: setUserStatusRow,
  anonymizeUserRow: vi.fn(),
  deleteUserAuth: vi.fn(),
  deleteUserPersonalTraces: vi.fn(),
  getUserEmail: vi.fn(() => Promise.resolve("ana@example.com")),
  getUserMedia: vi.fn(() => Promise.resolve(null)),
}));
vi.mock("@/server/services/detailService", () => ({
  getMyDetailDrafts: vi.fn(() => Promise.resolve([])),
  deleteDetailDraft: vi.fn(() => Promise.resolve({ ok: true })),
}));
vi.mock("@/server/services/plansaService", () => ({
  listMyCanvases: vi.fn(() => Promise.resolve([])),
  deleteCanvas: vi.fn(() => Promise.resolve({ ok: true })),
}));

vi.mock("@/server/repos/rolesRepo", () => ({ clearRoleVerification: vi.fn() }));
vi.mock("@/lib/storage", () => ({ deleteBlobs: vi.fn() }));
vi.mock("@/server/services/projectService", () => ({
  reassignOrDeleteOwnedProjectsOnAccountDeletion: vi.fn(),
}));

import { deleteBlobs } from "@/lib/storage";
import { clearRoleVerification } from "@/server/repos/rolesRepo";
import {
  anonymizeUserRow,
  deleteUserAuth,
  deleteUserPersonalTraces,
  getUserEmail,
  getUserMedia,
} from "@/server/repos/usersRepo";
import { deleteDetailDraft, getMyDetailDrafts } from "@/server/services/detailService";
import { deleteCanvas, listMyCanvases } from "@/server/services/plansaService";
import { reassignOrDeleteOwnedProjectsOnAccountDeletion } from "@/server/services/projectService";

import { deleteAccount, setUserStatus } from "./accountService";

describe("setUserStatus (suspendare/reactivare admin)", () => {
  it("suspendă un cont existent → ok cu email", async () => {
    setUserStatusRow.mockResolvedValueOnce({ id: "u1", email: "user@x.ro" });

    const result = await setUserStatus("u1", "SUSPENDED");

    expect(setUserStatusRow).toHaveBeenCalledWith("u1", "SUSPENDED");
    expect(result).toEqual({ ok: true, email: "user@x.ro" });
  });

  it("reactivează un cont suspendat → ok", async () => {
    setUserStatusRow.mockResolvedValueOnce({ id: "u1", email: "user@x.ro" });

    const result = await setUserStatus("u1", "ACTIVE");

    expect(setUserStatusRow).toHaveBeenCalledWith("u1", "ACTIVE");
    expect(result.ok).toBe(true);
  });

  it("cont inexistent SAU deja DELETED (repo întoarce null) → NOT_FOUND", async () => {
    setUserStatusRow.mockResolvedValueOnce(null);

    const result = await setUserStatus("u-deleted", "ACTIVE");

    expect(result).toEqual({ ok: false, error: "NOT_FOUND" });
  });
});

describe("deleteAccount (GDPR)", () => {
  it("reasignează/șterge proiectele deținute ÎNAINTE de anonimizare (userId încă e owner-ul real)", async () => {
    const order: string[] = [];
    vi.mocked(reassignOrDeleteOwnedProjectsOnAccountDeletion).mockImplementationOnce(async () => {
      order.push("reassign");
    });
    vi.mocked(anonymizeUserRow).mockImplementationOnce(async () => {
      order.push("anonymize");
    });

    const result = await deleteAccount("u1");

    expect(reassignOrDeleteOwnedProjectsOnAccountDeletion).toHaveBeenCalledWith("u1");
    expect(order).toEqual(["reassign", "anonymize"]);
    expect(clearRoleVerification).toHaveBeenCalledWith("u1");
    expect(deleteUserAuth).toHaveBeenCalledWith("u1");
    expect(result).toEqual({ ok: true });
  });

  it("șterge avatarul + coperta din Blob (best-effort)", async () => {
    vi.mocked(getUserMedia).mockResolvedValueOnce({ image: "https://blob/a.png", coverImage: "https://blob/c.png" } as never);
    await deleteAccount("u1");
    expect(deleteBlobs).toHaveBeenCalledWith(["https://blob/a.png", "https://blob/c.png"]);
  });

  // Regula (accountService.ts): „Ștergem datele personale din DB și revocăm accesul, dar PĂSTRĂM
  // conținutul (detalii, schițe, comentarii, validări)". Conținutul PRIVAT (ciorne, planșe) nu e al nimănui altcuiva.
  it("citește emailul ÎNAINTE de anonimizare și șterge urmele personale cu el", async () => {
    const order: string[] = [];
    vi.mocked(getUserEmail).mockImplementationOnce(async () => {
      order.push("email");
      return "ana@example.com";
    });
    vi.mocked(anonymizeUserRow).mockImplementationOnce(async () => {
      order.push("anonymize");
    });

    await deleteAccount("u1");

    expect(order).toEqual(["email", "anonymize"]);
    expect(deleteUserPersonalTraces).toHaveBeenCalledWith("u1", "ana@example.com");
  });

  it("șterge ciornele de detaliu și planșele private ale userului, scoped pe el", async () => {
    vi.mocked(getMyDetailDrafts).mockResolvedValueOnce([{ id: "d1" }, { id: "d2" }] as never);
    vi.mocked(listMyCanvases).mockResolvedValueOnce([{ id: "c1" }] as never);

    await deleteAccount("u1");

    expect(getMyDetailDrafts).toHaveBeenCalledWith("u1");
    expect(deleteDetailDraft).toHaveBeenCalledWith({ detailId: "d1", authorId: "u1" });
    expect(deleteDetailDraft).toHaveBeenCalledWith({ detailId: "d2", authorId: "u1" });
    expect(listMyCanvases).toHaveBeenCalledWith("u1");
    expect(deleteCanvas).toHaveBeenCalledWith({ canvasId: "c1", ownerId: "u1" });
  });
});
