const fs = require('fs');
const path = require('path');
require('dotenv').config();
const { launchLinkedInBrowser, ensureLoggedIn, sleep } = require('./lib/linkedin-auth');
const { voyagerGet } = require('./lib/voyager-client');
const { waitForSearchResults, extractPeopleFromPage } = require('./lib/people-search');
const {
  parseCompanySlug,
  companyFromVoyagerResponse,
  buildCompanySearchUrl,
  buildCompanySearchQueue,
  splitList,
  resolveGeos,
  addUniqueEmployees,
  writeEmployeesCsv,
  loadEmployeesCsv,
} = require('./lib/company-employees');

const LINKEDIN_EMAIL = process.env.LINKEDIN_EMAIL;
const SEARCH_PLAN_FILE = path.join(__dirname, 'search-plan.json');
const REQUEST_DELAY_MS = Number(process.env.REQUEST_DELAY_MS) || 5000;
const MAX_LINKEDIN_PAGES = 25;
const STATE_VERSION = 1;

function usage() {
  console.log(`Usage: node scrape-company-employees.js <company-url-or-slug> [options]

  --titles <a,b,...>   Split the search by title keyword (works around LinkedIn's per-search cap)
  --geos <id,...>      Split the search by geo ids from search-plan.json
  --company-id <id>    Use this numeric LinkedIn company id instead of looking it up
  --status             Print progress and exit
  --fresh              Reset state and CSV for this company before running

Example:
  node scrape-company-employees.js https://www.linkedin.com/company/flyzipline/`);
}

