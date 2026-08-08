/**
 * art-proof gateway — a tiny Node HTTP server that pairs the read-only
 * frontend with the Midnight chain.
 *
 *   - Reads the deployed contract address from ../.midnight-state.json
 *   - Decodes the on-chain ledger via the compiled contract
 *   - Enumerates every certificate in the ledger's public Registry (the
 *     compact runtime's registry model IS iterable) so the explorer can list
 *     all of them and verify file digests on-chain.
 *   - Serves the frontend build from ../frontend/dist when present.
 *
 * Run with:  npm run api   (npx tsx frontend/server.ts)
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';

import { loadState, getDeployment, NETWORK_CONFIGS } from '../src/network';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FRONTEND_DIST = path.join(ROOT, 'frontend', 'dist');
const PORT = Number(process.env.ART_PROOF_API_PORT ?? 4173);

// ─── Deployment resolution ────────────────────────────────────────────────────

function resolveDeployment(): { network: string; address: string } | null {
  const state = loadState();
  if (state) {
    for (const [net, dep] of Object.entries(state.deployments ?? {})) {
      if (dep && 'address' in dep) {
        return { network: net, address: (dep as { address: string }).address };
      }
    }
  }
  for (const net of Object.keys(NETWORK_CONFIGS)) {
    const dep = getDeployment(net as never);
    if (dep) return { network: net, address: dep.address };
  }
  return null;
}

// ─── Contract state + certificate decoding ────────────────────────────────────

type LedgerRegistry = {
  member: (id: string) => boolean;
  lookup: (id: string) => CertificateRecord;
  [Symbol.iterator](): Iterator<[string, CertificateRecord]>;
};

type LedgerView = {
  totalCertificates: { toString: () => string };
  registry: LedgerRegistry;
};

type CertificateRecord = {
  id: string;
  title: string;
  artist: string;
  creationdate: string;
  medium: string;
  digest: Uint8Array;
  owner: string;
  ownerKeyHash: Uint8Array;
  history: string[];
};

type CertificateView = {
  certId: string;
  title: string;
  artist: string;
  creationdate: string;
  medium: string;
  digestHex: string;
  owner: string;
  ownerKeyHashHex: string;
  history: string[];
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let ledgerFn: ((stateData: unknown) => LedgerView) | null = null;

async function getLedgerFn() {
  if (!ledgerFn) {
    const mod = await import(pathToFileURL(path.join(ROOT, 'contracts', 'managed', 'art-proof', 'contract', 'index.js')).href);
    ledgerFn = mod.ledger as (stateData: unknown) => LedgerView;
  }
  return ledgerFn;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function toCertView(id: string, rec: CertificateRecord): CertificateView {
  return {
    certId: rec.id ?? id,
    title: rec.title,
    artist: rec.artist,
    creationdate: rec.creationdate,
    medium: rec.medium,
    digestHex: hex(rec.digest),
    owner: rec.owner,
    ownerKeyHashHex: hex(rec.ownerKeyHash),
    history: Array.from(rec.history ?? []),
  };
}

async function fetchChainCert(
  dep: { network: string; address: string },
  certId: string,
): Promise<CertificateView | null> {
  const ledger = await decodeLedger(dep);
  if (!ledger) return null;
  if (!ledger.registry.member(certId)) return null;
  return toCertView(certId, ledger.registry.lookup(certId));
}

/** Fetch the decoded on-chain ledger (null when the indexer has no state). */
async function decodeLedger(dep: { network: string; address: string }): Promise<LedgerView | null> {
  const cfg = NETWORK_CONFIGS[dep.network as keyof typeof NETWORK_CONFIGS] as { indexer: string; indexerWS: string };
  const pdp = indexerPublicDataProvider(cfg.indexer, cfg.indexerWS);
  const state = await pdp.queryContractState(dep.address as never);
  if (!state) return null;
  const ledger = await getLedgerFn();
  return ledger(state.data);
}

