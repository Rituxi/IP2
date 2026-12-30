import { isIP } from 'node:net';
import { jsonResponse } from './response.js';

const HEADER_INFO_LENGTH = 256;
const VECTOR_INDEX_COLS = 256;
const VECTOR_INDEX_SIZE = 8;
const INDEX_SIZE = { 4: 14, 6: 38 };

function addressBytes(ip, version) {
  if (version === 4) return Uint8Array.from(ip.split('.'), Number);

  // The URL parser normalizes embedded IPv4 octets into two hex words.
  const literal = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const [head, tail] = literal.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const bytes = new Uint8Array(16);
  const view = new DataView(bytes.buffer);
  left.forEach((word, i) => view.setUint16(i * 2, parseInt(word, 16)));
  right.forEach((word, i) => view.setUint16((8 - right.length + i) * 2, parseInt(word, 16)));

  // IPv4-mapped IPv6 addresses use the IPv4 database, keeping the input version in the response.
  return literal.startsWith('::ffff:') && right.length === 3 ? bytes.subarray(12) : bytes;
}

function ipv4Compare(ip1, buf, offset) {
  let j = offset + ip1.length - 1;
  for (let i = 0; i < ip1.length; i++, j--) {
    const a = ip1[i] & 0xFF;
    const b = buf[j] & 0xFF;
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return 0;
}

function ipv6Compare(ip1, buf, offset) {
  for (let i = 0; i < ip1.length; i++) {
    const a = ip1[i] & 0xFF;
    const b = buf[offset + i] & 0xFF;
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return 0;
}

function readUint16LE(buf, offset) {
  return (buf[offset] & 0xFF) | ((buf[offset + 1] & 0xFF) << 8);
}

function readUint32LE(buf, offset) {
  return (buf[offset] & 0xFF)
    | ((buf[offset + 1] & 0xFF) << 8)
    | ((buf[offset + 2] & 0xFF) << 16)
    | ((buf[offset + 3] & 0xFF) << 24);
}

function search(cBuffer, ipBytes, version) {
  const compare = version === 4 ? ipv4Compare : ipv6Compare;
  const indexSize = INDEX_SIZE[version];
  const bytes = ipBytes.length;
  const dBytes = bytes << 1;

  let sPtr = 0, ePtr = 0;
  const il0 = ipBytes[0], il1 = ipBytes[1];
  const idx = il0 * VECTOR_INDEX_COLS * VECTOR_INDEX_SIZE + il1 * VECTOR_INDEX_SIZE;
  const viOffset = HEADER_INFO_LENGTH + idx;
  sPtr = readUint32LE(cBuffer, viOffset);
  ePtr = readUint32LE(cBuffer, viOffset + 4);

  if (sPtr === 0 || ePtr === 0) return '';

  let dLen = 0, dPtr = 0, l = 0, h = Math.floor((ePtr - sPtr) / indexSize);
  while (l <= h) {
    const m = (l + h) >> 1;
    const p = sPtr + m * indexSize;
    if (compare(ipBytes, cBuffer, p) < 0) {
      h = m - 1;
    } else if (compare(ipBytes, cBuffer, p + bytes) > 0) {
      l = m + 1;
    } else {
      dLen = readUint16LE(cBuffer, p + dBytes);
      dPtr = readUint32LE(cBuffer, p + dBytes + 2);
      break;
    }
  }

  if (dLen === 0) return '';

  return new TextDecoder().decode(cBuffer.slice(dPtr, dPtr + dLen));
}

function parseRegion(regionStr) {
  if (!regionStr) return null;
  const parts = regionStr.split('|');
  return {
    country: parts[0] || '',
    province: parts[1] || '',
    city: parts[2] || '',
    isp: parts[3] || '',
    code: parts[4] || '',
  };
}

function formatLocation(region) {
  if (!region) return '';
  const isChinese = /[\u4e00-\u9fff]/.test(region.province) || /[\u4e00-\u9fff]/.test(region.city);
  let province = region.province;
  let city = region.city;
  if (isChinese) {
    province = province
      .replace(/^中华人民共和国/, '').replace(/^中国/, '')
      .replace(/壮族自治区$/, '').replace(/维吾尔自治区$/, '')
      .replace(/回族自治区$/, '').replace(/自治区$/, '')
      .replace(/特别行政区$/, '')
      .replace(/省$/, '').replace(/市$/, '').trim();
    city = city.replace(/^中国/, '').replace(/市$/, '').trim();
  }
  const parts = [province, city].filter((part) => part && part !== '0');
  return [...new Set(parts)].join(' ') || (region.country === '0' ? '' : region.country);
}

function validateXdb(bytes, version) {
  const start = readUint32LE(bytes, 8);
  const end = readUint32LE(bytes, 12);
  const indexSize = INDEX_SIZE[version];
  const vectorEnd = HEADER_INFO_LENGTH + VECTOR_INDEX_COLS * VECTOR_INDEX_COLS * VECTOR_INDEX_SIZE;
  if (readUint16LE(bytes, 0) !== 3 || readUint16LE(bytes, 16) !== version || readUint16LE(bytes, 18) !== 4
      || start < vectorEnd || end < start || (end - start) % indexSize !== 0 || end + indexSize !== bytes.length) {
    throw new Error(`Invalid or incomplete IPv${version} xdb`);
  }
}

const databases = { 4: {}, 6: {} };

async function loadDatabase(bucket, version) {
  const db = databases[version];
  if (db.bytes) return db;
  if (!db.loading) {
    db.loading = (async () => {
      const obj = await bucket.get(`ip2region_v${version}.xdb`);
      if (!obj) throw new Error('Missing R2 object');
      const bytes = new Uint8Array(await obj.arrayBuffer());
      validateXdb(bytes, version);
      db.updated = obj.uploaded?.toISOString();
      db.bytes = bytes;
    })().catch((error) => {
      console.error(`Unable to load IPv${version} xdb:`, error.message);
    }).finally(() => { db.loading = null; });
  }
  await db.loading;
  return db;
}

function ipResponse(data, status = 200, cache = 'no-store') {
  return jsonResponse(data, cache, { status });
}

export async function ipStatus(bucket, isHome) {
  const [v4, v6] = await Promise.all([loadDatabase(bucket, 4), loadDatabase(bucket, 6)]);
  const ready = Boolean(v4.bytes && v6.bytes);
  const status = isHome
    ? { 服务: 'ip2region-api', 用法: '/api/lookup?ip=8.8.8.8' }
    : { 状态: ready ? '正常' : '未就绪' };

  return ipResponse({
    ...status,
    IPv4已就绪: Boolean(v4.bytes),
    IPv6已就绪: Boolean(v6.bytes),
    IPv4数据更新时间: v4.updated || '未加载',
    IPv6数据更新时间: v6.updated || '未加载',
  }, isHome || ready ? 200 : 503);
}

export async function lookupIp(request, url, env) {
  const bucket = env.DB_BUCKET;
  const authToken = env.AUTH_TOKEN || '';

  if (authToken) {
    const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
      || url.searchParams.get('token') || '';
    if (token !== authToken) {
      return ipResponse({ 错误: '未授权', 说明: '认证失败，请提供正确的token' }, 401);
    }
  }

  const ip = (url.searchParams.get('ip') || '').trim();
  if (!ip) {
    return ipResponse({
      错误: '缺少IP',
      说明: '请提供 ip 参数，例如 /api/lookup?ip=8.8.8.8',
    }, 400);
  }

  const version = isIP(ip);
  if (!version || ip.includes('%')) {
    return ipResponse({ 错误: '无效IP', 说明: `无效的 IP 地址: ${ip}` }, 400);
  }

  const bytes = addressBytes(ip, version);
  const dbVersion = bytes.length === 4 ? 4 : 6;
  const db = await loadDatabase(bucket, dbVersion);
  if (!db.bytes) {
    return ipResponse({
      错误: '服务不可用',
      说明: `IPv${dbVersion} 数据库未加载`,
    }, 503);
  }

  try {
    const regionStr = search(db.bytes, bytes, dbVersion);
    const region = parseRegion(regionStr);

    return ipResponse({
      ip,
      版本: version,
      国家: region?.country || '',
      省份: region?.province || '',
      城市: region?.city || '',
      运营商: region?.isp || '',
      国家代码: region?.code || '',
      位置: formatLocation(region),
      原始数据: regionStr,
    }, 200, authToken ? 'no-store' : 'public, max-age=3600');
  } catch {
    return ipResponse({ 错误: '查询失败', 说明: 'IP 数据查询异常' }, 500);
  }
}
