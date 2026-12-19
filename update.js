// Update an existing installation only. Keep secrets and the existing storage migration.
import { readFileSync } from "node:fs";
const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
if (!account || !token) throw Error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN");
const endpoint = "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(account) + "/workers/scripts/agent-rss";
const headers = { Authorization: "Bearer " + token };
const current = await fetch(endpoint + "/settings", {headers});
const settings = await current.json();
if (!settings.success || !settings.result.bindings.some(b=>b.name==="CATALOG" && b.class_name==="Catalog") ||
    !settings.result.bindings.some(b=>b.name==="MCP_TOKEN_SHA256" && b.type==="secret_text"))
  throw Error("Could not verify existing installation");
const metadata = JSON.parse(readFileSync("metadata.json"));
delete metadata.migrations;
metadata.keep_bindings = ["secret_text"];
const form = new FormData();
form.append("metadata", new Blob([JSON.stringify(metadata)], {type:"application/json"}));
form.append("index.js", new Blob([readFileSync("dist/index.js")], {type:"application/javascript+module"}), "index.js");
const result = await fetch(endpoint, {method:"PUT", headers, body:form});
if (!result.ok) throw Error("Upload failed: " + result.status + " " + JSON.stringify((await result.json()).errors));
console.log("Updated agent-rss");
