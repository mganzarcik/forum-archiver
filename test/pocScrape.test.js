const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {
  StaticCrawler,
  NOT_ARCHIVED_PAGE_PATH,
  NOT_ARCHIVED_MESSAGE,
  NOT_CRAWLED_YET_MESSAGE,
  CrawlEstimator,
  findPageRejectionReason,
  extractForumTotals,
  isArchivePageUrl,
  estimateFromTotals
} = require('../src/crawler');
const { repairDirectPostLinks } = require('../src/directPostLinkAnalyzer');
const { SimpleCookieJar } = require('../src/httpClient');

class FakeHttpClient {
  constructor({ cookieJar = new SimpleCookieJar() } = {}) {
    this.cookieJar = cookieJar;
    this.requests = [];
    this.responses = new Map([
      ['https://forum.example.test/', {
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
          <html>
            <head>
              <link rel="stylesheet" href="/style.php?id=7&amp;lang=en">
            </head>
            <body>
              <img src="/images/logo.png">
              <a href="/viewtopic.php?t=1">Topic</a>
              <a href="/viewforum.php?f=2&amp;sk=t&amp;sd=d">Sorted forum</a>
              <a href="/viewonline.php">Who is online</a>
              <a href="/feed.php">Feed</a>
              <a href="https://external.example/">External</a>
            </body>
          </html>`,
        cookies: ['phpbb3_sid=test-session; Path=/']
      }],
      ['https://forum.example.test/style.php?id=7&lang=en', {
        contentType: 'text/css',
        body: 'body { background-image: url("../imageset/bg.png"); }'
      }],
      ['https://forum.example.test/viewtopic.php?t=1', {
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
          <html>
            <head>
              <link rel="stylesheet" href="/style.php?id=7&amp;lang=en">
            </head>
            <body>
              <div id="p10">
                <a href="/viewtopic.php?p=10#p10">Post permalink</a>
              </div>
              <img src="/images/logo.png">
              <a href="/viewtopic.php?t=1&amp;hilit=needle">Highlighted duplicate</a>
              <a href="/index.php">Index</a>
              <a href="/adm/index.php">Admin</a>
              <a href="/ucp.php?i=pm&amp;folder=inbox">Inbox</a>
            </body>
          </html>`
      }],
      ['https://forum.example.test/imageset/bg.png', {
        contentType: 'image/png',
        body: Buffer.from([1, 2, 3])
      }],
      ['https://forum.example.test/images/logo.png', {
        contentType: 'image/png',
        body: Buffer.from([4, 5, 6])
      }],
      ['https://forum.example.test/viewforum.php?f=2', {
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
          <html>
            <body>
              <a href="/viewforum.php?f=2&amp;sk=t&amp;sd=d">Sort by topic</a>
              <a href="/viewtopic.php?t=1">Topic</a>
            </body>
          </html>`
      }]
    ]);
  }

  async fetchBuffer(url) {
    this.requests.push(url);
    const response = this.responses.get(url);
    if (!response) {
      return {
        url,
        ok: false,
        status: 404,
        contentType: 'text/plain',
        buffer: Buffer.from('missing')
      };
    }

    if (response.cookies) {
      for (const cookie of response.cookies) {
        this.cookieJar.setFromHeader(cookie, url);
      }
    }

    return {
      url,
      ok: true,
      status: 200,
      contentType: response.contentType,
      buffer: Buffer.isBuffer(response.body) ? response.body : Buffer.from(response.body)
    };
  }
}

class FakeLoginHttpClient {
  constructor({ cookieJar = new SimpleCookieJar() } = {}) {
    this.cookieJar = cookieJar;
    this.requests = [];
  }

  async fetchBuffer(url, options = {}) {
    this.requests.push({ url, options, cookie: this.cookieJar.getCookieHeader(url) });

    if (url === 'https://forum.example.test/ucp.php?mode=login') {
      return {
        url,
        ok: true,
        status: 200,
        contentType: 'text/html',
        buffer: Buffer.from(`
          <form method="post" action="./ucp.php?mode=login&amp;sid=form-session">
            <input type="hidden" name="redirect" value="./index.php">
            <input type="text" name="username">
            <input type="password" name="password">
            <input type="submit" name="login" value="Login">
          </form>
        `)
      };
    }

    if (url === 'https://forum.example.test/ucp.php?mode=login&sid=form-session') {
      assert.equal(options.method, 'POST');
      assert.match(options.body, /username=alice/);
      assert.match(options.body, /password=wonderland/);
      assert.match(options.body, /redirect=%2Findex.php|redirect=.%2Findex.php/);
      this.cookieJar.setFromHeader('phpbb3_sid=authenticated-session; Path=/', url);
      return {
        url: 'https://forum.example.test/index.php',
        ok: true,
        status: 200,
        contentType: 'text/html',
        buffer: Buffer.from('<html>alice <a href="./ucp.php?mode=logout">Logout</a></html>')
      };
    }

    if (url === 'https://forum.example.test/') {
      assert.match(this.cookieJar.getCookieHeader(url), /phpbb3_sid=authenticated-session/);
      return {
        url,
        ok: true,
        status: 200,
        contentType: 'text/html',
        buffer: Buffer.from('<html><body><p>private page</p></body></html>')
      };
    }

    return {
      url,
      ok: false,
      status: 404,
      contentType: 'text/plain',
      buffer: Buffer.from('missing')
    };
  }
}

class FlakyPageHttpClient {
  constructor() {
    this.cookieJar = new SimpleCookieJar();
    this.requests = [];
    this.topicAttempts = 0;
  }

  async fetchBuffer(url) {
    this.requests.push(url);
    if (url === 'https://forum.example.test/') {
      return {
        url,
        ok: true,
        status: 200,
        contentType: 'text/html',
        buffer: Buffer.from('<html><body><a href="/viewtopic.php?t=99">Flaky topic</a></body></html>')
      };
    }

    if (url === 'https://forum.example.test/viewtopic.php?t=99') {
      this.topicAttempts += 1;
      if (this.topicAttempts === 1) {
        throw new Error('fetch failed');
      }
      return {
        url,
        ok: true,
        status: 200,
        contentType: 'text/html',
        buffer: Buffer.from('<html><body><p>Recovered</p></body></html>')
      };
    }

    return {
      url,
      ok: false,
      status: 404,
      contentType: 'text/plain',
      buffer: Buffer.from('missing')
    };
  }
}

class TemplateAssetHttpClient {
  constructor() {
    this.cookieJar = new SimpleCookieJar();
    this.requests = [];
  }

  async fetchBuffer(url) {
    this.requests.push(url);
    return {
      url,
      ok: true,
      status: 200,
      contentType: 'text/html',
      buffer: Buffer.from('<html><body><img src="/{SMILIES_PATH}/icon.gif"></body></html>')
    };
  }
}

test('crawler follows internal links, rewrites page links, and reuses assets', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'static-web-gen-'));
  const httpClient = new FakeHttpClient();

  const crawler = new StaticCrawler({
    outputDir,
    stateFile: path.join(outputDir, 'crawl-state.jsonl'),
    logFile: path.join(outputDir, 'crawl.log'),
    requestsPerSecond: 100,
    httpClientFactory: () => httpClient
  });

  const result = await crawler.scrapePage('https://forum.example.test/index.php');

  assert.equal(result.pagesSaved, 3);
  assert.equal(result.assetsSaved, 3);
  assert.equal(result.internalLinksQueued, 2);

  const htmlFiles = (await fs.readdir(outputDir)).filter((file) => file.endsWith('.html'));
  const indexPath = htmlFiles.find((file) => file.startsWith('index.'));
  assert.ok(indexPath);

  const indexHtml = await fs.readFile(path.join(outputDir, indexPath), 'utf8');
  assert.match(indexHtml, /href="assets\/style\.[a-zA-Z0-9_-]{10}\.css"/);
  assert.match(indexHtml, /src="assets\/images\/logo\.png"/);
  assert.match(indexHtml, /href="viewtopic\/t\/000000-000999\/1\/viewtopic\.t-1\.[a-zA-Z0-9_-]{10}\.html"/);
  assert.match(indexHtml, /href="viewforum\/f\/000000-000999\/2\/viewforum\.f-2\.[a-zA-Z0-9_-]{10}\.html"/);
  assert.match(indexHtml, /href="https:\/\/external\.example\/"/);

  const topicPath = [...(await fs.readdir(path.join(outputDir, 'viewtopic', 't', '000000-000999', '1')))]
    .find((file) => /^viewtopic\.t-1\.[a-zA-Z0-9_-]{10}\.html$/.test(file));
  assert.ok(topicPath);
  const topicRelativePath = path.posix.join('viewtopic', 't', '000000-000999', '1', topicPath);
  const topicHtml = await fs.readFile(path.join(outputDir, topicRelativePath), 'utf8');
  const relativeIndexPath = path.posix.relative(path.posix.dirname(topicRelativePath), indexPath);
  assert.match(topicHtml, new RegExp(`href="${relativeIndexPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  assert.match(topicHtml, /href="viewtopic\.t-1\.[a-zA-Z0-9_-]{10}\.html"/);
  const relativeNotArchivedPath = path.posix.relative(path.posix.dirname(topicRelativePath), NOT_ARCHIVED_PAGE_PATH);
  assert.match(topicHtml, new RegExp(`href="${relativeNotArchivedPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));

  const notArchivedHtml = await fs.readFile(path.join(outputDir, NOT_ARCHIVED_PAGE_PATH), 'utf8');
  assert.match(notArchivedHtml, new RegExp(NOT_ARCHIVED_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(httpClient.requests.includes('https://forum.example.test/adm/index.php'), false);
  assert.equal(httpClient.requests.includes('https://forum.example.test/ucp.php?i=pm&folder=inbox'), false);
  assert.equal(httpClient.requests.includes('https://forum.example.test/viewtopic.php?p=10'), false);
  assert.equal(httpClient.requests.includes('https://forum.example.test/viewforum.php?f=2&sk=t&sd=d'), false);
  assert.equal(httpClient.requests.includes('https://forum.example.test/viewforum.php?f=2'), true);
  assert.equal(httpClient.requests.includes('https://forum.example.test/viewonline.php'), false);
  assert.equal(httpClient.requests.includes('https://forum.example.test/feed.php'), false);

  const cssFile = (await fs.readdir(path.join(outputDir, 'assets'))).find((file) => /^style\.[a-zA-Z0-9_-]{10}\.css$/.test(file));
  assert.ok(cssFile);
  const css = await fs.readFile(path.join(outputDir, 'assets', cssFile), 'utf8');
  assert.match(css, /url\("?imageset\/bg\.png"?\)/);

  await fs.access(path.join(outputDir, 'assets/images/logo.png'));
  await fs.access(path.join(outputDir, 'assets/imageset/bg.png'));

  assert.equal(httpClient.requests.filter((url) => url === 'https://forum.example.test/style.php?id=7&lang=en').length, 1);
  assert.equal(httpClient.requests.filter((url) => url === 'https://forum.example.test/images/logo.png').length, 1);

  const state = await fs.readFile(path.join(outputDir, 'crawl-state.jsonl'), 'utf8');
  assert.match(state, /"type":"page_saved"/);
  assert.match(state, /"type":"asset_saved"/);
  assert.match(state, /"type":"queued"/);
  assert.match(state, /admin_interface/);
  assert.match(state, /user_control_panel/);
  assert.match(state, /non_archive_page/);
  assert.match(state, /"type":"not_archived_page_saved"/);
  assert.match(state, /"type":"cookie_jar_saved"/);
  const stateEvents = state.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(stateEvents.filter((event) => event.type === 'link_skipped').length, 0);
  assert.ok(stateEvents.some((event) => event.type === 'links_skipped_summary' && event.counts.admin_interface === 1));
});

test('phpBB archive whitelist rejects non-archive page families', () => {
  assert.equal(isArchivePageUrl('https://forum.example.test/'), true);
  assert.equal(isArchivePageUrl('https://forum.example.test/forum/'), false);
  assert.equal(isArchivePageUrl('https://forum.example.test/forum/', 'https://forum.example.test/forum/'), true);
  assert.equal(isArchivePageUrl('https://forum.example.test/viewforum.php?f=2&start=200'), true);
  assert.equal(isArchivePageUrl('https://forum.example.test/viewtopic.php?t=1&start=200'), true);
  assert.equal(isArchivePageUrl('https://forum.example.test/memberlist.php?mode=viewprofile&u=42'), true);
  assert.equal(isArchivePageUrl('https://forum.example.test/faq.php?mode=bbcode'), true);

  assert.equal(findPageRejectionReason('https://forum.example.test/viewtopic.php?p=10'), 'non_archive_page');
  assert.equal(findPageRejectionReason('https://forum.example.test/viewonline.php'), 'non_archive_page');
  assert.equal(findPageRejectionReason('https://forum.example.test/feed.php'), 'non_archive_page');
  assert.equal(findPageRejectionReason('https://forum.example.test/download/file.php?id=7'), 'non_archive_page');
});

test('crawler indexes phpBB post anchors without queueing direct post aliases', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'static-web-gen-post-alias-'));
  const httpClient = new FakeHttpClient();

  const crawler = new StaticCrawler({
    outputDir,
    stateFile: path.join(outputDir, 'crawl-state.jsonl'),
    logFile: path.join(outputDir, 'crawl.log'),
    requestsPerSecond: 100,
    httpClientFactory: () => httpClient
  });

  await crawler.scrapePage('https://forum.example.test/index.php');

  assert.equal(httpClient.requests.includes('https://forum.example.test/viewtopic.php?p=10'), false);

  const topicPath = [...(await fs.readdir(path.join(outputDir, 'viewtopic', 't', '000000-000999', '1')))]
    .find((file) => /^viewtopic\.t-1\.[a-zA-Z0-9_-]{10}\.html$/.test(file));
  assert.ok(topicPath);

  const topicHtmlPath = path.join(outputDir, 'viewtopic', 't', '000000-000999', '1', topicPath);
  const topicHtml = await fs.readFile(topicHtmlPath, 'utf8');
  assert.match(topicHtml, /href="\/viewtopic\.php\?p=10#p10"/);

  const state = await fs.readFile(path.join(outputDir, 'crawl-state.jsonl'), 'utf8');
  assert.doesNotMatch(state, /"url":"https:\/\/forum\.example\.test\/viewtopic\.php\?p=10"/);
  assert.match(state, /"type":"posts_indexed"/);
  assert.match(state, /"postIds":\["10"\]/);
});

test('direct post link analyzer retroactively rewrites post aliases from crawl state', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'static-web-gen-post-repair-'));
  const stateFile = path.join(outputDir, 'crawl-state.jsonl');
  const httpClient = new FakeHttpClient();

  const crawler = new StaticCrawler({
    outputDir,
    stateFile,
    logFile: path.join(outputDir, 'crawl.log'),
    requestsPerSecond: 100,
    httpClientFactory: () => httpClient
  });

  await crawler.scrapePage('https://forum.example.test/index.php');

  const result = await repairDirectPostLinks({
    outputDir,
    stateFile,
    baseUrl: 'https://forum.example.test/'
  });

  assert.equal(result.linksRewritten, 1);

  const topicPath = [...(await fs.readdir(path.join(outputDir, 'viewtopic', 't', '000000-000999', '1')))]
    .find((file) => /^viewtopic\.t-1\.[a-zA-Z0-9_-]{10}\.html$/.test(file));
  assert.ok(topicPath);

  const topicHtmlPath = path.join(outputDir, 'viewtopic', 't', '000000-000999', '1', topicPath);
  const topicHtml = await fs.readFile(topicHtmlPath, 'utf8');
  assert.match(topicHtml, /href="viewtopic\.t-1\.[a-zA-Z0-9_-]{10}\.html#p10"/);

  const state = await fs.readFile(stateFile, 'utf8');
  assert.match(state, /"type":"direct_post_links_rewritten"/);
});

test('direct post link analyzer rewrites list-page post links to indexed topic html', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'static-web-gen-cross-post-repair-'));
  const stateFile = path.join(outputDir, 'crawl-state.jsonl');
  const topicPath = 'viewtopic/t/000000-000999/2/viewtopic.t-2.abc123.html';

  await fs.mkdir(path.join(outputDir, path.dirname(topicPath)), { recursive: true });
  await fs.writeFile(
    path.join(outputDir, 'index.html'),
    '<html><body><a href="/viewtopic.php?p=20#p20">Latest post</a></body></html>',
    'utf8'
  );
  await fs.writeFile(
    path.join(outputDir, topicPath),
    '<html><body><div id="p20">post</div></body></html>',
    'utf8'
  );
  await fs.writeFile(stateFile, [
    JSON.stringify({
      at: new Date().toISOString(),
      type: 'page_saved',
      url: 'https://forum.example.test/',
      path: 'index.html',
      status: 200
    }),
    JSON.stringify({
      at: new Date().toISOString(),
      type: 'page_saved',
      url: 'https://forum.example.test/viewtopic.php?t=2',
      path: topicPath,
      status: 200
    }),
    JSON.stringify({
      at: new Date().toISOString(),
      type: 'posts_indexed',
      url: 'https://forum.example.test/viewtopic.php?t=2',
      path: topicPath,
      postIds: ['20']
    })
  ].join('\n') + '\n');

  const result = await repairDirectPostLinks({
    outputDir,
    stateFile,
    baseUrl: 'https://forum.example.test/'
  });

  assert.equal(result.linksRewritten, 1);
  const indexHtml = await fs.readFile(path.join(outputDir, 'index.html'), 'utf8');
  assert.match(indexHtml, /href="viewtopic\/t\/000000-000999\/2\/viewtopic\.t-2\.abc123\.html#p20"/);
});

test('crawler rewrites queued unsaved pages to generated placeholders', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'static-web-gen-max-'));
  const httpClient = new FakeHttpClient();

  const crawler = new StaticCrawler({
    outputDir,
    stateFile: path.join(outputDir, 'crawl-state.jsonl'),
    logFile: path.join(outputDir, 'crawl.log'),
    requestsPerSecond: 100,
    httpClientFactory: () => httpClient,
    maxPages: 1
  });

  const result = await crawler.scrapePage('https://forum.example.test/index.php');

  assert.equal(result.totalSavedPages, 1);
  const html = await fs.readFile(path.join(outputDir, 'index.html'), 'utf8');
  const localTopicLink = html.match(/href="(viewtopic\/t\/000000-000999\/1\/viewtopic\.t-1\.[a-zA-Z0-9_-]{10}\.html)"/);
  assert.ok(localTopicLink);
  assert.match(html, new RegExp(NOT_ARCHIVED_PAGE_PATH));

  const placeholderHtml = await fs.readFile(path.join(outputDir, localTopicLink[1]), 'utf8');
  assert.match(placeholderHtml, new RegExp(NOT_CRAWLED_YET_MESSAGE));
});

test('POC logs in before first page fetch when credentials are provided', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'static-web-gen-auth-'));
  const httpClient = new FakeLoginHttpClient();

  const crawler = new StaticCrawler({
    outputDir,
    stateFile: path.join(outputDir, 'crawl-state.jsonl'),
    logFile: path.join(outputDir, 'crawl.log'),
    requestsPerSecond: 100,
    httpClientFactory: () => httpClient,
    auth: {
      username: 'alice',
      password: 'wonderland'
    }
  });

  await crawler.scrapePage('https://forum.example.test/index.php');

  assert.deepEqual(httpClient.requests.map((request) => request.url), [
    'https://forum.example.test/ucp.php?mode=login',
    'https://forum.example.test/ucp.php?mode=login&sid=form-session',
    'https://forum.example.test/'
  ]);

  const state = await fs.readFile(path.join(outputDir, 'crawl-state.jsonl'), 'utf8');
  assert.match(state, /"type":"auth_login_started"/);
  assert.match(state, /"type":"auth_login_finished"/);
  assert.match(state, /authenticated-session/);

  const log = await fs.readFile(path.join(outputDir, 'crawl.log'), 'utf8');
  assert.doesNotMatch(log, /wonderland/);
});

test('POC emits progress updates when a progress callback is provided', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'static-web-gen-progress-'));
  const httpClient = new FakeHttpClient();
  const progress = [];

  const crawler = new StaticCrawler({
    outputDir,
    stateFile: path.join(outputDir, 'crawl-state.jsonl'),
    logFile: path.join(outputDir, 'crawl.log'),
    requestsPerSecond: 100,
    httpClientFactory: () => httpClient,
    progress: (message, meta) => progress.push({ message, meta })
  });

  await crawler.scrapePage('https://forum.example.test/index.php');

  const messages = progress.map((event) => event.message);
  assert.ok(messages.includes('Starting crawl'));
  assert.ok(messages.includes('Fetching page'));
  assert.ok(messages.includes('Downloading assets'));
  assert.ok(messages.includes('Fetching asset'));
  assert.ok(messages.includes('Saved page'));
  assert.equal(messages.at(-1), 'Finished crawl');
});

test('crawler revisits already-saved start page when state has no pending queue', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'static-web-gen-revisit-'));
  const stateFile = path.join(outputDir, 'crawl-state.jsonl');
  const httpClient = new FakeHttpClient();

  await fs.writeFile(stateFile, [
    JSON.stringify({
      at: new Date().toISOString(),
      type: 'page_saved',
      url: 'https://forum.example.test/index.php',
      path: 'index.old.html',
      status: 200
    }),
    JSON.stringify({
      at: new Date().toISOString(),
      type: 'asset_saved',
      url: 'https://forum.example.test/images/logo.png',
      path: 'assets/images/logo.png',
      status: 200
    })
  ].join('\n') + '\n');

  const crawler = new StaticCrawler({
    outputDir,
    stateFile,
    logFile: path.join(outputDir, 'crawl.log'),
    requestsPerSecond: 100,
    httpClientFactory: () => httpClient,
    maxPages: 2
  });

  const result = await crawler.scrapePage('https://forum.example.test/index.php');

  assert.equal(result.pagesSaved, 2);
  assert.ok(httpClient.requests.includes('https://forum.example.test/'));
  assert.ok(httpClient.requests.includes('https://forum.example.test/viewtopic.php?t=1'));
  assert.equal(httpClient.requests.filter((url) => url === 'https://forum.example.test/images/logo.png').length, 0);

  const state = await fs.readFile(stateFile, 'utf8');
  assert.match(state, /root_revisit/);
  assert.match(state, /"revisit":true/);
});

test('crawler prunes stale duplicate page files from old canonicalization bugs', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'static-web-gen-prune-'));
  const stateFile = path.join(outputDir, 'crawl-state.jsonl');
  const httpClient = new FakeHttpClient();

  await fs.writeFile(path.join(outputDir, 'index.html'), '<html>kept</html>');
  await fs.writeFile(path.join(outputDir, 'index.duplicate.html'), '<html>duplicate</html>');
  await fs.writeFile(stateFile, [
    JSON.stringify({
      at: new Date().toISOString(),
      type: 'page_saved',
      url: 'https://forum.example.test/',
      path: 'index.html',
      status: 200
    }),
    JSON.stringify({
      at: new Date().toISOString(),
      type: 'page_saved',
      url: 'https://forum.example.test/index.php',
      path: 'index.duplicate.html',
      status: 200
    }),
    JSON.stringify({
      at: new Date().toISOString(),
      type: 'queued',
      url: 'https://forum.example.test/viewtopic.php?t=1',
      from: 'https://forum.example.test/'
    })
  ].join('\n') + '\n');

  const crawler = new StaticCrawler({
    outputDir,
    stateFile,
    logFile: path.join(outputDir, 'crawl.log'),
    requestsPerSecond: 100,
    httpClientFactory: () => httpClient,
    maxPages: 2
  });

  const result = await crawler.scrapePage('https://forum.example.test/');

  assert.equal(result.totalSavedPages, 2);
  await fs.access(path.join(outputDir, 'index.html'));
  await assert.rejects(
    () => fs.access(path.join(outputDir, 'index.duplicate.html')),
    /ENOENT/
  );

  const state = await fs.readFile(stateFile, 'utf8');
  assert.match(state, /"type":"duplicate_page_pruned"/);
});

test('crawler estimates page count from phpBB index totals', () => {
  const totals = extractForumTotals(
    '<p>Celkovo <strong>194215</strong> príspevkov | Celkovo <strong>5881</strong> tém</p>'
  );

  assert.deepEqual(totals, { posts: 194215, topics: 5881 });
  assert.equal(estimateFromTotals(totals), 18675);
});

test('crawler refines estimate from observed 200-item pagination', () => {
  const estimator = new CrawlEstimator();

  estimator.observeHtml(
    '<p>Celkovo <strong>194215</strong> príspevkov | Celkovo <strong>5881</strong> tém</p>',
    'https://forum.example.test/'
  );
  assert.equal(estimator.estimatedTotal(), 18675);

  estimator.observeUrl('https://forum.example.test/viewtopic.php?t=123');
  estimator.observeUrl('https://forum.example.test/viewtopic.php?t=123&start=200');
  estimator.observeUrl('https://forum.example.test/viewtopic.php?t=456&start=15');
  estimator.observeUrl('https://forum.example.test/viewforum.php?f=5');
  estimator.observeUrl('https://forum.example.test/viewforum.php?f=5&start=200');

  assert.equal(estimator.snapshot().postsPerTopicPage, 200);
  assert.equal(estimator.snapshot().topicsPerForumPage, 200);
  assert.equal(estimator.estimatedTotal(), 6855);
});

test('crawler retries transient page fetch failures in the same run', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'static-web-gen-retry-'));
  const httpClient = new FlakyPageHttpClient();

  const crawler = new StaticCrawler({
    outputDir,
    stateFile: path.join(outputDir, 'crawl-state.jsonl'),
    logFile: path.join(outputDir, 'crawl.log'),
    requestsPerSecond: 100,
    httpClientFactory: () => httpClient,
    maxPageRetries: 1
  });

  const result = await crawler.scrapePage('https://forum.example.test/');

  assert.equal(result.pagesSaved, 2);
  assert.equal(httpClient.topicAttempts, 2);

  const state = await fs.readFile(path.join(outputDir, 'crawl-state.jsonl'), 'utf8');
  assert.match(state, /"type":"page_retry_queued"/);
});

test('crawler skips unresolved phpBB template asset paths without fetching them', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'static-web-gen-template-asset-'));
  const httpClient = new TemplateAssetHttpClient();

  const crawler = new StaticCrawler({
    outputDir,
    stateFile: path.join(outputDir, 'crawl-state.jsonl'),
    logFile: path.join(outputDir, 'crawl.log'),
    requestsPerSecond: 100,
    httpClientFactory: () => httpClient
  });

  const result = await crawler.scrapePage('https://forum.example.test/');

  assert.equal(result.assetsFailed, 0);
  assert.equal(httpClient.requests.some((url) => url.includes('SMILIES_PATH')), false);

  const state = await fs.readFile(path.join(outputDir, 'crawl-state.jsonl'), 'utf8');
  assert.match(state, /"type":"asset_skipped"/);
  assert.match(state, /unresolved_template_path/);
});

test('crawler estimator associates topic post count with fetched topic URL', () => {
  const estimator = new CrawlEstimator();

  estimator.observeUrl('https://forum.example.test/viewtopic.php?t=123');
  estimator.observeHtml(
    '<p>Posts: <strong>401</strong></p>',
    'https://forum.example.test/viewtopic.php?t=123'
  );

  assert.equal(estimator.discoveredPages(), 27);
});
