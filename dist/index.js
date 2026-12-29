"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const github_1 = require("./github");
const main_1 = require("./main");
async function main() {
    let apiKey = "";
    try {
        apiKey = (0, github_1.getInput)("api-key", { required: true });
        (0, github_1.setSecret)(apiKey);
        await (0, main_1.run)(apiKey);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        (0, github_1.setFailed)(apiKey ? message.replaceAll(apiKey, "***") : message);
    }
}
void main();
//# sourceMappingURL=index.js.map