#!/usr/bin/env node
/**
 * Fetch the latest public checkpoint data from Geexek (100KM & 35KM groups)
 * and write a small static JSON file that the GitHub Pages dashboard can poll.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = path.join(ROOT, 'tracked_bibs.json');
const OUTPUT_PATH = path.join(ROOT, 'api', 'runners.json');
const API = 'https://ecc.geexek.com/api-rank/v1/event-result';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; sz100-live-sync/2.0)',
  'Accept': 'application/json',
  'Origin': 'https://ranking.geexek.com',
  'Referer': 'https://ranking.geexek.com/'
};

const CP_NAME_MAP_100K = [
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

const CP_NAME_MAP_35K = [
  ['大热荒野', 'cp_1'],
  ['马峦山', 'cp_2'],
  ['深蓄能', 'cp_3'],
  ['菠萝山', 'cp_4']
];

function cpIdFor(name, group = '100k') {
  const clean = String(name || '').replace(/\s+/g, '');
  if (group === '35k') {
    if (clean.includes('大梅沙') && clean.includes('起点')) return 'cp_0';
    if (clean.includes('大梅沙') && clean.includes('终点')) return 'cp_5';
    const row = CP_NAME_MAP_35K.find(([key]) => clean.includes(key));
    return row ? row[1] : null;
  }
  const row = CP_NAME_MAP_100K.find(([key]) => clean.includes(key));
  return row ? row[1] : null;
}

function finishCpFor(group = '100k') {
  return group === '35k' ? 'cp_5' : 'cp_11';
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

const sleep = ms => new Promise(r => setTimeout(r, ms));
const boardCache = new Map();
async function getBoardEntries(rankId, maxPages = 10) {
  const key = `${rankId}:${maxPages}`;
  if (boardCache.has(key)) return boardCache.get(key);
  const data = await postJson(`${API}/rank`, { rankId: String(rankId), pageNo: 1, pageSize: 200 });
  let entries = data.eventResultRankList || [];
  if (maxPages > 1 && (data.pageCount || 1) > 1) {
    for (let pageNo = 2; pageNo <= Math.min(data.pageCount, maxPages); pageNo += 1) {
      await sleep(150);
      const next = await postJson(`${API}/rank`, { rankId: String(rankId), pageNo, pageSize: 200 });
      entries = entries.concat(next.eventResultRankList || []);
    }
  }
  boardCache.set(key, entries);
  return entries;
}

async function findBySelfQuery(cmptId, keyword, bib, group = '100k') {
  const data = await postJson(`${API}/self-query`, { cmptId: String(cmptId), keyword });
  const groups = Array.isArray(data) ? data : [];
  const matcher = group === '35k' ? /35/ : /100/;
  let fallback = null;
  for (const grp of groups) {
    const isTarget = matcher.test(String(grp.rankName || ''));
    for (const item of grp.scoreList || []) {
      if (String(item.markNo || '').toUpperCase() === bib && item.token) {
        if (isTarget) return item;
        if (!fallback) fallback = item;
      }
    }
  }
  return fallback;
}

function splitsAndExtraFromDetail(detail, group = '100k') {
  const splits = {};
  const extraCps = [];
  for (const cp of detail.cps || []) {
    const id = cpIdFor(cp.segCpName, group);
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

function runnerFromDetail(detail, bib, fallbackName, group = '100k') {
  const { splits, extraCps } = splitsAndExtraFromDetail(detail, group);
  const state = String(detail.state || '');
  const finishId = finishCpFor(group);
  const finish = (detail.cps || []).find(c => cpIdFor(c.segCpName, group) === finishId);
  let status = 'racing';
  if (/退赛|关门|\bDNF\b|\bDNS\b/i.test(state)) status = 'dnf';
  else if (finish?.cpStopTime) status = 'finished';
  else if (!splits.cp_0 && Object.keys(splits).length === 0 && !extraCps.some(c => c.passTime)) status = 'waiting';

  return {
    bib,
    group,
    name: fallbackName || detail.name || `朋友 ${bib}`,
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


function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function sampleCohortBenchmarks(group, boardId, existingDetails = []) {
  const segSamples = new Map();
  const addDetail = (detail) => {
    const pts = [];
    for (const cp of detail.cps || []) {
      const id = cpIdFor(cp.segCpName, group);
      if (id && cp.cpStopTime) {
        const ts = Date.parse(String(cp.cpStopTime).replace(' ', 'T'));
        if (Number.isFinite(ts)) pts.push({ id, ts });
      }
    }
    for (let i = 1; i < pts.length; i++) {
      const dt = (pts[i].ts - pts[i - 1].ts) / 60000;
      if (dt > 5 && dt < 900) {
        const key = `${pts[i - 1].id}->${pts[i].id}`;
        if (!segSamples.has(key)) segSamples.set(key, []);
        segSamples.get(key).push(dt);
      }
    }
  };
  existingDetails.forEach(addDetail);

  try {
    const entries = boardCache.get(`${boardId}:10`)
      || boardCache.get(`${boardId}:1`)
      || await getBoardEntries(String(boardId), 1);
    const active = entries.filter(e => e.token && e.state && !/未出发/i.test(String(e.state)));
    const maxSample = 12;
    // Stratified mid-pack sampling (25%–85%) to avoid top-elite skew without extra requests
    const startIdx = active.length >= 20 ? Math.floor(active.length * 0.25) : 0;
    const endIdx = active.length >= 20 ? Math.max(startIdx + maxSample, Math.floor(active.length * 0.85)) : active.length;
    const span = Math.max(1, Math.min(active.length, endIdx) - startIdx);
    const step = Math.max(1, Math.floor(span / maxSample));
    let fetched = 0;
    for (let i = startIdx; i < Math.min(active.length, endIdx) && fetched < maxSample; i += step) {
      await sleep(220);
      try {
        const detail = await postJson(`${API}/detail`, { token: active[i].token });
        addDetail(detail);
        fetched++;
      } catch (err) {
        if (/429/.test(String(err.message || ''))) {
          console.error(`cohort [${group}]: hit 429, stopping cohort sampling gracefully`);
          break;
        }
      }
    }
  } catch (err) {
    console.error(`cohort [${group}] skipped: ${err.message}`);
  }

  const out = {};
  for (const [key, vals] of segSamples.entries()) {
    if (vals.length >= 5) {
      out[key] = { n: vals.length, medianMin: Math.round(median(vals) * 10) / 10 };
    }
  }
  return out;
}

async function main() {
  const config = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf8'));
  const cmptId = String(config.cmptId || '34289');
  let previous = { runners: [] };
  try { previous = JSON.parse(await fs.readFile(OUTPUT_PATH, 'utf8')); } catch {}
  const prevByBib = new Map((previous.runners || []).map(r => [String(r.bib).toUpperCase(), r]));

  const out = [];
  const groupsOut = { '100k': [], '35k': [] };

  for (const target of config.targets || []) {
    const bib = String(target.bib).toUpperCase();
    const group = target.group === '35k' ? '35k' : '100k';
    const displayName = target.displayName || target.name;
    let hit = null;
    const groupFallbacks = (config.fallbackBoardIdsByGroup && config.fallbackBoardIdsByGroup[group])
      || (group === '35k' ? ['191301', '191302', '191303'] : (config.fallbackBoardIds || ['190802', '190803', '190804']));
    const boards = group === '35k'
      ? [target.boardId || groupFallbacks[0]].filter(Boolean)
      : [target.boardId, ...groupFallbacks].filter(Boolean);
    const maxPages = group === '35k' ? 1 : 10;

    for (const boardId of [...new Set(boards)]) {
      try {
        await sleep(150);
        const entries = await getBoardEntries(String(boardId), maxPages);
        hit = entries.find(e => String(e.markNo || '').toUpperCase() === bib);
        if (hit) break;
      } catch (err) {
        console.error(`board ${boardId}: ${err.message}`);
      }
    }

    if (!hit && target.name) {
      const queryName = String(target.name).replace(/[（(][^）)]*[）)]/g, '').trim();
      try {
        await sleep(150);
        hit = await findBySelfQuery(cmptId, queryName, bib, group);
        if (hit) console.log(`${bib} [${group}]: found via self-query (${queryName})`);
      } catch (err) {
        console.error(`self-query ${bib} (${queryName}): ${err.message}`);
      }
    }

    let runner;
    if (!hit && prevByBib.has(bib)) {
      console.error(`${bib} [${group}]: not found in boards or self-query; preserving previous data`);
      runner = { ...prevByBib.get(bib), group };
    } else if (!hit) {
      console.error(`${bib} [${group}]: no board or self-query entry found`);
      runner = { bib, group, name: displayName || `朋友 ${bib}`, status: 'waiting', splits: {} };
    } else {
      try {
        await sleep(150);
        const detail = await postJson(`${API}/detail`, { token: hit.token });
        runner = runnerFromDetail(detail, bib, displayName, group);
        console.log(`${bib} [${group}]: ${runner.name} → ${detail.state || 'waiting'}; splits=${Object.keys(runner.splits).join(',')}`);
      } catch (err) {
        console.error(`detail ${bib} [${group}]: ${err.message}; preserving previous data`);
        runner = prevByBib.has(bib)
          ? { ...prevByBib.get(bib), group }
          : { bib, group, name: displayName || `朋友 ${bib}`, status: 'waiting', splits: {} };
      }
    }

    out.push(runner);
    groupsOut[group].push(runner);
  }

  const cohortBenchmarks = {
    '100k': await sampleCohortBenchmarks('100k', '190802'),
    '35k': await sampleCohortBenchmarks('35k', '191301')
  };
  const next = {
    source: 'Geexek public live ranking API (100KM + 35KM + ETA v2 cohort)',
    runners: out,
    groups: groupsOut,
    cohortBenchmarks
  };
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
