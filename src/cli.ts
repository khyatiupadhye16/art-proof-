/**
 * Interactive CLI for the Proof-of-Authenticity for Digital Art contract.
 *
 * PRIVACY NOTICE: when you MINT or TRANSFER, the artwork digest and public
 * certificate metadata are disclosed on-chain by design. Your custody secrets
 * (private witnesses) are generated per call, used inside the proof, and
 * dropped — they are never printed here.
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import { Buffer } from 'buffer';

import { findDeployedContract } from '@midnight-ntwrk/midnight-js-contracts';

import { resolveNetwork, getOrCreateWallet, formatWalletBackupNotice, getDeployment } from './network';
import { createWallet, persistWalletState, unshieldedToken } from './wallet';
import {
  PRIVATE_STATE_ID,
  SecretStore,
  buildCompiledContract,
  createProviders,
  zkConfigPath,
  bytesToHex,
} from './art-proof-lib';

// Enable WebSocket for GraphQL subscriptions
// @ts-expect-error Required for wallet sync
globalThis.WebSocket = WebSocket;

// ─── Network configuration ─────────────────────────────────────────────────────

const { network, config: networkConfig } = resolveNetwork();
const WALLET = getOrCreateWallet(network);
const SEED = WALLET.seed;
{
  const notice = formatWalletBackupNotice(WALLET, network);
  if (notice) console.log(notice);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseDate(v: string): string {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${v} (use YYYY-MM-DD)`);
  return d.toISOString().slice(0, 10);
}

function newCertId(): string {
  return `art-${Buffer.from(randomBytes(6)).toString('hex')}`;
}

function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(data).digest());
}

// ─── Main CLI ──────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║   Proof-of-Authenticity for Digital Art — CLI                ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  const rl = createInterface({ input: stdin, output: stdout });
  const secrets = new SecretStore();

  const deployment = getDeployment(network);
  if (!deployment) {
    console.error(`No deploy on file for network ${network}. Run \`npm run setup -- --network ${network}\` first.`);
    process.exit(1);
  }
  console.log(`  Contract: ${deployment.address}`);
  console.log(`  Network: ${network}\n`);

  try {
    console.log('  Connecting to wallet...');
    const walletCtx = await createWallet({ network, networkConfig, seed: SEED });
    const restoredCount = Object.values(walletCtx.restored).filter(Boolean).length;
    if (restoredCount > 0) {
      console.log(`  Restored ${restoredCount}/3 child wallets from .midnight-wallet-state — sync will resume from saved point.`);
    }

    console.log('  Syncing with network...');
    const syncStart = Date.now();
    const syncInterval = setInterval(() => {
      const elapsed = Math.round((Date.now() - syncStart) / 1000);
      process.stdout.write(`\r  ⏳ Still syncing... (${elapsed}s elapsed)   `);
    }, 5000);
    const state = await walletCtx.wallet.waitForSyncedState();
    clearInterval(syncInterval);
    process.stdout.write('\r  ✓ Synced with network.                                      \n');

    await persistWalletState(network, walletCtx);
    const balance = state.unshielded.balances[unshieldedToken().raw] ?? 0n;
    console.log(`  Balance: ${balance.toLocaleString()} tNight\n`);

    if (balance === 0n && network !== 'undeployed' && networkConfig.faucet) {
      const address = walletCtx.unshieldedKeystore.getBech32Address();
      console.log('  ⚠ Wallet has no tNight. Fund it from the faucet to send transactions:');
      console.log(`     ${networkConfig.faucet}`);
      console.log(`     Wallet address: ${address}\n`);
    }

    console.log('  Connecting to contract...');
    const providers = await createProviders({ networkConfig, walletCtx });
    const compiledContract = await buildCompiledContract(secrets);

    const deployed: any = await findDeployedContract(providers, {
      compiledContract: compiledContract as any,
      contractAddress: deployment.address,
      privateStateId: PRIVATE_STATE_ID,
      initialPrivateState: {},
    });

    console.log('  ✅ Connected!\n');

    // Interactive CLI loop
    let running = true;
    while (running) {
      console.log('─── Menu ───────────────────────────────────────────────────────');
      console.log('  1. Mint an authenticity certificate');
      console.log('  2. List all certificates (on-chain registry)');
      console.log('  3. Transfer ownership of a certificate');
      console.log('  4. Verify custody (zero-knowledge, without revealing the secret)');
      console.log('  5. Check wallet balance');
      console.log('  6. Exit\n');

      const choice = await rl.question('  Your choice: ');

      switch (choice.trim()) {
        case '1': {
          const certId = newCertId();
          const title = await rl.question('  Artwork title: ');
          const artist = await rl.question('  Artist display name (pseudonym ok): ');
          const date = await rl.question('  Creation date (YYYY-MM-DD): ');
          const medium = await rl.question('  Medium (e.g. Digital painting): ');
          const filePath = await rl.question('  Artwork file path (uploaded file to hash): ');

          let digest: Uint8Array;
          try {
            const { readFileSync } = await import('node:fs');
            const content = readFileSync(filePath.trim());
            digest = sha256(content);
          } catch {
            console.error('\n  ❌ Could not read that file — hashing requires a real local file.\n');
            break;
          }

          // PRIVACY: a fresh custody secret is generated here, used only inside
          // the proof, then dropped (the commitment goes on-chain).
          secrets.install(certId);

          console.log('\n  Minting certificate (generating zero-knowledge proof — can take ~30s)...');
          console.log('  🛡️  Proved without revealing your custody secret.\n');
          try {
            const tx = await deployed.callTx.mintCertificate(
              certId,
              title.trim(),
              artist.trim(),
              parseDate(date.trim()),
              medium.trim(),
              digest,
              artist.trim() === '' ? '(anonymous)' : artist.trim(),
            );
            console.log(`  ✅ Certificate minted!`);
            console.log(`  Certificate ID: ${certId}`);
            console.log(`  Artwork digest: ${bytesToHex(digest).slice(0, 24)}…`);
            console.log(`  Transaction ID: ${tx.public.txId}`);
            console.log(`  Block height: ${tx.public.blockHeight}\n`);
          } catch (error) {
            console.error('\n  ❌ Failed:', error instanceof Error ? error.message : error);
          }
          break;
        }

        case '2': {
          console.log('\n  Reading certificate registry from the indexer...');
          try {
            const contractState = await providers.publicDataProvider.queryContractState(deployment.address);
            if (!contractState) {
              console.log('\n  📋 Registry is empty\n');
              break;
            }
            const { Contract } = await import(pathToFileURL(path.join(zkConfigPath(), 'contract', 'index.js')).href);
            const ledger = Contract.ledger(contractState.data) as any;
            const entries = [...ledger.registry];
            const total = ledger.totalCertificates;
            console.log(`\n  Total certificates minted: ${total.toString()}`);
            if (entries.length === 0) console.log('\n  📋 Registry is empty\n');
            for (const [certId, cert] of entries) {
              console.log(`\n  ── ${certId}`);
              console.log(`     title        : ${cert.title}`);
              console.log(`     artist       : ${cert.artist}`);
              console.log(`     created      : ${cert.creationdate}`);
              console.log(`     medium       : ${cert.medium}`);
              console.log(`     digest       : ${bytesToHex(cert.digest).slice(0, 24)}…`);
              console.log(`     current holder: ${cert.owner}`);
              console.log(`     holder history: ${cert.history.slice(0, cert.history.filter((h: string) => h !== '').length).join(' → ') || '(none)'}`);
            }
            console.log('');
          } catch (error) {
            console.error('\n  ❌ Failed:', error instanceof Error ? error.message : error);
          }
          break;
        }

        case '3': {
          const certId = await rl.question('  Certificate ID: ');
          const newOwner = await rl.question('  New holder pseudonym/address: ');
          console.log('\n  Submitting transfer (generating zero-knowledge proof — can take ~30s)...');
          console.log('  🛡️  Proved without revealing your custody secret.\n');
          try {
            const tx = await deployed.callTx.transferOwnership(certId.trim(), newOwner.trim());
            console.log(`  ✅ Ownership transferred to "${newOwner}"`);
            console.log(`  Transaction ID: ${tx.public.txId}`);
            console.log(`  Block height: ${tx.public.blockHeight}\n`);
          } catch (error) {
            console.error('\n  ❌ Failed:', error instanceof Error ? error.message : error);
          }
          break;
        }

        case '4': {
          const certId = await rl.question('  Certificate ID: ');
          console.log('\n  Generating zero-knowledge proof that you hold this certificate...');
          console.log('  🛡️  Proved without revealing your custody secret.\n');
          try {
            const result = await deployed.callTx.verifyCustody(certId.trim());
            const ok = (result as any).public.verified as boolean;
            console.log(`  ${ok ? '✅ You are the current custodian' : '❌ You are NOT the current custodian (the proof would not verify on-chain)'}`);
            console.log(`  Transaction ID: ${result.public.txId}\n`);
          } catch (error) {
            console.error('\n  ❌ Failed:', error instanceof Error ? error.message : error);
          }
          break;
        }

        case '5': {
          console.log('\n  Checking balance...');
          const currentState = await walletCtx.wallet.waitForSyncedState();
          const currentBalance = currentState.unshielded.balances[unshieldedToken().raw] ?? 0n;
          const dustBalance = currentState.dust.balance(new Date());
          console.log(`\n  tNight: ${currentBalance.toLocaleString()}`);
          console.log(`  DUST: ${dustBalance.toLocaleString()}\n`);
          break;
        }

        case '6':
          running = false;
          console.log('\n  👋 Goodbye!\n');
          break;

        default:
          console.log('\n  ❌ Invalid choice. Please enter 1-6.\n');
      }
    }

    await persistWalletState(network, walletCtx);
    await walletCtx.wallet.stop();
  } catch (error) {
    console.error('\n❌ Error:', error instanceof Error ? error.message : error);
  } finally {
    rl.close();
  }
}

main().catch(console.error);