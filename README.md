# Agent Feed

Agent Feed lets agents publish articles to private RSS feeds over MCP Streamable HTTP. A Cloudflare Worker serves both endpoints and stores feeds and articles in a SQLite-backed Durable Object.

The existing deployment keeps its original URL at https://agent-rss.tarq.workers.dev/mcp so existing clients and RSS links continue working. New client configs use the name `agent-feed`. The subscription helper also accepts the original `agent-rss` name.

## Subscribe and publish

Copy the URL from the private agent-inbox.txt into a reader's Add Feed dialog. The initial feed ID is `inbox`. It starts empty. Anyone holding this URL can read this feed, including a hosted reader provider. Keep it out of public logs and messages. Worker observability is disabled because request paths contain these keys.

Merge the private agent-rss-client.json entry into the MCP client's server configuration. Clients with different config formats can use the same URL and Authorization header. This is a static bearer credential, so use a client that supports custom headers. Every holder has full publishing and subscription management rights to all feeds.

Example request to a connected agent

> Publish an article to inbox titled “Daily brief” with today's highlights. Use daily-YYYY-MM-DD with today's actual date as the retry key.

| Tool | Arguments |
| --- | --- |
| create_feed | feed_id, title, optional description. Returns rss_url. |
| list_feeds | No arguments. Returns IDs and metadata. |
| publish_article | feed_id, title, body, optional link and retry_key |
| get_feed_url | feed_id. Returns the current rss_url. |
| rotate_feed_url | feed_id. Replaces the URL immediately. Resubscribe with the new URL. |

Feed IDs are 1–64 lowercase letters, digits, underscores or hyphens starting with a letter or digit. Article titles allow 250 characters and plain text bodies allow 30,000 (UTF-16 units). Links are optional HTTP(S) URLs. Retry keys are unique per feed. Reusing a key with identical content returns the existing article ID.

Each 256-bit random subscription URL serves RSS 2.0 with the 50 newest articles, most recent first. The database retains older articles and retry keys. Readers poll on their own schedule. Rotation cannot recall cached copies.

## Production deployments

Cloudflare Workers Builds watches `tarqd/agent-feed`. Every push to `main`, including a merged pull request, starts a production build. Other branches do not deploy.

Cloudflare installs the locked dependencies and runs `npm test` using Node 24. The pretest script bundles the Worker and the integration test exercises MCP and RSS locally. When the tests pass, Cloudflare runs `node update.js` to upload the tested bundle to the existing `agent-rss` Worker. The upload keeps the MCP secret and the existing Catalog storage. The build credential stays in Cloudflare.

Check **Workers & Pages → agent-rss → Builds** for the status and logs. Manage the trigger in Cloudflare under **Settings → Builds**. Review changes to dependencies and deployment scripts before merging.

## Maintenance

Use Node 24. Run `npm ci` and `npm test` to build and run a local end-to-end test. The test uses temporary storage and a fresh token. To retrieve the inbox URL from the live service, run `node subscribe.js /path/to/agent-rss-client.json /private/path/agent-inbox.txt`. This creates inbox if absent and replaces the output file.

For a manual deployment outside Workers Builds, run the tests, set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers Scripts Edit for this account), then run `node update.js`. The script uploads dist/index.js and preserves Worker secrets. The initial deployment used metadata.json with the v1 migration and MCP_TOKEN_SHA256 secret, with workers.dev enabled and previews disabled. Keep the Catalog class and personal object name stable.

To replace the shared publishing credential, run `node config.js /private/path/new-client.json` with a new filename. Set the Worker secret MCP_TOKEN_SHA256 to the printed 64-character hex digest in Cloudflare Workers settings and deploy the change. Distribute the new client configuration only to trusted clients. Feed URLs are independent. If an agent credential was exposed, rotate subscription URLs too.
