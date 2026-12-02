// 우리끼리 마니또 API (Cloudflare Worker + KV)  · 버전 2 (개인 초대 링크)
// KV 바인딩 이름: MANITO
// 서버에는 잠긴 데이터만 저장된다. 누가 누구의 마니또인지는 서버도 주최자도 모른다.
//
// 키 구조
//   g:<id>          모임 {title, rules, roster, tokens:{이름:초대토큰}, keyHash, created}
//   r:<id>:<name>   참가 등록 {pub, salt, wrap, vh, t}
//                     pub  : 결과를 잠글 때 쓰는 공개 열쇠 (주최자에게 줌)
//                     wrap : 비밀번호로 잠근 개인 열쇠 (결과 확인 때만, 비밀번호 확인값이 맞아야 줌)
//                     vh   : 비밀번호 확인값의 해시
//   f:<id>:<name>   비밀번호 틀린 횟수 {n}
//   x:<id>          추첨 결과 {result, at}

const ID_RE = /^[a-z0-9]{8}$/;
const TOK_RE = /^[a-z0-9]{12}$/;
const B64 = (min, max) => new RegExp(`^[A-Za-z0-9_-]{${min},${max}}$`);
const PUB_RE = B64(80, 100), SALT_RE = B64(16, 32), VER_RE = B64(40, 48);
const WRAP_RE = /^[A-Za-z0-9_-]{12,24}\.[A-Za-z0-9_-]{100,400}$/;
const RESULT_RE = /^MNT2X\.[A-Za-z0-9_\-.~]{100,200000}$/;
const TTL = 60 * 60 * 24 * 120; // 120일 뒤 자동 삭제
const MAX_FAIL = 5;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,X-Admin-Key",
  "Access-Control-Max-Age": "86400",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const fail = (status, error, extra) => json({ error, ...(extra || {}) }, status);

const rand = (n) => {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  while (s.length < n) for (const x of crypto.getRandomValues(new Uint8Array(n))) if (x < 252 && s.length < n) s += abc[x % 36];
  return s;
};
const sha = async (s) => {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...h].map((x) => x.toString(16).padStart(2, "0")).join("");
};
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const cleanName = (s) => String(s || "").replace(/\s+/g, "").slice(0, 20);
const cleanMeta = (b) => ({
  title: String(b.title || "").trim().slice(0, 30),
  rules: (Array.isArray(b.rules) ? b.rules : []).map((r) => String(r).trim().slice(0, 80)).filter(Boolean).slice(0, 6),
  roster: [...new Set((Array.isArray(b.roster) ? b.roster : []).map(cleanName).filter(Boolean))].slice(0, 50),
});
const tokensFor = (roster, old = {}) => Object.fromEntries(roster.map((n) => [n, old[n] || rand(12)]));

