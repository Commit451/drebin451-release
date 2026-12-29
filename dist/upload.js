"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.apiBase = apiBase;
exports.post = post;
const node_http_1 = require("node:http");
const node_http2_1 = require("node:http2");
const promises_1 = require("node:stream/promises");
const MAX_RESPONSE_BYTES = 1024 * 1024;
function apiBase(value) {
    if (!URL.canParse(value) || !/^https?:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/i.test(value)) {
        throw new Error("api-url must be an absolute API base URL without credentials, query or fragment.");
    }
    const url = new URL(value);
    const local = url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (url.protocol !== "https:" && !local)
        throw new Error("api-url requires HTTPS except for loopback testing.");
    return url.href.replace(/\/+$/, "");
}
/** One HTTP/2 POST to the configured origin. No redirects, HTTP/1 fallback or automatic retry. */
async function post(options, path, body, expectedPolicy) {
    const response = await send(options, new URL(options.apiUrl + path), body);
    if (response.statusCode < 200 || response.statusCode >= 300) {
        const message = `Drebin451 upload failed with HTTP ${response.statusCode}.`;
        if (response.statusCode >= 300 && response.statusCode < 400) {
            throw new Error(`${message} Redirects are not followed. Set api-url to the final trusted API base.`);
        }
        const detail = response.body.replaceAll(options.apiKey, "***").slice(0, 4096);
        throw new Error(detail ? `${message}\n${detail}` : message);
    }
    if (expectedPolicy && response.uploadPolicy !== expectedPolicy) {
        throw new Error(`Expected X-Upload-Policy: ${expectedPolicy}. Check the release before retrying.`);
    }
    return response;
}
function send(options, url, body) {
    (0, node_http_1.validateHeaderValue)("X-API-Key", options.apiKey);
    const session = (0, node_http2_1.connect)(url.origin, { settings: { enablePush: false } });
    return new Promise((resolve, reject) => {
        let settled = false;
        let bodyFinished = false;
        let response;
        let statusCode = 0;
        let uploadPolicy;
        let responseBytes = 0;
        const chunks = [];
        const finish = (error) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(deadline);
            // A graceful GOAWAY can hang on outstanding writes after an early rejection.
            if (error || !bodyFinished)
                session.destroy();
            else
                session.close();
            if (error)
                reject(error);
            else
                resolve(response);
        };
        // Bound the entire request, including connection setup and a slowly trickling response.
        const deadline = setTimeout(() => {
            finish(new Error(`Drebin451 upload timed out after ${options.timeoutSeconds} seconds.`));
        }, options.timeoutSeconds * 1000);
        session.once("error", finish);
        const request = session.request({
            ":method": "POST",
            ":path": `${url.pathname}${url.search}`,
            "x-api-key": options.apiKey,
            [node_http2_1.sensitiveHeaders]: ["x-api-key"],
            "user-agent": "drebin451-release-action",
            "content-type": body.contentType,
            "content-length": String(body.contentLength),
        });
        request.once("error", finish);
        request.once("response", (headers) => {
            statusCode = Number(headers[":status"] ?? 0);
            const policy = headers["x-upload-policy"];
            if (typeof policy === "string")
                uploadPolicy = policy;
        });
        request.on("data", (chunk) => {
            responseBytes += chunk.length;
            if (responseBytes > MAX_RESPONSE_BYTES) {
                finish(new Error(`Drebin451 response exceeded ${MAX_RESPONSE_BYTES} bytes.`));
                return;
            }
            chunks.push(chunk);
        });
        request.once("end", () => {
            // RST_STREAM(CANCEL) can emit 'end' without an error, even after a JSON body.
            if (request.aborted || request.rstCode !== node_http2_1.constants.NGHTTP2_NO_ERROR) {
                finish(new Error("Drebin451 reset the HTTP/2 stream. Check the release before retrying."));
                return;
            }
            response = { statusCode, body: Buffer.concat(chunks).toString("utf8"), uploadPolicy };
            if (bodyFinished) {
                finish();
            }
            else if (statusCode < 200 || statusCode >= 300) {
                request.close(node_http2_1.constants.NGHTTP2_CANCEL);
                finish();
            }
            // An early 2xx is not success until the complete body was sent.
        });
        request.once("close", () => {
            if (!response)
                finish(new Error("Drebin451 closed the HTTP/2 stream before responding."));
        });
        void (0, promises_1.pipeline)(body.chunks, request).then(() => {
            bodyFinished = true;
            if (response)
                finish();
        }, finish);
    });
}
//# sourceMappingURL=upload.js.map