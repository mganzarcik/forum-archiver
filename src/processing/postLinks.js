const path = require('node:path');
const { canonicalUrl, isInternalUrl, parseUrl } = require('../storage/fileMapper');

const POST_ANCHOR_PATTERN = /\b(?:id|name)=(["'])p(\d+)\1/gi;

function isDirectPostLink(url) {
  const parsed = parseUrl(url);
  return Boolean(parsed)
    && path.posix.parse(parsed.pathname).name === 'viewtopic'
    && parsed.searchParams.has('p');
}

function extractPostIds(html) {
  const postIds = new Set();
  for (const match of html.matchAll(POST_ANCHOR_PATTERN)) {
    postIds.add(match[2]);
  }
  return Array.from(postIds);
}

function directPostIdFromHref(href, pageUrl, baseUrl) {
  if (!href || href.startsWith('data:') || href.startsWith('#') || !isInternalUrl(href, baseUrl)) {
    return '';
  }

  const absolute = canonicalUrl(href, pageUrl);
  if (!isDirectPostLink(absolute)) {
    return '';
  }

  return new URL(absolute).searchParams.get('p') || '';
}

module.exports = {
  directPostIdFromHref,
  extractPostIds,
  isDirectPostLink
};
