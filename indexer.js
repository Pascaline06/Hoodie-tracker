// $HOODIE Held-Since Indexer
// Replays Transfer events on Robinhood Chain and tracks CONTINUOUS holding per address.
// Storage: flat JSON file — no native modules, safe on Termux/ARM64.

const { ethers } = require('ethers');
const fs = require('fs');
const path = require('path');

const RPC_URL = 'https://rpc.mainnet.chain.robinhood.com';
const HOODIE_CONTRACT = '0xc72c01aab5f5678dc1d6f5c6d2b417d91d402ba3';
const DEPLOY_BLOCK = 4472554; // from the on-chain holder-growth chart Jake posted
const CHUNK_SIZE = 5000;      // safe to go bigger now that getBlock calls are gone
const CHUNK_DELAY_MS = 200;   // still polite, but no longer the bottleneck
const MAX_RETRIES = 5;        // per chunk, with exponential backoff
const STORE_PATH = path.join(__dirname, 'holders.json');

const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');

function loadStore() {
  if (!fs.existsSync(STORE_PATH)) {
    return { lastBlock: DEPLOY_BLOCK - 1, holders: {} };
    // holders[address] = { balance: string(bigint), heldSince: number|null (unix seconds) }
  }
  return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
}

function saveStore(store) {
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function withRetry(label, fn) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const backoff = Math.min(1000 * 2 ** attempt, 15000);
      console.warn(`  ${label} failed (attempt ${attempt}/${MAX_RETRIES}): ${err.shortMessage || err.message}. Retrying in ${backoff}ms...`);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

async function run() {
  const fetchReq = new ethers.FetchRequest(RPC_URL);
  fetchReq.timeout = 30000; // give the free RPC more room before ethers gives up
  const provider = new ethers.JsonRpcProvider(fetchReq, undefined, { staticNetwork: true });
  const store = loadStore();
  const latestBlock = await withRetry('getBlockNumber', () => provider.getBlockNumber());

  // Instead of calling getBlock() for every distinct block (hundreds of extra
  // round-trips per chunk on a fast chain), take two reference points and
  // interpolate. "Held since" only needs day-level accuracy, not the second.
  const deployBlockInfo = await withRetry('getBlock(deploy)', () => provider.getBlock(DEPLOY_BLOCK));
  const latestBlockInfo = await withRetry('getBlock(latest)', () => provider.getBlock(latestBlock));
  const avgBlockTime = (latestBlockInfo.timestamp - deployBlockInfo.timestamp) / (latestBlock - DEPLOY_BLOCK);

  function estimateTimestamp(blockNumber) {
    return Math.round(deployBlockInfo.timestamp + (blockNumber - DEPLOY_BLOCK) * avgBlockTime);
  }

  console.log(`Indexing from block ${store.lastBlock + 1} to ${latestBlock}`);
  console.log(`Estimated avg block time: ${avgBlockTime.toFixed(3)}s (interpolating timestamps, no per-block calls)`);

  for (let from = store.lastBlock + 1; from <= latestBlock; from += CHUNK_SIZE) {
    const to = Math.min(from + CHUNK_SIZE - 1, latestBlock);

    const logs = await withRetry(`getLogs(${from}-${to})`, () => provider.getLogs({
      address: HOODIE_CONTRACT,
      topics: [TRANSFER_TOPIC],
      fromBlock: from,
      toBlock: to
    }));

    for (const log of logs) {
      const fromAddr = ethers.getAddress('0x' + log.topics[1].slice(26));
      const toAddr = ethers.getAddress('0x' + log.topics[2].slice(26));
      const value = BigInt(log.data);
      const ts = estimateTimestamp(log.blockNumber);

      // Debit sender (skip the zero address / mint source)
      if (fromAddr !== ethers.ZeroAddress) {
        const sender = store.holders[fromAddr] || { balance: '0', heldSince: null };
        const newBal = BigInt(sender.balance) - value;
        sender.balance = (newBal < 0n ? 0n : newBal).toString();
        if (sender.balance === '0') sender.heldSince = null; // fully exited — clock resets
        store.holders[fromAddr] = sender;
      }

      // Credit receiver
      const receiver = store.holders[toAddr] || { balance: '0', heldSince: null };
      const wasZero = receiver.balance === '0';
      receiver.balance = (BigInt(receiver.balance) + value).toString();
      if (wasZero && receiver.balance !== '0') {
        receiver.heldSince = ts; // was empty, just became a holder — start the clock
      }
      store.holders[toAddr] = receiver;
    }

    store.lastBlock = to;
    saveStore(store);
    console.log(`  processed ${from}-${to} (${logs.length} transfers)`);
    await sleep(CHUNK_DELAY_MS);
  }

  console.log('Done. holders.json is up to date.');
}

async function main() {
  const MAX_FULL_RETRIES = 20;
  for (let attempt = 1; attempt <= MAX_FULL_RETRIES; attempt++) {
    try {
      await run();
      return; // finished cleanly
    } catch (err) {
      console.error(`Run attempt ${attempt}/${MAX_FULL_RETRIES} failed: ${err.shortMessage || err.message}`);
      if (attempt === MAX_FULL_RETRIES) {
        console.error('Giving up after repeated failures. It will try again on the next scheduled pass.');
        return; // don't kill the whole server process — just skip this pass
      }
      console.warn('Waiting 20s before restarting the whole pass (progress so far is already saved)...');
      await sleep(20000);
    }
  }
}

module.exports = { runIndexer: main };

// Still runnable directly: `node indexer.js`
if (require.main === module) {
  main().then(() => process.exit(0));
}
