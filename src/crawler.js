const fs = require('node:fs/promises');
const path = require('node:path');
const { HttpClient } = require('./httpClient');
const { createLogger } = require('./logging');
const { PageProcessor } = require('./processing/pageProcessor');
const { AssetStore } = require('./storage/assetStore');
const { FileMapper, canonicalUrl } = require('./storage/fileMapper');
const { StateStore } = require('./storage/stateStore');
const { PhpBbAuthenticator } = require('./auth/phpbb');
const { DEFAULT_SKIP_RULES, findSkipReason } = require('./config');
const { extractPostIds } = require('./processing/postLinks');

const NOT_ARCHIVED_PAGE_PATH = 'not-archived.html';
const NOT_ARCHIVED_MESSAGE = 'This page was not part of the archival process.';
const NOT_CRAWLED_YET_MESSAGE = 'not crawled yet';
const DEFAULT_POSTS_PER_TOPIC_PAGE = 15;
const DEFAULT_TOPICS_PER_FORUM_PAGE = 25;

function parseInteger(value) {
  const parsed = Number(String(value || '').replace(/[^\d]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function gcd(a, b) {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x;
}

function countDivisibleStarts(starts, candidate) {
  return starts.reduce((count, start) => count + (start % candidate === 0 ? 1 : 0), 0);
}

function stripTags(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function incrementCount(counts, key) {
  counts[key] = (counts[key] || 0) + 1;
}

function extractForumTotals(html) {
  const text = stripTags(html);
  const postsMatch = text.match(/(?:celkovo|total)\s+([\d\s.,]+)\s+(?:pr[íi]spevkov|posts)\b/i);
  const topicsMatch = text.match(/(?:celkovo|total)\s+([\d\s.,]+)\s+(?:t[ée]m|topics)\b/i);

  return {
    posts: postsMatch ? parseInteger(postsMatch[1]) : 0,
    topics: topicsMatch ? parseInteger(topicsMatch[1]) : 0
  };
}

function extractTopicPostCount(html) {
  const text = stripTags(html);
  const match = text.match(/po[čc]et\s+pr[íi]spevkov:\s*([\d\s.,]+)/i)
    || text.match(/posts:\s*([\d\s.,]+)/i);
  return match ? parseInteger(match[1]) : 0;
}

function estimateFromTotals({ posts, topics }, {
  postsPerTopicPage = DEFAULT_POSTS_PER_TOPIC_PAGE,
  topicsPerForumPage = DEFAULT_TOPICS_PER_FORUM_PAGE
} = {}) {
  if (!posts && !topics) {
    return 0;
  }

  const topicPages = topics
    ? topics + Math.ceil(Math.max((posts || 0) - topics, 0) / postsPerTopicPage)
    : Math.ceil((posts || 0) / postsPerTopicPage);
  const forumPages = topics ? Math.ceil(topics / topicsPerForumPage) : 0;
  const fixedPages = 2; // index plus common phpBB utility pages such as FAQ/member list.
  return topicPages + forumPages + fixedPages;
}

class CrawlEstimator {
  constructor(initialKnownPages = 0) {
    this.indexEstimate = 0;
    this.totalPosts = 0;
    this.totalTopics = 0;
    this.topicStarts = new Map();
    this.forumStarts = new Map();
    this.topicPostCounts = new Map();
    this.otherPages = new Set();
    this.knownPages = initialKnownPages;
  }

  observeUrl(url) {
    const parsed = new URL(url);
    const pageName = path.posix.parse(parsed.pathname).name || 'index';
    const start = parseInteger(parsed.searchParams.get('start'));
    if (pageName === 'viewtopic' && parsed.searchParams.has('t')) {
      const topicId = parsed.searchParams.get('t');
      this.addStart(this.topicStarts, topicId, start);
    } else if (pageName === 'viewforum' && parsed.searchParams.has('f')) {
      const forumId = parsed.searchParams.get('f');
      this.addStart(this.forumStarts, forumId, start);
    } else {
      this.otherPages.add(url);
    }

    this.knownPages = Math.max(this.knownPages, this.discoveredPages());
  }

  observeHtml(html, url) {
    const totals = extractForumTotals(html);
    if (totals.posts || totals.topics) {
      this.totalPosts = Math.max(this.totalPosts, totals.posts);
      this.totalTopics = Math.max(this.totalTopics, totals.topics);
      this.updateIndexEstimate();
    }

    if (url) {
      const parsed = new URL(url);
      if (path.posix.parse(parsed.pathname).name === 'viewtopic' && parsed.searchParams.has('t')) {
        const postCount = extractTopicPostCount(html);
        if (postCount) {
          this.topicPostCounts.set(parsed.searchParams.get('t'), postCount);
        }
      }
    }
  }

  addStart(map, key, start) {
    if (!map.has(key)) {
      map.set(key, new Set());
    }
    map.get(key).add(start || 0);
  }

  inferredPageSize(map, fallback) {
    const allStarts = [];
    const candidates = new Set();
    for (const startSet of map.values()) {
      const sorted = Array.from(startSet).filter((start) => start > 0).sort((a, b) => a - b);
      for (const start of sorted) {
        if (start > 0) {
          candidates.add(start);
        }
      }
      for (let index = 1; index < sorted.length; index += 1) {
        const delta = sorted[index] - sorted[index - 1];
        if (delta > 0) {
          candidates.add(delta);
        }
      }
      allStarts.push(...sorted);
    }
    if (allStarts.length === 0) {
      return fallback;
    }

    let best = 0;
    let bestScore = 0;
    const candidateList = Array.from(candidates);
    const candidatesToScore = candidateList.some((candidate) => candidate >= 50)
      ? candidateList.filter((candidate) => candidate >= 50)
      : candidateList;
    for (const candidate of candidatesToScore) {
      const score = countDivisibleStarts(allStarts, candidate);
      if (score > bestScore || (score === bestScore && candidate > best)) {
        best = candidate;
        bestScore = score;
      }
    }

    return best || fallback;
  }

  postsPerTopicPage() {
    return this.inferredPageSize(this.topicStarts, DEFAULT_POSTS_PER_TOPIC_PAGE);
  }

  topicsPerForumPage() {
    return this.inferredPageSize(this.forumStarts, DEFAULT_TOPICS_PER_FORUM_PAGE);
  }

  updateIndexEstimate() {
    this.indexEstimate = estimateFromTotals({
      posts: this.totalPosts,
      topics: this.totalTopics
    }, {
      postsPerTopicPage: this.postsPerTopicPage(),
      topicsPerForumPage: this.topicsPerForumPage()
    });
  }

  pagesFromStarts(starts, pageSize) {
    const maxStart = Math.max(0, ...Array.from(starts));
    return Math.floor(maxStart / pageSize) + 1;
  }

  discoveredPages() {
    const postsPerTopicPage = this.postsPerTopicPage();
    const topicsPerForumPage = this.topicsPerForumPage();
    const topicPages = Array.from(this.topicStarts.entries()).reduce((total, [topicId, starts]) => {
      const observedPages = this.pagesFromStarts(starts, postsPerTopicPage);
      const postCountPages = Math.ceil((this.topicPostCounts.get(topicId) || 0) / postsPerTopicPage);
      return total + Math.max(observedPages, postCountPages);
    }, 0);
    const forumPages = Array.from(this.forumStarts.values()).reduce((total, starts) => {
      return total + this.pagesFromStarts(starts, topicsPerForumPage);
    }, 0);
    return topicPages + forumPages + this.otherPages.size;
  }

  estimatedTotal() {
    this.updateIndexEstimate();
    return Math.max(this.indexEstimate, this.discoveredPages(), this.knownPages);
  }

  snapshot(extra = {}) {
    return {
      estimatedTotalPages: this.estimatedTotal(),
      estimatedFromIndexPages: this.indexEstimate,
      totalPosts: this.totalPosts,
      totalTopics: this.totalTopics,
      postsPerTopicPage: this.postsPerTopicPage(),
      topicsPerForumPage: this.topicsPerForumPage(),
      discoveredPages: this.discoveredPages(),
      ...extra
    };
  }
}

function shouldSkipPageUrl(url, skipRules = DEFAULT_SKIP_RULES) {
  return findSkipReason(url, skipRules);
}

function isArchivePageUrl(url, baseUrl) {
  const parsed = new URL(url);
  const pageName = path.posix.parse(parsed.pathname).name || 'index';

  if (!parsed.search && isArchiveRootPath(parsed, baseUrl)) {
    return true;
  }

  if (pageName === 'viewforum') {
    return parsed.searchParams.has('f') && onlyHasSearchParams(parsed, ['f', 'start']);
  }

  if (pageName === 'viewtopic') {
    return parsed.searchParams.has('t') && !parsed.searchParams.has('p') && onlyHasSearchParams(parsed, ['t', 'start']);
  }

  if (pageName === 'memberlist') {
    return parsed.searchParams.get('mode') === 'viewprofile'
      && parsed.searchParams.has('u')
      && onlyHasSearchParams(parsed, ['mode', 'u']);
  }

  if (pageName === 'faq') {
    return onlyHasSearchParams(parsed, ['mode']);
  }

  return false;
}

function isArchiveRootPath(parsed, baseUrl) {
  if (!baseUrl) {
    return parsed.pathname === '/' || parsed.pathname === '';
  }

  const base = new URL(baseUrl);
  const normalizedPath = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
  const normalizedBasePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  return normalizedPath === normalizedBasePath;
}

function onlyHasSearchParams(url, allowedNames) {
  const allowed = new Set(allowedNames);
  for (const name of url.searchParams.keys()) {
    if (!allowed.has(name)) {
      return false;
    }
  }
  return true;
}

function findPageRejectionReason(url, skipRules = DEFAULT_SKIP_RULES, baseUrl) {
  const skipReason = findSkipReason(url, skipRules);
  if (skipReason) {
    return skipReason;
  }

  return isArchivePageUrl(url, baseUrl) ? '' : 'non_archive_page';
}

function canonicalizeSavedMap(savedMap, baseUrl) {
  const canonicalMap = new Map();
  for (const [url, outputPath] of savedMap.entries()) {
    const canonical = canonicalUrl(url, baseUrl);
    if (!canonicalMap.has(canonical)) {
      canonicalMap.set(canonical, outputPath);
    }
  }
  return canonicalMap;
}

function findDuplicateSavedPaths(savedMap, baseUrl) {
  const canonicalMap = new Map();
  const duplicates = [];

  for (const [url, outputPath] of savedMap.entries()) {
    const canonical = canonicalUrl(url, baseUrl);
    const existingPath = canonicalMap.get(canonical);
    if (existingPath && existingPath !== outputPath) {
      duplicates.push({ canonical, duplicatePath: outputPath, keptPath: existingPath, url });
    } else if (!existingPath) {
      canonicalMap.set(canonical, outputPath);
    }
  }

  return duplicates;
}

function mapSkippedLinks(skippedLinks, baseUrl, skipRules) {
  const skippedPageMap = new Map();
  for (const url of skippedLinks) {
    const canonical = canonicalUrl(url, baseUrl);
    if (findPageRejectionReason(canonical, skipRules, baseUrl)) {
      skippedPageMap.set(canonical, NOT_ARCHIVED_PAGE_PATH);
    }
  }
  return skippedPageMap;
}

function createRewritePageMap(savedPageMap, skippedPageMap, extraPages = []) {
  const pageMap = new Map(savedPageMap);
  for (const [url, outputPath] of extraPages) {
    pageMap.set(url, outputPath);
  }
  for (const [url, outputPath] of skippedPageMap) {
    pageMap.set(url, outputPath);
  }
  return pageMap;
}

function isRetryablePageFailure(result) {
  if (!result || result.saved) {
    return false;
  }
  if (result.error) {
    return true;
  }
  return result.status >= 500 || result.status === 408 || result.status === 429;
}

function retryBackoffMs(failure, attempt) {
  if (failure?.status === 429 || failure?.status === 503) {
    return Math.min(15000, 3000 * attempt);
  }
  return 0;
}

class StaticCrawler {
  constructor({
    outputDir,
    stateFile,
    logFile,
    requestsPerSecond = 10,
    pageConcurrency = 4,
    httpClientFactory,
    auth = {},
    progress,
    maxPages,
    maxPageRetries = 2,
    skipRules
  }) {
    this.outputDir = outputDir;
    this.stateStore = new StateStore(stateFile);
    this.logger = createLogger(logFile);
    this.fileMapper = new FileMapper();
    this.pageProcessor = new PageProcessor();
    this.requestsPerSecond = requestsPerSecond;
    this.httpClientFactory = httpClientFactory || ((options) => new HttpClient(options));
    this.auth = auth;
    this.progress = progress || (() => {});
    this.maxPages = Number.isFinite(maxPages) && maxPages > 0 ? maxPages : Infinity;
    this.pageConcurrency = Number.isFinite(pageConcurrency) && pageConcurrency > 0 ? Math.floor(pageConcurrency) : 1;
    this.maxPageRetries = Number.isFinite(maxPageRetries) && maxPageRetries > 0 ? maxPageRetries : 0;
    this.skipRules = skipRules || DEFAULT_SKIP_RULES;
  }

  report(message, meta = {}) {
    this.progress(message, meta);
  }

  async scrapePage(inputUrl) {
    const baseUrl = canonicalUrl(inputUrl);
    this.report('Preparing crawl', { url: baseUrl });
    const previousState = await this.stateStore.replay();
    const httpClient = this.httpClientFactory({
      cookieJar: previousState.cookieJar,
      requestsPerSecond: this.requestsPerSecond
    });
    const assetMap = canonicalizeSavedMap(previousState.savedAssets, baseUrl);
    const pageMap = canonicalizeSavedMap(previousState.savedPages, baseUrl);
    const savedPageMap = new Map(pageMap);
    const skippedPageMap = mapSkippedLinks(previousState.skippedLinks, baseUrl, this.skipRules);
    const visited = new Set(pageMap.keys());
    const savedPages = new Set(savedPageMap.keys());
    const queued = new Set();
    const queue = [];
    const processing = new Set();
    const revisit = new Set();
    const pageRetryCounts = new Map();
    const estimator = new CrawlEstimator(pageMap.size);
    for (const knownUrl of pageMap.keys()) {
      estimator.observeUrl(knownUrl);
    }
    let pagesSaved = 0;
    let assetsSaved = 0;
    let assetsFailed = 0;
    let internalLinksQueued = 0;
    let internalLinksSkipped = 0;
    let lastPagePath = '';
    let lastUrl = baseUrl;
    let sawSkippedPage = skippedPageMap.size > 0;
    let pageBackoffUntil = 0;

    const enqueue = async (url, from, appendState = true, options = {}) => {
      const canonical = canonicalUrl(url, baseUrl);
      const skipReason = findPageRejectionReason(canonical, this.skipRules, baseUrl);
      if (skipReason) {
        sawSkippedPage = true;
        if (options.skippedPageMap) {
          options.skippedPageMap.set(canonical, NOT_ARCHIVED_PAGE_PATH);
        } else {
          skippedPageMap.set(canonical, NOT_ARCHIVED_PAGE_PATH);
        }
        if (options.onSkipped) {
          options.onSkipped(skipReason, canonical);
        }
        if (appendState && options.recordSkipped !== false) {
          await this.stateStore.append({ type: 'link_skipped', reason: skipReason, url: canonical, from });
        }
        this.report('Skipped configured page', { url: canonical, reason: skipReason });
        return false;
      }

      if ((visited.has(canonical) && !options.allowVisited) || queued.has(canonical) || processing.has(canonical)) {
        return false;
      }

      queued.add(canonical);
      queue.push(canonical);
      if (options.allowVisited) {
        revisit.add(canonical);
      }
      const pagePath = pageMap.get(canonical) || this.fileMapper.mapPageUrl(canonical, baseUrl);
      pageMap.set(canonical, pagePath);
      estimator.observeUrl(canonical);
      if (!visited.has(canonical)) {
        await this.writeNotCrawledPlaceholder(canonical, pagePath);
      }
      if (appendState) {
        await this.stateStore.append({ type: 'queued', url: canonical, from, revisit: Boolean(options.allowVisited) });
      }
      this.report('Queued page', {
        url: canonical,
        queued: queue.length,
        stats: estimator.snapshot({
          savedPages: savedPages.size,
          queuedPages: queue.length,
          knownPages: pageMap.size,
          lastUrl
        })
      });
      return true;
    };

    const retryPage = async (pageUrl, failure) => {
      if (!isRetryablePageFailure(failure)) {
        return false;
      }

      const attempts = pageRetryCounts.get(pageUrl) || 0;
      if (attempts >= this.maxPageRetries) {
        return false;
      }

      const nextAttempt = attempts + 1;
      const backoffMs = retryBackoffMs(failure, nextAttempt);
      if (backoffMs > 0) {
        pageBackoffUntil = Math.max(pageBackoffUntil, Date.now() + backoffMs);
      }
      pageRetryCounts.set(pageUrl, nextAttempt);
      queue.push(pageUrl);
      queued.add(pageUrl);
      await this.stateStore.append({
        type: 'page_retry_queued',
        url: pageUrl,
        attempt: nextAttempt,
        maxAttempts: this.maxPageRetries,
        status: failure.status,
        error: failure.error,
        backoffMs
      });
      await this.logger.warn('Retrying page fetch', {
        url: pageUrl,
        attempt: nextAttempt,
        maxAttempts: this.maxPageRetries,
        status: failure.status,
        error: failure.error,
        backoffMs
      });
      this.report('Retrying page fetch', {
        url: pageUrl,
        attempt: nextAttempt,
        maxAttempts: this.maxPageRetries,
        backoffMs
      });
      return true;
    };

    const waitForPageBackoff = async () => {
      const waitMs = pageBackoffUntil - Date.now();
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    };

    await enqueue(baseUrl, 'root');
    if (queue.length === 0 && visited.has(baseUrl)) {
      this.report('Revisiting saved start page to discover links', { url: baseUrl });
      await enqueue(baseUrl, 'root_revisit', true, { allowVisited: true });
    }

    for (const queuedUrl of previousState.queuedPages) {
      const canonicalQueuedUrl = canonicalUrl(queuedUrl, baseUrl);
      if (!visited.has(canonicalQueuedUrl)) {
        await enqueue(canonicalQueuedUrl, 'state', false);
      }
    }

    await fs.mkdir(this.outputDir, { recursive: true });
    await this.pruneDuplicateSavedPages(previousState.savedPages, baseUrl);
    await this.stateStore.append({ type: 'run_started', baseUrl, mode: 'crawl' });
    await this.logger.info('Starting crawl', { url: baseUrl });
    this.report('Starting crawl', { url: baseUrl, maxPages: this.maxPages === Infinity ? 'unlimited' : this.maxPages });

    await this.authenticateIfConfigured(httpClient, baseUrl);

    const assetStore = new AssetStore({
      outputDir: this.outputDir,
      baseUrl,
      httpClient,
      fileMapper: this.fileMapper,
      stateStore: this.stateStore,
      logger: this.logger,
      progress: this.progress,
      assetMap,
      failedAssets: previousState.failedAssets
    });

    const processQueuedPage = async (pageUrl) => {
      const allowRevisit = revisit.delete(pageUrl);
      if (visited.has(pageUrl) && !allowRevisit) {
        this.report('Skipping already saved page', { url: pageUrl });
        return;
      }

      let pageResult;
      try {
        await waitForPageBackoff();
        pageResult = await this.processPage({
          pageUrl,
          baseUrl,
          httpClient,
          assetStore,
          pageMap,
          skippedPageMap,
          visited,
          enqueue,
          estimator
        });
      } catch (error) {
        await this.stateStore.append({ type: 'failed', url: pageUrl, error: error.message });
        await this.logger.error('Page processing failed', { url: pageUrl, error: error.message });
        this.report('Page processing failed', { url: pageUrl, error: error.message });
        if (await retryPage(pageUrl, { url: pageUrl, saved: false, error: error.message })) {
          return;
        }
        visited.add(pageUrl);
        return;
      }

      if (await retryPage(pageUrl, pageResult)) {
        return;
      }

      visited.add(pageResult.url);
      if (pageResult.saved) {
        savedPages.add(pageResult.url);
        savedPageMap.set(pageResult.url, pageResult.pagePath);
        pagesSaved += 1;
      }
      assetsSaved += pageResult.assetsSaved;
      assetsFailed += pageResult.assetsFailed || 0;
      internalLinksQueued += pageResult.internalLinksQueued;
      internalLinksSkipped += pageResult.internalLinksSkipped;
      lastPagePath = pageResult.pagePath;
      lastUrl = pageResult.url;
      this.report('Crawl progress', {
        stats: estimator.snapshot({
          savedPages: savedPages.size,
          pagesSavedThisRun: pagesSaved,
          queuedPages: queue.length,
          knownPages: pageMap.size,
          assetsSaved,
          assetsFailed,
          internalLinksQueued,
          internalLinksSkipped,
          lastUrl,
          lastPagePath
        })
      });
    };

    const activePages = new Set();
    while ((queue.length > 0 || activePages.size > 0) && savedPages.size < this.maxPages) {
      while (
        queue.length > 0
        && activePages.size < this.pageConcurrency
        && savedPages.size + activePages.size < this.maxPages
      ) {
        const pageUrl = queue.shift();
        queued.delete(pageUrl);
        processing.add(pageUrl);
        const task = processQueuedPage(pageUrl).finally(() => {
          processing.delete(pageUrl);
          activePages.delete(task);
        });
        activePages.add(task);
      }

      if (activePages.size === 0) {
        break;
      }

      await Promise.race(activePages);
    }

    if (queue.length > 0 && savedPages.size >= this.maxPages) {
      this.report('Stopped at page limit', { maxPages: this.maxPages, totalSavedPages: savedPages.size, remainingQueued: queue.length });
    }

    if (sawSkippedPage) {
      await this.writeNotArchivedPage();
    }

    await this.stateStore.append({ type: 'cookie_jar_saved', cookies: httpClient.cookieJar.toJSON() });
    await this.stateStore.append({ type: 'run_finished', baseUrl });
    await this.logger.info('Finished crawl', {
      baseUrl,
      pagesSaved,
      totalSavedPages: savedPages.size,
      assetsSaved,
      assetsFailed,
      internalLinksQueued,
      internalLinksSkipped,
      estimatedTotalPages: estimator.estimatedTotal()
    });
    this.report('Finished crawl', {
      stats: estimator.snapshot({
        savedPages: savedPages.size,
        pagesSavedThisRun: pagesSaved,
        queuedPages: queue.length,
        knownPages: pageMap.size,
        assetsSaved,
        assetsFailed,
        internalLinksQueued,
        internalLinksSkipped,
        lastUrl,
        lastPagePath
      })
    });

    await Promise.all([
      this.stateStore.close(),
      this.logger.close()
    ]);

    return {
      url: lastUrl,
      pagePath: lastPagePath,
      pagesSaved,
      totalSavedPages: savedPages.size,
      assetsSaved,
      assetsFailed,
      internalLinksQueued,
      internalLinksSkipped,
      estimatedTotalPages: estimator.estimatedTotal()
    };
  }

  async pruneDuplicateSavedPages(savedPageMap, baseUrl) {
    const duplicates = findDuplicateSavedPaths(savedPageMap, baseUrl);
    for (const duplicate of duplicates) {
      const duplicatePath = path.join(this.outputDir, duplicate.duplicatePath);
      try {
        await fs.unlink(duplicatePath);
        await this.stateStore.append({
          type: 'duplicate_page_pruned',
          url: duplicate.url,
          canonicalUrl: duplicate.canonical,
          path: duplicate.duplicatePath,
          keptPath: duplicate.keptPath
        });
        this.report('Pruned duplicate page file', {
          output: duplicate.duplicatePath,
          kept: duplicate.keptPath
        });
      } catch (error) {
        if (error.code !== 'ENOENT') {
          await this.logger.warn('Failed to prune duplicate page file', {
            path: duplicate.duplicatePath,
            error: error.message
          });
        }
      }
    }
  }

  async writeNotArchivedPage() {
    const outputPath = path.join(this.outputDir, NOT_ARCHIVED_PAGE_PATH);
    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Not archived</title>
</head>
<body>
  <p>${NOT_ARCHIVED_MESSAGE}</p>
</body>
</html>
`;

    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, html, 'utf8');
    await this.stateStore.append({ type: 'not_archived_page_saved', path: NOT_ARCHIVED_PAGE_PATH });
    this.report('Saved not-archived placeholder', { output: NOT_ARCHIVED_PAGE_PATH });
  }

  async writeNotCrawledPlaceholder(url, pagePath) {
    const outputPath = path.join(this.outputDir, pagePath);
    const escapedUrl = escapeHtml(url);
    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Not crawled yet</title>
</head>
<body>
  <p>${NOT_CRAWLED_YET_MESSAGE}</p>
  <p><a href="${escapedUrl}">${escapedUrl}</a></p>
</body>
</html>
`;

    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, html, 'utf8');
  }

  async processPage({ pageUrl, baseUrl, httpClient, assetStore, pageMap, skippedPageMap, visited, enqueue, estimator }) {
    this.report('Fetching page', { url: pageUrl });
    const response = await httpClient.fetchBuffer(pageUrl);
    if (!response.ok) {
      await this.stateStore.append({ type: 'failed', url: pageUrl, status: response.status });
      this.report('Page fetch failed', { url: pageUrl, status: response.status });
      return {
        url: pageUrl,
        pagePath: pageMap.get(pageUrl) || this.fileMapper.mapPageUrl(pageUrl, baseUrl),
        saved: false,
        status: response.status,
        assetsSaved: 0,
        assetsFailed: 0,
        internalLinksQueued: 0,
        internalLinksSkipped: 0
      };
    }

    const contentType = response.contentType.toLowerCase();
    if (contentType && !contentType.includes('text/html')) {
      await this.stateStore.append({ type: 'failed', url: pageUrl, status: response.status, error: `Expected HTML, got ${response.contentType}` });
      this.report('Skipping non-HTML page', { url: pageUrl, contentType: response.contentType || 'unknown' });
      return {
        url: pageUrl,
        pagePath: pageMap.get(pageUrl) || this.fileMapper.mapPageUrl(pageUrl, baseUrl),
        saved: false,
        status: response.status,
        assetsSaved: 0,
        assetsFailed: 0,
        internalLinksQueued: 0,
        internalLinksSkipped: 0
      };
    }

    const finalUrl = canonicalUrl(response.url || pageUrl, baseUrl);
    if (visited.has(finalUrl) && finalUrl !== pageUrl) {
      this.report('Skipping page redirected to already saved page', { url: pageUrl, finalUrl });
      return {
        url: finalUrl,
        pagePath: pageMap.get(finalUrl) || this.fileMapper.mapPageUrl(finalUrl, baseUrl),
        saved: false,
        assetsSaved: 0,
        assetsFailed: 0,
        internalLinksQueued: 0,
        internalLinksSkipped: 0
      };
    }

    const pagePath = pageMap.get(pageUrl) || pageMap.get(finalUrl) || this.fileMapper.mapPageUrl(finalUrl, baseUrl);
    pageMap.set(pageUrl, pagePath);
    pageMap.set(finalUrl, pagePath);
    const html = response.buffer.toString('utf8');
    estimator.observeHtml(html, finalUrl);
    this.report('Processing page', { url: finalUrl, output: pagePath });
    const discovered = this.pageProcessor.discover(html, finalUrl, baseUrl);
    this.report('Discovered page references', {
      assets: discovered.assets.length,
      internalLinks: discovered.pageLinks.length
    });

    const currentPageCanonical = canonicalUrl(finalUrl, baseUrl);
    let internalLinksQueued = 0;
    let internalLinksSkipped = 0;
    const localSkippedPageMap = new Map();
    const skippedReasonCounts = {};
    for (const link of discovered.pageLinks) {
      const canonicalLink = canonicalUrl(link, baseUrl);
      if (canonicalLink === currentPageCanonical) {
        pageMap.set(canonicalLink, pagePath);
        continue;
      }

      const queued = await enqueue(canonicalLink, finalUrl, true, {
        recordSkipped: false,
        skippedPageMap: localSkippedPageMap,
        onSkipped: (reason) => incrementCount(skippedReasonCounts, reason)
      });
      if (queued) {
        internalLinksQueued += 1;
      } else {
        internalLinksSkipped += 1;
      }
    }
    if (Object.keys(skippedReasonCounts).length > 0) {
      await this.stateStore.append({
        type: 'links_skipped_summary',
        url: finalUrl,
        counts: skippedReasonCounts
      });
    }

    this.report('Downloading assets', { count: discovered.assets.length });
    const assetResult = await assetStore.downloadAll(discovered.assets);

    this.report('Rewriting HTML links', { output: pagePath });
    const rewritten = this.pageProcessor.rewrite(html, {
      pageUrl: finalUrl,
      pagePath,
      baseUrl,
      assetMap: assetResult.assetMap,
      pageMap: createRewritePageMap(pageMap, new Map([...skippedPageMap, ...localSkippedPageMap]), [[finalUrl, pagePath]]),
      fileMapper: this.fileMapper
    });

    const outputPath = path.join(this.outputDir, pagePath);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, rewritten, 'utf8');
    this.report('Saved page', { output: pagePath });

    const postIds = extractPostIds(html);
    await this.stateStore.append({ type: 'page_saved', url: finalUrl, path: pagePath, status: response.status });
    if (postIds.length > 0) {
      await this.stateStore.append({ type: 'posts_indexed', url: finalUrl, path: pagePath, postIds });
    }
    await this.logger.info('Saved page', {
      url: finalUrl,
      pagePath,
      assetsSaved: assetResult.saved,
      internalLinksQueued,
      internalLinksSkipped
    });

    return {
      url: finalUrl,
      pagePath,
      outputPath,
      saved: true,
      assetsSaved: assetResult.saved,
      assetsFailed: assetResult.failed,
      internalLinksQueued,
      internalLinksSkipped
    };
  }

  async authenticateIfConfigured(httpClient, baseUrl) {
    const hasCredentials = this.auth.username || this.auth.password;
    const hasSessionId = this.auth.sessionId;

    if (!hasCredentials && !hasSessionId) {
      return;
    }

    const authenticator = new PhpBbAuthenticator({
      httpClient,
      logger: this.logger,
      stateStore: this.stateStore,
      progress: this.progress
    });

    if (hasSessionId) {
      const result = await authenticator.useSessionId({
        sessionId: this.auth.sessionId,
        cookieName: this.auth.sessionCookieName,
        baseUrl
      });
      await this.stateStore.append({ type: 'auth_session_configured', method: 'session_id', authenticated: result.authenticated });
    }

    if (hasCredentials) {
      if (!this.auth.username || !this.auth.password) {
        throw new Error('Both --username and --password are required for credential login.');
      }

      const result = await authenticator.login({
        baseUrl,
        username: this.auth.username,
        password: this.auth.password
      });
      await this.stateStore.append({ type: 'auth_login_finished', method: 'username_password', authenticated: result.authenticated });
    }
  }
}

module.exports = {
  StaticCrawler,
  shouldSkipPageUrl,
  isArchivePageUrl,
  findPageRejectionReason,
  findDuplicateSavedPaths,
  NOT_ARCHIVED_PAGE_PATH,
  NOT_ARCHIVED_MESSAGE,
  NOT_CRAWLED_YET_MESSAGE,
  CrawlEstimator,
  extractForumTotals,
  extractTopicPostCount,
  estimateFromTotals
};
