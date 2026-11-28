const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const path = require('node:path');
const { SimpleCookieJar } = require('../httpClient');

function isLikelyPageUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    return /\.php$/i.test(pathname) || pathname.endsWith('/');
  } catch {
    return false;
  }
}

class StateStore {
  constructor(stateFile) {
    this.stateFile = stateFile;
    this.stream = null;
    this.ready = null;
  }

  async writableStream() {
    if (!this.ready) {
      this.ready = fsPromises.mkdir(path.dirname(this.stateFile), { recursive: true })
        .then(() => {
          this.stream = fs.createWriteStream(this.stateFile, { flags: 'a', encoding: 'utf8' });
          return this.stream;
        });
    }
    return this.ready;
  }

  async append(event) {
    const stream = await this.writableStream();
    const record = {
      at: new Date().toISOString(),
      ...event
    };
    const line = `${JSON.stringify(record)}\n`;
    await new Promise((resolve, reject) => {
      stream.write(line, (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  async close() {
    if (!this.stream) {
      return;
    }

    const stream = this.stream;
    this.stream = null;
    this.ready = null;
    await new Promise((resolve, reject) => {
      stream.end((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  async replay() {
    try {
      const content = await fsPromises.readFile(this.stateFile, 'utf8');
      const state = {
        savedPages: new Map(),
        savedAssets: new Map(),
        failedAssets: new Set(),
        postLocations: new Map(),
        queuedPages: [],
        skippedLinks: [],
        cookieJar: new SimpleCookieJar()
      };

      for (const line of content.split('\n')) {
        if (!line.trim()) {
          continue;
        }

        const event = JSON.parse(line);
        if (event.type === 'page_saved') {
          state.savedPages.set(event.url, event.path);
        } else if (event.type === 'asset_saved') {
          state.savedAssets.set(event.url, event.path);
        } else if (event.type === 'failed' && event.url && !isLikelyPageUrl(event.url)) {
          state.failedAssets.add(event.url);
        } else if (event.type === 'asset_skipped' && event.url) {
          state.failedAssets.add(event.url);
        } else if (event.type === 'posts_indexed') {
          for (const postId of event.postIds || []) {
            if (!state.postLocations.has(String(postId))) {
              state.postLocations.set(String(postId), event.path);
            }
          }
        } else if (event.type === 'queued') {
          state.queuedPages.push(event.url);
        } else if (event.type === 'link_skipped') {
          state.skippedLinks.push(event.url);
        } else if (event.type === 'cookie_jar_saved') {
          state.cookieJar = new SimpleCookieJar(event.cookies || []);
        }
      }

      return state;
    } catch (error) {
      if (error.code === 'ENOENT') {
        return {
          savedPages: new Map(),
          savedAssets: new Map(),
          failedAssets: new Set(),
          postLocations: new Map(),
          queuedPages: [],
          skippedLinks: [],
          cookieJar: new SimpleCookieJar()
        };
      }
      throw error;
    }
  }
}

module.exports = { StateStore };
