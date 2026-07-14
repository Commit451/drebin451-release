import { strict as assert } from "node:assert";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { constants, createServer } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { MAX_APK_SIZE_BYTES, uploadApk } from "./upload";

const tempDirectories: string[] = [];
after(async () => {
  await Promise.all(tempDirectories.map((directory) => rm(directory, { recursive: true, force: true })));
});

test("streams a raw APK over HTTP2", async () => {
  const directory = await mkdtemp(join(tmpdir(), "drebin451-release-test-"));
  tempDirectories.push(directory);
  const apkPath = join(directory, "large-app.apk");
  const apkBytes = Buffer.from("APK-DATA-STREAMED-WITHOUT-BUFFERING");
  await writeFile(apkPath, apkBytes);

  let receivedHeaders: Record<string, unknown> = {};
  const receivedChunks: Buffer[] = [];
  const server = createServer();
  server.on("stream", (stream, headers) => {
    receivedHeaders = headers;
    stream.on("data", (chunk: Buffer) => receivedChunks.push(chunk));
    stream.on("end", () => {
      stream.respond({ ":status": 201, "content-type": "application/json" });
      stream.end('{"id":"version-1"}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const address = server.address() as AddressInfo;
    const response = await uploadApk({
      apiKey: "drb_test_key",
      apkPath,
      apkSizeBytes: apkBytes.length,
      uploadUrl: `http://127.0.0.1:${address.port}/v1/apps?source=test`,
      note: "Release note",
      timeoutSeconds: 5,
    });

    assert.equal(response.statusCode, 201);
    assert.equal(response.body, '{"id":"version-1"}');
    assert.equal(receivedHeaders[":method"], "POST");
    assert.equal(receivedHeaders[":path"], "/v1/apps?source=test");
    assert.equal(receivedHeaders["x-api-key"], "drb_test_key");
    assert.equal(receivedHeaders["content-type"], "application/vnd.android.package-archive");
    assert.equal(receivedHeaders["content-length"], String(apkBytes.length));
    assert.equal(receivedHeaders["x-apk-file-name-base64"], "bGFyZ2UtYXBwLmFwaw==");
    assert.equal(receivedHeaders["x-upload-note-base64"], "UmVsZWFzZSBub3Rl");
    assert.deepEqual(Buffer.concat(receivedChunks), apkBytes);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("streams a body larger than Cloud Run's 32 MiB HTTP1 limit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "drebin451-http2-large-test-"));
  tempDirectories.push(directory);
  const apkPath = join(directory, "large.apk");
  const apkSizeBytes = 32 * 1024 * 1024 + 1;
  await writeFile(apkPath, Buffer.alloc(0));
  await truncate(apkPath, apkSizeBytes);

  let receivedBytes = 0;
  let declaredBytes = 0;
  const server = createServer();
  server.on("stream", (stream, headers) => {
    declaredBytes = Number(headers["content-length"]);
    stream.on("data", (chunk: Buffer) => {
      receivedBytes += chunk.length;
    });
    stream.on("end", () => {
      stream.respond({ ":status": 200, "content-type": "application/json" });
      stream.end("{\"ok\":true}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const address = server.address() as AddressInfo;
    const response = await uploadApk({
      apiKey: "test-key",
      apkPath,
      apkSizeBytes,
      uploadUrl: `http://127.0.0.1:${address.port}/v1/apps`,
      note: "",
      timeoutSeconds: 10,
    });

    assert.equal(response.statusCode, 200);
    assert.ok(declaredBytes > 32 * 1024 * 1024);
    assert.equal(receivedBytes, declaredBytes);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("accepts exactly one GiB and cancels the file stream after an early rejection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "drebin451-http2-exact-limit-test-"));
  tempDirectories.push(directory);
  const apkPath = join(directory, "exactly-one-gib.apk");
  await writeFile(apkPath, Buffer.alloc(0));
  await truncate(apkPath, MAX_APK_SIZE_BYTES);

  let receivedBytes = 0;
  let declaredBytes = 0;
  let resolveReset: (code: number) => void = () => {};
  const reset = new Promise<number>((resolve) => {
    resolveReset = resolve;
  });
  const server = createServer();
  server.on("stream", (stream, headers) => {
    declaredBytes = Number(headers["content-length"]);
    stream.on("data", (chunk: Buffer) => {
      receivedBytes += chunk.length;
    });
    stream.on("close", () => resolveReset(stream.rstCode));
    stream.respond({ ":status": 413, "content-type": "text/plain" });
    stream.end("rejected early");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const address = server.address() as AddressInfo;
    const response = await uploadApk({
      apiKey: "test-key",
      apkPath,
      apkSizeBytes: MAX_APK_SIZE_BYTES,
      uploadUrl: `http://127.0.0.1:${address.port}/v1/apps`,
      note: "",
      timeoutSeconds: 10,
    });

    assert.equal(response.statusCode, 413);
    assert.equal(response.body, "rejected early");
    assert.equal(declaredBytes, MAX_APK_SIZE_BYTES);
    const resetCode = await reset;
    assert.equal(resetCode, constants.NGHTTP2_CANCEL);
    assert.ok(receivedBytes < declaredBytes);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("rejects an APK larger than one GiB before opening a connection", async () => {
  await assert.rejects(
    uploadApk({
      apiKey: "test-key",
      apkPath: "/does/not/matter.apk",
      apkSizeBytes: MAX_APK_SIZE_BYTES + 1,
      uploadUrl: "https://example.invalid/v1/apps",
      note: "",
      timeoutSeconds: 10,
    }),
    /may not exceed 1 GiB/,
  );
});
