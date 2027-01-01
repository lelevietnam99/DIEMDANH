const cacheName='pqq-kiosk-v20';
self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));
self.addEventListener('activate',e=>e.waitUntil((async()=>{
 for(const key of await caches.keys())if(key.startsWith('pqq-kiosk-')&&key!==cacheName)await caches.delete(key);
 await self.clients.claim()
})()));
self.addEventListener('fetch',e=>{
 const u=new URL(e.request.url);
 if(u.origin!==location.origin||e.request.method!=='GET'||u.searchParams.has('profile')||!/^\/(DIEMDANH|PQQ-LUYENTAP)\/(?:index\.html|[\w.-]+\.(?:js|css|json)|vendor\/html5-qrcode.min.js|assets\/icons\/[\w.-]+)?$/.test(u.pathname))return;
 e.respondWith((async()=>{
 const c=await caches.open(cacheName);
 try{const r=await fetch(e.request);if(r.ok)await c.put(e.request,r.clone());return r}
 catch(err){return await c.match(e.request)||Response.error()}
 })())
})