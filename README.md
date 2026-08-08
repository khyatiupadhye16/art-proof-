# art-proof · Proof-of-Authenticity for Digital Art

A Midnight Network dApp that mints **privacy-preserving authenticity certificates**
for digital artworks. Each artwork is anchored by its SHA-256 digest, custody is
proved in **zero-knowledge** (the custodial secret never leaves the proof), and a
public chain-of-custody makes every transfer auditable — without ever revealing
the secrets behind the custody claims.

> Built with the Midnight rapid-sdk stack (Compact 0.16 / midnight-js 4.1).

## What the contract does

| Circuit | Public (on-chain) | Private (inside the ZK proof, never disclosed) |
|---|---|---|
| `mintCertificate` | Certificate metadata, artwork digest, holder pseudonym, commitment `ownerKeyHash` | The fresh custodial secret (only its `persistentHash` is disclosed) |
| `transferOwnership` | New holder pseudonym, new `ownerKeyHash`, appended chain-of-custody | Current secret (proved = `persistentHash(secret) == ownerKeyHash`) and the new secret |
| `verifyCustody` | A single Boolean | The custodial secret itself |

An on-chain observer can verify *that a certificate exists, which file digest it
anchors, and who claims to hold it* — but can never learn the secrets that
actually prove custody. Artwork files are never uploaded; only their SHA-256
digests are notarized.

## Repository layout

```
contracts/art-proof.compact      Smart contract (Compact)
contracts/managed/art-proof/     Compiled contract + circuit keys
src/network.ts                   Network config, wallet/seed + deployment state
src/wallet.ts                    Wallet facade (shielded / unshielded / DUST)
src/art-proof-lib.ts             Providers, witnesses, crypto helpers
src/deploy.ts                    Non-interactive deployment script
src/cli.ts                       Interactive CLI (mint / list / transfer / verify)
src/setup.ts                     One-shot environment check
scripts/mint-demo.ts             Non-interactive demo mint
frontend/                        Read-only explorer + verify UI (Vite) + gateway
tests/art-proof.test.ts          Unit + on-chain integration tests
```

## Requirements

- Node.js ≥ 22
- Docker (for the local Midnight devnet: node, indexer, proof-server)

## Quick start

```bash
# 1. Start the local devnet (Midnight node + indexer + proof server)
npm run proof-server:start          # docker compose up -d

# 2. Install dependencies
npm install
npm --prefix frontend install

# 3. Compile the contract
npm run compile

# 4. Run the test suite (unit + real on-chain integration against the devnet)
npm test

# 5. Deploy the contract (records the address in .midnight-state.json)
npm run deploy

# 6. Mint a demo certificate
npm run mint-demo
```

## Using the CLI

```bash
npm run cli
```

Menu:
1. **Mint an authenticity certificate** — hashes a local artwork file, stores a
   fresh custody secret (in-memory only), proves it in zero-knowledge and writes
   the public certificate.
2. **List all certificates** — reads the on-chain registry via the indexer.
3. **Transfer ownership** — proves knowledge of the current custody secret, then
   rotates it to a fresh secret whose commitment goes on-chain.
4. **Verify custody** — proves you are the current holder **without revealing
   your secret**; only the Boolean crosses the disclosure boundary.
5. **Check wallet balance** — tNight / DUST balances.

The CLI is fully non-interactive friendly for CI (`printf '1\n…\n' | npm run cli`).

## Running the frontend explorer

```bash
npm run frontend:build              # build the Vite app
npm run api                         # gateway: http://127.0.0.1:4173
```

The gateway (`frontend/server.ts`) reads the deployment from
`.midnight-state.json`, decodes the on-chain ledger via the compiled contract
and exposes a tiny REST API consumed by the frontend:

- `GET /api/contract` — address, network, total certificates
- `GET /api/certs` — **every certificate in the on-chain registry**
- `GET /api/verify?certId=…` — on-chain lookup of one certificate
- `POST /api/verify-digest` — match a file's SHA-256 against all certificates

The frontend computes the SHA-256 of a local artwork file **in the browser**
(`crypto.subtle`) and asks the gateway whether that digest is notarized — the
file itself is never uploaded anywhere.

For development, `npm --prefix frontend run dev` (Vite on :5173) proxies `/api`
to the gateway.

## Tests

`tests/art-proof.test.ts` — 9 tests:

- **Unit (no chain):** sha256 stability, hex round-trips, secret-store semantics,
  and that the persistent-hash commitment differs from the secret.
- **On-chain (local devnet, real proofs):**
  1. `mintCertificate` writes a public registry entry
  2. `transferOwnership` moves custody and appends the chain of custody
  3. `verifyCustody` proves holder status in zero-knowledge
  4. **Privacy:** a certificate is minted with a distinctive 32-byte secret and
     the suite scans the serialized contract state, the wallet state and the
     public transaction transcript for those exact bytes. They must never
     appear — only `persistentHash(secret)` does.
  5. **Stale-holder rejection:** transferring with a wrong (non-current) secret
     fails inside the circuit, and the on-chain owner is unchanged.

## Security notes

- Custody secrets live **only in process memory** (`SecretStore` in
  `src/art-proof-lib.ts`). Nothing derived from them is persisted; only the
  `persistentHash` commitment reaches the ledger.
- The wallet seed is generated on first run and displayed once — **back it up**;
  it is stored in `.midnight-state.json` (chmod 0600 on Unix) and never
  committed to git (see `.gitignore`).
- The deployed `ownerKeyHash` commitment is only as strong as the entropy source
  used by `crypto.randomBytes`; treat custody secrets like passwords.
- The `history` vector is bounded (8 slots) and holds public pseudonyms, by
  design. Pseudonyms are *not* anonymity in the cryptographic sense — treat them
  accordingly.

## Troubleshooting

- **`expected instance of StateValue` on calls right after deploy** — a known
  WASM class-identity clash between two copies of
  `@midnight-ntwrk/onchain-runtime-v3` in the dependency tree. This repo pins a
  single version via `overrides` in `package.json`; do not remove it.
- **`DUST never arrived`** — the wallet needs NIGHT UTXOs to register for DUST
  generation; on a freshly reset devnet the deploy script registers them
  automatically and waits. Give it up to ~3 minutes.
- **Proof server unreachable** — ensure `docker compose up -d` is running and
  `curl http://localhost:6300/` responds.

## Roadmap / ideas

- Browser wallet integration (mint/transfer straight from the explorer).
- Expiration or provenance graph across certificates.
- Multi-artist registry with per-artist authority keys.
