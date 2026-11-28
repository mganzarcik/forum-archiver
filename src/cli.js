#!/usr/bin/env node

const path = require('node:path');
const { StaticCrawler } = require('./crawler');
const { repairDirectPostLinks } = require('./directPostLinkAnalyzer');
const { DEFAULT_CONFIG_FILE, loadConfig, resolveCrawlOptions } = require('./config');
const { redact } = require('./logging');

function formatProgress(message, meta = {}) {
  const redactedMeta = redact(meta);
  const details = Object.entries(redactedMeta)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  return details ? `${message} (${details})` : message;
}

function shorten(value, maxLength = 80) {
  const text = String(value || '');
  if (text.length <= maxLength) {
    return text;
  }
  return `...${text.slice(-(maxLength - 3))}`;
}

function formatBar(done, total, width = 24) {
  if (!total || total <= 0) {
    return `[${'-'.repeat(width)}]`;
  }

  const ratio = Math.max(0, Math.min(1, done / total));
  const filled = Math.round(ratio * width);
  return `[${'#'.repeat(filled)}${'-'.repeat(width - filled)}]`;
}

function createProgressRenderer({ stream = process.stdout } = {}) {
  let lastRenderAt = 0;
  let renderedLine = false;
  const isTty = Boolean(stream.isTTY);

  const renderStats = (stats, force = false) => {
    const now = Date.now();
    if (!force && now - lastRenderAt < 250) {
      return;
    }
    lastRenderAt = now;

    const saved = stats.savedPages || 0;
    const total = stats.estimatedTotalPages || 0;
    const percent = total ? `${Math.min(100, Math.floor((saved / total) * 100))}%` : '?%';
    const columns = stream.columns || 100;
    const lastUrlLength = Math.max(16, Math.min(48, columns - 80));
    const line = [
      'Crawl',
      formatBar(saved, total),
      `${saved}/${total || '?'} pages`,
      percent,
      `queued ${stats.queuedPages || 0}`,
      `known ${stats.knownPages || stats.discoveredPages || 0}`,
      `assets ${stats.assetsSaved || 0}`,
      `assetFail ${stats.assetsFailed || 0}`,
      `pageSize ${stats.postsPerTopicPage || '?'}/${stats.topicsPerForumPage || '?'}`,
      `last ${shorten(stats.lastUrl || '', lastUrlLength)}`
    ].join(' | ');

    if (isTty) {
      stream.write(`\r\x1b[2K${line}`);
      renderedLine = true;
    } else if (force) {
      stream.write(`${line}\n`);
    }
  };

  return {
    progress(message, meta = {}) {
      if (message === 'Direct post link repair progress') {
        return;
      }

      if (meta.stats && (message === 'Crawl progress' || message === 'Finished crawl')) {
        renderStats(meta.stats);
        return;
      }

      if (/failed|stopped|finished/i.test(message)) {
        if (renderedLine && isTty) {
          stream.write('\n');
          renderedLine = false;
        }
        stream.write(`${formatProgress(message, meta)}\n`);
      }
    },
    finish(stats) {
      if (stats) {
        renderStats(stats, true);
      }
      if (renderedLine && isTty) {
        stream.write('\n');
        renderedLine = false;
      }
    }
  };
}

