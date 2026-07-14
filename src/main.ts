import { stat } from "node:fs/promises";
import * as github from "./github";
import { uploadApk } from "./upload";

type AppVersionResponse = {
  id?: unknown;
  appId?: unknown;
  applicationId?: unknown;
  versionName?: unknown;
  versionCode?: unknown;
  fileName?: unknown;
  fileSizeBytes?: unknown;
};

async function run(): Promise<void> {
  try {
    const apiKey = github.getInput("api-key", { required: true });
    const apkPath = github.getInput("apk-path", { required: true });
    const uploadUrl = github.getInput("upload-url") || "https://api.drebin451.com/v1/apps";
    const note = github.getInput("note");
    const timeoutSeconds = parsePositiveInteger(github.getInput("timeout-seconds") || "3600", "timeout-seconds");

    github.setSecret(apiKey);

    const apkStats = await stat(apkPath).catch((error: unknown) => {
      throw new Error(`APK file not found: ${apkPath}`, { cause: error });
    });

    if (!apkStats.isFile()) {
      throw new Error(`APK path is not a file: ${apkPath}`);
    }

    github.info(`Uploading APK to Drebin451: ${apkPath}`);

    const response = await uploadApk({
      apiKey,
      apkPath,
      apkSizeBytes: apkStats.size,
      uploadUrl,
      note,
      timeoutSeconds,
    });

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(
        [
          `Drebin451 upload failed with HTTP ${response.statusCode} ${response.statusMessage}`.trim(),
          response.body ? `Response body:\n${truncate(response.body)}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    github.info(`Drebin451 upload succeeded with HTTP ${response.statusCode}.`);
    await writeOutputs(response.body);
  } catch (error) {
    github.setFailed(error instanceof Error ? error.message : String(error));
  }
}

function parsePositiveInteger(value: string, inputName: string): number {
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${inputName} must be a positive integer.`);
  }
  return parsed;
}

async function writeOutputs(responseBody: string): Promise<void> {
  github.setOutput("response-json", responseBody);

  let json: AppVersionResponse;
  try {
    json = JSON.parse(responseBody) as AppVersionResponse;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    github.warning(`Upload succeeded, but the response was not valid JSON: ${message}`);
    return;
  }

  setOutputIfPresent("version-id", json.id);
  setOutputIfPresent("app-id", json.appId);
  setOutputIfPresent("application-id", json.applicationId);
  setOutputIfPresent("version-name", json.versionName);
  setOutputIfPresent("version-code", json.versionCode);
  setOutputIfPresent("file-name", json.fileName);
  setOutputIfPresent("file-size-bytes", json.fileSizeBytes);

  const applicationId = stringValue(json.applicationId) || "unknown application";
  const version = [stringValue(json.versionName), stringValue(json.versionCode) ? `(${stringValue(json.versionCode)})` : ""]
    .filter(Boolean)
    .join(" ");

  if (json.applicationId) {
    github.info(`Uploaded ${applicationId}${version ? ` ${version}` : ""}.`);
  }

  await github.appendStepSummary(`### Drebin451 upload\n\nUploaded \`${applicationId}\`${version ? ` \`${version}\`` : ""}.\n`);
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

void run();
