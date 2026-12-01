import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTransport } from "../src/sdk/transport.js";
import { ProfileApiError } from "../src/sdk/errors.js";
import { makeAppsDomain, parseAppSourceHeaders } from "../src/sdk/domains/apps.js";
import { createProfileClient, type ProfileClient } from "../src/sdk/index.js";
import { appCommand, formatCollaborators } from "../src/cli/commands/app.js";
import { UsageError } from "../src/cli/commands/registry.js";

const zip = new Uint8Array([80, 75, 3, 4, 1, 2, 3]);
const listing = {
  role: "owner",
  collaborators: [{ username: "alice", displayName: "Alice", addedAt: "2026-11-04T00:00:00Z" }],
};

function studio(responses: Array<() => Response>) {
  const calls: Array<{ url: string; method: string; body: unknown; authorization: string | null }> = [];
  let index = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: input instanceof Request ? input.url : String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      authorization: headers.get("authorization"),
    });
    const respond = responses[Math.min(index, responses.length - 1)]!;
    index++;
    return respond();
  };
  let token = "jwt-1";
  const transport = createTransport({ baseUrl: "https://studio.test", fetchImpl, getToken: () => token, refresh: async () => (token = "jwt-2") });
  return { apps: makeAppsDomain(transport), calls };
}

const zipResponse = (headers: Record<string, string>) => () => new Response(zip, { status: 200, headers: { "content-type": "application/zip", ...headers } });
const json = (status: number, body: unknown) => () => Response.json(body, { status });

test("apps.download returns the ZIP bytes and the metadata Studio sends with them", async () => {
  const { apps, calls } = studio([zipResponse({
    "content-disposition": 'attachment; filename="team-game-v4.zip"',
    "x-studio-source": "original",
    "x-studio-deployment-version": "4",
  })]);
  const download = await apps.download({ productId: "app/1" });
  assert.deepEqual(download.bytes, zip);
  assert.equal(download.fileName, "team-game-v4.zip");
  assert.equal(download.version, 4);
  assert.equal(download.rebuilt, false);
  assert.equal(calls[0]!.url, "https://studio.test/api/apps/app%2F1/source");
  assert.equal(calls[0]!.authorization, "Bearer jwt-1");
});

test("apps.download refreshes an expired session once", async () => {
  const { apps, calls } = studio([json(401, { error: "Unauthorized" }), zipResponse({})]);
  const download = await apps.download({ productId: "app-1" });
  assert.deepEqual(download.bytes, zip);
  assert.deepEqual(calls.map((call) => call.authorization), ["Bearer jwt-1", "Bearer jwt-2"]);
});

test("apps.download surfaces Studio's error message", async () => {
  const { apps } = studio([json(404, { error: "App not found or not yours" })]);
  await assert.rejects(apps.download({ productId: "app-1" }), (error: unknown) =>
    error instanceof ProfileApiError && error.status === 404 && error.message.includes("App not found or not yours"));
});

for (const unsafe of ["../evil.zip", "..\\evil.zip", "C:evil.zip", "..", ".hidden.zip"]) {
  test(`parseAppSourceHeaders replaces the unsafe file name ${unsafe}`, () => {
    const headers = new Headers({ "content-disposition": `attachment; filename="${unsafe}"`, "x-studio-source": "rebuilt" });
    assert.deepEqual(parseAppSourceHeaders("app-1", headers), { fileName: "app-app-1.zip", version: null, rebuilt: true });
  });
}

test("collaborator methods call the collaborators endpoint with the right verbs", async () => {
  const { apps, calls } = studio([json(200, listing)]);
  assert.deepEqual(await apps.collaborators.list({ productId: "app-1" }), listing);
  await apps.collaborators.add({ productId: "app-1", username: "alice" });
  await apps.collaborators.remove({ productId: "app-1", username: "alice" });
  assert.deepEqual(calls.map(({ method, url, body }) => [method, url, body]), [
    ["GET", "https://studio.test/api/apps/app-1/collaborators", undefined],
    ["POST", "https://studio.test/api/apps/app-1/collaborators", { username: "alice" }],
    ["DELETE", "https://studio.test/api/apps/app-1/collaborators", { username: "alice" }],
  ]);
});

test("formatCollaborators lists usernames or says there are none", () => {
  assert.equal(formatCollaborators({ role: "owner", collaborators: [] }), "No collaborators yet.");
  assert.equal(formatCollaborators({ role: "owner", collaborators: [
    { username: "alice", displayName: "Alice", addedAt: "x" },
    { username: null, displayName: null, addedAt: "y" },
  ] }), "@alice (Alice), (former user)");
  assert.equal(formatCollaborators({ role: "owner", collaborators: [
    { username: "alice", displayName: "Al\r\nice\n", addedAt: "x" },
  ] }), "@alice (Al ice)");
});

