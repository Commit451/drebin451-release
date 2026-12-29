import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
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
const projectId = "Desk.Dev-mac_2";
const binary = Buffer.concat([build, Buffer.from("\r\n--not-the-boundary\r\n"), Buffer.from([0, 1, 2])]);
const mac = { id: randomUUID(), fileName: "Build 你好.dmg", fileSizeBytes: build.length };
const mobile = { id: randomUUID(), fileName: "App.ApK", fileSizeBytes: binary.length };
const ios = { id: randomUUID(), fileName: "iOS 🚀.ipa", fileSizeBytes: build.length };
const release = {
  id: "7cf44f4a-67e8-4566-894e-86fdd4c61da6",
  appId: `owner:${projectId}`,
  projectId,
  versionName: "v2.1 β",
  files: [mac],
};
const single = { files: `dist/${mac.fileName}`, "project-id": projectId };
const mixed = { ...single, files: `${single.files}\r\n${mobile.fileName}\r\n${ios.fileName}\r\n` };

type Request = { headers: IncomingHttpHeaders; body: Buffer };
type Reply = { status?: number; policy?: string | null; body?: string; location?: string; hang?: boolean };

/** Exercise the published entry point with real runner inputs/outputs and a loopback h2c server. */
async function fixture(t: TestContext, ...replies: Reply[]) {
  const dir = await mkdtemp(join(tmpdir(), "drebin451-action-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const put = (name: string, data: Buffer = build) => writeFile(join(dir, name), data);
  await mkdir(join(dir, "dist"));
  await Promise.all([put(single.files), put(mobile.fileName, binary), put(ios.fileName), put("icon.png", png)]);

  const requests: Request[] = [];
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
        ...(reply.policy !== null && { "x-upload-policy": reply.policy ?? "append" }),
        ...(reply.location && { location: reply.location }),
      });
      stream.end(reply.body ?? JSON.stringify(release));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/custom/v1`;

  async function invoke(inputs: Record<string, string>) {
    const output = join(dir, "output");
    const summary = join(dir, "summary");
    await Promise.all([writeFile(output, ""), writeFile(summary, "")]);
    // Do not inherit any input or secret from the shell running npm test.
    const env: NodeJS.ProcessEnv = {
      TMPDIR: tmpdir(),
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      "INPUT_API-KEY": apiKey,
      "INPUT_API-URL": url,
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

function assertPost({ headers, body }: Request, path: string) {
  assert.equal(headers[":method"], "POST");
  assert.equal(headers[":path"], `/custom/v1${path}`);
  assert.equal(headers["x-api-key"], apiKey);
  assert.ok(Reflect.get(headers, sensitiveHeaders)?.includes("x-api-key"));
  assert.deepEqual(Object.keys(headers).filter((h) => h.startsWith("x-")), ["x-api-key"]);
  assert.equal(headers["content-length"], String(body.length));
}

function assertMultipart(request: Request, path: string, fields: Record<string, string>, files: [string, Buffer][]) {
  assertPost(request, path);
  const match = /^multipart\/form-data; boundary=([\w-]{1,70})$/.exec(String(request.headers["content-type"]));
  assert.ok(match);
  const boundary = match[1];
  const expected: Buffer[] = [];
  for (const [key, value] of Object.entries(fields)) {
    expected.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n\r\n${value}\r\n`));
  }
  for (const [name, bytes] of files) {
    expected.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\n` +
      "Content-Type: application/octet-stream\r\n\r\n"), bytes, Buffer.from("\r\n"));
  }
  expected.push(Buffer.from(`--${boundary}--\r\n`));
  assert.deepEqual(request.body, Buffer.concat(expected));
}

test("dist: one UTF-8 multipart request publishes mixed files, then posts the unchanged icon separately", async (t) => {
  const fields = { projectId, projectName: "Büro 🚀", versionName: release.versionName, note: "A build\n新\r\n" };
  const files = [mac, mobile, ios];
  const body = JSON.stringify({ ...release, files, note: fields.note, createdAt: "2026-01-02" }, null, 2);
  const { invoke, url, requests } = await fixture(t, { policy: "keep-latest", body }, { status: 200, policy: null, body: "{}" });
  const result = await invoke({
    ...mixed, "api-url": `${url}/`, "project-name": fields.projectName, "version-name": fields.versionName,
    note: fields.note, "icon-path": "icon.png", "keep-latest": "true",
  });
  assert.equal(result.code, 0, result.log);
  const root = `${url}/apps/${release.appId}/releases/${release.id}`;
  assert.deepEqual(result.outputs, {
    "response-json": body, "release-id": release.id, "app-id": release.appId, "project-id": projectId,
    "version-name": release.versionName, "files-json": JSON.stringify(files), "download-url": `${root}/download`,
    "file-download-urls-json": JSON.stringify(Object.fromEntries(files.map(({ id }) => [id, `${root}/files/${id}/download`]))),
  });
  assert.match(result.markdown, /Desk\.Dev-mac_2/);
  assert.match(result.markdown, /v2\.1 β/);
  assert.match(result.markdown, /3 file/);
  assert.equal(requests.length, 2);
  assertMultipart(requests[0], "/releases?keepLatest=true", fields, [
    [mac.fileName, build], [mobile.fileName, binary], [ios.fileName, build],
  ]);
  const icon = requests[1];
  assertPost(icon, `/apps/${release.appId}/icon`);
  assert.equal(icon.headers["content-type"], "application/octet-stream");
  assert.deepEqual(icon.body, png);
});

test("dist: one file defaults to append, with no inferred project or version metadata", async (t) => {
  const { invoke, requests } = await fixture(t, { body: JSON.stringify({ ...release, files: [mobile] }) });
  const result = await invoke({ ...single, files: mobile.fileName });
  assert.equal(result.code, 0, result.log);
  assert.equal(result.outputs["version-name"], release.versionName);
  assert.equal(requests.length, 1);
  assertMultipart(requests[0], "/releases", { projectId }, [[mobile.fileName, binary]]);
});

test("dist: 32 files, literal project ID and multibyte metadata at their limits", async (t) => {
  const id = "A".repeat(100);
  const label = "💡".repeat(128);
  const note = "新".repeat(2000);
  const files = Array.from({ length: 32 }, (_, i) => ({ ...mac, id: randomUUID(), fileName: `part-${i}.bin` }));
  const body = JSON.stringify({ ...release, files, appId: `owner:${id}`, projectId: id, versionName: label });
  const { put, invoke, requests } = await fixture(t, { body });
  await Promise.all(files.map(({ fileName }) => put(fileName)));
  const result = await invoke({
    files: files.map((f) => f.fileName).join("\n"), "project-id": id, "project-name": label, "version-name": label, note,
  });
  assert.equal(result.code, 0, result.log);
  assert.equal(requests.length, 1);
  assertMultipart(requests[0], "/releases", { projectId: id, projectName: label, versionName: label, note },
    files.map(({ fileName }) => [fileName, build]));
});

test("dist: replace sends one exact release UUID, returns a new ID and does not retry a 404", async (t) => {
  const { invoke, requests } = await fixture(t, { policy: "replace" }, { status: 404, policy: null, body: "not found" });
  const inputs = { ...single, "replace-release-id": oldId };
  const replaced = await invoke(inputs);
  assert.equal(replaced.code, 0, replaced.log);
  assert.equal(replaced.outputs["release-id"], release.id);
  const missing = await invoke(inputs);
  assert.equal(missing.code, 1);
  assert.match(missing.log, /HTTP 404/);
  assert.doesNotMatch(missing.log, /X-Upload-Policy/);
  assert.deepEqual(missing.outputs, {});
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assertMultipart(request, `/releases?replaceReleaseId=${oldId}`, { projectId }, [[mac.fileName, build]]);
  }
});

test("dist: add-files and replace-file target one release, send only new files and return the full lists", async (t) => {
  const updated = [ios, mobile, mac];
  const replacement = { ...ios, fileName: "Final.ipa", id: randomUUID() };
  const replaced = [replacement, mobile, mac];
  const { put, invoke, requests } = await fixture(t,
    { policy: "add-files", body: JSON.stringify({ ...release, files: updated }) },
    { policy: "replace-file", body: JSON.stringify({ ...release, files: replaced }) },
  );
  await put(replacement.fileName);
  const target = release.id.toUpperCase();
  const inputs = { ...single, "add-to-release-id": target };
  const add = await invoke({ ...inputs, files: `${mobile.fileName}\n${ios.fileName}` });
  const replace = await invoke({ ...inputs, files: replacement.fileName, "replace-file-id": ios.id });
  for (const [result, files] of [[add, updated], [replace, replaced]] as const) {
    assert.equal(result.code, 0, result.log);
    assert.equal(result.outputs["release-id"], release.id);
    assert.deepEqual(JSON.parse(result.outputs["files-json"]), files);
    assert.deepEqual(JSON.parse(result.outputs["response-json"]).files, files);
    assert.deepEqual(Object.keys(JSON.parse(result.outputs["file-download-urls-json"])), files.map((f) => f.id));
  }
  assert.equal(requests.length, 2);
  const path = `/releases?addToReleaseId=${target}`;
  assertMultipart(requests[0], path, { projectId }, [[mobile.fileName, binary], [ios.fileName, build]]);
  assertMultipart(requests[1], `${path}&replaceFileId=${ios.id}`, { projectId }, [[replacement.fileName, build]]);
});

test("dist: all policies require exact acknowledgement on 2xx before outputs or icon upload", async (t) => {
  const cases: [Record<string, string>, string][] = [
    [{}, "append"], [{ "keep-latest": "true" }, "keep-latest"], [{ "replace-release-id": oldId }, "replace"],
    [{ "add-to-release-id": release.id }, "add-files"],
    [{ "add-to-release-id": release.id, "replace-file-id": oldId }, "replace-file"],
  ];
  const { invoke, requests } = await fixture(t, ...cases.map((_, i) => ({ policy: i ? "append" : null })));
  for (const [inputs, expected] of cases) {
    const result = await invoke({ ...single, ...inputs, "icon-path": "icon.png" });
    assert.equal(result.code, 1);
    assert.match(result.log, new RegExp(`X-Upload-Policy: ${expected}`));
    assert.match(result.log, /before retrying/);
    assert.deepEqual(result.outputs, {});
  }
  assert.equal(requests.length, cases.length);
});

test("dist: malformed, incomplete or mismatched release responses fail without publishing outputs or an icon", async (t) => {
  const bad = [
    '{"partial":', "null", "[]", { ...release, id: "oops" }, { ...release, appId: "../other?keepLatest=true" },
    { ...release, projectId: "wrong" }, { ...release, appId: "owner:other" }, { ...release, versionName: null },
    { ...release, files: [] }, { ...release, files: [{ ...mac, fileName: "renamed.dmg" }] },
    { ...release, files: [{ ...mac, fileName: "../unsafe" }] },
    { ...release, files: [{ ...mac, fileSizeBytes: 1 }] }, { ...release, files: [{ ...mac, id: "abc" }] },
  ];
  const replies = bad.map((value) => ({ body: typeof value === "string" ? value : JSON.stringify(value) }));
  const { invoke, requests } = await fixture(t, ...replies,
    { policy: "replace", body: JSON.stringify({ ...release, id: oldId.toLowerCase() }) },
    { policy: "add-files" }, { policy: "add-files", body: JSON.stringify({ ...release, files: [ios] }) },
    { policy: "add-files", body: JSON.stringify({ ...release, files: [mac, { ...ios, id: mac.id }] }) },
  );
  const cases = [...bad.map(() => ({})), { "replace-release-id": oldId }, { "add-to-release-id": oldId },
    { "add-to-release-id": release.id }, { "add-to-release-id": release.id }];
  for (const inputs of cases) {
    const result = await invoke({ ...single, ...inputs, "icon-path": "icon.png" });
    assert.equal(result.code, 1, result.log);
    assert.match(result.log, /before retrying/);
    assert.deepEqual(result.outputs, {});
    assert.equal(result.markdown, "");
  }
  assert.equal(requests.length, cases.length);
});

test("dist: invalid options and any bad file in a list fail before connecting", async (t) => {
  const { dir, put, invoke, url, requests } = await fixture(t);
  await put("empty", Buffer.alloc(0));
  await put("huge");
  await truncate(join(dir, "huge"), 1024 ** 3 + 1);
  await symlink(join(dir, single.files), join(dir, "link"));
  const invalid: [Record<string, string>, RegExp][] = [
    [{ files: "" }, /files/], [{ "project-id": "" }, /project-id/], [{ "api-key": "" }, /api-key/],
    [{ "api-key": "bad\nkey" }, /header/], [{ "timeout-seconds": "0" }, /timeout-seconds/],
    [{ "timeout-seconds": "2147484" }, /timeout-seconds/], [{ "timeout-seconds": "1.5" }, /timeout-seconds/],
    [{ "timeout-seconds": "1e3" }, /timeout-seconds/],
    [{ files: `${single.files}\nmissing`, "keep-latest": "true" }, /Cannot access/],
    [{ files: `${single.files}\ndist` }, /regular file/], [{ files: "link" }, /symlink/],
    [{ files: `${single.files}\nempty` }, /non-empty/], [{ files: `${single.files}\nhuge` }, /1 GiB/],
    [{ files: `${single.files}\n${mac.fileName.toUpperCase()}` }, /distinct/], [{ files: "dist/*.dmg" }, /globs/],
    [{ files: "file " }, /Unsafe/], [{ files: " foo" }, /Unsafe/], [{ files: "x\"y" }, /Unsafe/],
    [{ files: Array.from({ length: 33 }, (_, i) => String(i)).join("\n") }, /1–32/],
    [{ "keep-latest": "yes" }, /true or false/],
    [{ "replace-release-id": "bad" }, /UUID/], [{ "add-to-release-id": `${oldId} ` }, /UUID/],
    [{ "add-to-release-id": oldId, "replace-file-id": "bad" }, /UUID/],
    [{ "keep-latest": "true", "replace-release-id": oldId }, /mutually exclusive/],
    [{ "keep-latest": "true", "add-to-release-id": oldId }, /mutually exclusive/],
    [{ "replace-release-id": release.id, "add-to-release-id": oldId }, /mutually exclusive/],
    [{ "replace-file-id": oldId }, /requires add-to-release-id/],
    [{ ...mixed, "replace-file-id": mac.id, "add-to-release-id": oldId }, /exactly one/],
    [{ "project-id": "project:abc" }, /project-id/], [{ "project-id": "-bad" }, /project-id/],
    [{ "project-id": "id " }, /project-id/], [{ "project-id": "x".repeat(101) }, /project-id/],
    [{ "project-name": "x".repeat(129) }, /project-name/], [{ "version-name": "a\nb" }, /version-name/],
    [{ "project-name": "a\t" }, /project-name/], [{ "version-name": "x\u0081" }, /version-name/],
    [{ note: "x".repeat(2001) }, /note/], [{ "api-url": `${url}?keepLatest=true` }, /api-url/],
  ];
  for (const name of ["project-name", "version-name", "note"]) {
    invalid.push([{ "add-to-release-id": oldId, [name]: "not allowed" }, /Omit/]);
  }
  for (const [inputs, message] of invalid) {
    const result = await invoke({ ...single, ...inputs });
    assert.equal(result.code, 1, JSON.stringify(inputs));
    assert.match(result.log, message);
    assert.deepEqual(result.outputs, {});
  }
  assert.equal(requests.length, 0);
});

test("dist: invalid or missing optional artwork warns, preserves the release and sends no icon", async (t) => {
  const { put, invoke, requests } = await fixture(t);
  const oversizedPng = Buffer.from(png);
  oversizedPng.writeUInt32BE(2049, 16);
  const oversizedJpeg = Buffer.from(jpeg);
  oversizedJpeg.writeUInt16BE(2049, jpeg.indexOf(Buffer.from([0xff, 0xc0])) + 5);
  for (const bytes of [undefined, build, Buffer.alloc(2 * 1024 * 1024 + 1), oversizedPng, oversizedJpeg]) {
    if (bytes) await put("icon", bytes);
    const before = requests.length;
    const result = await invoke({ ...single, "icon-path": "icon" });
    assert.equal(result.code, 0, result.log);
    assert.match(result.log, /::warning::Release published.*icon/);
    assert.doesNotMatch(result.log, /::error::/);
    assert.equal(result.outputs["release-id"], release.id);
    assert.ok(result.markdown.includes(release.id));
    assert.equal(requests.length, before + 1);
    assertPost(requests[before], "/releases");
  }
});

test("dist: failed icon POST warns once without leaking the response or retrying a rolling release", async (t) => {
  const { invoke, requests } = await fixture(t, { policy: "keep-latest" },
    { status: 500, body: `private-response ${apiKey}\n::error::untrusted` });
  const result = await invoke({ ...single, "icon-path": "icon.png", "keep-latest": "true" });
  assert.equal(result.code, 0);
  assert.equal(result.log.match(/::warning::/g)?.length, 1);
  assert.doesNotMatch(result.log, /private-response|::error::|untrusted/);
  assert.equal(result.outputs["release-id"], release.id);
  assert.deepEqual(JSON.parse(result.outputs["files-json"]), release.files);
  assert.deepEqual(requests.map((r) => r.headers[":path"]), [
    "/custom/v1/releases?keepLatest=true", `/custom/v1/apps/${release.appId}/icon`,
  ]);
});

test("dist: an icon timeout is advisory but publication errors still fail the step", async (t) => {
  const { invoke, requests } = await fixture(t, {}, { hang: true }, { status: 403 });
  const result = await invoke({ ...single, "icon-path": "icon.png", "timeout-seconds": "1" });
  assert.equal(result.code, 0);
  assert.match(result.log, /::warning::/);
  assert.equal(result.outputs["release-id"], release.id);
  const failure = await invoke({ ...single, "icon-path": "missing.png" });
  assert.equal(failure.code, 1);
  assert.match(failure.log, /::error::.*HTTP 403/);
  assert.deepEqual(failure.outputs, {});
  assert.equal(requests.length, 3);
});

test("dist: never follows redirects, even for a JPEG icon; icon failure retains the release outputs", async (t) => {
  const redirect = { status: 307, location: "/never-send-keys-here" };
  const { put, invoke, requests } = await fixture(t, redirect, {}, redirect, { status: 400, body: `bad key ${apiKey}` });
  await put("logo.jpg", jpeg);
  const first = await invoke(single);
  assert.equal(first.code, 1);
  assert.match(first.log, /Redirects are not followed/);
  const second = await invoke({ ...single, "icon-path": "logo.jpg" });
  assert.equal(second.code, 0);
  assert.match(second.log, /::warning::Release published.*icon/);
  assert.equal(second.outputs["release-id"], release.id);
  assert.deepEqual(requests[2].body, jpeg);
  const echoed = await invoke(single);
  assert.equal(echoed.code, 1);
  assert.match(echoed.log, /bad key \*\*\*/);
  assert.deepEqual(requests.map((r) => r.headers[":path"]), [
    "/custom/v1/releases", "/custom/v1/releases", `/custom/v1/apps/${release.appId}/icon`, "/custom/v1/releases",
  ]);
});

test("dist: redacts secrets echoed in a successful response, its outputs and summary", async (t) => {
  const body = JSON.stringify({ ...release, note: apiKey, versionName: `test ${apiKey}` });
  const { invoke } = await fixture(t, { body });
  const result = await invoke(single);
  assert.equal(result.code, 0, result.log);
  assert.equal(result.outputs["version-name"], "test ***");
  assert.equal(JSON.parse(result.outputs["response-json"]).note, "***");
});

test("dist: times out a stalled server and bounds the response buffer", async (t) => {
  const { invoke, requests } = await fixture(t, { hang: true }, { body: "x".repeat(1024 * 1024 + 1) });
  const stalled = await invoke({ ...single, "timeout-seconds": "1" });
  assert.equal(stalled.code, 1);
  assert.match(stalled.log, /timed out/);
  const tooLarge = await invoke(single);
  assert.equal(tooLarge.code, 1);
  assert.match(tooLarge.log, /response exceeded/);
  assert.equal(requests.length, 2);
});
