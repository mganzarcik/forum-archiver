const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const path = require('node:path');

const SECRET_KEYS = ['password', 'cookie', 'session', 'sid', 'token'];

function redact(value) {
  if (typeof value === 'string') {
    return value.replace(/(sid|session|token|password|cookie)=([^;&\s]+)/gi, '$1=<redacted>');
  }

  if (Array.isArray(value)) {
    return value.map(redact);
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const lower = key.toLowerCase();
        if (SECRET_KEYS.some((secret) => lower.includes(secret))) {
          return [key, '<redacted>'];
        }
        return [key, redact(item)];
      })
    );
  }

  return value;
}

function createLogger(logFile) {
  let stream = null;
  let ready = null;

  async function writableStream() {
    if (!ready) {
      ready = fsPromises.mkdir(path.dirname(logFile), { recursive: true })
        .then(() => {
          stream = fs.createWriteStream(logFile, { flags: 'a', encoding: 'utf8' });
          return stream;
        });
    }
    return ready;
  }

  async function write(level, message, meta = {}) {
    const target = await writableStream();
    const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${message} ${JSON.stringify(redact(meta))}\n`;
    await new Promise((resolve, reject) => {
      target.write(line, (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  async function close() {
    if (!stream) {
      return;
    }

    const target = stream;
    stream = null;
    ready = null;
    await new Promise((resolve, reject) => {
      target.end((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  return {
    info: (message, meta) => write('info', message, meta),
    warn: (message, meta) => write('warn', message, meta),
    error: (message, meta) => write('error', message, meta),
    close
  };
}

module.exports = { createLogger, redact };
