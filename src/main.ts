import * as github from "./github";
import { readIcon } from "./icon";
import { FileInfo, fileNameKey, filePaths, MAX_FILE_BYTES, MAX_FILES, multipart, withFiles } from "./multipart";
import { apiBase, post, UploadPolicy } from "./upload";

type Release = {
  id: string;
  appId: string;
  projectId: string;
  versionName: string;
  files: (FileInfo & { id: string })[];
};

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

function releaseInputs() {
  const raw = { trimWhitespace: false };
  const required = { ...raw, required: true };
  const paths = filePaths(github.getInput("files", required));
  const fields = {
    projectId: github.getInput("project-id", required),
    projectName: github.getInput("project-name", raw),
    versionName: github.getInput("version-name", raw),
    note: github.getInput("note", raw),
  };
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(fields.projectId)) {
    throw new Error("project-id must match [A-Za-z0-9][A-Za-z0-9._-]{0,99} exactly.");
  }
  for (const [name, value] of [["project-name", fields.projectName], ["version-name", fields.versionName]]) {
    if (/\p{Cc}/u.test(value) || [...value].length > 128) {
      throw new Error(`${name} must be at most 128 characters and contain no control characters.`);
    }
  }
  if ([...fields.note].length > 2000) throw new Error("note must be at most 2000 characters.");

  const keepLatest = github.getInput("keep-latest").toLowerCase() || "false";
  if (keepLatest !== "true" && keepLatest !== "false") throw new Error("keep-latest must be true or false.");
  const uuidInput = (name: string) => {
    const value = github.getInput(name, raw);
    if (value && !isUuid(value)) throw new Error(`${name} must be a UUID.`);
    return value;
  };
  const replaceReleaseId = uuidInput("replace-release-id");
  const addToReleaseId = uuidInput("add-to-release-id");
  const replaceFileId = uuidInput("replace-file-id");
  if ([keepLatest === "true", replaceReleaseId, addToReleaseId].filter(Boolean).length > 1) {
    throw new Error("keep-latest, replace-release-id and add-to-release-id are mutually exclusive.");
  }
  if (replaceFileId && (!addToReleaseId || paths.length !== 1)) {
    throw new Error("replace-file-id requires add-to-release-id and exactly one file.");
  }
  if (addToReleaseId && (fields.projectName || fields.versionName || fields.note)) {
    throw new Error("Omit project-name, version-name and note when using add-to-release-id.");
  }

  const query = new URLSearchParams();
  let policy: UploadPolicy = "append";
  if (keepLatest === "true") {
    query.set("keepLatest", "true");
    policy = "keep-latest";
  } else if (replaceReleaseId) {
    query.set("replaceReleaseId", replaceReleaseId);
    policy = "replace";
  } else if (addToReleaseId) {
    query.set("addToReleaseId", addToReleaseId);
    if (replaceFileId) query.set("replaceFileId", replaceFileId);
    policy = replaceFileId ? "replace-file" : "add-files";
  }
  const path = query.size ? `/releases?${query}` : "/releases";
  return { paths, fields, policy, path, replaceReleaseId, addToReleaseId };
}

