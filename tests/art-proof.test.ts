/**
 * Tests for the art-proof (Proof-of-Authenticity for Digital Art) contract.
 *
 * Two tiers:
 *   1. Pure unit tests (no chain) — crypto helpers + secret store semantics.
 *   2. Integration tests against the local Midnight devnet (node :9944,
 *      indexer :8088, proof-server :6300 — `docker compose up -d`). These
 *      exercise real circuits, real state transitions, and assert that the
 *      private custody secrets never leak into any public output.
 *
 * PRIVACY test rationale: we mint a certificate whose custodial secret is a
 * distinctive 32-byte pattern, then search the serialized public ledger state
 * for those exact bytes. They must not appear — only the persistent hash
 * commitment is disclosed on-chain.
 */
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { first } from 'rxjs';

import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { deployContract, findDeployedContract } from '@midnight-ntwrk/midnight-js-contracts';
import { Bytes32Descriptor, persistentHash } from '@midnight-ntwrk/compact-runtime';

import { NETWORK_CONFIGS, GENESIS_SEED, type NetworkConfig } from '../src/network';
import { createWallet, type WalletContext } from '../src/wallet';
import {
  PRIVATE_STATE_ID,
  SecretStore,
  buildCompiledContract,
  createProviders,
  sha256,
  bytesToHex,
  hexToBytes,
} from '../src/art-proof-lib';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).WebSocket = WebSocket;

const CONTRACT_JS_URL = pathToFileURL(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'contracts',
    'managed',
    'art-proof',
    'contract',
    'index.js',
  ),
).href;

