import { sendPush, type PushSub } from "./webpush.ts";

// deno-lint-ignore no-explicit-any
const env = (k: string): string | undefined => (globalThis as any).Deno?.env?.get(k) ?? undefined;

// ── 알림(진료 정리 완료·실패) ──
// notifications 표에 한 줄 넣고, 가족의 모든 기기(push_subscriptions)에 웹 푸시를 보낸다.
// 배지 숫자는 받는 사람마다 안 읽은 알림 수다(읽음은 notification_reads, 사용자별).
// 표가 아직 없거나 푸시가 실패해도 받아쓰기·요약 결과에는 영향이 없다. 비밀키(VAPID_PRIVATE_KEY)는 로그에 남기지 않는다.
const APP_URL = "https://80design.github.io/jiyool-vac/";
const VAPID_PUBLIC_KEY = "BGm4rrcRNPoYgtWlA2FDSr63ZOo_XOaYnvd9S8ptWyiKBvikPQ1MTz05bxK5iE94R5BYV0sQiplmXjj5bg5YagU";
const KEEP_MS = 30 * 86400000;
type NotifType = "visit_done" | "visit_error";
const mdOf = (d: string) => { const p = String(d || "").split("-"); return p.length === 3 ? Number(p[1]) + "." + p[2] : ""; };

// deno-lint-ignore no-explicit-any
export async function notify(admin: any, family: string, v: Record<string, any>, type: NotifType, fetcher?: typeof fetch) {
  try {
    const vt = String(v.title || v.summary?.title || (v.kind ? v.kind + " 기록" : "진료 기록"));
    const title = type === "visit_done" ? "진료 요약이 완료됐어요" : "진료 정리에 실패했어요";
    const body = (mdOf(v.date) + " " + vt).trim();
    const since = new Date(Date.now() - KEEP_MS).toISOString();
    const del = await admin.from("notifications").delete().lt("created_at", since);
    if (del?.error) console.error("notifications cleanup", del.error.message);
    const { data: n, error } = await admin.from("notifications")
      .insert({ family, type, visit_id: v.id, visit_date: v.date ?? null, title, body }).select("id").single();
    if (error || !n) { console.error("notifications insert", error?.message ?? "no row"); return { inserted: false, sent: 0 }; }

    const priv = env("VAPID_PRIVATE_KEY");
    if (!priv) { console.error("push skipped: VAPID_PRIVATE_KEY not set"); return { inserted: true, sent: 0 }; }
    const { data: subs, error: se } = await admin.from("push_subscriptions").select("endpoint,p256dh,auth,user_id").eq("family", family);
    if (se) { console.error("push_subscriptions read", se.message); return { inserted: true, sent: 0 }; }
    if (!subs?.length) return { inserted: true, sent: 0 };

    // 사람마다 안 읽은 수(30일 안)
    const { data: ns } = await admin.from("notifications").select("id").eq("family", family).gte("created_at", since);
    const ids: string[] = (ns ?? []).map((x: { id: string }) => x.id);
    const users = [...new Set(subs.map((s: { user_id: string }) => s.user_id))];
    const { data: rs } = ids.length
      ? await admin.from("notification_reads").select("notification_id,user_id").in("user_id", users).in("notification_id", ids)
      : { data: [] };
    const unread = (uid: string) => ids.length - (rs ?? []).filter((r: { user_id: string }) => r.user_id === uid).length;

    const tail = type === "visit_done" ? " · 눌러서 요약 보기" : " · 다시 시도해 주세요";
    const opt = { pub: env("VAPID_PUBLIC_KEY") || VAPID_PUBLIC_KEY, priv, subject: APP_URL, fetcher };
    const results = await Promise.allSettled(subs.map((s: PushSub & { user_id: string }) => sendPush(s, {
      title, body: body + tail, type, nid: n.id, visit_id: v.id, badge: Math.max(0, unread(s.user_id)),
      url: APP_URL + "?visit=" + encodeURIComponent(v.id) + "&n=" + encodeURIComponent(n.id),
    }, opt)));
    let sent = 0;
    for (const r of results) {
      if (r.status !== "fulfilled") { console.error("push send", String((r.reason as Error)?.message ?? r.reason).slice(0, 120)); continue; }
      const host = (() => { try { return new URL(r.value.endpoint).host; } catch { return "?"; } })();
      if (r.value.ok) { sent++; await admin.from("push_subscriptions").update({ last_ok_at: new Date().toISOString() }).eq("endpoint", r.value.endpoint); }
      else if (r.value.gone) { console.log("push gone, removing subscription", host, r.value.status); await admin.from("push_subscriptions").delete().eq("endpoint", r.value.endpoint); }
      else console.error("push failed", host, r.value.status);
    }
    return { inserted: true, sent };
  } catch (e) {
    console.error("notify", String((e as Error)?.message ?? e).slice(0, 200));
    return { inserted: false, sent: 0 };
  }
}
