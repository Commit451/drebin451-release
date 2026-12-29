"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getInput = getInput;
exports.setSecret = setSecret;
exports.setOutput = setOutput;
exports.info = info;
exports.warning = warning;
exports.setFailed = setFailed;
exports.appendStepSummary = appendStepSummary;
const node_fs_1 = require("node:fs");
const promises_1 = require("node:fs/promises");
const node_os_1 = require("node:os");
const node_crypto_1 = require("node:crypto");
function getInput(name, options = {}) {
    const key = name.replace(/ /g, "_").toUpperCase();
    const value = process.env[`INPUT_${key}`] ?? process.env[`INPUT_${key.replace(/-/g, "_")}`] ?? "";
    const trimmed = value.trim();
    if (options.required && !trimmed) {
        throw new Error(`Input required and not supplied: ${name}`);
    }
    return options.trimWhitespace === false ? value : trimmed;
}
function setSecret(value) {
    // Only an Actions runner consumes this command; elsewhere it would print the key.
    if (process.env.GITHUB_ACTIONS === "true")
        issueCommand("add-mask", value);
}
function setOutput(name, value) {
    const outputPath = process.env.GITHUB_OUTPUT;
    if (outputPath) {
        const delimiter = delimiterFor(value);
        (0, node_fs_1.appendFileSync)(outputPath, `${name}<<${delimiter}${node_os_1.EOL}${value}${node_os_1.EOL}${delimiter}${node_os_1.EOL}`);
        return;
    }
    issueCommand("set-output", value, { name });
}
function info(message) {
    console.log(message.replace(/[\r\n]/g, " "));
}
function warning(message) {
    issueCommand("warning", message);
}
function setFailed(message) {
    process.exitCode = 1;
    issueCommand("error", message);
}
async function appendStepSummary(markdown) {
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (!summaryPath)
        return;
    await (0, promises_1.appendFile)(summaryPath, markdown.endsWith(node_os_1.EOL) ? markdown : `${markdown}${node_os_1.EOL}`, "utf8");
}
function delimiterFor(value) {
    let delimiter = "";
    do {
        delimiter = `drebin451_${(0, node_crypto_1.randomBytes)(16).toString("hex")}`;
    } while (value.includes(delimiter));
    return delimiter;
}
function issueCommand(command, message, properties = {}) {
    const serializedProperties = Object.entries(properties)
        .map(([key, value]) => `${key}=${escapeProperty(value)}`)
        .join(",");
    const propertySuffix = serializedProperties ? ` ${serializedProperties}` : "";
    console.log(`::${command}${propertySuffix}::${escapeData(message)}`);
}
function escapeData(value) {
    return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
function escapeProperty(value) {
    return escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}
//# sourceMappingURL=github.js.map