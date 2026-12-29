import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { constants, createServer, ServerHttp2Stream, IncomingHttpHeaders } from "node:http2";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, TestContext } from "node:test";
import { fileNameKey, filePaths, MAX_FILE_BYTES, multipart, withFiles } from "./multipart";
import { apiBase, post } from "./upload";

test("preserves exact paths, Unicode names and the 255-byte limit", () => {
  const name = `${"💡".repeat(63)}.gz`;
  assert.equal(Buffer.byteLength(name), 255);
  const paths = [`one/${name}`, "two/项目 1.zip", "other/Mixed.Case", "path with spaces/.config"];
  assert.deepEqual(filePaths(`\n${paths.join("\r\n")}\r\n`), paths);
  assert.throws(() => fileNameKey(`${name}x`), /255 UTF-8/);
  assert.throws(() => filePaths("one/École.zip\ntwo/e\u0301COLE.ZIP"), /distinct/);
  assert.throws(() => filePaths("é\nÉ"), /distinct/);
  assert.throws(() => filePaths(""), /1–32/);
  assert.throws(() => filePaths("**/a.bin"), /globs/);
});

test("rejects unsafe and reserved names before opening files", () => {
  for (const name of ["", ".", "..", "abc.", "x ", " abc", "\u00a0abc", "hi\ufeff", "x\ud800y",
    ...[..."\"'\\/:*?<>|\0\t\r\n\x7f\u009f\u2028\u2029\u202e\u2069"].map((c) => `x${c}y`)]) {
    assert.throws(() => fileNameKey(name), /Unsafe file name/, JSON.stringify(name));
  }
  for (const name of ["con", "pRn.bin", "NUL", "AUX .txt", "COM1.exe", "lpt9.zip.abc", "COM²", "LPT³", "conin$", "CONOUT$"]) {
    assert.throws(() => fileNameKey(name), /Reserved Windows/, name);
  }
  for (const name of ["contest.bin", "x.NUL", "COM10.txt", "lpt", "中文", "😀.ipa"]) {
    assert.doesNotThrow(() => fileNameKey(name), name);
  }
});

test("the API base is a trusted origin and path, never a source of policy parameters", () => {
  assert.equal(apiBase("https://api.example.com/custom/v1///"), "https://api.example.com/custom/v1");
  assert.equal(apiBase("http://[::1]:8080/"), "http://[::1]:8080");
  for (const value of ["/v1", "ftp://example.org", "http://example.org/v1", "https://user:pw@example.org/v1",
    "https:host", "https:/host", "https:////example.org", "https://@example.org",
    "https://example.org/v1?keepLatest=true", "https://example.org/v1?%72eplaceFileId=abc",
    "https://example.org/v1#abc", "https://example.org/v1?", "https://example.org/v1\\foo"]) {
    assert.throws(() => apiBase(value), /api-url/);
  }
});

async function fixture(t: TestContext, size: number, respond: (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => void) {
  const dir = await mkdtemp(join(tmpdir(), "drebin451-stream-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "build.bin");
  await writeFile(path, "");
  await truncate(path, size);
  const server = createServer();
  server.on("stream", (stream, headers) => {
    stream.on("error", () => {}); // Some cases deliberately abort the body.
    respond(stream, headers);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const options = { apiKey: "drb_test_key", apiUrl, timeoutSeconds: 10 };
  async function send(changeSize?: number) {
    return withFiles([path], async (files) => {
      const body = multipart({ projectId: "Test" }, files);
      if (changeSize !== undefined) await truncate(path, changeSize);
      return post(options, "/releases", body, "append");
    });
  }
  return { send };
}

test("streams a file larger than 32 MiB under backpressure with an exact multipart length", async (t) => {
  const size = 32 * 1024 * 1024 + 1;
  let received = 0;
  let declared = 0;
  const { send } = await fixture(t, size, (stream, headers) => {
    declared = Number(headers["content-length"]);
    stream.on("data", (chunk) => { received += chunk.length; });
    stream.pause();
    setTimeout(() => stream.resume(), 30);
    stream.on("end", () => {
      stream.respond({ ":status": 201, "x-upload-policy": "append" });
      stream.end("{}");
    });
  });
  assert.equal((await send()).statusCode, 201);
  assert.ok(declared > size);
  assert.equal(received, declared);
});

test("a reset is not a successful response even if a 201 and valid JSON arrived first", async (t) => {
  const { send } = await fixture(t, 1, (stream) => {
    stream.resume();
    stream.on("end", () => {
      stream.respond({ ":status": 201, "x-upload-policy": "append" });
      stream.write("{}", () => stream.close(constants.NGHTTP2_CANCEL));
    });
  });
  await assert.rejects(send(), /reset|closed|cancel/i);
});

test("accepts exactly 1 GiB and cancels the stream promptly on early rejection", async (t) => {
  let received = 0;
  let declared = 0;
  let resolveReset: (code: number) => void = () => {};
  const reset = new Promise<number>((resolve) => { resolveReset = resolve; });
  const { send } = await fixture(t, MAX_FILE_BYTES, (stream, headers) => {
    declared = Number(headers["content-length"]);
    stream.on("data", (chunk) => { received += chunk.length; });
    stream.on("close", () => resolveReset(stream.rstCode));
    stream.respond({ ":status": 413 });
    stream.end("rejected early");
  });
  await assert.rejects(send(), /HTTP 413/);
  assert.ok(declared > MAX_FILE_BYTES);
  const code = await reset;
  assert.ok(code === constants.NGHTTP2_CANCEL || code === constants.NGHTTP2_NO_ERROR);
  assert.ok(received < 16 * 1024 * 1024);
});

for (const [change, size] of [["shrinks", 1], ["grows", 1024 * 1024 + 1]] as const) {
  test(`an early 201 cannot mask a file that ${change} during upload`, async (t) => {
    let completed = false;
    const { send } = await fixture(t, 1024 * 1024, (stream) => {
      stream.once("end", () => { completed = true; });
      stream.resume();
      stream.respond({ ":status": 201, "x-upload-policy": "append" });
      stream.end("{}");
    });
    await assert.rejects(send(size), /shrank|changed|protocol error|premature close/i);
    assert.equal(completed, false);
  });
}
