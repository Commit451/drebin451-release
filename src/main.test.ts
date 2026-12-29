import { strict as assert } from "node:assert";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { constants, createServer } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { MAX_FILE_SIZE_BYTES, uploadFile } from "./upload";

const tempDirectories: string[] = [];
after(async () => {
  await Promise.all(tempDirectories.map((directory) => rm(directory, { recursive: true, force: true })));
});

test("streams a raw APK over HTTP2", async () => {
  const directory = await mkdtemp(join(tmpdir(), "drebin451-release-test-"));
  tempDirectories.push(directory);
  const filePath = join(directory, "large-app.apk");
  const apkBytes = Buffer.from("APK-DATA-STREAMED-WITHOUT-BUFFERING");
  await writeFile(filePath, apkBytes);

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
    const response = await uploadFile({
      apiKey: "drb_test_key",
      filePath,
      fileSizeBytes: apkBytes.length,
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
  const filePath = join(directory, "large.apk");
  const fileSizeBytes = 32 * 1024 * 1024 + 1;
  await writeFile(filePath, Buffer.alloc(0));
  await truncate(filePath, fileSizeBytes);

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
    const response = await uploadFile({
      apiKey: "test-key",
      filePath,
      fileSizeBytes,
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
  const filePath = join(directory, "exactly-one-gib.apk");
  await writeFile(filePath, Buffer.alloc(0));
  await truncate(filePath, MAX_FILE_SIZE_BYTES);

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
    const response = await uploadFile({
      apiKey: "test-key",
      filePath,
      fileSizeBytes: MAX_FILE_SIZE_BYTES,
      uploadUrl: `http://127.0.0.1:${address.port}/v1/apps`,
      note: "",
      timeoutSeconds: 10,
    });

    assert.equal(response.statusCode, 413);
    assert.equal(response.body, "rejected early");
    assert.equal(declaredBytes, MAX_FILE_SIZE_BYTES);
    const resetCode = await reset;
    // Closing the dedicated connection may beat RST_STREAM to the server (rstCode 0).
    // Both must close this stream promptly without sending the rest of the 1 GiB file.
    assert.ok(resetCode === constants.NGHTTP2_CANCEL || resetCode === constants.NGHTTP2_NO_ERROR);
    assert.ok(receivedBytes < 16 * 1024 * 1024);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("an early 201 cannot mask a file that shrank before the HTTP/2 upload finished", async () => {
  const directory = await mkdtemp(join(tmpdir(), "drebin451-http2-short-test-"));
  tempDirectories.push(directory);
  const filePath = join(directory, "short.dmg");
  await writeFile(filePath, "short");
  const server = createServer();
  server.on("stream", (stream) => {
    stream.on("error", () => {}); // The deliberately short body can cause a protocol error.
    stream.respond({ ":status": 201 });
    stream.end("{}");
    stream.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address() as AddressInfo;
    await assert.rejects(uploadFile({
      apiKey: "test-key",
      filePath,
      fileSizeBytes: 6,
      uploadUrl: `http://127.0.0.1:${address.port}/v1/apps`,
      note: "",
      timeoutSeconds: 5,
    }), /fewer bytes|protocol error|stream closed/i);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("rejects an APK larger than one GiB before opening a connection", async () => {
  await assert.rejects(
    uploadFile({
      apiKey: "test-key",
      filePath: "/does/not/matter.apk",
      fileSizeBytes: MAX_FILE_SIZE_BYTES + 1,
      uploadUrl: "https://example.invalid/v1/apps",
      note: "",
      timeoutSeconds: 10,
    }),
    /may not exceed 1 GiB/,
  );
});
