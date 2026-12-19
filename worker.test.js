import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { XMLParser, XMLValidator } from "fast-xml-parser";

test("MCP to private RSS", async t => {
  const token = randomBytes(32).toString("base64url");
  const mf = new Miniflare(convertV4MiniflareOptions({ cf:false,
    modules: true, scriptPath: "dist/index.js", compatibilityDate: "2026-06-01",
    durableObjects: { CATALOG: { className: "Catalog", useSQLite: true } },
    bindings: { MCP_TOKEN_SHA256: createHash("sha256").update(token).digest("hex") }
  }));
  t.after(() => mf.dispose());
  const url = new URL("/mcp", await mf.ready);
  const headers = { authorization: "Bearer " + token };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { method:"POST", headers:{authorization:"Bearer "+"a".repeat(43)} })).status, 401);
  assert.equal((await fetch(url, { headers:{...headers, origin:"https://example.org"} })).status, 403);
  const client = new Client({name:"reader", version:"1"});
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  assert.equal(client.getServerVersion().name, "agent-feed");
  const call = async (name, args, error=false) => {
    const res = await client.callTool({name,arguments:args});
    assert.equal(!!res.isError,error,res.content[0].text);
    if (!error) return JSON.parse(res.content[0].text);
  };
  assert.equal((await client.listTools()).tools.length,8);
  const a = {feed_id:"a"}, b = {feed_id:"b"};
  const {rss_url:first} = await call("create_feed",{...a,title:"A & <B>"});
  const {rss_url:second} = await call("create_feed",{...b,title:"Other",instructions:"Use a table",description:"Weather updates"});
  assert.notEqual(first,second);
  assert.equal((await call("get_feed_url",a)).rss_url,first);
  await call("create_feed",{...a,title:"duplicate"},true);
  const list = await call("list_feeds",{});
  assert.equal(list.feeds.length,2);
  assert.ok(!JSON.stringify(list).includes("/rss/"));
  const get = async u => {
    const r = await fetch(u);
    assert.equal(r.status,200);
    assert.match(r.headers.get("content-type"),/rss\+xml/);
    const xml = await r.text();
    assert.equal(XMLValidator.validate(xml),true);
    return new XMLParser().parse(xml).rss.channel;
  };
  const article = {...a,title:"Hi & 🐈",body:"<script>\nA & B",link:"https://example.com/?a=2&b=1",retry_key:"k"};
  await call("publish_article",{...article,link:"javascript:alert(1)"},true);
  await call("publish_article",{...article,body:"bad\0text"},true);
  const id = (await call("publish_article",article)).article_id;
  assert.equal((await call("publish_article",article)).article_id,id);
  await call("publish_article",{...article,title:"changed"},true);
  const channel = await get(first);
  assert.equal(channel.title,"A & <B>");
  assert.equal(channel.item.title,article.title);
  assert.equal(channel.item.link,article.link);
  assert.equal(channel.item.description,"&lt;script&gt;<br/>A &amp; B");
  assert.equal((await get(second)).item,undefined);
  const etag = (await fetch(first,{method:"HEAD"})).headers.get("etag");
  const poll = async () => (await fetch(first,{headers:{"if-none-match":etag}})).status;
  assert.equal(await poll(),304);
  assert.equal((await call("get_feed_instructions",a)).instructions,"");
  const instructions = "Lead with a summary. Use headings and cite primary sources.";
  const description = "Research & industry news";
  await call("set_feed_instructions",{...a,instructions});
  assert.equal(await poll(),304);
  await call("set_feed_description",{...a,description});
  assert.equal(await poll(),200);
  assert.deepEqual(await call("get_feed_instructions",a),{...a,title:"A & <B>",description,instructions});
  assert.deepEqual(await call("get_feed_instructions",b),{...b,title:"Other",description:"Weather updates",instructions:"Use a table"});
  assert.equal((await call("list_feeds",{})).feeds[0].description,description);
  assert.equal((await get(first)).description,description);
  assert.ok(!(await (await fetch(first)).text()).includes(instructions));
  await call("set_feed_instructions",{...a,instructions:""});
  assert.equal((await call("get_feed_instructions",a)).instructions,"");
  await call("set_feed_description",{...a,description:"  "},true);
  await call("set_feed_instructions",{feed_id:"unknown",instructions},true);
  await call("publish_article",{...a,title:"Updated",body:"New"});
  assert.equal(await poll(),200);
  const rotated = (await call("rotate_feed_url",a)).rss_url;
  assert.equal((await fetch(first)).status,404);
  assert.equal((await get(rotated)).item[1].guid,channel.item.guid);
  const markdown = {
    ...b, format:"markdown", title:"Notes", retry_key:"md-1",
    body: '## Highlights\n\n**First** & second\n\n- News\n- [Docs](https://example.org)\n\n' +
      '|Day|Total|\n|---|---|\n|Mon|42|\n\n~~~js\nconst x = 1;\n~~~\n\n<span style="color:navy">Live</span>'
  };
  const published = await call("publish_article",markdown);
  assert.equal((await call("publish_article",markdown)).article_id,published.article_id);
  await call("publish_article",{...markdown,format:"html"},true);
  await call("publish_article",{...markdown,format:"pdf"},true);
  const rich = (await get(second)).item;
  assert.equal(rich.description, rich["content:encoded"]);
  for (const part of ["<h2>Highlights</h2>", "<strong>First</strong>", "<ul>", "<table>",
      '<a href="https://example.org">', "<pre><code", '<span style="color:navy">Live</span>'])
    assert.ok(rich.description.includes(part), part);
  const html = '<style>.lead{color:#359}</style><p class="lead" style="padding: 1em">A &amp; B ]]> 🐈</p>';
  await call("publish_article",{...b,format:"html",title:"Styled",body:html});
  const styled = (await get(second)).item[0];
  assert.equal(styled.description,html);
  assert.equal(styled["content:encoded"],html);
  await client.close();
});
