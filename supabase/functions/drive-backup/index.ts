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

async function accessToken() {
  const id = Deno.env.get("GOOGLE_CLIENT_ID"), secret = Deno.env.get("GOOGLE_CLIENT_SECRET"), refresh = Deno.env.get("GOOGLE_REFRESH_TOKEN");
  if (!id || !secret || !refresh) throw new Error("드라이브 연결 정보가 설정되지 않았어요.");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: "refresh_token" }),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error("드라이브 로그인에 실패했어요: " + (j.error_description || j.error || r.status));
  return j.access_token as string;
}

async function folderId(at: string) {
  const h = { Authorization: "Bearer " + at };
  const q = encodeURIComponent(`name='${FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const r = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&spaces=drive`, { headers: h });
  const j = await r.json();
  if (!r.ok) throw new Error("드라이브 폴더 조회 실패 " + r.status);
  if (j.files?.length) return j.files[0].id as string;
  const c = await fetch("https://www.googleapis.com/drive/v3/files?fields=id", {
    method: "POST", headers: { ...h, "Content-Type": "application/json" },
    body: JSON.stringify({ name: FOLDER, mimeType: "application/vnd.google-apps.folder" }),
  });
  const cj = await c.json();
  if (!c.ok) throw new Error("드라이브 폴더 만들기 실패 " + c.status);
  return cj.id as string;
}

async function upload(at: string, folder: string, name: string, blob: Blob, mime: string) {
  const B = "jiyoolbnd";
  const body = new Blob([
    `--${B}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [folder] })}\r\n--${B}\r\nContent-Type: ${mime}\r\n\r\n`,
    blob,
    `\r\n--${B}--`,
  ]);
  const u = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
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

  const work = async () => {
    try {
      const { data: file, error } = await admin.storage.from("visit-audio").download(v.audio_path);
      if (error || !file) throw new Error("녹음 파일을 열지 못했어요.");
      const mime = v.audio_mime || file.type || "audio/mp4";
      const ext = (String(v.audio_path).match(/\.([a-z0-9]+)$/i)?.[1]) ||
        (/webm/.test(mime) ? "webm" : /ogg/.test(mime) ? "ogg" : /wav/.test(mime) ? "wav" : /mpeg|mp3/.test(mime) ? "mp3" : "m4a");
      const at = await accessToken();
      const folder = await folderId(at);
      const fid = await upload(at, folder, `지율이_${v.date}_진료녹음.${ext}`, file, mime);
      await admin.from("visits").update({ drive_file_id: fid, drive_backup_at: new Date().toISOString(), drive_error: null }).eq("id", id);
    } catch (e) {
      console.error("drive-backup", String(e));
      await admin.from("visits").update({ drive_error: String((e as Error).message ?? e).slice(0, 300) }).eq("id", id);
    }
  };
  EdgeRuntime.waitUntil(work());
  return json({ ok: true }, 202);
});