function parseRelease(body: string, input: ReturnType<typeof releaseInputs>, sent: FileInfo[]): Release {
  const invalid = (reason: string) => new Error(`${reason} Check the release before retrying.`);
  let release: Release;
  try {
    release = JSON.parse(body);
  } catch {
    throw invalid("Invalid release JSON.");
  }
  if (!release || !isUuid(release.id) || typeof release.versionName !== "string" ||
      release.projectId !== input.fields.projectId || typeof release.appId !== "string" ||
      !/^[A-Za-z0-9_-][A-Za-z0-9._@-]*:[A-Za-z0-9._-]+$/.test(release.appId) ||
      !release.appId.endsWith(`:${release.projectId}`)) {
    throw invalid("Invalid release ID, app ID, project ID or version name in response.");
  }
  if (input.replaceReleaseId.toLowerCase() === release.id.toLowerCase()) {
    throw invalid("Replacement did not return a new release ID.");
  }
  if (input.addToReleaseId && input.addToReleaseId.toLowerCase() !== release.id.toLowerCase()) {
    throw invalid("Server updated an unexpected release ID.");
  }
  if (!Array.isArray(release.files) || release.files.length > MAX_FILES ||
      (!input.addToReleaseId && release.files.length !== sent.length)) {
    throw invalid("Invalid file list in release response.");
  }
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const file of release.files) {
    if (!file || !isUuid(file.id) || typeof file.fileName !== "string" || !Number.isSafeInteger(file.fileSizeBytes) ||
        file.fileSizeBytes < 1 || file.fileSizeBytes > MAX_FILE_BYTES) {
      throw invalid("Invalid file metadata in release response.");
    }
    ids.add(file.id.toLowerCase());
    try {
      names.add(fileNameKey(file.fileName));
    } catch {
      throw invalid("Unsafe file name in release response.");
    }
  }
  if (ids.size !== release.files.length || names.size !== release.files.length ||
      !sent.every(({ fileName, fileSizeBytes }) => release.files.some((file) =>
        file.fileName === fileName && file.fileSizeBytes === fileSizeBytes))) {
    throw invalid("Release response does not contain the expected files.");
  }
  return release;
}

export async function run(apiKey: string): Promise<void> {
  const input = releaseInputs();
  const timeout = github.getInput("timeout-seconds") || "3600";
  const timeoutSeconds = Number(timeout);
  if (!/^\d+$/.test(timeout) || timeoutSeconds <= 0 || timeoutSeconds * 1000 > 0x7fffffff) {
    throw new Error("timeout-seconds must be a positive integer no larger than 2147483.");
  }
  const apiUrl = apiBase(github.getInput("api-url") || "https://api.drebin451.com/v1");
  const connection = { apiKey, apiUrl, timeoutSeconds };
  const iconPath = github.getInput("icon-path", { trimWhitespace: false });
  const { release, response } = await withFiles(input.paths, async (files) => {
    const response = await post(connection, input.path, multipart(input.fields, files), input.policy);
    return { release: parseRelease(response.body, input, files), response };
  });

  const root = `${apiUrl}/apps/${release.appId}/releases/${release.id}`;
  const downloads = Object.fromEntries(release.files.map(({ id }) => [id, `${root}/files/${id}/download`]));
  const redact = (value: string) => value.replaceAll(apiKey, "***");
  const outputs = {
    "release-id": release.id,
    "app-id": release.appId,
    "project-id": release.projectId,
    "version-name": release.versionName,
    "files-json": JSON.stringify(release.files),
    "response-json": response.body,
    "download-url": `${root}/download`,
    "file-download-urls-json": JSON.stringify(downloads),
  };
  for (const [name, value] of Object.entries(outputs)) github.setOutput(name, redact(value));
  github.info(`Drebin451 release published with HTTP ${response.statusCode}.`);
  const version = release.versionName.replace(/[\r\n`]/g, " ");
  const count = release.files.length;
  await github.appendStepSummary(redact(
    `### Drebin451 release\n\n\`${release.projectId}\` · \`${version}\` · ${count} ${count === 1 ? "file" : "files"}\n\nRelease: \`${release.id}\`\n`,
  ));

  if (iconPath) {
    try {
      const icon = await readIcon(iconPath);
      // Optional artwork should not consume the remainder of the release job.
      await post({ ...connection, timeoutSeconds: Math.min(30, timeoutSeconds) }, `/apps/${release.appId}/icon`, {
        contentType: "application/octet-stream", contentLength: icon.length, chunks: [icon],
      });
      github.info("Updated Drebin451 app icon.");
    } catch {
      // File paths and HTTP error bodies may contain credentials or private identifiers.
      github.warning("Release published, but the optional app icon could not be updated. Do not retry the release for this warning.");
    }
  }
}
