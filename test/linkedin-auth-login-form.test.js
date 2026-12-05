const assert = require('assert');
const {
  forgetRememberedMember,
  alreadySignedInAfterLoginNav,
  hasLinkedInSession,
  openLoginForm,
} = require('../lib/linkedin-auth');

function fakePage(cookies, url = 'https://www.linkedin.com/login') {
  const jar = [...cookies];
  const deleted = [];
  let currentUrl = url;
  return {
    jar,
    deleted,
    url: () => currentUrl,
    setUrl: (next) => {
      currentUrl = next;
    },
    cookies: async () => jar.filter((cookie) => cookie.name),
    browser: () => ({
      cookies: async () => jar,
      deleteCookie: async (...removed) => {
        deleted.push(...removed);
      },
    }),
    goto: async (nextUrl) => {
      currentUrl = nextUrl;
    },
    $$: async () => [],
  };
}

async function run() {
  let page = fakePage([
    { name: 'bcookie', domain: '.linkedin.com' },
    { name: 'lidc', domain: '.linkedin.com' },
  ]);
  assert.strictEqual(await forgetRememberedMember(page), false);
  assert.strictEqual(page.deleted.length, 0);

  page = fakePage([
    { name: 'bcookie', domain: '.linkedin.com' },
    { name: 'li_rm', domain: '.www.linkedin.com' },
    { name: 'bscookie', domain: '.www.linkedin.com' },
  ]);
  assert.strictEqual(await forgetRememberedMember(page), true);
  assert.deepStrictEqual(page.deleted, [
    { name: 'li_rm', domain: '.www.linkedin.com' },
  ]);

  assert.strictEqual(
    alreadySignedInAfterLoginNav(
      fakePage([], 'https://www.linkedin.com/feed/')
    ),
    true
  );
  assert.strictEqual(
    alreadySignedInAfterLoginNav(
      fakePage([], 'https://www.linkedin.com/login')
    ),
    false
  );

  page = fakePage([], 'https://www.linkedin.com/feed/');
  assert.strictEqual(await hasLinkedInSession(page), false);
  page.jar.push({ name: 'li_at', value: 'test-session', domain: '.www.linkedin.com' });
  assert.strictEqual(await hasLinkedInSession(page), true);

  // /login redirected to /feed — openLoginForm must not hunt for email.
  page = fakePage(
    [{ name: 'li_at', value: 'test-session', domain: '.www.linkedin.com' }],
    'https://www.linkedin.com/login'
  );
  const originalGoto = page.goto;
  page.goto = async () => {
    page.setUrl('https://www.linkedin.com/feed/');
  };
  assert.strictEqual(await openLoginForm(page), null);
  page.goto = originalGoto;

  console.log('linkedin-auth login form tests passed');
}

run().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
