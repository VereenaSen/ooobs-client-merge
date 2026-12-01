const sources = ['crm', 'erp'];
const sharedMailbox = /^(?:info|office|sales|support|contact|admin|reception|hello|mail|service)(?:[+._-].*)?$/i;

function normalizePhone(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const phone = String(value).trim();
  if (!/^\+?[\d\s().-]+$/.test(phone)) return null;
  if (phone.startsWith('+') && !/^\+7/.test(phone)) return null;
  const digits = phone.replace(/\D/g, '');
  if (/^[1-9]\d{9}$/.test(digits) && !phone.startsWith('+')) return '+7' + digits;
  if (/^[78][1-9]\d{9}$/.test(digits)) return '+7' + digits.slice(1);
  return null;
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254) return null;
  const parts = email.split('@');
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (local.length > 64 || !/^[\p{L}\p{N}!#$%&'*+/=?^_`{|}~-]+(?:\.[\p{L}\p{N}!#$%&'*+/=?^_`{|}~-]+)*$/u.test(local)) {
    return null;
  }
  const labels = domain.split('.');
  const domainLabel = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
  return labels.length >= 2 && labels.every(label => domainLabel.test(label)) ? email : null;
}

function normalizedContacts(values, normalize) {
  return [...new Set((Array.isArray(values) ? values : []).map(normalize).filter(Boolean))];
}

function normalizeRecord(raw, source) {
  const crm = source === 'crm';
  if (crm && String(raw.status).trim().toLowerCase() === 'spam') return null;
  const phones = normalizedContacts(crm ? [raw.phone] : raw.contacts?.phones, normalizePhone);
  const emails = normalizedContacts(crm ? [raw.email] : raw.contacts?.emails, normalizeEmail);
  if (!phones.length && !emails.length) return null;
  const time = Date.parse(crm ? raw.updated_at : raw.changed);
  const amount = crm ? raw.amount : raw.balance;
  return {
    source,
    name: String((crm ? raw.name : raw.full_name) ?? '').trim(),
    time: Number.isFinite(time) ? time : -Infinity,
    amount: amount == null || amount === '' ? 0 : Number(amount),
    contacts: [...phones, ...emails],
  };
}

class Components {
  constructor(size) {
    this.parents = Array.from({ length: size }, (_, index) => index);
    this.sizes = this.parents.map(() => 1);
  }

  find(index) {
    while (this.parents[index] !== index) {
      this.parents[index] = this.parents[this.parents[index]];
      index = this.parents[index];
    }
    return index;
  }

  join(indices) {
    let root = this.find(indices[0]);
    for (const index of indices.slice(1)) {
      let other = this.find(index);
      if (root === other) continue;
      if (this.sizes[root] < this.sizes[other]) [root, other] = [other, root];
      this.parents[other] = root;
      this.sizes[root] += this.sizes[other];
    }
  }
}

function nameKey(name) {
  return name.normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(' ');
}

function estimatedOwners(indices, records, components) {
  const owners = new Components(indices.length);
  const byComponent = new Map();
  const byName = new Map();
  for (const [position, index] of indices.entries()) {
    const component = components.find(index);
    const name = nameKey(records[index].name);
    if (byComponent.has(component)) owners.join([position, byComponent.get(component)]);
    else byComponent.set(component, position);
    if (name && byName.has(name)) owners.join([position, byName.get(name)]);
    else if (name) byName.set(name, position);
  }
  return new Set(indices.map((_, position) => owners.find(position))).size;
}

function identifySharedContacts(records, contactIndex) {
  const components = new Components(records.length);
  const candidates = new Map();
  for (const [contact, indices] of contactIndex) {
    const role = contact.includes('@') && sharedMailbox.test(contact.split('@')[0]);
    const threshold = role ? 2 : 3;
    if (indices.length >= threshold) candidates.set(contact, threshold);
  }

  const weakLinks = [];
  for (const [contact, indices] of contactIndex) {
    if (candidates.has(contact) || indices.length === 1) continue;
    const [left, right] = indices.map(index => records[index]);
    const leftName = nameKey(left.name);
    const rightName = nameKey(right.name);
    const isEmail = contact.includes('@');
    // A second contact type can independently distinguish the two records.
    const otherContacts = record => record.contacts.filter(
      value => value.includes('@') !== isEmail && !candidates.has(value),
    );
    const leftContacts = otherContacts(left);
    const rightContacts = otherContacts(right);
    if (leftName && rightName && leftName !== rightName && leftContacts.length && rightContacts.length &&
        !leftContacts.some(value => rightContacts.includes(value))) {
      weakLinks.push({ contact, indices });
    } else {
      components.join(indices);
    }
  }

  const shared = new Set();
  for (const [contact, threshold] of candidates) {
    if (estimatedOwners(contactIndex.get(contact), records, components) >= threshold) shared.add(contact);
  }

  for (const { contact, indices: [left, right] } of weakLinks) {
    if (components.find(left) === components.find(right)) continue;
    const rightContacts = records[right].contacts;
    // A second shared contact between the same independently identified people
    // must not reintroduce the link removed by the frequent-contact rule.
    if (records[left].contacts.some(value => candidates.has(value) && shared.has(value) && rightContacts.includes(value))) {
      shared.add(contact);
    }
  }
  return shared;
}

