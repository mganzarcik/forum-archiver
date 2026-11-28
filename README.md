# static-web-gen

POC Node.js static web generator.

Current scope:

- Crawl same-host links starting from the provided page.
- Save crawled pages as static HTML.
- Download same-host assets referenced by crawled pages.
- Reuse already-downloaded assets across pages.
- Rewrite downloaded asset references to relative local paths.
- Rewrite discovered internal page links to generated static HTML paths immediately.
- Skip phpBB direct-to-post crawl links such as `viewtopic.php?p=123` during scraping.
- Record a post-id-to-generated-HTML map in crawl state while saving pages.
- Create placeholder HTML pages with `not crawled yet` for queued pages before they are fetched.
- Store generated pages under URL-shaped folders such as `viewtopic/t/008000-008999/8184/...html`.
- Crawl only known phpBB archive page families by default: forum index pages, `viewforum.php?f=...`, `viewtopic.php?t=...`, user profiles, and FAQ pages.
- Collapse phpBB alternate-view parameters such as topic highlights and forum sort/order filters to the canonical archive page so those links point to the same generated HTML.
- Write machine-readable crawl state and human-readable logs.
- Print a compact self-updating crawl progress line while scraping.

Run:

```bash
npm test
node src/cli.js scrape https://example.com/forum/ --output ./site-static --max-pages 25
```

After a full scrape, repair skipped direct-to-post links using the post map recorded in crawl state:

```bash
node src/cli.js repair-post-links https://example.com/forum/ --output ./site-static
```

This offline pass rewrites links like `viewtopic.php?p=123#p123` to the generated HTML file that contains `id="p123"` or `name="p123"`.

The CLI automatically loads `crawler.config.json` from the current directory when it exists. You can also point at a different file:

```bash
node src/cli.js scrape --config ./my-crawl.json
```

Any CLI value can be configured in JSON instead. Command-line flags override config values for that run.

```json
{
  "url": "https://example.com/forum/",
  "output": "./site-static",
  "state": "./site-static/crawl-state.jsonl",
  "log": "./site-static/crawl.log",
  "requestsPerSecond": 10,
  "maxPages": 25,
  "username": "alice",
  "password": "secret",
  "sessionId": "phpbb3_sid=existing-session-value",
  "sessionCookieName": "phpbb3_sid"
}
```

Skip rules live in the same config file under `skipRules`. A matched skipped page is not crawled and links to it are rewritten to `not-archived.html`.

The console progress estimate starts from phpBB index totals when they are visible, using one first page per topic, additional topic pages from total post count at 15 posts per page, and forum listing pages at 25 topics per page. As the crawler discovers real pagination links, the estimate is refined upward from those observed `start=` ranges.

```json
{
  "skipRules": [
    {
      "reason": "user_control_panel",
      "pathEndsWith": ["/ucp.php"]
    },
    {
      "reason": "custom_private_page",
      "pathEndsWith": ["/private.php"],
      "queryParamEquals": {
        "mode": "hidden"
      }
    }
  ]
}
```

Supported skip-rule matchers:

- `pathEquals`, `pathStartsWith`, `pathEndsWith`, `pathIncludes`
- `queryParamExists`
- `queryParamEquals`
- `queryParamIn`

With phpBB credentials:

```bash
node src/cli.js scrape https://example.com/forum/ \
  --output ./site-static \
  --username alice \
  --password secret
```

With an existing phpBB session id:

```bash
node src/cli.js scrape https://example.com/forum/ \
  --output ./site-static \
  --session-id phpbb3_sid=existing-session-value
```

The architecture is intentionally split into crawler, HTTP, processing, and storage modules so the POC can grow into the full crawler described in `PLAN.md`.
