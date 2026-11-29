const CACHE = "group-portal-mobile-v9";
const CORE = ["./","./index.html","./style.css","./schedule.js","./app.js","./schedule-data.json","./firebase-config.js","./firestore.rules","./manifest.webmanifest","./icon.svg"];
const QR = ["images/room-320.png","images/room-323.png","images/room-412.png","images/room-506.png","images/room-509.png","images/room-526.png","images/room-527.png","images/room-528.png","images/room-533.png"];
self.addEventListener("install", event => event.waitUntil(caches.open(CACHE).then(cache => cache.addAll([...CORE,...QR])).then(()=>self.skipWaiting())));
self.addEventListener("activate", event => event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key=>key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim())));
self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.hostname === "www.gstatic.com" || url.hostname.endsWith("firebaseapp.com") || url.hostname.endsWith("googleapis.com")) return;
  if (url.pathname.endsWith("/schedule-data.json")) {
    event.respondWith(fetch(event.request,{cache:"no-store"}).then(response=>{
      if(response.ok){const copy=response.clone();caches.open(CACHE).then(cache=>cache.put(event.request,copy));}
      return response;
    }).catch(()=>caches.match(event.request)));
    return;
  }
  event.respondWith(caches.match(event.request).then(cached=>cached||fetch(event.request).then(response=>{
    if(response.ok){const copy=response.clone();caches.open(CACHE).then(cache=>cache.put(event.request,copy));}
    return response;
  }).catch(()=>caches.match("./index.html"))));
});