function studioClient(sourceHeaders: Record<string, string> = { "x-studio-source": "original", "x-studio-deployment-version": "4" }) {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    const method = init?.method ?? "GET";
    if (path === "/auth/cli/exchange") return Response.json({ sessionToken: "jwt-1" });
    requests.push({ method, path, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (path === "/api/apps/app-1/source") return zipResponse(sourceHeaders)();
    if (path === "/api/apps/app-1/collaborators") return Response.json(listing);
    return Response.json({ error: "Not found" }, { status: 404 });
  };
  return { client: createProfileClient({ baseUrl: "https://studio.test", token: "slk_test", fetchImpl }), requests };
}

const ctx = (client: ProfileClient, positionals: string[], flags: Record<string, string | boolean> = {}) => ({
  client,
  args: { positionals, flags },
  json: true,
  baseUrl: "https://studio.test",
});

test("app download writes the ZIP and refuses to overwrite without --force", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rare-test-download-"));
  const out = join(dir, "current.zip");
  try {
    const { client, requests } = studioClient();
    const result = await appCommand(ctx(client, ["app", "download", "app-1"], { out }));
    assert.deepEqual(requests[0], { method: "GET", path: "/api/apps/app-1/source", body: undefined });
    assert.deepEqual(new Uint8Array(readFileSync(out)), zip);
    assert.deepEqual(result.data, { productId: "app-1", path: out, bytes: zip.byteLength, version: 4, rebuilt: false });
    assert.equal(result.human(result.data), `Saved ${out} (v4).`);
    writeFileSync(out, "keep me");
    await assert.rejects(appCommand(ctx(client, ["app", "download", "app-1"], { out })), UsageError);
    assert.equal(readFileSync(out, "utf8"), "keep me");
    await appCommand(ctx(client, ["app", "download", "app-1"], { out, force: true }));
    assert.deepEqual(new Uint8Array(readFileSync(out)), zip);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("app download warns that a rebuilt ZIP has no server-verifier.js", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rare-test-download-"));
  const out = join(dir, "rebuilt.zip");
  try {
    const { client } = studioClient({ "x-studio-source": "rebuilt", "x-studio-deployment-version": "2" });
    const result = await appCommand(ctx(client, ["app", "download", "app-1"], { out }));
    assert.equal(result.data.rebuilt, true);
    assert.match(result.human(result.data), /rebuilt from the deployed files and has no server-verifier\.js/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("app download requires a product ID and a value for --out", async () => {
  const { client, requests } = studioClient();
  await assert.rejects(appCommand(ctx(client, ["app", "download"])), UsageError);
  await assert.rejects(appCommand(ctx(client, ["app", "download", "app-1"], { out: true })), UsageError);
  assert.equal(requests.length, 0);
});

test("collaborator removal re-sends its body after a session refresh", async () => {
  const { apps, calls } = studio([json(401, { error: "Unauthorized" }), json(200, listing)]);
  await apps.collaborators.remove({ productId: "app-1", username: "alice" });
  assert.deepEqual(calls.map(({ method, body, authorization }) => [method, body, authorization]), [
    ["DELETE", { username: "alice" }, "Bearer jwt-1"],
    ["DELETE", { username: "alice" }, "Bearer jwt-2"],
  ]);
});

test("app collaborator routes list, add and remove", async () => {
  const { client, requests } = studioClient();
  const listed = await appCommand(ctx(client, ["app", "collaborator", "list", "app-1"]));
  await appCommand(ctx(client, ["app", "collaborator", "add", "app-1", "alice"]));
  await appCommand(ctx(client, ["app", "collaborator", "remove", "app-1", "alice"]));
  assert.equal(listed.human(listed.data), "@alice (Alice)");
  assert.deepEqual(requests, [
    { method: "GET", path: "/api/apps/app-1/collaborators", body: undefined },
    { method: "POST", path: "/api/apps/app-1/collaborators", body: { username: "alice" } },
    { method: "DELETE", path: "/api/apps/app-1/collaborators", body: { username: "alice" } },
  ]);
});

for (const positionals of [
  ["app", "collaborator", "list"],
  ["app", "collaborator", "add", "app-1"],
  ["app", "collaborator", "invite", "app-1", "alice"],
]) test(`app ${positionals.slice(1).join(" ")} is a usage error`, async () => {
  const { client, requests } = studioClient();
  await assert.rejects(appCommand(ctx(client, positionals)), UsageError);
  assert.equal(requests.length, 0);
});