async function body(req) {
  try { return await req.json(); } catch (e) { return null; }
}
// 목록 조회(list)는 무료 요금제에서 하루 1,000번 제한이라, 명단의 이름별로 읽는다.
async function regs(env, id, roster) {
  const got = await Promise.all(roster.map((n) => env.MANITO.get(`r:${id}:${n}`)));
  const out = {}; roster.forEach((n, i) => { if (got[i]) out[n] = JSON.parse(got[i]); });
  return out;
}
const fails = async (env, id, name) => (JSON.parse((await env.MANITO.get(`f:${id}:${name}`)) || "null") || { n: 0 }).n;
async function wipe(env, id, name) {
  await env.MANITO.delete(`r:${id}:${name}`);
  await env.MANITO.delete(`f:${id}:${name}`);
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    const p = url.pathname.replace(/\/+$/, "").split("/").filter(Boolean).map(decodeURIComponent);
    try {
      if (!p.length) return json({ ok: true, service: "manito", v: 2 });
      if (p[0] !== "g") return fail(404, "not_found");

      // 모임 만들기 → 관리 비밀키와 친구별 초대 토큰
      if (p.length === 1 && req.method === "POST") {
        const b = await body(req); if (!b) return fail(400, "bad_json");
        const meta = cleanMeta(b);
        if (meta.roster.length < 3) return fail(400, "roster_too_small");
        const id = rand(8), key = rand(24), tokens = tokensFor(meta.roster);
        await env.MANITO.put(`g:${id}`, JSON.stringify({ ...meta, tokens, keyHash: await sha(key), created: Date.now() }), { expirationTtl: TTL });
        return json({ id, key, tokens }, 201);
      }

      const id = p[1];
      if (!ID_RE.test(id || "")) return fail(400, "bad_id");
      const raw = await env.MANITO.get(`g:${id}`);
      if (!raw) return fail(404, "no_group");
      const g = JSON.parse(raw);
      const isAdmin = async () => (await sha(req.headers.get("X-Admin-Key") || "")) === g.keyHash;
      const tokenName = (t) => (TOK_RE.test(t || "") ? Object.keys(g.tokens).find((n) => g.tokens[n] === t) || "" : "");
      const x = async () => JSON.parse((await env.MANITO.get(`x:${id}`)) || "null");

      // 모임 상태 (누구나): 제목·규칙·명단·등록한 이름·결과
      //   ?t=<토큰> 이면 그 토큰의 이름(me)도 알려준다
      //   ?admin=1 + 비밀키 이면 초대 토큰과 공개 열쇠도 준다 (잠긴 개인 열쇠는 주지 않는다)
      if (p.length === 2 && req.method === "GET") {
        const reg = await regs(env, id, g.roster), xr = await x();
        const out = { id, title: g.title, rules: g.rules, roster: g.roster, registered: g.roster.filter((n) => reg[n]), result: xr ? xr.result : null, at: xr ? xr.at : 0 };
        const t = url.searchParams.get("t");
        if (t) { out.me = tokenName(t); if (!out.me) return fail(404, "bad_token"); }
        if (url.searchParams.get("admin") === "1") {
          if (!(await isAdmin())) return fail(403, "admin_only");
          out.tokens = g.tokens; out.pubs = {};
          for (const n of out.registered) out.pubs[n] = reg[n].pub;
        }
        return json(out);
      }

      // 모임 정보 수정 (주최자). 명단에서 빠진 사람의 등록은 지운다.
      if (p.length === 2 && req.method === "PUT") {
        if (!(await isAdmin())) return fail(403, "admin_only");
        const b = await body(req); if (!b) return fail(400, "bad_json");
        const meta = cleanMeta(b);
        if (meta.roster.length < 3) return fail(400, "roster_too_small");
        const gone = g.roster.filter((n) => !meta.roster.includes(n));
        if (gone.length && (await x())) return fail(409, "already_drawn");
        for (const n of gone) await wipe(env, id, n);
        const tokens = tokensFor(meta.roster, g.tokens);
        await env.MANITO.put(`g:${id}`, JSON.stringify({ ...g, ...meta, tokens }), { expirationTtl: TTL });
        return json({ ok: true, tokens });
      }

      // 참가 등록 (초대 토큰으로만, 덮어쓰기 금지)
      if (p[2] === "reg" && p.length === 3 && req.method === "POST") {
        const b = await body(req); if (!b) return fail(400, "bad_json");
        const name = tokenName(b.t);
        if (!name) return fail(404, "bad_token");
        if (!PUB_RE.test(b.pub || "") || !SALT_RE.test(b.salt || "") || !WRAP_RE.test(b.wrap || "") || !VER_RE.test(b.ver || "")) return fail(400, "bad_code");
        if (await x()) return fail(409, "already_drawn");
        if (await env.MANITO.get(`r:${id}:${name}`)) return fail(409, "already_registered");
        await env.MANITO.put(`r:${id}:${name}`, JSON.stringify({ pub: b.pub, salt: b.salt, wrap: b.wrap, vh: await sha(b.ver), t: Date.now() }), { expirationTtl: TTL });
        return json({ ok: true, name }, 201);
      }

      // 결과 확인 1단계 (누구나): 비밀번호 계산에 쓰는 소금값과 남은 기회
      if (p[2] === "salt" && p.length === 4 && req.method === "GET") {
        const name = cleanName(p[3]);
        const r = JSON.parse((await env.MANITO.get(`r:${id}:${name}`)) || "null");
        if (!r) return fail(404, "not_registered");
        const n = await fails(env, id, name);
        return json({ salt: r.salt, left: Math.max(0, MAX_FAIL - n) });
      }

      // 결과 확인 2단계 (누구나): 비밀번호 확인값이 맞으면 잠긴 개인 열쇠를 준다. 5번 틀리면 잠김.
      if (p[2] === "open" && p.length === 3 && req.method === "POST") {
        const b = await body(req); if (!b) return fail(400, "bad_json");
        const name = cleanName(b.name);
        const r = JSON.parse((await env.MANITO.get(`r:${id}:${name}`)) || "null");
        if (!r) return fail(404, "not_registered");
        if (!VER_RE.test(b.ver || "")) return fail(400, "bad_code");
        const n = await fails(env, id, name);
        if (n >= MAX_FAIL) return fail(423, "locked", { left: 0 });
        if (!same(await sha(b.ver), r.vh)) {
          await env.MANITO.put(`f:${id}:${name}`, JSON.stringify({ n: n + 1 }), { expirationTtl: TTL });
          return fail(401, "wrong_pw", { left: Math.max(0, MAX_FAIL - n - 1) });
        }
        return json({ wrap: r.wrap });
      }

      // 등록 삭제 (주최자, 추첨 전에 다시 등록받을 때)
      if (p[2] === "reg" && p.length === 4 && req.method === "DELETE") {
        if (!(await isAdmin())) return fail(403, "admin_only");
        if (await x()) return fail(409, "already_drawn");
        await wipe(env, id, cleanName(p[3]));
        return json({ ok: true });
      }

      // 추첨 결과 저장 (주최자)
      if (p[2] === "draw" && p.length === 3 && req.method === "POST") {
        if (!(await isAdmin())) return fail(403, "admin_only");
        const b = await body(req); if (!b) return fail(400, "bad_json");
        const result = String(b.result || ""), at = Number(b.at) || Date.now();
        if (!RESULT_RE.test(result)) return fail(400, "bad_result");
        if (await x()) return fail(409, "already_drawn");
        await env.MANITO.put(`x:${id}`, JSON.stringify({ result, at }), { expirationTtl: TTL });
        return json({ ok: true, at });
      }

      // 초기화 (주최자): 등록·틀린 횟수·결과 삭제, 모임 정보와 초대 링크는 유지
      if (p[2] === "reset" && p.length === 3 && req.method === "POST") {
        if (!(await isAdmin())) return fail(403, "admin_only");
        for (const n of g.roster) await wipe(env, id, n);
        await env.MANITO.delete(`x:${id}`);
        return json({ ok: true });
      }

      return fail(404, "not_found");
    } catch (e) {
      return fail(500, "server_error");
    }
  },
};
