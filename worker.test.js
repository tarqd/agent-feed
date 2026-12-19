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
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length,13);
  assert.equal(tools.find(t => t.name === "set_feed_limit").annotations.destructiveHint,true);
  assert.equal(tools.find(t => t.name === "delete_article").annotations.destructiveHint,true);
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

  // Edit the older post, including conditional polling and stale concurrent writes.
  const page = await call("list_articles",{...b,limit:1});
  assert.equal(page.articles[0].title,"Styled");
  assert.equal(page.articles[0].body,undefined);
  const older = await call("list_articles",{...b,limit:1,before:page.next_before});
  assert.equal(older.next_before,null);
  assert.equal(older.articles[0].article_id,published.article_id);
  const ref = {...b,article_id:published.article_id};
  const current = await call("get_article",ref);
  assert.equal(current.body,markdown.body);
  assert.equal(current.revision,1);
  const patch = {...ref,revision:current.revision,body:"**Corrections**",link:"https://example.org/news"};
  await call("get_article",{...ref,...a},true);
  await call("update_article",{...patch,...a},true);
  await call("update_article",ref,true);
  await call("update_article",{...ref,revision:1},true);
  await call("update_article",{...patch,link:"javascript:bad"},true);
  const before = (await fetch(second,{method:"HEAD"})).headers.get("etag");
  const edited = await call("update_article",patch);
  assert.equal(edited.revision,2);
  assert.equal(edited.published_at,current.published_at);
  assert.equal(edited.title,current.title);
  assert.ok(edited.updated_at);
  assert.equal((await fetch(second,{headers:{"if-none-match":before}})).status,200);
  const corrected = (await get(second)).item;
  assert.equal(corrected.length,2);
  assert.equal(corrected[0].guid,styled.guid);
  assert.equal(corrected[1].guid,rich.guid);
  assert.equal(corrected[1].pubDate,rich.pubDate);
  assert.equal(corrected[1]["atom:updated"],edited.updated_at);
  assert.match(corrected[1].description,/<strong>Corrections<\/strong>/);
  await call("update_article",{...patch,title:"Stale"},true);
  assert.equal((await call("publish_article",markdown)).duplicate,true);
  assert.equal((await call("get_article",ref)).body,patch.body);
  const same = await call("update_article",{...patch,revision:2});
  assert.equal(same.changed,false);
  const renamed = await call("update_article",{...ref,revision:2,title:"Revised"});
  assert.equal(renamed.link,patch.link);
  await call("update_article",{...ref,revision:3,format:"html",body:html,link:null});
  const final = (await get(second)).item[1];
  assert.equal(final.title,"Revised");
  assert.equal(final.link,undefined);
  assert.equal(final.description,html);
  await call("update_article",{...ref,revision:4,format:"text"});
  assert.equal((await get(second)).item[1]["content:encoded"],undefined);

  const tag = async () => (await fetch(second,{method:"HEAD"})).headers.get("etag");
  const preDelete = await tag();
  await call("delete_article",{...ref,...a},true);
  await call("delete_article",{...ref,revision:1},true);
  assert.equal(await tag(),preDelete);
  assert.deepEqual(await call("delete_article",ref),{...ref,deleted:true});
  assert.equal((await fetch(second,{headers:{"if-none-match":preDelete}})).status,200);
  assert.equal((await get(second)).item.guid,styled.guid);
  assert.equal((await call("list_articles",b)).articles.length,1);
  await call("get_article",ref,true);
  await call("update_article",{...ref,revision:5,title:"Gone"},true);
  await call("delete_article",ref,true);
  await call("publish_article",markdown,true);
  assert.equal((await get(rotated)).item.length,2);
  await call("delete_article",{...b,article_id:page.articles[0].article_id,revision:1});
  assert.equal((await get(second)).item,undefined);

  // Removing a non-leading item in a full feed keeps the count and revision sum equal.
  const ids = [];
  for (let i=0; i<51; i++) {
    const post = await call("publish_article",{...b,title:"Entry "+i,body:"Post"});
    ids.push(post.article_id);
  }
  assert.equal((await call("list_feeds",{})).feeds.find(f=>f.feed_id==="b").article_count,51);
  const fullTag = await tag();
  assert.equal((await get(second)).item[49].title,"Entry 1");
  await call("delete_article",{...b,article_id:ids[20]});
  assert.notEqual(await tag(),fullTag);
  const window = (await get(second)).item;
  assert.equal(window.length,50);
  assert.equal(window[49].title,"Entry 0");
  assert.ok(!window.some(i => i.title==="Entry 20"));

  // Unlimited feeds keep more items than the RSS window. A lower cap takes effect immediately.
  const info = async id => (await call("list_feeds",{})).feeds.find(f=>f.feed_id===id);
  assert.equal((await info("b")).max_items,null);
  assert.equal((await info("b")).article_count,50);
  const originalTag = await tag();
  for (const max_items of [0,-1,1.5]) await call("set_feed_limit",{...b,max_items},true);
  await call("set_feed_limit",b,true);
  await call("set_feed_limit",{feed_id:"unknown",max_items:2},true);
  assert.equal(await tag(),originalTag);
  const limit = await call("set_feed_limit",{...b,max_items:2});
  assert.equal(limit.removed_count,48);
  assert.equal((await info("b")).max_items,2);
  assert.notEqual(await tag(),originalTag);
  assert.deepEqual((await get(second)).item.map(i=>i.title),["Entry 50","Entry 49"]);
  await call("get_article",{...b,article_id:ids[48]},true);
  assert.equal((await info("a")).article_count,2);

  const c = {feed_id:"c"};
  const capped = await call("create_feed",{...c,title:"Rolling",max_items:2});
  assert.equal(capped.max_items,2);
  const post = {...c,body:"Test",title:"First",retry_key:"one"};
  const firstPost = await call("publish_article",post);
  const next = {...post,title:"Second",retry_key:"two"};
  await call("publish_article",next);
  await call("update_article",{...c,article_id:firstPost.article_id,revision:1,title:"Edited"});
  assert.equal((await call("publish_article",next)).duplicate,true);
  await call("publish_article",{...next,title:"Conflict"},true);
  assert.equal((await info("c")).article_count,2);
  const third = await call("publish_article",{...c,title:"Third",body:"Three"});
  assert.equal(third.removed_count,1);
  await call("publish_article",post,true);
  assert.deepEqual((await get(capped.rss_url)).item.map(i=>i.title),["Third","Second"]);
  assert.equal((await call("set_feed_limit",{...c,max_items:1})).removed_count,1);
  assert.equal((await get(capped.rss_url)).item.title,"Third");
  await call("publish_article",next,true);
  await call("set_feed_limit",{...c,max_items:null});
  await call("publish_article",{...c,title:"Fourth",body:"Four"});
  assert.equal((await info("c")).max_items,null);
  assert.equal((await info("c")).article_count,2);
  await client.close();
});
