import { afterEach, expect, it, vi } from "vitest";
import { describeDriveAccess } from "../src/preflight";
import { UNCREATED_FILE_ID } from "../src/creation";

const token = async () => "test";
afterEach(() => { vi.unstubAllGlobals(); });

it("describes the bound spreadsheet even before a read, retaining groups without expanding them", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ permissions: [
    { id: "1", role: "reader", type: "user", emailAddress: "ada@example.com" },
    { id: "2", role: "writer", type: "group", emailAddress: "team@example.com" },
    { id: "3", role: "reader", type: "domain", domain: "example.org", allowFileDiscovery: false },
    { id: "4", role: "reader", type: "user", deleted: true },
  ] }));
  expect(await describeDriveAccess(token, { kind: "spreadsheet", fileId: "sheet" }, [])).toEqual({
    bindingAccess: { kind: "principals", principals: [
      { kind: "email", email: "ada@example.com" }, { kind: "group", email: "team@example.com" },
      { kind: "domain", domain: "example.org" },
    ] },
    url: "https://docs.google.com/spreadsheets/d/sheet/edit", subresources: [],
  });
});

it("unions published grants across pages without treating view-only grants as file access", async () => {
  const views: (string | null)[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const params = new URL(input).searchParams;
    views.push(params.get("includePermissionsForView"));
    return Response.json(params.has("pageToken") ? { permissions: [
      { view: "published", type: "domain", domain: "partner.example", role: "reader" },
      { view: "published", type: "group", emailAddress: "team@example.com", role: "publishedReader" },
      { view: "published", type: "anyone", deleted: true },
    ] } : { nextPageToken: "more", permissions: [
      { id: "1", type: "user", role: "owner", emailAddress: "ada@example.com" },
    ] });
  });
  const sheet = { kind: "spreadsheet" as const, fileId: "sheet1" };
  const owner = { kind: "email", email: "ada@example.com" };
  expect((await describeDriveAccess(token, sheet, [])).bindingAccess)
    .toEqual({ kind: "principals", principals: [owner] });
  expect((await describeDriveAccess(token, sheet, [], "disclosure")).bindingAccess).toEqual({
    kind: "principals", principals: [owner, { kind: "domain", domain: "partner.example" },
      { kind: "group", email: "team@example.com" }],
  });
  expect(views).toEqual([null, null, "published", "published"]);
});

it("does not treat only seeing a published view as complete file permissions", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ permissions: [
    { view: "published", type: "domain", domain: "partner.example", role: "publishedReader" },
  ] }));
  const result = await describeDriveAccess(token, { kind: "document", fileId: "doc1" }, [], "disclosure");
  expect(result.bindingAccess).toEqual({
    kind: "principals", principals: [{ kind: "domain", domain: "partner.example" }], incomplete: true,
  });
});

it("does not infer disclosure from a parent folder or retry with observation on a refused lookup", async () => {
  const fetch = vi.fn(async () => new Response("Forbidden", { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  const result = await describeDriveAccess(token, { kind: "folder", fileId: "root1" },
      ["drive/folder/root1", "drive/content/file1"], "disclosure");
  expect(result).toEqual({ purpose: "disclosure", subresources: [{
    subresourceId: "drive/content/file1", access: { kind: "unknown" }, url: "https://drive.google.com/file/d/file1/view",
  }] });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("keeps explicit grants but cannot rule out members of a Workspace target audience", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ permissions: [
    { id: "1", role: "reader", type: "domain", domain: "team.Audience.GoogleDomains.com" },
    { id: "2", role: "reader", type: "user", emailAddress: "ada@example.com" },
  ] }));
  const result = await describeDriveAccess(token, { kind: "file", fileId: "file1" }, []);
  expect(result.bindingAccess).toEqual({
    kind: "principals", principals: [{ kind: "email", email: "ada@example.com" }], incomplete: true,
  });
});

it("looks up a file once, isolates a viewer 403 and does not infer download rights", async () => {
  const fetch = vi.fn(async (url: string) => String(url).includes("/hidden/")
    ? new Response("Forbidden", { status: 403 })
    : Response.json({ permissions: [{ id: "1", type: "anyone", role: "reader", allowFileDiscovery: false }] }));
  vi.stubGlobal("fetch", fetch);
  const description = await describeDriveAccess(token, { kind: "file", fileId: "file1" }, [
    "drive/file/file1", "drive/content/file1", "drive/file/hidden", "legacy",
  ]);
  expect(fetch).toHaveBeenCalledTimes(2);
  const everyone = { kind: "principals", principals: [{ kind: "everyone" }] };
  expect(description.bindingAccess).toEqual(everyone);
  expect(description.subresources).toEqual([
    { subresourceId: "drive/file/file1", access: everyone, url: description.url },
    { subresourceId: "drive/file/hidden", access: { kind: "unknown" }, url: "https://drive.google.com/file/d/hidden/view" },
  ]);
});

it.each([false, true])("distinguishes folder metadata from listing access (grant deleted: %s)", async deleted => {
  const fetch = vi.fn(async () => Response.json({ permissions: [
    { id: "1", type: "user", role: "reader", emailAddress: "ada@example.com" },
    { id: "2", type: "user", role: "reader", emailAddress: "bob@example.com", view: "metadata", deleted },
  ] }));
  vi.stubGlobal("fetch", fetch);
  const result = await describeDriveAccess(token, undefined, ["drive/file/root1", "drive/folder/root1"]);
  const access = { kind: "principals", principals: [{ kind: "email", email: "ada@example.com" }] };
  const url = "https://drive.google.com/drive/folders/root1";
  expect(result.subresources).toEqual([
    { subresourceId: "drive/file/root1", access: deleted ? access : { ...access, incomplete: true }, url },
    { subresourceId: "drive/folder/root1", access, url },
  ]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("keeps grants from earlier pages when a folder's next page fails", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ nextPageToken: "more", permissions: [
      { id: "1", type: "user", role: "reader", emailAddress: "ada@example.com" },
    ] }))
    .mockResolvedValueOnce(new Response(null, { status: 400 })));
  const result = await describeDriveAccess(token, undefined, ["drive/folder/root1"]);
  expect(result.subresources).toEqual([{
    subresourceId: "drive/folder/root1", url: "https://drive.google.com/drive/folders/root1",
    access: { kind: "principals", principals: [{ kind: "email", email: "ada@example.com" }], incomplete: true },
  }]);
});

it("bounds file fan-out, omits unprocessed IDs and keeps partial permission lists inconclusive", async () => {
  const fetch = vi.fn(async () => Response.json({ permissions: [
    { id: "1", type: "user", role: "reader", emailAddress: "ada@example.com" },
  ], nextPageToken: "more" }));
  vi.stubGlobal("fetch", fetch);
  expect(await describeDriveAccess(token, { kind: "file", fileId: UNCREATED_FILE_ID }, [])).toEqual({});
  expect(fetch).not.toHaveBeenCalled();
  const result = await describeDriveAccess(token, undefined,
      Array.from({ length: 21 }, (_, i) => "drive/file/id" + i));
  expect(result.subresources).toHaveLength(20);
  expect(result.subresources?.[0]?.access).toMatchObject({ kind: "principals", incomplete: true });
  expect(fetch).toHaveBeenCalledTimes(20 * 5);
});
