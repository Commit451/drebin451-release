import { stat } from "node:fs/promises";
import * as github from "./github";
import { readIcon } from "./icon";
import { HttpResponse, isApk, uploadFile, uploadIcon } from "./upload";

type AppVersionResponse = {
  id?: unknown;
  appId?: unknown;
  applicationId?: unknown;
  versionName?: unknown;
  versionCode?: unknown;
  fileName?: unknown;
  fileSizeBytes?: unknown;
};

export async function run(apiKey: string): Promise<void> {
  const apkPath = github.getInput("apk-path");
  const filePath = github.getInput("file-path");
  if (Boolean(apkPath) === Boolean(filePath)) throw new Error("Supply exactly one of apk-path or file-path.");
  const path = apkPath || filePath;
  const apk = isApk(path);
  if (apkPath && !apk) throw new Error("apk-path requires an .apk file. Use file-path for other files.");

  const keepLatest = github.getInput("keep-latest").toLowerCase() || "false";
  if (keepLatest !== "true" && keepLatest !== "false") throw new Error("keep-latest must be true or false.");
  const timeoutSeconds = Number(github.getInput("timeout-seconds") || "3600");
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds * 1000 > 0x7fffffff) {
    throw new Error("timeout-seconds must be a positive integer no larger than 2147483.");
  }
  const connection = {
    apiKey,
    uploadUrl: github.getInput("upload-url") || "https://api.drebin451.com/v1/apps",
    timeoutSeconds,
  };

  const file = await stat(path).catch((error: unknown) => {
    throw new Error(`Build file not found: ${path}`, { cause: error });
  });
  if (!file.isFile()) throw new Error(`Build path is not a file: ${path}`);
  const iconPath = github.getInput("icon-path");
  const icon = iconPath ? await readIcon(iconPath) : undefined;

  // Validate identifiers and names as supplied, so trimming cannot hide an invalid ID or control character.
  const raw = { trimWhitespace: false };
  const replaceVersionId = github.getInput("replace-version-id", raw);
  const response = await uploadFile({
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
      assertSuccess(await uploadIcon(connection, appId, icon));
      github.info("Updated Drebin451 project icon.");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Build already published, but the icon update failed: ${message}`);
    }
  }
}

function assertSuccess(response: HttpResponse): void {
  if (response.statusCode >= 200 && response.statusCode < 300) return;
  const message = `Drebin451 upload failed with HTTP ${response.statusCode}.`;
  if (response.statusCode >= 300 && response.statusCode < 400) {
    throw new Error(`${message} Redirects are not followed. Set upload-url to the final trusted endpoint.`);
  }
  throw new Error(response.body ? `${message}\nResponse body:\n${truncate(response.body)}` : message);
}

async function writeOutputs(responseBody: string, apk: boolean, legacy: boolean, replaceVersionId: string): Promise<string> {
  let json: AppVersionResponse;
  try {
    json = JSON.parse(responseBody) as AppVersionResponse;
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error();
  } catch {
    if (!legacy) throw new Error("Invalid version JSON after upload. Check the project before retrying.");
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
  if (json.applicationId) github.info(`Uploaded ${applicationId}${version ? ` ${version}` : ""}.`);
  const summary = [applicationId, version]
    .filter(Boolean)
    .map((part) => `\`${part.replace(/[\r\n`]/g, " ")}\``)
    .join(" ");
  await github.appendStepSummary(`### Drebin451 upload\n\nUploaded ${summary}.\n`);
  return typeof json.appId === "string" ? json.appId : "";
}

function setOutputIfPresent(name: string, value: unknown): void {
  if (value === undefined || value === null) return;
  github.setOutput(name, String(value));
}

function stringValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value);
}

function truncate(value: string, maxLength = 4096): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}\n...truncated...`;
}
