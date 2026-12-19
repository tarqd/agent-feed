import { randomBytes, createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
const token = randomBytes(32).toString("base64url");
const url = "https://agent-rss.tarq.workers.dev/mcp";
const config = { mcpServers: { "agent-feed": { type: "http", url, headers: { Authorization: "Bearer " + token } } } };
writeFileSync(process.argv[2], JSON.stringify(config, null, 2) + "\n", {mode:0o600,flag:"wx"});
console.log(createHash("sha256").update(token).digest("hex"));
