const { canonicalUrl, isInternalUrl } = require('../storage/fileMapper');

const CSS_URL_PATTERN = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;

function discoverCssAssetUrls(css, cssUrl, baseUrl) {
  const urls = [];
  for (const match of css.matchAll(CSS_URL_PATTERN)) {
    const raw = match[2].trim();
    if (!raw || raw.startsWith('data:') || raw.startsWith('#')) {
      continue;
    }
    if (isInternalUrl(raw, baseUrl)) {
      urls.push(canonicalUrl(raw, cssUrl));
    }
  }
  return urls;
}

function rewriteCssUrls(css, { cssUrl, cssPath, baseUrl, assetMap, fileMapper }) {
  return css.replace(CSS_URL_PATTERN, (full, quote, raw) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('#')) {
      return full;
    }

    if (!isInternalUrl(trimmed, baseUrl)) {
      return full;
    }

    const absolute = canonicalUrl(trimmed, cssUrl);
    const localPath = assetMap.get(absolute);
    if (!localPath) {
      return full;
    }

    const relative = fileMapper.relativePath(cssPath, localPath);
    return `url(${quote || ''}${relative}${quote || ''})`;
  });
}

module.exports = { discoverCssAssetUrls, rewriteCssUrls };