function parseArgs(argv) {
  const options = { titles: [], geoIds: [], companyId: null, status: false, fresh: false, company: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--titles') {
      options.titles = splitList(argv[++i]);
    } else if (arg === '--geos') {
      options.geoIds = splitList(argv[++i]);
    } else if (arg === '--company-id') {
      options.companyId = String(argv[++i] || '').trim();
    } else if (arg === '--status') {
      options.status = true;
    } else if (arg === '--fresh') {
      options.fresh = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (!arg.startsWith('--') && !options.company) {
      options.company = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function outputPaths(slug) {
  return {
    csv: path.join(__dirname, `company-employees-${slug}.csv`),
    state: path.join(__dirname, `company-employees-${slug}-state.json`),
  };
}

function loadState(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const state = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return state && state.version === STATE_VERSION ? state : null;
}

function saveState(filePath, state) {
  state.updatedAt = new Date().toISOString();
  fs.writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function syncSearches(state, queue) {
  const searches = {};
  for (const item of queue) {
    searches[item.id] = state.searches?.[item.id] || {
      ...item,
      status: 'pending',
      nextPage: 1,
      hitCap: false,
      completedAt: null,
    };
  }
  state.searches = searches;
}

function printStatus(state, queue, employees) {
  const counts = { pending: 0, in_progress: 0, completed: 0, saturated: 0 };
  for (const item of queue) {
    counts[state.searches[item.id].status] += 1;
  }
  console.log(`Company: ${state.companyName || state.companySlug} (id ${state.companyId || 'unresolved'})`);
  console.log(`Searches: ${queue.length} — pending ${counts.pending}, in progress ${counts.in_progress}, completed ${counts.completed}, saturated ${counts.saturated}`);
  console.log(`Employees in CSV: ${employees.length}`);
  for (const item of queue) {
    const search = state.searches[item.id];
    if (search.status === 'saturated') {
      console.log(`  Saturated: ${item.id} — split it further with --titles or --geos`);
    }
  }
}

async function resolveCompany(page, slug) {
  const endpoint = `/organization/companies?q=universalName&universalName=${encodeURIComponent(slug)}`;
  const result = await voyagerGet(page, endpoint);
  if (!result.ok) {
    throw new Error(`Company lookup for "${slug}" failed with HTTP ${result.status}. Pass --company-id if you know it.`);
  }
  const company = companyFromVoyagerResponse(result.body, slug);
  if (!company) {
    throw new Error(`Company lookup for "${slug}" returned no company id. Pass --company-id if you know it.`);
  }
  return company;
}

function isTransientBrowserError(err) {
  const msg = String(err?.message || err || '');
  return /detached frame|navigating frame was detached|target closed|session closed|socket hang up/i.test(
    msg
  );
}

async function replacePage(page) {
  const browser = page.browser();
  const next = await browser.newPage();
  next.setDefaultTimeout(60000);
  try {
    await page.close();
  } catch (err) {
    console.error(err.stack || err.message);
  }
  return next;
}

async function loadCompanySearchPage(page, url) {
  let current = page;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await current.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      return current;
    } catch (err) {
      lastErr = err;
      console.error(err.stack || err.message);
      if (!isTransientBrowserError(err) || attempt === 3) {
        throw err;
      }
      console.log(`    Retry navigation ${attempt}/3…`);
      await sleep(2000);
      current = await replacePage(current);
    }
  }
  throw lastErr;
}

async function runSearch(page, state, search, employees, seen, paths) {
  let pageNumber = search.nextPage || 1;
  let emptyPages = 0;
  let currentPage = page;
  search.status = 'in_progress';
  saveState(paths.state, state);

  const label = [search.title || 'all titles', search.geoLabel || 'all geos'].join(' / ');
  console.log(`Search ${search.id}: ${label} (starting page ${pageNumber})`);

  while (true) {
    const url = buildCompanySearchUrl({
      companyId: state.companyId,
      title: search.title,
      geoUrn: search.geoUrn,
      pageNumber,
    });
    console.log(`  Page ${pageNumber}: ${url}`);

    currentPage = await loadCompanySearchPage(currentPage, url);
    if (currentPage.url().includes('/authwall') || currentPage.url().includes('/checkpoint')) {
      throw new Error(`LinkedIn redirected to ${currentPage.url()} — stopping. Progress is saved.`);
    }
    await waitForSearchResults(currentPage);

    let extracted;
    try {
      extracted = await extractPeopleFromPage(currentPage);
    } catch (err) {
      console.error(err.stack || err.message);
      if (!isTransientBrowserError(err)) {
        throw err;
      }
      console.log('    Retry extract after detached frame…');
      currentPage = await replacePage(currentPage);
      currentPage = await loadCompanySearchPage(currentPage, url);
      await waitForSearchResults(currentPage);
      extracted = await extractPeopleFromPage(currentPage);
    }
    const { rows, error, pagination, noResults, blankResults } = extracted;
    if (error) {
      throw new Error(error);
    }

    const added = addUniqueEmployees(employees, seen, rows, search.id);
    console.log(`    extracted ${rows.length}, added ${added} (${employees.length} total)`);
    writeEmployeesCsv(employees, paths.csv);

    search.nextPage = pageNumber + 1;
    saveState(paths.state, state);

    const reachedEnd =
      noResults ||
      blankResults ||
      (pagination &&
        pagination.hasNext === false &&
        pagination.currentPage === pageNumber &&
        (pagination.lastPageVisible == null || pagination.currentPage >= pagination.lastPageVisible));

    if (reachedEnd) {
      search.status = 'completed';
      break;
    }

    if (pageNumber >= MAX_LINKEDIN_PAGES && rows.length >= 10) {
      search.status = 'saturated';
      search.hitCap = true;
      console.log(`    Hit LinkedIn's ${MAX_LINKEDIN_PAGES}-page cap. Split this search with --titles or --geos to get the rest.`);
      break;
    }

    if (rows.length === 0) {
      emptyPages += 1;
      if (emptyPages >= 2) {
        search.status = 'completed';
        break;
      }
    } else {
      emptyPages = 0;
    }

    pageNumber += 1;
    await sleep(REQUEST_DELAY_MS);
  }

  search.completedAt = new Date().toISOString();
  saveState(paths.state, state);
  return currentPage;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }

  const slug = parseCompanySlug(options.company);
  if (!slug) {
    usage();
    process.exit(1);
  }

  const plan = fs.existsSync(SEARCH_PLAN_FILE)
    ? JSON.parse(fs.readFileSync(SEARCH_PLAN_FILE, 'utf8'))
    : {};
  const queue = buildCompanySearchQueue({
    titles: options.titles,
    geos: resolveGeos(options.geoIds, plan),
  });

  const paths = outputPaths(slug);
  if (options.fresh) {
    for (const filePath of [paths.csv, paths.state]) {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }
    console.log(`Fresh: cleared ${path.basename(paths.csv)} and its state.`);
  }

  const state = loadState(paths.state) || {
    version: STATE_VERSION,
    companySlug: slug,
    companyId: null,
    companyName: '',
    searches: {},
    startedAt: new Date().toISOString(),
  };
  if (options.companyId) {
    state.companyId = options.companyId;
  }
  syncSearches(state, queue);
  saveState(paths.state, state);

  const employees = loadEmployeesCsv(paths.csv);
  const seen = new Set(employees.map((row) => row.profileUrl || row.name));

  if (options.status) {
    printStatus(state, queue, employees);
    return;
  }

  if (!LINKEDIN_EMAIL) {
    console.error('Error: LINKEDIN_EMAIL environment variable is not set.');
    console.error('Copy .env.example to .env and add your LinkedIn email.');
    process.exit(1);
  }

  console.log(
    `Queue: ${queue.length} searches (${options.geoIds[0] || 'all'} first). Existing employees: ${employees.length}`
  );
  const browser = await launchLinkedInBrowser({ headless: process.env.HEADLESS === 'true' });
  try {
    const pages = await browser.pages();
    let page = pages[0] || (await browser.newPage());
    page.setDefaultTimeout(60000);
    await ensureLoggedIn(page, 'https://www.linkedin.com/feed/');

    if (!state.companyId) {
      const company = await resolveCompany(page, slug);
      state.companyId = company.id;
      state.companyName = company.name;
    }
    saveState(paths.state, state);
    console.log(`Company: ${state.companyName || slug} (id ${state.companyId})`);

    for (const item of queue) {
      const search = state.searches[item.id];
      if (['completed', 'saturated'].includes(search.status)) {
        continue;
      }
      page = await runSearch(page, state, search, employees, seen, paths);
      await sleep(REQUEST_DELAY_MS);
    }

    console.log('');
    printStatus(state, queue, employees);
    console.log(`CSV written to: ${paths.csv}`);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
