import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk";

// '바로 병원에 갈 증상' 카드의 맞춤 항목을 만든다.
// 앱이 진료·접종 기록을 모아 보내면, Claude가 지율이 기록에 맞는 응급 증상 몇 가지를 쓰고
// vax_records 'ai-urgent' 행(note=JSON {items, hash, at})에 저장한다. 기본 항목(고정)은 앱 코드에 있다.

const KEY = "ai-urgent";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      description: "지율이 기록에서 나온 맞춤 응급 증상. 0~3개.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["t", "basis"],
        properties: {
          t: { type: "string", description: "카드에 보일 한 줄. 증상과 행동. 50자 안팎. 관련 기록은 괄호로 짧게 붙인다. 예: '배꼽 주변이 붉게 붓고 고름이 나옴 (배꼽 염증)'" },
          basis: { type: "string", description: "근거가 된 기록. 예: '2025-01-15 영유아검진 소견'" },
        },
      },
    },
  },
};


// 아기 정보(출생일·이름 등)는 코드에 두지 않고 app_private 표(key 'app')에서 읽는다.
type Profile = { birth: string; desc: string; keywords: string[] };
// deno-lint-ignore no-explicit-any
async function loadProfile(admin: any, family: string): Promise<Profile> {
  const { data } = await admin.from("app_private").select("data").eq("family", family).eq("key", "app").maybeSingle();
  // deno-lint-ignore no-explicit-any
  const d = (data?.data ?? {}) as any;
  const birth = String(d.BIRTH ?? "");
  const who = [d.SEX, d.BABY].filter(Boolean).join(" ") || "아기";
  return { birth, desc: birth ? `${birth}에 태어난 ${who}` : who, keywords: Array.isArray(d.FN_KEYWORDS) ? d.FN_KEYWORDS.map(String) : [] };
}

// ── API 사용량 기록 (api_usage 표) ──
// 외부 API를 부를 때마다 성공·실패를 한 줄씩 남긴다. 숫자·모델명·짧은 오류 문구만 넣고 대화·받아쓴 글·이름은 넣지 않는다.
// 기록이 실패해도(표가 없거나 느려도) 맞춤 항목 만들기는 그대로 진행한다.
type Usage = {
  service: "openai" | "anthropic" | "google_drive"; model?: string | null; ok: boolean; error?: string | null;
  input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null; cache_write_tokens?: number | null;
  audio_seconds?: number | null; audio_seconds_source?: "api" | "file" | "estimate" | null;
};
type Log = (u: Usage) => Promise<void>;
const nn = (x: unknown) => (typeof x === "number" && isFinite(x) && x >= 0 ? Math.round(x) : null);
// deno-lint-ignore no-explicit-any
function usageLogger(admin: any, base: { family: string; function_name: string; visit_id?: string | null }): Log {
  return async (u) => {
    try {
      const row = { ...base, ...u, model: u.model ? String(u.model).slice(0, 80) : null, error: u.error ? String(u.error).slice(0, 200) : null };
      const ins = Promise.resolve(admin.from("api_usage").insert(row)).then((r: { error?: { message?: string } }) => {
        if (r?.error) console.error("api_usage insert", r.error.message);
      });
      await Promise.race([ins, new Promise((ok) => setTimeout(ok, 5000))]);
    } catch (e) { console.error("api_usage insert", String(e)); }
  };
}
// Anthropic 응답의 usage. 서버 쪽 대체 모델(fallbacks)이 돌았으면 usage.iterations에 시도마다 나오므로 시도별로 남긴다.
// deno-lint-ignore no-explicit-any
function claudeUsage(res: any, requested: string): Usage[] {
  const ok = res?.stop_reason !== "refusal" && res?.stop_reason !== "max_tokens";
  const err = ok ? null : String(res?.stop_reason);
  // deno-lint-ignore no-explicit-any
  const row = (u: any, model: string, okk: boolean, e: string | null): Usage => ({
    service: "anthropic", model, ok: okk, error: e,
    input_tokens: nn(u?.input_tokens), output_tokens: nn(u?.output_tokens),
    cache_read_tokens: nn(u?.cache_read_input_tokens), cache_write_tokens: nn(u?.cache_creation_input_tokens),
  });
  const its = Array.isArray(res?.usage?.iterations) ? res.usage.iterations : [];
  if (its.length > 1) {
    // deno-lint-ignore no-explicit-any
    return its.map((it: any, i: number) => {
      const last = i === its.length - 1;
      const model = String(it?.model ?? (last ? res?.model : null) ?? (it?.type === "fallback_message" ? "fallback" : requested));
      return row(it, model, last ? ok : false, last ? err : "refusal, fallback");
    });
  }
  return [row(res?.usage, String(res?.model ?? requested), ok, err)];
}
// SDK 오류에서 상태 코드와 종류만 뽑는다
// deno-lint-ignore no-explicit-any
const apiErr = (e: any) => (e?.status ? "HTTP " + e.status + (e?.error?.error?.type ? " " + e.error.error.type : "") : String(e?.name || "error")).slice(0, 120);

