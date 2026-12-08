// Minimal S3-compatible client (AWS Signature V4, path-style) for backups to Cloudflare R2 / Backblaze B2 / AWS S3 / MinIO. No dependencies.
const crypto = require('crypto');
const sha = d => crypto.createHash('sha256').update(d).digest('hex'), hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

// Returns the headers (incl. Authorization) for one request. `date` is injectable so the algorithm can be checked against AWS's published test vector.
function sign({ method, url, headers = {}, body = '', region, service = 's3', id, secret, date = new Date(), payloadHeader = true }) {
  const u = new URL(url), amz = date.toISOString().replace(/[:-]|\.\d{3}/g, ''), day = amz.slice(0, 8), payload = sha(body);
  const h = { host: u.host, 'x-amz-date': amz, ...(payloadHeader ? { 'x-amz-content-sha256': payload } : {}), ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])) };
  const names = Object.keys(h).sort(), canonHeaders = names.map(k => `${k}:${h[k]}\n`).join(''), signed = names.join(';');
  const canonPath = u.pathname.split('/').map(p => enc(decodeURIComponent(p))).join('/') || '/', query = [...u.searchParams].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1).map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [method, canonPath, query, canonHeaders, signed, payload].join('\n'), scope = `${day}/${region}/${service}/aws4_request`, sts = ['AWS4-HMAC-SHA256', amz, scope, sha(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac('AWS4' + secret, day), region), service), 'aws4_request'), sig = crypto.createHmac('sha256', key).update(sts).digest('hex');
  return { ...h, authorization: `AWS4-HMAC-SHA256 Credential=${id}/${scope}, SignedHeaders=${signed}, Signature=${sig}` };
}

function client({ endpoint, bucket, id, secret, region = 'auto', fetchImpl = fetch, timeoutMs = 60000 }) {
  const base = endpoint.replace(/\/+$/, ''), urlOf = key => `${base}/${enc(bucket)}/${key.split('/').map(enc).join('/')}`;
  async function call(method, key, body = '') {
    const url = urlOf(key), headers = sign({ method, url, body, region, id, secret }); delete headers.host; // fetch sets Host itself
    const r = await fetchImpl(url, { method, headers, body: method === 'PUT' ? body : undefined, signal: AbortSignal.timeout(timeoutMs) });
    return r;
  }
  return {
    async put(key, body) { const r = await call('PUT', key, body); if (!r.ok) throw new Error(`S3 PUT ${key}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`); },
    async list(prefix) { // all objects under a prefix: [{key,size}]
      const out = []; let token = ''; const xmlDecode = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
      do { const url = `${base}/${enc(bucket)}?list-type=2&prefix=${enc(prefix)}${token ? '&continuation-token=' + enc(token) : ''}`, headers = sign({ method: 'GET', url, region, id, secret }); delete headers.host;
        const r = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) }); if (!r.ok) throw new Error(`S3 LIST ${prefix}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`); const x = await r.text();
        for (const m of x.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) { const k = /<Key>([\s\S]*?)<\/Key>/.exec(m[1]), sz = /<Size>(\d+)<\/Size>/.exec(m[1]); if (k) out.push({ key: xmlDecode(k[1]), size: sz ? +sz[1] : 0 }); }
        token = /<IsTruncated>true<\/IsTruncated>/.test(x) ? ((/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(x) || [])[1] || '') : ''; } while (token);
      return out;
    },
    async get(key) { const r = await call('GET', key); if (r.status === 404) return null; if (!r.ok) throw new Error(`S3 GET ${key}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`); return Buffer.from(await r.arrayBuffer()); },
  };
}
module.exports = { sign, client };
