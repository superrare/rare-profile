import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { parsePasswordInput, readPasswordStdin } from "../src/cli/private-password.js";
import { createProfileClient } from "../src/sdk/index.js";

for (const password of ["a".repeat(12), "a".repeat(72), "🔑🔑🔑", "é".repeat(36), "  password with spaces  ", "first\nsecond-line", "\uFEFFpassword-123"]) {
  test(`password preserves UTF-8 bytes: ${Buffer.byteLength(password)}`, async () => {
    for (const suffix of ["", "\n", "\r\n"]) {
      assert.deepEqual(parsePasswordInput(Buffer.from(password + suffix)), {ok:true, password});
      assert.equal(await readPasswordStdin(Readable.from([Buffer.from(password + suffix)])), password);
    }
  });
}
for (const bytes of [Buffer.from("short"), Buffer.from("a".repeat(73)), Buffer.from("🔑".repeat(19)), Buffer.from("password\0invalid"), Buffer.from([0xff, 0xff])]) {
  test(`reject invalid password input (${bytes.length} bytes)`, async () => {
    assert.equal(parsePasswordInput(bytes).ok, false);
    await assert.rejects(readPasswordStdin(Readable.from([bytes])));
  });
}
test("stdin is bounded and refuses a visible terminal", async () => {
  await assert.rejects(readPasswordStdin(Readable.from([Buffer.alloc(1000)])), /exceeds/);
  const input = Readable.from([]) as Readable & {isTTY:boolean}; input.isTTY = true;
  await assert.rejects(readPasswordStdin(input), /Pipe/);
});

test("SDK sends Unicode secret only in header, refuses redirects, retains it through one auth retry", async () => {
  let uploads = 0, exchanges = 0;
  const password = "🔑🔑🔑";
  const client = createProfileClient({baseUrl:"https://studio.example", token:"pat", fetchImpl:async (input, init) => {
    const url = String(input);
    assert.ok(!url.includes(password) && !url.includes(encodeURIComponent(password)));
    if (url.endsWith("/auth/cli/exchange")) {
      exchanges++;
      return Response.json({sessionToken:`session-${exchanges}`});
    }
    uploads++;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("X-Studio-Private-Password"), encodeURIComponent(password));
    assert.equal(headers.get("Authorization"), `Bearer session-${exchanges}`);
    assert.equal(init?.redirect, "error");
    assert.deepEqual(init?.body, new Uint8Array([1,2,3]));
    return uploads === 1 ? Response.json({error:"expired"}, {status:401}) : Response.json({id:"private-app"});
  }});
  await client.apps.add({storefrontId:"store",title:"Private",price:"0",bytes:new Uint8Array([1,2,3]),privatePassword:password});
  assert.equal(uploads,2); assert.equal(exchanges,2);
});

test("SDK rejects malformed/paid private uploads before any network call", () => {
  const client = createProfileClient({baseUrl:"https://studio.example",fetchImpl:async()=>{throw Error("unexpected network");}});
  for (const password of ["short", "a".repeat(73), "password-123\0", "password-123\uD800"]) {
    assert.throws(()=>client.apps.add({storefrontId:"s",title:"T",price:"0",bytes:new Uint8Array(),privatePassword:password}));
  }
  assert.throws(()=>client.apps.add({storefrontId:"s",title:"T",price:"1",bytes:new Uint8Array(),privatePassword:"password-123"}));
});
