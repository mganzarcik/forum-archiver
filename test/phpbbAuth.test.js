const test = require('node:test');
const assert = require('node:assert/strict');
const {
  findLoginForm,
  looksLoggedIn,
  parseSessionId,
  resolveLoginUrl
} = require('../src/auth/phpbb');

test('resolves phpBB login URL next to the scraped page', () => {
  assert.equal(
    resolveLoginUrl('https://forum.example.test/forum/index.php'),
    'https://forum.example.test/forum/ucp.php?mode=login'
  );
  assert.equal(
    resolveLoginUrl('https://forum.example.test/forum/'),
    'https://forum.example.test/forum/ucp.php?mode=login'
  );
});

test('finds phpBB login form action and hidden fields', () => {
  const form = findLoginForm(`
    <form method="post" action="./ucp.php?mode=login&amp;sid=form-session">
      <input type="hidden" name="redirect" value="./index.php">
      <input type="hidden" name="creation_time" value="123">
      <input type="text" name="username">
      <input type="password" name="password">
      <input type="submit" name="login" value="Prihlásenie">
    </form>
  `);

  assert.equal(form.method, 'post');
  assert.equal(form.action, './ucp.php?mode=login&sid=form-session');
  assert.equal(form.fields.get('redirect'), './index.php');
  assert.equal(form.fields.get('creation_time'), '123');
  assert.equal(form.fields.get('login'), 'Prihlásenie');
});

test('detects failed and successful login responses', () => {
  assert.equal(looksLoggedIn('<input type="password" name="password">', 'alice'), false);
  assert.equal(looksLoggedIn('<p>You have specified an incorrect password.</p>', 'alice'), false);
  assert.equal(looksLoggedIn('<html>alice <a href="./ucp.php?mode=logout">Logout</a></html>', 'alice'), true);
});

test('parses session id cookie assignment or value-only mode', () => {
  assert.deepEqual(parseSessionId('phpbb3_abc_sid=secret', undefined), {
    name: 'phpbb3_abc_sid',
    value: 'secret'
  });
  assert.deepEqual(parseSessionId('secret', 'custom_sid'), {
    name: 'custom_sid',
    value: 'secret'
  });
  assert.deepEqual(parseSessionId('secret', undefined), {
    name: 'phpbb3_sid',
    value: 'secret'
  });
});
