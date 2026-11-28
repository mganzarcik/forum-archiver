const path = require('node:path');
const crypto = require('node:crypto');

function shortHash(value) {
  return crypto.createHash('sha256').update(value).digest('base64url').slice(0, 10);
}

function parseUrl(input, baseUrl) {
  try {
    return new URL(input, baseUrl);
  } catch {
    return null;
  }
}

function normalizeIndexPath(url) {
  if (url.pathname.endsWith('/index.php') && !url.search) {
    url.pathname = url.pathname.slice(0, -'index.php'.length) || '/';
  }
}

function normalizePhpBbPageQuery(url) {
  const pageName = path.posix.parse(url.pathname).name;

  if (url.searchParams.get('start') === '0') {
    url.searchParams.delete('start');
  }

  if (pageName === 'viewtopic' && url.searchParams.has('t') && !url.searchParams.has('p')) {
    keepOnlySearchParams(url, ['t', 'start']);
  } else if (pageName === 'viewforum' && url.searchParams.has('f')) {
    keepOnlySearchParams(url, ['f', 'start']);
  } else if (pageName === 'memberlist' && url.searchParams.get('mode') === 'viewprofile' && url.searchParams.has('u')) {
    keepOnlySearchParams(url, ['mode', 'u']);
  } else if (pageName === 'faq') {
    keepOnlySearchParams(url, ['mode']);
  }
}

function keepOnlySearchParams(url, allowedNames) {
  const allowed = new Set(allowedNames);
  for (const name of Array.from(url.searchParams.keys())) {
    if (!allowed.has(name)) {
      url.searchParams.delete(name);
    }
  }
}

function canonicalUrl(input, baseUrl) {
  const url = parseUrl(input, baseUrl);
  if (!url) {
    throw new Error(`Invalid URL: ${input}`);
  }
  const base = baseUrl ? parseUrl(baseUrl) : null;
  url.hash = '';
  url.protocol = url.protocol.toLowerCase();
  url.hostname = url.hostname.toLowerCase();
  if (
    base
    && ['http:', 'https:'].includes(url.protocol)
    && ['http:', 'https:'].includes(base.protocol.toLowerCase())
    && url.hostname === base.hostname.toLowerCase()
  ) {
    url.protocol = base.protocol.toLowerCase();
  }
  url.searchParams.delete('sid');
  url.searchParams.delete('hash');
  normalizePhpBbPageQuery(url);
  url.searchParams.sort();
  normalizeIndexPath(url);
  return url.toString();
}

function isInternalUrl(input, baseUrl) {
  const url = parseUrl(input, baseUrl);
  const base = parseUrl(baseUrl);
  if (!url || !base) {
    return false;
  }

  if (!['http:', 'https:'].includes(url.protocol.toLowerCase())) {
    return false;
  }

  return url.hostname.toLowerCase() === base.hostname.toLowerCase();
}

function sanitizeSegment(segment) {
  return decodeURIComponent(segment || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'item';
}

function numericBucket(value, size = 1000) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    return '';
  }

  const start = Math.floor(number / size) * size;
  const end = start + size - 1;
  return `${String(start).padStart(6, '0')}-${String(end).padStart(6, '0')}`;
}

function firstExistingParam(searchParams, names) {
  return names.find((name) => searchParams.has(name));
}

function primaryPageParam(url, baseName) {
  const priorities = {
    viewtopic: ['t', 'p', 'start'],
    viewforum: ['f', 'start'],
    memberlist: ['u', 'start', 'mode'],
    faq: ['mode'],
    ucp: ['i', 'mode']
  };

  return firstExistingParam(url.searchParams, priorities[baseName] || ['id', 't', 'f', 'u', 'p', 'start', 'mode']);
}

function extensionFromContentType(contentType) {
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  const map = {
    'text/css': '.css',
    'text/javascript': '.js',
    'application/javascript': '.js',
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/svg+xml': '.svg',
    'image/webp': '.webp',
    'image/x-icon': '.ico',
    'font/woff': '.woff',
    'font/woff2': '.woff2',
    'application/pdf': '.pdf'
  };
  return map[type] || '';
}

function extensionForAsset(parsedPath, contentType) {
  const originalExt = parsedPath.ext;
  const contentTypeExt = extensionFromContentType(contentType);
  const dynamicExtensions = new Set(['.php', '.asp', '.aspx', '.jsp', '.cgi', '.pl']);

  if (!originalExt) {
    return contentTypeExt || '.bin';
  }

  if (dynamicExtensions.has(originalExt.toLowerCase())) {
    return contentTypeExt || '.bin';
  }

  return originalExt;
}

class FileMapper {
  mapPageUrl(inputUrl, baseUrl) {
    const url = new URL(canonicalUrl(inputUrl, baseUrl));
    if ((url.pathname === '/' || url.pathname === '') && !url.search) {
      return 'index.html';
    }

    const parsedPath = path.posix.parse(url.pathname);
    const baseName = sanitizeSegment(parsedPath.name || 'index');
    const queryParts = Array.from(url.searchParams.entries())
      .filter(([key]) => key.toLowerCase() !== 'sid')
      .map(([key, value]) => `${sanitizeSegment(key)}-${sanitizeSegment(value)}`)
      .join('.');
    const readable = [baseName, queryParts].filter(Boolean).join('.');
    const filename = `${readable}.${shortHash(url.toString())}.html`;
    const primaryParam = primaryPageParam(url, baseName);
    const dirs = [baseName];

    if (primaryParam) {
      const value = url.searchParams.get(primaryParam);
      dirs.push(sanitizeSegment(primaryParam));
      const bucket = numericBucket(value);
      if (bucket) {
        dirs.push(bucket, sanitizeSegment(value));
      } else {
        dirs.push(sanitizeSegment(value));
      }
    }

    return path.posix.join(...dirs, filename);
  }

  mapAssetUrl(inputUrl, baseUrl, contentType = '') {
    const url = new URL(canonicalUrl(inputUrl, baseUrl));
    const parsedPath = path.posix.parse(url.pathname);
    const originalExt = extensionForAsset(parsedPath, contentType);
    const baseName = sanitizeSegment(parsedPath.name || 'asset');
    const suffix = url.search ? `.${shortHash(url.toString())}` : '';
    const filename = `${baseName}${suffix}${originalExt}`;
    const dirs = url.pathname
      .split('/')
      .slice(0, -1)
      .filter(Boolean)
      .map(sanitizeSegment)
      .filter(Boolean);

    return path.posix.join('assets', ...dirs, filename);
  }

  relativePath(fromFile, toFile) {
    const fromDir = path.posix.dirname(fromFile);
    const relative = path.posix.relative(fromDir, toFile);
    return relative || path.posix.basename(toFile);
  }
}

module.exports = {
  FileMapper,
  canonicalUrl,
  isInternalUrl,
  shortHash,
  parseUrl
};
