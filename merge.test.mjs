import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { loadClients, mergeClients } from './dist/server/index.js';

const crm = [
  { id: 1, name: 'Иван', phone: '8 (999) 123-45-67', amount: 0.1, updated_at: '2026-01-01' },
  { id: 2, name: 'Иван', email: ' IVAN@EXAMPLE.COM ', amount: 0.2, updated_at: '2026-01-02' },
  { id: 3, name: 'Спам', phone: '+79991234567', amount: 1000, status: 'spam' },
  { id: 4, name: 'Пусто', phone: '+19991234567', email: 'broken', amount: 300 },
];
const shared = '88005553535';
const erp = [
  { code: 'a', full_name: 'Иван Иванов', contacts: { phones: ['9991234567', shared], emails: ['ivan@example.com', 'info@example.com'] }, balance: 0.3, changed: '2026-01-03' },
  { code: 'b', full_name: 'Анна', contacts: { phones: ['+79991234568', shared], emails: ['info@example.com'] }, balance: 4 },
  { code: 'c', full_name: 'Ольга', contacts: { phones: [shared], emails: ['olga@example.com'] }, balance: 5 },
  { code: 'd', full_name: 'Контакт компании', contacts: { phones: [shared] }, balance: 100 },
];
const expected = {
  clients: [
    { name: 'Иван Иванов', phones: ['+79991234567'], emails: ['ivan@example.com'], amount: 0.6, sources: ['crm', 'erp'] },
    { name: 'Анна', phones: ['+79991234568'], emails: [], amount: 4, sources: ['erp'] },
    { name: 'Ольга', phones: [], emails: ['olga@example.com'], amount: 5, sources: ['erp'] },
  ],
  stats: { crm_fetched: 4, erp_fetched: 4, records_dropped: 3, duplicates_merged: 2, unique_clients: 3 },
};

test('merges a cross-source chain, removes shared contacts and spam, returns exact stats', () => {
  assert.deepEqual(mergeClients(crm, erp), expected);
  assert.deepEqual(mergeClients(crm, erp), expected);
});

test('a contact shared by three representations of one owner stays personal', () => {
  const records = ['Фёдор Котов', 'котов федор', 'Федор Котов'].map((name, id) => ({
    id, name, phone: '+79992345678', amount: 10,
  }));
  const result = mergeClients(records, []);
  assert.equal(result.clients.length, 1);
  assert.deepEqual(result.clients[0].phones, ['+79992345678']);
  assert.equal(result.stats.duplicates_merged, 2);
});

test('a frequent contact stays personal if separate links already verify one owner', () => {
  const records = ['Иван', 'Ваня', 'Иван Иванов'].map((full_name, code) => ({
    code, full_name, balance: 10, contacts: {
      phones: ['+79992345678'], emails: [['one@example.com'], ['one@example.com', 'two@example.com'], ['two@example.com']][code],
    },
  }));
  const result = mergeClients([], records);
  assert.equal(result.clients.length, 1);
  assert.deepEqual(result.clients[0].phones, ['+79992345678']);
});

test('a second shared number cannot hide the three owners of a company phone', () => {
  const records = ['Анна', 'Борис', 'Вера'].map((full_name, index) => ({
    code: index,
    full_name,
    balance: 100,
    contacts: {
      phones: index < 2 ? ['88005553535', '84951234567'] : ['88005553535'],
      emails: [`person${index}@example.com`],
    },
  }));
  for (const ordered of [records, [...records].reverse()]) {
    const result = mergeClients([], ordered);
    assert.equal(result.stats.unique_clients, 3);
    assert.equal(result.stats.duplicates_merged, 0);
    assert.equal(result.stats.records_dropped, 0);
    assert.ok(result.clients.every(client => client.phones.length === 0 && client.amount === 100));
  }
});

test('a phone still joins two records with different names and emails in the absence of a shared-company signal', () => {
  const records = ['Анна', 'Анна Петрова'].map((name, index) => ({
    name, phone: '89991234567', email: `personal${index}@example.com`, amount: 100,
  }));
  assert.equal(mergeClients(records, []).stats.unique_clients, 1);
});

test('invalid emails do not participate in identity matching or keep a record valid', () => {
  const records = ['a..b@example.com', '.a@example.com', 'a.@example.com', 'a@-example.com', 'a@ex_ample.com']
    .map((email, index) => ({ id: index, name: 'А', email, amount: 100 }));
  const result = mergeClients(records, [{ code: 'a', full_name: 'А', balance: 0, contacts: {
    emails: [' Valid.Name+Tag@Example.com ', 'a..b@example.com'],
  } }]);
  assert.equal(result.stats.records_dropped, 5);
  assert.deepEqual(result.clients[0].emails, ['valid.name+tag@example.com']);
});

test('loads every page with the header on both requests, then merges', async () => {
  const calls = [];
  const result = await loadClients('fixture-token', async (address, options) => {
    assert.equal(options.headers['X-Auth-Token'], 'fixture-token');
    const url = new URL(address);
    assert.equal(url.hostname, 'test.ooobs.ru');
    const source = url.pathname.split('/').pop();
    const items = source === 'crm' ? crm : erp;
    const page = Number(url.searchParams.get('page'));
    calls.push(source + page);
    return Response.json({ page, total_pages: 2, total: items.length, items: items.slice((page - 1) * 2, page * 2) });
  });
  assert.deepEqual(calls.sort(), ['crm1', 'crm2', 'erp1', 'erp2']);
  assert.deepEqual(result, expected);
});

test('rejects incomplete data when a later page fails', async () => {
  await assert.rejects(loadClients('fixture-token', async address => {
    const page = Number(new URL(address).searchParams.get('page'));
    return page === 1
      ? Response.json({ page, total_pages: 2, total: 8, items: crm })
      : new Response(null, { status: 500 });
  }), /page 2 returned HTTP 500/);
});

test('HTTP handler returns the requested schema for a successful empty export', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    page: 1, total_pages: 0, total: 0, items: [],
  }));
  const response = await worker.fetch(new Request('http://localhost/api/clients'), { OOOBS_API_TOKEN: 'fixture-token' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    clients: [],
    stats: { crm_fetched: 0, erp_fetched: 0, records_dropped: 0, duplicates_merged: 0, unique_clients: 0 },
  });
});
