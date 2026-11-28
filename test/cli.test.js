const test = require('node:test');
const assert = require('node:assert/strict');
const { formatProgress, parseArgs } = require('../src/cli');
const { findSkipReason, resolveCrawlOptions } = require('../src/config');

test('formats progress and redacts sensitive values', () => {
  const message = formatProgress('Configured session', {
    url: 'https://forum.example.test/index.php?sid=secret',
    password: 'super-secret',
    count: 2
  });

  assert.equal(
    message,
    'Configured session (url=https://forum.example.test/index.php?sid=<redacted> password=<redacted> count=2)'
  );
});

test('parses auth options', () => {
  const parsed = parseArgs([
    'scrape',
    'https://forum.example.test/',
    '--username',
    'alice',
    '--password',
    'secret',
    '--session-id',
    'phpbb3_sid=abc',
    '--page-concurrency',
    '6'
  ]);

  assert.equal(parsed.command, 'scrape');
  assert.equal(parsed.url, 'https://forum.example.test/');
  assert.equal(parsed.options.username, 'alice');
  assert.equal(parsed.options.password, 'secret');
  assert.equal(parsed.options.sessionId, 'phpbb3_sid=abc');
  assert.equal(parsed.options.pageConcurrency, 6);
});

test('parses config-only scrape command without treating option as URL', () => {
  const parsed = parseArgs([
    'scrape',
    '--config',
    './custom.config.json'
  ]);

  assert.equal(parsed.command, 'scrape');
  assert.equal(parsed.url, undefined);
  assert.equal(parsed.options.config, './custom.config.json');
});

test('config values fill crawl options and cli values override them', () => {
  const resolved = resolveCrawlOptions({
    url: undefined,
    cliOptions: {
      output: './cli-output',
      pageConcurrency: 8,
      maxPages: 10
    },
    config: {
      url: 'https://forum.example.test/',
      output: './config-output',
      requestsPerSecond: 3,
      pageConcurrency: 2,
      maxPages: 100,
      username: 'alice',
      password: 'secret'
    }
  });

  assert.equal(resolved.url, 'https://forum.example.test/');
  assert.equal(resolved.output, './cli-output');
  assert.equal(resolved.requestsPerSecond, 3);
  assert.equal(resolved.pageConcurrency, 8);
  assert.equal(resolved.maxPages, 10);
  assert.equal(resolved.auth.username, 'alice');
  assert.equal(resolved.auth.password, 'secret');
});

test('configured skip rules can be changed without crawler code changes', () => {
  const skipRules = [
    {
      reason: 'custom_archive_skip',
      pathEndsWith: ['/private.php'],
      queryParamEquals: {
        mode: 'hidden'
      }
    }
  ];

  assert.equal(
    findSkipReason('https://forum.example.test/private.php?mode=hidden', skipRules),
    'custom_archive_skip'
  );
  assert.equal(findSkipReason('https://forum.example.test/ucp.php', skipRules), '');
});

test('configured crawl skip rules extend built-in safety skip rules', () => {
  const resolved = resolveCrawlOptions({
    url: 'https://forum.example.test/',
    cliOptions: {},
    config: {
      skipRules: [
        {
          reason: 'custom_archive_skip',
          pathEndsWith: ['/private.php']
        }
      ]
    }
  });

  assert.equal(findSkipReason('https://forum.example.test/karma.php?mode=update', resolved.skipRules), 'karma_update');
  assert.equal(findSkipReason('https://forum.example.test/private.php', resolved.skipRules), 'custom_archive_skip');
});

test('default skip rules ignore phpBB mutation and transient action links', () => {
  assert.equal(findSkipReason('https://forum.example.test/karma.php?mode=update&action=increase'), 'karma_update');
  assert.equal(findSkipReason('https://forum.example.test/viewtopic.php?t=1&watch=topic'), 'mutating_watch_action');
  assert.equal(findSkipReason('https://forum.example.test/viewtopic.php?t=1&bookmark=1'), 'mutating_bookmark_action');
  assert.equal(findSkipReason('https://forum.example.test/viewtopic.php?t=1&view=unread'), 'transient_topic_view');
  assert.equal(findSkipReason('https://forum.example.test/posting.php?mode=reply&t=1'), 'posting');
  assert.equal(findSkipReason('https://forum.example.test/report.php?p=10'), 'report');
  assert.equal(findSkipReason('https://forum.example.test/viewtopic.php?t=1&hilit=needle'), 'highlight_duplicate');
});
