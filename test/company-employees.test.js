const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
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
} = require('../lib/company-employees');

assert.strictEqual(
  parseCompanySlug('https://www.linkedin.com/company/flyzipline/posts/?feedView=all'),
  'flyzipline'
);
assert.strictEqual(parseCompanySlug('linkedin.com/company/FlyZipline'), 'flyzipline');
assert.strictEqual(parseCompanySlug('flyzipline'), 'flyzipline');
assert.strictEqual(parseCompanySlug('https://www.linkedin.com/in/someone/'), null);
assert.strictEqual(parseCompanySlug(''), null);

assert.deepStrictEqual(
  companyFromVoyagerResponse(
    {
      data: { '*elements': ['urn:li:fs_normalized_company:999'] },
      included: [
        { entityUrn: 'urn:li:fs_normalized_company:111', universalName: 'other', name: 'Other' },
        { entityUrn: 'urn:li:fs_normalized_company:999', universalName: 'flyzipline', name: 'Zipline' },
      ],
    },
    'flyzipline'
  ),
  { id: '999', name: 'Zipline', universalName: 'flyzipline' }
);
assert.deepStrictEqual(
  companyFromVoyagerResponse(
    { data: { '*elements': ['urn:li:fs_normalized_company:42'] }, included: [] },
    'acme'
  ),
  { id: '42', name: '', universalName: 'acme' }
);
assert.strictEqual(companyFromVoyagerResponse({ data: { '*elements': [] } }, 'acme'), null);
assert.strictEqual(companyFromVoyagerResponse(null, 'acme'), null);

const allUrl = new URL(buildCompanySearchUrl({ companyId: '999', pageNumber: 3 }));
assert.strictEqual(allUrl.searchParams.get('currentCompany'), '["999"]');
assert.strictEqual(allUrl.searchParams.get('page'), '3');
assert.strictEqual(allUrl.searchParams.get('title'), null);
assert.strictEqual(allUrl.searchParams.get('network'), null);

const slicedUrl = new URL(
  buildCompanySearchUrl({ companyId: 999, title: 'software engineer', geoUrn: '103644278', pageNumber: 1 })
);
assert.strictEqual(slicedUrl.searchParams.get('title'), '"software engineer"');
assert.strictEqual(slicedUrl.searchParams.get('geoUrn'), '["103644278"]');

assert.deepStrictEqual(buildCompanySearchQueue(), [
  { id: 'all-titles__all-geos', title: null, geoId: null, geoLabel: null, geoUrn: null },
]);
const geos = [
  { id: 'us', label: 'United States', geoUrn: '103644278' },
  { id: 'uk', label: 'United Kingdom', geoUrn: '101165590' },
];
const queue = buildCompanySearchQueue({ titles: ['Engineer', 'Operations'], geos });
assert.strictEqual(queue.length, 4);
assert.deepStrictEqual(
  queue.map((item) => item.id),
  ['engineer__us', 'operations__us', 'engineer__uk', 'operations__uk']
);

assert.deepStrictEqual(splitList(' engineer, ops ,,pilot '), ['engineer', 'ops', 'pilot']);
assert.deepStrictEqual(resolveGeos(['uk'], { geos }), [geos[1]]);
assert.deepStrictEqual(resolveGeos([], { geos }), []);
assert.throws(() => resolveGeos(['mars'], { geos }), /Unknown geo "mars"/);

const employees = [];
const seen = new Set();
const added = addUniqueEmployees(
  employees,
  seen,
  [
    { name: 'Ann Lee', title: 'Flight Ops, Zipline', currentRole: '', profileUrl: 'https://www.linkedin.com/in/ann/' },
    { name: 'Ann Lee', title: 'dup', currentRole: '', profileUrl: 'https://www.linkedin.com/in/ann/' },
    { name: 'Bob "B" Ray', title: 'Engineer', currentRole: 'Engineer at Zipline', profileUrl: 'https://www.linkedin.com/in/bob/' },
  ],
  'all-titles__all-geos'
);
assert.strictEqual(added, 2);
assert.strictEqual(employees.length, 2);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'company-employees-'));
const csvPath = path.join(tmpDir, 'out.csv');
writeEmployeesCsv(employees, csvPath);
assert.strictEqual(
  fs.readFileSync(csvPath, 'utf8').split('\n')[0],
  'name,title,current_role,profile_url,search_id'
);
assert.deepStrictEqual(loadEmployeesCsv(csvPath), employees);
assert.deepStrictEqual(loadEmployeesCsv(path.join(tmpDir, 'missing.csv')), []);
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log('company-employees tests passed');
