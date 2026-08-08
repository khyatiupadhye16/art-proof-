/**
 * Non-interactive helper: mint a demo certificate on the currently deployed
 * contract (as recorded in .midnight-state.json).
 *
 * Usage: npx tsx scripts/mint-demo.ts [--network <net>] [certId] [file]
 *   certId — optional (default art-<hex>)
 *   file   — path to hash (default data/sample-artwork/neon-dreams.txt)
 */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import { findDeployedContract } from '@midnight-ntwrk/midnight-js-contracts';
import { resolveNetwork, getOrCreateWallet } from '../src/network';
import { createWallet, persistWalletState } from '../src/wallet';
import { PRIVATE_STATE_ID, SecretStore, buildCompiledContract, createProviders, bytesToHex } from '../src/art-proof-lib';

// @ts-expect-error Required for wallet sync
globalThis.WebSocket = WebSocket;

const { network, config: networkConfig } = resolveNetwork();
const WALLET = getOrCreateWallet(network);
const SEED = WALLET.seed;

const certId = process.argv[2] ?? `art-demo-${Date.now().toString(16)}`;
const filePath = process.argv[3] ?? 'data/sample-artwork/neon-dreams.txt';

async function main(): Promise<void> {
  const deployment = (await import('../src/network')).getDeployment(network);
  if (!deployment) {
    console.error(`No deployment on file for ${network}. Run \`npm run deploy\` first.`);
    process.exit(1);
  }

  console.log(`\n  Contract: ${deployment.address}`);
  console.log(`  Network: ${network}\n`);

  const content = fs.readFileSync(filePath);
  const digest = new Uint8Array(createHash('sha256').update(content).digest());
  console.log(`  Artwork file: ${filePath} (${content.length} bytes)`);
  console.log(`  SHA-256 digest: ${bytesToHex(digest).slice(0, 24)}…\n`);

  const walletCtx = await createWallet({ network, networkConfig, seed: SEED });
  await walletCtx.wallet.waitForSyncedState();
  await persistWalletState(network, walletCtx);

  const secrets = new SecretStore();
  secrets.install(certId); // PRIVATE — only its commitment goes on-chain

  const providers = await createProviders({ networkConfig, walletCtx });
  const compiled = await buildCompiledContract(secrets);
  const deployed = await findDeployedContract(providers, {
    compiledContract: compiled as never,
    contractAddress: deployment.address,
    privateStateId: PRIVATE_STATE_ID,
    initialPrivateState: {},
  });

  console.log('  Minting certificate (generating zero-knowledge proof — can take ~30s)...\n');
  const tx = await (deployed.callTx as any).mintCertificate(
    certId,
    'Night Time Still Life',
    'pixelfable',
    '2026-07-01',
    'Digital painting',
    digest,
    'pixelfable',
  );

  console.log('  ✅ Certificate minted!');
  console.log(`  Certificate ID: ${certId}`);
  console.log(`  Transaction ID: ${tx.public.txId}`);
  console.log(`  Block height: ${tx.public.blockHeight}\n`);
  console.log(`  (Privacy: the custody secret stayed inside the proof — only its persistentHash is on-chain.)\n`);

  await walletCtx.wallet.stop().catch(() => undefined);
}

main().catch((e) => {
  console.error('\n  ❌ Failed:', e?.message ?? e);
  process.exit(1);
});