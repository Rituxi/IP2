import express from 'express';
import { Header, IPv4, IPv6, loadContentFromFile, newWithBuffer, parseIP, versionFromHeader } from 'ip2region.js';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

export const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

const AUTH_TOKEN = process.env.AUTH_TOKEN || '';

const v4Searcher = loadSearcher(IPv4, process.env.IP2REGION_V4_DB || './data/ip2region_v4.xdb');
const v6Searcher = loadSearcher(IPv6, process.env.IP2REGION_V6_DB || './data/ip2region_v6.xdb');

function loadSearcher(version, dbPath) {
  try {
    const buffer = loadContentFromFile(dbPath);
    const header = new Header(buffer);
    if (versionFromHeader(header) !== version || header.endIndexPtr + version.indexSize !== buffer.length) {
      throw new Error('Wrong or incomplete xdb file');
    }
    return newWithBuffer(version, buffer);
  } catch (e) {
    console.error(`Failed to load ${version.name} xdb:`, e.message);
    return null;
  }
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
      .replace(/^中华人民共和国/, '')
      .replace(/^中国/, '')
      .replace(/壮族自治区$/, '')
      .replace(/维吾尔自治区$/, '')
      .replace(/回族自治区$/, '')
      .replace(/自治区$/, '')
      .replace(/特别行政区$/, '')
      .replace(/省$/, '')
      .replace(/市$/, '')
      .trim();
    city = city.replace(/^中国/, '').replace(/市$/, '').trim();
  }

  const parts = [province, city].filter((part) => part && part !== '0');
  return [...new Set(parts)].join(' ') || (region.country === '0' ? '' : region.country);
}

function checkAuth(req) {
  if (!AUTH_TOKEN) return true;
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.query.token || '';
  return token === AUTH_TOKEN;
}

app.get('/api/lookup', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!checkAuth(req)) {
    return res.status(401).json({ error: 'UNAUTHORIZED' });
  }

  const ip = typeof req.query.ip === 'string' ? req.query.ip.trim() : '';

  if (!ip) {
    return res.status(400).json({ error: 'MISSING_IP', message: '请提供 ip 参数，例如 /api/lookup?ip=8.8.8.8' });
  }

  const version = isIP(ip);
  if (!version || ip.includes('%')) {
    return res.status(400).json({ error: 'INVALID_IP', message: `无效的 IP 地址: ${ip}` });
  }

  try {
    // Canonicalize IPv6 before passing compressed and mixed forms to ip2region.js.
    const literal = version === 6 ? new URL(`http://[${ip}]/`).hostname.slice(1, -1) : ip;
    const bytes = parseIP(literal);
    const mapped = version === 6 && bytes.subarray(0, 12).toString('hex') === '00000000000000000000ffff';
    const searcher = version === 4 || mapped ? v4Searcher : v6Searcher;
    if (!searcher) {
      return res.status(503).json({ error: 'SERVICE_UNAVAILABLE', message: `IPv${mapped ? 4 : version} 查询未初始化` });
    }
    const regionStr = await searcher.search(mapped ? bytes.subarray(12) : bytes);
    const region = parseRegion(regionStr);

    res.json({
      ip,
      version,
      region,
      location: formatLocation(region),
      raw: regionStr,
    });
  } catch {
    res.status(500).json({ error: 'LOOKUP_FAILED', message: 'IP 数据查询异常' });
  }
});

app.get('/api/health', (req, res) => {
  const ready = v4Searcher && v6Searcher;
  res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({
    status: ready ? 'ok' : 'unavailable',
    ipv4: v4Searcher !== null,
    ipv6: v6Searcher !== null,
  });
});

app.get('/', (req, res) => {
  res.json({
    service: 'ip2region-api',
    usage: '/api/lookup?ip=8.8.8.8',
    ipv4: v4Searcher !== null,
    ipv6: v6Searcher !== null,
  });
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`IP2Region API running on http://localhost:${PORT}`);
  });
}
