const { canonicalUrl, isInternalUrl, parseUrl } = require('../storage/fileMapper');
const { isDirectPostLink } = require('./postLinks');

const TAG_PATTERN = /<([a-zA-Z][\w:-]*)\b[^>]*>/g;
const ATTR_PATTERN = /\s([a-zA-Z_:][\w:.-]*)\s*=\s*(["'])(.*?)\2/g;
const STATIC_EXTENSIONS = /\.(css|js|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|pdf)(\?|$)/i;
const PAGE_HREF_TAGS = new Set(['a', 'area']);

function decodeHtmlAttribute(value) {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function readAttributes(tagHtml) {
  const attrs = new Map();
  for (const match of tagHtml.matchAll(ATTR_PATTERN)) {
    attrs.set(match[1].toLowerCase(), decodeHtmlAttribute(match[3]));
  }
  return attrs;
}

function parseSrcset(value) {
  return value.split(',')
    .map((part) => {
      const trimmed = part.trim();
      const [url, ...descriptor] = trimmed.split(/\s+/);
      return { url, descriptor: descriptor.join(' ') };
    })
    .filter((entry) => entry.url);
}

function shouldTreatAsAsset(tagName, attrs) {
  if (['img', 'script', 'source', 'video', 'audio', 'iframe'].includes(tagName)) {
    return true;
  }

  if (tagName === 'link') {
    const rel = (attrs.get('rel') || '').toLowerCase();
    const href = attrs.get('href') || '';
    return rel.includes('stylesheet') || rel.includes('icon') || rel.includes('preload') || STATIC_EXTENSIONS.test(href);
  }

  return false;
}

function shouldSkipAssetUrl(url, pageUrl) {
  const parsed = parseUrl(url, pageUrl);
  if (!parsed) {
    return true;
  }
  return parsed.pathname.toLowerCase().endsWith('/cron.php');
}

class PageProcessor {
  discover(html, pageUrl, baseUrl) {
    const assets = new Set();
    const pageLinks = new Set();

    for (const tagMatch of html.matchAll(TAG_PATTERN)) {
      const tagName = tagMatch[1].toLowerCase();
      const tagHtml = tagMatch[0];
      const attrs = readAttributes(tagHtml);

      if (tagName === 'a' && attrs.has('href')) {
        const href = attrs.get('href');
        if (!href.startsWith('#') && isInternalUrl(href, baseUrl)) {
          const absolute = canonicalUrl(href, pageUrl);
          if (!isDirectPostLink(absolute)) {
            pageLinks.add(absolute);
          }
        }
      }

      if (shouldTreatAsAsset(tagName, attrs)) {
        for (const attrName of ['src', 'href']) {
          const value = attrs.get(attrName);
          if (value && !value.startsWith('data:') && isInternalUrl(value, baseUrl) && !shouldSkipAssetUrl(value, pageUrl)) {
            assets.add(canonicalUrl(value, pageUrl));
          }
        }
      }

      const srcset = attrs.get('srcset');
      if (srcset) {
        for (const entry of parseSrcset(srcset)) {
          if (!entry.url.startsWith('data:') && isInternalUrl(entry.url, baseUrl) && !shouldSkipAssetUrl(entry.url, pageUrl)) {
            assets.add(canonicalUrl(entry.url, pageUrl));
          }
        }
      }
    }

    return {
      assets: Array.from(assets),
      pageLinks: Array.from(pageLinks)
    };
  }

  rewrite(html, { pageUrl, pagePath, baseUrl, assetMap, pageMap, fileMapper }) {
    let rewritten = html.replace(/<([a-zA-Z][\w:-]*)\b[^>]*>/g, (tagHtml, tagName) => {
      return tagHtml.replace(/(\s(?:src|href)=)(["'])(.*?)\2/gi, (full, prefix, quote, raw) => {
        const attrNameMatch = prefix.match(/\s(src|href)=/i);
        const attrName = attrNameMatch ? attrNameMatch[1].toLowerCase() : '';
        const decoded = decodeHtmlAttribute(raw);
        if (!decoded || decoded.startsWith('data:') || decoded.startsWith('#') || !isInternalUrl(decoded, baseUrl)) {
          return full;
        }

        const absolute = canonicalUrl(decoded, pageUrl);
        const assetPath = assetMap.get(absolute);
        if (assetPath) {
          return `${prefix}${quote}${fileMapper.relativePath(pagePath, assetPath)}${quote}`;
        }

        const lowerTagName = tagName.toLowerCase();
        if (attrName === 'href' && PAGE_HREF_TAGS.has(lowerTagName)) {
          const targetPath = pageMap?.get(absolute);
          if (!targetPath) {
            return full;
          }
          const hash = parseUrl(decoded, pageUrl)?.hash || '';
          return `${prefix}${quote}${fileMapper.relativePath(pagePath, targetPath)}${hash}${quote}`;
        }

        return full;
      });
    });

    rewritten = rewritten.replace(/(\ssrcset=)(["'])(.*?)\2/gi, (full, prefix, quote, raw) => {
      const entries = parseSrcset(raw).map((entry) => {
        const decoded = decodeHtmlAttribute(entry.url);
        if (decoded.startsWith('data:') || !isInternalUrl(decoded, baseUrl)) {
          return [entry.url, entry.descriptor].filter(Boolean).join(' ');
        }

        const absolute = canonicalUrl(decoded, pageUrl);
        const assetPath = assetMap.get(absolute);
        const nextUrl = assetPath ? fileMapper.relativePath(pagePath, assetPath) : entry.url;
        return [nextUrl, entry.descriptor].filter(Boolean).join(' ');
      });

      return `${prefix}${quote}${entries.join(', ')}${quote}`;
    });

    return rewritten;
  }
}

module.exports = { PageProcessor, parseSrcset, shouldSkipAssetUrl };
