const fs = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_CONFIG_FILE = 'crawler.config.json';

const DEFAULT_SKIP_RULES = [
  {
    reason: 'admin_interface',
    pathEquals: ['/adm'],
    pathStartsWith: ['/adm/']
  },
  {
    reason: 'moderator_panel',
    pathEquals: ['/mcp.php'],
    pathEndsWith: ['/mcp.php'],
    pathIncludes: ['/mcp/']
  },
  {
    reason: 'search',
    pathEndsWith: ['/search.php']
  },
  {
    reason: 'posting',
    pathEndsWith: ['/posting.php']
  },
  {
    reason: 'report',
    pathEndsWith: ['/report.php']
  },
  {
    reason: 'user_control_panel',
    pathEndsWith: ['/ucp.php']
  },
  {
    reason: 'mutating_mark_action',
    queryParamExists: ['mark']
  },
  {
    reason: 'mutating_watch_action',
    queryParamExists: ['watch']
  },
  {
    reason: 'mutating_unwatch_action',
    queryParamExists: ['unwatch']
  },
  {
    reason: 'mutating_bookmark_action',
    queryParamExists: ['bookmark']
  },
  {
    reason: 'karma_update',
    pathEndsWith: ['/karma.php']
  },
  {
    reason: 'mutating_action',
    queryParamIn: {
      mode: ['reply', 'post', 'quote', 'edit', 'delete', 'bump']
    }
  },
  {
    reason: 'highlight_duplicate',
    queryParamExists: ['hilit']
  },
  {
    reason: 'transient_topic_view',
    pathEndsWith: ['/viewtopic.php'],
    queryParamIn: {
      view: ['unread', 'next', 'previous']
    }
  },
  {
    reason: 'email_action',
    pathEndsWith: ['/memberlist.php'],
    queryParamEquals: {
      mode: 'email'
    }
  }
];

const DEFAULT_CRAWL_CONFIG = {
  output: './site-static',
  requestsPerSecond: 5,
  pageConcurrency: 2,
  maxPageRetries: 2,
  skipRules: DEFAULT_SKIP_RULES
};

function normalizeArray(value) {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function hasAnyRuleValue(rule, names) {
  return names.some((name) => normalizeArray(rule[name]).length > 0);
}

function pathRuleMatches(rule, pathname) {
  const hasPathRule = hasAnyRuleValue(rule, ['pathEquals', 'pathStartsWith', 'pathEndsWith', 'pathIncludes']);
  if (!hasPathRule) {
    return true;
  }

  return normalizeArray(rule.pathEquals).some((value) => pathname === String(value).toLowerCase())
    || normalizeArray(rule.pathStartsWith).some((value) => pathname.startsWith(String(value).toLowerCase()))
    || normalizeArray(rule.pathEndsWith).some((value) => pathname.endsWith(String(value).toLowerCase()))
    || normalizeArray(rule.pathIncludes).some((value) => pathname.includes(String(value).toLowerCase()));
}

function queryRuleMatches(rule, searchParams) {
  for (const name of normalizeArray(rule.queryParamExists)) {
    if (!searchParams.has(name)) {
      return false;
    }
  }

  for (const [name, expected] of Object.entries(rule.queryParamEquals || {})) {
    const actual = (searchParams.get(name) || '').toLowerCase();
    if (actual !== String(expected).toLowerCase()) {
      return false;
    }
  }

  for (const [name, expectedValues] of Object.entries(rule.queryParamIn || {})) {
    const actual = (searchParams.get(name) || '').toLowerCase();
    const allowed = normalizeArray(expectedValues).map((value) => String(value).toLowerCase());
    if (!allowed.includes(actual)) {
      return false;
    }
  }

  return true;
}

function findSkipReason(url, skipRules = DEFAULT_SKIP_RULES) {
  const parsed = new URL(url);
  const pathname = parsed.pathname.toLowerCase();

  for (const rule of skipRules || []) {
    if (pathRuleMatches(rule, pathname) && queryRuleMatches(rule, parsed.searchParams)) {
      return rule.reason || 'configured_skip';
    }
  }

  return '';
}

async function readJsonFile(filePath) {
  const content = await fs.readFile(filePath, 'utf8');
  try {
    return JSON.parse(content);
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error.message}`);
  }
}

async function loadConfig(configPath) {
  const resolvedPath = path.resolve(configPath || DEFAULT_CONFIG_FILE);

  try {
    const config = await readJsonFile(resolvedPath);
    return { config, path: resolvedPath, loaded: true };
  } catch (error) {
    if (!configPath && error.code === 'ENOENT') {
      return { config: {}, path: resolvedPath, loaded: false };
    }
    throw error;
  }
}

function mergeAuth(config, cliOptions) {
  const configAuth = config.auth || {};
  return {
    username: cliOptions.username ?? config.username ?? configAuth.username,
    password: cliOptions.password ?? config.password ?? configAuth.password,
    sessionId: cliOptions.sessionId ?? config.sessionId ?? configAuth.sessionId,
    sessionCookieName: cliOptions.sessionCookieName ?? config.sessionCookieName ?? configAuth.sessionCookieName
  };
}

function mergeSkipRules(configSkipRules) {
  if (configSkipRules === undefined) {
    return DEFAULT_CRAWL_CONFIG.skipRules;
  }

  return [
    ...DEFAULT_CRAWL_CONFIG.skipRules,
    ...normalizeArray(configSkipRules)
  ];
}

function resolveCrawlOptions({ url, cliOptions = {}, config = {} }) {
  const output = cliOptions.output ?? config.output ?? DEFAULT_CRAWL_CONFIG.output;
  const state = cliOptions.state ?? config.state;
  const log = cliOptions.log ?? config.log;

  return {
    url: url ?? config.url,
    output,
    state,
    log,
    requestsPerSecond: cliOptions.requestsPerSecond ?? config.requestsPerSecond ?? DEFAULT_CRAWL_CONFIG.requestsPerSecond,
    pageConcurrency: cliOptions.pageConcurrency ?? config.pageConcurrency ?? DEFAULT_CRAWL_CONFIG.pageConcurrency,
    maxPages: cliOptions.maxPages ?? config.maxPages,
    maxPageRetries: cliOptions.maxPageRetries ?? config.maxPageRetries ?? DEFAULT_CRAWL_CONFIG.maxPageRetries,
    auth: mergeAuth(config, cliOptions),
    skipRules: mergeSkipRules(config.skipRules)
  };
}

module.exports = {
  DEFAULT_CONFIG_FILE,
  DEFAULT_CRAWL_CONFIG,
  DEFAULT_SKIP_RULES,
  findSkipReason,
  loadConfig,
  resolveCrawlOptions
};
