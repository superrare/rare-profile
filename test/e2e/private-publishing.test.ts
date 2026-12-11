import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { runCli, withTempHome, parseJsonStdout } from "../helpers/cli.js";
import { startMockServer } from "../helpers/mock-server.js";

async function fixture(home: string, capability: unknown, deniedUpload = false) {
  const server = await startMockServer({
    "/auth/cli/exchange": () => ({json:{sessionToken:"session"}}),
    "/api/app-deploy": (_, request) => {
      if (request.headers.authorization !== "Bearer session") return {status:401,json:{error:"unauthorized"}};
      if (request.method === "GET") return capability === "unavailable"
        ? {status:503,json:{error:"unavailable"}} : {json:{privatePublishing:capability}};
      return deniedUpload ? {status:403,json:{error:"Admin access required"}} : {json:{id:"app",is_private:!!request.headers["x-studio-private-password"]}};
    },
  });
  const config = join(home,".rare-profile","config.json");
  await mkdir(join(home,".rare-profile"),{recursive:true});
  await writeFile(config,JSON.stringify({token:"pat",baseUrl:server.url}));
  const zip = join(home,"app.zip");
  await writeFile(zip,zipSync({"index.html":strToU8("hello")}));
  return {server,config,args:["app","deploy","--store","s","--title","T","--price","0","--zip",zip]};
}

for (const capability of [true, false, "true", "unavailable"]) {
  test(`built help surfaces private options only for boolean permission: ${capability}`, () => withTempHome(async home => {
    const {server,args} = await fixture(home,capability);
    try {
      for (const command of [["help","app"], ["app","--help"], [...args,"--help"], ["help","app","--json"]]) {
        const result = await runCli(command,{home});
        assert.equal(result.code,0,result.stdout);
        assert.equal(result.stdout.includes("--password-stdin"), capability === true);
      }
      assert.equal(server.requests.filter(r=>r.path === "/api/app-deploy" && r.method === "POST").length,0);
    } finally {await server.close();}
  }));
}
test("signed-out help hides private publishing", () => withTempHome(async home => {
  const result = await runCli(["help","app"],{home});
  assert.equal(result.code,0); assert.ok(!result.stdout.includes("--private"));
}));

test("built CLI deploys a private ZIP without printing or persisting its Unicode password", () => withTempHome(async home => {
  const {server,args,config} = await fixture(home,true);
  try {
    const before = await readFile(config,"utf8");
    const password = "🔑🔑🔑";
    const result = await runCli([...args,"--private","--password-stdin","--json"],{home,input:password+"\r\n"});
    assert.equal(result.code,0,result.stdout);
    assert.equal(parseJsonStdout<any>(result).data.is_private,true);
    assert.ok(!result.stdout.includes(password) && !result.stderr.includes(password));
    assert.equal(await readFile(config,"utf8"),before);
    const uploads = server.requests.filter(r=>r.path === "/api/app-deploy" && r.method === "POST");
    assert.equal(uploads.length,1);
    assert.equal(uploads[0].headers["x-studio-private-password"],encodeURIComponent(password));
    assert.ok(!uploads[0].url.includes("password"));
  } finally {await server.close();}
}));

for (const capability of [false,"true","unavailable"]) {
  test(`private deploy fails closed before file/stdin access: ${capability}`, () => withTempHome(async home => {
    const {server,args} = await fixture(home,capability);
    args[args.length-1] = "/nonexistent.zip";
    try {
      const result = await runCli([...args,"--private","--password-stdin","--json"],{home});
      assert.notEqual(result.code,0);
      assert.ok(!result.stdout.includes("Cannot read file") && !result.stdout.includes("Password must"));
      assert.equal(server.requests.filter(r=>r.path === "/api/app-deploy" && r.method === "POST").length,0);
    } finally {await server.close();}
  }));
}
test("revoked capability never falls back to a public upload", () => withTempHome(async home => {
  const {server,args} = await fixture(home,true,true);
  try {
    const result = await runCli([...args,"--private","--password-stdin","--json"],{home,input:"password-123"});
    assert.equal(result.code,1,result.stdout);
    assert.match(result.stdout,/403/);
    const uploads = server.requests.filter(r=>r.path === "/api/app-deploy" && r.method === "POST");
    assert.equal(uploads.length,1); assert.ok(uploads[0].headers["x-studio-private-password"]);
  } finally {await server.close();}
}));

test("invalid option combinations never publish; public deployments remain unchanged", () => withTempHome(async home => {
  const {server,args} = await fixture(home,true);
  try {
    for (const flags of [["--private"],["--password-stdin"],["--private=false","--password-stdin"],["--private","--password-stdin=false"],["--password","do-not-echo-this"],["--private-password","do-not-echo-this"]]) {
      const result = await runCli([...args,...flags,"--json"],{home});
      assert.equal(result.code,2,result.stdout);
      assert.ok(!result.stdout.includes("do-not-echo-this"));
    }
    for (const input of ["short","x".repeat(73),"bad\0password-123"]) {
      const result = await runCli([...args,"--private","--password-stdin","--json"],{home,input});
      assert.equal(result.code,2,result.stdout);
    }
    const update = await runCli(["app","update","id","--zip","/missing","--private","--json"],{home});
    assert.equal(update.code,2);
    assert.equal(server.requests.filter(r=>r.method === "POST" && r.path === "/api/app-deploy").length,0);
    server.requests.length = 0;
    const result = await runCli([...args,"--json"],{home});
    assert.equal(result.code,0,result.stdout);
    assert.equal(parseJsonStdout<any>(result).data.is_private,false);
    assert.equal(server.requests.filter(r=>r.path === "/api/app-deploy" && r.method === "GET").length,0);
  } finally {await server.close();}
}));
