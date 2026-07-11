// $HOODIE Held-Since API
// Serves holders.json (built by indexer.js) to the frontend card tool.

const express = require('express');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const { runIndexer } = require('./indexer.js');

const STORE_PATH = path.join(__dirname, 'holders.json');
const PORT = process.env.PORT || 3000;
const REINDEX_INTERVAL_MS = 60 * 60 * 1000; // hourly

let indexing = false;

async function safeReindex(label) {
  if (indexing) {
    console.log(`[${label}] skipped — a previous indexing pass is still running`);
    return;
  }
  indexing = true;
  console.log(`[${label}] starting indexer pass...`);
  try {
    await runIndexer();
    console.log(`[${label}] indexer pass complete`);
  } catch (err) {
    console.error(`[${label}] indexer pass failed:`, err.message);
  } finally {
    indexing = false;
  }
}

const app = express();
app.use(cors());

// Real, shareable pages — served straight from /public.
// Named /card and /ledger (not /leaderboard) to avoid colliding with the
// JSON API route of the same name further down.
app.get('/card', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'hoodie_rank_card.html'));
});
app.get('/ledger', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'hoodie_leaderboard.html'));
});
app.get('/', (req, res) => {
  res.redirect('/card');
});

function readStore() {
  if (!fs.existsSync(STORE_PATH)) return { lastBlock: 0, holders: {} };
  return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
}

function daysSince(unixSeconds) {
  if (!unixSeconds) return null;
  const ms = Date.now() - unixSeconds * 1000;
  return Math.floor(ms / (1000 * 60 * 60 * 24));
}

function toDateString(unixSeconds) {
  if (!unixSeconds) return null;
  return new Date(unixSeconds * 1000).toISOString(); // e.g. 2026-07-08T15:42:00.000Z
}

// GET /held-since/0xabc...
app.get('/held-since/:address', (req, res) => {
  const store = readStore();
  const addr = req.params.address.toLowerCase();
  const match = Object.keys(store.holders).find(a => a.toLowerCase() === addr);

  const allActiveHolders = Object.entries(store.holders)
    .filter(([, v]) => BigInt(v.balance) > 0n);

  if (!match) {
    return res.json({
      address: addr,
      balance: '0',
      heldSince: null,
      heldSinceDate: null,
      daysHeld: 0,
      rank: null,
      totalActiveHolders: allActiveHolders.length
    });
  }

  const entry = store.holders[match];
  const myBalance = BigInt(entry.balance);

  // Rank = 1 + how many active holders have strictly more than this address.
  // Works for every holder, not just whoever happens to be in a top-N slice.
  const rank = myBalance > 0n
    ? 1 + allActiveHolders.filter(([, v]) => BigInt(v.balance) > myBalance).length
    : null;

  res.json({
    address: addr,
    balance: entry.balance,
    heldSince: entry.heldSince,
    heldSinceDate: toDateString(entry.heldSince),
    daysHeld: daysSince(entry.heldSince),
    rank,
    totalActiveHolders: allActiveHolders.length
  });
});

// GET /leaderboard?limit=100  -> top N holders currently, ranked by balance
// "limit" only controls how many rows come back — it is NOT the total holder count.
app.get('/leaderboard', (req, res) => {
  const store = readStore();
  const limit = parseInt(req.query.limit) || 100;

  const allActiveHolders = Object.entries(store.holders)
    .filter(([, v]) => BigInt(v.balance) > 0n);

  const ranked = allActiveHolders
    .map(([address, v]) => ({
      address,
      balance: v.balance,
      heldSince: v.heldSince,
      heldSinceDate: toDateString(v.heldSince),
      daysHeld: daysSince(v.heldSince)
    }))
    .sort((a, b) => (BigInt(b.balance) > BigInt(a.balance) ? 1 : -1))
    .slice(0, limit)
    .map((entry, i) => ({ rank: i + 1, ...entry }));

  res.json({
    asOfBlock: store.lastBlock,
    totalActiveHolders: allActiveHolders.length, // the real, true count
    returned: ranked.length,                      // how many this response includes
    holders: ranked
  });
});

app.listen(PORT, () => {
  console.log(`Held-since API running on port ${PORT}`);
  // First pass on boot, so the API isn't stuck answering from a stale/empty
  // file if the disk was reset on deploy. Runs in the background — the
  // server is already accepting requests, whatever data exists so far.
  safeReindex('startup');
  setInterval(() => safeReindex('scheduled'), REINDEX_INTERVAL_MS);
});
