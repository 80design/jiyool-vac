import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk";
import { notify } from "./notify.ts";
import { summaryLines } from "./text.ts";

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
    summary: { type: "string", description: "카드에 보일 요약. 최대 3줄, 줄바꿈 문자로 나눈다. 한 줄은 한글 20자 이내의 짧은 메모체. 짧은 진료는 1~2줄" },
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
- 한국어로, 부모가 나중에 다시 읽기 쉽게 쓴다. summary를 뺀 나머지는 평서문으로 쓴다. 이모지는 쓰지 않는다.
- 녹취에 있는 내용만 쓴다. 들리지 않거나 애매한 부분은 지어내지 말고 '확인 필요' 소제목에 따로 적는다.
- 약 이름, 용량(ml, mg), 횟수, 다음 방문 날짜, 키·몸무게 같은 숫자는 들린 그대로 정확히 옮긴다. 받아쓰기가 틀렸을 수 있는 숫자나 약 이름은 '확인 필요'에도 적는다.
- 소제목은 내용이 있을 때만 쓴다: 진찰 소견, 의사 설명, 처방·약, 생활 안내, 후속 조치, 확인 필요.
- 각 항목은 한 문장 안팎으로 짧게 쓴다.
- summary는 최대 3줄이다. 내용이 적으면 억지로 3줄을 채우지 않는다.
- summary의 한 줄은 휴대폰 화면 한 줄에 들어가게 한글 20자 이내로 쓴다. 공백, 숫자, 영문, 기호는 반 글자로 센다.
- summary는 문장으로 풀어 쓰지 않고 "아침·저녁 하루 2번", "기침 지속, 열 없음"처럼 짧은 메모체로 끝맺는다. 약 이름, 용량, 날짜, 숫자는 들린 그대로 둔다.
- summary가 한도를 넘으면 뜻이 바뀌게 줄여 쓰지 말고 덜 중요한 내용을 뺀다.
- 의사의 판단과 부모의 말은 구분한다. 진단을 새로 추측하지 않는다.`;

// ── API 사용량 기록 (api_usage 표) ──
// 외부 API를 부를 때마다 성공·실패를 한 줄씩 남긴다. 숫자·모델명·짧은 오류 문구만 넣고 대화·받아쓴 글·이름은 넣지 않는다.
// 기록이 실패해도(표가 없거나 느려도) 받아쓰기·요약은 그대로 진행한다.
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

// 녹음 길이(초). 받아쓰기 응답에 길이가 없을 때(토큰으로 usage가 오는 모델) 파일 머리에서 읽는다.
// mp4/m4a는 mvhd(조각 mp4는 mehd), wav는 data 크기, webm은 Info의 Duration. 못 읽으면 앱 녹음 비트레이트(64kbps)로 추정한다.
function audioDuration(b: Uint8Array): { s: number; src: "file" | "estimate" } | null {
  try {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const str = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
    const find = (sig: number[], from: number, to: number) => {
      to = Math.min(to, b.length - sig.length);
      outer: for (let i = from; i <= to; i++) { for (let j = 0; j < sig.length; j++) if (b[i + j] !== sig[j]) continue outer; return i; }
      return -1;
    };
    const good = (s: number) => isFinite(s) && s > 0 && s < 6 * 3600;
    if (b.length > 12 && str(4, 4) === "ftyp") {
      const mv = find([0x6d, 0x76, 0x68, 0x64], 0, b.length); // mvhd
      if (mv >= 4 && mv + 36 <= b.length) {
        const v1 = b[mv + 4] === 1;
        const ts = dv.getUint32(mv + (v1 ? 24 : 16));
        const du = v1 ? Number(dv.getBigUint64(mv + 28)) : dv.getUint32(mv + 20);
        if (ts > 0 && du > 0 && du !== 0xffffffff && good(du / ts)) return { s: du / ts, src: "file" };
        const me = find([0x6d, 0x65, 0x68, 0x64], mv, b.length); // mehd
        if (ts > 0 && me >= 0 && me + 20 <= b.length) {
          const fd = b[me + 4] === 1 ? Number(dv.getBigUint64(me + 8)) : dv.getUint32(me + 8);
          if (good(fd / ts)) return { s: fd / ts, src: "file" };
        }
      }
    } else if (b.length > 44 && str(0, 4) === "RIFF" && str(8, 4) === "WAVE") {
      const rate = dv.getUint32(28, true);
      for (let i = 12; i + 8 <= b.length;) {
        const sz = dv.getUint32(i + 4, true);
        if (str(i, 4) === "data") { const s = Math.min(sz, b.length - i - 8) / rate; if (rate > 0 && good(s)) return { s, src: "file" }; break; }
        i += 8 + sz + (sz % 2);
      }
    } else if (b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
      const lim = Math.min(b.length, 65536);
      let scale = 1e6;
      const t = find([0x2a, 0xd7, 0xb1], 0, lim);
      if (t >= 0) { const n = b[t + 3] & 0x0f; if (b[t + 3] >= 0x81 && b[t + 3] <= 0x88) { let x = 0; for (let k = 0; k < n; k++) x = x * 256 + b[t + 4 + k]; if (x > 0) scale = x; } }
      const d = find([0x44, 0x89], 0, lim);
      if (d >= 0 && (b[d + 2] === 0x84 || b[d + 2] === 0x88)) {
        const raw = b[d + 2] === 0x84 ? dv.getFloat32(d + 3) : dv.getFloat64(d + 3);
        const s = raw * scale / 1e9;
        if (good(s)) return { s, src: "file" };
      }
    }
    if (b.length > 0) return { s: b.length * 8 / 64000, src: "estimate" };
  } catch (e) { console.error("audioDuration", String(e)); }
  return null;
}

function ageAt(BIRTH: string, date: string) {
  const b = new Date(BIRTH + "T00:00:00"), d = new Date(date + "T00:00:00");
  return Math.round((d.getTime() - b.getTime()) / 86400000);
}

async function transcribe(blob: Blob, mime: string, extra: string[], log: Log) {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) throw new Error("받아쓰기 API 키가 설정되지 않았어요.");
  const ext = /mp4|m4a|aac/.test(mime) ? "m4a" : /webm/.test(mime) ? "webm" : /ogg/.test(mime) ? "ogg" : /wav/.test(mime) ? "wav" : /mpeg|mp3/.test(mime) ? "mp3" : "m4a";
  let dur: { s: number; src: "file" | "estimate" } | null = null;
  try { dur = audioDuration(new Uint8Array(await blob.arrayBuffer())); } catch (e) { console.error("audio length", String(e)); }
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
    let res: Response;
    try {
      res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST", headers: { Authorization: "Bearer " + key }, body: fd,
      });
    } catch (e) {
      await log({ service: "openai", model, ok: false, error: "network " + String((e as Error)?.name || "error") });
      throw e;
    }
    const txt = await res.text();
    if (!res.ok) {
      let code = "";
      try { code = String(JSON.parse(txt)?.error?.code || JSON.parse(txt)?.error?.type || ""); } catch { /* not json */ }
      await log({ service: "openai", model, ok: false, error: ("HTTP " + res.status + " " + code).trim() });
      throw new Error(model + " " + res.status + " " + txt.slice(0, 200));
    }
    // deno-lint-ignore no-explicit-any
    let j: any;
    try { j = JSON.parse(txt); } catch (e) {
      await log({ service: "openai", model, ok: false, error: "bad json" });
      throw e;
    }
    // usage: {type:"duration", seconds} 또는 {type:"tokens", input_tokens, output_tokens, ...} (OpenAI API 문서)
    const u = j?.usage;
    const api = u?.type === "duration" && typeof u.seconds === "number" ? u.seconds : null;
    await log({
      service: "openai", model, ok: true,
      input_tokens: u?.type === "tokens" ? nn(u.input_tokens) : null,
      output_tokens: u?.type === "tokens" ? nn(u.output_tokens) : null,
      audio_seconds: api != null ? Math.round(api * 100) / 100 : dur ? Math.round(dur.s * 100) / 100 : null,
      audio_seconds_source: api != null ? "api" : dur ? dur.src : null,
    });
    return String(j.text ?? "");
  };
  try { return await send("gpt-transcribe"); }
  catch (e) {
    console.error("gpt-transcribe failed, fallback whisper-1", String(e));
    return await send("whisper-1");
  }
}

async function summarize(transcript: string, v: Record<string, string>, p: Profile, log: Log) {
  if (!Deno.env.get("ANTHROPIC_API_KEY")) throw new Error("요약 API 키가 설정되지 않았어요.");
  const client = new Anthropic();
  const MODEL = "claude-opus-5-5";
  const res = await client.beta.messages.create({
    model: MODEL,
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
  } as any).catch(async (e: unknown) => {
    await log({ service: "anthropic", model: MODEL, ok: false, error: apiErr(e) });
    throw e;
  });
  for (const u of claudeUsage(res, MODEL)) await log(u);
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

  const log = usageLogger(admin, { family, function_name: "process-visit", visit_id: id });
  const work = async () => {
    try {
      if (stage === "transcribe") {
        await set({ status: "transcribing", error: null });
        const { data: file, error } = await admin.storage.from("visit-audio").download(v.audio_path);
        if (error || !file) throw new Error("녹음 파일을 열지 못했어요.");
        if (file.size > 25 * 1024 * 1024) throw new Error("녹음 파일이 25MB보다 커서 받아쓸 수 없어요.");
        const text = await transcribe(file, v.audio_mime || file.type, (await loadProfile(admin, family)).keywords, log);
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
        const s = await summarize(v.transcript, v, await loadProfile(admin, family), log);
        s.summary = summaryLines(s.summary);
        s.sumBy = "ai"; // AI가 만든 요약. 사람이 본문을 고치면 앱이 다시 만든다
        await set({ status: "done", summary: s, title: v.title || s.title || "" });
        await notify(admin, family, { ...v, summary: s, title: v.title || s.title || "" }, "visit_done");
      }
    } catch (e) {
      console.error(stage, String(e));
      await set({ status: "error", error: String((e as Error).message ?? e).slice(0, 300) });
      await notify(admin, family, v, "visit_error");
    }
  };
  EdgeRuntime.waitUntil(work());
  return json({ ok: true, stage }, 202);
});
