/**
 * 国内云函数适配版（腾讯云 SCF HTTP 函数 / 阿里云 FC HTTP 触发器通用 Node.js 18+）
 * 用途：在大陆机房转发赛客 (Geexek) 实时成绩接口，解决浏览器跨域并做 45 秒内存缓存
 */

const OFFICIAL_TK = "387ee0ad94e11f2a08ffdd7943e79753dd125ea9d51a95ed1999b36f5d18336c";

// 将赛客成绩页抓到的真实 XHR 接口填在此处（F12 -> Network -> Fetch/XHR 复制）
// 示例：const GEEXEK_API_TEMPLATE = "https://ranking.geexek.com/api/...?tk={tk}&bib={bib}";
const GEEXEK_API_TEMPLATE = "";

const cache = new Map();
const CACHE_TTL_MS = 45000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8"
};

function mapGeexekSplits(raw) {
  const splits = {};
  const list = raw?.data?.splits || raw?.splits || [];
  const nameMap = [
    ["大鹏所城", "cp_0"], ["白沙湾", "cp_1"], ["土地庙", "cp_2"],
    ["田作", "cp_3"], ["翠未央", "cp_4"], ["光背", "cp_5"],
    ["马峦山", "cp_6"], ["深蓄能", "cp_7"], ["翠岭", "cp_8"],
    ["大水坑", "cp_9"], ["菠萝山", "cp_10"], ["大梅沙", "cp_11"]
  ];
  for (const item of list) {
    const cpName = String(item.cpName || item.name || "");
    const timeStr = item.passTime || item.time || "";
    if (!timeStr) continue;
    for (const [kw, cpId] of nameMap) {
      if (cpName.includes(kw)) {
        splits[cpId] = timeStr.replace(" ", "T").slice(0, 16);
        break;
      }
    }
  }
  return splits;
}

async function queryBibs(bibs) {
  if (!GEEXEK_API_TEMPLATE) {
    return {
      statusCode: 501,
      body: {
        error: "GEEXEK_API_TEMPLATE not configured",
        hint: "请先在浏览器打开官方排名页按 F12 -> Network 抓取选手分段 JSON 接口并填入 GEEXEK_API_TEMPLATE",
        bibs
      }
    };
  }
  const now = Date.now();
  const runners = [];
  for (const bib of bibs) {
    const hit = cache.get(bib);
    if (hit && now - hit.ts < CACHE_TTL_MS) {
      runners.push(hit.val);
      continue;
    }
    try {
      const apiUrl = GEEXEK_API_TEMPLATE
        .replace("{tk}", encodeURIComponent(OFFICIAL_TK))
        .replace("{bib}", encodeURIComponent(bib));
      const res = await fetch(apiUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0",
          "Referer": `https://ranking.geexek.com/?tk=${OFFICIAL_TK}`
        }
      });
      const raw = await res.json();
      const val = {
        bib,
        name: raw?.data?.name || raw?.name || `选手 ${bib}`,
        status: raw?.data?.status || "racing",
        splits: mapGeexekSplits(raw)
      };
      cache.set(bib, { ts: now, val });
      runners.push(val);
    } catch (err) {
      runners.push({ bib, error: String(err) });
    }
  }
  return { statusCode: 200, body: { updatedAt: new Date().toISOString(), runners } };
}

// 兼容腾讯云 SCF / 阿里云 FC HTTP 事件函数入口
exports.main_handler = async (event) => {
  const method = event?.httpMethod || event?.requestContext?.http?.method || "GET";
  if (method === "OPTIONS") {
    return { statusCode: 204, headers: CORS_HEADERS, body: "" };
  }
  const qs = event?.queryStringParameters || event?.queryString || {};
  const bibs = String(qs.bibs || "").split(",").map(s => s.trim().toUpperCase()).filter(Boolean).slice(0, 50);
  const { statusCode, body } = await queryBibs(bibs);
  return { statusCode, headers: CORS_HEADERS, body: JSON.stringify(body) };
};

// 阿里云 FC 3.0 默认导出别名
exports.handler = exports.main_handler;
