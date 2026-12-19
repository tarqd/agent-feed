import { DurableObject } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { marked } from "marked";
import { z } from "zod";

const headers = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};
const missing = () => new Response("Not found", { status: 404, headers });
const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
const newKey = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const escapeXml = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

function render(feed, items, origin) {
  const xml = escapeXml;
  // Readers interpret description as HTML after XML decoding.
  const article = item => {
    const html = item.html ?? xml(item.body).replace(/\r\n?|\n/g, "<br/>");
    const encoded = xml(html);
    return `<item>
      <guid isPermaLink="false">urn:uuid:${item.id}</guid>
      <title>${xml(item.title)}</title>
      <pubDate>${new Date(item.published).toUTCString()}</pubDate>
      ${item.link ? "<link>" + xml(item.link) + "</link>" : ""}
      <description>${encoded}</description>
      ${item.html ? `<content:encoded>${encoded}</content:encoded>` : ""}
    </item>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
  <title>${xml(feed.title)}</title>
  <link>${xml(origin)}/</link>
  <description>${xml(feed.description)}</description>
  <lastBuildDate>${new Date(Math.max(items[0]?.published ?? feed.created, feed.description_updated)).toUTCString()}</lastBuildDate>
  ${items.map(article).join("\n")}
</channel></rss>`;
}

// One private catalog for this installation. Synchronous SQL keeps each operation atomic.
export class Catalog extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS feeds (
        feed_id TEXT PRIMARY KEY, title TEXT, description TEXT, key TEXT UNIQUE, created INTEGER
      );
      CREATE TABLE IF NOT EXISTS articles (
        seq INTEGER PRIMARY KEY, id TEXT UNIQUE, feed_id TEXT REFERENCES feeds(feed_id),
        title TEXT, body TEXT, link TEXT, published INTEGER, retry_key TEXT,
        UNIQUE(feed_id, retry_key)
      );
      CREATE INDEX IF NOT EXISTS recent ON articles(feed_id, seq DESC);
    `);
    // Upgrade existing catalogs without rewriting article bodies or IDs.
    const feedColumns = this.sql.exec("PRAGMA table_info(feeds)").toArray();
    if (!feedColumns.some(c => c.name === "instructions"))
      this.sql.exec("ALTER TABLE feeds ADD COLUMN instructions TEXT NOT NULL DEFAULT ''");
    if (!feedColumns.some(c => c.name === "description_updated"))
      this.sql.exec("ALTER TABLE feeds ADD COLUMN description_updated INTEGER NOT NULL DEFAULT 0");
    const columns = this.sql.exec("PRAGMA table_info(articles)").toArray();
    if (!columns.some(c => c.name === "format"))
      this.sql.exec("ALTER TABLE articles ADD COLUMN format TEXT NOT NULL DEFAULT 'text'");
    if (!columns.some(c => c.name === "html"))
      this.sql.exec("ALTER TABLE articles ADD COLUMN html TEXT");
  }

  run(name, input, origin) {
    const { feed_id, title, description, link, retry_key, format = "text" } = input;
    const sql = this.sql;
    if (name === "list_feeds") {
      return { feeds: sql.exec("SELECT feed_id, title, description FROM feeds ORDER BY feed_id").toArray() };
    }
    const feed = sql.exec("SELECT * FROM feeds WHERE feed_id=?", feed_id).toArray()[0];
    const subscription = key => ({ feed_id, rss_url: origin + "/rss/" + key + ".xml" });
    if (name === "create_feed") {
      if (feed) return { error: "Feed ID already exists. Use get_feed_url." };
      const key = newKey();
      sql.exec("INSERT INTO feeds(feed_id,title,description,key,created,instructions) VALUES (?,?,?,?,?,?)",
        feed_id, title, description ?? title, key, Date.now(), input.instructions ?? "");
      return subscription(key);
    }
    if (!feed) return { error: "Unknown feed ID" };
    if (name === "get_feed_instructions") {
      return { feed_id, title: feed.title, description: feed.description, instructions: feed.instructions };
    }
    if (name === "set_feed_instructions") {
      sql.exec("UPDATE feeds SET instructions=? WHERE feed_id=?", input.instructions, feed_id);
      return { feed_id, instructions: input.instructions };
    }
    if (name === "set_feed_description") {
      if (description !== feed.description) {
        sql.exec("UPDATE feeds SET description=?, description_updated=max(description_updated+1, ?) WHERE feed_id=?",
          description, Date.now(), feed_id);
      }
      return { feed_id, description };
    }
    if (name === "get_feed_url") return subscription(feed.key);
    if (name === "rotate_feed_url") {
      const key = newKey();
      sql.exec("UPDATE feeds SET key=? WHERE feed_id=?", key, feed_id);
      return subscription(key);
    }
    if (name !== "publish_article") return { error: "Unknown tool" };
    const body = format === "text" ? input.body.trim() : input.body;
    if (retry_key) {
      const prior = sql.exec("SELECT * FROM articles WHERE feed_id=? AND retry_key=?", feed_id, retry_key).toArray()[0];
      if (prior) {
        if (prior.title !== title || prior.body !== body || prior.format !== format || prior.link !== (link ?? null))
          return { error: "Retry key already used for different content" };
        return { feed_id, article_id: prior.id, duplicate: true };
      }
    }
    // Parse once at publication. A reader polling the feed never runs the parser.
    let html = null;
    if (format === "markdown") {
      try {
        html = marked.parse(body, { async: false, gfm: true });
      } catch {
        return { error: "Could not render Markdown. Simplify the markup and retry." };
      }
      if (html.length > 100000) return { error: "Rendered HTML exceeds 100,000 characters" };
    }
    const id = crypto.randomUUID();
    sql.exec("INSERT INTO articles(id,feed_id,title,body,link,published,retry_key,format,html) VALUES (?,?,?,?,?,?,?,?,?)",
      id, feed_id, title, body, link ?? null, Date.now(), retry_key ?? null, format, html);
    return { feed_id, article_id: id, duplicate: false };
  }

  read(key, origin, validator, head) {
    const feed = this.sql.exec("SELECT feed_id,title,description,created,description_updated FROM feeds WHERE key=?", key).toArray()[0];
    if (!feed) return missing();
    const latest = this.sql.exec("SELECT id FROM articles WHERE feed_id=? ORDER BY seq DESC LIMIT 1", feed.feed_id).toArray()[0];
    const etag = '"rss1-' + (latest?.id ?? feed.created) + "-" + feed.description_updated + '"';
    const rssHeaders = { ...headers, "Content-Type": "application/rss+xml; charset=utf-8", ETag: etag };
    if (validator === etag) return new Response(null, { status: 304, headers: rssHeaders });
    const items = this.sql.exec(`
      SELECT id, title, link, published,
        CASE WHEN format = 'html' THEN body ELSE html END AS html,
        CASE WHEN format = 'text' THEN body END AS body
      FROM articles WHERE feed_id=? ORDER BY seq DESC LIMIT 50
    `, feed.feed_id);
    return new Response(head ? null : render(feed, items.toArray(), origin), { headers: rssHeaders });
  }
}

const field = (max, trim = true) => (trim ? z.string().trim() : z.string()).min(1).max(max).refine(
  s => s.isWellFormed() && !/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/u.test(s), "Invalid XML text");
const feed_id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).describe("Feed ID, e.g. daily-news");
const title = field(250);
const description = field(1000).describe("Briefly explain which topics and articles belong in this feed. Visible to RSS subscribers.");
const instructions = z.union([field(10000), z.literal("")]).describe("Private editorial guidance for agents, including tone, structure, formatting and sources. Empty string clears it.");

async function mcp(request, store, origin) {
  const server = new McpServer({ name: "agent-feed", title: "Agent Feed", version: "1.2.0" }, {
    instructions: "Use list_feeds to choose a feed by description. Before drafting, call get_feed_instructions and follow its editorial guidance for the article."
  });
  function tool(name, description, inputSchema, readOnlyHint = false, destructiveHint = false) {
    server.registerTool(name, {
      description, inputSchema, annotations: { readOnlyHint, destructiveHint, openWorldHint: false }
    }, async input => {
      const result = await store.run(name, input, origin);
      return { content: [{ type: "text", text: JSON.stringify(result) }], isError: !!result.error };
    });
  }
  tool("create_feed", "Create a feed and return its private RSS URL.", { feed_id, title, description: description.optional(), instructions: instructions.optional() });
  tool("list_feeds", "Choose a feed by ID, title and description of what belongs there.", {}, true);
  tool("get_feed_instructions", "Read the feed description and private writing instructions before drafting an article.", { feed_id }, true);
  tool("set_feed_instructions", "Replace private writing guidance for this feed. Send an empty string to clear.", { feed_id, instructions }, false, true);
  tool("set_feed_description", "Update the brief description of what belongs in the feed, visible to agents and readers.", { feed_id, description }, false, true);
  tool("get_feed_url", "Retrieve a private subscription URL. Only share with intended readers.", { feed_id }, true);
  tool("rotate_feed_url", "Invalidate all existing subscriptions to this feed and return its new URL.", { feed_id }, false, true);
  tool("publish_article", "Read get_feed_instructions before drafting. Publish immediately. Unless the feed specifies otherwise, prefer format=markdown for rich articles with headings, lists, tables, quotes, code, links and HTTPS images. Reuse retry_key for retries of the same article.", {
    feed_id, title, body: field(30000, false).refine(s => !!s.trim(), "Empty article"),
    format: z.enum(["text", "markdown", "html"]).optional().describe("Defaults to plain text. Use markdown for GitHub Flavored Markdown or html for styled HTML. Raw HTML and CSS pass through in both formats. Only publish trusted markup. Use absolute HTTP(S) links and HTTPS image URLs."),
    retry_key: field(128).optional(),
    link: field(2048).refine(s => URL.canParse(s) && /^https?:\/\//i.test(s) && !/[\s\\]/.test(s), "Use an HTTP(S) URL").optional()
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}

async function authorized(request, env) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token || !/^[a-f0-9]{64}$/.test(env.MCP_TOKEN_SHA256 ?? "")) return false;
  const encode = s => new TextEncoder().encode(s);
  const digest = await crypto.subtle.digest("SHA-256", encode(token));
  return crypto.subtle.timingSafeEqual(encode(hex(new Uint8Array(digest))), encode(env.MCP_TOKEN_SHA256));
}

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    const catalog = () => env.CATALOG.getByName("personal");
    if (pathname === "/mcp") {
      const from = request.headers.get("Origin");
      if (from && from !== origin) return new Response(null, { status: 403 });
      if (!await authorized(request, env)) return new Response("Unauthorized", {
        status: 401, headers: { ...headers, "WWW-Authenticate": 'Bearer realm="agent-feed"' }
      });
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      const response = await mcp(request, catalog(), origin);
      const out = new Response(response.body, response);
      out.headers.set("Cache-Control", "no-store");
      return out;
    }
    if (!["GET", "HEAD"].includes(request.method)) return missing();
    if (pathname === "/") return new Response("Private RSS service. Subscribe using your individual feed URL.", { headers });
    const match = /^\/rss\/([a-f0-9]{64})\.xml$/.exec(pathname);
    if (!match) return missing();
    return catalog().read(match[1], origin, request.headers.get("If-None-Match"), request.method === "HEAD");
  }
};