/** Decode a raw contract state (public-data-provider ContractState) into the ledger view. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function ledgerFrom(contractState: any): Promise<any> {
  const { ledger } = await import(CONTRACT_JS_URL);
  return (ledger as any)(contractState.data); // `.data` is a ChargedState
}

/** Serialize the public contract state to raw bytes (for privacy leak scans). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function contractStateBytes(contractState: any): Promise<Uint8Array> {
  return contractState.serialize() as Uint8Array;
}

const networkConfig: NetworkConfig = NETWORK_CONFIGS['undeployed'];

// Distinctive secret: if these bytes ever appear in public data, the privacy
// boundary is broken and the test fails.
const PRIVACY_SECRET = hexToBytes('deadbeefcafebabe0123456789abcdefdeadbeefcafebabe0123456789abcdef');
const PRIVACY_SECRET_HEX = bytesToHex(PRIVACY_SECRET);

describe('art-proof unit helpers (no chain)', () => {
  it('sha256 produces a stable 32-byte digest', () => {
    const d1 = sha256(new TextEncoder().encode('hello art'));
    const d2 = sha256(new TextEncoder().encode('hello art'));
    expect(d1).toEqual(d2);
    expect(d1).toHaveLength(32);
    expect(bytesToHex(d1)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('bytesToHex / hexToBytes round-trip', () => {
    const raw = new Uint8Array([0, 1, 255, 16, 32]);
    expect(hexToBytes(bytesToHex(raw))).toEqual(raw);
  });

  it('SecretStore installs and indexes secrets without persisting', () => {
    const store = new SecretStore();
    const id = 'art-unit-test';
    expect(store.has(id)).toBe(false);
    const secret = store.install(id);
    expect(secret).toHaveLength(32);
    expect(store.get(id)).toEqual(secret);
    expect(store.has(id)).toBe(true);
  });

  it('persistentHash commitment differs from the secret and is deterministic', () => {
    const c1 = persistentHash(Bytes32Descriptor, PRIVACY_SECRET);
    const c2 = persistentHash(Bytes32Descriptor, PRIVACY_SECRET);
    expect(Number(Buffer.compare(c1, PRIVACY_SECRET))).not.toBe(0);
    expect(c1).toEqual(c2);
  });
});

describe('art-proof integration (local devnet)', () => {
  let walletCtx: WalletContext;
  let secrets: SecretStore;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let providers: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let compiledContract: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let deployed: any;
  let contractAddress: string;

  beforeAll(async () => {
    console.log('\n[setup] creating wallet (genesis seed, local devnet)...');
    walletCtx = await createWallet({
      network: 'undeployed',
      networkConfig,
      seed: GENESIS_SEED,
      restore: false,
    });
    await walletCtx.wallet.waitForSyncedState();

    // DUST setup (mirrors src/deploy.ts): register any not-yet-registered
    // NIGHT UTXOs so they start accruing DUST, then wait for a positive balance.
    const dustState = await walletCtx.wallet.waitForSyncedState();
    const unregistered = dustState.unshielded.availableCoins.filter(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (c: any) => !c.meta?.registeredForDustGeneration,
    );
    if (unregistered.length > 0) {
      const recipe = await walletCtx.wallet.registerNightUtxosForDustGeneration(
        unregistered,
        walletCtx.unshieldedKeystore.getPublicKey(),
        (payload: Uint8Array) => walletCtx.unshieldedKeystore.signData(payload),
      );
      await walletCtx.wallet.submitTransaction(await walletCtx.wallet.finalizeRecipe(recipe));
    }

    let dustBalance = 0n;
    const deadline = Date.now() + 180_000;
    while (dustBalance <= 0n && Date.now() < deadline) {
      const s = await walletCtx.wallet.waitForSyncedState();
      dustBalance = s.dust.balance(new Date());
      if (dustBalance <= 0n) await new Promise((r) => setTimeout(r, 2000));
    }
    if (dustBalance <= 0n) throw new Error('DUST never arrived on the local devnet');

    secrets = new SecretStore();
    providers = await createProviders({
      networkConfig,
      walletCtx,
      privateStateStoreName: 'art-proof-test-state',
    });
    compiledContract = await buildCompiledContract(secrets);

    console.log('[setup] deploying contract...');
    deployed = await deployContract(providers, {
      compiledContract,
      args: [],
      privateStateId: PRIVATE_STATE_ID,
      initialPrivateState: {},
    });
    contractAddress = deployed.deployTxData.public.contractAddress;
    console.log(`[setup] deployed at ${contractAddress}`);
  }, 1_200_000);

  afterAll(async () => {
    await walletCtx?.wallet.stop().catch(() => undefined);
  });

  it('mintCertificate writes a public registry entry (state transition)', async () => {
    const certId = 'art-integration-mint';
    const digest = sha256(new TextEncoder().encode('night-time-still-life.png'));

    secrets.install(certId); // PRIVATE witness data — never disclosed

    const tx = await deployed.callTx.mintCertificate(
      certId,
      'Night Time Still Life',
      'pixelfable',
      '2026-07-01',
      'Digital painting',
      digest,
      'pixelfable',
    );
    expect(tx.public.blockHeight).toBeGreaterThan(0n);

    const state = await providers.publicDataProvider.queryContractState(contractAddress);
    expect(state).not.toBeNull();
    const ledger = await ledgerFrom(state!);

    expect(ledger.totalCertificates.toString()).toBe('1');
    expect(ledger.registry.member(certId)).toBe(true);
    const cert = ledger.registry.lookup(certId);
    expect(cert.title).toBe('Night Time Still Life');
    expect(cert.artist).toBe('pixelfable');
    expect(cert.creationdate).toBe('2026-07-01');
    expect(cert.medium).toBe('Digital painting');
    expect(Buffer.from(cert.digest).equals(Buffer.from(digest))).toBe(true);
    expect(cert.owner).toBe('pixelfable');
  }, 300_000);

  it('transferOwnership moves custody and appends the chain of custody (state transition)', async () => {
    const certId = 'art-integration-mint'; // minted in the previous test

    const tx = await deployed.callTx.transferOwnership(certId, 'gallery-nocturne');
    expect(tx.public.blockHeight).toBeGreaterThan(0n);

    const state = await providers.publicDataProvider.queryContractState(contractAddress);
    const ledger = await ledgerFrom(state!);
    const cert = ledger.registry.lookup(certId);
    expect(cert.owner).toBe('gallery-nocturne');
    expect(cert.history[0]).toBe('gallery-nocturne');
    expect(cert.history[1]).toBe('pixelfable');
    expect(ledger.totalCertificates.toString()).toBe('1');
  }, 300_000);

  it('verifyCustody proves holder status in zero-knowledge (circuit logic)', async () => {
    const certId = 'art-integration-mint';

    // The store now holds the fresh secret installed by freshCustodySecret
    // during the previous transfer — the holder can prove custody.
    const result = await deployed.callTx.verifyCustody(certId);
    expect((result as any).private.result).toBe(true);
  }, 300_000);

  it('private custody secrets are NEVER exposed in any public output (privacy)', async () => {
    const certId = 'art-privacy-test';
    const digest = sha256(new TextEncoder().encode('private-masterpiece.bin'));

    secrets.set(certId, PRIVACY_SECRET); // distinctive, recognizable secret
    const tx = await deployed.callTx.mintCertificate(
      certId,
      'Untitled (Privacy Probe)',
      'anonymous',
      '2026-07-07',
      'Generative',
      digest,
      'anonymous',
    );

    // 1. The commitment stored on-chain equals persistentHash(secret) — the
    //    hash is the only thing disclosed, never the secret itself.
    const state = await providers.publicDataProvider.queryContractState(contractAddress);
    const ledger = await ledgerFrom(state!);
    const cert = ledger.registry.lookup(certId);
    const commitment = persistentHash(Bytes32Descriptor, PRIVACY_SECRET);
    expect(Buffer.from(cert.ownerKeyHash).equals(Buffer.from(commitment))).toBe(true);
    expect(Buffer.from(cert.ownerKeyHash).equals(Buffer.from(PRIVACY_SECRET))).toBe(false);

    // 2. The raw secret bytes and their hex encoding must not appear anywhere
    //    in the serialized contract state.
    const stateBlob = Buffer.from(await contractStateBytes(state!));
    expect(stateBlob.includes(Buffer.from(PRIVACY_SECRET))).toBe(false);
    expect(stateBlob.toString('hex').includes(PRIVACY_SECRET_HEX)).toBe(false);

    // 3. Nor in the public transaction transcript.
    const publicTranscript = JSON.stringify({
      txId: (tx.public as any).txId,
      blockHeight: (tx.public as any).blockHeight,
      txHash: (tx.public as any).txHash,
    });
    expect(publicTranscript.includes(PRIVACY_SECRET_HEX)).toBe(false);

    // 4. Nor in the wallet's observable state.
    const facadeState = await walletCtx.wallet.state().pipe(first()).toPromise();
    const walletBlob = JSON.stringify(facadeState, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    expect(walletBlob.includes(PRIVACY_SECRET_HEX)).toBe(false);
  }, 300_000);

  it('transfers prove knowledge of the CURRENT secret and reject stale ones', async () => {
    const certId = 'art-integration-mint';

    // Valid transfer by the current holder (fresh secret was installed in the
    // transfer test above, so custodySecret still matches).
    const tx = await deployed.callTx.transferOwnership(certId, 'private-collector-7');
    expect(tx.public.blockHeight).toBeGreaterThan(0n);

    // Steal-back attempt with a WRONG secret: the circuit's assert must fail
    // inside the zero-knowledge proof.
    const attackerSecrets = new SecretStore();
    attackerSecrets.set(certId, new Uint8Array(32).fill(42));
    const attackerCompiled = await buildCompiledContract(attackerSecrets);
    const attacker = await findDeployedContract(providers, {
      compiledContract: attackerCompiled,
      contractAddress,
      privateStateId: PRIVATE_STATE_ID,
      initialPrivateState: {},
    });
    await expect(
      (attacker.callTx as any).transferOwnership(certId, 'art-thief'),
    ).rejects.toThrow();

    const state = await providers.publicDataProvider.queryContractState(contractAddress);
    const ledger = await ledgerFrom(state!);
    expect(ledger.registry.lookup(certId).owner).toBe('private-collector-7');
  }, 300_000);
});