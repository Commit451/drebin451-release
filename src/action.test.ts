import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { createServer, IncomingHttpHeaders, sensitiveHeaders } from "node:http2";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, TestContext } from "node:test";

const apiKey = "drb_ci_dummy_key_for_tests";
const oldId = "3b15bbd5-5B76-4078-84b0-db5d4839d029";
const build = Buffer.from([0, 255, 80, 75, 3, 4, 17, 0, 42]);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAAAAABX3VL4AAAADklEQVR42mNsYGBiYAAAApIAhOoU7S4AAAAASUVORK5CYII=", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAACAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z", "base64");
const version = {
  id: "7cf44f4a-67e8-4566-894e-86fdd4c61da6",
  appId: "owner:project:Desk.Dev-mac_2",
  applicationId: "project:Desk.Dev-mac_2",
  versionName: "v2.1 β",
  fileName: "Build 你好.dmg",
  fileSizeBytes: build.length,
};
const file = { "file-path": version.fileName };
const project = { ...file, "project-id": "Desk.Dev-mac_2" };
const base64 = (value: string) => Buffer.from(value).toString("base64");

type Reply = { status?: number; policy?: string; body?: string; location?: string; hang?: boolean };

/** Exercise the checked-in entry point with real runner-style inputs, outputs and a loopback h2c server. */
async function fixture(t: TestContext, ...replies: Reply[]) {
  const dir = await mkdtemp(join(tmpdir(), "drebin451-action-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const put = (name: string, data: Buffer = build) => writeFile(join(dir, name), data);
  await Promise.all([put(version.fileName), put("app.apk"), put("APP.ApK"), put("icon.png", png)]);

  const requests: { headers: IncomingHttpHeaders; body: Buffer }[] = [];
  const server = createServer();
  server.on("stream", (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("error", () => {}); // Clients can cancel e.g. an oversized response.
    stream.on("end", () => {
      const reply = replies[requests.length] ?? {};
      requests.push({ headers, body: Buffer.concat(chunks) });
      if (reply.hang) return;
      stream.respond({
        ":status": reply.status ?? 201,
        "content-type": "application/json",
        ...(reply.policy && { "x-upload-policy": reply.policy }),
        ...(reply.location && { location: reply.location }),
      });
      stream.end(reply.body ?? JSON.stringify(version));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/apps`;

  async function invoke(inputs: Record<string, string>) {
    const output = join(dir, "output");
    const summary = join(dir, "summary");
    await Promise.all([writeFile(output, ""), writeFile(summary, "")]);
    // Do not inherit any input or secret from the shell running npm test.
    const env: NodeJS.ProcessEnv = {
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      "INPUT_API-KEY": apiKey,
      "INPUT_UPLOAD-URL": url,
      "INPUT_TIMEOUT-SECONDS": "4",
    };
    for (const [key, value] of Object.entries(inputs)) env[`INPUT_${key.toUpperCase()}`] = value;
    const child = spawn(process.execPath, [join(__dirname, "../dist/index.js")], { cwd: dir, env, timeout: 8000 });
    let log = "";
    child.stdout.on("data", (chunk) => { log += chunk; });
    child.stderr.on("data", (chunk) => { log += chunk; });
    const [code, signal] = await once(child, "close");
    assert.equal(signal, null, `Action terminated by ${signal}: ${log}`);
    const raw = await readFile(output, "utf8");
    const markdown = await readFile(summary, "utf8");
    assert.ok(![log, raw, markdown].some((text) => text.includes(apiKey)), "API key must stay private");
    const outputs: Record<string, string> = {};
    for (const match of raw.matchAll(/^([\w-]+)<<(\w+)\r?\n([\s\S]*?)\r?\n\2\r?$/gm)) outputs[match[1]] = match[3];
    return { code, log, outputs, markdown };
  }
  return { dir, put, requests, invoke, url };
}

test("dist: both APK inputs retain the legacy headers and all eight outputs; APK policies need no project ID", async (t) => {
  const apk = { ...version, applicationId: "com.example.app", versionName: "1.2", versionCode: 42, fileName: "app.apk" };
  const body = JSON.stringify(apk);
  const { invoke, requests } = await fixture(t, { body }, { body, policy: "replace" }, { body, policy: "keep-latest" });
  const legacy = await invoke({ "apk-path": "app.apk", note: "  Hello ☃  " });
  assert.equal(legacy.code, 0, legacy.log);
  assert.deepEqual(legacy.outputs, {
    "response-json": body, "version-id": apk.id, "app-id": apk.appId, "application-id": apk.applicationId,
    "version-name": "1.2", "version-code": "42", "file-name": "app.apk", "file-size-bytes": String(build.length),
  });
  assert.match(legacy.markdown, /1\.2 \(42\)/);
  assert.equal((await invoke({ "file-path": "APP.ApK", "replace-version-id": oldId })).code, 0);
  assert.equal((await invoke({ "apk-path": "app.apk", "keep-latest": "true" })).code, 0);
  assert.deepEqual(requests.map((r) => r.headers[":path"]), ["/v1/apps", `/v1/apps?replaceVersionId=${oldId}`, "/v1/apps?keepLatest=true"]);
  assert.equal(requests[0].headers["x-upload-note-base64"], base64("Hello ☃"));
  assert.equal(requests[1].headers["x-apk-file-name-base64"], base64("APP.ApK"));
  for (const { headers, body } of requests) {
    assert.equal(headers[":method"], "POST");
    assert.equal(headers["content-type"], "application/vnd.android.package-archive");
    assert.equal(headers["x-api-key"], apiKey);
    assert.ok(headers["x-apk-file-name-base64"]);
    for (const name of ["x-file-name-base64", "x-project-id", "x-project-name-base64", "x-version-name-base64"]) {
      assert.equal(headers[name], undefined);
    }
    assert.deepEqual(body, build);
  }
});

test("dist: an APK can override its extracted icon without changing its manifest identity", async (t) => {
  const body = JSON.stringify({ ...version, appId: "owner:com.game", applicationId: "com.game", fileName: "app.apk" });
  const { invoke, requests } = await fixture(t, { body }, { body: "{}" });
  const result = await invoke({ "apk-path": "app.apk", "icon-path": "icon.png" });
  assert.equal(result.code, 0, result.log);
  assert.deepEqual(requests.map((r) => r.headers[":path"]), ["/v1/apps", "/v1/apps/owner:com.game/icon"]);
  assert.deepEqual(requests[1].body, png);
});

test("dist: a DMG uses UTF-8 metadata and keepLatest, then posts a separate icon without the policy", async (t) => {
  const { invoke, url, requests } = await fixture(t, { policy: "keep-latest" }, { status: 200, body: '{"id":"owner:project:Desk.Dev-mac_2"}' });
  const result = await invoke({
    ...project, "project-name": "Büro 🚀", "version-name": version.versionName, "keep-latest": "true",
    note: "A build\n新", "icon-path": "icon.png", "upload-url": `${url}?source=ci`,
  });
  assert.equal(result.code, 0, result.log);
  assert.deepEqual(result.outputs, {
    "response-json": JSON.stringify(version), "version-id": version.id, "app-id": version.appId,
    "application-id": version.applicationId, "version-name": version.versionName, "version-code": "0",
    "file-name": version.fileName, "file-size-bytes": String(build.length),
  });
  assert.match(result.markdown, /project:Desk\.Dev-mac_2/);
  assert.doesNotMatch(result.markdown, /\(0\)/);
  assert.equal(requests.length, 2);
  const [{ headers, body }, icon] = requests;
  assert.equal(headers[":path"], "/v1/apps?source=ci&keepLatest=true");
  assert.equal(headers["x-project-id"], "Desk.Dev-mac_2");
  assert.equal(headers["x-project-name-base64"], base64("Büro 🚀"));
  assert.equal(headers["x-version-name-base64"], base64(version.versionName));
  assert.equal(headers["x-upload-note-base64"], base64("A build\n新"));
  assert.equal(headers["x-file-name-base64"], base64(version.fileName));
  assert.equal(headers["x-apk-file-name-base64"], undefined);
  assert.deepEqual(body, build);
  assert.equal(icon.headers[":path"], "/v1/apps/owner:project:Desk.Dev-mac_2/icon?source=ci");
  assert.deepEqual(icon.body, png);
  for (const { headers, body } of requests) {
    assert.equal(headers[":method"], "POST");
    assert.equal(headers["x-api-key"], apiKey);
    assert.ok(Reflect.get(headers, sensitiveHeaders)?.includes("x-api-key"));
    assert.equal(headers["content-length"], String(body.length));
    assert.equal(headers["content-type"], "application/octet-stream");
  }
  assert.deepEqual(Object.keys(icon.headers).filter((h) => h.startsWith("x-")), ["x-api-key"]);
});

test("dist: a ZIP is opaque and lets the server derive identity and version by default", async (t) => {
  const name = "nightly.zip";
  const { put, invoke, requests } = await fixture(t, { body: JSON.stringify({
    ...version, applicationId: "project:nightly", versionName: name, versionCode: 0, fileName: name,
  }) });
  await put(name);
  const result = await invoke({ "file-path": name });
  assert.equal(result.code, 0, result.log);
  assert.equal(result.outputs["application-id"], "project:nightly");
  assert.equal(result.outputs["version-name"], name);
  assert.equal(result.outputs["version-code"], "0");
  assert.equal(requests.length, 1);
  const [{ headers, body }] = requests;
  assert.equal(headers[":path"], "/v1/apps");
  assert.equal(headers["x-file-name-base64"], base64(name));
  assert.equal(headers["content-type"], "application/octet-stream");
  for (const key of ["x-project-id", "x-project-name-base64", "x-version-name-base64"]) assert.equal(headers[key], undefined);
  assert.deepEqual(body, build);
});

test("dist: project and display names accept the exact limits before UTF-8 encoding", async (t) => {
  const { invoke, requests } = await fixture(t);
  const id = "A".repeat(100);
  const label = "é".repeat(128);
  const result = await invoke({ ...file, "project-id": id, "project-name": label, "version-name": label });
  assert.equal(result.code, 0, result.log);
  assert.equal(requests[0].headers["x-project-id"], id);
  assert.equal(requests[0].headers["x-project-name-base64"], base64(label));
  assert.equal(requests[0].headers["x-version-name-base64"], base64(label));
});

test("dist: replace passes one exact UUID, returns the new ID or surfaces a 404 without retries", async (t) => {
  const { invoke, requests } = await fixture(t, { policy: "replace" }, { status: 404, body: "not found" });
  const inputs = { ...project, "keep-latest": "false", "replace-version-id": oldId };
  const replaced = await invoke(inputs);
  assert.equal(replaced.code, 0, replaced.log);
  assert.equal(replaced.outputs["version-id"], version.id);
  const missing = await invoke(inputs);
  assert.equal(missing.code, 1);
  assert.match(missing.log, /HTTP 404/);
  assert.doesNotMatch(missing.log, /X-Upload-Policy/);
  assert.equal(requests.length, 2);
  for (const { headers } of requests) {
    assert.equal(headers[":method"], "POST");
    assert.equal(headers[":path"], `/v1/apps?replaceVersionId=${oldId}`);
  }
});

test("dist: missing or wrong policy acknowledgement fails even on 201, with no second request", async (t) => {
  const { invoke, requests } = await fixture(t, {}, { policy: "keep-latest" });
  const icon = { ...project, "icon-path": "icon.png" };
  const latest = await invoke({ ...icon, "keep-latest": "true" });
  const replace = await invoke({ ...icon, "replace-version-id": oldId });
  assert.match(latest.log, /X-Upload-Policy: keep-latest/);
  assert.match(replace.log, /X-Upload-Policy: replace/);
  for (const result of [latest, replace]) {
    assert.equal(result.code, 1);
    assert.match(result.log, /may have appended/);
    assert.deepEqual(result.outputs, {});
  }
  assert.equal(requests.length, 2);
});

test("dist: an incomplete response or a replacement without a new ID is not reported as success", async (t) => {
  const { invoke, requests } = await fixture(t, { body: '{"partial":' }, {
    policy: "replace", body: JSON.stringify({ ...version, id: oldId.toLowerCase() }),
  });
  const partial = await invoke(file);
  assert.equal(partial.code, 1);
  assert.match(partial.log, /Invalid version JSON/);
  const sameId = await invoke({ ...project, "replace-version-id": oldId });
  assert.equal(sameId.code, 1);
  assert.match(sameId.log, /new version ID/);
  assert.equal(requests.length, 2);
});

test("dist: local input errors never reach the network", async (t) => {
  const { dir, put, invoke, url, requests } = await fixture(t);
  await put("empty", Buffer.alloc(0));
  await put("huge");
  await truncate(join(dir, "huge"), 1024 ** 3 + 1);
  const invalid: [Record<string, string>, RegExp][] = [
    [{}, /exactly one/], [{ ...file, "apk-path": "app.apk" }, /exactly one/],
    [{ "apk-path": version.fileName }, /apk-path requires/], [{ "file-path": "missing" }, /not found/],
    [{ "file-path": "." }, /not a file/], [{ "file-path": "empty" }, /non-empty/], [{ "file-path": "huge" }, /1 GiB/],
    [{ ...file, "api-key": "" }, /api-key/], [{ ...file, "timeout-seconds": "0" }, /timeout-seconds/],
    [{ ...file, "api-key": "bad\nkey" }, /header/],
    [{ ...file, "keep-latest": "yes" }, /true or false/], [{ ...file, "keep-latest": "true" }, /project-id/],
    [{ ...file, "replace-version-id": oldId }, /project-id/], [{ ...project, "replace-version-id": "not-an-id" }, /UUID/],
    [{ ...project, "keep-latest": "true", "replace-version-id": oldId }, /mutually exclusive/],
    [{ ...file, "project-id": "project:abc" }, /project-id/], [{ ...file, "project-id": "-bad" }, /project-id/],
    [{ ...file, "project-id": "id " }, /project-id/], [{ ...file, "project-id": "x".repeat(101) }, /project-id/],
    [{ ...file, "project-name": "x".repeat(129) }, /project-name/], [{ ...file, "version-name": "a\nb" }, /version-name/],
    [{ ...file, "project-name": "a\t" }, /project-name/], [{ ...file, "version-name": "x\u0081" }, /version-name/],
    [{ ...file, "upload-url": "ftp://127.0.0.1/" }, /protocol/], [{ ...file, "upload-url": `${url}?keepLatest=true` }, /upload-url/],
    [{ ...file, "upload-url": `${url}?x=1&%72eplaceVersionID=${oldId}` }, /upload-url/],
    [{ ...project, "keep-latest": "true", "upload-url": `${url}?x=1;keepLatest=false` }, /upload-url/],
  ];
  for (const name of ["project-id", "project-name", "version-name"]) {
    invalid.push([{ "file-path": "APP.ApK", [name]: "not-allowed" }, /APK/]);
  }
  for (const [inputs, message] of invalid) {
    const result = await invoke(inputs);
    assert.equal(result.code, 1, JSON.stringify(inputs));
    assert.match(result.log, message);
  }
  assert.equal(requests.length, 0);
});

test("dist: preflights icon format, byte and dimension limits before a destructive upload", async (t) => {
  const { put, invoke, requests } = await fixture(t);
  const oversizedPng = Buffer.from(png);
  oversizedPng.writeUInt32BE(2049, 16);
  const oversizedJpeg = Buffer.from(jpeg);
  oversizedJpeg.writeUInt16BE(2049, jpeg.indexOf(Buffer.from([0xff, 0xc0])) + 5);
  for (const bytes of [build, Buffer.alloc(2 * 1024 * 1024 + 1), oversizedPng, oversizedJpeg]) {
    await put("icon", bytes);
    const result = await invoke({ ...project, "icon-path": "icon", "keep-latest": "true" });
    assert.equal(result.code, 1);
    assert.match(result.log, /icon-path/);
  }
  assert.equal(requests.length, 0);
});

test("dist: never follows redirects, even for a JPEG icon; icon failure retains the version outputs", async (t) => {
  const redirect = { status: 307, location: "/never-send-keys-here" };
  const { put, invoke, requests } = await fixture(t, redirect, {}, redirect, { status: 400, body: `bad key ${apiKey}` });
  await put("logo.jpg", jpeg);
  const first = await invoke(file);
  assert.equal(first.code, 1);
  assert.match(first.log, /Redirects are not followed/);
  const second = await invoke({ ...file, "icon-path": "logo.jpg" });
  assert.equal(second.code, 1);
  assert.match(second.log, /already published.*icon update failed.*HTTP 307/);
  assert.equal(second.outputs["version-id"], version.id);
  assert.deepEqual(requests[2].body, jpeg);
  const echoed = await invoke(file);
  assert.match(echoed.log, /bad key \*\*\*/);
  assert.deepEqual(requests.map((r) => r.headers[":path"]), ["/v1/apps", "/v1/apps", "/v1/apps/owner:project:Desk.Dev-mac_2/icon", "/v1/apps"]);
});

test("dist: never turns a server-provided appId into a URL for the icon", async (t) => {
  const { invoke, requests } = await fixture(t, { body: JSON.stringify({ ...version, appId: "../other?keepLatest=true" }) });
  const result = await invoke({ ...file, "icon-path": "icon.png" });
  assert.equal(result.code, 1);
  assert.match(result.log, /invalid appId/);
  assert.equal(requests.length, 1);
});

test("dist: times out a stalled server and bounds the response buffer", async (t) => {
  const { invoke, requests } = await fixture(t, { hang: true }, { body: "x".repeat(1024 * 1024 + 1) });
  const stalled = await invoke({ ...file, "timeout-seconds": "1" });
  assert.equal(stalled.code, 1);
  assert.match(stalled.log, /timed out/);
  const tooLarge = await invoke(file);
  assert.equal(tooLarge.code, 1);
  assert.match(tooLarge.log, /response exceeded/);
  assert.equal(requests.length, 2);
});
