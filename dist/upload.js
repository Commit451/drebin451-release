"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_FILE_SIZE_BYTES = void 0;
exports.isApk = isApk;
exports.uploadFile = uploadFile;
exports.uploadIcon = uploadIcon;
const node_fs_1 = require("node:fs");
const node_http_1 = require("node:http");
const node_http2_1 = require("node:http2");
const node_path_1 = require("node:path");
const promises_1 = require("node:stream/promises");
const APK_CONTENT_TYPE = "application/vnd.android.package-archive";
const BINARY_CONTENT_TYPE = "application/octet-stream";
const MAX_RESPONSE_BYTES = 1024 * 1024;
exports.MAX_FILE_SIZE_BYTES = 1024 ** 3;
function isApk(path) {
    return path.toLowerCase().endsWith(".apk");
}
function uploadEndpoint(value) {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new Error(`Unsupported upload-url protocol: ${url.protocol}`);
    }
    if (url.username || url.password)
        throw new Error("Do not put credentials in upload-url.");
    // Inspect decoded names, including duplicates and separators accepted by some proxies.
    const params = new URLSearchParams(url.search.replaceAll(";", "&"));
    for (const key of params.keys()) {
        if (/^(keepLatest|replaceVersionId)$/i.test(key.trim())) {
            throw new Error("Do not set keepLatest or replaceVersionId in upload-url. Use the action inputs instead.");
        }
    }
    return url;
}
function encodeHeader(value) {
    return Buffer.from(value, "utf8").toString("base64");
}
function buildHeaders(options) {
    const { filePath, projectId, projectName, versionName } = options;
    const fileName = encodeHeader((0, node_path_1.basename)(filePath));
    const note = encodeHeader(options.note.trim().slice(0, 2000));
    if (isApk(filePath)) {
        if (projectId || projectName || versionName) {
            throw new Error("APKs use their manifest. Do not supply project-id, project-name or version-name for an APK.");
        }
        return {
            "content-type": APK_CONTENT_TYPE,
            "x-apk-file-name-base64": fileName,
            "x-upload-note-base64": note,
        };
    }
    if (projectId && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(projectId)) {
        throw new Error("project-id must match [A-Za-z0-9][A-Za-z0-9._-]{0,99} without a project: prefix.");
    }
    if (!projectId && (options.keepLatest || options.replaceVersionId)) {
        throw new Error("Non-APK uploads require an explicit project-id with keep-latest or replace-version-id.");
    }
    const headers = {
        "content-type": BINARY_CONTENT_TYPE,
        "x-file-name-base64": fileName,
        "x-upload-note-base64": note,
    };
    if (projectId)
        headers["x-project-id"] = projectId;
    for (const [key, value] of [["project-name", projectName], ["version-name", versionName]]) {
        if (!value)
            continue;
        if (/\p{Cc}/u.test(value) || [...value].length > 128) {
            throw new Error(`${key} must be at most 128 characters and contain no control characters.`);
        }
        headers[`x-${key}-base64`] = encodeHeader(value);
    }
    return headers;
}
async function uploadFile(options) {
    const { filePath, fileSizeBytes, keepLatest, replaceVersionId } = options;
    if (!Number.isSafeInteger(fileSizeBytes) || fileSizeBytes <= 0) {
        throw new Error("The build must be a non-empty file with a known size.");
    }
    if (fileSizeBytes > exports.MAX_FILE_SIZE_BYTES)
        throw new Error("Build files may not exceed 1 GiB.");
    if (keepLatest && replaceVersionId)
        throw new Error("keep-latest and replace-version-id are mutually exclusive.");
    const url = uploadEndpoint(options.uploadUrl);
    let expectedPolicy;
    if (keepLatest) {
        url.searchParams.set("keepLatest", "true");
        expectedPolicy = "keep-latest";
    }
    else if (replaceVersionId) {
        if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(replaceVersionId)) {
            throw new Error("replace-version-id must be an existing version UUID.");
        }
        url.searchParams.set("replaceVersionId", replaceVersionId);
        expectedPolicy = "replace";
    }
    const response = await post(options, url, buildHeaders(options), filePath, fileSizeBytes);
    const success = response.statusCode >= 200 && response.statusCode < 300;
    if (success && expectedPolicy && response.uploadPolicy !== expectedPolicy) {
        throw new Error(`Drebin451 did not acknowledge the requested policy (expected X-Upload-Policy: ${expectedPolicy}). ` +
            "An older server may have appended the build. Check the project before retrying.");
    }
    return response;
}
async function uploadIcon(options, appId, bytes) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*(?::(?:project:)?[A-Za-z0-9_][A-Za-z0-9._-]*)?$/.test(appId))
        throw new Error("Missing or invalid appId in upload response.");
    // Start with the trusted endpoint, not a server-provided URL or the policy-bearing build URL.
    const url = uploadEndpoint(options.uploadUrl);
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/${appId}/icon`;
    return post(options, url, { "content-type": BINARY_CONTENT_TYPE }, bytes, bytes.length);
}
/** One raw HTTP/2 POST. No HTTP/1 fallback, redirect following or automatic retries. */
function post(options, url, headers, body, size) {
    (0, node_http_1.validateHeaderValue)("X-API-Key", options.apiKey);
    const session = (0, node_http2_1.connect)(url.origin);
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
            if (error) {
                session.destroy();
                reject(error);
            }
            else {
                // A server can reject a large upload before consuming the body. A graceful
                // GOAWAY can wait forever for the abandoned stream's outstanding writes.
                if (bodyFinished)
                    session.close();
                else
                    session.destroy();
                resolve(response);
            }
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
            "content-length": String(size),
            ...headers,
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
            const body = Buffer.concat(chunks).toString("utf8").replaceAll(options.apiKey, "***");
            response = { statusCode, body, uploadPolicy };
            if (bodyFinished) {
                finish();
            }
            else if (statusCode < 200 || statusCode >= 300) {
                request.close(node_http2_1.constants.NGHTTP2_CANCEL);
                finish();
            }
            // An early 2xx is not success until the file was actually sent.
        });
        request.once("close", () => {
            if (!response)
                finish(new Error("Drebin451 closed the HTTP/2 stream before responding."));
        });
        const source = typeof body === "string" ? (0, node_fs_1.createReadStream)(body, { end: size - 1 }) : [body];
        void (0, promises_1.pipeline)(source, request).then(() => {
            if (!Array.isArray(source) && source.bytesRead !== size) {
                finish(new Error("Build file changed during upload: fewer bytes than expected."));
                return;
            }
            bodyFinished = true;
            if (response)
                finish();
        }, finish);
    });
}
//# sourceMappingURL=upload.js.map