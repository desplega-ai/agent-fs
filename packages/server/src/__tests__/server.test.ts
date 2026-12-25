import { describe, test, expect, beforeAll } from "bun:test";
import { acceptInviteAsInvitee, createTestDb, MockS3Client } from "../../../core/src/test-utils.js";
import { inviteToOrg } from "@/core";
import type { DB } from "@/core";
import { createApp } from "../app.js";

let db: DB;
let app: ReturnType<typeof createApp>;
let apiKey: string;
let orgId: string;

beforeAll(() => {
  db = createTestDb();
  const s3 = new MockS3Client();
  app = createApp(db, s3 as any);
});

/**
 * Inviting an existing account creates a pending invite. For tests that need
 * the invitee in the org, accept it as them and hand back the invite response.
 */
async function withAccept(res: Response | Promise<Response>): Promise<Response> {
  const response = await res;
  const body = await response.clone().json();
  if (body.status === "pending" && body.token) await acceptInviteAsInvitee(db, body.token);
  return response;
}

function req(path: string, opts?: RequestInit) {
  return app.request(path, opts);
}

function authReq(path: string, opts?: RequestInit) {
  const headers = new Headers(opts?.headers);
  headers.set("Authorization", `Bearer ${apiKey}`);
  return app.request(path, { ...opts, headers });
}

function jsonPost(path: string, body: any, headers?: Record<string, string>) {
  return req(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function authJsonPost(path: string, body: any) {
  return authReq(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// --- Health check ---

describe("Health check", () => {
  test("GET /health returns 200", async () => {
    const res = await req("/health");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.version).toBeDefined();
    expect(body.features).toEqual(expect.arrayContaining([
      "share-links",
      "comment-path-prefix",
      "drive-members",
      "drive-invites",
      "pending-invites",
      "comment-mentions",
      "change-stream",
      "favorites",
      "presence",
      "webhooks",
      "org-swarm-url",
    ]));
  });
});

// --- Auth middleware ---

describe("Auth middleware", () => {
  test("public paths bypass auth", async () => {
    const res = await req("/health");
    expect(res.status).toBe(200);
  });

  test("missing Authorization header returns 401", async () => {
    const res = await req("/orgs");
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe("UNAUTHORIZED");
    expect(body.suggestion).toBeDefined();
  });

  test("malformed Authorization header returns 401", async () => {
    const res = await req("/orgs", {
      headers: { Authorization: "Token abc123" },
    });
    expect(res.status).toBe(401);
  });

  test("invalid API key returns 401", async () => {
    const res = await req("/orgs", {
      headers: { Authorization: "Bearer af_invalid_key_here" },
    });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.message).toBe("Invalid API key");
  });
});

// --- Auth routes ---

describe("Auth routes", () => {
  test("POST /auth/register creates user", async () => {
    const res = await jsonPost("/auth/register", { email: "test@example.com" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.apiKey).toMatch(/^af_/);
    expect(body.userId).toBeTruthy();
    expect(body.orgId).toBeTruthy();
    apiKey = body.apiKey;
    orgId = body.orgId;
  });

  test("POST /auth/register with missing email returns 400", async () => {
    const res = await jsonPost("/auth/register", {});
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("VALIDATION_ERROR");
  });

  test("POST /auth/register with duplicate email returns 409", async () => {
    const res = await jsonPost("/auth/register", { email: "test@example.com" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("CONFLICT");
  });

  test("GET /auth/me returns user info", async () => {
    const res = await authReq("/auth/me");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.email).toBe("test@example.com");
  });
});

// --- Org routes ---

describe("Org routes", () => {
  test("GET /orgs returns user orgs", async () => {
    const res = await authReq("/orgs");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.orgs.length).toBeGreaterThan(0);
  });

  test("POST /orgs creates new org", async () => {
    const res = await authJsonPost("/orgs", { name: "test-org" });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.name).toBe("test-org");
  });

  test("GET /orgs/:orgId returns org", async () => {
    const res = await authReq(`/orgs/${orgId}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(orgId);
  });

  test("GET /orgs/:orgId with invalid id returns 404", async () => {
    const res = await authReq("/orgs/nonexistent");
    expect(res.status).toBe(404);
  });

  test("GET /orgs/:orgId/drives returns drives", async () => {
    const res = await authReq(`/orgs/${orgId}/drives`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.drives.length).toBeGreaterThan(0);
  });

  test("POST /orgs/:orgId/drives creates drive", async () => {
    const res = await authJsonPost(`/orgs/${orgId}/drives`, { name: "extra" });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.name).toBe("extra");
  });
});

// --- Ops routes ---

describe("Ops routes", () => {
  test("write + cat roundtrip", async () => {
    const writeRes = await authJsonPost(`/orgs/${orgId}/ops`, {
      op: "write",
      path: "/server-test.txt",
      content: "Hello from server test",
    });
    expect(writeRes.status).toBe(200);
    const writeBody = await writeRes.json();
    expect(writeBody.version).toBe(1);

    const catRes = await authJsonPost(`/orgs/${orgId}/ops`, {
      op: "cat",
      path: "/server-test.txt",
    });
    expect(catRes.status).toBe(200);
    const catBody = await catRes.json();
    expect(catBody.content).toBe("Hello from server test");
  });

  test("missing op returns 400", async () => {
    const res = await authJsonPost(`/orgs/${orgId}/ops`, { path: "/x.txt" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("VALIDATION_ERROR");
  });

  test("unknown op returns error", async () => {
    const res = await authJsonPost(`/orgs/${orgId}/ops`, { op: "nonexistent" });
    expect(res.status).not.toBe(200);
  });
});

// --- Error middleware ---

describe("Error handling", () => {
  test("NotFoundError returns 404", async () => {
    const res = await authJsonPost(`/orgs/${orgId}/ops`, {
      op: "cat",
      path: "/nonexistent.txt",
    });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("NOT_FOUND");
  });

  test("RBAC violation returns 403", async () => {
    // Register a second user
    const regRes = await jsonPost("/auth/register", { email: "viewer@example.com" });
    const viewerKey = (await regRes.json()).apiKey;

    // Write a file as admin first
    await authJsonPost(`/orgs/${orgId}/ops`, {
      op: "write",
      path: "/admin-file.txt",
      content: "admin content",
    });

    // Invite viewer to org
    await withAccept(await authJsonPost(`/orgs/${orgId}/members/invite`, {
      email: "viewer@example.com",
      role: "viewer",
    }));

    // Viewer tries to write
    const writeRes = await app.request(`/orgs/${orgId}/ops`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${viewerKey}`,
      },
      body: JSON.stringify({
        op: "write",
        path: "/blocked.txt",
        content: "should fail",
      }),
    });

    expect(writeRes.status).toBe(403);
    const body = await writeRes.json();
    expect(body.error).toBe("PERMISSION_DENIED");
  });
});

