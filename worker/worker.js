// 우리끼리 마니또 API (Cloudflare Worker + KV)
// KV 바인딩 이름: MANITO
// 서버에는 잠긴 데이터(참가 코드, 결과 코드)만 저장된다. 누가 누구의 마니또인지는 서버도 모른다.
//
// 키 구조
//   g:<id>         모임 정보 {title, rules, roster, keyHash, created}
//   r:<id>:<name>  참가 등록 {code, t}
//   x:<id>         추첨 결과 {result, at}

const ID_RE = /^[a-z0-9]{8}$/;
const CODE_RE = /^MNT1R\.[A-Za-z0-9_\-.]{100,1500}$/;
const RESULT_RE = /^MNT1X\.[A-Za-z0-9_\-.~]{100,200000}$/;
const TTL = 60 * 60 * 24 * 120; // 120일 뒤 자동 삭제

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,X-Admin-Key",
  "Access-Control-Max-Age": "86400",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const fail = (status, error) => json({ error }, status);

const rand = (n) => {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789", b = crypto.getRandomValues(new Uint8Array(n));
  let s = ""; for (const x of b) s += abc[x % 36]; return s;
};
const sha = async (s) => {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...h].map((x) => x.toString(16).padStart(2, "0")).join("");
};
const cleanName = (s) => String(s || "").replace(/\s+/g, "").slice(0, 20);
const cleanMeta = (b) => ({
  title: String(b.title || "").trim().slice(0, 30),
  rules: (Array.isArray(b.rules) ? b.rules : []).map((r) => String(r).trim().slice(0, 80)).filter(Boolean).slice(0, 6),
  roster: [...new Set((Array.isArray(b.roster) ? b.roster : []).map(cleanName).filter(Boolean))].slice(0, 50),
});

async function body(req) {
  try { return await req.json(); } catch (e) { return null; }
}
// 목록 조회(list)는 무료 요금제에서 하루 1,000번 제한이라, 명단의 이름별로 읽는다(하루 100,000번).
async function regs(env, id, roster) {
  const got = await Promise.all(roster.map((n) => env.MANITO.get(`r:${id}:${n}`)));
  const out = {}; roster.forEach((n, i) => { if (got[i]) out[n] = JSON.parse(got[i]); });
  return out;
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    const p = url.pathname.replace(/\/+$/, "").split("/").filter(Boolean).map(decodeURIComponent);
    try {
      if (!p.length) return json({ ok: true, service: "manito" });
      if (p[0] !== "g") return fail(404, "not_found");

      // 모임 만들기
      if (p.length === 1 && req.method === "POST") {
        const b = await body(req); if (!b) return fail(400, "bad_json");
        const meta = cleanMeta(b);
        if (meta.roster.length < 3) return fail(400, "roster_too_small");
        const id = rand(8), key = rand(24);
        await env.MANITO.put(`g:${id}`, JSON.stringify({ ...meta, keyHash: await sha(key), created: Date.now() }), { expirationTtl: TTL });
        return json({ id, key }, 201);
      }

      const id = p[1];
      if (!ID_RE.test(id || "")) return fail(400, "bad_id");
      const raw = await env.MANITO.get(`g:${id}`);
      if (!raw) return fail(404, "no_group");
      const g = JSON.parse(raw);
      const isAdmin = async () => (await sha(req.headers.get("X-Admin-Key") || "")) === g.keyHash;

      // 모임 상태 (누구나): 제목·규칙·명단·등록한 이름·결과
      if (p.length === 2 && req.method === "GET") {
        const reg = await regs(env, id, g.roster);
        const x = JSON.parse((await env.MANITO.get(`x:${id}`)) || "null");
        const out = { id, title: g.title, rules: g.rules, roster: g.roster, registered: g.roster.filter((n) => reg[n]), result: x ? x.result : null, at: x ? x.at : 0 };
        if (url.searchParams.get("codes") === "1") {
          if (!(await isAdmin())) return fail(403, "admin_only");
          out.codes = {};
          for (const n of out.registered) out.codes[n] = reg[n].code;
        }
        return json(out);
      }

      // 모임 정보 수정 (주최자)
      if (p.length === 2 && req.method === "PUT") {
        if (!(await isAdmin())) return fail(403, "admin_only");
        const b = await body(req); if (!b) return fail(400, "bad_json");
        const meta = cleanMeta(b);
        if (meta.roster.length < 3) return fail(400, "roster_too_small");
        await env.MANITO.put(`g:${id}`, JSON.stringify({ ...g, ...meta }), { expirationTtl: TTL });
        return json({ ok: true });
      }

      // 참가 등록 (누구나, 명단에 있는 이름만, 덮어쓰기 금지)
      if (p[2] === "reg" && p.length === 3 && req.method === "POST") {
        const b = await body(req); if (!b) return fail(400, "bad_json");
        const name = cleanName(b.name), code = String(b.code || "");
        if (!g.roster.includes(name)) return fail(400, "not_in_roster");
        if (!CODE_RE.test(code)) return fail(400, "bad_code");
        if (await env.MANITO.get(`x:${id}`)) return fail(409, "already_drawn");
        if (await env.MANITO.get(`r:${id}:${name}`)) return fail(409, "already_registered");
        await env.MANITO.put(`r:${id}:${name}`, JSON.stringify({ code, t: Date.now() }), { expirationTtl: TTL });
        return json({ ok: true }, 201);
      }

      // 등록 삭제 (주최자, 다시 등록받을 때)
      if (p[2] === "reg" && p.length === 4 && req.method === "DELETE") {
        if (!(await isAdmin())) return fail(403, "admin_only");
        await env.MANITO.delete(`r:${id}:${cleanName(p[3])}`);
        return json({ ok: true });
      }

      // 추첨 결과 저장 (주최자)
      if (p[2] === "draw" && p.length === 3 && req.method === "POST") {
        if (!(await isAdmin())) return fail(403, "admin_only");
        const b = await body(req); if (!b) return fail(400, "bad_json");
        const result = String(b.result || ""), at = Number(b.at) || Date.now();
        if (!RESULT_RE.test(result)) return fail(400, "bad_result");
        await env.MANITO.put(`x:${id}`, JSON.stringify({ result, at }), { expirationTtl: TTL });
        return json({ ok: true, at });
      }

      // 초기화 (주최자): 등록과 결과 삭제, 모임 정보는 유지
      if (p[2] === "reset" && p.length === 3 && req.method === "POST") {
        if (!(await isAdmin())) return fail(403, "admin_only");
        for (const n of g.roster) await env.MANITO.delete(`r:${id}:${n}`);
        await env.MANITO.delete(`x:${id}`);
        return json({ ok: true });
      }

      return fail(404, "not_found");
    } catch (e) {
      return fail(500, "server_error");
    }
  },
};
