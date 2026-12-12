import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk";

// '바로 병원에 갈 증상' 카드의 맞춤 항목을 만든다.
// 앱이 진료·접종 기록을 모아 보내면, Claude가 지율이 기록에 맞는 응급 증상 몇 가지를 쓰고
// vax_records 'ai-urgent' 행(note=JSON {items, hash, at})에 저장한다. 기본 항목(고정)은 앱 코드에 있다.

const BIRTH = "2026-06-29";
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
          t: { type: "string", description: "카드에 보일 한 줄. 증상과 행동. 50자 안팎. 관련 기록은 괄호로 짧게 붙인다. 예: '소변 볼 때 심하게 울거나 소변에 피·고름이 보임 (소음순 유착)'" },
          basis: { type: "string", description: "근거가 된 기록. 예: '2026-12-11 영유아검진 소견'" },
        },
      },
    },
  },
};

const SYSTEM = `너는 소아과 진료 기록을 읽고 부모에게 '바로 병원에 갈 증상'을 알려 주는 도우미다. 아기는 ${BIRTH}에 태어난 여아 박지율이다.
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
  const ctx = JSON.stringify(body.ctx ?? {});
  if (!hash || ctx.length < 10) return json({ error: "기록이 비어 있어요." }, 400);
  if (ctx.length > 120000) return json({ error: "기록이 너무 길어요." }, 413);

  // 같은 기록으로 이미 만든 목록이 있으면 다시 만들지 않는다
  const { data: cur } = await admin.from("vax_records").select("note").eq("family", family).eq("item_key", KEY).maybeSingle();
  try { const c = JSON.parse(cur?.note || "{}"); if (c.hash === hash && Array.isArray(c.items)) return json(c); } catch { /* new */ }

  if (!Deno.env.get("ANTHROPIC_API_KEY")) return json({ error: "API 키가 설정되지 않았어요." }, 500);
  try {
    const client = new Anthropic();
    const res = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 8000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      system: SYSTEM,
      messages: [{
        role: "user",
        content: `오늘: ${body.today || new Date().toISOString().slice(0, 10)}\n\n카드의 기본 항목(고정, 겹치지 않게):\n${(body.base || []).map((t) => "- " + t).join("\n")}\n\n<기록>\n${ctx}\n</기록>\n\n맞춤 항목을 규칙대로 만들어 줘.`,
      }],
    // deno-lint-ignore no-explicit-any
    } as any);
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