/** Enumerate every certificate currently in the on-chain registry. */
async function enumerateChainCert(dep: { network: string; address: string }, limit = 200): Promise<CertificateView[]> {
  const ledger = await decodeLedger(dep);
  if (!ledger) return [];
  const out: CertificateView[] = [];
  const entries = [...ledger.registry] as Array<[string, CertificateRecord]>;
  for (const [id, cert] of entries) {
    out.push(toCertView(id, cert));
    if (out.length >= limit) break;
  }
  return out;
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.txt': 'text/plain',
};

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res: http.ServerResponse, url: URL): boolean {
  if (!fs.existsSync(FRONTEND_DIST)) return false;
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.normalize(path.join(FRONTEND_DIST, rel));
  if (!file.startsWith(FRONTEND_DIST) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  const ext = path.extname(file) || '.html';
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
  res.end(fs.readFileSync(file));
  return true;
}

// ─── Routes ───────────────────────────────────────────────────────────────────

async function handleContract() {
  const dep = resolveDeployment();
  if (!dep) return { ok: false as const, error: 'No deployment recorded. Run `npm run deploy` first.' };
  try {
    const cfg = NETWORK_CONFIGS[dep.network as keyof typeof NETWORK_CONFIGS] as { indexer: string; indexerWS: string };
    const pdp = indexerPublicDataProvider(cfg.indexer, cfg.indexerWS);
    const state = await pdp.queryContractState(dep.address as never);
    if (!state) return { ok: false as const, error: 'Contract state not found on indexer.', address: dep.address, network: dep.network };
    const ledger = await getLedgerFn();
    const l = ledger(state.data);
    return { ok: true as const, address: dep.address, network: dep.network, totalCertificates: l.totalCertificates.toString() };
  } catch (e) {
    return { ok: false as const, error: String(e), address: dep.address, network: dep.network };
  }
}

async function handleVerify(certId: string) {
  const dep = resolveDeployment();
  if (!dep) return { ok: false as const, error: 'No deployment recorded.' };
  if (!certId) return { ok: false as const, error: 'Missing ?certId=.' };
  try {
    const cert = await fetchChainCert(dep, certId);
    return cert ? { ok: true as const, certificate: cert } : { ok: false as const, error: `certificate "${certId}" not found on-chain.` };
  } catch (e) {
    return { ok: false as const, error: String(e) };
  }
}

async function handleVerifyDigest(digestHex: string) {
  const dep = resolveDeployment();
  if (!dep) return { ok: false as const, error: 'No deployment recorded.' };
  const all = await enumerateChainCert(dep);
  const matches = all.filter(
    (c) => c.digestHex === digestHex,
  );
  return { ok: true as const, digest: digestHex, matches };
}

async function handleCerts() {
  const dep = resolveDeployment();
  if (!dep) return { ok: false as const, error: 'No deployment recorded.', certificates: [] };
  const certificates = (await enumerateChainCert(dep)).map((c) => ({
    ...c,
    status: 'is_on_chain' as const,
  }));
  return { ok: true as const, certificates };
}

// ─── Server ───────────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const method = req.method ?? 'GET';

  try {
    if (url.pathname === '/api/health') {
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/contract') {
      return send(res, 200, await handleContract());
    }
    if (url.pathname === '/api/verify' && method === 'GET') {
      return send(res, 200, await handleVerify(url.searchParams.get('certId') ?? ''));
    }
    if (url.pathname === '/api/verify-digest' && method === 'POST') {
      const body = await readBody(req);
      const digest = String(body.digestHex ?? '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(digest)) return send(res, 200, { ok: false, error: 'digest must be 64 hex chars.' });
      return send(res, 200, await handleVerifyDigest(digest));
    }
    if (url.pathname === '/api/certs') {
      return send(res, 200, await handleCerts());
    }
    if (url.pathname.startsWith('/api/')) {
      return send(res, 404, { ok: false, error: `unknown api route ${url.pathname}` });
    }
  } catch (e) {
    return send(res, 500, { ok: false, error: String(e) });
  }

  if (serveStatic(res, url)) return;
  send(res, 404, { ok: false, error: 'no frontend build — run `npm --prefix frontend run build` first' });
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`art-proof gateway listening on http://127.0.0.1:${PORT}`);
  const dep = resolveDeployment();
  // eslint-disable-next-line no-console
  console.log(dep ? `tracking contract ${dep.address} (${dep.network})` : 'no deployment found — run `npm run deploy` first');
});