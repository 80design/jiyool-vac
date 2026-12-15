import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const FOLDER = "지율이 진료녹음";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ── API 사용량 기록 (api_usage 표) ──
// 외부 API를 부를 때마다 성공·실패를 한 줄씩 남긴다. 숫자·모델명·짧은 오류 문구만 넣고 대화·받아쓴 글·이름은 넣지 않는다.
// 기록이 실패해도(표가 없거나 느려도) 백업은 그대로 진행한다.
type Usage = {
  service: "openai" | "anthropic" | "google_drive"; model?: string | null; ok: boolean; error?: string | null;
  input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null; cache_write_tokens?: number | null;
  audio_seconds?: number | null; audio_seconds_source?: "api" | "file" | "estimate" | null;
};
type Log = (u: Usage) => Promise<void>;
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
// 구글 API 호출 하나를 부르고 결과(성공·실패, 상태 코드)만 남긴다. 드라이브는 무료라 호출 수만 센다.
async function gfetch(log: Log, op: string, url: string, init?: RequestInit) {
  let r: Response;
  try { r = await fetch(url, init); } catch (e) {
    await log({ service: "google_drive", model: op, ok: false, error: "network " + String((e as Error)?.name || "error") });
    throw e;
  }
  await log({ service: "google_drive", model: op, ok: r.ok, error: r.ok ? null : "HTTP " + r.status });
  return r;
}

async function accessToken(log: Log) {
  const id = Deno.env.get("GOOGLE_CLIENT_ID"), secret = Deno.env.get("GOOGLE_CLIENT_SECRET"), refresh = Deno.env.get("GOOGLE_REFRESH_TOKEN");
  if (!id || !secret || !refresh) throw new Error("드라이브 연결 정보가 설정되지 않았어요.");
  const r = await gfetch(log, "oauth.token", "https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: "refresh_token" }),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error("드라이브 로그인에 실패했어요: " + (j.error_description || j.error || r.status));
  return j.access_token as string;
}

async function folderId(at: string, log: Log) {
  const h = { Authorization: "Bearer " + at };
  const q = encodeURIComponent(`name='${FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const r = await gfetch(log, "files.list", `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&spaces=drive`, { headers: h });
  const j = await r.json();
  if (!r.ok) throw new Error("드라이브 폴더 조회 실패 " + r.status);
  if (j.files?.length) return j.files[0].id as string;
  const c = await gfetch(log, "files.create", "https://www.googleapis.com/drive/v3/files?fields=id", {
    method: "POST", headers: { ...h, "Content-Type": "application/json" },
    body: JSON.stringify({ name: FOLDER, mimeType: "application/vnd.google-apps.folder" }),
  });
  const cj = await c.json();
  if (!c.ok) throw new Error("드라이브 폴더 만들기 실패 " + c.status);
  return cj.id as string;
}

async function upload(at: string, folder: string, name: string, blob: Blob, mime: string, log: Log) {
  const B = "jiyoolbnd";
  const body = new Blob([
    `--${B}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [folder] })}\r\n--${B}\r\nContent-Type: ${mime}\r\n\r\n`,
    blob,
    `\r\n--${B}--`,
  ]);
  const u = await gfetch(log, "files.upload", "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
    method: "POST", headers: { Authorization: "Bearer " + at, "Content-Type": `multipart/related; boundary=${B}` }, body,
  });
  const uj = await u.json();
  if (!u.ok) throw new Error("드라이브 업로드 실패 " + u.status + " " + JSON.stringify(uj).slice(0, 120));
  return uj.id as string;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(token);
  const family = u?.user?.app_metadata?.family;
  if (!family) return json({ error: "로그인이 필요해요." }, 401);

  let body: { id?: string; force?: boolean } = {};
  try { body = await req.json(); } catch { /* empty */ }
  const id = String(body.id ?? "");
  const { data: v } = await admin.from("visits").select("*").eq("id", id).eq("family", family).maybeSingle();
  if (!v) return json({ error: "기록을 찾지 못했어요." }, 404);
  if (!v.audio_path) return json({ error: "녹음 파일이 없어요." }, 400);
  if (v.drive_file_id && !body.force) return json({ ok: true, already: true });

  const log = usageLogger(admin, { family, function_name: "drive-backup", visit_id: id });
  const work = async () => {
    try {
      const { data: file, error } = await admin.storage.from("visit-audio").download(v.audio_path);
      if (error || !file) throw new Error("녹음 파일을 열지 못했어요.");
      const mime = v.audio_mime || file.type || "audio/mp4";
      const ext = (String(v.audio_path).match(/\.([a-z0-9]+)$/i)?.[1]) ||
        (/webm/.test(mime) ? "webm" : /ogg/.test(mime) ? "ogg" : /wav/.test(mime) ? "wav" : /mpeg|mp3/.test(mime) ? "mp3" : "m4a");
      const at = await accessToken(log);
      const folder = await folderId(at, log);
      const fid = await upload(at, folder, `지율이_${v.date}_진료녹음.${ext}`, file, mime, log);
      await admin.from("visits").update({ drive_file_id: fid, drive_backup_at: new Date().toISOString(), drive_error: null }).eq("id", id);
    } catch (e) {
      console.error("drive-backup", String(e));
      await admin.from("visits").update({ drive_error: String((e as Error).message ?? e).slice(0, 300) }).eq("id", id);
    }
  };
  EdgeRuntime.waitUntil(work());
  return json({ ok: true }, 202);
});