function parseArgs(argv) {
  const [command, maybeUrl, ...tail] = argv;
  const hasPositionalUrl = maybeUrl && !maybeUrl.startsWith('-');
  const url = hasPositionalUrl ? maybeUrl : undefined;
  const rest = hasPositionalUrl ? tail : [maybeUrl, ...tail].filter(Boolean);
  const options = {
    config: undefined,
    output: undefined,
    state: undefined,
    log: undefined,
    requestsPerSecond: undefined,
    pageConcurrency: undefined,
    username: undefined,
    password: undefined,
    sessionId: undefined,
    sessionCookieName: undefined,
    maxPages: undefined,
    maxPageRetries: undefined
  };

  if (command === '--help' || command === '-h') {
    options.help = true;
    return { command: undefined, url: undefined, options };
  }

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const next = rest[i + 1];

    if (arg === '--config') {
      options.config = next;
      i += 1;
    } else if (arg === '--output') {
      options.output = next;
      i += 1;
    } else if (arg === '--state') {
      options.state = next;
      i += 1;
    } else if (arg === '--log') {
      options.log = next;
      i += 1;
    } else if (arg === '--requests-per-second') {
      options.requestsPerSecond = Number(next);
      i += 1;
    } else if (arg === '--page-concurrency') {
      options.pageConcurrency = Number(next);
      i += 1;
    } else if (arg === '--username') {
      options.username = next;
      i += 1;
    } else if (arg === '--password') {
      options.password = next;
      i += 1;
    } else if (arg === '--session-id') {
      options.sessionId = next;
      i += 1;
    } else if (arg === '--session-cookie-name') {
      options.sessionCookieName = next;
      i += 1;
    } else if (arg === '--max-pages') {
      options.maxPages = Number(next);
      i += 1;
    } else if (arg === '--max-page-retries') {
      options.maxPageRetries = Number(next);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { command, url, options };
}

function printHelp() {
  console.log(`Usage:
  static-web-gen scrape [url] [options]
  static-web-gen repair-post-links [url] [options]

Options:
  --config <file>                Crawl config file. Default: ./${DEFAULT_CONFIG_FILE} when present
  --output <dir>                 Output directory. Default: ./site-static
  --state <file>                 JSONL state file. Default: <output>/crawl-state.jsonl
  --log <file>                   Human-readable log file. Default: <output>/crawl.log
  --requests-per-second <n>      Request rate limit. Default: 10
  --page-concurrency <n>         Concurrent page workers. Default: 4
  --max-pages <n>                Stop after saving this many pages
  --max-page-retries <n>         Retry transient page fetch failures. Default: 2
  --username <username>          phpBB username. Requires --password
  --password <password>          phpBB password. Requires --username
  --session-id <id|name=value>   Existing phpBB session id or cookie assignment
  --session-cookie-name <name>   Cookie name for --session-id value-only mode
`);
}

async function main() {
  const { command, url, options } = parseArgs(process.argv.slice(2));

  if (options.help || !command) {
    printHelp();
    return;
  }

  if (!['scrape', 'repair-post-links'].includes(command)) {
    throw new Error(`Unsupported command: ${command}`);
  }

  const loadedConfig = await loadConfig(options.config);
  const crawlOptions = resolveCrawlOptions({
    url,
    cliOptions: options,
    config: loadedConfig.config
  });

  if (!crawlOptions.url) {
    throw new Error('Missing URL. Provide it as an argument or set "url" in the config file.');
  }

  if (loadedConfig.loaded) {
    console.log(formatProgress('Loaded crawl config', { path: loadedConfig.path }));
  }

  const outputDir = path.resolve(crawlOptions.output);
  const stateFile = path.resolve(crawlOptions.state || path.join(outputDir, 'crawl-state.jsonl'));

  if (command === 'repair-post-links') {
    const result = await repairDirectPostLinks({
      outputDir,
      stateFile,
      baseUrl: crawlOptions.url
    });
    console.log(`Repaired ${result.linksRewritten} direct post link(s) in ${result.filesChanged}/${result.filesChecked} file(s).`);
    console.log(`Indexed ${result.postLocations} post location(s); missing files: ${result.missingFiles}.`);
    return;
  }

  const progressRenderer = createProgressRenderer();
  const crawler = new StaticCrawler({
    outputDir,
    stateFile,
    logFile: path.resolve(crawlOptions.log || path.join(outputDir, 'crawl.log')),
    requestsPerSecond: crawlOptions.requestsPerSecond,
    pageConcurrency: crawlOptions.pageConcurrency,
    auth: crawlOptions.auth,
    maxPages: crawlOptions.maxPages,
    maxPageRetries: crawlOptions.maxPageRetries,
    skipRules: crawlOptions.skipRules,
    progress: progressRenderer.progress
  });

  const result = await crawler.scrapePage(crawlOptions.url);
  progressRenderer.finish({
    savedPages: result.totalSavedPages,
    estimatedTotalPages: result.estimatedTotalPages,
    queuedPages: 0,
    assetsSaved: result.assetsSaved,
    assetsFailed: result.assetsFailed,
    lastUrl: result.url,
    knownPages: result.estimatedTotalPages
  });
  console.log(`Saved ${result.pagesSaved} page(s). Last page: ${result.url} -> ${result.pagePath}`);
  console.log(`Downloaded ${result.assetsSaved} asset(s).`);
  if (result.assetsFailed) {
    console.log(`Skipped/failed ${result.assetsFailed} asset fetch(es). See the crawl log/state for details.`);
  }
  console.log(`Queued ${result.internalLinksQueued} internal link(s); skipped/reused ${result.internalLinksSkipped}.`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { createProgressRenderer, formatBar, formatProgress, parseArgs };
