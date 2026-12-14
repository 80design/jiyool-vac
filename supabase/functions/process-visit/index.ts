import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// 받아쓰기 힌트 단어. 아기 기록에서만 나오는 단어는 app_private 의 FN_KEYWORDS 에서 더한다.
const KEYWORDS = ["지율", "헥사심", "폐렴구균", "로타", "BCG", "B형간염", "니르세비맙", "아세트아미노펜", "이부프로펜",
  "해열제", "이유식", "분유", "영유아건강검진", "백분위", "머리둘레", "황달"];

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "summary", "sections"],
  properties: {
    title: { type: "string", description: "진료 제목. 짧게. 예: '감기 진료', '6개월 예방접종 (3차)'" },
    summary: { type: "string", description: "카드에 보일 한두 문장 요약" },
    sections: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["h", "items"],
        properties: {
          h: { type: "string", description: "소제목: 진찰 소견, 의사 설명, 처방·약, 생활 안내, 후속 조치, 확인 필요 중에서" },
          items: { type: "array", items: { type: "string" } },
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

const system = (p: Profile) => `너는 부모가 소아과 진료실에서 녹음한 대화의 받아쓴 글을 정리하는 도우미다. 아기는 ${p.desc}이다.
정리 규칙:
- 한국어 평서문으로, 부모가 나중에 다시 읽기 쉽게 쓴다. 이모지는 쓰지 않는다.
- 녹취에 있는 내용만 쓴다. 들리지 않거나 애매한 부분은 지어내지 말고 '확인 필요' 소제목에 따로 적는다.
- 약 이름, 용량(ml, mg), 횟수, 다음 방문 날짜, 키·몸무게 같은 숫자는 들린 그대로 정확히 옮긴다. 받아쓰기가 틀렸을 수 있는 숫자나 약 이름은 '확인 필요'에도 적는다.
- 소제목은 내용이 있을 때만 쓴다: 진찰 소견, 의사 설명, 처방·약, 생활 안내, 후속 조치, 확인 필요.
- 각 항목은 한 문장 안팎으로 짧게 쓴다.
- 의사의 판단과 부모의 말은 구분한다. 진단을 새로 추측하지 않는다.`;

function ageAt(BIRTH: string, date: string) {
  const b = new Date(BIRTH + "T00:00:00"), d = new Date(date + "T00:00:00");
  return Math.round((d.getTime() - b.getTime()) / 86400000);
}

async function transcribe(blob: Blob, mime: string, extra: string[]) {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) throw new Error("받아쓰기 API 키가 설정되지 않았어요.");
  const ext = /mp4|m4a|aac/.test(mime) ? "m4a" : /webm/.test(mime) ? "webm" : /ogg/.test(mime) ? "ogg" : /wav/.test(mime) ? "wav" : /mpeg|mp3/.test(mime) ? "mp3" : "m4a";
  const send = async (model: string) => {
    const fd = new FormData();
    fd.append("model", model);
    fd.append("file", new File([blob], "visit." + ext, { type: mime || "audio/mp4" }));
    fd.append("response_format", "json");
    fd.append("prompt", "소아과 진료실에서 의사와 부모가 아기(지율이)의 진료에 대해 나누는 대화.");
    if (model === "gpt-transcribe") {
      fd.append("languages[]", "ko");
      KEYWORDS.concat(extra).forEach((k) => fd.append("keywords[]", k));
    } else {
      fd.append("language", "ko");
    }
    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST", headers: { Authorization: "Bearer " + key }, body: fd,
    });
    const txt = await res.text();
    if (!res.ok) throw new Error(model + " " + res.status + " " + txt.slice(0, 200));
    return String(JSON.parse(txt).text ?? "");
  };
  try { return await send("gpt-transcribe"); }
  catch (e) {
    console.error("gpt-transcribe failed, fallback whisper-1", String(e));
    return await send("whisper-1");
  }
}