// 관리·관찰 항목 중 닫힌 것('해결', '마무리')은 맞춤 항목의 근거가 아니므로 Claude에 보내기 전에 뺀다.
// 앱의 COND_CLOSED와 같은 두 상태. 프롬프트 규칙에만 맡기지 않고 코드에서 거른다.
const CLOSED_STATUS = ["해결", "마무리"];
// deno-lint-ignore no-explicit-any
function openOnly(ctx: any): any {
  if (!ctx || typeof ctx !== "object" || !Array.isArray(ctx.conditions)) return ctx;
  return {
    ...ctx,
    // deno-lint-ignore no-explicit-any
    conditions: ctx.conditions.filter((c: any) => !CLOSED_STATUS.includes(String(c?.status ?? "").trim())),
  };
}

const system = (p: Profile) => `너는 소아과 진료 기록을 읽고 부모에게 '바로 병원에 갈 증상'을 알려 주는 도우미다. 아기는 ${p.desc}이다.
규칙:
- 카드에는 이미 기본 항목(모든 아기에게 해당하는 응급 증상)이 고정으로 있다. 너는 지율이 기록에서만 나오는 맞춤 항목을 0~3개 쓴다.
- 맞춤 항목의 근거는 다음 중 하나여야 한다: 지금 관리·관찰 중인 상태, 진료 기록에서 의사가 말한 '이러면 다시 오라'는 내용이나 주의 사항, 최근 7일 안에 맞았거나 앞으로 7일 안에 맞을 예방접종의 접종 후 이상반응.
- 기본 항목과 겹치는 내용(숨쉬기 힘듦, 경련, 처짐, 일반적인 열, 탈수, 구토·혈변, 반점)은 쓰지 않는다. 단, 기록 때문에 기준이 달라지는 경우(예: 접종 직후 숨쉬기 힘듦·얼굴 부음)는 쓴다.
- 의사가 말하지 않은 진단이나 병명을 새로 추측하지 않는다. 약 용량 같은 숫자는 기록에 있는 그대로만 쓴다.
- 해당하는 것이 없으면 빈 배열을 낸다. 억지로 채우지 않는다.
- 한국어로, 부모가 한눈에 읽을 수 있게 짧게 쓴다. 이모지는 쓰지 않는다. 119가 필요한 경우만 끝에 '→ 119'를 붙인다.`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const url = Deno.env.get("SUPABASE_URL")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const admin = createClient(url, service, { auth: { persistSession: false } });

  const { data: u } = await admin.auth.getUser(token);
  const family = u?.user?.app_metadata?.family;
  if (!family) return json({ error: "로그인이 필요해요." }, 401);

  let body: { hash?: string; today?: string; base?: string[]; ctx?: unknown } = {};
  try { body = await req.json(); } catch { /* empty */ }
  const hash = String(body.hash ?? "").slice(0, 64);
  const ctx = JSON.stringify(openOnly(body.ctx ?? {}));
  if (!hash || ctx.length < 10) return json({ error: "기록이 비어 있어요." }, 400);
  if (ctx.length > 120000) return json({ error: "기록이 너무 길어요." }, 413);

  // 같은 기록으로 이미 만든 목록이 있으면 다시 만들지 않는다
  const { data: cur } = await admin.from("vax_records").select("note").eq("family", family).eq("item_key", KEY).maybeSingle();
  try { const c = JSON.parse(cur?.note || "{}"); if (c.hash === hash && Array.isArray(c.items)) return json(c); } catch { /* new */ }

  if (!Deno.env.get("ANTHROPIC_API_KEY")) return json({ error: "API 키가 설정되지 않았어요." }, 500);
  try {
    const client = new Anthropic();
    const MODEL = "claude-opus-5-5";
    const log = usageLogger(admin, { family, function_name: "urgent-care" });
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      system: system(await loadProfile(admin, family)),
      messages: [{
        role: "user",
        content: `오늘: ${body.today || new Date().toISOString().slice(0, 10)}\n\n카드의 기본 항목(고정, 겹치지 않게):\n${(body.base || []).map((t) => "- " + t).join("\n")}\n\n<기록>\n${ctx}\n</기록>\n\n맞춤 항목을 규칙대로 만들어 줘.`,
      }],
    // deno-lint-ignore no-explicit-any
    } as any).catch(async (e: unknown) => {
      await log({ service: "anthropic", model: MODEL, ok: false, error: apiErr(e) });
      throw e;
    });
    for (const u of claudeUsage(res, MODEL)) await log(u);
    if (res.stop_reason === "refusal") throw new Error("목록을 만들지 못했어요 (거절됨).");
    // deno-lint-ignore no-explicit-any
    const text = (res.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("");
    const out = JSON.parse(text);
    const items = (Array.isArray(out.items) ? out.items : []).slice(0, 3)
      .map((x: { t?: string; basis?: string }) => ({ t: String(x.t || "").trim().slice(0, 120), basis: String(x.basis || "").trim().slice(0, 80) }))
      .filter((x: { t: string }) => x.t);
    const note = { items, hash, at: new Date().toISOString() };
    const { error } = await admin.from("vax_records").upsert({
      family, item_key: KEY, done: true, date: note.at.slice(0, 10), hospital: "", note: JSON.stringify(note), updated_at: note.at,
    }, { onConflict: "family,item_key" });
    if (error) throw new Error("저장하지 못했어요: " + error.message);
    return json(note);
  } catch (e) {
    console.error("urgent-care", String(e));
    return json({ error: String((e as Error).message ?? e).slice(0, 300) }, 500);
  }
});
