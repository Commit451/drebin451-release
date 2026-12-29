"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_FILES = exports.MAX_FILE_BYTES = void 0;
exports.fileNameKey = fileNameKey;
exports.filePaths = filePaths;
exports.withFiles = withFiles;
exports.multipart = multipart;
const node_crypto_1 = require("node:crypto");
const node_fs_1 = require("node:fs");
const promises_1 = require("node:fs/promises");
const node_path_1 = require("node:path");
exports.MAX_FILE_BYTES = 1024 ** 3;
exports.MAX_FILES = 32;
/** Compare names case-insensitively, but never rewrite the basename sent to the API. */
function fileNameKey(name) {
    if (!name || name !== name.trim() || name.endsWith(".") || Buffer.byteLength(name) > 255 ||
        /["'\\/:*?<>|\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(name)) {
        throw new Error("Unsafe file name. Use a portable basename of at most 255 UTF-8 bytes.");
    }
    const stem = name.split(".", 1)[0].trimEnd();
    if (/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i.test(stem)) {
        throw new Error("Reserved Windows file name. Rename the file before publishing.");
    }
    return name.normalize("NFC").toUpperCase().toLowerCase();
}
function filePaths(input) {
    // A YAML block scalar can end in a newline. Never trim a path into a different file.
    const paths = input.split(/\r?\n/).filter((line) => line !== "");
    if (!paths.length || paths.length > exports.MAX_FILES)
        throw new Error(`files must list 1–${exports.MAX_FILES} exact paths.`);
    const names = new Set();
    for (const path of paths) {
        if (/[*?]/.test(path))
            throw new Error("files must contain exact paths, not globs.");
        const key = fileNameKey((0, node_path_1.basename)(path));
        if (names.has(key))
            throw new Error("File basenames must be distinct, ignoring case.");
        names.add(key);
    }
    return paths;
}
/** Open every input before starting the request. Keep these handles through the final boundary. */
async function withFiles(paths, send) {
    const handles = [];
    try {
        const files = [];
        for (const path of paths) {
            const entry = await (0, promises_1.lstat)(path).catch((cause) => {
                throw new Error(`Cannot access release file: ${path}`, { cause });
            });
            if (!entry.isFile())
                throw new Error(`Expected a regular file, not a directory or symlink: ${path}`);
            const handle = await (0, promises_1.open)(path, node_fs_1.constants.O_RDONLY | node_fs_1.constants.O_NOFOLLOW | node_fs_1.constants.O_NONBLOCK);
            handles.push(handle);
            const stat = await handle.stat();
            if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino) {
                throw new Error(`Release file changed while opening: ${path}`);
            }
            if (!stat.size || stat.size > exports.MAX_FILE_BYTES) {
                throw new Error(`Each release file must be non-empty and at most 1 GiB: ${path}`);
            }
            files.push({ handle, fileName: (0, node_path_1.basename)(path), fileSizeBytes: stat.size, mtimeMs: stat.mtimeMs });
        }
        return await send(files);
    }
    finally {
        await Promise.all(handles.map((handle) => handle.close()));
    }
}
/** The length and byte stream use the same ordered parts, including UTF-8 headers and CRLFs. */
function multipart(fields, files) {
    const boundary = `drebin451-${(0, node_crypto_1.randomBytes)(24).toString("hex")}`;
    const parts = [];
    const disposition = `--${boundary}\r\nContent-Disposition: form-data; name=`;
    for (const [name, value] of Object.entries(fields)) {
        if (!value)
            continue;
        parts.push(Buffer.from(`${disposition}"${name}"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${value}\r\n`));
    }
    for (const file of files) {
        parts.push(Buffer.from(`${disposition}"files"; filename="${file.fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
        parts.push(file, Buffer.from("\r\n"));
    }
    const end = Buffer.from(`--${boundary}--\r\n`);
    const contentLength = parts.reduce((n, part) => n + (Buffer.isBuffer(part) ? part.length : part.fileSizeBytes), end.length);
    async function* stream() {
        for (const part of parts) {
            if (Buffer.isBuffer(part)) {
                yield part;
                continue;
            }
            const source = part.handle.createReadStream({ autoClose: false, start: 0, end: part.fileSizeBytes - 1 });
            yield* source;
            if (source.bytesRead !== part.fileSizeBytes)
                throw new Error(`Release file shrank during upload: ${part.fileName}`);
        }
        // Do not complete a multipart request if even an earlier file changed while streaming.
        for (const file of files) {
            const stat = await file.handle.stat();
            if (stat.size !== file.fileSizeBytes || stat.mtimeMs !== file.mtimeMs) {
                throw new Error(`Release file changed during upload: ${file.fileName}`);
            }
        }
        yield end;
    }
    return { contentType: `multipart/form-data; boundary=${boundary}`, contentLength, chunks: stream() };
}
//# sourceMappingURL=multipart.js.map