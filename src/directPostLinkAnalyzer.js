const fs = require('node:fs/promises');
const path = require('node:path');
const { FileMapper, parseUrl } = require('./storage/fileMapper');
const { StateStore } = require('./storage/stateStore');
const { directPostIdFromHref } = require('./processing/postLinks');

function decodeHtmlAttribute(value) {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function rewriteDirectPostLinksInHtml(html, { pageUrl, pagePath, baseUrl, postLocations, fileMapper = new FileMapper() }) {
  let rewrittenCount = 0;
  const rewrittenHtml = html.replace(/(<a\b[^>]*?\shref=)(["'])(.*?)\2/gi, (full, prefix, quote, raw) => {
    const decoded = decodeHtmlAttribute(raw);
    const postId = directPostIdFromHref(decoded, pageUrl, baseUrl);
    if (!postId) {
      return full;
    }

    const targetPath = postLocations.get(String(postId));
    if (!targetPath) {
      return full;
    }

    const originalHash = parseUrl(decoded, pageUrl)?.hash;
    const hash = originalHash || `#p${postId}`;
    rewrittenCount += 1;
    return `${prefix}${quote}${fileMapper.relativePath(pagePath, targetPath)}${hash}${quote}`;
  });

  return { html: rewrittenHtml, rewrittenCount };
}

async function repairDirectPostLinks({ outputDir, stateFile, baseUrl, progress = () => {} }) {
  const stateStore = new StateStore(stateFile);
  const state = await stateStore.replay();
  const postLocations = state.postLocations || new Map();
  const pageEntriesByPath = new Map();

  for (const [url, pagePath] of state.savedPages.entries()) {
    if (!pageEntriesByPath.has(pagePath)) {
      pageEntriesByPath.set(pagePath, url);
    }
  }

  const fileMapper = new FileMapper();
  let filesChecked = 0;
  let filesChanged = 0;
  let linksRewritten = 0;
  let missingFiles = 0;

  for (const [pagePath, pageUrl] of pageEntriesByPath.entries()) {
    const outputPath = path.join(outputDir, pagePath);
    let html;
    try {
      html = await fs.readFile(outputPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        missingFiles += 1;
        continue;
      }
      throw error;
    }

    filesChecked += 1;
    const result = rewriteDirectPostLinksInHtml(html, {
      pageUrl,
      pagePath,
      baseUrl,
      postLocations,
      fileMapper
    });

    if (result.rewrittenCount > 0) {
      await fs.writeFile(outputPath, result.html, 'utf8');
      await stateStore.append({
        type: 'direct_post_links_rewritten',
        path: pagePath,
        count: result.rewrittenCount
      });
      filesChanged += 1;
      linksRewritten += result.rewrittenCount;
    }

    progress('Direct post link repair progress', {
      filesChecked,
      filesChanged,
      linksRewritten,
      postLocations: postLocations.size,
      lastPath: pagePath
    });
  }

  await stateStore.close();

  return {
    filesChecked,
    filesChanged,
    linksRewritten,
    missingFiles,
    postLocations: postLocations.size
  };
}

module.exports = {
  repairDirectPostLinks,
  rewriteDirectPostLinksInHtml
};
