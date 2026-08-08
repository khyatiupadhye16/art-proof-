import './style.css';

type Certificate = {
  certId: string;
  title: string;
  artist: string;
  creationdate: string;
  medium: string;
  digestHex: string;
  owner: string;
  history: string[];
  status: 'is_on_chain' | 'indexed';
};

type ContractInfo = {
  ok: boolean;
  address?: string;
  network?: string;
  totalCertificates?: string;
  error?: string;
};

const pill = document.querySelector<HTMLSpanElement>('#status-pill')!;
const cAddress = document.querySelector<HTMLDListElement>('#c-address')!;
const cTotal = document.querySelector<HTMLElement>('#c-total')!;
const cNetwork = document.querySelector<HTMLElement>('#c-network')!;
const verifyForm = document.querySelector<HTMLFormElement>('#verify-form')!;
const verifyCert = document.querySelector<HTMLInputElement>('#verify-cert')!;
const verifyResult = document.querySelector<HTMLPreElement>('#verify-result')!;
const fileInput = document.querySelector<HTMLInputElement>('#file-input')!;
const verifyDigestResult = document.querySelector<HTMLPreElement>('#verify-digest-result')!;
const certHint = document.querySelector<HTMLParagraphElement>('#indexed-hint')!;
const certTable = document.querySelector<HTMLTableElement>('#cert-table')!;
const tbody = certTable.querySelector<HTMLTableSectionElement>('tbody')!;

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

function setPill(text: string, mode: 'ok' | 'bad' | 'pending'): void {
  pill.textContent = text;
  pill.className = `pill pill-${mode}`;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256File(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return bytesToHex(new Uint8Array(digest));
}

function fmtCert(c: Certificate): string {
  return [
    `certificate id  : ${c.certId}`,
    `title           : ${c.title}`,
    `artist          : ${c.artist}`,
    `created         : ${c.creationdate}`,
    `medium          : ${c.medium}`,
    `owner           : ${c.owner}`,
    `digest (sha256) : ${c.digestHex}`,
    c.history.length ? `history         : ${c.history.join(' -> ')}` : '',
    `chain           : ${c.status === 'is_on_chain' ? 'verified on-chain' : 'indexed locally'}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );
}

async function loadContract(): Promise<void> {
  try {
    const info = await api<ContractInfo>('/contract');
    if (!info.ok) {
      setPill('offline', 'bad');
      cAddress.textContent = info.error ?? '—';
      cTotal.textContent = '—';
      cNetwork.textContent = '—';
      return;
    }
    setPill('connected', 'ok');
    cAddress.textContent = info.address ?? '—';
    cTotal.textContent = info.totalCertificates ?? '—';
    cNetwork.textContent = info.network ?? '—';
  } catch (e) {
    setPill('gateway unreachable', 'bad');
    cAddress.textContent = String(e);
  }
}

async function loadCerts(): Promise<void> {
  try {
    const res = await api<{ ok: boolean; certificates: Certificate[] }>('/certs');
    const certs = res.certificates ?? [];
    if (certs.length === 0) {
      certHint.textContent = 'The registry is empty. Mint the first certificate with the CLI, then reload.';
      certTable.classList.add('hidden');
      return;
    }
    certHint.textContent = `Read straight from the on-chain ledger. ${certs.length} certificate(s) printed.`;
    certTable.classList.remove('hidden');
    tbody.innerHTML = '';
    for (const c of certs) {
      const onchain = c.status === 'is_on_chain';
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${escapeHtml(c.certId)}</td>
        <td>${escapeHtml(c.title)}</td>
        <td>${escapeHtml(c.artist)}</td>
        <td>${escapeHtml(c.owner)}</td>
        <td class="digest" title="${escapeHtml(c.digestHex)}">${escapeHtml(c.digestHex.slice(0, 24))}…</td>
        <td><span class="badge ${onchain ? 'badge-ok' : 'badge-err'}">${onchain ? '✓ on-chain' : 'indexed only'}</span></td>
      `;
      tbody.appendChild(tr);
    }
  } catch (e) {
    certHint.textContent = `Couldn't load indexed certificates: ${String(e)}`;
  }
}

verifyForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const certId = verifyCert.value.trim();
  if (!certId) return;
  verifyResult.classList.remove('hidden');
  verifyResult.textContent = 'looking up…';
  try {
    const res = await api<{ ok: boolean; certificate?: Certificate; error?: string }>(
      `/verify?certId=${encodeURIComponent(certId)}`,
    );
    verifyResult.textContent = res.ok && res.certificate
      ? fmtCert(res.certificate)
      : `No on-chain certificate for "${certId}". ${res.error ?? ''}`;
  } catch (err) {
    verifyResult.textContent = `gateway error: ${String(err)}`;
  }
});

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  verifyDigestResult.classList.remove('hidden');
  verifyDigestResult.textContent = `hashing ${file.name} (${file.size} bytes)…`;
  try {
    const digest = await sha256File(file);
    const res = await api<{ ok: boolean; digest: string; matches: Certificate[]; error?: string }>(
      '/verify-digest',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ digestHex: digest }),
      },
    );
    verifyDigestResult.textContent =
      res.matches && res.matches.length > 0
        ? `Digest ${digest}\n\nMATCH — this file is an authenticated artwork:\n\n${res.matches.map(fmtCert).join('\n\n')}`
        : `Digest ${digest}\n\nNo certificate on this gateway matches this file's SHA-256.`;
  } catch (err) {
    verifyDigestResult.textContent = `error: ${String(err)}`;
  }
});

loadContract();
loadCerts();
setInterval(() => {
  loadContract();
  loadCerts();
}, 20_000);