async function summarize(transcript: string, v: Record<string, string>, p: Profile) {
  if (!Deno.env.get("ANTHROPIC_API_KEY")) throw new Error("요약 API 키가 설정되지 않았어요.");
  const client = new Anthropic();
  const res = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
    system: system(p),
    messages: [{
      role: "user",
      content: `진료일: ${v.date} (생후 ${ageAt(p.birth, v.date)}일)\n병원: ${v.hospital || "(입력 없음)"}\n종류: ${v.kind}\n부모가 적은 제목: ${v.title || "(없음)"}\n\n<녹취>\n${transcript}\n</녹취>\n\n위 녹취를 규칙대로 정리해 줘.`,
    }],
  // deno-lint-ignore no-explicit-any
  } as any);
  if (res.stop_reason === "refusal") throw new Error("요약을 만들지 못했어요 (거절됨).");
  if (res.stop_reason === "max_tokens") throw new Error("요약이 너무 길어 중간에 끊겼어요.");
  // deno-lint-ignore no-explicit-any
  const text = (res.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("");
  return JSON.parse(text);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const url = Deno.env.get("SUPABASE_URL")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const admin = createClient(url, service, { auth: { persistSession: false } });

  const { data: u } = await admin.auth.getUser(token);
  const family = u?.user?.app_metadata?.family;
  if (!family) return json({ error: "로그인이 필요해요." }, 401);

  let body: { id?: string; stage?: string } = {};
  try { body = await req.json(); } catch { /* empty */ }
  const id = String(body.id ?? "");
  const stage = body.stage === "summarize" ? "summarize" : "transcribe";
  const { data: v } = await admin.from("visits").select("*").eq("id", id).eq("family", family).maybeSingle();
  if (!v) return json({ error: "기록을 찾지 못했어요." }, 404);
  if (stage === "transcribe" && !v.audio_path) return json({ error: "녹음 파일이 없어요." }, 400);

  const set = (patch: Record<string, unknown>) =>
    admin.from("visits").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);

  const work = async () => {
    try {
      if (stage === "transcribe") {
        await set({ status: "transcribing", error: null });
        const { data: file, error } = await admin.storage.from("visit-audio").download(v.audio_path);
        if (error || !file) throw new Error("녹음 파일을 열지 못했어요.");
        if (file.size > 25 * 1024 * 1024) throw new Error("녹음 파일이 25MB보다 커서 받아쓸 수 없어요.");
        const text = await transcribe(file, v.audio_mime || file.type, (await loadProfile(admin, family)).keywords);
        if (!text.trim()) throw new Error("녹음에서 말소리를 찾지 못했어요.");
        await set({ status: "summarizing", transcript: text });
        // 드라이브 백업은 별도 함수가 맡는다. 실패해도 받아쓰기와 요약은 계속 진행한다.
        await fetch(url + "/functions/v1/drive-backup", {
          method: "POST",
          headers: { Authorization: auth, "Content-Type": "application/json", apikey: Deno.env.get("SUPABASE_ANON_KEY")! },
          body: JSON.stringify({ id }),
        }).catch((e) => console.error("drive-backup call", String(e)));
        // 요약은 새 호출로 넘겨 실행 시간을 나눈다
        await fetch(url + "/functions/v1/process-visit", {
          method: "POST",
          headers: { Authorization: auth, "Content-Type": "application/json", apikey: Deno.env.get("SUPABASE_ANON_KEY")! },
          body: JSON.stringify({ id, stage: "summarize" }),
        });
      } else {
        if (!v.transcript) throw new Error("받아쓴 글이 없어요.");
        await set({ status: "summarizing", error: null });
        const s = await summarize(v.transcript, v, await loadProfile(admin, family));
        await set({ status: "done", summary: s, title: v.title || s.title || "" });
      }
    } catch (e) {
      console.error(stage, String(e));
      await set({ status: "error", error: String((e as Error).message ?? e).slice(0, 300) });
    }
  };
  EdgeRuntime.waitUntil(work());
  return json({ ok: true, stage }, 202);
});
