import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { lookupIp } from '../src/ip-lookup.js';

// Exercise the Worker reader against both files before either can be uploaded.
const folder = process.argv[2] ?? 'data';
const DB_BUCKET = {
  async get(key) {
    return { arrayBuffer: () => readFile(join(folder, key)) };
  },
};

for (const ip of ['8.8.8.8', '2001:4860:4860::8888']) {
  const url = new URL('https://example.test/api/lookup');
  url.searchParams.set('ip', ip);
  const response = await lookupIp(new Request(url), url, { DB_BUCKET });
  const result = await response.json();
  if (!response.ok || !result.原始数据 || !result.国家 || result.国家 === '0') {
    throw new Error(`Invalid ip2region data for ${ip}`);
  }
  console.log(`IPv${result.版本} xdb OK`);
}
