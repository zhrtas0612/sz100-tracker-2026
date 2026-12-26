#!/usr/bin/env node
/**
 * Fetch the latest public checkpoint data from Geexek and write a small static
 * JSON file that the GitHub Pages dashboard can poll from every browser.
 *
 * This runs on GitHub Actions — it does not need the user's Mac to be online.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = path.join(ROOT, 'tracked_bibs.json');
const OUTPUT_PATH = path.join(ROOT, 'api', 'runners.json');
const API = 'https://ecc.geexek.com/api-rank/v1/event-result';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; sz100-live-sync/1.0)',
  'Accept': 'application/json',
  'Origin': 'https://ranking.geexek.com',
  'Referer': 'https://ranking.geexek.com/'
};

// Names returned by Geexek's timing data → checkpoint IDs in the dashboard.
// The dashboard also has two uncounted waypoints, WP1 and WP2: the official
// feed does not carry pass times for those, so they stay estimate-only.
const CP_NAME_MAP = [
  ['大鹏所城', 'cp_0'],
  ['白沙湾公园', 'cp_1'],
  ['田作', 'cp_3'],
  ['小瘾', 'cp_4'],
  ['光背', 'cp_5'],
  ['马峦山', 'cp_6'],
  ['深蓄能', 'cp_7'],
  ['翠岭', 'cp_8'],
  ['菠萝山', 'cp_10'],
  ['大梅沙', 'cp_11']
];

function cpIdFor(name) {
  const clean = String(name || '').replace(/\s+/g, '');
  const row = CP_NAME_MAP.find(([key]) => clean.includes(key));
  return row ? row[1] : null;
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25000)
  });
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
  const json = await res.json();
  if (json.code !== 200) {
    throw new Error(`${url} API ${json.code}: ${json.message || 'unknown'}`);
  }
  return json.data;
}

const boardCache = new Map();
async function getBoardEntries(rankId) {
  const key = String(rankId);
  if (boardCache.has(key)) return boardCache.get(key);
  const data = await postJson(`${API}/rank`, { rankId: key, pageNo: 1, pageSize: 200 });
  let entries = data.eventResultRankList || [];
  if ((data.pageCount || 1) > 1) {
    for (let pageNo = 2; pageNo <= Math.min(data.pageCount, 10); pageNo += 1) {
      const next = await postJson(`${API}/rank`, { rankId: key, pageNo, pageSize: 200 });
      entries = entries.concat(next.eventResultRankList || []);
    }
  }
  boardCache.set(key, entries);
  return entries;
}

async function findBySelfQuery(cmptId, keyword, bib) {
  const data = await postJson(`${API}/self-query`, { cmptId: String(cmptId), keyword });
  const groups = Array.isArray(data) ? data : [];
  let fallback = null;
  for (const grp of groups) {
    const is100k = /100/.test(String(grp.rankName || ''));
    for (const item of grp.scoreList || []) {
      if (String(item.markNo || '').toUpperCase() === bib && item.token) {
        if (is100k) return item;
        if (!fallback) fallback = item;
      }
    }
  }
  return fallback;
}

function splitsAndExtraFromDetail(detail) {
  const splits = {};
  const extraCps = [];
  for (const cp of detail.cps || []) {
    const id = cpIdFor(cp.segCpName);
    const normTime = cp.cpStopTime ? String(cp.cpStopTime).replace(' ', 'T').slice(0, 16) : '';
    if (id) {
      if (normTime) splits[id] = normTime;
    } else if (cp.segCpName) {
      extraCps.push({
        name: String(cp.segCpName).trim(),
        distanceKm: cp.cpDistance != null ? Number(cp.cpDistance) : null,
        passTime: normTime || null
      });
    }
  }
  return { splits, extraCps };
}

function runnerFromDetail(detail, bib, fallbackName) {
  const { splits, extraCps } = splitsAndExtraFromDetail(detail);
  const state = String(detail.state || '');
  const finish = (detail.cps || []).find(c => cpIdFor(c.segCpName) === 'cp_11');
  let status = 'racing';
  if (/退赛|关门|\bDNF\b|\bDNS\b/i.test(state)) status = 'dnf';
  else if (finish?.cpStopTime) status = 'finished';
  else if (!splits.cp_0 && Object.keys(splits).length === 0 && !extraCps.some(c => c.passTime)) status = 'waiting';

  return {
    bib,
    name: detail.name || fallbackName || `朋友 ${bib}`,
    status,
    splits,
    official: {
      state,
      rankName: detail.rankName || '',
      rank: detail.rank ?? null,
      rankScore: detail.rankScore || '',
      distanceKm: (detail.cps || []).filter(c => c.cpStopTime).at(-1)?.cpDistance ?? null,
      extraCps
    }
  };
}

async function main() {
  const config = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf8'));
  const cmptId = String(config.cmptId || '34289');
  let previous = { runners: [] };
  try { previous = JSON.parse(await fs.readFile(OUTPUT_PATH, 'utf8')); } catch {}
  const prevByBib = new Map((previous.runners || []).map(r => [String(r.bib).toUpperCase(), r]));

  const out = [];
  for (const target of config.targets || []) {
    const bib = String(target.bib).toUpperCase();
    let hit = null;
    const boards = [target.boardId, ...(config.fallbackBoardIds || [])].filter(Boolean);
    for (const boardId of [...new Set(boards)]) {
      try {
        const entries = await getBoardEntries(String(boardId));
        hit = entries.find(e => String(e.markNo || '').toUpperCase() === bib);
        if (hit) break;
      } catch (err) {
        console.error(`board ${boardId}: ${err.message}`);
      }
    }

    // Fallback: query official /self-query by full name for runners outside top 200
    if (!hit && target.name) {
      try {
        hit = await findBySelfQuery(cmptId, String(target.name).trim(), bib);
        if (hit) console.log(`${bib}: found via self-query (${target.name})`);
      } catch (err) {
        console.error(`self-query ${bib} (${target.name}): ${err.message}`);
      }
    }

    if (!hit && prevByBib.has(bib)) {
      console.error(`${bib}: not found in boards or self-query; preserving previous data`);
      out.push(prevByBib.get(bib));
      continue;
    }
    if (!hit) {
      console.error(`${bib}: no board or self-query entry found`);
      out.push({ bib, name: target.name || `朋友 ${bib}`, status: 'waiting', splits: {} });
      continue;
    }

    const detail = await postJson(`${API}/detail`, { token: hit.token });
    const runner = runnerFromDetail(detail, bib, target.name);
    out.push(runner);
    console.log(`${bib}: ${runner.name} → ${detail.state}; splits=${Object.keys(runner.splits).join(',')}`);
  }

  const next = { source: 'Geexek public live ranking API', runners: out };
  const serialized = JSON.stringify(next, null, 2) + '\n';
  let old = '';
  try { old = await fs.readFile(OUTPUT_PATH, 'utf8'); } catch {}
  if (old !== serialized) {
    await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
    await fs.writeFile(OUTPUT_PATH, serialized, 'utf8');
    console.log(`updated ${OUTPUT_PATH}`);
  } else {
    console.log('no checkpoint changes; leaving api/runners.json untouched');
  }
}

main().catch(err => {
  console.error(err.stack || err);
  process.exit(1);
});
