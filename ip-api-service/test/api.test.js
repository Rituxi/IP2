import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

async function start(t, { wrongDatabase = false } = {}) {
  const data = (v) => fileURLToPath(new URL(`../data/ip2region_v${v}.xdb`, import.meta.url));
  process.env.IP2REGION_V4_DB = data(4);
  process.env.IP2REGION_V6_DB = data(wrongDatabase ? 4 : 6);
  process.env.AUTH_TOKEN = 'test-token';
  const { app } = await import('../server.js?wrongDatabase=' + wrongDatabase);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  return (path) => fetch(`http://127.0.0.1:${server.address().port}/api/${path}`);
}

test('standalone IP lookup handles compressed and mapped addresses with the existing JSON fields', async (t) => {
  const get = await start(t);
  assert.equal((await get('health')).status, 200);
  assert.equal((await get('lookup?ip=8.8.8.8')).status, 401);
  const lookup = (ip) => get('lookup?token=test-token&ip=' + encodeURIComponent(ip));
  assert.equal((await lookup('113.118.113.77foo')).status, 400);
  const plain = await (await lookup('113.118.113.77')).json();
  assert.equal(plain.location, '广东 深圳');
  const mapped = await (await lookup('::ffff:113.118.113.77')).json();
  assert.deepEqual(mapped, { ...plain, ip: '::ffff:113.118.113.77', version: 6 });
  const compressed = await lookup('240e:3b7:3272:d8d0:db09:3:4::');
  assert.equal(compressed.status, 200);
  assert.equal((await compressed.json()).location, '广东 深圳');
  assert.equal((await (await lookup('8.8.8.8')).json()).location, 'California');
});

test('a mismatched database fails readiness without disabling the other address family', async (t) => {
  const get = await start(t, { wrongDatabase: true });
  const health = await get('health');
  assert.equal(health.status, 503);
  assert.deepEqual(await health.json(), { status: 'unavailable', ipv4: true, ipv6: false });
  assert.equal((await get('lookup?token=test-token&ip=2001:4860:4860::8888')).status, 503);
  assert.equal((await get('lookup?token=test-token&ip=8.8.8.8')).status, 200);
});
