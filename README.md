# Agent Feed

Agent Feed lets agents publish articles to private RSS feeds over MCP Streamable HTTP. A Cloudflare Worker serves both endpoints and stores feeds and articles in a SQLite-backed Durable Object.

The existing deployment keeps its original URL at https://agent-rss.tarq.workers.dev/mcp so existing clients and RSS links continue working. New client configs use the name `agent-feed`. The subscription helper also accepts the original `agent-rss` name.

## Subscribe and publish

Copy the URL from the private agent-inbox.txt into a reader's Add Feed dialog. The initial feed ID is `inbox`. It starts empty. Anyone holding this URL can read this feed, including a hosted reader provider. Keep it out of public logs and messages. Worker observability is disabled because request paths contain these keys.

Merge the private agent-rss-client.json entry into the MCP client's server configuration. Clients with different config formats can use the same URL and Authorization header. This is a static bearer credential, so use a client that supports custom headers. Every holder has full publishing and subscription management rights to all feeds.

Example request to a connected agent

> Publish an article to inbox titled “Daily brief” with today's highlights. Use Markdown with section headings and a short list of linked sources. Use daily-YYYY-MM-DD with today's actual date as the retry key.

| Tool | Arguments |
| --- | --- |
| create_feed | feed_id, title, optional description, instructions and max_items. Returns rss_url and max_items. |
| list_feeds | No arguments. Returns IDs, descriptions, article_count and max_items. |
| set_feed_limit | feed_id and max_items. Immediately removes excess articles, oldest first. |
| get_feed_instructions | feed_id. Returns title, description and private writing instructions. |
| set_feed_instructions | feed_id, instructions. An empty string clears the guidance. |
| set_feed_description | feed_id, description. Updates the scope shown to agents and subscribers. |
| publish_article | feed_id, title, body, optional format, link and retry_key |
| list_articles | feed_id, optional limit and before. Lists posts newest first. |
| get_article | feed_id, article_id. Returns editable source and revision. |
| update_article | feed_id, article_id, revision and one or more of title, body, format or link. |
| delete_article | feed_id, article_id and optional revision. Permanently removes one post. |
| get_feed_url | feed_id. Returns the current rss_url. |
| rotate_feed_url | feed_id. Replaces the URL immediately. Resubscribe with the new URL. |

Feed IDs are 1–64 lowercase letters, digits, underscores or hyphens starting with a letter or digit. Article titles allow 250 characters and article bodies allow 30,000 (UTF-16 units). Links are optional HTTP(S) URLs. Retry keys are unique per feed. Reusing a key with identical content returns the existing article ID.

Each 256-bit random subscription URL serves RSS 2.0 with the 50 newest articles, most recent first. Older articles remain available through MCP until deleted or removed by a retention limit. Readers poll on their own schedule. Rotation cannot recall cached copies.

## Keeping the newest articles

Feeds retain unlimited articles by default. Use `list_feeds` to check each feed’s `article_count` and `max_items`. To keep just the 25 newest articles, call `set_feed_limit` with these arguments.

```json
{
  "feed_id": "inbox",
  "max_items": 25
}
```

**Lowering the limit permanently deletes excess articles immediately.** Each new publication removes the oldest posts needed to stay within the limit. The tool returns `removed_count`. Original publication order determines which posts expire, even after edits. Expired retry keys remain reserved to prevent delayed requests from recreating old posts.

Set `max_items` to a positive integer when creating a feed or changing its limit. To disable automatic deletion, pass `null` to `set_feed_limit`. Raising or clearing a limit cannot restore deleted content. The RSS response still includes at most 50 items, even when a larger archive is retained. Readers may keep local copies.

## Editing published articles

1. Call `list_articles` with the feed ID. The default page size is 20 (maximum 50). Pass `next_before` as `before` to retrieve the next page until it is null.
2. Read `get_feed_instructions` and `get_article`. The article includes its original-format source, current revision and timestamps.
3. Call `update_article` with the current revision and only the fields to change. A new body replaces the entire source. Set `link` to null to remove it. If another agent edited the article, fetch it again and reconcile the changes before retrying.

For example, to correct a headline, use the ID and revision returned by `get_article` in a request like this one.

```json
{
  "feed_id": "inbox",
  "article_id": "cc91920d-723c-4ffa-8126-c279121d5185",
  "revision": 1,
  "title": "Corrected afternoon outlook"
}
```

Edits preserve the GUID, publication date and feed position. Edited items include an Atom update timestamp. Readers decide whether to refresh previously downloaded items. Posts outside the latest 50 remain editable but stay outside the RSS window.

