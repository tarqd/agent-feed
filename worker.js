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
      ${item.updated ? `<atom:updated>${new Date(item.updated).toISOString()}</atom:updated>` : ""}
      ${item.link ? "<link>" + xml(item.link) + "</link>" : ""}
      <description>${encoded}</description>
      ${item.html ? `<content:encoded>${encoded}</content:encoded>` : ""}
    </item>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
  <title>${xml(feed.title)}</title>
  <link>${xml(origin)}/</link>
  <description>${xml(feed.description)}</description>
  <lastBuildDate>${new Date(Math.max(items[0]?.published ?? feed.created, feed.description_updated, feed.last_deleted, ...items.map(i => i.updated ?? 0))).toUTCString()}</lastBuildDate>
  ${items.map(article).join("\n")}
</channel></rss>`;
}

function summary(row) {
  return {
    feed_id: row.feed_id, article_id: row.id, title: row.title, format: row.format,
    link: row.link, revision: row.revision, published_at: new Date(row.published).toISOString(),
    updated_at: row.updated ? new Date(row.updated).toISOString() : null
  };
}

function sameContent(a, b) {
  return a.title === b.title && a.body === b.body && a.format === b.format && a.link === b.link;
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
      CREATE TABLE IF NOT EXISTS deleted_retry_keys (
        feed_id TEXT REFERENCES feeds(feed_id), retry_key TEXT NOT NULL,
        PRIMARY KEY(feed_id, retry_key)
      );
      CREATE INDEX IF NOT EXISTS recent ON articles(feed_id, seq DESC);
    `);
    // Upgrade existing catalogs without rewriting article bodies or IDs.
    const feedColumns = this.sql.exec("PRAGMA table_info(feeds)").toArray();
    if (!feedColumns.some(c => c.name === "instructions"))
      this.sql.exec("ALTER TABLE feeds ADD COLUMN instructions TEXT NOT NULL DEFAULT ''");
    if (!feedColumns.some(c => c.name === "description_updated"))
      this.sql.exec("ALTER TABLE feeds ADD COLUMN description_updated INTEGER NOT NULL DEFAULT 0");
    if (!feedColumns.some(c => c.name === "last_deleted"))
      this.sql.exec("ALTER TABLE feeds ADD COLUMN last_deleted INTEGER NOT NULL DEFAULT 0");
    if (!feedColumns.some(c => c.name === "max_items"))
      this.sql.exec("ALTER TABLE feeds ADD COLUMN max_items INTEGER CHECK(max_items > 0)");
    const columns = this.sql.exec("PRAGMA table_info(articles)").toArray();
    if (!columns.some(c => c.name === "format"))
      this.sql.exec("ALTER TABLE articles ADD COLUMN format TEXT NOT NULL DEFAULT 'text'");
    if (!columns.some(c => c.name === "html"))
      this.sql.exec("ALTER TABLE articles ADD COLUMN html TEXT");
    if (!columns.some(c => c.name === "revision"))
      this.sql.exec("ALTER TABLE articles ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
    if (!columns.some(c => c.name === "updated"))
      this.sql.exec("ALTER TABLE articles ADD COLUMN updated INTEGER");
    if (!columns.some(c => c.name === "original_request"))
      this.sql.exec("ALTER TABLE articles ADD COLUMN original_request TEXT");
  }

  run(name, input, origin) {
    const { feed_id, title, description } = input;
    const sql = this.sql;
    if (name === "list_feeds") {
      return { feeds: sql.exec(`
        SELECT feed_id, title, description, max_items,
          (SELECT count(*) FROM articles WHERE articles.feed_id=feeds.feed_id) AS article_count
        FROM feeds ORDER BY feed_id
      `).toArray() };
    }
    const feed = sql.exec("SELECT * FROM feeds WHERE feed_id=?", feed_id).toArray()[0];
    const subscription = key => ({ feed_id, rss_url: origin + "/rss/" + key + ".xml" });
    if (name === "create_feed") {
      if (feed) return { error: "Feed ID already exists. Use get_feed_url." };
      const key = newKey();
      const max_items = input.max_items ?? null;
      sql.exec("INSERT INTO feeds(feed_id,title,description,key,created,instructions,max_items) VALUES (?,?,?,?,?,?,?)",
        feed_id, title, description ?? title, key, Date.now(), input.instructions ?? "", max_items);
      return { ...subscription(key), max_items };
    }
    if (!feed) return { error: "Unknown feed ID" };
    if (name === "set_feed_limit") {
      const { max_items } = input;
      return this.ctx.storage.transactionSync(() => {
        sql.exec("UPDATE feeds SET max_items=? WHERE feed_id=?", max_items, feed_id);
        return { feed_id, max_items, removed_count: this.#prune(feed_id, max_items) };
      });
    }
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
    if (name === "list_articles") {
      const limit = input.limit ?? 20;
      const rows = sql.exec(`SELECT seq,id,feed_id,title,format,link,revision,published,updated
        FROM articles WHERE feed_id=? AND seq < ? ORDER BY seq DESC LIMIT ?`,
        feed_id, input.before ?? Number.MAX_SAFE_INTEGER, limit + 1).toArray();
      const page = rows.slice(0, limit);
      return { articles: page.map(summary), next_before: rows.length > limit ? page.at(-1).seq : null };
    }
    if (name === "delete_article") {
      const { article_id, revision } = input;
      return this.ctx.storage.transactionSync(() => {
        const row = sql.exec("SELECT revision,retry_key FROM articles WHERE feed_id=? AND id=?", feed_id, article_id).toArray()[0];
        if (!row) return { error: "Article not found in this feed" };
        if (revision !== undefined && revision !== row.revision)
          return { error: "Article changed. Review get_article before deleting.", current_revision: row.revision };
        // Retain only the retry key so a delayed publish cannot recreate a deleted post.
        if (row.retry_key)
          sql.exec("INSERT INTO deleted_retry_keys(feed_id,retry_key) VALUES (?,?)", feed_id, row.retry_key);
        sql.exec("DELETE FROM articles WHERE feed_id=? AND id=?", feed_id, article_id);
        sql.exec("UPDATE feeds SET last_deleted=max(last_deleted+1, ?) WHERE feed_id=?", Date.now(), feed_id);
        return { feed_id, article_id, deleted: true };
      });
    }
    if (name === "publish_article") {
      if (feed.max_items === null) return this.#save(input);
      return this.ctx.storage.transactionSync(() => {
        const result = this.#save(input);
        if (result.error || result.duplicate) return result;
        return { ...result, removed_count: this.#prune(feed_id, feed.max_items) };
      });
    }
    if (name === "get_article" || name === "update_article") {
      const row = sql.exec("SELECT * FROM articles WHERE feed_id=? AND id=?", feed_id, input.article_id).toArray()[0];
      if (!row) return { error: "Article not found in this feed" };
      if (name === "get_article") return { ...summary(row), body: row.body };
      if (input.revision !== row.revision)
        return { error: "Article changed. Read get_article and reconcile your edits before retrying.", current_revision: row.revision };
      if (["title", "body", "format", "link"].every(k => input[k] === undefined))
        return { error: "Supply at least one of title, body, format or link" };
      return this.#save(input, row);
    }
    return { error: "Unknown tool" };
  }

  // Called inside the same transaction as the limit change or publication.
  // Sequence is publication order, even for edits and same-millisecond posts.
  #prune(feed_id, limit) {
    if (limit === null) return 0;
    const sql = this.sql;
    const excess = sql.exec("SELECT seq FROM articles WHERE feed_id=? ORDER BY seq DESC LIMIT 1 OFFSET ?",
      feed_id, limit).toArray()[0];
    if (!excess) return 0;
    sql.exec(`INSERT INTO deleted_retry_keys(feed_id, retry_key)
      SELECT feed_id, retry_key FROM articles WHERE feed_id=? AND seq<=? AND retry_key IS NOT NULL`,
      feed_id, excess.seq);
    const removed = sql.exec("DELETE FROM articles WHERE feed_id=? AND seq<=?", feed_id, excess.seq).rowsWritten;
    sql.exec("UPDATE feeds SET last_deleted=max(last_deleted+1, ?) WHERE feed_id=?", Date.now(), feed_id);
    return removed;
  }

  #save(input, row) {
    const sql = this.sql;
    const { feed_id, retry_key } = input;
    const title = input.title ?? row?.title;
    const format = input.format ?? row?.format ?? "text";
    const source = input.body ?? row?.body;
    const body = format === "text" ? source.trim() : source;
    const link = input.link === undefined ? row?.link ?? null : input.link;
    const content = { title, body, format, link };
    if (row && sameContent(content, row)) return { ...summary(row), changed: false };
    if (retry_key) {
      if (sql.exec("SELECT 1 FROM deleted_retry_keys WHERE feed_id=? AND retry_key=?", feed_id, retry_key).toArray().length)
        return { error: "This retry key belongs to a deleted article. Use a new key only for an intentional new publication." };
      const prior = sql.exec("SELECT * FROM articles WHERE feed_id=? AND retry_key=?", feed_id, retry_key).toArray()[0];
      if (prior) {
        const original = prior.original_request ? JSON.parse(prior.original_request) : prior;
        if (!sameContent(original, content)) return { error: "Retry key already used for different content" };
        return { feed_id, article_id: prior.id, revision: prior.revision, duplicate: true };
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
    if (row) {
      // Match late publish retries against the initial request, never against an edit.
      const original = row.retry_key && !row.original_request
        ? JSON.stringify({ title: row.title, body: row.body, format: row.format, link: row.link })
        : row.original_request;
      const updated = Math.max(Date.now(), (row.updated ?? row.published) + 1);
      const saved = sql.exec(`UPDATE articles SET title=?, body=?, format=?, link=?, html=?,
        revision=revision+1, updated=?, original_request=? WHERE feed_id=? AND id=? AND revision=?
        RETURNING id,feed_id,title,format,link,revision,published,updated`,
        title, body, format, link, html, updated, original, feed_id, row.id, row.revision).one();
      return { ...summary(saved), changed: true };
    }
    const id = crypto.randomUUID();
    sql.exec("INSERT INTO articles(id,feed_id,title,body,link,published,retry_key,format,html) VALUES (?,?,?,?,?,?,?,?,?)",
      id, feed_id, title, body, link ?? null, Date.now(), retry_key ?? null, format, html);
    return { feed_id, article_id: id, revision: 1, duplicate: false };
  }

  read(key, origin, validator, head) {
    const feed = this.sql.exec("SELECT feed_id,title,description,created,description_updated,last_deleted FROM feeds WHERE key=?", key).toArray()[0];
    if (!feed) return missing();
    // A change to any visible item must invalidate conditional requests.
    const visible = this.sql.exec("SELECT id,revision FROM articles WHERE feed_id=? ORDER BY seq DESC LIMIT 50", feed.feed_id).toArray();
    const revisions = visible.reduce((sum, item) => sum + item.revision, 0);
    const etag = '"rss2-' + (visible[0]?.id ?? feed.created) + "-" + revisions + "-" + feed.description_updated + "-" + feed.last_deleted + '"';
    const rssHeaders = { ...headers, "Content-Type": "application/rss+xml; charset=utf-8", ETag: etag };
    if (validator === etag) return new Response(null, { status: 304, headers: rssHeaders });
    const items = this.sql.exec(`
      SELECT id, title, link, published, updated,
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
const max_items = z.number().int().positive().nullable().describe("Maximum stored articles. Use null for unlimited retention. Oldest publications are permanently deleted first.");
const article_id = z.string().uuid();
const body = field(30000, false).refine(s => !!s.trim(), "Empty article");
const format = z.enum(["text", "markdown", "html"]);
const link = field(2048).refine(s => URL.canParse(s) && /^https?:\/\//i.test(s) && !/[\s\\]/.test(s), "Use an HTTP(S) URL");
const description = field(1000).describe("Briefly explain which topics and articles belong in this feed. Visible to RSS subscribers.");
const instructions = z.union([field(10000), z.literal("")]).describe("Private editorial guidance for agents, including tone, structure, formatting and sources. Empty string clears it.");

async function mcp(request, store, origin) {
  const server = new McpServer({ name: "agent-feed", title: "Agent Feed", version: "1.5.0" }, {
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
  tool("create_feed", "Create a feed and return its private RSS URL. Retention defaults to unlimited.", {
    feed_id, title, description: description.optional(), instructions: instructions.optional(), max_items: max_items.optional()
  });
  tool("list_feeds", "List feeds with their descriptions, article counts and retention limits.", {}, true);
  tool("set_feed_limit", "Set the number of newest articles to retain. Permanently deletes excess articles immediately and on future publications. Use null to disable.", { feed_id, max_items }, false, true);
  tool("get_feed_instructions", "Read the feed description and private writing instructions before drafting an article.", { feed_id }, true);
  tool("set_feed_instructions", "Replace private writing guidance for this feed. Send an empty string to clear.", { feed_id, instructions }, false, true);
  tool("set_feed_description", "Update the brief description of what belongs in the feed, visible to agents and readers.", { feed_id, description }, false, true);
  tool("get_feed_url", "Retrieve a private subscription URL. Only share with intended readers.", { feed_id }, true);
  tool("rotate_feed_url", "Invalidate all existing subscriptions to this feed and return its new URL.", { feed_id }, false, true);
  tool("list_articles", "Find article IDs and revisions in this feed, newest first. Pass next_before as before for older posts.", {
    feed_id, limit: z.number().int().min(1).max(50).optional(), before: z.number().int().positive().optional()
  }, true);
  tool("get_article", "Read the current article including its editable source and revision.", { feed_id, article_id }, true);
  tool("delete_article", "Permanently delete one article from the specified feed. Confirm the target with get_article first. Readers may retain cached copies.", {
    feed_id, article_id,
    revision: z.number().int().positive().optional().describe("Pass the revision from get_article to prevent deletion after a concurrent edit.")
  }, false, true);
  tool("update_article", "Edit a published article in place. Read get_article and get_feed_instructions first. Supply only changed fields. Body replaces the full source. The GUID and publication date stay fixed.", {
    feed_id, article_id, revision: z.number().int().positive().describe("Current revision from get_article"),
    title: title.optional(), body: body.optional(), format: format.optional(),
    link: link.nullable().optional().describe("Use null to remove the link. Omit to preserve it.")
  }, false, true);
  tool("publish_article", "Read get_feed_instructions before drafting. Publish immediately. A feed at its retention limit drops the oldest article. Unless the feed specifies otherwise, prefer format=markdown for rich articles with headings, lists, tables, quotes, code, links and HTTPS images. Reuse retry_key for retries of the same article.", {
    feed_id, title, body,
    format: format.optional().describe("Defaults to plain text. Use markdown for GitHub Flavored Markdown or html for styled HTML. Raw HTML and CSS pass through in both formats. Only publish trusted markup. Use absolute HTTP(S) links and HTTPS image URLs."),
    retry_key: field(128).optional(),
    link: link.optional()
  }, false, true);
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
