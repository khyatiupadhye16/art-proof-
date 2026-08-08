/**
 * art-proof shared contract glue.
 *
 * Loads the compiled `art-proof` contract, wires its PRIVATE witnesses
 * (custody secrets), and exposes high-level helpers for minting, transferring
 * and verifying custody of digital-art authenticity certificates.
 *
 * PRIVACY NOTE: custody secrets live ONLY in `SecretStore` (an in-memory map
 * held by the calling process). They are generated at runtime, passed into the
 * proof circuit as witness data, and dropped — they are never persisted, never
 * logged and never sent anywhere. Only `persistentHash` commitments reach the
 * ledger, by explicit `disclose()` in the Compact contract.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { webcrypto } from 'node:crypto';

import { CompiledContract } from '@midnight-ntwrk/midnight-js-protocol/compact-js';
import type { NetworkConfig } from './network';
import type { WalletContext } from './wallet';

export const ART_PROOF_CONTRACT_NAME = 'art-proof';
export const PRIVATE_STATE_ID = 'artProofPrivateState';
export const HISTORY_DEPTH = 8;

// ─── Crypto helpers ───────────────────────────────────────────────────────────

/** SHA-256 digest of arbitrary bytes (this is what gets anchored on-chain). */
export function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(data).digest());
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) throw new Error('hex string must have even length');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Cryptographically secure random 32-byte secret. */
export function newCustodySecret(): Uint8Array {
  if (typeof webcrypto !== 'undefined' && typeof webcrypto.getRandomValues === 'function') {
    return webcrypto.getRandomValues(new Uint8Array(32));
  }
  return randomBytes(32);
}

// ─── Private secret store ─────────────────────────────────────────────────────

/**
 * In-memory store for custody secrets, keyed by certificate id.
 *
 * The values here are the PRIVATE witnesses. They are held only for the
 * lifetime of the process (mint/transfer/verify) and are never persisted.
 */
export class SecretStore {
  private readonly secrets = new Map<string, Uint8Array>();

  set(certId: string, secret: Uint8Array): void {
    this.secrets.set(certId, secret);
  }

  get(certId: string): Uint8Array | undefined {
    return this.secrets.get(certId);
  }

  delete(certId: string): void {
    this.secrets.delete(certId);
  }

  has(certId: string): boolean {
    return this.secrets.has(certId);
  }

  /** Installs a freshly generated secret for `certId` and returns it. */
  install(certId: string): Uint8Array {
    const secret = newCustodySecret();
    this.set(certId, secret);
    return secret;
  }
}

// ─── Compiled contract loading ────────────────────────────────────────────────

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function zkConfigPath(): string {
  return path.resolve(__dirname, '..', 'contracts', 'managed', ART_PROOF_CONTRACT_NAME);
}

export function assertCompiled(): void {
  const contractPath = path.join(zkConfigPath(), 'contract', 'index.js');
  if (!fs.existsSync(contractPath)) {
    throw new Error('Contract not compiled — run `npm run compile` first.');
  }
}

/**
 * Builds the compiled contract binding with the PRIVATE witness
 * implementations wired in.
 *
 * - `custodySecret`      → returns the CURRENT holder's secret (from the store)
 * - `freshCustodySecret` → mints a NEW random secret for the incoming holder
 *
 * Both are used inside the zero-knowledge circuits and never disclosed.
 */
export async function buildCompiledContract(
  secrets: SecretStore,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  assertCompiled();
  const { Contract } = await import(pathToFileURL(path.join(zkConfigPath(), 'contract', 'index.js')).href);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const witnesses: any = {
    // PRIVATE: returns the current custodial secret (proved, never revealed)
    custodySecret: (_context: unknown, certId: string) => {
      const secret = secrets.get(certId);
      if (!secret) {
        throw new Error(`No custody secret for certificate "${certId}". ` +
          'Did you mint it in this session, or are you the current custodian?');
      }
      return [{}, secret] as const;
    },
    // PRIVATE: creates the incoming holder's new secret (only its hash is disclosed)
    freshCustodySecret: (_context: unknown, certId: string) => {
      return [{}, secrets.install(certId)] as const;
    },
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (CompiledContract.make(ART_PROOF_CONTRACT_NAME, Contract as any) as any).pipe(
    (CompiledContract.withWitnesses as any)(witnesses),
    (CompiledContract.withCompiledFileAssets as any)(zkConfigPath()),
  );
}

// ─── Providers ────────────────────────────────────────────────────────────────

export interface ProviderDeps {
  networkConfig: NetworkConfig;
  walletCtx: WalletContext;
  privateStateStoreName?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function createProviders(deps: ProviderDeps): Promise<any> {
  const { httpClientProofProvider } = await import('@midnight-ntwrk/midnight-js-http-client-proof-provider');
  const { indexerPublicDataProvider } = await import('@midnight-ntwrk/midnight-js-indexer-public-data-provider');
  const { levelPrivateStateProvider } = await import('@midnight-ntwrk/midnight-js-level-private-state-provider');
  const { NodeZkConfigProvider } = await import('@midnight-ntwrk/midnight-js-node-zk-config-provider');

  const privateStatePassword =
    process.env.PRIVATE_STATE_PASSWORD?.trim() || 'Local-Devnet-Development-Placeholder-1';

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const walletProvider: any = {
    getCoinPublicKey: () => deps.walletCtx.shieldedSecretKeys.coinPublicKey,
    getEncryptionPublicKey: () => deps.walletCtx.shieldedSecretKeys.encryptionPublicKey,
    balanceTx: async (tx: any, ttl?: Date) => {
      const recipe = await deps.walletCtx.wallet.balanceUnboundTransaction(
        tx,
        { shieldedSecretKeys: deps.walletCtx.shieldedSecretKeys, dustSecretKey: deps.walletCtx.dustSecretKey },
        { ttl: ttl ?? new Date(Date.now() + 30 * 60 * 1000) },
      );
      return deps.walletCtx.wallet.finalizeRecipe(recipe as any);
    },
    submitTx: (tx: any) => deps.walletCtx.wallet.submitTransaction(tx),
  };

  const zkConfigProvider = new NodeZkConfigProvider(zkConfigPath());
  const accountId = deps.walletCtx.unshieldedKeystore.getBech32Address().toString();

  return {
    privateStateProvider: levelPrivateStateProvider({
      privateStateStoreName: deps.privateStateStoreName ?? 'art-proof-state',
      accountId,
      privateStoragePasswordProvider: () => privateStatePassword,
    }),
    publicDataProvider: indexerPublicDataProvider(deps.networkConfig.indexer, deps.networkConfig.indexerWS),
    zkConfigProvider,
    proofProvider: httpClientProofProvider(deps.networkConfig.proofServer, zkConfigProvider),
    walletProvider,
    midnightProvider: walletProvider,
  };
}
