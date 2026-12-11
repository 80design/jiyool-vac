import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const FAMILY = "jiyul";
const EMAIL = "family-jiyul@jiyool-app.example.com";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

function sameText(a: string, b: string) {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const PIN = (Deno.env.get("FAMILY_PIN") ?? "").trim();
  if (!/^\d{4}$/.test(PIN)) return json({ error: "비밀번호가 아직 설정되지 않았어요." }, 503);

  const admin = createClient(url, service, { auth: { persistSession: false } });
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";

  // 시도 제한: 같은 곳에서 15분에 5번, 전체 1시간에 30번 틀리면 잠깐 막는다
  const since15 = new Date(Date.now() - 15 * 60e3).toISOString();
  const since60 = new Date(Date.now() - 60 * 60e3).toISOString();
  const { count: ipFails } = await admin.from("pin_attempts").select("id", { count: "exact", head: true })
    .eq("ip", ip).eq("ok", false).gte("at", since15);
  const { count: allFails } = await admin.from("pin_attempts").select("id", { count: "exact", head: true })
    .eq("ok", false).gte("at", since60);
  if ((ipFails ?? 0) >= 5) return json({ error: "여러 번 틀려서 15분 동안 잠겼어요.", locked: true }, 429);
  if ((allFails ?? 0) >= 30) return json({ error: "시도가 너무 많아 잠시 잠겼어요. 1시간 뒤 다시 해 주세요.", locked: true }, 429);

  let pin = "";
  try { pin = String((await req.json()).pin ?? ""); } catch { /* empty */ }
  const ok = /^\d{4}$/.test(pin) && sameText(pin, PIN);
  await admin.from("pin_attempts").insert({ ip, ok });
  if (!ok) return json({ error: "비밀번호가 맞지 않아요.", left: Math.max(0, 4 - (ipFails ?? 0)) }, 401);

  // 가족 계정 준비 (처음 한 번 만들고, 비밀번호는 서버에만 둔다)
  let { data: sec } = await admin.from("app_secrets").select("value").eq("name", "family_password").maybeSingle();
  let password = sec?.value as string | undefined;
  if (!password) {
    password = crypto.randomUUID() + crypto.randomUUID();
    const { error: ce } = await admin.auth.admin.createUser({
      email: EMAIL, password, email_confirm: true, app_metadata: { family: FAMILY },
    });
    if (ce && !/already/i.test(ce.message)) return json({ error: "계정 준비 실패: " + ce.message }, 500);
    if (ce) {
      const { data: list } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
      const u = list?.users.find((x) => x.email === EMAIL);
      if (!u) return json({ error: "계정을 찾지 못했어요." }, 500);
      await admin.auth.admin.updateUserById(u.id, { password, app_metadata: { family: FAMILY } });
    }
    await admin.from("app_secrets").upsert({ name: "family_password", value: password });
  }

  const pub = createClient(url, anon, { auth: { persistSession: false } });
  const { data, error } = await pub.auth.signInWithPassword({ email: EMAIL, password });
  if (error || !data.session) return json({ error: "로그인 실패: " + (error?.message ?? "") }, 500);
  const s = data.session;
  return json({ access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at });
});
