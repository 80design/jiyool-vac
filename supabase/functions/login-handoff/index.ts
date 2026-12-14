import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// 아이폰 홈 화면 앱에서 구글 로그인이 사파리 창으로 빠졌을 때, 그 창이 받은 일회용 코드를
// 앱이 가져가도록 10분 동안 맡아 둔다. 코드만으로는 로그인이 안 된다(PKCE 검증값은 앱에만 있음).
// { h, code } 또는 { h, error } : 맡기기 (처음 것만 남김)
// { h, take: true }            : 가져가기 (한 번 가져가면 지움)
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const TTL = 10 * 60e3;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let b: Record<string, unknown> = {};
  try { b = await req.json(); } catch { /* empty */ }
  const h = String(b.h ?? "");
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(h)) return json({ error: "bad request" }, 400);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const since = new Date(Date.now() - TTL).toISOString();
  await admin.from("login_handoff").delete().lt("at", since);

  if (b.take === true) {
    const { data } = await admin.from("login_handoff").delete().eq("h", h).gte("at", since).select("code,error").maybeSingle();
    if (!data) return json({ pending: true });
    return json(data.code ? { code: data.code } : { error: data.error || "error" });
  }

  const code = b.code == null ? null : String(b.code);
  const error = b.error == null ? null : String(b.error).slice(0, 300);
  if (code !== null && !/^[A-Za-z0-9-]{8,128}$/.test(code)) return json({ error: "bad request" }, 400);
  if (code === null && !error) return json({ error: "bad request" }, 400);
  const { error: e } = await admin.from("login_handoff").insert({ h, code, error: code ? null : error });
  if (e && !/duplicate/i.test(e.message)) return json({ error: "save failed" }, 500);
  return json({ ok: true });
});