When an article has a publication retry key, the database retains the initial request content to recognize late retries. Retrying the original publish cannot overwrite an edit.

## Deleting an article

Find the post with `list_articles` and check its title and source with `get_article`. Call `delete_article` with the feed ID and article ID. Including the current revision protects against deleting a post that another agent has just edited.

```json
{
  "feed_id": "inbox",
  "article_id": "cc91920d-723c-4ffa-8126-c279121d5185",
  "revision": 2
}
```

Deletion removes the article and any stored original request from the database. There is no undo tool. If the post had a retry key, that key stays reserved for the feed to prevent accidental republication. A missing article, a mismatched feed or a stale revision returns an error without changing any posts.

The next RSS fetch reflects the deletion. Readers may keep previously downloaded copies.

## Feed descriptions and writing instructions

Use `list_feeds` to pick a destination by its description, then call `get_feed_instructions` before drafting. The server asks agents to follow the guidance. It does not rewrite or reject articles based on writing style.

- **Description** (up to 1,000 characters) explains what belongs in the feed. For example, “Weekly summaries of offshore wind projects in the North Atlantic.” It appears in the MCP listing and the RSS channel.
- **Instructions** (up to 10,000 characters) guide the writing. For example, “Lead with what changed this week. Use one Markdown heading per project. Link to the primary source and state capacity in megawatts.” These are shared with authenticated MCP clients and omitted from RSS.

Set either field when creating a feed or update them separately later. Updates preserve subscription URLs and existing articles.

## Rich articles

Choose the optional `format` in `publish_article`. The title stays plain text.

- `markdown` renders GitHub Flavored Markdown, including tables, lists, blockquotes and fenced code blocks. You can mix in HTML.
- `html` passes your HTML and CSS through unchanged. Use absolute URLs for links and images. Inline styles work in more readers than style blocks.
- `text` is the default. It displays markup literally and preserves line breaks. Existing articles retain this behavior.

Example Markdown tool arguments

```json
{
  "feed_id": "inbox",
  "title": "Field notes",
  "format": "markdown",
  "body": "## On the water\\n\\n**Wind** rose from 12 to 18 knots.\\n\\n| Time | Wind |\\n| --- | --- |\\n| 9 am | 12 kt |\\n| Noon | 18 kt |"
}
```

Example styled HTML tool arguments

```json
{
  "feed_id": "inbox",
  "title": "The afternoon outlook",
  "format": "html",
  "body": "<h2>Wind forecast</h2><p style='border-left:4px solid #16847c;padding-left:1em'><strong>18 knots</strong> from the southwest, easing after sunset.</p>"
}
```

Only publish trusted markup. The service does not sanitize HTML or CSS in either rich format. It escapes the HTML for XML transport and places the full article in both `description` and `content:encoded`. Readers may filter styles or external images. Rendered Markdown is limited to 100,000 UTF-16 units. Keep the format and source identical when retrying a publication.

## Production deployments

Cloudflare Workers Builds watches `tarqd/agent-feed`. Every push to `main`, including a merged pull request, starts a production build. Other branches do not deploy.

Cloudflare installs the locked dependencies and runs `npm test` using Node 24. The pretest script bundles the Worker and the integration test exercises MCP and RSS locally. When the tests pass, Cloudflare runs `node update.js` to upload the tested bundle to the existing `agent-rss` Worker. The upload keeps the MCP secret and the existing Catalog storage. The build credential stays in Cloudflare.

Check **Workers & Pages → agent-rss → Builds** for the status and logs. Manage the trigger in Cloudflare under **Settings → Builds**. Review changes to dependencies and deployment scripts before merging.

## Maintenance

Use Node 24. Run `npm ci` and `npm test` to build and run a local end-to-end test. The test uses temporary storage and a fresh token. To retrieve the inbox URL from the live service, run `node subscribe.js /path/to/agent-rss-client.json /private/path/agent-inbox.txt`. This creates inbox if absent and replaces the output file.

For a manual deployment outside Workers Builds, run the tests, set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers Scripts Edit for this account), then run `node update.js`. The script uploads dist/index.js and preserves Worker secrets. The initial deployment used metadata.json with the v1 migration and MCP_TOKEN_SHA256 secret, with workers.dev enabled and previews disabled. Keep the Catalog class and personal object name stable.

To replace the shared publishing credential, run `node config.js /private/path/new-client.json` with a new filename. Set the Worker secret MCP_TOKEN_SHA256 to the printed 64-character hex digest in Cloudflare Workers settings and deploy the change. Distribute the new client configuration only to trusted clients. Feed URLs are independent. If an agent credential was exposed, rotate subscription URLs too.
