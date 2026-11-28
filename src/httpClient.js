class SimpleCookieJar {
  constructor(cookies = []) {
    this.cookies = new Map();
    for (const cookie of cookies) {
      this.cookies.set(cookie.key, cookie);
    }
  }

  setFromHeader(setCookieHeader, url) {
    if (!setCookieHeader) {
      return;
    }

    const origin = new URL(url);
    const headers = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];

    for (const header of headers) {
      const firstPart = header.split(';')[0];
      const separator = firstPart.indexOf('=');
      if (separator === -1) {
        continue;
      }

      const name = firstPart.slice(0, separator).trim();
      const value = firstPart.slice(separator + 1).trim();
      const key = `${origin.hostname}|${name}`;
      this.cookies.set(key, {
        key,
        name,
        value,
        hostname: origin.hostname
      });
    }
  }

  getCookieHeader(url) {
    const origin = new URL(url);
    const pairs = [];

    for (const cookie of this.cookies.values()) {
      if (cookie.hostname === origin.hostname) {
        pairs.push(`${cookie.name}=${cookie.value}`);
      }
    }

    return pairs.join('; ');
  }

  toJSON() {
    return Array.from(this.cookies.values());
  }
}

class RateLimiter {
  constructor(requestsPerSecond) {
    this.intervalMs = Math.max(0, Math.floor(1000 / Math.max(1, requestsPerSecond || 10)));
    this.nextAt = 0;
  }

  async wait() {
    const now = Date.now();
    const waitMs = Math.max(0, this.nextAt - now);
    this.nextAt = Math.max(now, this.nextAt) + this.intervalMs;
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

class HttpClient {
  constructor({ cookieJar = new SimpleCookieJar(), requestsPerSecond = 10 } = {}) {
    this.cookieJar = cookieJar;
    this.rateLimiter = new RateLimiter(requestsPerSecond);
  }

  async fetch(url, options = {}) {
    await this.rateLimiter.wait();

    const headers = new Headers(options.headers || {});
    const cookieHeader = this.cookieJar.getCookieHeader(url);
    if (cookieHeader) {
      headers.set('cookie', cookieHeader);
    }

    const response = await fetch(url, {
      ...options,
      headers,
      redirect: options.redirect || 'follow'
    });

    const setCookieHeaders = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : response.headers.get('set-cookie');
    this.cookieJar.setFromHeader(setCookieHeaders, response.url || url);

    return response;
  }

  async fetchBuffer(url, options = {}) {
    const response = await this.fetch(url, options);
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      url: response.url || url,
      status: response.status,
      ok: response.ok,
      contentType: response.headers.get('content-type') || '',
      buffer
    };
  }
}

module.exports = { HttpClient, SimpleCookieJar };
