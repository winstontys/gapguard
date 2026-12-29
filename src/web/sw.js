/* Shows Afterbell's messages when its page isn't open. The first line is the title. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  const [title, ...rest] = (e.data?.text() || "Afterbell has news for you").split("\n");
  e.waitUntil(self.registration.showNotification(title, { body: rest.join("\n"), icon: "/icon-192.png", requireInteraction: true }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window" }).then((open) => (open[0] ? open[0].focus() : self.clients.openWindow("/"))));
});
