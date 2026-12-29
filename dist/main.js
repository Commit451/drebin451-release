"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.run = run;
const promises_1 = require("node:fs/promises");
const github = __importStar(require("./github"));
const icon_1 = require("./icon");
const upload_1 = require("./upload");
async function run(apiKey) {
    const apkPath = github.getInput("apk-path");
    const filePath = github.getInput("file-path");
    if (Boolean(apkPath) === Boolean(filePath))
        throw new Error("Supply exactly one of apk-path or file-path.");
    const path = apkPath || filePath;
    const apk = (0, upload_1.isApk)(path);
    if (apkPath && !apk)
        throw new Error("apk-path requires an .apk file. Use file-path for other files.");
    const keepLatest = github.getInput("keep-latest").toLowerCase() || "false";
    if (keepLatest !== "true" && keepLatest !== "false")
        throw new Error("keep-latest must be true or false.");
    const timeoutSeconds = Number(github.getInput("timeout-seconds") || "3600");
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds * 1000 > 0x7fffffff) {
        throw new Error("timeout-seconds must be a positive integer no larger than 2147483.");
    }
    const connection = {
        apiKey,
        uploadUrl: github.getInput("upload-url") || "https://api.drebin451.com/v1/apps",
        timeoutSeconds,
    };
    const file = await (0, promises_1.stat)(path).catch((error) => {
        throw new Error(`Build file not found: ${path}`, { cause: error });
    });
    if (!file.isFile())
        throw new Error(`Build path is not a file: ${path}`);
    const iconPath = github.getInput("icon-path");
    const icon = iconPath ? await (0, icon_1.readIcon)(iconPath) : undefined;
    // Validate identifiers and names as supplied, so trimming cannot hide an invalid ID or control character.
    const raw = { trimWhitespace: false };
    const replaceVersionId = github.getInput("replace-version-id", raw);
    const response = await (0, upload_1.uploadFile)({
        ...connection,
        filePath: path,
        fileSizeBytes: file.size,
        note: github.getInput("note"),
        projectId: github.getInput("project-id", raw),
        projectName: github.getInput("project-name", raw),
        versionName: github.getInput("version-name", raw),
        keepLatest: keepLatest === "true",
        replaceVersionId,
    });
    assertSuccess(response);
    const legacy = apk && keepLatest === "false" && !replaceVersionId;
    const appId = await writeOutputs(response.body, apk, legacy, replaceVersionId);
    github.info(`Drebin451 upload succeeded with HTTP ${response.statusCode}.`);
    if (icon) {
        try {
            assertSuccess(await (0, upload_1.uploadIcon)(connection, appId, icon));
            github.info("Updated Drebin451 project icon.");
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`Build already published, but the icon update failed: ${message}`);
        }
    }
}
function assertSuccess(response) {
    if (response.statusCode >= 200 && response.statusCode < 300)
        return;
    const message = `Drebin451 upload failed with HTTP ${response.statusCode}.`;
    if (response.statusCode >= 300 && response.statusCode < 400) {
        throw new Error(`${message} Redirects are not followed. Set upload-url to the final trusted endpoint.`);
    }
    throw new Error(response.body ? `${message}\nResponse body:\n${truncate(response.body)}` : message);
}
async function writeOutputs(responseBody, apk, legacy, replaceVersionId) {
    let json;
    try {
        json = JSON.parse(responseBody);
        if (!json || typeof json !== "object" || Array.isArray(json))
            throw new Error();
    }
    catch {
        if (!legacy)
            throw new Error("Invalid version JSON after upload. Check the project before retrying.");
        github.setOutput("response-json", responseBody);
        github.warning("Upload succeeded, but the response was not valid JSON.");
        return "";
    }
    if (replaceVersionId && (typeof json.id !== "string" || !json.id || json.id.toLowerCase() === replaceVersionId.toLowerCase())) {
        throw new Error("Replacement did not return a new version ID. Check the project before retrying.");
    }
    github.setOutput("response-json", responseBody);
    setOutputIfPresent("version-id", json.id);
    setOutputIfPresent("app-id", json.appId);
    setOutputIfPresent("application-id", json.applicationId);
    setOutputIfPresent("version-name", json.versionName);
    setOutputIfPresent("version-code", json.versionCode ?? (apk ? undefined : 0));
    setOutputIfPresent("file-name", json.fileName);
    setOutputIfPresent("file-size-bytes", json.fileSizeBytes);
    const applicationId = stringValue(json.applicationId) || "unknown application";
    const code = apk ? stringValue(json.versionCode) : "";
    const version = [stringValue(json.versionName), code ? `(${code})` : ""]
        .filter(Boolean)
        .join(" ");
    if (json.applicationId)
        github.info(`Uploaded ${applicationId}${version ? ` ${version}` : ""}.`);
    const summary = [applicationId, version]
        .filter(Boolean)
        .map((part) => `\`${part.replace(/[\r\n`]/g, " ")}\``)
        .join(" ");
    await github.appendStepSummary(`### Drebin451 upload\n\nUploaded ${summary}.\n`);
    return typeof json.appId === "string" ? json.appId : "";
}
function setOutputIfPresent(name, value) {
    if (value === undefined || value === null)
        return;
    github.setOutput(name, String(value));
}
function stringValue(value) {
    if (value === undefined || value === null)
        return "";
    return String(value);
}
function truncate(value, maxLength = 4096) {
    if (value.length <= maxLength)
        return value;
    return `${value.slice(0, maxLength)}\n...truncated...`;
}
//# sourceMappingURL=main.js.map