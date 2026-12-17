/* RML Force Update Gate - staged rollout
 * Legacy WebView detection: standard Android WebView UA contains '; wv)'.
 * New APK appends its RMLApp/version token to WebView userAgentString.
 * Policy is fetched live from the GitHub main branch so administrators can change
 * minimumVersion/downloadUrl without rebuilding the APK. Fails open if unreachable.
 */
(()=>{
 'use strict';
 const POLICY_URL='https://raw.githubusercontent.com/ridomakmurlestari/rml/main/rml-update-policy.json?ts='+Date.now();
 const LEGACY_WV=/;\s*wv\)/i.test(navigator.userAgent||'');
 const NEW_APP=/RMLApp\/(\d+(?:\.\d+){1,3})/i.exec(navigator.userAgent||'');
 const isAndroidWebView=/Android/i.test(navigator.userAgent||'') && LEGACY_WV;
 if(!isAndroidWebView) return; // Never block ordinary desktop/mobile browsers.
 const version=NEW_APP?NEW_APP[1]:'0.0.0';
 const parse=v=>(String(v||'0').split('.').map(x=>parseInt(x,10)||0));
 const lt=(a,b)=>{a=parse(a);b=parse(b);for(let i=0;i<Math.max(a.length,b.length);i++){if((a[i]||0)!==(b[i]||0))return (a[i]||0)<(b[i]||0)}return false};
 async function pendingCount(){
  return new Promise(resolve=>{
   let req; try{req=indexedDB.open('rml_sales_visit_db')}catch(e){resolve(null);return}
   req.onerror=()=>resolve(null);
   req.onsuccess=()=>{const db=req.result;if(!db.objectStoreNames.contains('visits')){db.close();resolve(null);return}
    try{const tx=db.transaction('visits','readonly');const r=tx.objectStore('visits').getAll();r.onsuccess=()=>{const rows=r.result||[];resolve(rows.filter(x=>x.syncStatus!=='synced').length);db.close()};r.onerror=()=>{db.close();resolve(null)}}catch(e){db.close();resolve(null)}
   };
  });
 }
 function showGate(p,reason){
  if(document.getElementById('rmlForceUpdateOverlay'))return;
  const overlay=document.createElement('div');overlay.id='rmlForceUpdateOverlay';
  overlay.style.cssText='position:fixed;inset:0;z-index:2147483647;background:rgba(13,25,45,.72);display:flex;align-items:center;justify-content:center;padding:22px;font-family:Arial,sans-serif;';
  const card=document.createElement('div');card.style.cssText='width:min(440px,100%);background:#fff;border-radius:22px;padding:28px 24px;box-shadow:0 24px 80px rgba(0,0,0,.25);text-align:center;color:#18263b;';
  const title=document.createElement('h2');title.textContent=p.title||'Pembaruan RML diperlukan';title.style.cssText='font-size:22px;margin:0 0 12px;font-weight:750';
  const msg=document.createElement('p');msg.textContent=reason||p.message||'Silakan perbarui aplikasi RML untuk melanjutkan.';msg.style.cssText='font-size:14px;line-height:1.65;color:#637083;margin:0 0 22px';
  const btn=document.createElement('button');btn.textContent='UPDATE SEKARANG';btn.style.cssText='width:100%;border:0;border-radius:13px;background:linear-gradient(135deg,#2563eb,#0e7490);color:white;font-weight:700;padding:15px 18px;font-size:14px;';
  btn.onclick=()=>{if(p.downloadUrl&&/^https:\/\//i.test(p.downloadUrl)&&!p.downloadUrl.includes('GANTI-DENGAN'))location.href=p.downloadUrl;else alert('Link APK belum diatur oleh administrator. Silakan hubungi admin RML.')};
  const small=document.createElement('div');small.textContent='Versi terpasang tidak lagi diizinkan.';small.style.cssText='font-size:11px;color:#94a3b8;margin-top:15px';
  card.append(title,msg,btn,small);overlay.append(card);document.body.append(overlay);
 }
 async function run(){
  let p;try{const r=await fetch(POLICY_URL,{cache:'no-store'});if(!r.ok)return;p=await r.json()}catch(e){return}
  if(!p.enabled)return;
  const newBuild=Boolean(NEW_APP);
  if(newBuild && !lt(version,p.minimumVersion||'0.0.0'))return;
  // Legacy APK: allow queued offline records to sync before locking the app.
  if(p.allowOfflineUntilSynced){
   let count=await pendingCount();
   if(count===null){showGate(p,'Aplikasi ini perlu diperbarui. Pastikan data tersinkron, lalu tekan Update Sekarang.');return}
   if(count>0 && navigator.onLine && typeof window.syncPendingVisits==='function'){
    try{await window.syncPendingVisits({silent:true,autoRetry:false})}catch(e){}
    count=await pendingCount();
   }
   if(count>0){
    const notice=document.createElement('div');notice.id='rmlSyncBeforeUpdate';notice.style.cssText='position:fixed;z-index:2147483000;left:12px;right:12px;bottom:14px;background:#172554;color:#fff;border-radius:12px;padding:13px 16px;font:13px Arial;box-shadow:0 8px 30px #0003';
    notice.textContent='Ada '+count+' transaksi yang belum tersinkron. Hubungkan internet agar data tersimpan sebelum update.';document.body.append(notice);
    let tries=0;const timer=setInterval(async()=>{tries++;let n=await pendingCount();if(n===0){clearInterval(timer);notice.remove();showGate(p)}else if(tries>=24){clearInterval(timer);notice.remove();showGate(p,'Masih ada transaksi yang belum tersinkron ('+(n===null?'status tidak diketahui':n)+'). Hubungi admin sebelum memperbarui agar data tidak tertinggal.')}},5000);
    return;
   }
  }
  showGate(p);
 }
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',run,{once:true});else run();
})();
