const test = require('node:test');
const assert = require('node:assert/strict');
const { PageProcessor } = require('../src/processing/pageProcessor');
const { FileMapper, canonicalUrl } = require('../src/storage/fileMapper');

test('discovers same-host assets and internal page links', () => {
  const processor = new PageProcessor();
  const baseUrl = 'https://forum.example.test/';
  const pageUrl = 'https://forum.example.test/index.php';
  const html = `
    <link rel="stylesheet" href="/styles/prosilver/theme/stylesheet.css">
    <img src="./images/logo.png" srcset="./images/logo.png 1x, ./images/logo@2x.png 2x">
    <a href="/viewtopic.php?t=1">Topic</a>
    <a href="https://external.example/">External</a>
    <a href="mailto:admin@example.test">Email</a>
    <a href="javascript:void(0)">JS</a>
    <a href="http://%">Bad</a>
  `;

  const discovered = processor.discover(html, pageUrl, baseUrl);

  assert.deepEqual(discovered.assets.sort(), [
    'https://forum.example.test/images/logo.png',
    'https://forum.example.test/images/logo@2x.png',
    'https://forum.example.test/styles/prosilver/theme/stylesheet.css'
  ].sort());
  assert.deepEqual(discovered.pageLinks, ['https://forum.example.test/viewtopic.php?t=1']);
});

test('discovers index.php as the root canonical page', () => {
  const processor = new PageProcessor();
  const baseUrl = 'https://forum.example.test/';
  const pageUrl = 'https://forum.example.test/';
  const html = '<a href="./index.php?sid=session">Index</a>';

  const discovered = processor.discover(html, pageUrl, baseUrl);

  assert.deepEqual(discovered.pageLinks, ['https://forum.example.test/']);
});

test('decodes html entities before URL discovery', () => {
  const processor = new PageProcessor();
  const baseUrl = 'https://forum.example.test/';
  const pageUrl = 'https://forum.example.test/index.php';
  const html = `
    <link rel="stylesheet" href="style.php?id=7&amp;lang=en&amp;sid=abc">
    <a href="viewtopic.php?t=1&amp;sid=abc">Topic</a>
  `;

  const discovered = processor.discover(html, pageUrl, baseUrl);

  assert.deepEqual(discovered.assets, ['https://forum.example.test/style.php?id=7&lang=en']);
  assert.deepEqual(discovered.pageLinks, ['https://forum.example.test/viewtopic.php?t=1']);
});

test('does not fetch phpBB cron trigger as an archive asset', () => {
  const processor = new PageProcessor();
  const baseUrl = 'https://forum.example.test/';
  const pageUrl = 'https://forum.example.test/index.php';
  const html = `
    <img src="./cron.php?cron_type=tidy_search">
    <img src="./images/logo.png">
  `;

  const discovered = processor.discover(html, pageUrl, baseUrl);

  assert.deepEqual(discovered.assets, ['https://forum.example.test/images/logo.png']);
});

test('rewrites known asset references and leaves links untouched', () => {
  const processor = new PageProcessor();
  const mapper = new FileMapper();
  const baseUrl = 'https://forum.example.test/';
  const pageUrl = 'https://forum.example.test/index.php';
  const pagePath = 'index.abc123.html';
  const assetMap = new Map([
    [canonicalUrl('/styles/prosilver/theme/stylesheet.css', pageUrl), 'assets/styles/prosilver/theme/stylesheet.css'],
    [canonicalUrl('/images/logo.png', pageUrl), 'assets/images/logo.png']
  ]);
  const html = `
    <link rel="stylesheet" href="/styles/prosilver/theme/stylesheet.css">
    <img src="/images/logo.png">
    <a href="/viewtopic.php?t=1">Topic</a>
  `;

  const rewritten = processor.rewrite(html, { pageUrl, pagePath, baseUrl, assetMap, fileMapper: mapper });

  assert.match(rewritten, /href="assets\/styles\/prosilver\/theme\/stylesheet\.css"/);
  assert.match(rewritten, /src="assets\/images\/logo\.png"/);
  assert.match(rewritten, /href="\/viewtopic\.php\?t=1"/);
});

test('rewrites internal page links when page map contains the target', () => {
  const processor = new PageProcessor();
  const mapper = new FileMapper();
  const baseUrl = 'https://forum.example.test/';
  const pageUrl = 'https://forum.example.test/index.php';
  const pagePath = 'index.html';
  const targetUrl = canonicalUrl('/viewtopic.php?t=1', pageUrl);
  const pageMap = new Map([[targetUrl, 'viewtopic.t-1.abc123.html']]);

  const rewritten = processor.rewrite('<a href="/viewtopic.php?t=1&amp;sid=session#post-1">Topic</a>', {
    pageUrl,
    pagePath,
    baseUrl,
    assetMap: new Map(),
    pageMap,
    fileMapper: mapper
  });

  assert.equal(rewritten, '<a href="viewtopic.t-1.abc123.html#post-1">Topic</a>');
});
