const test = require('node:test');
const assert = require('node:assert/strict');
const { FileMapper, canonicalUrl, isInternalUrl } = require('../src/storage/fileMapper');

test('exact hostname is internal, subdomain is external', () => {
  const baseUrl = 'https://forum.example.test/';

  assert.equal(isInternalUrl('/viewtopic.php?t=1', baseUrl), true);
  assert.equal(isInternalUrl('https://forum.example.test/viewforum.php?f=1', baseUrl), true);
  assert.equal(isInternalUrl('https://cdn.forum.example.test/style.css', baseUrl), false);
  assert.equal(isInternalUrl('https://example.test/', baseUrl), false);
  assert.equal(isInternalUrl('mailto:admin@example.test', baseUrl), false);
  assert.equal(isInternalUrl('javascript:void(0)', baseUrl), false);
  assert.equal(isInternalUrl('http://%', baseUrl), false);
});

test('canonical url collapses phpBB root index aliases and strips sid', () => {
  const baseUrl = 'https://forum.example.test/';

  assert.equal(canonicalUrl('https://forum.example.test/', baseUrl), 'https://forum.example.test/');
  assert.equal(canonicalUrl('http://forum.example.test/', baseUrl), 'https://forum.example.test/');
  assert.equal(canonicalUrl('https://forum.example.test/index.php', baseUrl), 'https://forum.example.test/');
  assert.equal(canonicalUrl('./index.php?sid=abc', baseUrl), 'https://forum.example.test/');
  assert.equal(canonicalUrl('/forum/index.php', baseUrl), 'https://forum.example.test/forum/');
});

test('canonical url collapses phpBB topic aliases', () => {
  const baseUrl = 'https://forum.example.test/';

  assert.equal(
    canonicalUrl('/viewtopic.php?f=5&t=123&p=999&sid=abc', baseUrl),
    'https://forum.example.test/viewtopic.php?f=5&p=999&t=123'
  );
  assert.equal(
    canonicalUrl('/viewtopic.php?t=123&start=0', baseUrl),
    'https://forum.example.test/viewtopic.php?t=123'
  );
  assert.equal(
    canonicalUrl('/viewtopic.php?start=200&f=5&t=123', baseUrl),
    'https://forum.example.test/viewtopic.php?start=200&t=123'
  );
  assert.equal(
    canonicalUrl('/viewtopic.php?t=123&hilit=needle&sk=t&sd=d', baseUrl),
    'https://forum.example.test/viewtopic.php?t=123'
  );
});

test('canonical url collapses phpBB forum ordering variants', () => {
  const baseUrl = 'https://forum.example.test/';

  assert.equal(
    canonicalUrl('/viewforum.php?f=5&sk=t&sd=d&st=30', baseUrl),
    'https://forum.example.test/viewforum.php?f=5'
  );
  assert.equal(
    canonicalUrl('/viewforum.php?f=5&start=200&sk=a&sd=a', baseUrl),
    'https://forum.example.test/viewforum.php?f=5&start=200'
  );
});

test('canonical url collapses phpBB profile variants', () => {
  const baseUrl = 'https://forum.example.test/';

  assert.equal(
    canonicalUrl('/memberlist.php?mode=viewprofile&u=42&sid=abc&foo=bar', baseUrl),
    'https://forum.example.test/memberlist.php?mode=viewprofile&u=42'
  );
});

test('root and index.php map to the same static html', () => {
  const mapper = new FileMapper();
  const baseUrl = 'https://forum.example.test/';

  assert.equal(mapper.mapPageUrl('https://forum.example.test/', baseUrl), 'index.html');
  assert.equal(mapper.mapPageUrl('https://forum.example.test/index.php', baseUrl), 'index.html');
  assert.equal(mapper.mapPageUrl('https://forum.example.test/index.php?sid=abc', baseUrl), 'index.html');
});

test('page mapping is stable and collision-proof for query variants', () => {
  const mapper = new FileMapper();
  const baseUrl = 'https://forum.example.test/';

  const first = mapper.mapPageUrl('https://forum.example.test/viewtopic.php?t=1', baseUrl);
  const second = mapper.mapPageUrl('https://forum.example.test/viewtopic.php?t=2', baseUrl);
  const repeat = mapper.mapPageUrl('https://forum.example.test/viewtopic.php?t=1', baseUrl);

  assert.match(first, /^viewtopic\/t\/000000-000999\/1\/viewtopic\.t-1\.[a-zA-Z0-9_-]{10}\.html$/);
  assert.match(second, /^viewtopic\/t\/000000-000999\/2\/viewtopic\.t-2\.[a-zA-Z0-9_-]{10}\.html$/);
  assert.notEqual(first, second);
  assert.equal(first, repeat);
});

test('asset mapping keeps paths under assets and hashes query variants', () => {
  const mapper = new FileMapper();
  const baseUrl = 'https://forum.example.test/';

  assert.equal(
    mapper.mapAssetUrl('https://forum.example.test/styles/prosilver/theme/stylesheet.css', baseUrl),
    'assets/styles/prosilver/theme/stylesheet.css'
  );
  assert.match(
    mapper.mapAssetUrl('https://forum.example.test/download/file.php?id=123', baseUrl),
    /^assets\/download\/file\.[a-zA-Z0-9_-]{10}\.bin$/
  );
});

test('dynamic php stylesheet is saved with css extension when content type is css', () => {
  const mapper = new FileMapper();
  const baseUrl = 'https://forum.example.test/';

  assert.match(
    mapper.mapAssetUrl('https://forum.example.test/style.php?id=7&lang=en', baseUrl, 'text/css; charset=utf-8'),
    /^assets\/style\.[a-zA-Z0-9_-]{10}\.css$/
  );
});
