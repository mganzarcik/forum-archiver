function decodeHtmlAttribute(value) {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function resolveLoginUrl(baseUrl) {
  return new URL('./ucp.php?mode=login', baseUrl).toString();
}

function readAttributes(tagHtml) {
  const attrs = new Map();
  const attrPattern = /\s([a-zA-Z_:][\w:.-]*)\s*=\s*(["'])(.*?)\2/g;

  for (const match of tagHtml.matchAll(attrPattern)) {
    attrs.set(match[1].toLowerCase(), decodeHtmlAttribute(match[3]));
  }

  return attrs;
}

function findLoginForm(html) {
  const formPattern = /<form\b[^>]*>[\s\S]*?<\/form>/gi;
  const inputPattern = /<input\b[^>]*>/gi;

  for (const formHtml of html.matchAll(formPattern)) {
    const fullForm = formHtml[0];
    const formAttrs = readAttributes(fullForm.match(/<form\b[^>]*>/i)?.[0] || '');
    const fields = new URLSearchParams();
    let hasPasswordField = false;

    for (const inputMatch of fullForm.matchAll(inputPattern)) {
      const attrs = readAttributes(inputMatch[0]);
      const name = attrs.get('name');
      if (!name) {
        continue;
      }

      const type = (attrs.get('type') || 'text').toLowerCase();
      if (type === 'password') {
        hasPasswordField = true;
      }

      if (type === 'checkbox' || type === 'radio') {
        continue;
      }

      fields.set(name, attrs.get('value') || '');
    }

    if (hasPasswordField || fields.has('username') || fields.has('password')) {
      return {
        action: formAttrs.get('action') || './ucp.php?mode=login',
        method: (formAttrs.get('method') || 'post').toLowerCase(),
        fields
      };
    }
  }

  return {
    action: './ucp.php?mode=login',
    method: 'post',
    fields: new URLSearchParams()
  };
}

function looksLoggedIn(html, username) {
  const lower = html.toLowerCase();
  const stillHasPasswordField = /<input\b[^>]*type=(["'])password\1/i.test(html);
  const hasLoginError = lower.includes('incorrect password')
    || lower.includes('wrong password')
    || lower.includes('incorrect username')
    || lower.includes('you have specified an incorrect')
    || lower.includes('prihlasenie nebolo');

  if (hasLoginError || stillHasPasswordField) {
    return false;
  }

  return username ? lower.includes(username.toLowerCase()) || !lower.includes('mode=login') : true;
}

function parseSessionId(sessionId, cookieName) {
  const separator = sessionId.indexOf('=');
  if (separator !== -1) {
    return {
      name: sessionId.slice(0, separator).trim(),
      value: sessionId.slice(separator + 1).trim()
    };
  }

  return {
    name: cookieName || 'phpbb3_sid',
    value: sessionId
  };
}

class PhpBbAuthenticator {
  constructor({ httpClient, logger, stateStore, progress }) {
    this.httpClient = httpClient;
    this.logger = logger;
    this.stateStore = stateStore;
    this.progress = progress || (() => {});
  }

  async login({ baseUrl, username, password }) {
    const loginUrl = resolveLoginUrl(baseUrl);
    await this.logger.info('Fetching phpBB login form', { url: loginUrl, username });
    this.progress('Fetching phpBB login form', { url: loginUrl, username });
    await this.stateStore?.append({ type: 'auth_login_started', method: 'username_password', url: loginUrl, username });

    const formResponse = await this.httpClient.fetchBuffer(loginUrl);
    if (!formResponse.ok) {
      throw new Error(`Failed to fetch phpBB login form: HTTP ${formResponse.status}`);
    }

    const formHtml = formResponse.buffer.toString('utf8');
    const form = findLoginForm(formHtml);
    const submitUrl = new URL(form.action, formResponse.url || loginUrl).toString();
    const body = new URLSearchParams(form.fields);
    body.set('username', username);
    body.set('password', password);
    body.set('login', body.get('login') || 'Login');

    await this.logger.info('Submitting phpBB login form', { url: submitUrl, username });
    this.progress('Submitting phpBB login form', { url: submitUrl, username });

    const response = await this.httpClient.fetchBuffer(submitUrl, {
      method: form.method === 'get' ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        referer: loginUrl
      },
      body: form.method === 'get' ? undefined : body.toString()
    });

    if (!response.ok) {
      throw new Error(`phpBB login failed: HTTP ${response.status}`);
    }

    const authenticated = looksLoggedIn(response.buffer.toString('utf8'), username);
    if (!authenticated) {
      throw new Error('phpBB login did not appear to succeed.');
    }

    await this.logger.info('phpBB login succeeded', { username });
    this.progress('phpBB login succeeded', { username });
    return { authenticated: true };
  }

  async useSessionCookie(name, value, baseUrl) {
    this.httpClient.cookieJar.setFromHeader(`${name}=${value}; Path=/`, baseUrl);
    return { authenticated: true };
  }

  async useSessionId({ sessionId, cookieName, baseUrl }) {
    const parsed = parseSessionId(sessionId, cookieName);
    await this.useSessionCookie(parsed.name, parsed.value, baseUrl);
    await this.logger.info('Configured phpBB session cookie', { cookieName: parsed.name });
    this.progress('Configured phpBB session cookie', { cookieName: parsed.name });
    return { authenticated: true };
  }
}

module.exports = {
  PhpBbAuthenticator,
  findLoginForm,
  looksLoggedIn,
  parseSessionId,
  resolveLoginUrl
};
