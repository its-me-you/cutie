/* BroRaa service worker: shows push notifications when the app is closed, and opens the app when one is tapped. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
    let d = {};
    try { d = e.data ? e.data.json() : {}; } catch (x) { try { d = { body: e.data.text() }; } catch (y) { d = {}; } }
    e.waitUntil((async () => {
        const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        const ios = /iPhone|iPad|iPod/i.test((self.navigator && self.navigator.userAgent) || "");
        /* If you're looking at the app right now the in-app effects already show it (iOS always needs a visible notification) */
        if (!d.force && !ios && wins.some((w) => w.visibilityState === "visible" && w.focused)) return;
        const call = d.kind === "call";
        await self.registration.showNotification(d.title || "BroRaa 💕", {
            body: d.body || "",
            tag: d.tag || "broraa",
            renotify: true,
            icon: "icon-192.png",
            badge: "badge-96.png",
            vibrate: call ? [300, 120, 300, 120, 300] : [120, 60, 120],
            requireInteraction: false,
            data: { url: d.url || "./", kind: d.kind || "" }
        });
    })());
});

self.addEventListener("notificationclick", (e) => {
    e.notification.close();
    const url = (e.notification.data && e.notification.data.url) || "./";
    e.waitUntil((async () => {
        const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        for (const w of wins) { if ("focus" in w) { try { await w.focus(); return; } catch (x) {} } }
        if (self.clients.openWindow) await self.clients.openWindow(url);
    })());
});
