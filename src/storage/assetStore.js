const fs = require('node:fs/promises');
const path = require('node:path');
const { canonicalUrl, isInternalUrl } = require('./fileMapper');
const { discoverCssAssetUrls, rewriteCssUrls } = require('../processing/cssProcessor');

function isCss(url, contentType) {
  return contentType.toLowerCase().includes('text/css') || new URL(url).pathname.toLowerCase().endsWith('.css');
}

function isUnresolvedTemplateUrl(url) {
  try {
    return /\{[A-Z0-9_]+(?:_[A-Z0-9_]+)*\}/i.test(decodeURIComponent(new URL(url).pathname));
  } catch {
    return false;
  }
}

class AssetStore {
  constructor({ outputDir, baseUrl, httpClient, fileMapper, stateStore, logger, progress, assetMap, failedAssets }) {
    this.outputDir = outputDir;
    this.baseUrl = baseUrl;
    this.httpClient = httpClient;
    this.fileMapper = fileMapper;
    this.stateStore = stateStore;
    this.logger = logger;
    this.progress = progress || (() => {});
    this.assetMap = assetMap || new Map();
    this.failedAssets = failedAssets || new Set();
    this.inFlightAssets = new Map();
    this.saved = 0;
    this.failed = 0;
  }

  async downloadAll(assetUrls) {
    const queue = assetUrls.map((url) => canonicalUrl(url, this.baseUrl));
    const seen = new Set();
    const savedBefore = this.saved;
    const failedBefore = this.failed;

    while (queue.length > 0) {
      const assetUrl = queue.shift();
      if (seen.has(assetUrl) || !isInternalUrl(assetUrl, this.baseUrl)) {
        continue;
      }
      seen.add(assetUrl);

      if (this.assetMap.has(assetUrl)) {
        this.progress('Reusing asset', { url: assetUrl, output: this.assetMap.get(assetUrl) });
        continue;
      }

      if (this.failedAssets.has(assetUrl)) {
        continue;
      }

      const inFlight = this.inFlightAssets.get(assetUrl);
      if (inFlight) {
        await inFlight;
        continue;
      }

      if (isUnresolvedTemplateUrl(assetUrl)) {
        this.failedAssets.add(assetUrl);
        await this.stateStore.append({ type: 'asset_skipped', reason: 'unresolved_template_path', url: assetUrl });
        await this.logger.warn('Asset skipped', { url: assetUrl, reason: 'unresolved_template_path' });
        continue;
      }

      const download = this.downloadOne(assetUrl).finally(() => {
        this.inFlightAssets.delete(assetUrl);
      });
      this.inFlightAssets.set(assetUrl, download);
      const result = await download;
      if (!result.ok) {
        continue;
      }

      if (result.cssUrls.length > 0) {
        queue.push(...result.cssUrls);
      }
    }

    return {
      assetMap: this.assetMap,
      saved: this.saved - savedBefore,
      failed: this.failed - failedBefore,
      totalSaved: this.saved
    };
  }

  async downloadOne(assetUrl) {
    await this.logger.info('Fetching asset', { url: assetUrl });
    this.progress('Fetching asset', { url: assetUrl });
    const response = await this.httpClient.fetchBuffer(assetUrl);
    const assetPath = this.fileMapper.mapAssetUrl(assetUrl, this.baseUrl, response.contentType);

    if (!response.ok) {
      await this.stateStore.append({ type: 'failed', url: assetUrl, status: response.status });
      await this.logger.warn('Asset fetch failed', { url: assetUrl, status: response.status });
      this.failedAssets.add(assetUrl);
      this.failed += 1;
      return { ok: false, cssUrls: [] };
    }

    let data = response.buffer;
    let cssUrls = [];
    this.assetMap.set(canonicalUrl(assetUrl, this.baseUrl), assetPath);

    if (isCss(assetUrl, response.contentType)) {
      const css = response.buffer.toString('utf8');
      cssUrls = discoverCssAssetUrls(css, assetUrl, this.baseUrl);
      this.progress('Processing stylesheet', { url: assetUrl, nestedAssets: cssUrls.length });
      const cssRewriteAssetMap = new Map(this.assetMap);
      for (const cssAssetUrl of cssUrls) {
        if (!cssRewriteAssetMap.has(cssAssetUrl)) {
          const cssAssetPath = this.fileMapper.mapAssetUrl(cssAssetUrl, this.baseUrl);
          cssRewriteAssetMap.set(cssAssetUrl, cssAssetPath);
        }
      }
      data = Buffer.from(rewriteCssUrls(css, {
        cssUrl: assetUrl,
        cssPath: assetPath,
        baseUrl: this.baseUrl,
        assetMap: cssRewriteAssetMap,
        fileMapper: this.fileMapper
      }), 'utf8');
    }

    const absolutePath = path.join(this.outputDir, assetPath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, data);
    this.saved += 1;

    await this.stateStore.append({
      type: 'asset_saved',
      url: canonicalUrl(assetUrl, this.baseUrl),
      path: assetPath,
      status: response.status
    });
    await this.logger.info('Saved asset', { url: assetUrl, path: assetPath });
    this.progress('Saved asset', { output: assetPath });

    return { ok: true, cssUrls };
  }
}

module.exports = { AssetStore, isUnresolvedTemplateUrl };
