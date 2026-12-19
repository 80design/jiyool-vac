// 지율이 수첩 서비스 워커: 웹 푸시 알림만 다룬다. 화면 파일은 가로채거나 저장하지 않는다(자동 업데이트를 그대로 둔다).
const APP = new URL('./', self.location).href;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

function setBadge(n) {
  try {
    const nav = self.navigator;
    if (!nav || !nav.setAppBadge) return Promise.resolve();
    return (n > 0 ? nav.setAppBadge(n) : nav.clearAppBadge ? nav.clearAppBadge() : nav.setAppBadge(0)).catch(() => {});
  } catch (e) { return Promise.resolve(); }
}

function deepLink(d) {
  if (d && d.url && String(d.url).indexOf(APP) === 0) return d.url;
  const q = d && d.visit_id ? '?visit=' + encodeURIComponent(d.visit_id) + (d.nid ? '&n=' + encodeURIComponent(d.nid) : '') : '';
  return APP + q;
}

async function onPush(e) {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { try { d = { body: e.data.text() }; } catch (err2) {} }
  const title = d.title || '지율이 수첩';
  const opts = {
    body: d.body || '',
    tag: d.nid || undefined,
    icon: 'apple-touch-icon.png',
    badge: 'apple-touch-icon.png',
    data: { url: deepLink(d), visit_id: d.visit_id || '', nid: d.nid || '', type: d.type || '' }
  };
  const jobs = [self.registration.showNotification(title, opts)];
  if (typeof d.badge === 'number') jobs.push(setBadge(d.badge));
  // 열려 있는 앱 화면에도 알려 목록과 배지를 바로 새로 고치게 한다
  jobs.push(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => cs.forEach(c => c.postMessage({ type: 'notif-new', nid: d.nid || '' }))));
  return Promise.all(jobs);
}

async function onClick(e) {
  const n = e.notification;
  const d = (n && n.data) || {};
  try { n.close(); } catch (err) {}
  const url = deepLink(d);
  const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const c = cs.find(x => x.url.indexOf(APP) === 0) || cs[0];
  if (c) {
    try { await c.focus(); } catch (err) {}
    c.postMessage({ type: 'open-visit', visit_id: d.visit_id || '', nid: d.nid || '' });
    return c;
  }
  return self.clients.openWindow(url);
}

self.addEventListener('push', e => e.waitUntil(onPush(e)));
self.addEventListener('notificationclick', e => e.waitUntil(onClick(e)));
// 시험용으로 손잡이만 열어 둔다(동작에는 영향 없음)
self.__jvOnPush = onPush;
self.__jvOnClick = onClick;