function sumAmounts(amounts) {
  if (amounts.some(amount => !Number.isFinite(amount))) throw new Error('Invalid source amount');
  const decimals = amounts.map(amount => {
    const [mantissa, exponent = '0'] = String(amount).split('e');
    const [whole, fraction = ''] = mantissa.split('.');
    return { digits: BigInt(whole + fraction), scale: fraction.length - Number(exponent) };
  });
  const scale = decimals.reduce((highest, amount) => Math.max(highest, amount.scale), 0);
  const sum = decimals.reduce((total, amount) =>
    total + amount.digits * 10n ** BigInt(scale - amount.scale), 0n);
  const result = Number(sum.toString() + 'e-' + scale);
  if (!Number.isFinite(result)) throw new Error('Total amount exceeds numeric range');
  return result;
}

export function mergeClients(crm, erp) {
  const records = [];
  const contactIndex = new Map();
  for (const [source, items] of [['crm', crm], ['erp', erp]]) {
    for (const item of items) {
      const record = normalizeRecord(item, source);
      if (!record) continue;
      const index = records.push(record) - 1;
      for (const contact of record.contacts) {
        if (!contactIndex.has(contact)) contactIndex.set(contact, []);
        contactIndex.get(contact).push(index);
      }
    }
  }

  const shared = identifySharedContacts(records, contactIndex);
  const components = new Components(records.length);
  for (const [contact, indices] of contactIndex) {
    if (!shared.has(contact)) components.join(indices);
  }

  let retained = 0;
  const groups = new Map();
  for (const [index, record] of records.entries()) {
    const contacts = record.contacts.filter(contact => !shared.has(contact));
    if (!contacts.length) continue;
    retained++;
    const root = components.find(index);
    if (!groups.has(root)) {
      groups.set(root, { latest: record, phones: new Set(), emails: new Set(), amounts: [], sources: new Set() });
    }
    const group = groups.get(root);
    if (record.time > group.latest.time) group.latest = record;
    for (const contact of contacts) {
      (contact.includes('@') ? group.emails : group.phones).add(contact);
    }
    group.amounts.push(record.amount);
    group.sources.add(record.source);
  }

  const clients = [...groups.values()].map(group => ({
    name: group.latest.name,
    phones: [...group.phones].sort(),
    emails: [...group.emails].sort(),
    amount: sumAmounts(group.amounts),
    sources: sources.filter(source => group.sources.has(source)),
  }));
  return {
    clients,
    stats: {
      crm_fetched: crm.length,
      erp_fetched: erp.length,
      records_dropped: crm.length + erp.length - retained,
      duplicates_merged: retained - groups.size,
      unique_clients: clients.length,
    },
  };
}

class SourceError extends Error {}

async function fetchSource(source, token, request) {
  const items = [];
  let pages = 1;
  let expectedTotal;
  for (let page = 1; page <= pages; page++) {
    let data;
    try {
      const response = await request('https://test.ooobs.ru/api/v3/' + source + '?page=' + page, {
        headers: { 'X-Auth-Token': token, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new SourceError(source + ' page ' + page + ' returned HTTP ' + response.status);
      data = await response.json();
    } catch (error) {
      if (error instanceof SourceError) throw error;
      throw new SourceError(source + ' page ' + page + ' is unavailable');
    }
    if (data?.page !== page || !Number.isSafeInteger(data.total_pages) || data.total_pages < 0 ||
        !Number.isSafeInteger(data.total) || data.total < 0 ||
        !Array.isArray(data.items) || data.items.some(item => !item || typeof item !== 'object')) {
      throw new SourceError(source + ' returned invalid pagination');
    }
    if (page === 1) {
      pages = data.total_pages;
      expectedTotal = data.total;
    } else if (data.total_pages !== pages || data.total !== expectedTotal) {
      throw new SourceError(source + ' changed during pagination');
    }
    items.push(...data.items);
  }
  if (items.length !== expectedTotal || (pages === 0 && items.length !== 0)) {
    throw new SourceError(source + ' returned a record count different from total');
  }
  return items;
}

export async function loadClients(token, request = globalThis.fetch) {
  const [crm, erp] = await Promise.all(sources.map(source => fetchSource(source, token, request)));
  return mergeClients(crm, erp);
}

function json(payload, status = 200, headers = {}) {
  return Response.json(payload, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', ...headers },
  });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path !== '/' && path !== '/api/clients') return json({ error: 'Not found' }, 404);
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    if (!env.OOOBS_API_TOKEN) return json({ error: 'Source token is missing' }, 503);
    try {
      return json(await loadClients(env.OOOBS_API_TOKEN));
    } catch (error) {
      if (error instanceof SourceError) return json({ error: error.message }, 502);
      return json({ error: 'Failed to merge source records' }, 502);
    }
  },
};
