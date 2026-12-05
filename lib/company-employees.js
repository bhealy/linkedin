const fs = require('fs');
const { parseCsvRow, escapeCsv } = require('./connections-csv');

const SEARCH_URL_BASE = 'https://www.linkedin.com/search/results/people/';
const CSV_HEADER = ['name', 'title', 'current_role', 'profile_url', 'search_id'];

function parseCompanySlug(input) {
  const text = String(input || '').trim();
  if (!text) {
    return null;
  }

  const urlMatch = text.match(/linkedin\.com\/(?:company|school|showcase)\/([^/?#]+)/i);
  if (urlMatch) {
    return decodeURIComponent(urlMatch[1]).toLowerCase();
  }

  if (/^[a-z0-9][a-z0-9_-]*$/i.test(text)) {
    return text.toLowerCase();
  }

  return null;
}

function trailingNumericId(urn) {
  const match = String(urn || '').match(/:(\d+)$/);
  return match ? match[1] : null;
}

// Response of /voyager/api/organization/companies?q=universalName (normalized JSON).
function companyFromVoyagerResponse(body, slug) {
  const included = Array.isArray(body?.included) ? body.included : [];
  const wanted = String(slug || '').toLowerCase();

  const match = included.find(
    (entity) =>
      String(entity?.universalName || '').toLowerCase() === wanted &&
      trailingNumericId(entity?.entityUrn)
  );
  if (match) {
    return {
      id: trailingNumericId(match.entityUrn),
      name: match.name || '',
      universalName: match.universalName,
    };
  }

  const elements = body?.data?.['*elements'];
  const firstUrn = Array.isArray(elements) ? elements[0] : null;
  const id = trailingNumericId(firstUrn);
  if (!id) {
    return null;
  }
  const entity = included.find((item) => item?.entityUrn === firstUrn);
  return {
    id,
    name: entity?.name || '',
    universalName: entity?.universalName || wanted,
  };
}

function toQuotedTitle(title) {
  const escaped = String(title).trim().replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function buildCompanySearchUrl({ companyId, title, geoUrn, pageNumber }) {
  const params = new URLSearchParams();
  params.set('currentCompany', JSON.stringify([String(companyId)]));
  if (title) {
    params.set('title', toQuotedTitle(title));
  }
  if (geoUrn) {
    params.set('geoUrn', JSON.stringify([String(geoUrn)]));
  }
  params.set('origin', 'FACETED_SEARCH');
  params.set('page', String(pageNumber));
  return `${SEARCH_URL_BASE}?${params.toString()}`;
}

function slugify(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function splitList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function buildCompanySearchQueue({ titles = [], geos = [] } = {}) {
  const titleSlices = titles.length > 0 ? titles : [null];
  const geoSlices = geos.length > 0 ? geos : [null];
  const queue = [];

  // Geo is the outer loop so `--geos us,...` runs every title slice for the
  // US before moving on to the next country.
  for (const geo of geoSlices) {
    for (const title of titleSlices) {
      const parts = [title ? slugify(title) : 'all-titles', geo ? slugify(geo.id) : 'all-geos'];
      queue.push({
        id: parts.join('__'),
        title,
        geoId: geo ? geo.id : null,
        geoLabel: geo ? geo.label : null,
        geoUrn: geo ? geo.geoUrn : null,
      });
    }
  }

  return queue;
}

function resolveGeos(geoIds, plan) {
  if (geoIds.length === 0) {
    return [];
  }
  const available = Array.isArray(plan?.geos) ? plan.geos : [];
  return geoIds.map((id) => {
    const geo = available.find((item) => item.id === id);
    if (!geo) {
      const known = available.map((item) => item.id).join(', ');
      throw new Error(`Unknown geo "${id}". Known geos in search-plan.json: ${known}`);
    }
    return geo;
  });
}

function addUniqueEmployees(target, seen, incoming, searchId) {
  let added = 0;
  for (const person of incoming) {
    const key = person.profileUrl || person.name;
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    target.push({
      name: person.name,
      title: person.title || '',
      currentRole: person.currentRole || '',
      profileUrl: person.profileUrl || '',
      searchId,
    });
    added += 1;
  }
  return added;
}

function writeEmployeesCsv(rows, filePath) {
  const sorted = [...rows].sort((a, b) => a.name.localeCompare(b.name));
  const lines = [
    CSV_HEADER.join(','),
    ...sorted.map((row) =>
      [row.name, row.title, row.currentRole, row.profileUrl, row.searchId]
        .map(escapeCsv)
        .join(',')
    ),
  ];
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

function loadEmployeesCsv(filePath) {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) {
    return [];
  }
  return raw
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, title, currentRole, profileUrl, searchId] = parseCsvRow(line);
      return {
        name: name || '',
        title: title || '',
        currentRole: currentRole || '',
        profileUrl: profileUrl || '',
        searchId: searchId || '',
      };
    })
    .filter((row) => row.name);
}

module.exports = {
  CSV_HEADER,
  parseCompanySlug,
  companyFromVoyagerResponse,
  buildCompanySearchUrl,
  buildCompanySearchQueue,
  splitList,
  resolveGeos,
  addUniqueEmployees,
  writeEmployeesCsv,
  loadEmployeesCsv,
};
