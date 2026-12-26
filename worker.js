/**
 * Cloudflare Worker 代理脚本：转发赛客 (Geexek) 实时成绩并解决浏览器 CORS 跨域
 * 部署步骤见 README.md
 */

const OFFICIAL_TK = "387ee0ad94e11f2a08ffdd7943e79753dd125ea9d51a95ed1999b36f5d18336c";

// 将赛客成绩页抓到的真实 XHR 接口填在此处（打开官方页面 -> F12 -> Network -> Fetch/XHR 复制请求 URL）
// 示例：const GEEXEK_API_TEMPLATE = "https://ranking.geexek.com/api/...?tk={tk}&bib={bib}";
const GEEXEK_API_TEMPLATE = "";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "public, max-age=45"
};

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    if (url.pathname !== "/api/runners") {
      return new Response(JSON.stringify({ ok: true, service: "shenzhen100-proxy" }), { headers: CORS_HEADERS });
    }

    const bibsParam = url.searchParams.get("bibs") || "";
    const bibs = bibsParam.split(",").map(s => s.trim().toUpperCase()).filter(Boolean).slice(0, 50);

    if (!GEEXEK_API_TEMPLATE) {
      return new Response(JSON.stringify({
        error: "GEEXEK_API_TEMPLATE not configured",
        hint: "请在浏览器打开官方排名页，按 F12 -> Network 复制查选手分段的 JSON 接口地址填入 worker.js 的 GEEXEK_API_TEMPLATE",
        bibs
      }), { status: 501, headers: CORS_HEADERS });
    }

    const runners = [];
    for (const bib of bibs) {
      try {
        const apiUrl = GEEXEK_API_TEMPLATE
          .replace("{tk}", encodeURIComponent(OFFICIAL_TK))
          .replace("{bib}", encodeURIComponent(bib));

        const res = await fetch(apiUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0",
            "Referer": `https://ranking.geexek.com/?tk=${OFFICIAL_TK}`
          },
          cf: { cacheTtl: 45, cacheEverything: true }
        });
        const raw = await res.json();

        // 按赛客返回的字段映射到前端标准格式 { bib, name, status, splits: { cp_0..cp_11 } }
        runners.push({
          bib,
          name: raw?.data?.name || raw?.name || `选手 ${bib}`,
          status: raw?.data?.status || "racing",
          splits: mapGeexekSplits(raw)
        });
      } catch (err) {
        runners.push({ bib, error: String(err) });
      }
    }

    return new Response(JSON.stringify({ updatedAt: new Date().toISOString(), runners }), {
      headers: CORS_HEADERS
    });
  }
};

// 根据赛客返回的分段数组映射到 12 个航点 ID (cp_0 ~ cp_11)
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
