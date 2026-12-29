import { getInput, setFailed, setSecret } from "./github";
import { run } from "./main";

async function main(): Promise<void> {
  let apiKey = "";
  try {
    apiKey = getInput("api-key", { required: true });
    setSecret(apiKey);
    await run(apiKey);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setFailed(apiKey ? message.replaceAll(apiKey, "***") : message);
  }
}

void main();