// --- Multi-tenant RBAC on org/member/drive routes ---

describe("Multi-tenant RBAC", () => {
  let ownerKey: string;
  let viewerKey: string;
  let editorKey: string;
  let outsiderKey: string;
  let ownerUserId: string;
  let viewerUserId: string;
  let editorUserId: string;
  let removableUserId: string;
  let tenantOrgId: string;
  let tenantDriveId: string; // tenant org default drive
  let outsiderOrgId: string;
  let outsiderDriveId: string; // outsider's personal default drive

  function keyReq(key: string, path: string, opts?: RequestInit) {
    const headers = new Headers(opts?.headers);
    headers.set("Authorization", `Bearer ${key}`);
    if (opts?.body) headers.set("Content-Type", "application/json");
    return app.request(path, { ...opts, headers });
  }

  async function register(email: string) {
    const res = await jsonPost("/auth/register", { email });
    expect(res.status).toBe(200);
    return res.json() as Promise<{ apiKey: string; userId: string; orgId: string }>;
  }

  beforeAll(async () => {
    const owner = await register("rbac-owner@example.com");
    ownerKey = owner.apiKey;
    ownerUserId = owner.userId;

    const viewer = await register("rbac-viewer@example.com");
    viewerKey = viewer.apiKey;
    viewerUserId = viewer.userId;

    const editor = await register("rbac-editor@example.com");
    editorKey = editor.apiKey;
    editorUserId = editor.userId;

    const outsider = await register("rbac-outsider@example.com");
    outsiderKey = outsider.apiKey;
    outsiderOrgId = outsider.orgId;

    const removable = await register("rbac-removable@example.com");
    removableUserId = removable.userId;

    // Owner creates a shared (non-personal) tenant org
    const orgRes = await keyReq(ownerKey, "/orgs", {
      method: "POST",
      body: JSON.stringify({ name: "rbac-tenant" }),
    });
    expect(orgRes.status).toBe(201);
    tenantOrgId = (await orgRes.json()).id;

    // Owner (org admin) invites members
    for (const [email, role] of [
      ["rbac-viewer@example.com", "viewer"],
      ["rbac-editor@example.com", "editor"],
      ["rbac-removable@example.com", "viewer"],
    ] as const) {
      const res = await withAccept(await keyReq(ownerKey, `/orgs/${tenantOrgId}/members/invite`, {
        method: "POST",
        body: JSON.stringify({ email, role }),
      }));
      expect(res.status).toBe(200);
    }

    // Resolve drive ids
    const tenantDrives = await keyReq(ownerKey, `/orgs/${tenantOrgId}/drives`);
    tenantDriveId = (await tenantDrives.json()).drives.find((d: any) => d.isDefault).id;

    const outsiderDrives = await keyReq(outsiderKey, `/orgs/${outsiderOrgId}/drives`);
    outsiderDriveId = (await outsiderDrives.json()).drives[0].id;
  });

  test("cross-tenant org and drive routes are invisible to non-members", async () => {
    // Org details / drive listing: same 404 as a missing org (no existence oracle)
    expect((await keyReq(outsiderKey, `/orgs/${tenantOrgId}`)).status).toBe(404);
    expect((await keyReq(outsiderKey, `/orgs/${tenantOrgId}/drives`)).status).toBe(404);

    // Drive creation in a foreign org is rejected (previously returned 201)
    const createRes = await keyReq(outsiderKey, `/orgs/${tenantOrgId}/drives`, {
      method: "POST",
      body: JSON.stringify({ name: "intruder-drive" }),
    });
    expect(createRes.status).toBe(404);

    // Org member surfaces
    expect((await keyReq(outsiderKey, `/orgs/${tenantOrgId}/members`)).status).toBe(404);
    expect(
      (
        await keyReq(outsiderKey, `/orgs/${tenantOrgId}/members/invite`, {
          method: "POST",
          body: JSON.stringify({ email: "rbac-outsider@example.com", role: "admin" }),
        })
      ).status
    ).toBe(404);
    expect(
      (
        await keyReq(outsiderKey, `/orgs/${tenantOrgId}/members/${ownerUserId}`, {
          method: "PATCH",
          body: JSON.stringify({ role: "viewer" }),
        })
      ).status
    ).toBe(404);
    expect(
      (
        await keyReq(outsiderKey, `/orgs/${tenantOrgId}/members/${ownerUserId}`, {
          method: "DELETE",
        })
      ).status
    ).toBe(404);

    // Drive member surface: driveId is bound to the route orgId, so a
    // foreign drive under the outsider's own org is a 404...
    expect(
      (await keyReq(outsiderKey, `/orgs/${outsiderOrgId}/drives/${tenantDriveId}/members`)).status
    ).toBe(404);
    // ...and with the real org+drive pair, the outsider has no drive/org
    // admin role, so the request is denied.
    expect(
      (await keyReq(outsiderKey, `/orgs/${tenantOrgId}/drives/${tenantDriveId}/members`)).status
    ).toBe(403);

    // Ops route binding: a body driveId from another org is rejected before dispatch
    const opsRes = await keyReq(outsiderKey, `/orgs/${outsiderOrgId}/ops`, {
      method: "POST",
      body: JSON.stringify({ op: "ls", path: "/", driveId: tenantDriveId }),
    });
    expect(opsRes.status).toBe(404);

    // Raw route binding: foreign driveId under the caller's org is rejected
    const rawRes = await keyReq(
      outsiderKey,
      `/orgs/${outsiderOrgId}/drives/${tenantDriveId}/files/secret.txt/raw`
    );
    expect(rawRes.status).toBe(404);

    // Verify the intruder drive was never created
    const drives = await (await keyReq(ownerKey, `/orgs/${tenantOrgId}/drives`)).json();
    expect(drives.drives.some((d: any) => d.name === "intruder-drive")).toBe(false);
  });

  test("viewer and editor org members cannot administer org or drives", async () => {
    // Members can see org details and their drives
    expect((await keyReq(viewerKey, `/orgs/${tenantOrgId}`)).status).toBe(200);
    expect((await keyReq(viewerKey, `/orgs/${tenantOrgId}/drives`)).status).toBe(200);

    // Drive creation requires org admin
    for (const key of [viewerKey, editorKey]) {
      const res = await keyReq(key, `/orgs/${tenantOrgId}/drives`, {
        method: "POST",
        body: JSON.stringify({ name: "nope" }),
      });
      expect(res.status).toBe(403);
    }

    // Org member list/invite/update/remove require org admin
    expect((await keyReq(viewerKey, `/orgs/${tenantOrgId}/members`)).status).toBe(403);
    expect((await keyReq(editorKey, `/orgs/${tenantOrgId}/members`)).status).toBe(403);
    expect(
      (
        await keyReq(editorKey, `/orgs/${tenantOrgId}/members/invite`, {
          method: "POST",
          body: JSON.stringify({ email: "rbac-outsider@example.com", role: "viewer" }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await keyReq(viewerKey, `/orgs/${tenantOrgId}/members/${editorUserId}`, {
          method: "PATCH",
          body: JSON.stringify({ role: "admin" }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await keyReq(editorKey, `/orgs/${tenantOrgId}/members/${viewerUserId}`, {
          method: "DELETE",
        })
      ).status
    ).toBe(403);

    // Drive member management requires drive admin or org admin — viewer and
    // editor hold non-admin roles on the default drive (granted by invite)
    expect(
      (await keyReq(viewerKey, `/orgs/${tenantOrgId}/drives/${tenantDriveId}/members`)).status
    ).toBe(403);
    expect(
      (
        await keyReq(editorKey, `/orgs/${tenantOrgId}/drives/${tenantDriveId}/members/${viewerUserId}`, {
          method: "PATCH",
          body: JSON.stringify({ role: "admin" }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await keyReq(viewerKey, `/orgs/${tenantOrgId}/drives/${tenantDriveId}/members/${editorUserId}`, {
          method: "DELETE",
        })
      ).status
    ).toBe(403);
  });

  test("org admin can create list and manage drive members", async () => {
    // Create a drive — creator gets an explicit admin membership row
    const createRes = await keyReq(ownerKey, `/orgs/${tenantOrgId}/drives`, {
      method: "POST",
      body: JSON.stringify({ name: "team-docs" }),
    });
    expect(createRes.status).toBe(201);
    const newDriveId = (await createRes.json()).id;

    // The freshly created drive is visible to its creator (strict membership)
    const drives = await (await keyReq(ownerKey, `/orgs/${tenantOrgId}/drives`)).json();
    expect(drives.drives.some((d: any) => d.id === newDriveId)).toBe(true);

    // Creator shows up as the drive admin
    const newMembers = await (
      await keyReq(ownerKey, `/orgs/${tenantOrgId}/drives/${newDriveId}/members`)
    ).json();
    expect(newMembers.members).toEqual([
      expect.objectContaining({ userId: ownerUserId, role: "admin" }),
    ]);

    // Org admin manages default-drive members (granted by invite)
    const patchRes = await keyReq(
      ownerKey,
      `/orgs/${tenantOrgId}/drives/${tenantDriveId}/members/${viewerUserId}`,
      { method: "PATCH", body: JSON.stringify({ role: "editor" }) }
    );
    expect(patchRes.status).toBe(200);

    const afterPatch = await (
      await keyReq(ownerKey, `/orgs/${tenantOrgId}/drives/${tenantDriveId}/members`)
    ).json();
    expect(
      afterPatch.members.find((m: any) => m.userId === viewerUserId).role
    ).toBe("editor");

    const deleteRes = await keyReq(
      ownerKey,
      `/orgs/${tenantOrgId}/drives/${tenantDriveId}/members/${editorUserId}`,
      { method: "DELETE" }
    );
    expect(deleteRes.status).toBe(200);

    const afterDelete = await (
      await keyReq(ownerKey, `/orgs/${tenantOrgId}/drives/${tenantDriveId}/members`)
    ).json();
    expect(afterDelete.members.some((m: any) => m.userId === editorUserId)).toBe(false);

    // Org/drive mismatch is still a 404 even for an org admin
    expect(
      (await keyReq(ownerKey, `/orgs/${tenantOrgId}/drives/${outsiderDriveId}/members`)).status
    ).toBe(404);
  });

  test("org admin can manage org members", async () => {
    const listRes = await keyReq(ownerKey, `/orgs/${tenantOrgId}/members`);
    expect(listRes.status).toBe(200);
    const members = (await listRes.json()).members;
    expect(members.some((m: any) => m.userId === removableUserId)).toBe(true);

    const patchRes = await keyReq(ownerKey, `/orgs/${tenantOrgId}/members/${removableUserId}`, {
      method: "PATCH",
      body: JSON.stringify({ role: "editor" }),
    });
    expect(patchRes.status).toBe(200);

    const deleteRes = await keyReq(ownerKey, `/orgs/${tenantOrgId}/members/${removableUserId}`, {
      method: "DELETE",
    });
    expect(deleteRes.status).toBe(200);

    const after = await (await keyReq(ownerKey, `/orgs/${tenantOrgId}/members`)).json();
    expect(after.members.some((m: any) => m.userId === removableUserId)).toBe(false);
  });

  test("invite grants chosen drives and drive admins add existing org members", async () => {
    const makeDrive = async (name: string) => {
      const res = await keyReq(ownerKey, `/orgs/${tenantOrgId}/drives`, {
        method: "POST",
        body: JSON.stringify({ name }),
      });
      expect(res.status).toBe(201);
      return (await res.json()).id as string;
    };
    const workId = await makeDrive("inv-work");
    const ledgerId = await makeDrive("inv-ledger");
    const invitee = await register("rbac-drive-invitee@example.com");
    const post = (key: string, path: string, body: unknown) =>
      keyReq(key, path, { method: "POST", body: JSON.stringify(body) });

    // Bad input is a 400; a drive from another org is a 404 and writes nothing.
    expect(
      (await post(ownerKey, `/orgs/${tenantOrgId}/members/invite`, {
        email: "rbac-drive-invitee@example.com", role: "owner",
      })).status
    ).toBe(400);
    expect(
      (await post(ownerKey, `/orgs/${tenantOrgId}/members/invite`, {
        email: "rbac-drive-invitee@example.com",
        role: "viewer",
        drives: [{ driveId: ledgerId, role: "viewer" }, { driveId: outsiderDriveId, role: "viewer" }],
      })).status
    ).toBe(404);
    const orgMembers = (await (await keyReq(ownerKey, `/orgs/${tenantOrgId}/members`)).json()).members;
    expect(orgMembers.some((m: any) => m.userId === invitee.userId)).toBe(false);

    // Case-insensitive email, grants only the listed drive.
    const inviteRes = await withAccept(await post(ownerKey, `/orgs/${tenantOrgId}/members/invite`, {
      email: " RBAC-Drive-Invitee@example.com ",
      role: "viewer",
      drives: [{ driveId: ledgerId, role: "editor" }],
    }));
    expect(inviteRes.status).toBe(200);
    expect((await inviteRes.json()).drives).toEqual([{ driveId: ledgerId, role: "editor" }]);
    const visible = (await (await keyReq(invitee.apiKey, `/orgs/${tenantOrgId}/drives`)).json()).drives;
    expect(visible.map((d: any) => d.id)).toEqual([ledgerId]);

    // Adding to a drive: non-admin 403, wrong org 404, non-org email 404.
    const addPath = `/orgs/${tenantOrgId}/drives/${workId}/members`;
    expect((await post(viewerKey, addPath, { email: "rbac-drive-invitee@example.com", role: "viewer" })).status).toBe(403);
    expect(
      (await post(ownerKey, `/orgs/${outsiderOrgId}/drives/${workId}/members`, {
        email: "rbac-drive-invitee@example.com", role: "viewer",
      })).status
    ).toBe(404);
    for (const email of ["nobody-at-all@example.com", "rbac-outsider@example.com"]) {
      const res = await post(ownerKey, addPath, { email, role: "viewer" });
      expect(res.status).toBe(404);
      expect((await res.json()).message).toBe("Not a member of this org");
    }

    // 201 on add, 200 on role change.
    expect((await post(ownerKey, addPath, { email: "rbac-drive-invitee@example.com", role: "editor" })).status).toBe(201);
    expect((await post(ownerKey, addPath, { userId: invitee.userId, role: "viewer" })).status).toBe(200);

    // A drive admin manages their own drive only.
    expect(
      (await post(ownerKey, `/orgs/${tenantOrgId}/drives/${ledgerId}/members`, {
        email: "rbac-drive-invitee@example.com", role: "admin",
      })).status
    ).toBe(200);
    expect(
      (await post(invitee.apiKey, `/orgs/${tenantOrgId}/drives/${ledgerId}/members`, {
        email: "rbac-viewer@example.com", role: "viewer",
      })).status
    ).toBe(201);
    expect((await post(invitee.apiKey, addPath, { email: "rbac-viewer@example.com", role: "viewer" })).status).toBe(403);

    // scope=manageable: drive admin sees exactly their admin drive; org admin
    // sees every drive, including ones they are not on.
    const manageable = async (key: string) =>
      (await (await keyReq(key, `/orgs/${tenantOrgId}/drives?scope=manageable`)).json()).drives;
    expect((await manageable(invitee.apiKey)).map((d: any) => [d.id, d.myRole])).toEqual([[ledgerId, "admin"]]);
    expect(await manageable(viewerKey)).toEqual([]);
    const ownerDrives = await manageable(ownerKey);
    expect(ownerDrives.map((d: any) => d.id)).toEqual(expect.arrayContaining([workId, ledgerId, tenantDriveId]));

    // The owner is the only admin of "work": leaving is refused until another admin exists.
    const leavePath = `/orgs/${tenantOrgId}/drives/${workId}/members/${ownerUserId}`;
    expect((await keyReq(ownerKey, leavePath, { method: "DELETE" })).status).toBe(400);
    expect((await post(ownerKey, addPath, { userId: invitee.userId, role: "admin" })).status).toBe(200);
    expect((await keyReq(ownerKey, leavePath, { method: "DELETE" })).status).toBe(200);
    const afterLeave = (await manageable(ownerKey)).find((d: any) => d.id === workId);
    expect(afterLeave.myRole).toBeNull();
  });

  test("case-variant emails: exact input wins, an ambiguous casing writes nothing", async () => {
    const post = (key: string, path: string, body: unknown) =>
      keyReq(key, path, { method: "POST", body: JSON.stringify(body) });
    const driveRes = await post(ownerKey, `/orgs/${tenantOrgId}/drives`, { name: "twin-work" });
    expect(driveRes.status).toBe(201);
    const workId = (await driveRes.json()).id as string;
    const upper = await register("RBAC-Twin@example.com");
    const lower = await register("rbac-twin@example.com");
    const invitePath = `/orgs/${tenantOrgId}/members/invite`;
    const addPath = `/orgs/${tenantOrgId}/drives/${workId}/members`;
    const orgMemberIds = async () =>
      (await (await keyReq(ownerKey, `/orgs/${tenantOrgId}/members`)).json()).members.map((m: any) => m.userId);
    const driveMemberIds = async () =>
      (await (await keyReq(ownerKey, addPath)).json()).members.map((m: any) => m.userId);

    const ambiguousInvite = await post(ownerKey, invitePath, {
      email: "Rbac-Twin@example.com", role: "admin", drives: [{ driveId: workId, role: "admin" }],
    });
    expect(ambiguousInvite.status).toBe(400);
    expect((await ambiguousInvite.json()).field).toBe("email");
    expect(await orgMemberIds()).not.toEqual(expect.arrayContaining([upper.userId]));
    expect(await orgMemberIds()).not.toEqual(expect.arrayContaining([lower.userId]));

    const exactInvite = await withAccept(await post(ownerKey, invitePath, { email: "rbac-twin@example.com", role: "viewer", drives: [] }));
    expect((await exactInvite.json()).status).toBe("pending");
    expect(await orgMemberIds()).toEqual(expect.arrayContaining([lower.userId]));
    expect(await orgMemberIds()).not.toEqual(expect.arrayContaining([upper.userId]));

    // One twin in the org: the ambiguous casing is the uniform 404.
    const hidden = await post(ownerKey, addPath, { email: "Rbac-Twin@example.com", role: "admin" });
    expect(hidden.status).toBe(404);
    expect((await hidden.json()).message).toBe("Not a member of this org");

    // Invites are stored by lowercased email, so the other twin joins through
    // the trusted in-process path.
    await inviteToOrg(db, { orgId: tenantOrgId, email: "RBAC-Twin@example.com", role: "viewer", drives: [] });
    const before = await driveMemberIds();
    expect((await post(ownerKey, addPath, { email: "Rbac-Twin@example.com", role: "admin" })).status).toBe(400);
    expect(await driveMemberIds()).toEqual(before);

    const exactAdd = await post(ownerKey, addPath, { email: "RBAC-Twin@example.com", role: "editor" });
    expect(exactAdd.status).toBe(201);
    expect((await exactAdd.json()).userId).toBe(upper.userId);
    expect(await driveMemberIds()).not.toEqual(expect.arrayContaining([lower.userId]));
  });

  test("inaccessible drive is indistinguishable from a missing drive on ops (404)", async () => {
    // Owner creates a drive the viewer has no membership row on
    const createRes = await keyReq(ownerKey, `/orgs/${tenantOrgId}/drives`, {
      method: "POST",
      body: JSON.stringify({ name: "viewer-blind" }),
    });
    expect(createRes.status).toBe(201);
    const hiddenDriveId = (await createRes.json()).id;

    const probe = (driveId: string) =>
      keyReq(viewerKey, `/orgs/${tenantOrgId}/ops`, {
        method: "POST",
        body: JSON.stringify({ op: "ls", path: "/", driveId }),
      });

    const missingId = "00000000-0000-4000-8000-000000000000";
    const missingRes = await probe(missingId);
    const hiddenRes = await probe(hiddenDriveId);

    expect(missingRes.status).toBe(404);
    expect(hiddenRes.status).toBe(404); // was a 500 INTERNAL_ERROR oracle

    // Bodies are byte-identical modulo the caller-supplied driveId
    const missingBody = (await missingRes.text()).replaceAll(missingId, "DRIVE_ID");
    const hiddenBody = (await hiddenRes.text()).replaceAll(hiddenDriveId, "DRIVE_ID");
    expect(hiddenBody).toBe(missingBody);
  });
});

// --- Pending invites ---

describe("Pending invite routes", () => {
  function keyReq(key: string, path: string, opts?: RequestInit) {
    const headers = new Headers(opts?.headers);
    headers.set("Authorization", `Bearer ${key}`);
    if (opts?.body) headers.set("Content-Type", "application/json");
    return app.request(path, { ...opts, headers });
  }
  const post = (key: string, path: string, body: unknown) =>
    keyReq(key, path, { method: "POST", body: JSON.stringify(body) });

  async function register(email: string) {
    const res = await jsonPost("/auth/register", { email });
    expect(res.status).toBe(200);
    return res.json() as Promise<{ apiKey: string; userId: string; orgId: string }>;
  }

  test("invite an unknown email, preview it publicly, accept it once", async () => {
    const admin = await register("pend-admin@example.com");
    const viewer = await register("pend-viewer@example.com");
    const orgId = (await (await post(admin.apiKey, "/orgs", { name: "pend-org" })).json()).id;
    const workId = (await (await post(admin.apiKey, `/orgs/${orgId}/drives`, { name: "work" })).json()).id;
    const ledgerId = (await (await post(admin.apiKey, `/orgs/${orgId}/drives`, { name: "ledger" })).json()).id;
    await withAccept(await post(admin.apiKey, `/orgs/${orgId}/members/invite`, { email: "pend-viewer@example.com", role: "viewer" }));
    const invitePath = `/orgs/${orgId}/members/invite`;
    const body = {
      email: "Pend-New@example.com",
      role: "viewer",
      drives: [{ driveId: workId, role: "editor" }, { driveId: ledgerId, role: "viewer" }],
    };

    // Org admins only.
    expect((await post(viewer.apiKey, invitePath, body)).status).toBe(403);
    expect((await keyReq(viewer.apiKey, `/orgs/${orgId}/invites`)).status).toBe(403);

    const res = await post(admin.apiKey, invitePath, body);
    expect(res.status).toBe(200);
    const invite = await res.json();
    expect(invite).toMatchObject({ ok: true, status: "pending", email: "pend-new@example.com" });
    expect(invite.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const listed = (await (await keyReq(admin.apiKey, `/orgs/${orgId}/invites`)).json()).invites;
    expect(listed.map((i: any) => i.id)).toEqual([invite.inviteId]);
    expect(JSON.stringify(listed)).not.toContain(invite.token);

    // Public preview, no Authorization header.
    const preview = await req(`/invites/${invite.token}`);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      orgName: "pend-org",
      invitedBy: "pend-admin@example.com",
      email: "pend-new@example.com",
      drives: [{ name: "work", role: "editor" }, { name: "ledger", role: "viewer" }],
    });

    // Accept needs a signed-in caller with the invited email.
    expect((await req(`/invites/${invite.token}/accept`, { method: "POST" })).status).toBe(401);
    expect((await post(viewer.apiKey, `/invites/${invite.token}/accept`, {})).status).toBe(403);

    const invitee = await register("pend-new@example.com");
    const accepted = await post(invitee.apiKey, `/invites/${invite.token}/accept`, {});
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ ok: true, orgId, role: "viewer", skippedDrives: [] });

    const drives = (await (await keyReq(invitee.apiKey, `/orgs/${orgId}/drives`)).json()).drives;
    expect(drives.map((d: any) => d.name).sort()).toEqual(["ledger", "work"]);

    // Single use, and the preview goes with it.
    expect((await post(invitee.apiKey, `/invites/${invite.token}/accept`, {})).status).toBe(404);
    expect((await req(`/invites/${invite.token}`)).status).toBe(404);
    expect((await (await keyReq(admin.apiKey, `/orgs/${orgId}/invites`)).json()).invites).toEqual([]);
  });

  test("revoked and unknown tokens get identical 404s and stay out of logs; revoke is org-admin only", async () => {
    const admin = await register("pend-rev-admin@example.com");
    const outsider = await register("pend-rev-outsider@example.com");
    const orgId = (await (await post(admin.apiKey, "/orgs", { name: "pend-rev-org" })).json()).id;
    const invite = await (
      await post(admin.apiKey, `/orgs/${orgId}/members/invite`, { email: "pend-rev-new@example.com", role: "viewer" })
    ).json();

    const revokePath = `/orgs/${orgId}/invites/${invite.inviteId}`;
    expect((await keyReq(outsider.apiKey, revokePath, { method: "DELETE" })).status).toBe(404);
    expect((await keyReq(admin.apiKey, revokePath, { method: "DELETE" })).status).toBe(200);
    expect((await keyReq(admin.apiKey, revokePath, { method: "DELETE" })).status).toBe(404);

    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.join(" "));
    let revoked: Response;
    try {
      revoked = await req(`/invites/${invite.token}`);
    } finally {
      console.log = orig;
    }
    expect(lines.join("\n")).not.toContain(invite.token);
    expect(lines.join("\n")).toContain("/invites/<token>");
    const unknown = await req(`/invites/${"A".repeat(43)}`);
    expect(revoked.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await revoked.text()).toBe(await unknown.text());
  });
});

// --- Last drive admin guard ---

describe("Last drive admin guard", () => {
  function keyReq(key: string, path: string, opts?: RequestInit) {
    const headers = new Headers(opts?.headers);
    headers.set("Authorization", `Bearer ${key}`);
    if (opts?.body) headers.set("Content-Type", "application/json");
    return app.request(path, { ...opts, headers });
  }
  const post = (key: string, path: string, body: unknown) =>
    keyReq(key, path, { method: "POST", body: JSON.stringify(body) });
  const patch = (key: string, path: string, body: unknown) =>
    keyReq(key, path, { method: "PATCH", body: JSON.stringify(body) });

  async function register(email: string) {
    const res = await jsonPost("/auth/register", { email });
    expect(res.status).toBe(200);
    return res.json() as Promise<{ apiKey: string; userId: string; orgId: string }>;
  }

  async function setup(tag: string) {
    const admin = await register(`lda-${tag}-admin@example.com`);
    const other = await register(`lda-${tag}-other@example.com`);
    const orgId = (await (await post(admin.apiKey, "/orgs", { name: `lda-${tag}` })).json()).id;
    const driveId = (await (await post(admin.apiKey, `/orgs/${orgId}/drives`, { name: "docs" })).json()).id;
    await withAccept(await post(admin.apiKey, `/orgs/${orgId}/members/invite`, {
      email: `lda-${tag}-other@example.com`,
      role: "editor",
      drives: [{ driveId, role: "editor" }],
    }));
    const members = async () =>
      (await (await keyReq(admin.apiKey, `/orgs/${orgId}/drives/${driveId}/members`)).json()).members as Array<{
        userId: string;
        role: string;
      }>;
    return { admin, other, orgId, driveId, path: `/orgs/${orgId}/drives/${driveId}/members`, members };
  }

  test("the only admin of a drive cannot be demoted", async () => {
    const t = await setup("demote");
    const res = await patch(t.admin.apiKey, `${t.path}/${t.admin.userId}`, { role: "viewer" });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("only admin");
    expect((await t.members()).find((m) => m.userId === t.admin.userId)?.role).toBe("admin");

    // Demoting someone else who is not an admin is unaffected.
    expect((await patch(t.admin.apiKey, `${t.path}/${t.other.userId}`, { role: "viewer" })).status).toBe(200);
    // Keeping the admin role is a no-op, not a demotion.
    expect((await patch(t.admin.apiKey, `${t.path}/${t.admin.userId}`, { role: "admin" })).status).toBe(200);
  });

  test("the only admin of a drive cannot be removed", async () => {
    const t = await setup("remove");
    const res = await keyReq(t.admin.apiKey, `${t.path}/${t.admin.userId}`, { method: "DELETE" });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("only admin");
    expect((await t.members()).some((m) => m.userId === t.admin.userId)).toBe(true);
  });

  test("an admin can be demoted or removed once another admin exists", async () => {
    const t = await setup("two");
    expect((await patch(t.admin.apiKey, `${t.path}/${t.other.userId}`, { role: "admin" })).status).toBe(200);
    expect((await patch(t.admin.apiKey, `${t.path}/${t.admin.userId}`, { role: "viewer" })).status).toBe(200);
    // `other` is now the only admin again.
    expect((await keyReq(t.other.apiKey, `${t.path}/${t.other.userId}`, { method: "DELETE" })).status).toBe(400);
    expect((await patch(t.other.apiKey, `${t.path}/${t.other.userId}`, { role: "editor" })).status).toBe(400);
  });

  test("removing an org member cannot strip a drive of its only admin", async () => {
    const t = await setup("org");
    // `other` creates a drive and is its only admin while holding the editor org role.
    const created = await post(t.other.apiKey, `/orgs/${t.orgId}/drives`, { name: "other-docs" });
    expect(created.status).toBe(403);
    // Make `other` an org admin to create the drive, then demote them to editor.
    expect((await patch(t.admin.apiKey, `/orgs/${t.orgId}/members/${t.other.userId}`, { role: "admin" })).status).toBe(200);
    const driveId = (await (await post(t.other.apiKey, `/orgs/${t.orgId}/drives`, { name: "other-docs" })).json()).id;
    expect((await patch(t.admin.apiKey, `/orgs/${t.orgId}/members/${t.other.userId}`, { role: "editor" })).status).toBe(200);

    const res = await keyReq(t.admin.apiKey, `/orgs/${t.orgId}/members/${t.other.userId}`, { method: "DELETE" });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("only admin");
    const orgMembers = (await (await keyReq(t.admin.apiKey, `/orgs/${t.orgId}/members`)).json()).members;
    expect(orgMembers.some((m: any) => m.userId === t.other.userId)).toBe(true);
    const driveMembers = (
      await (await keyReq(t.admin.apiKey, `/orgs/${t.orgId}/drives/${driveId}/members`)).json()
    ).members;
    expect(driveMembers.find((m: any) => m.userId === t.other.userId)?.role).toBe("admin");

    // With a second admin on that drive, the removal goes through.
    expect(
      (await post(t.admin.apiKey, `/orgs/${t.orgId}/drives/${driveId}/members`, {
        userId: t.admin.userId, role: "admin",
      })).status
    ).toBeLessThan(300);
    expect(
      (await keyReq(t.admin.apiKey, `/orgs/${t.orgId}/members/${t.other.userId}`, { method: "DELETE" })).status
    ).toBe(200);
  });
});

// --- API key reset routes ---

describe("API key reset routes", () => {
  function keyReq(key: string, path: string, opts?: RequestInit) {
    const headers = new Headers(opts?.headers);
    headers.set("Authorization", `Bearer ${key}`);
    if (opts?.body) headers.set("Content-Type", "application/json");
    return app.request(path, { ...opts, headers });
  }

  async function register(email: string) {
    const res = await jsonPost("/auth/register", { email });
    expect(res.status).toBe(200);
    return res.json() as Promise<{ apiKey: string; userId: string; orgId: string }>;
  }

  test("self-reset returns a fresh key and invalidates the old one", async () => {
    const user = await register("reset-self@example.com");

    const resetRes = await keyReq(user.apiKey, "/auth/reset-key", { method: "POST" });
    expect(resetRes.status).toBe(200);
    const { apiKey: newKey } = await resetRes.json();
    expect(newKey).toMatch(/^af_[0-9a-f]{64}$/);
    expect(newKey).not.toBe(user.apiKey);

    const oldKeyRes = await keyReq(user.apiKey, "/auth/me");
    expect(oldKeyRes.status).toBe(401);

    const newKeyRes = await keyReq(newKey, "/auth/me");
    expect(newKeyRes.status).toBe(200);
    expect((await newKeyRes.json()).email).toBe("reset-self@example.com");
  });

  test("admin reset by an org admin returns an org-scoped key and leaves the member's key working", async () => {
    const admin = await register("reset-admin@example.com");
    const member = await register("reset-member@example.com");

    const orgRes = await keyReq(admin.apiKey, "/orgs", {
      method: "POST",
      body: JSON.stringify({ name: "reset-org" }),
    });
    expect(orgRes.status).toBe(201);
    const orgId = (await orgRes.json()).id;

    const inviteRes = await withAccept(await keyReq(admin.apiKey, `/orgs/${orgId}/members/invite`, {
      method: "POST",
      body: JSON.stringify({ email: "reset-member@example.com", role: "viewer" }),
    }));
    expect(inviteRes.status).toBe(200);

    const resetRes = await keyReq(
      admin.apiKey,
      `/orgs/${orgId}/members/${member.userId}/reset-key`,
      { method: "POST" }
    );
    expect(resetRes.status).toBe(200);
    const body = await resetRes.json();
    expect(body.apiKey).toMatch(/^af_[0-9a-f]{64}$/);
    expect(body.userId).toBe(member.userId);
    expect(body.email).toBe("reset-member@example.com");

    expect(body.orgId).toBe(orgId);

    // The new key is scoped to the org; the member's own key keeps working.
    expect((await keyReq(member.apiKey, "/auth/me")).status).toBe(200);
    expect((await keyReq(body.apiKey, `/orgs/${orgId}`)).status).toBe(200);
    expect((await keyReq(body.apiKey, "/orgs")).status).toBe(403);
  });

  test("a non-admin member gets 403 resetting another member's key", async () => {
    const admin = await register("reset-nonadmin-admin@example.com");
    const viewer = await register("reset-nonadmin-viewer@example.com");
    const target = await register("reset-nonadmin-target@example.com");

    const orgRes = await keyReq(admin.apiKey, "/orgs", {
      method: "POST",
      body: JSON.stringify({ name: "reset-nonadmin-org" }),
    });
    const orgId = (await orgRes.json()).id;

    for (const email of ["reset-nonadmin-viewer@example.com", "reset-nonadmin-target@example.com"]) {
      const res = await withAccept(await keyReq(admin.apiKey, `/orgs/${orgId}/members/invite`, {
        method: "POST",
        body: JSON.stringify({ email, role: "viewer" }),
      }));
      expect(res.status).toBe(200);
    }

    const resetRes = await keyReq(
      viewer.apiKey,
      `/orgs/${orgId}/members/${target.userId}/reset-key`,
      { method: "POST" }
    );
    expect(resetRes.status).toBe(403);
  });

  test("a caller outside the org gets 404", async () => {
    const admin = await register("reset-outside-admin@example.com");
    const target = await register("reset-outside-target@example.com");
    const outsider = await register("reset-outside-outsider@example.com");

    const orgRes = await keyReq(admin.apiKey, "/orgs", {
      method: "POST",
      body: JSON.stringify({ name: "reset-outside-org" }),
    });
    const orgId = (await orgRes.json()).id;
    await withAccept(await keyReq(admin.apiKey, `/orgs/${orgId}/members/invite`, {
      method: "POST",
      body: JSON.stringify({ email: "reset-outside-target@example.com", role: "viewer" }),
    }));

    const resetRes = await keyReq(
      outsider.apiKey,
      `/orgs/${orgId}/members/${target.userId}/reset-key`,
      { method: "POST" }
    );
    expect(resetRes.status).toBe(404);
  });

  test("an admin reset for a non-member userId gets 404", async () => {
    const admin = await register("reset-nonmember-admin@example.com");
    const stranger = await register("reset-nonmember-stranger@example.com");

    const orgRes = await keyReq(admin.apiKey, "/orgs", {
      method: "POST",
      body: JSON.stringify({ name: "reset-nonmember-org" }),
    });
    const orgId = (await orgRes.json()).id;

    const resetRes = await keyReq(
      admin.apiKey,
      `/orgs/${orgId}/members/${stranger.userId}/reset-key`,
      { method: "POST" }
    );
    expect(resetRes.status).toBe(404);
  });
});
