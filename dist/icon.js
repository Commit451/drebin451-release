"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.readIcon = readIcon;
const node_fs_1 = require("node:fs");
const promises_1 = require("node:fs/promises");
const consumers_1 = require("node:stream/consumers");
const MAX_ICON_BYTES = 2 * 1024 * 1024;
const MAX_ICON_DIMENSION = 2048;
/** Preflight the small icon before publishing a build, especially when replacing older versions. */
async function readIcon(path) {
    const file = await (0, promises_1.stat)(path);
    if (!file.isFile() || !file.size || file.size > MAX_ICON_BYTES) {
        throw new Error("icon-path must point to a non-empty PNG or JPEG file of at most 2 MiB.");
    }
    // Bound the read even if another build step modifies the file after stat().
    const bytes = await (0, consumers_1.buffer)((0, node_fs_1.createReadStream)(path, { end: MAX_ICON_BYTES }));
    if (bytes.length !== file.size)
        throw new Error("The icon file changed while reading it.");
    const dimensions = imageDimensions(bytes);
    if (!dimensions || dimensions.some((n) => n === 0 || n > MAX_ICON_DIMENSION)) {
        throw new Error("icon-path must be a PNG or JPEG no larger than 2048 x 2048 pixels.");
    }
    return bytes;
}
// Check header dimensions without decompressing pixels. The server validates the full image.
function imageDimensions(bytes) {
    const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    if (bytes.length >= 33 && bytes.subarray(0, 16).equals(pngHeader)) {
        return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    }
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8)
        return;
    // JPEG: skip length-prefixed metadata until the first Start of Frame marker.
    let offset = 2;
    while (bytes[offset] === 0xff) {
        while (bytes[offset] === 0xff)
            offset++;
        const marker = bytes[offset++];
        if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length)
            return;
        const length = bytes.readUInt16BE(offset);
        if (length < 2 || offset + length > bytes.length)
            return;
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            if (length < 8)
                return;
            return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
        }
        offset += length;
    }
}
//# sourceMappingURL=icon.js.map