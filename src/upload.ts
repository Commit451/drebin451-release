import { createReadStream } from "node:fs";
import { ClientHttp2Stream, connect, constants } from "node:http2";
import { basename } from "node:path";
import { URL } from "node:url";

const APK_CONTENT_TYPE = "application/vnd.android.package-archive";
const MAX_RESPONSE_BYTES = 1024 * 1024;
export const MAX_APK_SIZE_BYTES = 1024 ** 3;

export type HttpResponse = {
  statusCode: number;
  statusMessage: string;
  body: string;
};

export type UploadOptions = {
  apiKey: string;
  apkPath: string;
  apkSizeBytes: number;
  uploadUrl: string;
  note: string;
  timeoutSeconds: number;
};

/** Streams the raw APK over HTTP/2 so Cloud Run does not apply its 32 MiB HTTP/1 limit. */
export async function uploadApk(options: UploadOptions): Promise<HttpResponse> {
  if (!Number.isSafeInteger(options.apkSizeBytes) || options.apkSizeBytes <= 0) {
    throw new Error("The APK must be a non-empty file with a known size.");
  }
  if (options.apkSizeBytes > MAX_APK_SIZE_BYTES) {
    throw new Error("APK files may not exceed 1 GiB.");
  }

  const url = new URL(options.uploadUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Unsupported upload-url protocol: ${url.protocol}`);
  }

  const session = connect(url.origin);
  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false;
    let bodyFinished = false;
    let responseFinished = false;
    let response: HttpResponse | undefined;
    let statusCode = 0;
    let responseBytes = 0;
    const responseChunks: Buffer[] = [];

    const finish = (error?: Error, completedResponse?: HttpResponse): void => {
      if (settled) return;
      settled = true;
      if (error) {
        session.destroy(error);
        reject(error);
      } else {
        session.close();
        resolve(completedResponse as HttpResponse);
      }
    };

    session.once("error", (error) => finish(error));
    const request = session.request({
      ":method": "POST",
      ":path": `${url.pathname}${url.search}`,
      "content-type": APK_CONTENT_TYPE,
      "content-length": String(options.apkSizeBytes),
      "x-api-key": options.apiKey,
      "x-apk-file-name-base64": encodeHeader(basename(options.apkPath) || "app.apk"),
      "x-upload-note-base64": encodeHeader(options.note.trim().slice(0, 2000)),
      "user-agent": "drebin451-release-action",
    });

    request.setTimeout(options.timeoutSeconds * 1000, () => {
      request.destroy(new Error(`Drebin451 upload timed out after ${options.timeoutSeconds} seconds.`));
    });
    request.once("error", (error) => finish(error));
    request.on("response", (headers) => {
      statusCode = Number(headers[":status"] ?? 0);
    });
    request.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      responseBytes += bytes.length;
      if (responseBytes > MAX_RESPONSE_BYTES) {
        request.close(constants.NGHTTP2_CANCEL);
        finish(new Error(`Drebin451 response exceeded ${MAX_RESPONSE_BYTES} bytes.`));
        return;
      }
      responseChunks.push(bytes);
    });
    request.on("end", () => {
      responseFinished = true;
      response = {
        statusCode,
        statusMessage: "",
        body: Buffer.concat(responseChunks).toString("utf8"),
      };

      if (bodyFinished) {
        finish(undefined, response);
      } else if (statusCode < 200 || statusCode >= 300) {
        request.close(constants.NGHTTP2_CANCEL);
        finish(undefined, response);
      }
      // For an early 2xx, wait for the body promise so a later disk/write failure is not masked.
    });

    void writeUploadBody(request, options.apkPath)
      .then(() => {
        bodyFinished = true;
        if (responseFinished) finish(undefined, response);
      })
      .catch((error: unknown) => {
        const uploadError = error instanceof Error ? error : new Error(String(error));
        if (settled) return;
        request.destroy(uploadError);
        if (responseFinished && response && (response.statusCode < 200 || response.statusCode >= 300)) {
          finish(undefined, response);
        } else {
          finish(uploadError);
        }
      });
  });
}

function encodeHeader(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

async function writeUploadBody(request: ClientHttp2Stream, apkPath: string): Promise<void> {
  await pipeFile(request, apkPath);
  await endRequest(request);
}

function endRequest(request: ClientHttp2Stream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    request.once("error", onError);
    request.end(() => {
      request.off("error", onError);
      resolve();
    });
  });
}

function pipeFile(request: ClientHttp2Stream, apkPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const stream = createReadStream(apkPath);
    let finished = false;

    const cleanup = (): void => {
      request.off("error", fail);
      request.off("aborted", requestClosed);
      request.off("close", requestClosed);
      stream.off("error", fail);
    };
    const fail = (error: Error): void => {
      if (finished) return;
      finished = true;
      cleanup();
      stream.destroy();
      reject(error);
    };
    const requestClosed = (): void => fail(new Error("Drebin451 closed the HTTP/2 upload stream before the APK finished."));

    request.once("error", fail);
    request.once("aborted", requestClosed);
    request.once("close", requestClosed);
    stream.once("error", fail);
    stream.once("end", () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    });

    stream.pipe(request, { end: false });
  });
}
