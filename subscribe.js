import {readFileSync, writeFileSync} from "node:fs";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { XMLValidator } from "fast-xml-parser";
const {mcpServers} = JSON.parse(readFileSync(process.argv[2]));
const {url,headers} = mcpServers["agent-feed"] ?? mcpServers["agent-rss"];
const client = new Client({name:"subscribe",version:"1"});
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(url), {requestInit:{headers}}));
  console.log((await client.listTools()).tools.map(t=>t.name));
  const call = async (name,args) => {
    const r = await client.callTool({name,arguments:args});
    if (r.isError) throw Error(name+" failed");
    return JSON.parse(r.content[0].text);
  };
  const feed_id = "inbox";
  const exists = (await call("list_feeds",{})).feeds.some(f=>f.feed_id===feed_id);
  const {rss_url} = exists ? await call("get_feed_url",{feed_id}) :
    await call("create_feed",{feed_id,title:"Agent Inbox",description:"Articles from your agents"});
  if (!rss_url.startsWith(new URL(url).origin+"/rss/")) throw Error("Unexpected feed origin");
  writeFileSync(process.argv[3],rss_url+"\n",{mode:0o600});
  const response = await fetch(rss_url);
  const xml = await response.text();
  console.log(response.status,response.headers.get("content-type"),XMLValidator.validate(xml)===true,xml.includes("<title>Agent Inbox</title>"));
} catch(e) {
  console.error(e.name,e.code,e.cause?.code,String(e.message).replace(/https?:\/\/\S+/g,"[URL]").slice(0,150));
  process.exitCode = 1;
} finally { await client.close() }
