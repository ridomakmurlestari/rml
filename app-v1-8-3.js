/* RML v1.8.42 - egress fix: reconciliation uses IDs only; no 30s remote reconcile */
/* RML v1.7.7 - Supabase delta sync / egress optimization */
function androidSaveBase64File(filename,mimeType,base64Data){
 if(window.AndroidBridge&&typeof window.AndroidBridge.saveBase64File==="function"){
  window.AndroidBridge.saveBase64File(filename,mimeType||"application/octet-stream",base64Data);
  return true;
 }
 return false;
}
function bytesToBase64(bytes){
 let binary="";const step=0x8000;
 for(let i=0;i<bytes.length;i+=step)binary+=String.fromCharCode.apply(null,bytes.subarray(i,Math.min(i+step,bytes.length)));
 return btoa(binary);
}

let customerSelectMode=false;
let selectedCustomerNos=new Set();
let historySelectMode=false;
let selectedVisitIds=new Set();
const REMOTE_VISIT_INITIAL_LIMIT=5000;
const HISTORY_PAGE_SIZE=30;
let historyRenderLimit=HISTORY_PAGE_SIZE;
let expandedHistoryOutletKey="";

const SUPABASE_URL="https://djaevqqzhscmslsdfxvq.supabase.co";
const SUPABASE_ANON_KEY="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRqYWV2cXF6aHNjbXNsc2RmeHZxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUyNzM3ODUsImV4cCI6MjEwMDg0OTc4NX0.fuUOQbVKN6OKWxsApS5ZU62Q7uVj0O2SaGh3C38-zhA";
const SUPABASE_SESSION_KEY="rml_internal_session_v1";
function getSbSession(){try{return JSON.parse(localStorage.getItem(SUPABASE_SESSION_KEY)||"null")}catch(e){return null}}
function setSbSession(v){if(v)localStorage.setItem(SUPABASE_SESSION_KEY,JSON.stringify(v));else localStorage.removeItem(SUPABASE_SESSION_KEY)}
const REMOTE_SYNC_META_KEY="rml_remote_sync_v1";
const VISIT_FULL_SYNC_VERSION="v2";
function getRemoteSyncMeta(){try{const v=JSON.parse(localStorage.getItem(REMOTE_SYNC_META_KEY)||"{}");return v&&typeof v==="object"?v:{}}catch(_){return {}}}
function setRemoteSyncMeta(patch){const next={...getRemoteSyncMeta(),...(patch||{})};localStorage.setItem(REMOTE_SYNC_META_KEY,JSON.stringify(next));return next}
function clearRemoteSyncMeta(){localStorage.removeItem(REMOTE_SYNC_META_KEY)}
function maxVisitUpdatedAt(rows){let max=null;for(const r of rows||[]){const v=r?.updatedAt||r?.updated_at;if(!v)continue;if(!max||new Date(v)>new Date(max))max=v}return max}
async function sbFetch(path,{method="POST",body=null,headers={}}={}){
 const h={apikey:SUPABASE_ANON_KEY,"Content-Type":"application/json",...headers};
 const res=await fetch(`${SUPABASE_URL}${path}`,{method,headers:h,body:body==null?null:JSON.stringify(body)});
 const text=await res.text();let data=null;try{data=text?JSON.parse(text):null}catch(e){data=text}
 if(!res.ok)throw new Error(data?.message||data?.error_description||data?.hint||`Supabase ${res.status}`);
 return data;
}
async function rpc(name,args={}){return sbFetch(`/rest/v1/rpc/${name}`,{body:args})}
async function rpcWithTimeout(name,args={},timeoutMs=20000){
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),timeoutMs);
 try{
  const res=await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`,{
   method:'POST',
   headers:{apikey:SUPABASE_ANON_KEY,'Content-Type':'application/json'},
   body:JSON.stringify(args),
   signal:controller.signal
  });
  const text=await res.text();let data=null;try{data=text?JSON.parse(text):null}catch(_){data=text}
  if(!res.ok)throw new Error(data?.message||data?.error_description||data?.hint||`Supabase ${res.status}`);
  return data;
 }catch(e){
  if(e?.name==='AbortError')throw new Error('Waktu penyimpanan habis. Periksa koneksi lalu coba lagi.');
  throw e;
 }finally{clearTimeout(timer)}
}
async function upsertSingleProductToSupabase(product){
 const session=getSbSession();
 if(currentUser?.role!=='admin')throw new Error('Hanya admin yang dapat mengubah produk');
 if(!navigator.onLine)throw new Error('Tidak ada koneksi internet');
 if(!session?.session_token)throw new Error('Sesi login tidak tersedia. Silakan login ulang.');
 return rpcWithTimeout('app_admin_upsert_product',{
  p_token:session.session_token,
  p_product:product
 },20000);
}
async function sbSignIn(name,password){const data=await rpc('app_login',{p_login_name:name,p_password:password});const row=Array.isArray(data)?data[0]:data;if(!row?.session_token)throw new Error('Nama atau password salah');setSbSession(row);return row}
async function sbProfile(){const session=getSbSession();if(!session?.session_token)return null;const data=await rpc('app_get_profile',{p_token:session.session_token});return Array.isArray(data)?data[0]:data}
async function sbUpdatePassword(oldPassword,newPassword){const session=getSbSession();if(!session?.session_token)throw new Error('Sesi login tidak tersedia');return rpc('app_change_password',{p_token:session.session_token,p_old_password:oldPassword,p_new_password:newPassword})}
function visitToRemote(v){
 const payload={...(v||{})};
 // Foto dikirim melalui RPC terpisah setelah visit tersimpan. Payload kunjungan biasa tetap ringan.
 delete payload.checkInPhoto;
 delete payload.hasCheckInPhoto;
 return {id:v.id,sales_email:v.salesEmail||currentUser?.email||'',sales_name:v.salesName||currentUser?.name||'',customer_no:String(v.customerNo||''),customer_code:v.code||'',customer_name:v.name||'',area:v.area||'',status:v.status||'',visit_type:v.visitType||'Kunjungan Area',check_in_at:v.checkInAt||null,check_out_at:v.checkOutAt||null,updated_at:v.updatedAt||new Date().toISOString(),payload};
}
function visitWithoutPhoto(v){
 const clean={...(v||{})};
 if(clean.checkInPhoto)clean.hasCheckInPhoto=true;
 delete clean.checkInPhoto;
 return clean;
}
async function pullRemoteVisits({reconcile=false}={}){
 const session=getSbSession();
 if(!navigator.onLine||!session?.session_token)return [];
 let rows=[];
 const meta=getRemoteSyncMeta();
 const fullSyncDone=meta.visits_full_sync_version===VISIT_FULL_SYNC_VERSION;
 if(reconcile){
  // IMPORTANT: reconciliation must never download visit payloads/photos.
  // Only IDs + updated_at are needed to detect deleted remote visits.
  const remoteRows=await rpc('app_pull_visit_ids',{p_token:session.session_token,p_limit:REMOTE_VISIT_INITIAL_LIMIT});
  const remoteIds=new Set((remoteRows||[]).map(r=>String(r.id)));
  const localRows=await idbGetAll(STORE_VISITS);
  for(const local of localRows){
   // A server deletion is authoritative for previously synced rows across every role.
   // Keep pending/failed local-only visits so offline work is never lost.
   if(local.syncStatus==='synced'&&!remoteIds.has(String(local.id)))await idbDelete(STORE_VISITS,local.id);
  }
  return remoteRows||[];
 }else if(!fullSyncDone){
  // One-time repair/full sync for this browser/device. After this, login uses delta only.
  // The server retains 30 days, so this downloads the retained rows once, not on every login.
  rows=await rpc('app_pull_visits_nophoto',{p_token:session.session_token,p_limit:REMOTE_VISIT_INITIAL_LIMIT});
 }else{
  const since=meta.visits_updated_at||await (async()=>{
   const localRows=await idbGetAll(STORE_VISITS);
   return maxVisitUpdatedAt(localRows);
  })();
  rows=await rpc('app_pull_visits_delta_nophoto',{p_token:session.session_token,p_since:since||null,p_limit:500});
 }
 for(const r of rows||[]){
  const local=visitWithoutPhoto({...(r.payload||{}),id:r.id,syncStatus:'synced',updatedAt:r.updated_at});
  await idbPut(STORE_VISITS,local);
 }
 const newest=maxVisitUpdatedAt(rows);
 const patch={visits_full_sync_version:VISIT_FULL_SYNC_VERSION};
 if(newest)patch.visits_updated_at=newest;
 setRemoteSyncMeta(patch);
 return rows||[];
}

let lastVisitReconcileAt=0;
async function reconcileRemoteVisits({force=false}={}){
 if(!navigator.onLine||!getSbSession()?.session_token)return [];
 const now=Date.now();
 if(!force&&now-lastVisitReconcileAt<60000)return [];
 try{
   const rows=await pullRemoteVisits({reconcile:true});
   lastVisitReconcileAt=Date.now();
   return rows;
 }catch(e){
   console.warn("Rekonsiliasi riwayat gagal",e);
   return [];
 }
}

async function deleteVisitsRemote(ids){const session=getSbSession();if(currentUser?.role!=='admin')throw new Error('Hanya admin yang dapat menghapus riwayat');if(!navigator.onLine)throw new Error('Penghapusan riwayat memerlukan koneksi internet');if(!session?.session_token)throw new Error('Sesi login tidak tersedia');return rpc('app_admin_delete_visits',{p_token:session.session_token,p_visit_ids:ids})}
const VISIT_RETENTION_DAYS=30;
function visitRetentionCutoff(){
 const d=new Date();
 d.setHours(0,0,0,0);
 d.setDate(d.getDate()-VISIT_RETENTION_DAYS);
 return d;
}
async function cleanupLocalVisitsOlderThan30Days(){
 const cutoff=visitRetentionCutoff();
 const rows=await idbGetAll(STORE_VISITS);
 let removed=0;
 for(const visit of rows){
  const date=visitDateValue(visit);
  if(date&&date<cutoff){await idbDelete(STORE_VISITS,visit.id);removed++;}
 }
 if(removed)await refreshVisitCache();
 return removed;
}
async function cleanupVisitsOlderThan30Days({remote=true,silent=true}={}){
 let localRemoved=0,remoteRemoved=0;
 try{localRemoved=await cleanupLocalVisitsOlderThan30Days();}catch(e){console.warn('Pembersihan riwayat lokal gagal',e);}
 if(remote&&navigator.onLine){
  const session=getSbSession();
  if(session?.session_token){
   try{
    const result=await rpc('app_cleanup_visits_older_than_30_days',{p_token:session.session_token});
    remoteRemoved=Number(Array.isArray(result)?result[0]:result)||0;
   }catch(e){
    console.warn('Pembersihan riwayat Supabase gagal',e);
    if(!silent)toast(`Gagal membersihkan riwayat lama: ${e.message||'Periksa SQL Supabase'}`);
   }
  }
 }
 return {localRemoved,remoteRemoved};
}
async function syncSettingsToSupabase(){
 const session=getSbSession();
 if(!(currentUser?.role==='admin'||isSupervisorUser())||!navigator.onLine||!session?.session_token)return;
 const users=USERS.map(u=>({account_key:u.email,display_name:u.name,login_name:(u.loginName||u.name).trim().toLowerCase(),phone:u.phone,role:u.role,active:u.active!==false,can_switch_area_freely:u.canSwitchAreaFreely===true}));
 const map=getAreaAssignments();
 const assignments=[];
 for(const u of USERS.filter(x=>x.role==='sales'||x.role==='supervisor'))for(const area of (map[u.email]||[]))assignments.push({sales_email:u.email,area});
 // Simpan ke sistem pengaturan lama, tetapi jangan biarkan kegagalan di sana
 // menghentikan sinkronisasi tabel assignment area yang khusus.
 try{await rpc('app_admin_save_settings',{p_token:session.session_token,p_users:users,p_assignments:assignments})}
 catch(e){console.warn('Pengaturan utama gagal disimpan:',e.message||e)}
 try{await rpc('app_admin_set_area_assignments',{p_token:session.session_token,p_assignments:assignments})}
 catch(e){console.warn('Remote area sync RPC belum tersedia / gagal:',e.message||e);throw e}
}
const AREA_ASSIGNMENT_REMOTE_READY_KEY='rml_area_assignments_remote_ready_v1';
function markRemoteAreaAssignmentReady(email){if(!email)return;try{const m=JSON.parse(localStorage.getItem(AREA_ASSIGNMENT_REMOTE_READY_KEY)||'{}');m[email]=true;localStorage.setItem(AREA_ASSIGNMENT_REMOTE_READY_KEY,JSON.stringify(m))}catch(_){} }
function isRemoteAreaAssignmentReady(email){try{const m=JSON.parse(localStorage.getItem(AREA_ASSIGNMENT_REMOTE_READY_KEY)||'{}');return !!m[email]}catch(_){return false}}
async function pullAreaAssignmentsFromSupabase({silent=true}={}){
 const session=getSbSession(),email=currentUser?.email;
 if(!email||!navigator.onLine||!session?.session_token||!(currentUser?.role==='sales'||currentUser?.role==='supervisor'))return false;
 try{
  const data=await rpc('app_get_my_area_assignments',{p_token:session.session_token});
  const rows=Array.isArray(data)?data:[];
  const areas=[...new Set(rows.map(r=>String(r?.area||r).trim()).filter(Boolean))];
  const map=getAreaAssignments();
  // Supervisor lama mungkin belum pernah tersimpan di tabel remote. Jangan
  // mengosongkan assignment lokal pada pull pertama; setelah admin menyimpan,
  // marker remote akan aktif dan daftar kosong pun dianggap valid.
  if(currentUser?.role==='supervisor'&&areas.length===0&&!isRemoteAreaAssignmentReady(email)){
    if(!Array.isArray(map[email]))map[email]=allAreas();
  }else{
    map[email]=areas;
  }
  localStorage.setItem(AREA_ASSIGNMENT_KEY,JSON.stringify(map));markRemoteAreaAssignmentReady(email);
  const active=getDailyArea(); if(active&&!areas.includes(active))localStorage.removeItem(dailyAreaStorageKey());
  return true;
 }catch(e){if(!silent)toast(`Sinkronisasi penugasan area gagal: ${e.message||'Periksa koneksi'}`);return false}
}

let customerSyncTimer=null;
async function syncCustomersToSupabase({silent=false}={}){
 const session=getSbSession();
 if(currentUser?.role!=='admin'||!navigator.onLine||!session?.session_token)return false;
 try{
  await rpc('app_admin_save_customers',{p_token:session.session_token,p_customers:customers()});
  return true;
 }catch(e){
  console.error('Sinkronisasi outlet gagal',e);
  if(!silent)toast(`Gagal sinkron outlet: ${e.message}`);
  return false;
 }
}
function scheduleCustomerSync(delay=250){
 clearTimeout(customerSyncTimer);
 customerSyncTimer=setTimeout(()=>syncCustomersToSupabase({silent:true}),delay);
}
async function pullCustomersFromSupabase({silent=true}={}){
 const session=getSbSession();
 if(!navigator.onLine||!session?.session_token)return false;
 try{
  const meta=getRemoteSyncMeta();
  const data=await rpc('app_pull_customers_delta',{p_token:session.session_token,p_since:meta.customers_updated_at||null});
  const row=Array.isArray(data)?data[0]:data;
  if(row?.changed===false){
   if(row.updated_at)setRemoteSyncMeta({customers_updated_at:row.updated_at});
   return true;
  }
  const remote=Array.isArray(row?.customers)?row.customers:(Array.isArray(row)?row:null);
  if(Array.isArray(remote)){
   // Always reconcile the local customer list, including an empty remote list.
   // This is important when Admin deactivates/deletes the last remaining outlet: 
   // keeping the old local array would make a deleted outlet reappear on another device.
   const migrated=applyKm2Km14AreaMigration(remote);
   localStorage.setItem('rml_customers',JSON.stringify(migrated.rows));
   fillAreas();
   if(row?.updated_at)setRemoteSyncMeta({customers_updated_at:row.updated_at});
   if(currentUser?.role==='admin'){
    fillCustomerSalesFilter();
    if(migrated.changed){
     await syncCustomersToSupabase({silent:true});
     // The admin save updates the server timestamp; force one later delta check.
     const m=getRemoteSyncMeta();delete m.customers_updated_at;localStorage.setItem(REMOTE_SYNC_META_KEY,JSON.stringify(m));
    }
   }
   return true;
  }
  if(currentUser?.role==='admin'&&customers().length){
   await syncCustomersToSupabase({silent:true});
   return true;
  }
  return false;
 }catch(e){
  console.error('Tarik data outlet gagal',e);
  if(!silent)toast(`Gagal memuat outlet terbaru: ${e.message}`);
  return false;
 }
}

const PRODUCT_CACHE_KEY="rml_product_catalog_v1";
const PRODUCT_ASSIGNMENT_KEY="rml_product_assignments_v2";
const PRODUCT_PAGE_SIZE=100;
let productVisibleLimit=PRODUCT_PAGE_SIZE;
let productSyncTimer=null;
let productBulkSelectMode=false;
let selectedProductIds=new Set();
let productHistoryRows=[];
function productCatalog(){try{const v=JSON.parse(localStorage.getItem(PRODUCT_CACHE_KEY)||"[]");return Array.isArray(v)?v:[]}catch(_){return []}}
function saveProductCatalogLocal(rows){localStorage.setItem(PRODUCT_CACHE_KEY,JSON.stringify(Array.isArray(rows)?rows:[]))}
function productAssignments(){
 try{
  const v=JSON.parse(localStorage.getItem(PRODUCT_ASSIGNMENT_KEY)||"{}");
  if(v&&typeof v==="object")return v;
 }catch(_){}
 // Migrasi otomatis dari pembagian lama yang hanya berdasarkan Sales.
 try{
  const legacy=JSON.parse(localStorage.getItem("rml_product_assignments_v1")||"{}");
  if(legacy&&typeof legacy==="object"){localStorage.setItem(PRODUCT_ASSIGNMENT_KEY,JSON.stringify(legacy));return legacy}
 }catch(_){}
 return {};
}
function saveProductAssignmentsLocal(map){localStorage.setItem(PRODUCT_ASSIGNMENT_KEY,JSON.stringify(map||{}))}
function productAssignmentKey(email,area,customerNo=""){
 const base=`${String(email||"").trim()}@@${String(area||"").trim()}`;
 return String(customerNo||"").trim()?`${base}@@${String(customerNo).trim()}`:base;
}
function assignedProductIds(email,area,customerNo=""){
 const map=productAssignments();
 const shopSpecific=String(customerNo||"").trim()?map[productAssignmentKey(email,area,customerNo)]:undefined;
 if(Array.isArray(shopSpecific))return shopSpecific;
 const areaSpecific=map[productAssignmentKey(email,area)];
 if(Array.isArray(areaSpecific))return areaSpecific;
 // Pembagian versi lama tetap berlaku sebagai fallback sampai Admin menyimpan area tertentu.
 return Array.isArray(map[email])?map[email]:[];
}
function productAssignmentCustomers(email,area){
 return customers().filter(c=>!c.isHidden&&c.area===area&&canSalesAccessCustomer(c,email)).sort(compareCustomerCode);
}
function activeProductCustomerNo(){
 const active=getActiveVisit();
 return active&&String(active.area||"")===String(getDailyArea()||"")?String(active.customerNo||""):"";
}
function areasForProductSales(email){
 const assigned=getAreaAssignments()[email]||[];
 return [...new Set((assigned.length?assigned:allAreas()).filter(Boolean))].sort((a,b)=>a.localeCompare(b,"id",{numeric:true}));
}
function productCategories(rows=productCatalog()){return [...new Set(rows.map(x=>String(x.category||"").trim()).filter(Boolean))].sort((a,b)=>a.localeCompare(b,"id",{numeric:true}))}
function makeProductId(){return `prd-${Date.now()}-${Math.random().toString(36).slice(2,8)}`}
function formatProductPrice(value){return new Intl.NumberFormat("id-ID",{style:"currency",currency:"IDR",maximumFractionDigits:0}).format(Number(value)||0)}
function normalizeProductDiscount(value){
 const n=Number(value);
 if(!Number.isFinite(n))return 0;
 return Math.max(0,Math.min(100,Math.round(n*100)/100));
}
function formatProductDiscount(value){
 const n=normalizeProductDiscount(value);
 return `${new Intl.NumberFormat("id-ID",{maximumFractionDigits:2}).format(n)}%`;
}
function productNetPrice(product){
 const price=Math.max(0,Number(product?.price)||0);
 const discount=normalizeProductDiscount(product?.discount);
 return Math.round(price*(1-discount/100));
}
async function pullProductsFromSupabase({silent=true}={}){
 const session=getSbSession();if(!navigator.onLine||!session?.session_token)return false;
 try{
  const meta=getRemoteSyncMeta();
  const data=await rpc('app_pull_products_delta',{p_token:session.session_token,p_since:meta.products_updated_at||null});
  const row=Array.isArray(data)?data[0]:data;
  if(row?.changed===false){
   if(row.updated_at)setRemoteSyncMeta({products_updated_at:row.updated_at});
   return true;
  }
  if(Array.isArray(row?.products))saveProductCatalogLocal(row.products);
  if(row?.assignments&&typeof row.assignments==='object')saveProductAssignmentsLocal(row.assignments);
  if(row?.updated_at)setRemoteSyncMeta({products_updated_at:row.updated_at});
  return true;
 }catch(e){console.error('Tarik daftar harga gagal',e);if(!silent)toast(`Gagal memuat daftar harga: ${e.message}`);return false}
}

async function syncProductsToSupabase({silent=false}={}){
 const session=getSbSession();if(currentUser?.role!=="admin"||!navigator.onLine||!session?.session_token)return false;
 try{
  await rpc('app_admin_save_products',{p_token:session.session_token,p_products:productCatalog(),p_assignments:productAssignments()});
  return true;
 }catch(e){console.error('Simpan daftar harga gagal',e);if(!silent)toast(`Gagal menyimpan daftar harga: ${e.message}`);return false}
}
function scheduleProductSync(delay=250){clearTimeout(productSyncTimer);productSyncTimer=setTimeout(()=>syncProductsToSupabase({silent:true}),delay)}
function fillProductCategoryInput(selected=''){
 const el=document.getElementById('productModalCategoryInput');
 if(!el)return;
 const cats=productCategories();
 const current=String(selected||'').trim();
 const options=[`<option value="">Pilih kategori...</option>`].concat(cats.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`));
 if(current && !cats.includes(current))options.push(`<option value="${esc(current)}">${esc(current)}</option>`);
 el.innerHTML=options.join('');
 if(current && [...el.options].some(o=>o.value===current))el.value=current;
 else el.value='';
}

function addNewProductCategory(){
 if(currentUser?.role!=="admin")return;
 const value=prompt('Masukkan nama kategori baru:','');
 if(value===null)return;
 const category=String(value).trim();
 if(!category)return toast('Nama kategori belum diisi');
 const existing=productCategories().find(x=>String(x).trim().toLowerCase()===category.toLowerCase());
 if(existing){
   fillProductCategoryInput(existing);
   return toast(`Kategori "${existing}" sudah ada dan dipilih`);
 }
 fillProductCategoryInput(category);
 toast(`Kategori baru "${category}" dipilih. Klik Simpan Barang untuk menambahkannya.`);
}

function fillProductFilters(){
 const cats=productCategories();
 const opts='<option value="">Semua Kategori</option>'+cats.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('');
 ['productCategoryFilter','productAssignCategoryFilter'].forEach(id=>{const el=document.getElementById(id);if(!el)return;const old=el.value;el.innerHTML=opts;if([...el.options].some(o=>o.value===old))el.value=old});
 fillProductCategoryInput(document.getElementById('productModalCategoryInput')?.value||'');
 const sf=document.getElementById('productSalesFilter');if(sf){const old=sf.value;sf.innerHTML=USERS.filter(x=>x.role==='sales'&&x.active!==false).map(x=>`<option value="${esc(x.email)}">${esc(x.name)}</option>`).join('');if([...sf.options].some(o=>o.value===old))sf.value=old}
 fillProductAssignmentAreaFilter();
}
function fillProductAssignmentAreaFilter(){
 const sf=document.getElementById('productSalesFilter');
 const af=document.getElementById('productAreaFilter');
 const copy=document.getElementById('productCopyAreaFilter');
 if(!sf||!af)return;
 const email=sf.value;
 const areas=areasForProductSales(email);
 const old=af.value;
 af.innerHTML=areas.map(a=>`<option value="${esc(a)}">${esc(a)}</option>`).join('');
 if(areas.includes(old))af.value=old;
 if(copy){
  const current=af.value;
  const oldCopy=copy.value;
  copy.innerHTML='<option value="">Salin dari area...</option>'+areas.filter(a=>a!==current).map(a=>`<option value="${esc(a)}">${esc(a)}</option>`).join('');
  if([...copy.options].some(o=>o.value===oldCopy))copy.value=oldCopy;
 }
 fillProductAssignmentShopFilter();
}
function fillProductAssignmentShopFilter(){
 const sf=document.getElementById('productSalesFilter');
 const af=document.getElementById('productAreaFilter');
 const shop=document.getElementById('productShopFilter');
 if(!sf||!af||!shop)return;
 const old=shop.value;
 const rows=productAssignmentCustomers(sf.value,af.value);
 shop.innerHTML='<option value="">Semua Toko (Default Area)</option>'+rows.map(c=>`<option value="${esc(String(c.no))}">${esc(c.code||'-')} · ${esc(c.name)}</option>`).join('');
 if([...shop.options].some(o=>o.value===old))shop.value=old;
}
function handleProductSalesChange(){fillProductAssignmentAreaFilter();renderProductAssignments()}
function handleProductAreaChange(){fillProductAssignmentAreaFilter();renderProductAssignments()}
function handleProductShopChange(){renderProductAssignments()}
async function showPriceList(){
 hide();document.getElementById('priceListView').classList.remove('hidden');
 const admin=currentUser?.role==='admin';
 document.getElementById('productAdminTitleActions')?.classList.toggle('hidden',!admin);
 document.getElementById('productBackToSettingsBtn')?.classList.toggle('hidden',!admin);
 const title=document.getElementById('priceListTitle');if(title)title.textContent=admin?'Master Produk':'Daftar Harga';
 document.getElementById('priceListSubtitle').textContent=admin
  ?'Kelola master barang, kategori, harga, diskon, status produk, dan import data.'
  :'Cari seluruh daftar harga barang aktif berdasarkan nama, kategori, atau barcode.';
 if(navigator.onLine)await pullProductsFromSupabase({silent:true});
 fillProductFilters();renderPriceList();
}
function productsVisibleForCurrentUser(){
 const all=productCatalog();
 // Admin tetap melihat barang aktif dan nonaktif agar dapat mengelolanya.
 // Sales dan pengguna lain melihat seluruh barang aktif tanpa pembatasan Sales, Area, atau Toko.
 return currentUser?.role==='admin' ? all : all.filter(x=>x.active!==false);
}
function normalizeProductSearchText(value){
 return String(value??'').toLowerCase().replace(/\s+/g,' ').trim();
}
function renderPriceList(resetLimit=false){
 if(resetLimit)productVisibleLimit=PRODUCT_PAGE_SIZE;
 const admin=currentUser?.role==='admin';
 const searchInput=document.getElementById('productSearchInput');
 const q=normalizeProductSearchText(searchInput?.value||'');
 const cat=document.getElementById('productCategoryFilter')?.value||'';
 const rows=productsVisibleForCurrentUser().filter(x=>{
  if(cat&&x.category!==cat)return false;
  if(!q)return true;
  const haystack=normalizeProductSearchText(`${x.code||''} ${x.name||''} ${x.category||''}`);
  return haystack.includes(q);
 }).sort((a,b)=>String(a.category||'').localeCompare(String(b.category||''),'id')||String(a.name||'').localeCompare(String(b.name||''),'id'));
 const visible=rows.slice(0,productVisibleLimit);
 const box=document.getElementById('productPriceList');
 box.innerHTML=visible.map(x=>{
  const discount=normalizeProductDiscount(x.discount);
  const net=productNetPrice(x);
  return `<article class="product-price-card ${x.active===false?'product-inactive':''} ${selectedProductIds.has(String(x.id))?'product-selected':''}">${admin&&productBulkSelectMode?`<label class="product-bulk-check"><input type="checkbox" ${selectedProductIds.has(String(x.id))?'checked':''} onchange="toggleProductBulkSelection('${esc(x.id)}',this.checked)"><span>Pilih</span></label>`:''}<div class="product-price-main"><small>${esc(x.category||'Tanpa Kategori')} · ${esc(x.code||'Tanpa Kode')}</small><strong>${esc(x.name)}</strong><div class="product-price-row"><span class="product-list-price">${formatProductPrice(x.price)}</span>${discount>0?`<span class="product-discount-badge">Diskon ${formatProductDiscount(discount)}</span>`:''}</div>${discount>0?`<small class="product-net-price">Harga setelah diskon: ${formatProductPrice(net)}</small>`:''}</div>${admin&&!productBulkSelectMode?`<div class="product-card-actions"><span class="badge ${x.active===false?'status-hidden':'status-active'}">${x.active===false?'Tidak Aktif':'Aktif'}</span><button class="secondary compact" onclick="editProduct('${esc(x.id)}')">Edit</button><button class="danger compact" onclick="deleteProduct('${esc(x.id)}')">Hapus</button></div>`:''}</article>`;
 }).join('');
 document.getElementById('productPriceEmpty').classList.toggle('hidden',rows.length>0);
 const summary=document.getElementById('productPriceSummary');
 if(summary){
  if(q)summary.textContent=rows.length?`${rows.length} barang ditemukan untuk “${searchInput.value.trim()}”`:`Tidak ada barang untuk “${searchInput.value.trim()}”`;
  else summary.textContent=rows.length?`Menampilkan ${visible.length} dari ${rows.length} barang`:'0 barang';
 }
 const more=document.getElementById('productLoadMoreBtn');if(more)more.classList.toggle('hidden',visible.length>=rows.length);
 updateProductBulkToolbar();
}
function loadMoreProducts(){productVisibleLimit+=PRODUCT_PAGE_SIZE;renderPriceList()}
function handleProductFilterChange(){productVisibleLimit=PRODUCT_PAGE_SIZE;renderPriceList()}
let productSearchDebounceTimer=null;
function handleProductSearchInput(){
 const input=document.getElementById('productSearchInput');
 const category=document.getElementById('productCategoryFilter');
 if(input&&input.value.trim()&&category&&category.value){
  category.value='';
 }
 clearTimeout(productSearchDebounceTimer);
 productSearchDebounceTimer=setTimeout(()=>{
  productVisibleLimit=PRODUCT_PAGE_SIZE;
  renderPriceList();
 },250);
}



function updateProductBulkToolbar(){
 const bar=document.getElementById('productBulkToolbar'),count=document.getElementById('selectedProductCount'),selectBtn=document.getElementById('productSelectModeBtn');
 if(bar)bar.classList.toggle('hidden',!productBulkSelectMode);if(count)count.textContent=`${selectedProductIds.size} produk dipilih`;if(selectBtn)selectBtn.textContent=productBulkSelectMode?'Selesai Pilih':'Pilih Produk';
 const editBtn=document.getElementById('openBulkEditBtn');if(editBtn)editBtn.disabled=selectedProductIds.size===0;
}
function toggleProductSelectMode(){productBulkSelectMode=!productBulkSelectMode;if(!productBulkSelectMode)selectedProductIds.clear();renderPriceList()}
function toggleProductBulkSelection(id,checked){checked?selectedProductIds.add(String(id)):selectedProductIds.delete(String(id));updateProductBulkToolbar();renderPriceList()}
function selectAllVisibleProducts(checked){
 const q=normalizeProductSearchText(document.getElementById('productSearchInput')?.value||''),cat=document.getElementById('productCategoryFilter')?.value||'';
 productsVisibleForCurrentUser().filter(x=>(!cat||x.category===cat)&&(!q||normalizeProductSearchText(`${x.code||''} ${x.name||''} ${x.category||''}`).includes(q))).forEach(x=>checked?selectedProductIds.add(String(x.id)):selectedProductIds.delete(String(x.id)));renderPriceList();
}
function openProductBulkModal(){if(!selectedProductIds.size)return toast('Pilih minimal satu produk');document.getElementById('productBulkCount').textContent=`${selectedProductIds.size} produk akan diubah`;document.getElementById('productBulkOperation').value='set_discount';document.getElementById('productBulkValue').value='';handleProductBulkOperationChange();document.getElementById('productBulkModal').classList.remove('hidden');document.body.classList.add('modal-open')}
function closeProductBulkModal(){document.getElementById('productBulkModal')?.classList.add('hidden');document.body.classList.remove('modal-open')}
function handleProductBulkOperationChange(){const op=document.getElementById('productBulkOperation')?.value,input=document.getElementById('productBulkValue'),label=document.getElementById('productBulkValueLabel'),hide=['activate','deactivate'].includes(op);input?.classList.toggle('hidden',hide);label?.classList.toggle('hidden',hide);if(label)label.textContent=op==='set_category'?'Kategori Baru':op==='set_discount'?'Diskon (%)':op.includes('price')?'Persentase (%)':'Nilai';if(input){input.type=op==='set_category'?'text':'number';input.min='0';input.max=op==='set_discount'?'100':'';input.placeholder=op==='set_category'?'Contoh: ACNES':'Contoh: 10'}}
async function applyProductBulkEdit(){
 if(currentUser?.role!=='admin'||!selectedProductIds.size)return;const op=document.getElementById('productBulkOperation').value,input=document.getElementById('productBulkValue'),raw=input?.value?.trim()||'';
 if(!['activate','deactivate'].includes(op)&&!raw)return toast('Isi nilai perubahan');const value=op==='set_category'?raw:Number(raw);if(op!=='set_category'&&!['activate','deactivate'].includes(op)&&!Number.isFinite(value))return toast('Nilai tidak valid');if(!confirm(`Terapkan perubahan ke ${selectedProductIds.size} produk?`))return;
 const btn=document.getElementById('productBulkSaveBtn');btn.disabled=true;btn.textContent='Menyimpan...';
 try{const session=getSbSession();if(!navigator.onLine||!session?.session_token)throw new Error('Bulk edit memerlukan koneksi internet');const result=await rpcWithTimeout('app_admin_bulk_update_products',{p_token:session.session_token,p_product_ids:[...selectedProductIds],p_operation:op,p_value:String(value)},30000);const updated=Array.isArray(result?.products)?result.products:[];const map=new Map(updated.map(x=>[String(x.id),x]));saveProductCatalogLocal(productCatalog().map(x=>map.has(String(x.id))?{...x,...map.get(String(x.id))}:x));selectedProductIds.clear();productBulkSelectMode=false;fillProductFilters();renderPriceList();closeProductBulkModal();toast(`${updated.length||result?.updated_count||0} produk berhasil diperbarui`)}catch(e){console.error(e);toast(`Bulk edit gagal: ${e.message}`)}finally{btn.disabled=false;btn.textContent='Terapkan Perubahan'}
}
async function openProductHistoryModal(){document.getElementById('productHistoryModal').classList.remove('hidden');document.body.classList.add('modal-open');await loadProductHistory()}
function closeProductHistoryModal(){document.getElementById('productHistoryModal')?.classList.add('hidden');document.body.classList.remove('modal-open')}
async function loadProductHistory(){const box=document.getElementById('productHistoryList');box.innerHTML='<div class="empty">Memuat riwayat...</div>';try{const session=getSbSession();if(!session?.session_token)throw new Error('Sesi login tidak tersedia');const data=await rpc('app_admin_get_product_history',{p_token:session.session_token,p_limit:200});productHistoryRows=Array.isArray(data)?data:[];renderProductHistory()}catch(e){box.innerHTML=`<div class="empty">Gagal memuat riwayat: ${esc(e.message)}</div>`}}
function renderProductHistory(){const q=normalizeProductSearchText(document.getElementById('productHistorySearch')?.value||''),rows=productHistoryRows.filter(x=>!q||normalizeProductSearchText(`${x.product_name||''} ${x.product_code||''} ${x.field_name||''}`).includes(q)),box=document.getElementById('productHistoryList');box.innerHTML=rows.map(x=>`<article class="product-history-item"><div><strong>${esc(x.product_name||'Produk')}</strong><small>${esc(x.product_code||'Tanpa Kode')} · ${esc(x.changed_by||'Admin')}</small></div><div><b>${esc(productHistoryFieldLabel(x.field_name))}</b><span>${esc(formatProductHistoryValue(x.field_name,x.old_value))} → ${esc(formatProductHistoryValue(x.field_name,x.new_value))}</span><small>${new Date(x.changed_at).toLocaleString('id-ID')}</small></div></article>`).join('')||'<div class="empty">Belum ada riwayat perubahan.</div>'}
function productHistoryFieldLabel(field){return ({price:'Harga',discount:'Diskon',category:'Kategori',name:'Nama',code:'Kode',active:'Status'})[field]||field}
function formatProductHistoryValue(field,value){if(field==='price')return formatProductPrice(Number(value)||0);if(field==='discount')return formatProductDiscount(Number(value)||0);if(field==='active')return String(value)==='true'?'Aktif':'Tidak Aktif';return String(value??'-')}
async function undoLastProductUpdate(){if(!confirm('Batalkan perubahan produk terakhir?'))return;try{const session=getSbSession(),result=await rpcWithTimeout('app_admin_undo_last_product_batch',{p_token:session.session_token},30000);await pullProductsFromSupabase({silent:false});fillProductFilters();renderPriceList();toast(`${result?.restored_count||0} perubahan berhasil dibatalkan`);if(!document.getElementById('productHistoryModal')?.classList.contains('hidden'))await loadProductHistory()}catch(e){toast(`Undo gagal: ${e.message}`)}}

function normalizeProductImportHeader(value){
 return String(value??'').trim().toLowerCase().replace(/[_\-]+/g,' ').replace(/\s+/g,' ');
}
function normalizeImportedBarcode(value){
 if(value===null||value===undefined||value==='')return '';
 if(typeof value==='number'&&Number.isFinite(value))return String(Math.trunc(value));
 return String(value).trim().replace(/^'/,'').replace(/\.0+$/,'').replace(/\s+/g,'');
}
function normalizeImportedProductName(value){
 return String(value??'').trim().toLowerCase().replace(/\s+/g,' ');
}
function parseImportedProductPrice(value){
 if(typeof value==='number'&&Number.isFinite(value))return Math.round(value);
 let text=String(value??'').trim();
 if(!text)return NaN;
 text=text.replace(/^rp\s*/i,'').replace(/\s+/g,'');
 text=text.replace(/[.,]00$/,'');
 const digits=text.replace(/[^0-9-]/g,'');
 const price=Number(digits);
 return Number.isFinite(price)&&price>=0?Math.round(price):NaN;
}
function parseImportedProductDiscount(value){
 if(value===null||value===undefined||value==='')return 0;
 if(typeof value==='number'&&Number.isFinite(value)){
  return normalizeProductDiscount(Math.abs(value)<=1?value*100:value);
 }
 let text=String(value).trim();
 if(!text)return 0;
 const percent=text.includes('%');
 text=text.replace('%','').replace(',','.').replace(/[^0-9.\-]/g,'');
 const n=Number(text);
 if(!Number.isFinite(n))return NaN;
 return normalizeProductDiscount(!percent&&Math.abs(n)<=1?n*100:n);
}
function findProductImportColumns(rows){
 const aliases={
  barcode:['barcode','kode barang','kode produk','kode','sku','plu'],
  name:['nama barang','nama produk','product name','nama','produk','barang','item'],
  category:['kategori barang','kategori produk','kategori','category'],
  price:['harga jual','harga produk','harga barang','harga','price'],
  discount:['diskon persen','diskon persentase','diskon %','diskon','discount','discount %']
 };
 for(let r=0;r<Math.min(rows.length,30);r++){
  const headers=(rows[r]||[]).map(normalizeProductImportHeader);
  const find=keys=>headers.findIndex(h=>keys.includes(h));
  const barcode=find(aliases.barcode),name=find(aliases.name),category=find(aliases.category),price=find(aliases.price),discount=find(aliases.discount);
  if(price>=0&&(barcode>=0||name>=0))return {headerRow:r,barcode,name,category,price,discount};
 }
 return null;
}
async function importProductPricesExcel(event){
 const input=event?.target;
 const file=input?.files?.[0];
 if(!file)return;
 if(currentUser?.role!=='admin'){input.value='';return}
 if(typeof XLSX==='undefined'){toast('Pembaca Excel belum tersedia. Pastikan internet aktif.');input.value='';return}
 const importBtn=document.getElementById('importProductPriceBtn');
 if(importBtn){importBtn.disabled=true;importBtn.textContent='Membaca Excel...'}
 try{
  const bytes=await file.arrayBuffer();
  const workbook=XLSX.read(bytes,{type:'array',cellDates:false});
  const imported=[];
  let sheetsRead=0;
  for(const sheetName of workbook.SheetNames){
   const sheet=workbook.Sheets[sheetName];
   const rows=XLSX.utils.sheet_to_json(sheet,{header:1,raw:true,defval:''});
   const columns=findProductImportColumns(rows);
   if(!columns)continue;
   sheetsRead++;
   for(let i=columns.headerRow+1;i<rows.length;i++){
    const row=rows[i]||[];
    const barcode=columns.barcode>=0?normalizeImportedBarcode(row[columns.barcode]):'';
    const name=columns.name>=0?String(row[columns.name]??'').trim():'';
    const category=columns.category>=0?String(row[columns.category]??'').trim():'';
    const price=parseImportedProductPrice(row[columns.price]);
    const discount=columns.discount>=0?parseImportedProductDiscount(row[columns.discount]):0;
    if((!barcode&&!name)||!Number.isFinite(price)||!Number.isFinite(discount))continue;
    imported.push({barcode,name,category,price,discount,row:i+1,sheet:sheetName});
   }
  }
  if(!sheetsRead)throw new Error('Kolom Barcode/Kode, Nama Barang, dan Harga tidak ditemukan.');
  if(!imported.length)throw new Error('Tidak ada baris harga yang dapat dibaca.');

  const products=productCatalog();
  const barcodeIndex=new Map();
  const nameIndex=new Map();
  products.forEach((product,index)=>{
   const barcode=normalizeImportedBarcode(product.code);
   const name=normalizeImportedProductName(product.name);
   if(barcode&&!barcodeIndex.has(barcode))barcodeIndex.set(barcode,index);
   if(name&&!nameIndex.has(name))nameIndex.set(name,index);
  });

  let updated=0,unchanged=0,notFound=0,invalid=0,duplicateRows=0;
  const seen=new Set();
  const missingExamples=[];
  for(const item of imported){
   const rowKey=item.barcode?`b:${item.barcode}`:`n:${normalizeImportedProductName(item.name)}`;
   if(seen.has(rowKey))duplicateRows++;
   seen.add(rowKey);
   let index=item.barcode?barcodeIndex.get(item.barcode):undefined;
   if(index===undefined&&item.name)index=nameIndex.get(normalizeImportedProductName(item.name));
   if(index===undefined){
    notFound++;
    if(missingExamples.length<5)missingExamples.push(item.name||item.barcode);
    continue;
   }
   if(!Number.isFinite(item.price)||item.price<0||!Number.isFinite(item.discount)){invalid++;continue}
   const current=products[index];
   const next={
    ...current,
    code:item.barcode||current.code||'',
    name:item.name||current.name,
    category:item.category||current.category||'Tanpa Kategori',
    price:item.price,
    discount:normalizeProductDiscount(item.discount)
   };
   const changed=String(current.code||'')!==String(next.code||'')
    ||String(current.name||'')!==String(next.name||'')
    ||String(current.category||'')!==String(next.category||'')
    ||Number(current.price)!==Number(next.price)
    ||normalizeProductDiscount(current.discount)!==normalizeProductDiscount(next.discount);
   if(!changed){unchanged++;continue}
   products[index]=next;
   updated++;
  }

  if(updated){
   saveProductCatalogLocal(products);
   fillProductFilters();
   renderPriceList();
  }
  let synced=false;
  if(updated&&navigator.onLine)synced=await syncProductsToSupabase({silent:true});
  if(updated&&!synced)scheduleProductSync();
  const details=[
   `Produk diperbarui (harga/diskon/data): ${updated}`,
   `Produk tidak berubah: ${unchanged}`,
   `Produk tidak ditemukan: ${notFound}`,
   `Baris duplikat dalam Excel: ${duplicateRows}`
  ];
  if(invalid)details.push(`Harga tidak valid: ${invalid}`);
  if(missingExamples.length)details.push(`Contoh tidak ditemukan: ${missingExamples.join(', ')}`);
  details.push(updated?(synced?'Data berhasil disimpan ke Supabase.':'Data tersimpan di perangkat dan akan disinkronkan saat online.'):'Tidak ada harga yang perlu diperbarui.');
  alert(`Import / Update Harga Selesai\n\n${details.join('\n')}`);
 }catch(error){
  console.error('Import harga gagal',error);
  alert(`Import harga gagal.\n\n${error.message||'Periksa format file Excel.'}`);
 }finally{
  if(input)input.value='';
  if(importBtn){importBtn.disabled=false;importBtn.textContent='Import / Update Harga'}
 }
}

function openProductCreateModal(){
 if(currentUser?.role!=="admin")return;
 document.getElementById('productModalEditId').value='';
 document.getElementById('productModalCodeInput').value='';
 document.getElementById('productModalNameInput').value='';
 fillProductCategoryInput('');
 document.getElementById('productModalPriceInput').value='';
 document.getElementById('productModalDiscountInput').value='0';
 document.getElementById('productModalActiveInput').checked=true;
 document.getElementById('productEditModalTitle').textContent='Tambah Barang';
 const eyebrow=document.getElementById('productModalEyebrow');if(eyebrow)eyebrow.textContent='MASTER PRODUK';
 const btn=document.getElementById('productModalSaveBtn');if(btn){btn.disabled=false;btn.textContent='Simpan Barang'}
 document.getElementById('productEditModal').classList.remove('hidden');
 document.body.classList.add('modal-open');
 setTimeout(()=>document.getElementById('productModalNameInput')?.focus(),40);
}
function editProduct(id){
 if(currentUser?.role!=='admin')return;
 const x=productCatalog().find(p=>String(p.id)===String(id));if(!x)return;
 document.getElementById('productModalEditId').value=x.id;
 document.getElementById('productModalCodeInput').value=x.code||'';
 document.getElementById('productModalNameInput').value=x.name||'';
 fillProductCategoryInput(x.category||'');
 document.getElementById('productModalPriceInput').value=Number(x.price)||0;
 document.getElementById('productModalDiscountInput').value=normalizeProductDiscount(x.discount);
 document.getElementById('productModalActiveInput').checked=x.active!==false;
 document.getElementById('productEditModalTitle').textContent='Edit Produk';
 const eyebrow=document.getElementById('productModalEyebrow');if(eyebrow)eyebrow.textContent='MASTER PRODUK';
 const btn=document.getElementById('productModalSaveBtn');if(btn){btn.disabled=false;btn.textContent='Simpan Perubahan'}
 document.getElementById('productEditModal').classList.remove('hidden');
 document.body.classList.add('modal-open');
 setTimeout(()=>document.getElementById('productModalPriceInput')?.focus(),40);
}
function closeProductEditModal(){
 document.getElementById('productEditModal')?.classList.add('hidden');
 document.body.classList.remove('modal-open');
 const btn=document.getElementById('productModalSaveBtn');if(btn){btn.disabled=false;btn.textContent='Simpan'}
}
function handleProductEditBackdrop(event){if(event.target?.id==='productEditModal')closeProductEditModal()}
async function saveProductFromModal(){
 if(currentUser?.role!=='admin')return;
 const id=document.getElementById('productModalEditId').value;
 const name=document.getElementById('productModalNameInput').value.trim();
 const category=document.getElementById('productModalCategoryInput').value.trim();
 const price=Number(document.getElementById('productModalPriceInput').value);
 const discount=normalizeProductDiscount(document.getElementById('productModalDiscountInput').value);
 if(!name||!category||!Number.isFinite(price)||price<0)return toast('Nama, kategori, dan harga wajib diisi');
 const btn=document.getElementById('productModalSaveBtn');
 const normalLabel=id?'Simpan Perubahan':'Simpan Barang';
 if(btn){btn.disabled=true;btn.textContent='Menyimpan...'}
 try{
  const rows=productCatalog();
  const payload={
   id:id||makeProductId(),
   code:document.getElementById('productModalCodeInput').value.trim(),
   name,
   category,
   price:Math.round(price),
   discount,
   active:document.getElementById('productModalActiveInput').checked
  };
  if(navigator.onLine){
   await upsertSingleProductToSupabase(payload);
  }
  const i=rows.findIndex(x=>String(x.id)===String(payload.id));
  if(i>=0)rows[i]={...rows[i],...payload};else rows.push(payload);
  saveProductCatalogLocal(rows);
  fillProductFilters();
  renderPriceList();
  closeProductEditModal();
  toast(id?'Perubahan produk berhasil disimpan':'Barang berhasil ditambahkan');
  if(!navigator.onLine)scheduleProductSync();
 }catch(e){
  console.error('Gagal menyimpan produk',e);
  toast(`Gagal menyimpan: ${e.message}`);
 }finally{
  if(btn){btn.disabled=false;btn.textContent=normalLabel}
 }
}
async function deleteProduct(id){
 if(currentUser?.role!=='admin')return;const x=productCatalog().find(p=>String(p.id)===String(id));if(!x||!confirm(`Hapus barang ${x.name}?`))return;
 saveProductCatalogLocal(productCatalog().filter(p=>String(p.id)!==String(id)));const map=productAssignments();Object.keys(map).forEach(k=>map[k]=(map[k]||[]).filter(v=>String(v)!==String(id)));saveProductAssignmentsLocal(map);fillProductFilters();renderPriceList();const ok=navigator.onLine?await syncProductsToSupabase({silent:true}):false;toast(ok?'Barang berhasil dihapus':'Barang dihapus lokal dan akan disinkronkan saat online');if(!ok)scheduleProductSync();
}
const PRODUCT_ASSIGNMENT_COLLAPSE_KEY="rml_product_assignment_collapsed_v1";
function isProductAssignmentCollapsed(){return localStorage.getItem(PRODUCT_ASSIGNMENT_COLLAPSE_KEY)!=="0"}
function applyProductAssignmentPanelState(){
 const body=document.getElementById('productAssignmentBody'),btn=document.getElementById('productAssignmentToggleBtn');
 if(!body||!btn)return;
 const collapsed=isProductAssignmentCollapsed();
 body.classList.toggle('collapsed',collapsed);
 btn.textContent=collapsed?'Tampilkan':'Sembunyikan';
 btn.setAttribute('aria-expanded',collapsed?'false':'true');
}
function toggleProductAssignmentPanel(){
 localStorage.setItem(PRODUCT_ASSIGNMENT_COLLAPSE_KEY,isProductAssignmentCollapsed()?'0':'1');
 applyProductAssignmentPanelState();
}

function renderProductAssignments(){
 if(currentUser?.role!=='admin')return;
 const assignmentList=document.getElementById('productAssignmentList');
 if(!assignmentList)return;
 const email=document.getElementById('productSalesFilter')?.value;
 const area=document.getElementById('productAreaFilter')?.value;
 const customerNo=document.getElementById('productShopFilter')?.value||'';
 if(!email){assignmentList.innerHTML='<div class="empty">Belum ada akun Sales.</div>';const c=document.getElementById('productAssignmentCollapseSummary');if(c)c.textContent='Belum ada akun Sales.';return}
 if(!area){assignmentList.innerHTML='<div class="empty">Sales ini belum memiliki area tugas.</div>';const c=document.getElementById('productAssignmentCollapseSummary');if(c)c.textContent='Sales ini belum memiliki area tugas.';return}
 const cat=document.getElementById('productAssignCategoryFilter')?.value||'';
 const q=(document.getElementById('productAssignSearchInput')?.value||'').trim().toLowerCase();
 const selected=new Set(assignedProductIds(email,area,customerNo).map(String));
 const rows=productCatalog().filter(x=>x.active!==false&&(!cat||x.category===cat)&&(!q||`${x.code||''} ${x.name||''}`.toLowerCase().includes(q))).sort((a,b)=>String(a.name).localeCompare(String(b.name),'id'));
 const shop=customers().find(c=>String(c.no)===String(customerNo));
 const scope=shop?`${shop.code||'-'} · ${shop.name}`:'Default Area';
 const summaryText=`${email.split('@')[0]} · ${area} · ${scope} · ${rows.length} barang tampil · ${rows.filter(x=>selected.has(String(x.id))).length} dipilih`;const summary=document.getElementById('productAssignmentSummary');if(summary)summary.textContent=summaryText;const collapseSummary=document.getElementById('productAssignmentCollapseSummary');if(collapseSummary)collapseSummary.textContent=summaryText;
 assignmentList.innerHTML=rows.map(x=>`<label class="product-assignment-item"><input type="checkbox" ${selected.has(String(x.id))?'checked':''} onchange="toggleProductAssignment('${esc(email)}','${esc(area)}','${esc(customerNo)}','${esc(x.id)}',this.checked)"><span><strong>${esc(x.name)}</strong><small>${esc(x.category)} · ${esc(x.code||'Tanpa Barcode')} · ${formatProductPrice(x.price)}</small></span></label>`).join('')||'<div class="empty">Tidak ada barang pada filter ini.</div>';
}

async function toggleProductAssignment(email,area,customerNo,id,checked){
 const map=productAssignments(),key=productAssignmentKey(email,area,customerNo),set=new Set(assignedProductIds(email,area,customerNo).map(String));
 checked?set.add(String(id)):set.delete(String(id));map[key]=[...set];saveProductAssignmentsLocal(map);
 const ok=navigator.onLine?await syncProductsToSupabase({silent:true}):false;if(!ok)scheduleProductSync();
}
async function setAllVisibleProductAssignments(checked){
 const email=document.getElementById('productSalesFilter')?.value,area=document.getElementById('productAreaFilter')?.value,customerNo=document.getElementById('productShopFilter')?.value||'';if(!email||!area)return;
 const cat=document.getElementById('productAssignCategoryFilter')?.value||'';const q=(document.getElementById('productAssignSearchInput')?.value||'').trim().toLowerCase();
 const visible=productCatalog().filter(x=>x.active!==false&&(!cat||x.category===cat)&&(!q||`${x.code||''} ${x.name||''}`.toLowerCase().includes(q))).map(x=>String(x.id));
 const map=productAssignments(),key=productAssignmentKey(email,area,customerNo),set=new Set(assignedProductIds(email,area,customerNo).map(String));visible.forEach(id=>checked?set.add(id):set.delete(id));map[key]=[...set];saveProductAssignmentsLocal(map);renderProductAssignments();
 const ok=navigator.onLine?await syncProductsToSupabase({silent:true}):false;toast(ok?'Pembagian barang berhasil disimpan':'Pembagian tersimpan lokal dan akan disinkronkan saat online');if(!ok)scheduleProductSync();
}
async function copyProductAssignmentsFromArea(){
 const email=document.getElementById('productSalesFilter')?.value,targetArea=document.getElementById('productAreaFilter')?.value,customerNo=document.getElementById('productShopFilter')?.value||'',sourceArea=document.getElementById('productCopyAreaFilter')?.value;
 if(!email||!targetArea||!sourceArea)return toast('Pilih area sumber');
 if(!confirm(`Salin pembagian barang dari ${sourceArea} ke ${targetArea}?`))return;
 const map=productAssignments();map[productAssignmentKey(email,targetArea,customerNo)]=[...assignedProductIds(email,sourceArea).map(String)];saveProductAssignmentsLocal(map);renderProductAssignments();
 const ok=navigator.onLine?await syncProductsToSupabase({silent:true}):false;toast(ok?'Pembagian barang berhasil disalin':'Pembagian tersimpan lokal dan akan disinkronkan saat online');if(!ok)scheduleProductSync();
}

const APP_VERSION="2.0.4";
const USER_SETTINGS_KEY="rml_user_accounts_v1";
const DEFAULT_USERS=[
{email:"rini@rml.app",loginName:"rini",active:true,phone:"085668027045",name:"Rini",role:"sales",mustChangePassword:true,canSwitchAreaFreely:false},
{email:"lisna@rml.app",loginName:"lisna",active:true,phone:"085218600582",name:"Lisna",role:"sales",mustChangePassword:true,canSwitchAreaFreely:false},
{email:"septino@rml.app",loginName:"septino",active:true,phone:"08116946999",name:"Septino",role:"supervisor",mustChangePassword:true,canSwitchAreaFreely:false},
{email:"admin@rml.app",loginName:"admin",active:true,phone:"082284879722",name:"Admin",role:"admin",mustChangePassword:true,canSwitchAreaFreely:false}];
function normalizeKnownUserRole(user){
 if(!user)return user;
 const normalized={...user,role:String(user.role||"").trim().toLowerCase()};
 // Akun Septino tetap Supervisor sesuai aturan aplikasi yang sudah ada.
 if(String(user.email||"").trim().toLowerCase()==="septino@rml.app") return {...normalized,role:"supervisor",canSwitchAreaFreely:false};
 return normalized;
}
function isAdminRole(user=currentUser){
 const role=String(user?.role||"").trim().toLowerCase();
 return ["admin","administrator","superadmin","super_admin"].includes(role);
}
function loadUsers(){
 try{
  const saved=JSON.parse(localStorage.getItem(USER_SETTINGS_KEY)||"null");
  if(Array.isArray(saved)){
   const mergedDefaults=DEFAULT_USERS.map(def=>{const old=saved.find(x=>x.email===def.email)||{};let merged={...def,...old};merged=normalizeKnownUserRole(merged);if(typeof merged.canSwitchAreaFreely!=="boolean")merged.canSwitchAreaFreely=def.canSwitchAreaFreely===true;return merged});
   const extras=saved.filter(x=>x&&x.email&&!DEFAULT_USERS.some(def=>def.email===x.email)).map(x=>({...x,role:x.role||"sales",active:x.active!==false,canSwitchAreaFreely:x.canSwitchAreaFreely===true ,mustChangePassword:x.mustChangePassword!==false}));
   return [...mergedDefaults,...extras];
  }
 }catch(e){}
 return DEFAULT_USERS.map(x=>({...x}));
}
let USERS=loadUsers();
function isSupervisorUser(user=currentUser){
 return Boolean(user&&user.role==="supervisor");
}
function canViewAllSalesHistory(user=currentUser){return Boolean(user&&(user.role==="admin"||isSupervisorUser(user)));}
function persistUsers(){localStorage.setItem(USER_SETTINGS_KEY,JSON.stringify(USERS));}
async function pullUsersFromSupabase({silent=true}={}){
 const session=getSbSession();
 if(!navigator.onLine||!session?.session_token)return false;
 try{
  const data=await rpc('app_get_users',{p_token:session.session_token});
  if(!Array.isArray(data))return true;
  const remoteUsers=data.map(u=>normalizeKnownUserRole({email:u.account_key,loginName:u.login_name||'',name:u.display_name||'',phone:u.phone||'',role:u.role||'sales',active:u.active!==false,mustChangePassword:!!u.must_change_password,canSwitchAreaFreely:u.can_switch_area_freely===true})).filter(u=>u.email&&u.active!==false);

  // SERVER adalah sumber kebenaran untuk daftar akun.
  // Jangan mempertahankan akun lokal yang sudah tidak dikembalikan server,
  // karena akun seperti itu biasanya sudah dinonaktifkan/dihapus di perangkat lain.
  // Ini mencegah Sales lama (mis. Andi) muncul kembali dari localStorage.
  if(Array.isArray(data)){
   USERS=remoteUsers;
   persistUsers();
  }
  return true;
 }catch(e){if(!silent)console.warn('Gagal mengambil akun dari server',e);return false}
}
function normalizePhone(value){return String(value||"").replace(/[^0-9]/g,"");}

const DB_NAME="rml_sales_visit_db";
const DB_VERSION=1;
const STORE_VISITS="visits";
const STORE_META="meta";

const AREA_ASSIGNMENT_KEY="rml_area_assignments_v1";
function allAreas(){return [...new Set(customers().filter(c=>!c.isHidden).map(c=>c.area).filter(Boolean))].sort((a,b)=>a.localeCompare(b,"id",{numeric:true}));}
function defaultAreaAssignments(){const r={};const areas=allAreas();USERS.filter(u=>u.role==="sales").forEach(u=>r[u.email]=[...new Set(customers().filter(c=>!c.isHidden&&(c.assignedSalesEmail===u.email||c.assignedSalesEmail==="__ALL__")).map(c=>c.area).filter(Boolean))]);USERS.filter(u=>u.role==="supervisor").forEach(u=>r[u.email]=[...areas]);return r;}
function getAreaAssignments(){
  let map=null;
  try{
    const raw=localStorage.getItem(AREA_ASSIGNMENT_KEY);
    map=raw?JSON.parse(raw):null;
  }catch(e){map=null}
  if(!map||typeof map!=="object")return defaultAreaAssignments();
  return map;
}
function ensureSalesAreaAssignment(email){
  if(!email)return [];
  const map=getAreaAssignments();
  const current=Array.isArray(map[email])?map[email]:[];
  if(current.length)return current;
  const defaults=defaultAreaAssignments();
  const fallback=Array.isArray(defaults[email])?defaults[email]:[];
  if(fallback.length){
    map[email]=[...new Set(fallback)];
    localStorage.setItem(AREA_ASSIGNMENT_KEY,JSON.stringify(map));
    return map[email];
  }
  return [];
}
function assignedAreasForSales(email){
  const map=getAreaAssignments();
  const current=Array.isArray(map[email])?map[email]:[];
  if(current.length)return current;
  return ensureSalesAreaAssignment(email);
}
function assignedAreasForUser(email){
  const user=USERS.find(u=>u.email===email)||currentUser;
  if(user?.role==="supervisor"){
    const map=getAreaAssignments();
    if(!Array.isArray(map[email])){
      map[email]=allAreas();
      localStorage.setItem(AREA_ASSIGNMENT_KEY,JSON.stringify(map));
    }
    return Array.isArray(map[email])?map[email]:[];
  }
  return assignedAreasForSales(email);
}
function isAreaAssigned(email,area){return assignedAreasForUser(email).includes(area)}
function canSwitchAreaFreely(user=currentUser){return !!(user&&user.role==="sales"&&user.canSwitchAreaFreely===true)}
const AREA_ASSIGNMENT_COLLAPSE_KEY="rml_area_assignment_collapsed_v1";
function isAreaAssignmentCollapsed(){return localStorage.getItem(AREA_ASSIGNMENT_COLLAPSE_KEY)==="1"}
function applyAreaAssignmentPanelState(){
 const body=document.getElementById("areaAssignmentBody"),header=document.getElementById("areaAssignmentHeader"),text=document.getElementById("areaAssignmentToggleText"),chevron=document.getElementById("areaAssignmentChevron");
 if(!body||!header)return;const collapsed=isAreaAssignmentCollapsed();body.classList.toggle("collapsed",collapsed);header.classList.toggle("collapsed",collapsed);header.setAttribute("aria-expanded",String(!collapsed));if(text)text.textContent=collapsed?"Buka":"Tutup";if(chevron)chevron.textContent=collapsed?"›":"⌄";
}
function toggleAreaAssignmentPanel(){localStorage.setItem(AREA_ASSIGNMENT_COLLAPSE_KEY,isAreaAssignmentCollapsed()?"0":"1");applyAreaAssignmentPanelState()}
function toggleTargetSettingsPanel(){const body=document.getElementById("targetSettingsBody");if(!body)return;const collapsed=body.classList.toggle("collapsed");document.getElementById("targetSettingsHeader")?.setAttribute("aria-expanded",collapsed?"false":"true");const text=document.getElementById("targetSettingsToggleText");if(text)text.textContent=collapsed?"Buka":"Tutup";const chev=document.getElementById("targetSettingsChevron");if(chev)chev.textContent=collapsed?"›":"⌄";localStorage.setItem("rml_target_settings_collapsed",collapsed?"1":"0");}
function applyTargetSettingsPanelState(){const body=document.getElementById("targetSettingsBody");if(!body)return;const collapsed=localStorage.getItem("rml_target_settings_collapsed")==="1";body.classList.toggle("collapsed",collapsed);document.getElementById("targetSettingsHeader")?.setAttribute("aria-expanded",collapsed?"false":"true");const text=document.getElementById("targetSettingsToggleText");if(text)text.textContent=collapsed?"Buka":"Tutup";const chev=document.getElementById("targetSettingsChevron");if(chev)chev.textContent=collapsed?"›":"⌄";}
function showAreaAssignments(){if(!(currentUser?.role==="admin"||isSupervisorUser()))return;hide();document.getElementById("assignmentView").classList.remove("hidden");renderAreaAssignments();renderUserManagement();applyAreaAssignmentPanelState();}
function renderAreaAssignments(){
 const areas=allAreas(),sales=USERS.filter(u=>u.role==='sales'),supervisors=USERS.filter(u=>u.role==='supervisor'),map=getAreaAssignments(),host=document.getElementById('areaAssignmentMatrix');if(!host)return;
 const supervisorCols=supervisors.map(u=>`<th><div>${esc(u.name)}</div><small class="assignment-role-note">Supervisor</small></th>`).join('');
 host.innerHTML=`<table class="assignment-matrix"><thead><tr><th>Area</th>${sales.map(u=>`<th>${esc(u.name)}</th>`).join("")}${supervisorCols}</tr></thead><tbody>${areas.map(a=>{const encoded=encodeURIComponent(a);return `<tr><td><div class="area-name-cell"><strong>${esc(a)}</strong><button class="area-edit-btn" type="button" onclick="renameAreaName('${encoded}')" aria-label="Edit nama area ${esc(a)}">Edit</button></div></td>${sales.map(u=>`<td><input type="checkbox" ${((map[u.email]||[]).includes(a))?"checked":""} onchange="toggleAreaAssignment('${u.email}','${encoded}',this.checked)"></td>`).join("")}${supervisors.map(u=>`<td><input type="checkbox" ${((map[u.email]||allAreas()).includes(a))?"checked":""} onchange="toggleAreaAssignment('${u.email}','${encoded}',this.checked)"></td>`).join("")}</tr>`}).join("")}</tbody></table>`;
 const summary=document.getElementById("areaAssignmentCollapseSummary");if(summary){const totalChecked=sales.reduce((n,u)=>n+(map[u.email]||[]).length,0);summary.textContent=`${areas.length} area · ${sales.length} sales${supervisors.length?` · ${supervisors.length} supervisor`:''} · ${totalChecked} penugasan aktif`;}applyAreaAssignmentPanelState();
}
async function toggleAreaAssignment(email,encodedArea,checked){
 const area=decodeURIComponent(encodedArea),map=getAreaAssignments(),user=USERS.find(u=>u.email===email);
 // Supervisor yang belum punya entry lokal dianggap memiliki semua area sebelum checkbox diubah.
 const base=(Array.isArray(map[email])?map[email]:((user?.role==='supervisor')?allAreas():[]));
 const set=new Set(base); checked?set.add(area):set.delete(area); map[email]=[...set];
 localStorage.setItem(AREA_ASSIGNMENT_KEY,JSON.stringify(map));
 renderAreaAssignments();
 try{
   const session=getSbSession();
   if(currentUser?.role==='admin'||isSupervisorUser(currentUser)){
     if(navigator.onLine&&session?.session_token){
       await rpc('app_admin_set_user_area_assignments',{p_token:session.session_token,p_sales_email:email,p_areas:map[email]||[]});
     }
   }
   markRemoteAreaAssignmentReady(email);
   toast("Penugasan area disimpan");
 }catch(e){
   console.error('Gagal menyimpan penugasan area:',e);
   toast(`Tersimpan di perangkat, sinkronisasi server gagal: ${e.message||'Periksa koneksi/SQL'}`);
 }
}
async function renameAreaName(encodedOldArea){
 if(currentUser?.role!=="admin")return;const oldArea=decodeURIComponent(encodedOldArea),input=prompt("Ubah nama area",oldArea);if(input===null)return;const newArea=String(input||"").trim();if(!newArea){toast("Nama area tidak boleh kosong");return}if(newArea===oldArea)return;if(allAreas().some(a=>a.toLowerCase()===newArea.toLowerCase())){toast("Nama area sudah digunakan");return}
 const rows=customers().map(c=>String(c.area||"").trim()===oldArea?{...c,area:newArea}:c);saveCustomers(rows,{sync:false});
 const assignments=getAreaAssignments();Object.keys(assignments).forEach(email=>{assignments[email]=[...new Set((assignments[email]||[]).map(a=>a===oldArea?newArea:a))]});localStorage.setItem(AREA_ASSIGNMENT_KEY,JSON.stringify(assignments));
 const products=productAssignments(),migrated={};Object.entries(products).forEach(([key,value])=>{const parts=key.split("@@");if(parts.length>=2&&parts[1]===oldArea)parts[1]=newArea;migrated[parts.join("@@")]=value});saveProductAssignmentsLocal(migrated);
 try{await Promise.all([syncCustomersToSupabase({silent:true}),syncSettingsToSupabase(),syncProductsToSupabase({silent:true})]);toast("Nama area berhasil diubah")}catch(e){console.error(e);toast("Nama area diubah lokal dan akan disinkronkan saat online")}
 fillAreas();fillHistorySalesFilter();renderAreaAssignments();
}
function resetAreaAssignments(){if(!confirm("Reset penugasan area ke default?"))return;localStorage.removeItem(AREA_ASSIGNMENT_KEY);renderAreaAssignments();toast("Penugasan direset")}
function renderUserManagement(){
 const host=document.getElementById("userManagementList");
 if(!host)return;
 const visibleUsers=currentUser?.role==="supervisor"?USERS.filter(u=>u.role==="sales"):USERS;
 host.innerHTML=visibleUsers.map(u=>{const index=USERS.indexOf(u);return `<div class="user-setting-card">
  <div class="user-setting-head"><div><strong>${esc(u.role==="admin"?"Admin":(u.role==="supervisor"?"Supervisor":"Sales"))}</strong><span>${esc(u.email)}</span></div><span class="badge">${esc(u.role==="admin"?"ADMIN":(u.role==="supervisor"?"SUPERVISOR":"SALES"))}</span></div>
  ${currentUser?.role==="admin"&&u.role!=="admin"?`<label>Peran Akun</label><select id="userRole_${index}" class="user-role-select"><option value="sales" ${u.role==="sales"?"selected":""}>Sales</option><option value="supervisor" ${u.role==="supervisor"?"selected":""}>Supervisor</option></select><small class="user-role-help">Admin dapat mengubah Sales menjadi Supervisor.</small>`:""}
  <label>Nama Tampilan</label>
  <input id="userName_${index}" type="text" value="${esc(u.name)}" autocomplete="off">
  <label>Nama Login</label>
  <input id="userLogin_${index}" type="text" value="${esc(u.loginName||u.name.toLowerCase())}" autocomplete="off" autocapitalize="none">
  <label>Nomor Handphone</label>
  <input id="userPhone_${index}" type="tel" inputmode="numeric" value="${esc(u.phone||"")}" autocomplete="off">
  <label class="account-active-row"><input id="userActive_${index}" type="checkbox" ${u.active===false?"":"checked"}> Akun aktif</label>
  ${u.role==="sales"?`<label class="account-active-row permission-row"><input id="userFreeArea_${index}" type="checkbox" ${u.canSwitchAreaFreely===true?"checked":""}> Bebas ganti area tanpa isi alasan outlet</label>`:""}
  <div class="user-setting-actions user-setting-actions-3"><button id="saveUserBtn_${index}" class="primary compact" type="button" onclick="saveUserAccount(${index})">Simpan Akun</button><button class="secondary compact" type="button" onclick="resetUserPassword(${index})">Reset Password</button>${u.role==="sales"?`<button class="danger compact" type="button" onclick="deleteSalesAccount(${index})">Hapus Sales</button>`:""}</div>
 </div>`}).join("");
}
async function saveUserAccount(index){
 if(!(currentUser?.role==="admin"||isSupervisorUser()))return;
 const user=USERS[index];
 if(!user)return;
 const name=document.getElementById(`userName_${index}`).value.trim();
 const loginName=document.getElementById(`userLogin_${index}`).value.trim().toLowerCase();
 const phone=normalizePhone(document.getElementById(`userPhone_${index}`).value);
 const active=document.getElementById(`userActive_${index}`).checked;
 const canSwitchFreely=user.role==="sales"?!!document.getElementById(`userFreeArea_${index}`)?.checked:false;
 const requestedRole=(currentUser?.role==="admin"&&user.role!=="admin")?(document.getElementById(`userRole_${index}`)?.value||user.role):user.role;
 if(!["sales","supervisor"].includes(requestedRole)&&user.role!=="admin")return toast("Peran akun tidak valid");
 const btn=document.getElementById(`saveUserBtn_${index}`);
 if(!name)return toast("Nama tampilan wajib diisi");
 if(!/^[a-z0-9._-]{3,40}$/i.test(loginName))return toast("Nama login minimal 3 karakter dan hanya boleh huruf, angka, titik, garis bawah, atau strip");
 if(phone.length<8)return toast("Nomor handphone tidak valid");
 const duplicateLogin=USERS.some((u,i)=>i!==index&&(u.loginName||u.name).trim().toLowerCase()===loginName);
 if(duplicateLogin)return toast("Nama login sudah digunakan akun lain");
 const duplicatePhone=USERS.some((u,i)=>i!==index&&normalizePhone(u.phone)===phone);
 if(duplicatePhone)return toast("Nomor handphone sudah digunakan akun lain");
 if(!navigator.onLine)return toast("Perubahan akun memerlukan internet");
 const session=getSbSession();
 if(!session?.session_token)return toast("Sesi admin tidak tersedia. Silakan login ulang");
 const before={name:user.name,loginName:user.loginName||user.name.toLowerCase(),phone:user.phone,active:user.active!==false,canSwitchAreaFreely:user.canSwitchAreaFreely===true,role:user.role};
 try{
  if(btn){btn.disabled=true;btn.textContent="Menyimpan..."}
  await rpc('app_admin_upsert_user',{p_token:session.session_token,p_user:{account_key:user.email,display_name:name,login_name:loginName,phone,role:requestedRole,active,can_switch_area_freely:canSwitchFreely}});
  user.name=name;user.loginName=loginName;user.phone=phone;user.active=active;user.canSwitchAreaFreely=canSwitchFreely;user.role=requestedRole;persistUsers();
  if(currentUser.email===user.email){
   currentUser={...currentUser,...user};
   sessionStorage.setItem("rml_user",JSON.stringify(currentUser));
   document.getElementById("userText").textContent=currentUser.name;
 const customerNavLabel=document.getElementById("customersNavLabel");
 if(customerNavLabel)customerNavLabel.textContent=currentUser.role==="sales"?"Pelanggan":"Pembagian";
   const sb=getSbSession();if(sb){sb.display_name=name;setSbSession(sb)}
  }
  fillAreas();fillHistorySalesFilter();renderAreaAssignments();renderUserManagement();
  toast("Akun berhasil diperbarui");
 }catch(e){
  Object.assign(user,before);
  toast(`Gagal menyimpan akun: ${e.message}`);
 }finally{if(btn){btn.disabled=false;btn.textContent="Simpan Akun"}}
}

async function resetUserPassword(index){
 if(!(currentUser?.role==="admin"||isSupervisorUser()))return;const user=USERS[index];if(!user)return;
 if(!confirm(`Reset password ${user.name} menjadi nomor handphone ${user.phone}?`))return;
 if(!navigator.onLine)return toast("Reset password memerlukan internet");
 try{await rpc('app_admin_reset_password',{p_token:getSbSession()?.session_token,p_account_key:user.email});user.password=normalizePhone(user.phone);user.mustChangePassword=true;persistUsers();toast("Password berhasil direset ke nomor handphone");renderUserManagement()}catch(e){toast(`Gagal reset: ${e.message}`)}
}

function passwordIsValid(value){return String(value||"").length>=6}
function showForcedPasswordPage(){
 document.getElementById("loginPage").classList.add("hidden");
 document.getElementById("appPage").classList.add("hidden");
 document.getElementById("forcePasswordPage").classList.remove("hidden");
 document.getElementById("forcePasswordUser").textContent=currentUser?.name||"Pengguna";
 ["forceOldPassword","forceNewPassword","forceConfirmPassword"].forEach(id=>document.getElementById(id).value="");
}
async function saveForcedPassword(){
 const old=document.getElementById("forceOldPassword").value;
 const next=document.getElementById("forceNewPassword").value;
 const confirmValue=document.getElementById("forceConfirmPassword").value;
 const user=USERS.find(u=>u.email===currentUser?.email);
 if(!user)return toast("Akun tidak ditemukan");
 if(!old)return toast("Password lama wajib diisi");
 if(!passwordIsValid(next))return toast("Password baru minimal 6 karakter");
 if(next!==confirmValue)return toast("Konfirmasi password tidak sama");
 if(next===old)return toast("Password baru harus berbeda");
 try{await sbUpdatePassword(old,next)}catch(e){return toast(e.message||"Gagal mengubah password")}
 user.password=next;user.mustChangePassword=false;persistUsers();
 sessionStorage.removeItem("rml_user");setSbSession(null);currentUser=null;
 document.getElementById("forcePasswordPage").classList.add("hidden");
 document.getElementById("loginPage").classList.remove("hidden");
 resetLoginForm();
 toast("Password berhasil diperbarui. Silakan login kembali.");
}
function showAccount(){
 if(!currentUser)return;hide();document.getElementById("accountView").classList.remove("hidden");
 document.getElementById("accountName").textContent=currentUser.name;
 document.getElementById("accountPhone").textContent=currentUser.phone;
 ["accountOldPassword","accountNewPassword","accountConfirmPassword"].forEach(id=>document.getElementById(id).value="");
}
async function changeOwnPassword(){
 const old=document.getElementById("accountOldPassword").value;
 const next=document.getElementById("accountNewPassword").value;
 const confirmValue=document.getElementById("accountConfirmPassword").value;
 const user=USERS.find(u=>u.email===currentUser?.email);
 if(!user)return toast("Akun tidak ditemukan");
 if(!old)return toast("Password lama wajib diisi");
 if(!passwordIsValid(next))return toast("Password baru minimal 6 karakter");
 if(next!==confirmValue)return toast("Konfirmasi password tidak sama");
 if(next===old)return toast("Password baru harus berbeda");
 try{await sbUpdatePassword(old,next)}catch(e){return toast(e.message||"Gagal mengubah password")}
 user.password=next;user.mustChangePassword=false;persistUsers();currentUser={...user};sessionStorage.setItem("rml_user",JSON.stringify(currentUser));
 toast("Password berhasil diubah");showAccount();
}

function openOutsideAreaOrder(){
 const supervisor=isSupervisorUser();
 const areas=supervisor?allAreas():allAreas().filter(a=>a!==getDailyArea());
 if(!areas.length)return toast("Tidak ada outlet yang tersedia");
 hide();
 document.getElementById("outsideAreaOrderView").classList.remove("hidden");
 document.getElementById("outsideOrderActiveArea").textContent=supervisor?"Semua Area":(getDailyArea()||"Belum dipilih");
 const areaWrap=document.getElementById("outsideOrderAreaWrap");
 const searchWrap=document.getElementById("outsideOrderSearchWrap");
 areaWrap?.classList.toggle("hidden",supervisor);
 searchWrap?.classList.toggle("hidden",!supervisor);
 outsideOrderArea.innerHTML=areas.map(a=>`<option>${esc(a)}</option>`).join("");
 const search=document.getElementById("outsideOrderSearch");if(search)search.value="";
 fillOutsideOrderCustomers();renderOrderRows("outsideOrderRows",[{name:"",qty:""}],"outside");outsideOrderNote.value="";
 window.scrollTo({top:0,behavior:"smooth"});
}
function fillOutsideOrderCustomers(){
 const supervisor=isSupervisorUser();
 const q=(document.getElementById("outsideOrderSearch")?.value||"").trim().toLowerCase();
 const rows=customers().filter(c=>customerVisibleToCurrentUser(c)&&(supervisor||c.area===outsideOrderArea.value)).filter(c=>!q||`${c.code||""} ${c.name||""} ${c.area||""}`.toLowerCase().includes(q)).sort(compareCustomerCode);
 outsideOrderCustomer.innerHTML=rows.map(c=>`<option value="${c.no}">${esc(c.code||"-")} • ${esc(c.name)} • ${esc(c.area||"-")}</option>`).join("");
}
function closeOutsideAreaOrder(){isSupervisorUser()?showDashboard():showCustomers()}
function addOutsideAreaOrderRow(){const box=document.getElementById("outsideOrderRows");if(box){const rows=collectVisitOrderRows("outsideOrderRows");rows.push({name:"",qty:""});renderOrderRows("outsideOrderRows",rows,"outside");}}
async function saveOutsideAreaOrder(){const c=customers().find(x=>String(x.no)===String(outsideOrderCustomer.value)),note=serializeVisitOrderRows("outsideOrderRows");if(!c)return toast("Pilih pelanggan");if(!note)return toast("Isi nama barang dan jumlah PCS untuk setiap barang.");const now=new Date().toISOString();await saveVisitOffline({id:`OUT-${Date.now()}-${c.no}`,customerNo:c.no,code:c.code||"",name:c.name||"",area:c.area,salesEmail:currentUser.email,salesName:currentUser.name,checkInAt:now,checkOutAt:now,durationMinutes:0,status:"Ada Order",note,deliveryItems:orderLines(note).map(text=>({text,delivered:false})),visitState:"completed",createdAt:now,syncStatus:"pending",completionType:"outside-area-order",visitType:"Order Luar Area"});await refreshVisitCache();toast("Order luar area berhasil disimpan");isSupervisorUser()?showDashboard():showCustomers()}


function openDB(){
 return new Promise((resolve,reject)=>{
   const req=indexedDB.open(DB_NAME,DB_VERSION);
   req.onupgradeneeded=()=>{
     const db=req.result;
     if(!db.objectStoreNames.contains(STORE_VISITS)){
       const store=db.createObjectStore(STORE_VISITS,{keyPath:"id"});
       store.createIndex("salesEmail","salesEmail",{unique:false});
       store.createIndex("syncStatus","syncStatus",{unique:false});
       store.createIndex("checkOutAt","checkOutAt",{unique:false});
     }
     if(!db.objectStoreNames.contains(STORE_META)){
       db.createObjectStore(STORE_META,{keyPath:"key"});
     }
   };
   req.onsuccess=()=>resolve(req.result);
   req.onerror=()=>reject(req.error);
 });
}
async function idbPut(storeName,value){
 const db=await openDB();
 return new Promise((resolve,reject)=>{
   const tx=db.transaction(storeName,"readwrite");
   tx.objectStore(storeName).put(value);
   tx.oncomplete=()=>resolve(value);
   tx.onerror=()=>reject(tx.error);
 });
}
async function idbGet(storeName,key){
 const db=await openDB();
 return new Promise((resolve,reject)=>{
   const req=db.transaction(storeName,"readonly").objectStore(storeName).get(key);
   req.onsuccess=()=>resolve(req.result);
   req.onerror=()=>reject(req.error);
 });
}
async function idbGetAll(storeName){
 const db=await openDB();
 return new Promise((resolve,reject)=>{
   const req=db.transaction(storeName,"readonly").objectStore(storeName).getAll();
   req.onsuccess=()=>resolve(req.result||[]);
   req.onerror=()=>reject(req.error);
 });
}
async function idbDelete(storeName,key){
 const db=await openDB();
 return new Promise((resolve,reject)=>{
   const tx=db.transaction(storeName,"readwrite");
   tx.objectStore(storeName).delete(key);
   tx.oncomplete=()=>resolve();
   tx.onerror=()=>reject(tx.error);
 });
}
async function migrateLegacyVisits(){
 const legacy=JSON.parse(localStorage.getItem("rml_visits")||"[]");
 if(!legacy.length)return;
 const existing=await idbGetAll(STORE_VISITS);
 const ids=new Set(existing.map(v=>v.id));
 for(const v of legacy){
   if(!ids.has(v.id)){
     await idbPut(STORE_VISITS,{
       ...v,
       syncStatus:v.syncStatus||"pending",
       updatedAt:v.updatedAt||new Date().toISOString()
     });
   }
 }
 localStorage.removeItem("rml_visits");
}
async function getVisitsOffline(){
 return (await idbGetAll(STORE_VISITS)).sort((a,b)=>new Date(b.checkOutAt||b.createdAt)-new Date(a.checkOutAt||a.createdAt));
}
let autoSyncTimer=null;
let autoSyncRetryTimer=null;
let syncInProgress=false;

function scheduleAutoSync(delay=350){
 clearTimeout(autoSyncTimer);
 autoSyncTimer=setTimeout(()=>{
  if(navigator.onLine&&getSbSession()?.session_token){
   syncPendingVisits({silent:true,autoRetry:true});
  }
 },delay);
}

async function saveVisitOffline(visit){
 const row={...visit,syncStatus:"pending",updatedAt:new Date().toISOString()};
 await idbPut(STORE_VISITS,row);
 await updatePendingSyncCount();
 // Setiap data tersimpan, langsung antrekan sinkronisasi ke Supabase.
 scheduleAutoSync();
 return row;
}


const DATA_VERSION="v16.3-edit-area-outlet";
let currentUser=null,selected=null,cameraStream=null,capturedPhotoData="",deferredInstallPrompt=null;

function initializeData(){
 if(localStorage.getItem("rml_data_version")!==DATA_VERSION){
   let existing=[];
   try{existing=JSON.parse(localStorage.getItem("rml_customers")||"[]")}catch(e){}
   const source=existing.length?existing:DEFAULT_CUSTOMERS;
   const migrated=source.map(x=>({
     ...x,
     isHidden:Boolean(x.isHidden),
     assignedSalesEmail:"__ALL__",
     outletStatus:(()=>{
       const old=x.outletStatus||"normal";
       if(["due","dueSoon","promise"].includes(old)) return "dueSoon";
       if(["blocked","pending"].includes(old)) return "pending";
       return "normal";
     })(),
     dueDate:x.dueDate||"",
     dueAmount:Number(x.dueAmount||0),
     outletNote:x.outletNote||""
   }));
   localStorage.setItem("rml_customers",JSON.stringify(migrated));
   localStorage.setItem("rml_data_version",DATA_VERSION);
 }
}
const KM2_KM14_AREA="Km.2 - Km.14";
const KM2_KM14_OUTLET_NAMES=new Set([
 "two r&s mart","akiu","ameng","haiti","lite","herwan","kang eng",
 "agus lubuk","suriyanto","herman km.8","bina setia","suheri",
 "weldy","witanto","edy km.14"
]);
function normalizeOutletName(value){return String(value||"").trim().toLowerCase().replace(/\s+/g," ")}
function applyKm2Km14AreaMigration(list){
 let changed=false;
 const rows=(Array.isArray(list)?list:[]).map(customer=>{
  if(normalizeOutletName(customer?.name)&&KM2_KM14_OUTLET_NAMES.has(normalizeOutletName(customer.name))&&String(customer.area||"").trim().toLowerCase()==="sawang"){
   changed=true;
   return {...customer,area:KM2_KM14_AREA};
  }
  return customer;
 });
 return {rows,changed};
}
function customers(){
 const parsed=JSON.parse(localStorage.getItem("rml_customers")||"[]");
 const migrated=applyKm2Km14AreaMigration(parsed);
 if(migrated.changed)localStorage.setItem("rml_customers",JSON.stringify(migrated.rows));
 return migrated.rows;
}
function saveCustomers(v,{sync=true}={}){localStorage.setItem("rml_customers",JSON.stringify(v));if(sync&&currentUser?.role==="admin")scheduleCustomerSync()}
function visits(){return []}
function saveVisits(v){console.warn("saveVisits legacy dipanggil",v)}
function activeVisitKey(){return currentUser?`rml_active_visit_${currentUser.email}`:""}
function getActiveVisit(){
 if(!currentUser)return null;
 try{
  const raw=localStorage.getItem(activeVisitKey());
  if(!raw)return null;
  const active=JSON.parse(raw);
  if(!active||active.visitState!=="visiting")return null;

  // Repair stale local check-in records. A visit is only considered active
  // for the current local day and (for Sales) the area currently being worked.
  // This prevents an old/deleted visit from blocking checkout in another area.
  const checkInDate=active.checkInAt?new Date(active.checkInAt):null;
  const today=todayLocalKey();
  const checkInDay=checkInDate&&!Number.isNaN(checkInDate.getTime())
    ? `${checkInDate.getFullYear()}-${String(checkInDate.getMonth()+1).padStart(2,"0")}-${String(checkInDate.getDate()).padStart(2,"0")}`
    : "";
  if(!checkInDay||checkInDay!==today){
   localStorage.removeItem(activeVisitKey());
   clearVisitDraft(active);
   return null;
  }
  const currentArea=getDailyArea();
  if(currentUser.role==="sales"&&currentArea&&active.area&&active.area!==currentArea){
   // The active visit belongs to a different/stale area. Do not let it block
   // today's current-area visit. Keep completed history untouched.
   localStorage.removeItem(activeVisitKey());
   clearVisitDraft(active);
   return null;
  }
  return active;
 }catch(e){
  localStorage.removeItem(activeVisitKey());
  return null;
 }
}
function saveActiveVisit(v){localStorage.setItem(activeVisitKey(),JSON.stringify(v))}
function clearActiveVisit(){localStorage.removeItem(activeVisitKey())}

// v1.2.6 - Auto Draft Kunjungan
let visitDraftSaveTimer=null;
function visitDraftKey(active=getActiveVisit()){
 if(!currentUser||!active)return "";
 return `rml_visit_draft_${currentUser.email}_${active.customerNo}`;
}
function getVisitDraft(active=getActiveVisit()){
 const key=visitDraftKey(active);
 if(!key)return null;
 try{return JSON.parse(localStorage.getItem(key)||"null")}catch(e){return null}
}
function clearVisitDraft(active=getActiveVisit()){
 const key=visitDraftKey(active);
 if(key)localStorage.removeItem(key);
}
function collectVisitDraft(active=getActiveVisit()){
 if(!active)return null;
 return {
  customerNo:active.customerNo,
  visitId:active.id,
  status:document.getElementById("visitStatus")?.value||"",
  note:document.getElementById("visitNote")?.value||"",
  paymentStatus:document.querySelector('input[name="visitPaymentStatus"]:checked')?.value||"",
  orderRows:collectVisitOrderRows("visitOrderRows"),
  updatedAt:new Date().toISOString()
 };
}
function saveVisitDraftNow(){
 const active=getActiveVisit();
 if(!active)return;
 const panel=document.getElementById("checkOutPanel");
 if(!panel||panel.classList.contains("hidden"))return;
 const key=visitDraftKey(active),draft=collectVisitDraft(active);
 if(!key||!draft)return;
 try{localStorage.setItem(key,JSON.stringify(draft))}catch(e){console.warn("Auto draft gagal disimpan",e)}
}
function scheduleVisitDraftSave(delay=450){
 clearTimeout(visitDraftSaveTimer);
 visitDraftSaveTimer=setTimeout(saveVisitDraftNow,delay);
}
function restoreVisitDraft(active){
 const draft=getVisitDraft(active);
 if(!draft||String(draft.visitId||"")!==String(active.id||""))return false;
 const statusEl=document.getElementById("visitStatus");
 const noteEl=document.getElementById("visitNote");
 if(statusEl)statusEl.value=draft.status||"";
 updateVisitNoteField();
 if(noteEl)noteEl.value=draft.note||"";
 if(statusEl?.value==="Ada Order"&&Array.isArray(draft.orderRows)){
  renderOrderRows("visitOrderRows",draft.orderRows,"visit");
 }
 document.querySelectorAll('input[name="visitPaymentStatus"]').forEach(el=>{
  el.checked=Boolean(draft.paymentStatus&&el.value===draft.paymentStatus);
 });
 return true;
}
function initializeVisitDraftAutosave(){
 const status=document.getElementById("visitStatus");
 const note=document.getElementById("visitNote");
 if(status&&!status.dataset.draftHandler){
  status.addEventListener("change",()=>scheduleVisitDraftSave(0));
  status.dataset.draftHandler="1";
 }
 if(note&&!note.dataset.draftHandler){
  note.addEventListener("input",()=>scheduleVisitDraftSave());
  note.addEventListener("change",()=>scheduleVisitDraftSave(0));
  note.dataset.draftHandler="1";
 }
 const orderRows=document.getElementById("visitOrderRows");
 if(orderRows&&!orderRows.dataset.draftHandler){
  orderRows.addEventListener("input",()=>scheduleVisitDraftSave());
  orderRows.addEventListener("change",()=>scheduleVisitDraftSave(0));
  orderRows.addEventListener("click",event=>{
   if(event.target.closest("button"))scheduleVisitDraftSave(0);
  });
  orderRows.dataset.draftHandler="1";
 }
 document.querySelectorAll('input[name="visitPaymentStatus"]').forEach(el=>{
  if(!el.dataset.draftHandler){el.addEventListener("change",()=>scheduleVisitDraftSave(0));el.dataset.draftHandler="1";}
 });
 window.addEventListener("pagehide",saveVisitDraftNow);
 document.addEventListener("visibilitychange",()=>{if(document.hidden)saveVisitDraftNow()});
}


function resetLoginForm(){
 const name=document.getElementById("loginName");
 const password=document.getElementById("password");
 const toggle=document.getElementById("passwordToggle");
 if(name)name.value="";
 if(password){password.value="";password.type="password";}
 if(toggle){toggle.textContent="👁";toggle.setAttribute("aria-label","Tampilkan password");}
 setTimeout(()=>name?.focus(),50);
}
function toggleLoginPassword(){
 const password=document.getElementById("password");
 const toggle=document.getElementById("passwordToggle");
 if(!password)return;
 const show=password.type==="password";
 password.type=show?"text":"password";
 if(toggle){toggle.textContent=show?"🙈":"👁";toggle.setAttribute("aria-label",show?"Sembunyikan password":"Tampilkan password");}
 password.focus();
}

async function login(){
 USERS=loadUsers();
 const name=document.getElementById("loginName").value.trim();
 const password=document.getElementById("password").value;
 if(!name||!password)return toast("Nama dan password wajib diisi");
 if(!navigator.onLine)return toast("Login pertama memerlukan internet. Setelah login berhasil, aplikasi tetap dapat dipakai offline.");
 try{
  const auth=await sbSignIn(name,password);
  const p=await sbProfile();if(!p)throw new Error("Profil pengguna tidak ditemukan");
  const local=USERS.find(x=>x.email===p.account_key)||{};
  let permissions=null;
  try{const pr=await rpc("app_get_permissions",{p_token:auth.session_token});permissions=Array.isArray(pr)?pr[0]:pr}catch(e){console.warn("Permission fallback lokal",e)}
  currentUser=normalizeKnownUserRole({...local,email:p.account_key,phone:p.phone||local.phone||"",name:p.display_name,role:p.role,mustChangePassword:!!p.must_change_password,canSwitchAreaFreely:permissions?.can_switch_area_freely??local.canSwitchAreaFreely??false});
  sessionStorage.setItem("rml_user",JSON.stringify(currentUser));localStorage.setItem("rml_cached_user",JSON.stringify(currentUser));
  if(currentUser.mustChangePassword)return showForcedPasswordPage();
  await pullUsersFromSupabase({silent:true});
  currentUser=normalizeKnownUserRole({...currentUser,...(USERS.find(u=>u.email===currentUser.email)||{})});
  sessionStorage.setItem("rml_user",JSON.stringify(currentUser));localStorage.setItem("rml_cached_user",JSON.stringify(currentUser));
  await pullCustomersFromSupabase({silent:true});
  if(currentUser?.role==="sales"){
   const synced=await pullAreaAssignmentsFromSupabase({silent:true});
   if(!synced&&!isRemoteAreaAssignmentReady(currentUser.email))ensureSalesAreaAssignment(currentUser.email);
  }else if(currentUser?.role==="admin"){
   // Admin boleh menyinkronkan seluruh pengaturan. Supervisor tidak boleh
   // melakukan full-sync karena assignment lokal yang lama dapat menimpa
   // assignment supervisor di server. Perubahan area supervisor disimpan
   // lewat RPC per-user pada toggleAreaAssignment().
   try{await syncSettingsToSupabase()}catch(e){console.warn("Sinkronisasi pengaturan admin gagal",e)}
  }
  await pullProductsFromSupabase({silent:true});
  await cleanupVisitsOlderThan30Days({remote:true,silent:true});
  await pullRemoteVisits();openApp();
 }catch(e){toast(e.message||"Nama atau password salah")}
}

async function finishAreaTask(){
 if(!(currentUser?.role==="sales"||isSupervisorUser()))return;
 if(getActiveVisit())return toast("Selesaikan Check Out outlet yang sedang dikunjungi terlebih dahulu");
 await refreshVisitCache();
 const area=getDailyArea();
 if(!area)return toast("Belum ada area aktif hari ini");
 // Supervisor boleh menyelesaikan area tanpa mengisi alasan outlet yang belum dikunjungi.
 if(isSupervisorUser()){
   if(!confirm(`Selesaikan tugas area ${area} hari ini?`))return;
   return completeAreaTask(area);
 }
 // Sales WAJIB mengisi alasan untuk setiap outlet yang belum dikunjungi.
 const pending=getPendingOutletsForArea(area);
 return openUnvisitedReasonModal({type:"finishArea",area,pending});
}
function completeAreaTask(area){
 const key=dailyAreaStorageKey();
 if(key)localStorage.removeItem(key);
 pendingAreaAction=null;
 toast(`Tugas area ${area} hari ini selesai`);
 setTimeout(showDashboard,350);
}
function logout(){
 if(getActiveVisit())return toast("Selesaikan Check Out outlet yang sedang dikunjungi terlebih dahulu");
 if(!confirm("Logout dari aplikasi?"))return;
 completeLogout();
}
function completeLogout(){sessionStorage.removeItem("rml_user");localStorage.removeItem("rml_cached_user");localStorage.removeItem("lastLogin");sessionStorage.removeItem("lastLogin");setSbSession(null);currentUser=null;window.location.replace("index.html")}
function openApp(){
 initializeData();
 if(navigator.onLine&&(currentUser?.role==="admin"||isSupervisorUser()))setTimeout(async()=>{if(await pullUsersFromSupabase({silent:true})){fillAreas();fillHistorySalesFilter();renderAreaAssignments();renderUserManagement();}},350);
 setTimeout(()=>cleanupVisitsOlderThan30Days({remote:navigator.onLine,silent:true}),300);
 if(navigator.onLine){setTimeout(()=>syncPendingVisits(),800);setTimeout(()=>pullProductsFromSupabase({silent:true}),1000);}
 document.getElementById("loginPage").classList.add("hidden");
 document.getElementById("appPage").classList.remove("hidden");
 document.getElementById("roleText").textContent=currentUser.role==="admin"?"Admin":(isSupervisorUser()?"Supervisor":"Sales");
 document.getElementById("userText").textContent=currentUser.name;
 document.getElementById("finishBtn").textContent="Selesai Tugas Area Hari Ini";
 document.getElementById("finishBtn").classList.toggle("hidden",!(currentUser.role==="sales"||isSupervisorUser()));
 document.getElementById("addBtn").classList.toggle("hidden",currentUser.role!=="admin");
 document.getElementById("editBtn").classList.toggle("hidden",currentUser.role!=="admin");
 document.getElementById("hideBtn").classList.toggle("hidden",currentUser.role!=="admin");
 document.getElementById("deleteBtn").classList.toggle("hidden",currentUser.role!=="admin");
 document.getElementById("statusFilter").classList.toggle("hidden",currentUser.role!=="admin");
 document.getElementById("adminCustomerToolbar")?.classList.toggle("hidden",currentUser.role!=="admin");
 document.getElementById("salesCustomerFilter")?.classList.toggle("hidden",currentUser.role!=="admin");
 fillCustomerSalesFilter();
 document.getElementById("exportPdfBtn")?.classList.toggle("hidden",currentUser.role!=="admin");
 document.getElementById("historyRefreshBtn")?.classList.toggle("hidden",false);
 document.getElementById("assignmentNavBtn")?.classList.toggle("hidden",!(currentUser.role==="admin"||isSupervisorUser()));
 document.getElementById("targetNavBtn")?.classList.add("hidden");
 document.getElementById("accountNavBtn")?.classList.remove("hidden");
 document.getElementById("outsideAreaOrderBtn")?.classList.toggle("hidden",!(currentUser.role==="sales"||isSupervisorUser()));
 fillAreas();(currentUser.role==="admin"||isSupervisorUser())?showDashboard():(getDailyArea()?showCustomers():showDailyAreaSelection());
}
function hide(){document.querySelectorAll(".view").forEach(x=>x.classList.add("hidden"))}
function fillAreas(){
 const a=[...new Set(customers().map(x=>x.area))].sort();
 document.getElementById("areaFilter").innerHTML='<option value="">Semua Area</option>'+a.map(x=>`<option>${esc(x)}</option>`).join("");
 document.getElementById("formArea").innerHTML=a.map(x=>`<option>${esc(x)}</option>`).join("");
 const salesUsers=USERS.filter(x=>x.role==="sales");
 document.getElementById("formSales").innerHTML=
   '<option value="">Belum ditentukan</option>'+
   '<option value="__ALL__">Semua Sales</option>'+
   salesUsers.map(x=>`<option value="${esc(x.email)}">${esc(x.name)} — ${esc(x.email)}</option>`).join("");
 document.getElementById("areaCount").textContent=a.length;
 fillHistorySalesFilter();
}
function fillHistorySalesFilter(){
 const el=document.getElementById("historySalesFilter");if(!el)return;
 const selected=el.value;
 el.innerHTML='<option value="">Semua Sales</option>'+USERS.filter(x=>x.role==="sales").map(x=>`<option value="${esc(x.email)}">${esc(x.name)}</option>`).join("");
 if([...el.options].some(o=>o.value===selected))el.value=selected;
}

let visitCache=[];

async function refreshVisitCache(){
 try{visitCache=await getVisitsOffline()}catch(e){visitCache=[]}
 return visitCache;
}
function visitsForCustomer(customerNo){
 return visitCache.filter(v=>String(v.customerNo)===String(customerNo));
}
function lastVisitForCustomer(customerNo){
 return visitsForCustomer(customerNo)[0]||null;
}
function daysSinceVisit(value){
 if(!value)return Infinity;
 return Math.max(0,Math.floor((Date.now()-new Date(value).getTime())/86400000));
}
function lastVisitText(customerNo){
 const last=lastVisitForCustomer(customerNo);
 if(!last)return "Belum pernah dikunjungi";
 const days=daysSinceVisit(last.checkOutAt||last.createdAt);
 if(days===0)return `Terakhir hari ini • ${esc(last.status||"-")}`;
 if(days===1)return `Terakhir kemarin • ${esc(last.status||"-")}`;
 return `Terakhir ${days} hari lalu • ${esc(last.status||"-")}`;
}
function reminderClass(customerNo){
 const last=lastVisitForCustomer(customerNo);
 const days=last?daysSinceVisit(last.checkOutAt||last.createdAt):9999;
 if(days>=60)return "reminder-60";
 if(days>=30)return "reminder-30";
 if(days>=14)return "reminder-14";
 return "";
}
async function manualRefreshDashboard(){
 if(!currentUser)return;
 if(!navigator.onLine){
  await refreshDashboard();
  return toast("Tidak ada internet. Menampilkan data yang tersimpan di perangkat.");
 }
 const button=document.getElementById("dashboardRefreshBtn");
 const originalText=button?.textContent||"Refresh";
 if(button){button.disabled=true;button.textContent="Memuat..."}
 try{
  await syncPendingVisits({silent:true,autoRetry:false});
  await pullCustomersFromSupabase({silent:true});
  await pullRemoteVisits();
  // Manual Refresh must also reconcile remote visit IDs so an Admin deletion
  // immediately removes the stale local history row. This downloads IDs only.
  await reconcileRemoteVisits({force:true});
  await refreshVisitCache();
  // Manual Refresh is an explicit request for fresh data. Promo uses a tiny text-only
  // payload, so force its existing single RPC here rather than adding another query.
  if(typeof pullMonthlyPromos==='function') await pullMonthlyPromos(true);
  await refreshDashboard();
  if(typeof renderMonthlyPromoCard==='function') renderMonthlyPromoCard();
  toast("Data berhasil diperbarui");
 }catch(e){
  console.error("Refresh dashboard gagal",e);
  await refreshDashboard();
  toast(`Refresh gagal: ${e.message||"Periksa koneksi internet"}`);
 }finally{
  if(button){button.disabled=false;button.textContent=originalText}
 }
}

async function showDashboard(){
 hide();
 document.getElementById("dashboardView").classList.remove("hidden");
 await refreshDashboard();
}
async function refreshDashboard(){
 await refreshVisitCache();
 const todayKey=todayLocalKey();
 const allToday=visitCache.filter(v=>(v.checkOutAt||v.createdAt||"").slice(0,10)===todayKey);
 const isAdmin=currentUser.role==="admin";
 document.getElementById("dashboardPriceCard")?.classList.toggle("hidden",isAdmin);
 const today=isAdmin?allToday:allToday.filter(v=>v.salesEmail===currentUser.email);

 document.getElementById("dashboardTitle").textContent=isAdmin?"Dashboard Kunjungan":`Halo, ${currentUser.name}`;
 document.getElementById("dashboardSubtitle").textContent=isAdmin?"Ringkasan aktivitas seluruh sales hari ini":"Progres kunjungan hari ini";
 const dashboardSummary=document.getElementById("dashboardSummary");
 if(dashboardSummary){
  dashboardSummary.classList.toggle("hidden",!isAdmin);
  dashboardSummary.innerHTML=isAdmin?`
   <div class="dashboard-stat clickable-stat" onclick="openVisitDetailModal('','')"><small>Kunjungan Hari Ini</small><strong>${today.length}</strong></div>
   <div class="dashboard-stat clickable-stat" onclick="openVisitDetailModal('','Ada Order')"><small>Ada Order</small><strong>${today.filter(v=>v.status==="Ada Order").length}</strong></div>
   <div class="dashboard-stat clickable-stat" onclick="openVisitDetailModal('','Tidak Order')"><small>Tidak Order</small><strong>${today.filter(v=>v.status==="Tidak Order").length}</strong></div>
   <div class="dashboard-stat clickable-stat" onclick="openVisitDetailModal('','Tidak Bertemu')"><small>Tidak Bertemu</small><strong>${today.filter(v=>v.status==="Tidak Bertemu").length}</strong></div>`:"";
 }
 document.getElementById("dashboardDateLabel").textContent=new Date().toLocaleDateString("id-ID",{day:"2-digit",month:"long",year:"numeric"});

 const statsCard=document.getElementById("allSalesStatsCard");
 const dailyAreaCard=document.getElementById("dailyAreaProgressCard");
 statsCard.classList.remove("hidden");

 if(!isAdmin){
   dailyAreaCard?.classList.add("hidden");
   document.getElementById("salesStatsTitle").textContent="Progres Saya Hari Ini";
   const area=getDailyArea();
   const p=area?areaProgress(area):null;
   document.getElementById("salesStatsList").innerHTML=`<div class="sales-stat-card">
     <div class="sales-stat-top">
       <div><strong>${esc(currentUser.name)}</strong><div class="meta">Area aktif: ${esc(area||"Belum memilih area")}</div></div>
       <span>${today.length} kunjungan</span>
     </div>
     <div class="sales-stat-numbers">
       <div class="sales-stat-number"><strong>${p?p.completed:today.length}</strong><small>Selesai</small></div>
       <div class="sales-stat-number"><strong>${p?p.pending:0}</strong><small>Belum</small></div>
       <div class="sales-stat-number"><strong>${today.filter(v=>v.status==="Ada Order").length}</strong><small>Ada Order</small></div>
       <div class="sales-stat-number"><strong>${today.filter(v=>v.status==="Tidak Bertemu").length}</strong><small>Tidak Bertemu</small></div>
     </div>
     ${isSupervisorUser()?`<div class="dashboard-action-row">${area?`<button class="primary compact" onclick="showCustomers()">Lanjutkan Area ${esc(area)}</button>`:`<button class="primary compact" onclick="showDailyAreaSelection()">Pilih Area Hari Ini</button>`}<button class="secondary compact" onclick="showDailyAreaSelection()">Ganti Area</button><button class="primary compact" onclick="openOutsideAreaOrder()">+ Order Luar Area</button></div>`:(area?`<button class="primary compact" onclick="showCustomers()">Lanjutkan Area ${esc(area)}</button>`:`<button class="primary compact" onclick="showDailyAreaSelection()">Pilih Area Hari Ini</button>`)}
   </div>`;
   return;
 }

 dailyAreaCard?.classList.remove("hidden");
 document.getElementById("salesStatsTitle").textContent="Statistik Sales Hari Ini";
 const salesUsers=USERS.filter(u=>(u.role==="sales"||u.role==="supervisor")&&u.active!==false);
 document.getElementById("salesStatsList").innerHTML=salesUsers.map(user=>{
   const rows=allToday.filter(v=>v.salesEmail===user.email);
   return `<div class="sales-stat-card">
    <div class="sales-stat-top">
     <div><strong>${esc(user.name)}</strong><div class="meta">Area aktif: ${esc(localStorage.getItem(`rml_current_area_${user.email}_${todayKey}`)||"Belum memilih")}</div></div>
     <span>${rows.length} kunjungan</span>
    </div>
    <div class="sales-stat-numbers">
      <div class="sales-stat-number clickable-stat" onclick="openVisitDetailModal('${esc(user.email)}','')"><strong>${rows.length}</strong><small>Total</small></div>
      <div class="sales-stat-number clickable-stat" onclick="openVisitDetailModal('${esc(user.email)}','Ada Order')"><strong>${rows.filter(v=>v.status==="Ada Order").length}</strong><small>Ada Order</small></div>
      <div class="sales-stat-number clickable-stat" onclick="openVisitDetailModal('${esc(user.email)}','Tidak Order')"><strong>${rows.filter(v=>v.status==="Tidak Order").length}</strong><small>Tidak Order</small></div>
      <div class="sales-stat-number clickable-stat" onclick="openVisitDetailModal('${esc(user.email)}','Tidak Bertemu')"><strong>${rows.filter(v=>v.status==="Tidak Bertemu").length}</strong><small>Tidak Bertemu</small></div>
      <div class="sales-stat-number clickable-stat outside-area-stat" onclick="openVisitDetailModal('${esc(user.email)}','OUTSIDE_AREA')"><strong>${rows.filter(v=>v.completionType==="outside-area-order"||v.visitType==="Order Luar Area").length}</strong><small>Order Luar Area</small></div>
    </div>
   </div>`;
 }).join("");

 renderDailyAreaProgress();
}

function dashboardAreaProgressKey(){return "rml_dashboard_selected_area_v1";}
function getDashboardSelectedArea(){return "";}
function setDashboardSelectedArea(area){}
function normalizeProgressArea(value){
 return String(value||"").trim().toLowerCase().replace(/[.\u00b7]/g,"").replace(/\s+/g," ");
}
function areaProgressCustomerMap(){
 return new Map(customers().filter(c=>c&&!c.isHidden).map(c=>[String(c.no??"").trim(),c]));
}
function canonicalVisitAreaForProgress(v, customerMap){
 const key=String(v?.customerNo??"").trim();
 const c=customerMap.get(key);
 return String(c?.area||v?.area||"").trim();
}
function areaProgressForSales(area,salesEmail){
 const target=String(salesEmail||"").trim().toLowerCase();
 const areaKey=normalizeProgressArea(area);
 const user=USERS.find(u=>String(u.email||"").trim().toLowerCase()===target);
 const isSupervisor=Boolean(user&&user.role==="supervisor");
 const allCustomers=customers().filter(c=>c&&!c.isHidden);
 const customerMap=new Map(allCustomers.map(c=>[String(c.no??"").trim(),c]));
 let outlets=allCustomers.filter(c=>normalizeProgressArea(c.area)===areaKey);
 if(!isSupervisor)outlets=outlets.filter(c=>isAreaAssigned(salesEmail,c.area)&&canSalesAccessCustomer(c,salesEmail));
 const visits=visitCache.filter(v=>
   String(v.salesEmail||"").trim().toLowerCase()===target &&
   normalizeProgressArea(canonicalVisitAreaForProgress(v,customerMap))===areaKey &&
   String(v.checkOutAt||v.createdAt||"").slice(0,10)===todayLocalKey()
 );
 const completedOutletNos=new Set(visits.map(v=>String(v.customerNo??"").trim()).filter(Boolean));
 const completed=outlets.filter(c=>completedOutletNos.has(String(c.no??"").trim())).length;
 const pendingOutlets=outlets.filter(c=>!completedOutletNos.has(String(c.no??"").trim()));
 const total=outlets.length;
 return {completed,total,pending:Math.max(0,total-completed),percent:total?Math.round(completed/total*100):0,visits,outlets,pendingOutlets};
}
function renderDailyAreaProgress(){
 const card=document.getElementById("dailyAreaProgressCard");
 const list=document.getElementById("dailyAreaProgressList");
 const dateEl=document.getElementById("dailyAreaProgressDate");
 if(!card||!list||currentUser?.role!=="admin")return;
 const todayKey=todayLocalKey();
 const todayVisits=visitCache.filter(v=>String(v.checkOutAt||v.createdAt||"").slice(0,10)===todayKey);
 const customerMap=areaProgressCustomerMap();
 const byArea=new Map();
 todayVisits.forEach(v=>{
   const area=canonicalVisitAreaForProgress(v,customerMap);
   const email=String(v.salesEmail||"").trim().toLowerCase();
   if(!area||!email)return;
   if(!byArea.has(area))byArea.set(area,new Set());
   byArea.get(area).add(email);
 });
 card.classList.remove("hidden");
 if(dateEl)dateEl.textContent=new Date().toLocaleDateString("id-ID",{day:"2-digit",month:"long",year:"numeric"});
 if(!byArea.size){
   list.innerHTML='<div class="daily-area-empty"><strong>Belum ada kunjungan hari ini</strong><span>Progress akan muncul otomatis setelah sales melakukan kunjungan ke suatu area.</span></div>';
   return;
 }
 const usersByEmail=new Map(USERS.map(u=>[String(u.email||"").toLowerCase(),u]));
 const groups=[...byArea.entries()].sort((a,b)=>a[0].localeCompare(b[0],"id",{numeric:true})).map(([area,emailSet])=>{
   const salesUsers=[...emailSet].map(email=>usersByEmail.get(email)).filter(u=>u&&(u.role==="sales"||u.role==="supervisor")&&u.active!==false);
   const rows=salesUsers.map(user=>{
     const p=areaProgressForSales(area,user.email);
     const visitCount=p.visits.length;
     const pendingLabel=p.pending===0?"Semua selesai • klik untuk melihat detail":"Klik progress untuk melihat outlet";
     return `<div class="daily-area-progress-row daily-area-progress-row-clickable"
       data-area="${esc(area)}" data-email="${esc(user.email)}"
       role="button" tabindex="0"
       title="Klik untuk melihat outlet yang belum dikunjungi hari ini"
       aria-label="Lihat ${p.pending} outlet yang belum dikunjungi oleh ${esc(user.name)}">
       <div class="daily-area-progress-info"><strong>${esc(user.name)}</strong><span>${p.completed}/${p.total} outlet selesai hari ini • ${visitCount} kunjungan</span></div>
       <div class="daily-area-progress-value"><strong>${p.percent}%</strong><small>${p.pending} belum</small></div>
       <div class="daily-area-progress-track daily-area-progress-track-visual" aria-hidden="true">
         <span style="width:${Math.min(100,p.percent)}%"></span>
       </div>
       <div class="daily-area-progress-hint">${pendingLabel}</div>
     </div>`;
   }).join("");
   return `<section class="daily-area-group"><div class="daily-area-group-head"><strong>${esc(area)}</strong><span>${salesUsers.length} pengguna</span></div>${rows||'<div class="daily-area-empty"><span>Data sales tidak ditemukan.</span></div>'}</section>`;
 }).join("");
 list.innerHTML=groups;

 // Bind directly after each redraw so dynamically generated rows always work.
 list.querySelectorAll(".daily-area-progress-row-clickable").forEach(row=>{
   const open=()=>{
     row.classList.add("is-opening");
     openPendingOutletModalByValues(row.dataset.area||"",row.dataset.email||"");
     setTimeout(()=>row.classList.remove("is-opening"),180);
   };
   row.addEventListener("click",open);
   row.addEventListener("keydown",e=>{
     if(e.key==="Enter"||e.key===" "){
       e.preventDefault();
       open();
     }
   });
 });
}
function onDashboardAreaProgressChange(){}

// Direct entry point used by the clickable progress rows.
function openPendingOutletModalByValues(area,salesEmail){
 const a=String(area||"").trim();
 const e=String(salesEmail||"").trim();
 if(!a||!e)return;
 const trigger={dataset:{area:a,email:e}};
 return openPendingOutletModal(trigger);
}

function closePendingOutletModal(){
 const modal=document.getElementById("pendingOutletModal");
 if(!modal)return;
 modal.style.removeProperty("display");
 modal.style.removeProperty("z-index");
 modal.classList.add("hidden");
 modal.setAttribute("aria-hidden","true");
}

async function openPendingOutletModal(trigger){
 if(!currentUser||currentUser.role!=="admin")return;
 const area=String(trigger?.dataset?.area||"").trim();
 const salesEmail=String(trigger?.dataset?.email||"").trim();
 if(!area||!salesEmail)return;

 const modal=document.getElementById("pendingOutletModal");
 const meta=document.getElementById("pendingOutletModalMeta");
 const title=document.getElementById("pendingOutletModalTitle");
 const summary=document.getElementById("pendingOutletModalSummary");
 const list=document.getElementById("pendingOutletModalList");
 const salesName=getSalesName(salesEmail);

 // Open immediately using the current cache. Do not make the user wait for Supabase.
 const render=()=>{
   const p=areaProgressForSales(area,salesEmail);
   if(meta)meta.textContent=`${salesName} • ${area}`;
   if(title)title.textContent=`Outlet Belum Dikunjungi (${p.pending})`;
   if(summary)summary.innerHTML=`<div class="pending-outlet-summary-main"><strong>${p.completed}/${p.total}</strong><span>outlet selesai hari ini</span></div><div class="pending-outlet-summary-badge ${p.pending?"has-pending":"all-done"}">${p.pending?`${p.pending} outlet belum dikunjungi`:`Semua outlet sudah dikunjungi`}</div>`;
   if(list){
     const rows=[...p.pendingOutlets].sort(compareCustomerCode).map(c=>`<div class="pending-outlet-item">
       <div class="pending-outlet-item-icon" aria-hidden="true">•</div>
       <div class="pending-outlet-item-main"><strong>${esc(c.code||"TANPA KODE")}</strong><span>${esc(c.name||"-")}</span><small>${esc(c.area||area)}</small></div>
     </div>`).join("");
     list.innerHTML=rows||`<div class="pending-outlet-empty"><strong>Semua outlet sudah dikunjungi.</strong><span>Tidak ada outlet yang tertinggal untuk ${esc(salesName)} di area ${esc(area)} hari ini.</span></div>`;
   }
 };

 render();
 if(modal){
   modal.style.removeProperty("display");
   modal.style.removeProperty("z-index");
   modal.classList.remove("hidden");
   modal.setAttribute("aria-hidden","false");
 }
 // Refresh in background and update the modal when fresh data arrives.
 try{
   await refreshVisitCache();
   render();
 }catch(err){
   console.warn("Pending outlet refresh skipped:",err);
 }
}

let currentVisitDetailSalesEmail="";
let currentVisitDetailStatus="";
let editingVisitId="";

function closeVisitDetailModal(){
 const modal=document.getElementById("visitDetailModal");
 if(modal)modal.classList.add("hidden");
}
function getVisitDetailFieldLabel(status){
 if(status==="Ada Order")return "Orderan";
 if(status==="Tidak Order")return "Alasan Tidak Order";
 return "Catatan";
}
function orderLines(value){
 return String(value||"").split(/\r?\n/).map(line=>line.trim().replace(/^[•\-–—*]+\s*/,"")).filter(Boolean);
}
function normalizeOrderNote(value){
 const lines=orderLines(value);
 return lines.map(line=>`• ${line}`).join("\n");
}
function getDeliveryItems(visit){
 if(!visit||visit.status!=="Ada Order")return [];
 const existing=Array.isArray(visit.deliveryItems)?visit.deliveryItems:[];
 const lines=orderLines(visit.note);
 return lines.map((text,index)=>{
   const old=existing[index];
   return {text,delivered:Boolean(old&&old.text===text&&old.delivered)};
 });
}
function pendingDeliveryItemsForCustomer(customerNo){
 // Hanya tampilkan barang belum terkirim dari 1 kunjungan order terakhir
 // pada outlet yang sama, agar daftar tidak menumpuk dari kunjungan lama.
 const latestOrderVisit=visitCache
   .filter(v=>String(v.customerNo)===String(customerNo)&&v.status==="Ada Order")
   .sort((a,b)=>new Date(b.checkOutAt||b.createdAt||0)-new Date(a.checkOutAt||a.createdAt||0))[0];
 if(!latestOrderVisit)return [];
 return getDeliveryItems(latestOrderVisit)
   .filter(item=>!item.delivered)
   .map(item=>({...item,visitId:latestOrderVisit.id,date:latestOrderVisit.checkOutAt||latestOrderVisit.createdAt}));
}
function renderPendingDeliveryReminder(customerNo){
 const box=document.getElementById("pendingDeliveryReminder");
 const list=document.getElementById("pendingDeliveryReminderList");
 if(!box||!list)return;
 const pending=pendingDeliveryItemsForCustomer(customerNo);
 box.classList.toggle("hidden",pending.length===0);
 list.innerHTML=pending.length?`<ul>${pending.map(item=>`<li>${esc(item.text)} <small>(${esc(formatOnlyDate(item.date))})</small></li>`).join("")}</ul>`:"";
}
function orderWithDeliveryHtml(visit,editable=false){
 if(!visit||visit.status!=="Ada Order")return "";
 const items=getDeliveryItems(visit);
 if(!items.length)return "";
 const deliveredCount=items.filter(item=>item.delivered).length;
 const bulkControls=editable
   ? `<div class="delivery-bulk-bar">
        <span class="delivery-bulk-summary">Terkirim ${deliveredCount}/${items.length}</span>
        <div class="delivery-bulk-actions">
          <button type="button" class="btn btn-small" onclick="setAllDeliveryItems('${esc(visit.id)}',true,this)">Centang Semua</button>
          <button type="button" class="btn btn-small btn-secondary" onclick="setAllDeliveryItems('${esc(visit.id)}',false,this)">Hapus Semua</button>
        </div>
      </div>`
   : `<div class="delivery-bulk-summary readonly">Terkirim ${deliveredCount}/${items.length}</div>`;
 return `<div class="order-delivery-list">${bulkControls}${items.map((item,index)=>{
   const control=editable
     ? `<label class="order-delivery-control"><input type="checkbox" ${item.delivered?"checked":""} onchange="setDeliveryItemStatus('${esc(visit.id)}',${index},this.checked,this)"><span>Kirim</span></label>`
     : `<span class="order-delivery-state ${item.delivered?"delivered":"pending"}">${item.delivered?"✓ Dikirim":"Belum dikirim"}</span>`;
   return `<div class="order-delivery-row"><span class="order-delivery-item">• ${esc(item.text)}</span>${control}</div>`;
 }).join("")}</div>`;
}
async function setAllDeliveryItems(visitId,delivered,buttonEl){
 if(!currentUser||currentUser.role!=="admin")return toast("Hanya admin yang dapat mengubah status pengiriman");
 const container=buttonEl?.closest?.(".order-delivery-list");
 const buttons=container?Array.from(container.querySelectorAll(".delivery-bulk-actions button")):[];
 buttons.forEach(btn=>btn.disabled=true);
 if(buttonEl)buttonEl.textContent=delivered?"Mencentang...":"Menghapus...";
 try{
   await refreshVisitCache();
   const visit=visitCache.find(v=>String(v.id)===String(visitId));
   if(!visit)throw new Error("Data kunjungan tidak ditemukan");
   const items=getDeliveryItems(visit).map(item=>({...item,delivered:Boolean(delivered)}));
   const updated={...visit,deliveryItems:items,lastDeliveryEditedAt:new Date().toISOString(),lastDeliveryEditedBy:currentUser.email};
   await saveVisitOffline(updated);
   const synced=await syncPendingVisits({silent:true,autoRetry:true});
   if(synced){
     await pullRemoteVisits();
     toast(delivered?"Semua barang ditandai sudah dikirim":"Semua centang pengiriman dihapus");
   }else{
     toast("Perubahan tersimpan di perangkat dan akan disinkronkan otomatis");
   }
   await refreshVisitCache();
   await renderHistory();
 }catch(e){
   console.error(e);
   toast(e?.message||"Gagal memperbarui semua status pengiriman");
 }finally{
   buttons.forEach(btn=>btn.disabled=false);
   if(buttonEl)buttonEl.textContent=delivered?"Centang Semua":"Hapus Semua";
 }
}
async function setDeliveryItemStatus(visitId,index,checked,inputEl){
 if(!currentUser||currentUser.role!=="admin")return toast("Hanya admin yang dapat mengubah status pengiriman");
 if(inputEl)inputEl.disabled=true;
 await refreshVisitCache();
 const visit=visitCache.find(v=>String(v.id)===String(visitId));
 if(!visit){if(inputEl)inputEl.disabled=false;return toast("Data kunjungan tidak ditemukan");}
 const items=getDeliveryItems(visit);
 if(!items[index]){if(inputEl)inputEl.disabled=false;return;}
 items[index].delivered=Boolean(checked);
 const updated={...visit,deliveryItems:items,lastDeliveryEditedAt:new Date().toISOString(),lastDeliveryEditedBy:currentUser.email};
 try{
   await saveVisitOffline(updated);
   const synced=await syncPendingVisits({silent:true,autoRetry:true});
   if(synced){
     await pullRemoteVisits();
     await refreshVisitCache();
     toast("Status pengiriman berhasil disinkronkan");
   }else{
     await refreshVisitCache();
     toast("Status tersimpan di perangkat dan akan disinkronkan otomatis");
   }
   await renderHistory();
 }catch(e){
   console.error(e);
   if(inputEl){inputEl.checked=!checked;inputEl.disabled=false;}
   toast("Gagal menyimpan status pengiriman");
   return;
 }
 if(inputEl)inputEl.disabled=false;
}
function formatVisitNoteHtml(status,value,visit=null,editable=false){
 if(status!=="Ada Order")return esc(value||"-").replace(/\n/g,"<br>");
 if(visit)return orderWithDeliveryHtml(visit,editable);
 const lines=orderLines(value);
 if(!lines.length)return "-";
 return `<ul class="order-bullet-list">${lines.map(line=>`<li>${esc(line)}</li>`).join("")}</ul>`;
}
function enableOrderBulletInput(input,isOrder){
 if(!input)return;
 input.dataset.orderBullet=isOrder?"1":"0";
 if(isOrder&&!input.value.trim())input.value="• ";
}
function handleOrderBulletKeydown(event){
 const input=event.currentTarget;
 if(input?.dataset.orderBullet!=="1"||event.key!=="Enter")return;
 event.preventDefault();
 const start=input.selectionStart,end=input.selectionEnd;
 const before=input.value.slice(0,start),after=input.value.slice(end);
 input.value=`${before}\n• ${after}`;
 const pos=start+3;
 input.setSelectionRange(pos,pos);
 requestAnimationFrame(()=>{
   input.scrollTop=input.scrollHeight;
   input.scrollIntoView({behavior:"smooth",block:"center"});
 });
}
function canEditVisitNote(visit){
 if(!currentUser||!visit)return false;
 if(isAdminRole())return true;
 if(String(currentUser.role||"").trim().toLowerCase()==="supervisor")return canSupervisorAccessCustomer(customers().find(c=>String(c.no)===String(visit.customerNo))||{area:visit.area},currentUser.email);
 if(currentUser.role!=="sales"||String(visit.salesEmail||"").toLowerCase()!==String(currentUser.email||"").toLowerCase())return false;
 const visitDate=String(visit.checkOutAt||visit.createdAt||"").slice(0,10);
 return visitDate===todayLocalKey();
}
function updateEditVisitFields(){
 const status=document.getElementById("editVisitStatus")?.value||"";
 const label=document.getElementById("editVisitNoteLabel");
 const input=document.getElementById("editVisitNoteInput");
 const rows=document.getElementById("editVisitOrderRows");
 const add=document.getElementById("addEditVisitOrderRowBtn");
 if(!label||!input)return;
 if(status==="Ada Order"){
   label.textContent="Orderan *";input.placeholder="";input.classList.add("hidden");
   rows?.classList.remove("hidden");add?.classList.remove("hidden");
   if(rows&&!rows.children.length)renderOrderRows("editVisitOrderRows",parseVisitOrderRows(input.value),"edit");
 }else{
   label.textContent="Alasan Tidak Order *";input.placeholder="Tuliskan alasan tidak order...";
   input.classList.remove("hidden");rows?.classList.add("hidden");add?.classList.add("hidden");
 }
}
function formatAuditHistory(audit){
 if(!Array.isArray(audit)||!audit.length)return "";
 return `<details class="visit-audit-details">
   <summary>Riwayat perubahan (${audit.length})</summary>
   <div class="visit-audit-list">${audit.slice().reverse().map(item=>`
     <div class="visit-audit-item">
       <div><strong>${esc(item.editedByName||item.editedByEmail||"-")}</strong>
       <span>${esc(formatVisitDateTime(item.editedAt))}</span></div>
       <small>Sebelumnya</small>
       <p>${esc(item.oldNote||"-")}</p>
       <small>Diubah menjadi</small>
       <p>${esc(item.newNote||"-")}</p>
     </div>`).join("")}</div>
 </details>`;
}
async function openVisitDetailModal(salesEmail,status){
 if(!isAdminRole())return;
 await refreshVisitCache();

 currentVisitDetailSalesEmail=salesEmail||"";
 currentVisitDetailStatus=status||"";

 const todayKey=todayLocalKey();
 let rows=visitCache.filter(v=>
   String(v.checkOutAt||v.createdAt||"").slice(0,10)===todayKey
 );
 if(status==="OUTSIDE_AREA")rows=rows.filter(v=>v.completionType==="outside-area-order"||v.visitType==="Order Luar Area");
 else if(status)rows=rows.filter(v=>v.status===status);
 if(salesEmail)rows=rows.filter(v=>v.salesEmail===salesEmail);

 const salesName=salesEmail?getSalesName(salesEmail):"Semua Sales";
 const title=status==="OUTSIDE_AREA"?`Order Luar Area (${rows.length})`:status?`${status} (${rows.length})`:`Kunjungan Hari Ini (${rows.length})`;
 document.getElementById("visitDetailModalSales").textContent=salesName;
 document.getElementById("visitDetailModalTitle").textContent=title;

 document.getElementById("visitDetailModalList").innerHTML=rows.map(v=>{
   const fieldLabel=getVisitDetailFieldLabel(v.status);
   return `<div class="visit-detail-item">
     <div class="visit-detail-item-head">
       <div>
         <strong>${esc(v.code||"TANPA KODE")} • ${esc(v.name||"-")}</strong>
         <span>${esc(v.area||"-")} • ${esc(v.salesName||getSalesName(v.salesEmail))}${(v.completionType==="outside-area-order"||v.visitType==="Order Luar Area")?" • Pesanan tanpa kunjungan fisik":""}</span>
       </div>
       <span class="visit-detail-time">${esc(formatVisitDateTime(v.checkOutAt||v.createdAt))}</span>
     </div>
     <div class="pills visit-detail-status-row">
       <span class="pill">${esc(v.status||"-")}</span>
       ${(v.completionType==="outside-area-order"||v.visitType==="Order Luar Area")?'<span class="pill outside-area-badge">ORDER LUAR AREA</span>':""}
     </div>
     <div class="visit-detail-note">
       <small>${fieldLabel}</small>
       <div class="visit-note-content">${formatVisitNoteHtml(v.status,v.note,v,currentUser.role==="admin")}</div>
     </div>
     ${v.paymentStatus?`<div class="pills"><span class="pill payment-pill">Pembayaran: ${esc(v.paymentStatus)}</span></div>`:""}
     ${formatAuditHistory(v.editHistory)}
     ${canEditVisitNote(v)?`<button class="secondary compact edit-visit-button" onclick="openEditVisitModal('${esc(v.id)}')">Edit Kunjungan</button>`:""}
   </div>`;
 }).join("")||'<div class="empty">Belum ada data kunjungan hari ini.</div>';

 document.getElementById("visitDetailModal").classList.remove("hidden");
}

function closeEditVisitModal(){
 editingVisitId="";
 document.getElementById("editVisitNoteModal")?.classList.add("hidden");
}
async function openEditVisitModal(visitId){
 await refreshVisitCache();
 const visit=visitCache.find(v=>String(v.id)===String(visitId));
 if(!visit)return toast("Data kunjungan tidak ditemukan");
 if(!canEditVisitNote(visit))return toast(currentUser?.role==="supervisor"?"Supervisor tidak memiliki akses ke outlet ini":"Sales hanya dapat mengedit kunjungan miliknya pada hari yang sama");
 editingVisitId=visit.id;
 document.getElementById("editVisitModalTitle").textContent="Edit Kunjungan";
 document.getElementById("editVisitOutletMeta").textContent=`${visit.code||"TANPA KODE"} • ${visit.name||"-"} • ${visit.salesName||getSalesName(visit.salesEmail)}`;
 document.getElementById("editVisitStatus").value=visit.status||"Ada Order";
 document.getElementById("editVisitNoteInput").value=visit.status==="Ada Order"?normalizeOrderNote(visit.note):visit.note||"";
 const editRows=document.getElementById("editVisitOrderRows");if(editRows)editRows.innerHTML="";
 document.querySelectorAll('input[name="editVisitPaymentStatus"]').forEach(el=>el.checked=Boolean(visit.paymentStatus&&el.value===visit.paymentStatus));
 updateEditVisitFields();
 const audit=Array.isArray(visit.editHistory)?visit.editHistory:[];
 const section=document.getElementById("editVisitAuditSection");
 section.classList.toggle("hidden",audit.length===0);
 document.getElementById("editVisitAuditList").innerHTML=audit.slice().reverse().map(item=>`<div class="edit-audit-item"><strong>${esc(item.editedByName||item.editedByEmail||"-")}</strong><span>${esc(formatVisitDateTime(item.editedAt))}</span><small>${esc(item.oldStatus||"-")} → ${esc(item.newStatus||"-")} • ${esc(item.oldPaymentStatus||"-")} → ${esc(item.newPaymentStatus||"-")}</small></div>`).join("");
 document.getElementById("editVisitNoteModal").classList.remove("hidden");
 setTimeout(()=>{const input=document.getElementById("editVisitNoteInput");input.focus();const end=input.value.length;input.setSelectionRange(end,end);input.scrollTop=input.scrollHeight;},80);
}
async function saveEditedVisitNote(){
 if(!editingVisitId)return;
 await refreshVisitCache();
 const visit=visitCache.find(v=>String(v.id)===String(editingVisitId));
 if(!visit)return toast("Data kunjungan tidak ditemukan");
 if(!canEditVisitNote(visit))return toast(currentUser?.role==="supervisor"?"Supervisor tidak memiliki akses ke outlet ini":"Sales hanya dapat mengedit kunjungan miliknya pada hari yang sama");
 const status=document.getElementById("editVisitStatus")?.value||"";
 const input=document.getElementById("editVisitNoteInput");
 const paymentStatus=document.querySelector('input[name="editVisitPaymentStatus"]:checked')?.value||"";
 if(!["Ada Order","Tidak Order"].includes(status))return toast("Pilih status kunjungan");
 if(!paymentStatus)return toast("Pilih Bayar atau Tidak Bayar");
 const newNote=status==="Ada Order"?serializeVisitOrderRows("editVisitOrderRows"):input.value.trim();
 const label=getVisitDetailFieldLabel(status);
 if(!newNote){toast(status==="Ada Order"?"Isi nama barang dan jumlah PCS untuk setiap baris.":`${label} wajib diisi.`);(status==="Ada Order"?document.querySelector("#editVisitOrderRows input"):input)?.focus();return;}
 if(status===visit.status&&newNote===String(visit.note||"").trim()&&paymentStatus===(visit.paymentStatus||"")){toast("Tidak ada perubahan yang disimpan");return;}
 const editedAt=new Date().toISOString();
 const change={oldStatus:visit.status||"",newStatus:status,oldNote:visit.note||"",newNote,oldPaymentStatus:visit.paymentStatus||"",newPaymentStatus:paymentStatus,editedAt,editedByEmail:currentUser.email,editedByName:currentUser.name,editorRole:currentUser.role};
 const updated={...visit,status,note:newNote,paymentStatus,deliveryItems:status==="Ada Order"?orderLines(newNote).map(text=>{const old=(Array.isArray(visit.deliveryItems)?visit.deliveryItems:[]).find(x=>String(x.text||"").trim()===String(text).trim());return {text,delivered:Boolean(old?.delivered)};}):[],editHistory:[...(Array.isArray(visit.editHistory)?visit.editHistory:[]),change],lastEditedAt:editedAt,lastEditedBy:currentUser.email};
 const btn=document.getElementById("saveEditVisitButton");if(btn){btn.disabled=true;btn.textContent="Menyimpan...";}
 try{
   await saveVisitOffline(updated);
   const synced=await syncPendingVisits({silent:true,autoRetry:true});
   await refreshVisitCache();
   closeEditVisitModal();
   toast(synced?"Kunjungan berhasil diperbarui":"Perubahan tersimpan di perangkat, tetapi belum berhasil dikirim ke server. Periksa koneksi dan coba Refresh.");
   if(!document.getElementById("visitDetailModal").classList.contains("hidden"))await openVisitDetailModal(currentVisitDetailSalesEmail,currentVisitDetailStatus);
   if(!document.getElementById("historyView").classList.contains("hidden"))await renderHistory();
   if(!document.getElementById("dashboardView").classList.contains("hidden"))await refreshDashboard();
 }catch(e){console.error("Edit kunjungan gagal:",e);toast(`Gagal menyimpan perubahan: ${e.message||"Periksa koneksi dan izin akun"}`);}
 finally{if(btn){btn.disabled=false;btn.textContent="Simpan Perubahan";}}
}
async function renderOutletVisitHistory(customerNo){
 await refreshVisitCache();
 const rows=visitsForCustomer(customerNo);
 const count=document.getElementById("outletVisitHistoryCount");
 const list=document.getElementById("outletVisitHistory");
 if(!count||!list)return;
 count.textContent=`${rows.length} kunjungan`;
 list.innerHTML=rows.slice(0,10).map(v=>`
  <div class="mini-history-item">
    <strong>${esc(v.status||"-")}</strong>
    <div class="meta">${formatVisitDateTime(v.checkOutAt||v.createdAt)} • ${esc(v.salesName||"-")} • ${v.durationMinutes||0} menit</div>
    ${v.note?`<div class="meta">${esc(v.note)}</div>`:""}
  </div>`).join("")||'<div class="empty">Belum ada riwayat kunjungan.</div>';
}


function todayLocalKey(){
 const d=new Date();
 return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
}
function dailyAreaStorageKey(){
 return currentUser?`rml_current_area_${currentUser.email}_${todayLocalKey()}`:"";
}
function getDailyArea(){
 if(!currentUser||!(currentUser.role==="sales"||isSupervisorUser()))return "";
 return localStorage.getItem(dailyAreaStorageKey())||"";
}
function saveDailyArea(area){localStorage.setItem(dailyAreaStorageKey(),area)}
function salesVisitsToday(){
 if(!currentUser)return [];
 const key=todayLocalKey();
 return visitCache.filter(v=>v.salesEmail===currentUser.email&&
   String(v.checkOutAt||v.createdAt||"").slice(0,10)===key);
}
function todayVisitForOutlet(customerNo){
 return salesVisitsToday().find(v=>String(v.customerNo)===String(customerNo))||null;
}
function areaProgress(area){
 const outlets=customers().filter(c=>customerVisibleToCurrentUser(c)&&c.area===area);
 const visits=salesVisitsToday().filter(v=>v.area===area);
 const completedOutletNos=new Set(visits.map(v=>String(v.customerNo)));
 const completed=outlets.filter(c=>completedOutletNos.has(String(c.no))).length;
 return {
   area,
   total:outlets.length,
   completed,
   pending:Math.max(0,outlets.length-completed),
   order:visits.filter(v=>v.status==="Ada Order").length,
   noOrder:visits.filter(v=>v.status==="Tidak Order").length,
   notMet:visits.filter(v=>v.status==="Tidak Bertemu").length,
   percent:outlets.length?Math.round(completed/outlets.length*100):0
 };
}
async function showDailyAreaSelection(){
 await refreshVisitCache();
 hide();
 document.getElementById("dailyAreaView").classList.remove("hidden");
 document.getElementById("areaPickerDate").textContent=
   new Date().toLocaleDateString("id-ID",{weekday:"long",day:"2-digit",month:"long",year:"numeric"});

 const areas=assignedAreasForUser(currentUser.email).filter(area=>customers().some(c=>customerVisibleToCurrentUser(c)&&c.area===area)).sort((a,b)=>a.localeCompare(b,"id",{numeric:true}));

 const current=getDailyArea();
 const rows=areas.map(area=>areaProgress(area));
 const allComplete=rows.length>0&&rows.every(x=>x.total>0&&x.completed===x.total);
 document.getElementById("allAreasCompleteMessage").classList.toggle("hidden",!allComplete);

 document.getElementById("areaChoiceList").innerHTML=rows.map(x=>{
   const isCurrent=current===x.area;
   const isComplete=x.total>0&&x.completed===x.total;
   const isStarted=x.completed>0&&!isComplete;
   const cls=isCurrent?"current":isComplete?"complete":isStarted?"started":"";
   const icon=isComplete?"✓":isStarted?"◐":"○";
   const status=isComplete
     ?`Selesai • ${x.completed}/${x.total}`
     :isStarted
       ?`Sedang dikerjakan • ${x.completed}/${x.total}`
       :`Belum dimulai • ${x.total} outlet`;
   return `<div class="area-choice-card ${cls}" onclick="chooseArea('${esc(x.area)}')">
     <div class="area-choice-main">
       <div class="area-choice-title"><strong>${esc(x.area)}</strong>${isCurrent?'<span class="badge">Area aktif</span>':""}</div>
       <div class="area-choice-meta">${x.total} outlet</div>
       <div class="area-choice-progress">${status}</div>
     </div>
     <div class="area-choice-icon">${icon}</div>
   </div>`;
 }).join("")||'<div class="empty">Tidak ada area yang tersedia.</div>';
}
async function chooseArea(area){
 await refreshVisitCache();
 if(!isAreaAssigned(currentUser.email,area))return toast("Area ini tidak ditugaskan kepada Anda");
 const currentArea=getDailyArea();
 if(currentUser?.role==="sales"&&currentArea&&currentArea!==area){
   if(getActiveVisit())return toast("Selesaikan Check Out outlet yang sedang dikunjungi terlebih dahulu");
   if(!canSwitchAreaFreely()){
     const pending=getPendingOutletsForArea(currentArea);
     if(pending.length){
       return openUnvisitedReasonModal({type:"switchArea",area:currentArea,targetArea:area,pending});
     }
   }
 }
 const progress=areaProgress(area);
 const previouslyVisited=progress.completed>0;
 const msg=previouslyVisited?`Area ${area} sudah dikerjakan ${progress.completed}/${progress.total}. Lanjutkan area ini?`:`Konfirmasi Area Hari Ini\n\nAnda memilih ${area}.\n\n${canSwitchAreaFreely()?"Anda memiliki akses bebas ganti area tanpa wajib mengisi alasan outlet.":"Apakah benar hari ini Anda bertugas di area tersebut? Pastikan jangan salah memilih area."}`;
 if(!confirm(msg))return;
 saveDailyArea(area);
 toast(`Area ${area} dipilih`);
 showCustomers();
 setTimeout(()=>showDueReminder(area),180);
}

function dueReminderOutlets(area){
 const today=new Date();
 today.setHours(0,0,0,0);
 const limit=new Date(today);
 limit.setDate(limit.getDate()+60);
 return customers().filter(c=>{
   if(!customerVisibleToCurrentUser(c)||c.area!==area||c.outletStatus!=="dueSoon")return false;
   if(!c.dueDate)return true;
   const due=new Date(`${c.dueDate}T00:00:00`);
   return !Number.isNaN(due.getTime())&&due<=limit;
 }).map(c=>{
   let days=null;
   if(c.dueDate){
     const due=new Date(`${c.dueDate}T00:00:00`);
     if(!Number.isNaN(due.getTime()))days=Math.ceil((due-today)/86400000);
   }
   return {...c,days};
 }).sort((a,b)=>{
   if(a.days===null)return 1;
   if(b.days===null)return -1;
   return a.days-b.days;
 });
}
function dueReminderStatus(days){
 if(days===null)return "Tanggal belum diisi";
 if(days<0)return `Lewat ${Math.abs(days)} hari`;
 if(days===0)return "Jatuh tempo hari ini";
 return `${days} hari lagi`;
}
function showDueReminder(area){
 const rows=dueReminderOutlets(area);
 if(!rows.length)return;
 const modal=document.getElementById("dueReminderModal");
 document.getElementById("dueReminderTitle").textContent=`${rows.length} Outlet Perlu Diingatkan`;
 document.getElementById("dueReminderSubtitle").textContent=`Hari ini di area ${area} ada ${rows.length} outlet yang jatuh tempo dalam 2 bulan atau sudah melewati jatuh tempo.`;
 document.getElementById("dueReminderList").innerHTML=rows.map(c=>{
   const statusClass=c.days!==null&&c.days<0?"overdue":c.days!==null&&c.days<=14?"urgent":"warning";
   return `<button class="due-reminder-item ${statusClass}" onclick="openDueReminderOutlet('${esc(c.no)}')">
     <div class="due-reminder-item-main">
       <strong>${esc(c.name)}</strong>
       <span>${esc(c.code||"TANPA KODE")} • ${esc(c.area)}</span>
       ${c.dueAmount?`<span>Tagihan: ${formatRupiah(c.dueAmount)}</span>`:""}
     </div>
     <div class="due-reminder-date">
       <b>${esc(dueReminderStatus(c.days))}</b>
       <span>${c.dueDate?esc(formatDate(c.dueDate)):"Belum ada tanggal"}</span>
     </div>
   </button>`;
 }).join("");
 modal.classList.remove("hidden");
 document.body.classList.add("modal-open");
}
function closeDueReminder(){
 document.getElementById("dueReminderModal")?.classList.add("hidden");
 document.body.classList.remove("modal-open");
}
function openDueReminderOutlet(customerNo){
 closeDueReminder();
 selectCustomer(customerNo);
}


let pendingAreaAction=null;
function getPendingOutletsForArea(area){
 if(!currentUser||currentUser.role!=="sales"||!area)return [];
 const completedNos=new Set(
   salesVisitsToday().filter(v=>v.area===area).map(v=>String(v.customerNo))
 );
 return customers().filter(c=>
   customerVisibleToCurrentUser(c)&&
   c.area===area&&
   !completedNos.has(String(c.no))
 );
}
function openUnvisitedReasonModal(action){
 pendingAreaAction=action;
 hide();
 document.getElementById("finishAreaView").classList.remove("hidden");
 document.getElementById("unvisitedReasonTitle").textContent=action.pending.length?`Area ${action.area} Belum Selesai`:`Area ${action.area} Sudah Selesai`;
 document.getElementById("unvisitedReasonSubtitle").textContent=action.pending.length
   ?`${action.pending.length} outlet belum dikunjungi. Isi alasan untuk setiap outlet.`
   :"Seluruh outlet di area ini sudah memiliki status hari ini.";
 document.getElementById("finishCompleteMessage").classList.toggle("hidden",action.pending.length>0);
 document.getElementById("saveFinishAreaBtn").textContent=action.pending.length?"Simpan Alasan & Selesai Tugas Area Hari Ini":"Selesai Tugas Area Hari Ini";
 document.getElementById("unvisitedReasonList").innerHTML=action.pending.map((c,index)=>`
   <div class="unvisited-reason-item">
     <div class="unvisited-reason-outlet">
       <strong>${esc(c.code||"TANPA KODE")} • ${esc(c.name)}</strong>
       <span>${esc(c.area)}</span>
     </div>
     <label for="unvisitedReason_${index}">Alasan tidak dikunjungi *</label>
     <textarea id="unvisitedReason_${index}" data-customer-no="${esc(c.no)}" rows="3" placeholder="Contoh: toko tutup, pemilik tidak berada di tempat, cuaca tidak memungkinkan..." required></textarea>
   </div>`).join("");
 window.scrollTo({top:0,behavior:"smooth"});
 setTimeout(()=>document.querySelector("#unvisitedReasonList textarea")?.focus(),50);
}
function closeUnvisitedReasonModal(){
 const action=pendingAreaAction;
 pendingAreaAction=null;
 if(action?.type==="switchArea")return showDailyAreaSelection();
 showCustomers();
}
async function saveUnvisitedReasons(){
 const action=pendingAreaAction;
 if(!action)return;
 const textareas=[...document.querySelectorAll("#unvisitedReasonList textarea")];
 for(const textarea of textareas){
   if(!textarea.value.trim()){
     toast("Semua alasan wajib diisi");
     textarea.focus();
     return;
   }
 }
 const now=new Date().toISOString();
 try{
   for(const textarea of textareas){
     const customer=action.pending.find(c=>String(c.no)===String(textarea.dataset.customerNo));
     if(!customer)continue;
     await saveVisitOffline({
       id:`VISIT-${Date.now()}-${customer.no}-${Math.random().toString(36).slice(2,7)}`,
       customerNo:customer.no,
       code:customer.code||"",
       name:customer.name||"",
       area:customer.area||action.area,
       salesEmail:currentUser.email,
       salesName:currentUser.name,
       checkInAt:now,
       checkOutAt:now,
       durationMinutes:0,
       status:"Tidak Bertemu",
       note:textarea.value.trim(),
       visitState:"completed",
       createdAt:now,
       syncStatus:"pending",
       completionType:"unvisited-reason"
     });
   }
   await refreshVisitCache();
 }catch(error){
   console.error(error);
   return toast("Gagal menyimpan alasan. Silakan coba lagi.");
 }
 pendingAreaAction=null;
 toast(textareas.length?`${textareas.length} outlet disimpan sebagai Tidak Bertemu`:"Area selesai");
 if(action.type==="finishArea")return setTimeout(()=>completeAreaTask(action.area),400);
 if(action.type==="switchArea"){
   saveDailyArea(action.targetArea);
   toast(`Area ${action.targetArea} dipilih`);
   return setTimeout(showCustomers,400);
 }
}

function confirmDailyArea(){showDailyAreaSelection()}
function changeDailyArea(){showDailyAreaSelection()}

async function showCustomers(){
 await refreshVisitCache();
 if(currentUser&&currentUser.role!=="admin"&&!getDailyArea())return showDailyAreaSelection();
 hide();
 document.getElementById("customerView").classList.remove("hidden");
 const banner=document.getElementById("selectedAreaBanner");
 const name=document.getElementById("selectedAreaName");
 const areaFilter=document.getElementById("areaFilter");
 if(currentUser.role!=="admin"){
   banner.classList.remove("hidden");
   name.textContent=getDailyArea();
   if(areaFilter){areaFilter.value=getDailyArea();areaFilter.disabled=true}
   updateCurrentAreaProgress();
 }else{
   banner.classList.add("hidden");
   document.getElementById("areaProgressCard")?.classList.add("hidden");
   document.getElementById("areaDoneCard")?.classList.add("hidden");
   if(areaFilter)areaFilter.disabled=false;
 }
 renderCustomers();
}

function updateCurrentAreaProgress(){
 if(currentUser.role==="admin")return;
 const p=areaProgress(getDailyArea());
 document.getElementById("areaProgressCard").classList.remove("hidden");
 document.getElementById("areaProgressCount").textContent=`${p.completed}/${p.total} outlet`;
 document.getElementById("areaProgressPercent").textContent=`${p.percent}%`;
 document.getElementById("areaProgressBar").style.width=`${p.percent}%`;
 document.getElementById("areaProgressStats").innerHTML=`
   <span>Belum: ${p.pending}</span>
   <span>Ada Order: ${p.order}</span>
   <span>Tidak Order: ${p.noOrder}</span>
   <span>Tidak Bertemu: ${p.notMet}</span>`;
 const done=p.total>0&&p.completed===p.total;
 document.getElementById("areaDoneCard").classList.toggle("hidden",!done);
 if(done){
   document.getElementById("areaDoneSummary").textContent=
     `${p.total} outlet • Ada Order ${p.order} • Tidak Order ${p.noOrder} • Tidak Bertemu ${p.notMet}`;
 }
}
function customerAssignedSales(customer){
 const raw=Array.isArray(customer.assignedSalesEmails)?customer.assignedSalesEmails:[];
 if(raw.length)return [...new Set(raw.filter(Boolean))];
 if(customer.assignedSalesEmail==="__ALL__")return USERS.filter(u=>u.role==="sales").map(u=>u.email);
 return customer.assignedSalesEmail?[customer.assignedSalesEmail]:[];
}
function customerAssignedSupervisors(customer){
 const raw=Array.isArray(customer.assignedSupervisorEmails)?customer.assignedSupervisorEmails:[];
 if(raw.length)return [...new Set(raw.filter(Boolean))];
 return [];
}
function canSalesAccessCustomer(customer,email){
 const target=String(email||'').trim().toLowerCase();
 return customerAssignedSales(customer).some(x=>String(x||'').trim().toLowerCase()===target);
}
function canSupervisorAccessCustomer(customer,email){
 const target=String(email||'').trim().toLowerCase();
 const assigned=customerAssignedSupervisors(customer);
 if(assigned.some(x=>String(x||'').trim().toLowerCase()===target))return true;
 // Preserve legacy behaviour until Admin has configured at least one outlet for this supervisor.
 const configured=customers().some(c=>customerAssignedSupervisors(c).some(x=>String(x||'').trim().toLowerCase()===target));
 return !configured;
}
function customerVisibleToCurrentUser(customer){
 if(!customer||customer.isHidden)return false;
 if(currentUser?.role==='admin')return true;
 if(isSupervisorUser())return canSupervisorAccessCustomer(customer,currentUser.email);
 const email=currentUser?.email||'';
 return isAreaAssigned(email,customer.area)&&canSalesAccessCustomer(customer,email);
}
function adminCustomerCard(x){
 const sales=USERS.filter(u=>u.role==="sales");
 const supervisors=USERS.filter(u=>u.role==="supervisor");
 const selectedChecked=selectedCustomerNos.has(String(x.no));
 return `<div class="customer-card admin-customer-card ${x.isHidden?"hidden-customer":""} ${selectedChecked?"selected-for-delete":""}">
  ${customerSelectMode?`<label class="customer-select-check"><input type="checkbox" ${selectedChecked?"checked":""} onchange="toggleCustomerSelection('${esc(String(x.no))}',this.checked)"><span>Pilih</span></label>`:""}
  <div class="admin-customer-main">
   <div class="admin-customer-head"><div><div class="customer-code">${esc(x.code||"TANPA KODE")}</div><h4>${esc(x.name)}</h4></div><span class="badge">${esc(x.area)}</span></div>
   <div class="admin-sales-checks">${sales.map(u=>`<label class="sales-check"><input type="checkbox" ${customerAssignedSales(x).includes(u.email)?"checked":""} onchange="toggleCustomerSales(${x.no},'${u.email}',this.checked)"><span>${esc(u.name)}</span></label>`).join("")}</div>
   ${supervisors.length?`<div class="admin-sales-checks admin-supervisor-checks"><small class="assignment-role-note">Supervisor</small>${supervisors.map(u=>`<label class="sales-check"><input type="checkbox" ${customerAssignedSupervisors(x).includes(u.email)?"checked":""} onchange="toggleCustomerSupervisor(${x.no},'${u.email}',this.checked)"><span>${esc(u.name)}</span></label>`).join("")}</div>`:""}
   <div class="admin-outlet-status-row">
    <label>Status Outlet
     <select onchange="setCustomerOutletStatus(${x.no},this.value)">
      <option value="normal" ${(x.outletStatus||"normal")==="normal"?"selected":""}>Normal</option>
      <option value="dueSoon" ${x.outletStatus==="dueSoon"?"selected":""}>Jatuh Tempo Dekat</option>
      <option value="pending" ${x.outletStatus==="pending"?"selected":""}>Pending Barang</option>
     </select>
    </label>
    <span class="badge ${getOutletStatusClass(x.outletStatus)}">${esc(getOutletStatusLabel(x.outletStatus))}</span>
   </div>
   <div class="admin-customer-actions">
    <button class="secondary compact admin-edit-area" type="button" onclick="openCustomerAreaEditor(${x.no})">Edit Area</button>
    <label class="customer-active-switch"><input type="checkbox" ${x.isHidden?"":"checked"} onchange="setCustomerActive(${x.no},this.checked)"><span>${x.isHidden?"Tidak Aktif":"Aktif"}</span></label>
    <button class="danger compact admin-delete-customer" type="button" onclick="deleteCustomerInline(${x.no})">Hapus</button>
   </div>
  </div>
 </div>`;
}

async function setCustomerOutletStatus(no,status){
 if(currentUser?.role!=="admin")return;
 const allowed=["normal","dueSoon","pending"];
 if(!allowed.includes(status))return;
 const data=customers(),i=data.findIndex(x=>Number(x.no)===Number(no));
 if(i<0)return;
 const previous={...data[i]};
 data[i]={...data[i],outletStatus:status};
 if(status==="normal"){data[i].dueDate="";data[i].dueAmount=0;data[i].outletNote=""}
 if(status==="pending"){data[i].dueAmount=0}
 saveCustomers(data,{sync:false});renderCustomers();
 try{
  const synced=await syncCustomersToSupabase();
  if(!synced&&navigator.onLine)throw new Error("Sesi sinkronisasi tidak tersedia");
  toast(`Status outlet diubah menjadi ${getOutletStatusLabel(status)}`);

 }catch(e){
  data[i]=previous;saveCustomers(data,{sync:false});renderCustomers();toast("Gagal menyimpan status outlet");
 }
}
function fillCustomerSalesFilter(){
 const el=document.getElementById("salesCustomerFilter");if(!el)return;
 const old=el.value;
 el.innerHTML='<option value="">Semua Sales</option><option value="__UNASSIGNED__">Belum Dibagikan</option>'+USERS.filter(u=>u.role==="sales").map(u=>`<option value="${esc(u.email)}">${esc(u.name)}</option>`).join("");
 el.value=[...el.options].some(o=>o.value===old)?old:"";
}
function toggleCustomerSelectMode(){customerSelectMode=!customerSelectMode;selectedCustomerNos.clear();updateBulkCustomerUI();renderCustomers()}
function cancelCustomerSelectMode(){customerSelectMode=false;selectedCustomerNos.clear();updateBulkCustomerUI();renderCustomers()}
function toggleCustomerSelection(no,checked){checked?selectedCustomerNos.add(String(no)):selectedCustomerNos.delete(String(no));updateBulkCustomerUI();renderCustomers()}
function updateBulkCustomerUI(){
 const bulk=document.getElementById("bulkCustomerActions"),btn=document.getElementById("selectCustomersBtn"),count=document.getElementById("selectedCustomerCount");
 bulk?.classList.toggle("hidden",!customerSelectMode);if(btn)btn.textContent=customerSelectMode?"Selesai Pilih":"Pilih";if(count)count.textContent=`${selectedCustomerNos.size} pelanggan dipilih`;
}
function deleteSelectedCustomers(){
 if(currentUser.role!=="admin"||!selectedCustomerNos.size)return toast("Pilih pelanggan terlebih dahulu");
 const list=customers().filter(x=>selectedCustomerNos.has(String(x.no)));
 if(!confirm(`Hapus permanen ${list.length} pelanggan yang dipilih? Riwayat kunjungan yang sudah tersimpan tetap dipertahankan.`))return;
 saveCustomers(customers().filter(x=>!selectedCustomerNos.has(String(x.no))));selectedCustomerNos.clear();customerSelectMode=false;fillAreas();updateBulkCustomerUI();renderCustomers();toast(`${list.length} pelanggan berhasil dihapus`);
}
function customerExportRows(rows){
 return rows.map(c=>({"Kode Outlet":c.code||"","Nama Outlet":c.name||"","Area":c.area||"","Sales":customerAssignedSales(c).map(e=>USERS.find(u=>u.email===e)?.name||e).join(", "),"Aktif":c.isHidden?"Tidak":"Ya","Status":getOutletStatusLabel(c.outletStatus)}));
}
function downloadCsv(rows,filename){
 const keys=Object.keys(rows[0]||{}),csv=[keys.join(","),...rows.map(r=>keys.map(k=>`"${String(r[k]??"").replace(/"/g,'""')}"`).join(","))].join("\n");
 const content="\ufeff"+csv;
 if(androidSaveBase64File(filename,"text/csv;charset=utf-8",btoa(unescape(encodeURIComponent(content)))))return;
 const blob=new Blob([content],{type:"text/csv;charset=utf-8"}),a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}
function exportCustomersExcel(){
 if(currentUser.role!=="admin")return;
 const rows=customerExportRows(getFilteredAdminCustomers());if(!rows.length)return toast("Tidak ada pelanggan untuk diekspor");
 const filename=`pembagian-area-sales-${new Date().toISOString().slice(0,10)}`;
 if(window.XLSX){const ws=XLSX.utils.json_to_sheet(rows),wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,ws,"Pelanggan");if(window.AndroidBridge){const arr=XLSX.write(wb,{bookType:"xlsx",type:"array"});androidSaveBase64File(filename+".xlsx","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",bytesToBase64(new Uint8Array(arr)));}else XLSX.writeFile(wb,filename+".xlsx")}else downloadCsv(rows,filename+".csv");
 toast(`${rows.length} pelanggan diekspor`);
}
function normalizeImportHeader(s){return String(s||"").trim().toLowerCase().replace(/[_-]+/g," ").replace(/\s+/g," ")}
function importSalesEmails(value){
 const parts=String(value||"").split(/[,;|]/).map(x=>x.trim()).filter(Boolean);const sales=USERS.filter(u=>u.role==="sales");
 return [...new Set(parts.map(v=>sales.find(u=>u.email.toLowerCase()===v.toLowerCase()||u.name.toLowerCase()===v.toLowerCase())?.email).filter(Boolean))];
}
async function importCustomersExcel(event){
 const file=event.target.files?.[0];event.target.value="";if(!file)return;
 try{
  let rows=[];
  if(window.XLSX){const data=await file.arrayBuffer(),wb=XLSX.read(data,{type:"array"}),ws=wb.Sheets[wb.SheetNames[0]];rows=XLSX.utils.sheet_to_json(ws,{defval:""})}
  else if(file.name.toLowerCase().endsWith(".csv")){const text=await file.text(),lines=text.split(/\r?\n/).filter(Boolean),headers=lines.shift().split(",").map(x=>x.replace(/^"|"$/g,""));rows=lines.map(line=>Object.fromEntries(line.split(",").map((v,i)=>[headers[i],v.replace(/^"|"$/g,"")])))}
  else return toast("Library Excel belum termuat. Gunakan file CSV atau coba lagi saat online.");
  if(!rows.length)return toast("File tidak memiliki data");
  const existing=customers(),byCode=new Map(existing.filter(c=>c.code).map(c=>[String(c.code).trim().toLowerCase(),c]));let added=0,updated=0,skipped=0;let nextNo=Math.max(0,...existing.map(c=>Number(c.no)||0))+1;
  for(const raw of rows){const m={};Object.entries(raw).forEach(([k,v])=>m[normalizeImportHeader(k)]=v);
   const code=String(m["kode outlet"]||m["kode"]||m["customer code"]||"").trim(),name=String(m["nama outlet"]||m["nama pelanggan"]||m["nama"]||"").trim(),area=String(m["area"]||"").trim();if(!name||!area){skipped++;continue}
   const salesValue=m["email sales"]||m["sales"]||m["nama sales"]||"",assignedSalesEmails=importSalesEmails(salesValue),active=String(m["aktif"]||"ya").trim().toLowerCase();
   const patch={code,name,area,owner:String(m["pemilik"]||m["owner"]||"").trim(),assignedSalesEmails,assignedSalesEmail:"",isHidden:["tidak","no","0","false","nonaktif","tidak aktif"].includes(active),outletStatus:String(m["status outlet"]||"normal").trim()||"normal"};
   const found=code?byCode.get(code.toLowerCase()):null;if(found){Object.assign(found,patch);updated++}else{const c={no:nextNo++,...patch};existing.push(c);if(code)byCode.set(code.toLowerCase(),c);added++}
  }
  saveCustomers(existing);fillAreas();fillCustomerSalesFilter();renderCustomers();toast(`Import selesai: ${added} ditambah, ${updated} diperbarui${skipped?`, ${skipped} dilewati`:""}`);
 }catch(e){console.error(e);toast("Import gagal. Periksa format file Excel.")}
}
function toggleCustomerSales(no,email,checked){
 if(currentUser.role!=="admin")return;
 const data=customers(),i=data.findIndex(x=>x.no===no);if(i<0)return;
 const set=new Set(customerAssignedSales(data[i]));checked?set.add(email):set.delete(email);
 data[i]={...data[i],assignedSalesEmails:[...set],assignedSalesEmail:""};saveCustomers(data);toast("Pembagian sales disimpan");
}
function toggleCustomerSupervisor(no,email,checked){
 if(currentUser.role!=="admin")return;
 const data=customers(),i=data.findIndex(x=>x.no===no);if(i<0)return;
 const set=new Set(customerAssignedSupervisors(data[i]));checked?set.add(email):set.delete(email);
 data[i]={...data[i],assignedSupervisorEmails:[...set]};saveCustomers(data);toast("Pembagian supervisor disimpan");
}
function ensureCustomerAreaModal(){
 let modal=document.getElementById("customerAreaEditModal");
 if(modal)return modal;
 modal=document.createElement("div");
 modal.id="customerAreaEditModal";
 modal.className="customer-area-modal hidden";
 modal.innerHTML=`<div class="customer-area-dialog" role="dialog" aria-modal="true" aria-labelledby="customerAreaModalTitle">
  <div class="customer-area-dialog-head"><div><small>Edit Area Pelanggan</small><h3 id="customerAreaModalTitle">Pilih Area</h3></div><button type="button" class="icon-close" aria-label="Tutup" onclick="closeCustomerAreaEditor()">×</button></div>
  <div class="customer-area-dialog-body">
   <div class="customer-area-outlet"><small>Pelanggan</small><strong id="customerAreaOutletName">-</strong></div>
   <label>Area<select id="customerAreaSelect"></select></label>
   <label id="customerAreaCustomWrap" class="hidden">Nama Area Baru<input id="customerAreaCustomInput" type="text" placeholder="Masukkan nama area"></label>
  </div>
  <div class="customer-area-dialog-actions"><button type="button" class="secondary" onclick="closeCustomerAreaEditor()">Batal</button><button type="button" id="customerAreaSaveBtn" onclick="saveCustomerAreaEdit()">Simpan Area</button></div>
 </div>`;
 modal.addEventListener("click",event=>{if(event.target===modal)closeCustomerAreaEditor()});
 document.body.appendChild(modal);
 document.getElementById("customerAreaSelect").addEventListener("change",event=>{
  const custom=event.target.value==="__CUSTOM__";
  document.getElementById("customerAreaCustomWrap").classList.toggle("hidden",!custom);
  if(custom)setTimeout(()=>document.getElementById("customerAreaCustomInput")?.focus(),0);
 });
 return modal;
}
let customerAreaEditingNo=null;
function openCustomerAreaEditor(no){
 if(currentUser?.role!=="admin")return;
 const customer=customers().find(x=>String(x.no)===String(no));
 if(!customer)return toast("Pelanggan tidak ditemukan");
 customerAreaEditingNo=customer.no;
 const modal=ensureCustomerAreaModal();
 const areas=[...new Set([...allAreas(),KM2_KM14_AREA,customer.area].filter(Boolean))].sort((a,b)=>a.localeCompare(b,"id",{numeric:true,sensitivity:"base"}));
 const select=document.getElementById("customerAreaSelect");
 select.innerHTML=areas.map(area=>`<option value="${esc(area)}">${esc(area)}</option>`).join("")+`<option value="__CUSTOM__">+ Tambah Area Baru</option>`;
 select.value=areas.includes(customer.area)?customer.area:"__CUSTOM__";
 document.getElementById("customerAreaOutletName").textContent=`${customer.code||"Tanpa Kode"} • ${customer.name}`;
 const customWrap=document.getElementById("customerAreaCustomWrap"),customInput=document.getElementById("customerAreaCustomInput");
 customWrap.classList.toggle("hidden",select.value!=="__CUSTOM__");
 customInput.value=select.value==="__CUSTOM__"?(customer.area||""):"";
 modal.classList.remove("hidden");
 document.body.classList.add("modal-open");
}
function closeCustomerAreaEditor(){
 document.getElementById("customerAreaEditModal")?.classList.add("hidden");
 document.body.classList.remove("modal-open");
 customerAreaEditingNo=null;
}
async function saveCustomerAreaEdit(){
 if(currentUser?.role!=="admin"||customerAreaEditingNo===null)return;
 const select=document.getElementById("customerAreaSelect"),custom=document.getElementById("customerAreaCustomInput");
 const nextArea=(select.value==="__CUSTOM__"?custom.value:select.value).trim();
 if(!nextArea)return toast("Area wajib diisi");
 const data=customers(),i=data.findIndex(x=>String(x.no)===String(customerAreaEditingNo));
 if(i<0)return toast("Pelanggan tidak ditemukan");
 const previous={...data[i]},button=document.getElementById("customerAreaSaveBtn"),oldText=button.textContent;
 if(String(previous.area||"")===nextArea){closeCustomerAreaEditor();return}
 button.disabled=true;button.textContent="Menyimpan...";
 data[i]={...data[i],area:nextArea};
 saveCustomers(data,{sync:false});fillAreas();renderCustomers();
 try{
  if(!navigator.onLine){scheduleCustomerSync();closeCustomerAreaEditor();toast("Area diubah. Akan disinkronkan saat online.");return}
  const ok=await syncCustomersToSupabase({silent:true});
  if(!ok)throw new Error("Sinkronisasi Supabase gagal");
  closeCustomerAreaEditor();toast("Area pelanggan berhasil diubah dan disinkronkan");
 }catch(error){
  data[i]=previous;saveCustomers(data,{sync:false});fillAreas();renderCustomers();
  toast(`Gagal mengubah area: ${error.message||"Periksa koneksi"}`);
 }finally{button.disabled=false;button.textContent=oldText}
}
async function setCustomerActive(no,active){
 if(currentUser.role!=="admin")return;
 const data=customers(),i=data.findIndex(x=>x.no===no);if(i<0)return;
 const previous={...data[i]};
 data[i]={...data[i],isHidden:!active};saveCustomers(data,{sync:false});renderCustomers();
 if(!navigator.onLine){
  scheduleCustomerSync();
  return toast(`${active?"Pelanggan diaktifkan":"Pelanggan dinonaktifkan"}. Akan disinkronkan saat online.`);
 }
 const ok=await syncCustomersToSupabase({silent:true});
 if(ok)toast(active?"Pelanggan diaktifkan dan disinkronkan":"Pelanggan dinonaktifkan dan disinkronkan");
 else{
  data[i]=previous;saveCustomers(data,{sync:false});renderCustomers();toast("Gagal menyimpan perubahan outlet");
 }
}
function deleteCustomerInline(no){
 if(currentUser.role!=="admin")return;
 const c=customers().find(x=>x.no===no);if(!c)return;
 const hasHistory=visits().some(v=>String(v.customerNo)===String(no)||(v.code===c.code&&v.name===c.name));
 const extra=hasHistory?" Riwayat kunjungan yang sudah tersimpan tetap dipertahankan.":"";
 if(!confirm(`Hapus permanen pelanggan ${c.name}?${extra}`))return;
 saveCustomers(customers().filter(x=>x.no!==no));fillAreas();renderCustomers();toast("Pelanggan berhasil dihapus");
}
function getFilteredAdminCustomers(){
 const all=customers(),q=(document.getElementById("search")?.value||"").trim().toLowerCase(),a=document.getElementById("areaFilter")?.value||"",s=document.getElementById("statusFilter")?.value||"",os=document.getElementById("outletStatusFilter")?.value||"",sf=document.getElementById("salesCustomerFilter")?.value||"";
 return all.filter(x=>(!a||x.area===a)&&(!s||(s==="hidden"?x.isHidden:!x.isHidden))&&(!os||(x.outletStatus||"normal")===os)&&(!sf||(sf==="__UNASSIGNED__"?!customerAssignedSales(x).length:customerAssignedSales(x).includes(sf)))&&(!q||`${x.code||""} ${x.name||""} ${x.area||""} ${x.owner||x.pemilik||""}`.toLowerCase().includes(q))).sort(compareCustomerCode);
}
function renderCustomers(){
 const all=customers();let base,data;
 if(currentUser.role!=="admin"){
  const q=(document.getElementById("search")?.value||"").toLowerCase(),a=document.getElementById("areaFilter")?.value||"",os=document.getElementById("outletStatusFilter")?.value||"";
  base=all.filter(x=>!x.isHidden&&(isSupervisorUser()||(isAreaAssigned(currentUser.email,x.area)&&canSalesAccessCustomer(x,currentUser.email)))&&x.area===getDailyArea());
  data=base.filter(x=>(!a||x.area===a)&&(!os||(x.outletStatus||"normal")===os)&&(`${x.code||""} ${x.name||""} ${x.area||""}`.toLowerCase().includes(q))).sort(compareCustomerCode);
 }else{base=all;data=getFilteredAdminCustomers()}
 document.getElementById("customerCount").textContent=data.length;
 if(currentUser.role==="admin")document.getElementById("customerList").innerHTML=data.map(adminCustomerCard).join("");
 else document.getElementById("customerList").innerHTML=data.map(x=>`<div class="customer-card ${reminderClass(x.no)} ${todayVisitForOutlet(x.no)?"today-complete":"today-pending"}" onclick="selectCustomer(${x.no})"><div><div class="customer-code">${esc(x.code||"TANPA KODE")}</div><h4>${esc(x.name)}</h4><div class="status-line"><span class="badge ${getOutletStatusClass(x.outletStatus)}">${esc(getOutletStatusLabel(x.outletStatus))}</span></div>${isOutletBeingVisited(x)?`<div class="customer-visit-state visiting">● Sedang Dikunjungi</div>`:""}<div class="last-visit-label">${lastVisitText(x.no)}</div><div class="today-visit-state ${todayVisitForOutlet(x.no)?"done":"pending"}">${todayVisitForOutlet(x.no)?`✓ ${esc(todayVisitForOutlet(x.no).status)}`:"○ Belum dikunjungi hari ini"}</div></div><span class="badge">${esc(x.area)}</span></div>`).join("");
 document.getElementById("empty").classList.toggle("hidden",data.length>0);updateBulkCustomerUI();
}
function compareCustomerCode(a,b){
 const ca=String(a.code||"").trim().toUpperCase();
 const cb=String(b.code||"").trim().toUpperCase();

 // Pelanggan tanpa kode ditempatkan paling bawah.
 if(!ca&&!cb)return a.name.localeCompare(b.name,"id",{numeric:true,sensitivity:"base"});
 if(!ca)return 1;
 if(!cb)return -1;

 // Urutan natural: 1096 < 1130, A001 < A002, SW001 < SW010, TBT01 < TBT10.
 return ca.localeCompare(cb,"id",{numeric:true,sensitivity:"base"});
}
function selectCustomer(no){
 selected=customers().find(x=>x.no===no);
 if(!selected)return;
 if(currentUser.role==="sales"&&!isSupervisorUser()&&selected.isHidden)return toast("Pelanggan ini tidak aktif");
 if(currentUser.role==="sales"&&!isSupervisorUser()&&!canSalesAccessCustomer(selected,currentUser.email))
   return toast("Anda tidak memiliki akses ke outlet ini");
 showDetail();
}
function showDetail(){
 hide();document.getElementById("detailView").classList.remove("hidden");
 document.getElementById("detailArea").textContent=selected.area;
 document.getElementById("detailCode").textContent=selected.code||"Tanpa kode";
 document.getElementById("detailName").textContent=selected.name;
 document.getElementById("detailSales").textContent=getSalesName(selected.assignedSalesEmail);
 document.getElementById("detailSalesWrap").classList.toggle("hidden",currentUser.role!=="admin");
 const ost=document.getElementById("detailOutletStatus");
 ost.textContent=getOutletStatusLabel(selected.outletStatus);
 ost.className="badge "+getOutletStatusClass(selected.outletStatus);
 const hasExtra=(selected.outletStatus||"normal")!=="normal";
 document.getElementById("outletInfoBox").classList.toggle("hidden",!hasExtra);
 document.getElementById("detailDueDate").textContent=selected.dueDate?formatDate(selected.dueDate):"-";
 const amountEl=document.getElementById("detailDueAmount");
 amountEl.textContent=selected.outletStatus==="dueSoon"&&selected.dueAmount?formatRupiah(selected.dueAmount):"-";
 amountEl.parentElement.classList.toggle("hidden",selected.outletStatus!=="dueSoon");
 document.getElementById("detailOutletNote").textContent=selected.outletNote||"-";
 const st=document.getElementById("detailStatus");
 st.textContent=selected.isHidden?"Hidden":"Aktif";
 st.className="badge "+(selected.isHidden?"status-hidden":"status-active");
 document.getElementById("hideBtn").textContent=selected.isHidden?"Aktifkan untuk Sales":"Hide dari Sales";
 const visitBtn=document.getElementById("visitBtn");
 visitBtn.classList.toggle("hidden",!(currentUser.role==="sales"||isSupervisorUser())||(selected.isHidden&&currentUser.role==="sales"));
 const active=getActiveVisit();
 visitBtn.textContent=active&&active.customerNo===selected.no?"Lanjutkan Kunjungan":"Check In";
 renderOutletVisitHistory(selected.no);
}
function openForm(){
 hide();document.getElementById("formView").classList.remove("hidden");
 document.getElementById("formTitle").textContent="Tambah Pelanggan";
 document.getElementById("editNo").value="";
 document.getElementById("formCode").value="";
 document.getElementById("formName").value="";
 document.getElementById("formSales").value="";
 document.getElementById("formOutletStatus").value="normal";
 document.getElementById("formDueDate").value="";
 document.getElementById("formDueAmount").value="";
 document.getElementById("formOutletNote").value="";
 toggleOutletFields();
}
function editCustomer(){
 if(currentUser.role!=="admin")return;
 hide();document.getElementById("formView").classList.remove("hidden");
 document.getElementById("formTitle").textContent="Edit Pelanggan";
 document.getElementById("editNo").value=selected.no;
 document.getElementById("formCode").value=selected.code;
 document.getElementById("formName").value=selected.name;
 document.getElementById("formArea").value=selected.area;
 document.getElementById("formSales").value=selected.assignedSalesEmail||"";
 document.getElementById("formOutletStatus").value=selected.outletStatus||"normal";
 document.getElementById("formDueDate").value=selected.dueDate||"";
 document.getElementById("formDueAmount").value=selected.dueAmount||"";
 document.getElementById("formOutletNote").value=selected.outletNote||"";
 toggleOutletFields();
}
function saveCustomer(){
 if(currentUser.role!=="admin")return toast("Hanya admin yang dapat mengubah data");
 const code=document.getElementById("formCode").value.trim().toUpperCase();
 const name=document.getElementById("formName").value.trim();
 const area=document.getElementById("formArea").value;
 const assignedSalesEmail=document.getElementById("formSales").value;
 const outletStatus=document.getElementById("formOutletStatus").value;
 const dueDate=document.getElementById("formDueDate").value;
 const rawAmount=Number(document.getElementById("formDueAmount").value||0);
 const dueAmount=outletStatus==="dueSoon"?rawAmount:0;
 const outletNote=document.getElementById("formOutletNote").value.trim();
 const id=Number(document.getElementById("editNo").value);
 if(!name||!area)return toast("Nama dan area wajib diisi");
 let data=customers();
 if(code&&data.some(x=>x.code.toUpperCase()===code&&x.no!==id))return toast("Kode sudah digunakan");
 if(id){
   const i=data.findIndex(x=>x.no===id);
   data[i]={...data[i],code,name,area,assignedSalesEmail,outletStatus,dueDate,dueAmount,outletNote};
   selected=data[i];
 }else{
   const no=Math.max(...data.map(x=>x.no),0)+1;
   selected={no,code,name,area,isHidden:false,assignedSalesEmail,outletStatus,dueDate,dueAmount,outletNote};
   data.push(selected);
 }
 saveCustomers(data);fillAreas();toast("Data berhasil disimpan");showDetail();
}

function toggleHidden(){
 if(currentUser.role!=="admin")return;
 const action=selected.isHidden?"mengaktifkan kembali":"menyembunyikan";
 if(!confirm(`Yakin ingin ${action} pelanggan ${selected.name}?`))return;
 const data=customers();
 const i=data.findIndex(x=>x.no===selected.no);
 data[i]={...data[i],isHidden:!data[i].isHidden};
 selected=data[i];saveCustomers(data);
 toast(selected.isHidden?"Pelanggan disembunyikan dari sales":"Pelanggan aktif kembali");
 showDetail();
}
function deleteCustomer(){
 if(currentUser.role!=="admin")return;
 const hasHistory=visits().some(v=>v.code===selected.code&&v.name===selected.name);
 if(hasHistory)return toast("Tidak dapat dihapus karena sudah memiliki histori kunjungan. Gunakan Hide.");
 if(!confirm(`Hapus permanen pelanggan ${selected.name}?`))return;
 saveCustomers(customers().filter(x=>x.no!==selected.no));
 toast("Pelanggan berhasil dihapus");
 selected=null;fillAreas();showCustomers();
}
function isOutletBeingVisited(customer){
 const active=getActiveVisit();
 return Boolean(active&&active.customerNo===customer.no);
}
function openVisitFlow(){
 if(currentUser.role!=="sales"&&!isSupervisorUser())return toast("Fitur kunjungan hanya untuk sales atau supervisor");
 const active=getActiveVisit();
 if(active&&active.customerNo!==selected.no){
   return toast(`Selesaikan Check Out di ${active.name} terlebih dahulu`);
 }
 hide();
 document.getElementById("visitView").classList.remove("hidden");
 document.getElementById("visitArea").textContent=selected.area;
 document.getElementById("visitCode").textContent=selected.code||"Tanpa kode";
 document.getElementById("visitName").textContent=selected.name;
 resetCameraUI();

 if(active&&active.customerNo===selected.no){
   showCheckOutPanel(active);
 }else{
   document.getElementById("checkInPanel").classList.remove("hidden");
   document.getElementById("checkOutPanel").classList.add("hidden");
 }
}
function closeVisitFlow(){
 saveVisitDraftNow();
 stopCamera();
 capturedPhotoData="";
 showDetail();
}
async function openCamera(){
 if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia){
   return toast("Browser ini tidak mendukung kamera langsung");
 }
 stopCamera();
 try{
   cameraStream=await navigator.mediaDevices.getUserMedia({
     video:{facingMode:{ideal:"environment"},width:{ideal:1280},height:{ideal:960}},
     audio:false
   });
   const video=document.getElementById("cameraVideo");
   video.srcObject=cameraStream;
   video.classList.remove("hidden");
   document.getElementById("cameraPlaceholder").classList.add("hidden");
   document.getElementById("checkInPreview").classList.add("hidden");
   document.getElementById("openCameraBtn").classList.add("hidden");
   document.getElementById("captureBtn").classList.remove("hidden");
   document.getElementById("retakeBtn").classList.add("hidden");
   capturedPhotoData="";
   document.getElementById("checkInBtn").disabled=true;
 }catch(err){
   toast("Izin kamera ditolak atau kamera tidak tersedia");
 }
}
function captureCheckInPhoto(){
 const video=document.getElementById("cameraVideo");
 if(!video.videoWidth)return toast("Kamera belum siap");
 const canvas=document.getElementById("cameraCanvas");
 const maxWidth=720;
 const scale=Math.min(1,maxWidth/video.videoWidth);
 canvas.width=Math.round(video.videoWidth*scale);
 canvas.height=Math.round(video.videoHeight*scale);
 const ctx=canvas.getContext("2d");
 ctx.drawImage(video,0,0,canvas.width,canvas.height);
 capturedPhotoData=canvas.toDataURL("image/jpeg",0.72);

 const preview=document.getElementById("checkInPreview");
 preview.src=capturedPhotoData;
 preview.classList.remove("hidden");
 video.classList.add("hidden");
 document.getElementById("captureBtn").classList.add("hidden");
 document.getElementById("retakeBtn").classList.remove("hidden");
 document.getElementById("checkInBtn").disabled=false;
 stopCamera();
}
function retakePhoto(){
 capturedPhotoData="";
 document.getElementById("checkInPreview").src="";
 document.getElementById("checkInPreview").classList.add("hidden");
 document.getElementById("checkInBtn").disabled=true;
 document.getElementById("retakeBtn").classList.add("hidden");
 document.getElementById("openCameraBtn").classList.remove("hidden");
 document.getElementById("cameraPlaceholder").classList.remove("hidden");
}
function confirmCheckIn(){
 if(!capturedPhotoData)return toast("Ambil foto langsung dari kamera terlebih dahulu");
 if(getActiveVisit())return toast("Masih ada kunjungan yang belum Check Out");
 const now=new Date();
 const active={
   id:"V"+Date.now(),
   customerNo:selected.no,
   code:selected.code,
   name:selected.name,
   area:selected.area,
   salesName:currentUser.name,
   salesEmail:currentUser.email,
   checkInAt:now.toISOString(),
   checkInPhoto:capturedPhotoData,
   visitState:"visiting"
 };
 try{
   saveActiveVisit(active);
 }catch(e){
   return toast("Foto terlalu besar untuk disimpan. Coba ambil ulang.");
 }
 capturedPhotoData="";
 stopCamera();
 toast("Check In berhasil. Status: Sedang Dikunjungi");
 showCheckOutPanel(active);
}
function showCheckOutPanel(active){
 document.getElementById("checkInPanel").classList.add("hidden");
 document.getElementById("checkOutPanel").classList.remove("hidden");
 document.getElementById("visitCheckInDate").textContent=formatOnlyDate(active.checkInAt);
 document.getElementById("visitCheckIn").textContent=formatTime(active.checkInAt);
 document.getElementById("activeCheckInPhoto").src=active.checkInPhoto;
 document.getElementById("visitStatus").value="";
 document.getElementById("visitNote").value="";
 // Setiap Check In baru wajib memulai daftar order kosong, tidak mewarisi baris outlet sebelumnya.
 const freshOrderRows=document.getElementById("visitOrderRows");
 if(freshOrderRows)freshOrderRows.innerHTML="";
 document.querySelectorAll('input[name="visitPaymentStatus"]').forEach(el=>el.checked=false);
 renderPendingDeliveryReminder(active.customerNo);
 const priceCard=document.getElementById("visitPriceSearchCard");if(priceCard)priceCard.open=false;
 const priceInput=document.getElementById("visitPriceSearchInput");if(priceInput)priceInput.value="";
 renderVisitPriceSearch();
 updateVisitNoteField();
 restoreVisitDraft(active);
}

function parseVisitOrderRows(value){
 const lines=String(value||"").split(/\r?\n/).map(x=>x.replace(/^\s*[•*-]\s*/,"").trim()).filter(Boolean);
 return lines.map(line=>{
   const m=line.match(/^(.*?)\s*(?:\||—|:)\s*(.+)$/);
   return m?{name:m[1].trim(),qty:m[2].trim()}:{name:line,qty:""};
 });
}
function renderOrderRows(containerId,rows,mode){
 const box=document.getElementById(containerId);if(!box)return;
 box.innerHTML="";
 (rows&&rows.length?rows:[{name:"",qty:""}]).forEach(row=>{
  const item=document.createElement("div");item.className="visit-order-row";
  const name=document.createElement("input");name.type="text";name.className="visit-order-name";name.placeholder="Nama Barang";name.value=row.name||"";name.setAttribute("aria-label","Nama Barang");
  const qty=document.createElement("input");qty.type="text";qty.className="visit-order-qty";qty.autocomplete="off";qty.placeholder="Contoh: 1 PCS / 1 LSN";qty.value=row.qty||"";qty.setAttribute("aria-label","Jumlah PCS");
  const del=document.createElement("button");del.type="button";del.className="secondary compact";del.textContent="×";del.title="Hapus barang";
  del.addEventListener("click",()=>{item.remove();if(!box.children.length)renderOrderRows(containerId,[{name:"",qty:""}],mode);});
  // Enter pada nama barang memindahkan fokus ke kolom qty.
  name.addEventListener("keydown",event=>{
   if(event.key==="Enter"){
    event.preventDefault();
    qty.focus();
   }
  });
  // Enter pada qty menambahkan baris barang baru untuk semua form order.
  qty.addEventListener("keydown",event=>{
   if(event.key==="Enter"){
    event.preventDefault();
    const currentRows=collectVisitOrderRows(containerId);
    currentRows.push({name:"",qty:""});
    renderOrderRows(containerId,currentRows,mode);
    const nextRow=box.lastElementChild;
    nextRow?.querySelector(".visit-order-name")?.focus();
   }
  });
  item.append(name,qty,del);box.appendChild(item);
 });
}
function addVisitOrderRow(){const box=document.getElementById("visitOrderRows");if(box){const rows=collectVisitOrderRows("visitOrderRows");rows.push({name:"",qty:""});renderOrderRows("visitOrderRows",rows,"visit");}}
function addEditVisitOrderRow(){const box=document.getElementById("editVisitOrderRows");if(box){const rows=collectVisitOrderRows("editVisitOrderRows");rows.push({name:"",qty:""});renderOrderRows("editVisitOrderRows",rows,"edit");}}
function collectVisitOrderRows(containerId){
 const box=document.getElementById(containerId);if(!box)return [];
 return [...box.querySelectorAll(".visit-order-row")].map(row=>({name:row.querySelector(".visit-order-name")?.value.trim()||"",qty:row.querySelector(".visit-order-qty")?.value.trim()||""})).filter(x=>x.name||x.qty);
}
function serializeVisitOrderRows(containerId){
 const rows=collectVisitOrderRows(containerId);
 if(!rows.length||rows.some(x=>!x.name||!x.qty))return "";
 return rows.map(x=>`• ${x.name} | ${x.qty}`).join("\n");
}

function updateVisitNoteField(){
 const status=document.getElementById("visitStatus").value;
 const container=document.getElementById("visitNoteContainer");
 const label=document.getElementById("visitNoteLabel");
 const note=document.getElementById("visitNote");
 const rows=document.getElementById("visitOrderRows");
 const add=document.getElementById("addVisitOrderRowBtn");
 if(!status){
   container.classList.add("hidden");label.textContent="Catatan *";note.placeholder="Tuliskan catatan...";note.value="";
   rows?.classList.add("hidden");add?.classList.add("hidden");enableOrderBulletInput(note,false);return;
 }
 container.classList.remove("hidden");
 if(status==="Ada Order"){
   label.textContent="Orderan *";note.placeholder="";note.rows=2;note.classList.remove("visit-order-textarea");
   note.classList.add("hidden");rows?.classList.remove("hidden");add?.classList.remove("hidden");
   if(rows&&!rows.children.length)renderOrderRows("visitOrderRows",parseVisitOrderRows(note.value),"visit");
   enableOrderBulletInput(note,false);
 }else{
   note.classList.remove("hidden");rows?.classList.add("hidden");add?.classList.add("hidden");
   note.rows=4;note.classList.remove("visit-order-textarea");
   label.textContent="Alasan Tidak Order *";note.placeholder="Tuliskan alasan tidak order...";enableOrderBulletInput(note,false);
 }
}
function handleVisitPriceSearchToggle(details){
 if(!details?.open)return;
 renderVisitPriceSearch();
 setTimeout(()=>document.getElementById("visitPriceSearchInput")?.focus(),80);
}
function renderVisitPriceSearch(){
 const input=document.getElementById("visitPriceSearchInput");
 const box=document.getElementById("visitPriceSearchResults");
 const summary=document.getElementById("visitPriceSearchSummary");
 if(!input||!box||!summary)return;
 const q=normalizeProductSearchText(input.value||"");
 if(!q){box.innerHTML="";summary.textContent="Ketik nama atau kode barang.";return;}
 const rows=productCatalog().filter(x=>x.active!==false&&normalizeProductSearchText(`${x.code||""} ${x.name||""} ${x.category||""}`).includes(q))
  .sort((a,b)=>String(a.name||"").localeCompare(String(b.name||""),"id")).slice(0,20);
 summary.textContent=rows.length?`${rows.length} hasil teratas`:`Barang tidak ditemukan`;
 box.innerHTML=rows.map(x=>{const discount=normalizeProductDiscount(x.discount),net=productNetPrice(x);return `<article class="visit-price-result"><div><small>${esc(x.category||"Tanpa Kategori")} · ${esc(x.code||"Tanpa Kode")}</small><strong>${esc(x.name||"Produk")}</strong></div><div class="visit-price-result-price"><b>${formatProductPrice(x.price)}</b>${discount>0?`<small>Diskon ${formatProductDiscount(discount)} · Netto ${formatProductPrice(net)}</small>`:""}</div></article>`}).join("");
}

async function confirmCheckOut(){
 const active=getActiveVisit();
 if(!active)return toast("Data Check In tidak ditemukan");
 const status=document.getElementById("visitStatus").value;
 if(!status)return toast("Pilih status kunjungan outlet");

 const noteInput=document.getElementById("visitNote");
 const orderRowsNote=status==="Ada Order"?serializeVisitOrderRows("visitOrderRows"):"";
 const note=status==="Ada Order"?orderRowsNote:noteInput.value.trim();
 const paymentStatus=document.querySelector('input[name="visitPaymentStatus"]:checked')?.value||"";
 if(!paymentStatus)return toast("Pilih status pembayaran: Bayar atau Tidak Bayar");
 if(!note){
   const message=status==="Ada Order"
     ?"Orderan wajib diisi."
     :status==="Tidak Order"
       ?"Alasan tidak order wajib diisi."
       :"Catatan wajib diisi.";
   toast(status==="Ada Order"?"Isi nama barang dan jumlah PCS untuk setiap barang.":message);
   (status==="Ada Order"?document.querySelector("#visitOrderRows input"):noteInput)?.focus();
   return;
 }

 const checkOut=new Date();
 const completed={
   ...active,
   status,
   note,
   paymentStatus,
   deliveryItems:status==="Ada Order"?orderLines(note).map(text=>({text,delivered:false})):[],
   checkOutAt:checkOut.toISOString(),
   durationMinutes:calculateDurationMinutes(active.checkInAt,checkOut.toISOString()),
   visitState:"completed",
   createdAt:checkOut.toISOString(),
   syncStatus:"pending"
 };
 try{
   await saveVisitOffline(completed);
   clearVisitDraft(active);
   clearActiveVisit();
 }catch(e){
   console.error(e);
   return toast("Gagal menyimpan data kunjungan di HP");
 }
 toast(`Check Out berhasil. Durasi ${completed.durationMinutes} menit`);
 setTimeout(showCustomers,500);
}
function resetCameraUI(){
 stopCamera();
 capturedPhotoData="";
 document.getElementById("cameraVideo").classList.add("hidden");
 document.getElementById("cameraVideo").srcObject=null;
 document.getElementById("checkInPreview").classList.add("hidden");
 document.getElementById("checkInPreview").src="";
 document.getElementById("cameraPlaceholder").classList.remove("hidden");
 document.getElementById("openCameraBtn").classList.remove("hidden");
 document.getElementById("captureBtn").classList.add("hidden");
 document.getElementById("retakeBtn").classList.add("hidden");
 document.getElementById("checkInBtn").disabled=true;
}
function stopCamera(){
 if(cameraStream){
   cameraStream.getTracks().forEach(track=>track.stop());
   cameraStream=null;
 }
 const video=document.getElementById("cameraVideo");
 if(video)video.srcObject=null;
}
async function refreshHistoryFromServer(){
 if(!currentUser)return;
 if(!navigator.onLine)return toast('Tidak ada internet. Menampilkan riwayat yang tersimpan di perangkat.');
 const button=document.getElementById('historyRefreshBtn');
 const originalText=button?.textContent||'Refresh';
 if(button){button.disabled=true;button.textContent='Memuat...'}
 try{
  await syncPendingVisits({silent:true,autoRetry:false});
  await pullRemoteVisits();
  // Reconcile only visit IDs (never photo bytes) so Admin deletions disappear
  // from Sales/Supervisor offline caches when they refresh history.
  await reconcileRemoteVisits({force:true});
  await refreshVisitCache();
  historyRenderLimit=HISTORY_PAGE_SIZE;
  await renderHistory();
  toast('Riwayat berhasil diperbarui');
 }catch(e){
  console.error('Refresh riwayat gagal',e);
  toast(`Refresh gagal: ${e.message||'Periksa koneksi internet'}`);
 }finally{
  if(button){button.disabled=false;button.textContent=originalText}
 }
}

function showHistory(){
 historyRenderLimit=HISTORY_PAGE_SIZE;
 hide();
 document.getElementById("historyView").classList.remove("hidden");
 const isAdmin=currentUser?.role==="admin";
 const canViewAll=canViewAllSalesHistory();
 document.getElementById("adminHistorySalesFilterWrap")?.classList.remove("hidden");
 document.getElementById("historySalesField")?.classList.toggle("hidden",!canViewAll);
 document.getElementById("historyAreaField")?.classList.toggle("hidden",!canViewAll);
 document.getElementById("historyOutletField")?.classList.toggle("hidden",!canViewAll);
 document.getElementById("historyVisibilityField")?.classList.toggle("hidden",!isAdmin);
 document.getElementById("adminHistoryDeleteToolbar")?.classList.toggle("hidden",!isAdmin);
 if(!isAdmin)cancelHistorySelectMode(false);
 renderHistory();
 if(navigator.onLine&&getSbSession()?.session_token){
   reconcileRemoteVisits({force:false}).then(async()=>{await refreshVisitCache();await renderHistory()}).catch(e=>console.warn("Rekonsiliasi riwayat lokal gagal",e));
 }
}
function startOfLocalDay(date){const d=new Date(date);d.setHours(0,0,0,0);return d}
function endOfLocalDay(date){const d=new Date(date);d.setHours(23,59,59,999);return d}
function visitDateValue(v){const raw=v.checkOutAt||v.checkInAt||v.createdAt;const d=new Date(raw);return Number.isNaN(d.getTime())?null:d}
function isoDateInput(date){const y=date.getFullYear(),m=String(date.getMonth()+1).padStart(2,"0"),d=String(date.getDate()).padStart(2,"0");return `${y}-${m}-${d}`}
function getHistoryPeriodRange(){
 const period=document.getElementById("historyPeriodFilter")?.value||"today",now=new Date();
 let from=null,to=endOfLocalDay(now),label="Hari Ini";
 if(period==="today"){from=startOfLocalDay(now);label="Hari Ini"}
 else if(period==="yesterday"){const d=new Date(now);d.setDate(d.getDate()-1);from=startOfLocalDay(d);to=endOfLocalDay(d);label="Kemarin"}
 else if(period==="7days"){const d=new Date(now);d.setDate(d.getDate()-6);from=startOfLocalDay(d);label="7 Hari Terakhir"}
 else if(period==="30days"){const d=new Date(now);d.setDate(d.getDate()-29);from=startOfLocalDay(d);label="30 Hari Terakhir"}
 return {period,from,to,label};
}
function handleHistoryPeriodChange(){
 historyRenderLimit=HISTORY_PAGE_SIZE;
 document.getElementById("historyCustomDateWrap")?.classList.add("hidden");
 renderHistory();
}
function setSelectOptions(el,items,placeholder,valueFn,labelFn){
 if(!el)return;
 const old=el.value;
 el.innerHTML=`<option value="">${esc(placeholder)}</option>`+items.map(x=>`<option value="${esc(valueFn(x))}">${esc(labelFn(x))}</option>`).join("");
 if([...el.options].some(o=>o.value===old))el.value=old;
}
function refreshHistoryFilterOptions(allRows){
 if(!canViewAllSalesHistory())return;
 const salesMap=new Map();
 allRows.forEach(v=>{if(v.salesEmail)salesMap.set(v.salesEmail,v.salesName||getSalesName(v.salesEmail)||v.salesEmail)});
 USERS.filter(u=>u.role==="sales").forEach(u=>salesMap.set(u.email,u.name));
 setSelectOptions(document.getElementById("historySalesFilter"),[...salesMap].sort((a,b)=>a[1].localeCompare(b[1],"id")),"Semua Sales",x=>x[0],x=>x[1]);
 const areas=[...new Set(allRows.map(v=>v.area).filter(Boolean))].sort((a,b)=>a.localeCompare(b,"id",{numeric:true}));
 setSelectOptions(document.getElementById("historyAreaFilter"),areas,"Semua Area",x=>x,x=>x);
 refreshHistoryOutletOptions(allRows);
}
function refreshHistoryOutletOptions(allRows){
 const selectedArea=document.getElementById("historyAreaFilter")?.value||"";
 const outlets=new Map();
 allRows.filter(v=>!selectedArea||v.area===selectedArea).forEach(v=>{
   const key=String(v.customerNo||v.code||`${v.name}|${v.area}`);
   outlets.set(key,{key,label:`${v.code?`${v.code} - `:""}${v.name||"Tanpa Nama"}`});
 });
 setSelectOptions(document.getElementById("historyOutletFilter"),[...outlets.values()].sort((a,b)=>a.label.localeCompare(b.label,"id",{numeric:true})),"Semua Outlet",x=>x.key,x=>x.label);
}
async function handleHistoryAreaChange(){historyRenderLimit=HISTORY_PAGE_SIZE;refreshHistoryOutletOptions(await getVisitsOffline());renderHistory()}
function isVisitAutoHidden(visit){
 if(!visit)return false;
 if(visit.status==="Tidak Order"||visit.status==="Tidak Bertemu")return true;
 if(visit.status!=="Ada Order")return false;
 const items=getDeliveryItems(visit);
 return items.length>0&&items.every(item=>Boolean(item.delivered));
}
function handleHistoryVisibilityChange(){
 historyRenderLimit=HISTORY_PAGE_SIZE;
 expandedHistoryOutletKey="";
 renderHistory();
}
function getHistoryOutletKey(visit){
 return String(visit.customerNo||visit.code||`${visit.name||"Tanpa Nama"}|${visit.area||""}`);
}
function toggleHistoryOutlet(encodedKey){
 const key=decodeURIComponent(String(encodedKey||""));
 expandedHistoryOutletKey=expandedHistoryOutletKey===key?"":key;
 renderHistory();
}
function summarizeOutletVisits(rows){
 const countStatus=status=>rows.filter(v=>v.status===status).length;
 const deliveredRows=rows.filter(isVisitAutoHidden).length;
 return {
  total:rows.length,
  adaOrder:countStatus("Ada Order"),
  tidakOrder:countStatus("Tidak Order"),
  tidakBertemu:countStatus("Tidak Bertemu"),
  deliveredRows
 };
}
function applyHistoryFilters(data){
 let rows=[...data];
 if(currentUser.role==="sales"&&!isSupervisorUser())rows=rows.filter(x=>x.salesEmail===currentUser.email);
 else{
   const selectedSales=document.getElementById("historySalesFilter")?.value||"";
   const selectedArea=document.getElementById("historyAreaFilter")?.value||"";
   const selectedOutlet=document.getElementById("historyOutletFilter")?.value||"";
   if(selectedSales)rows=rows.filter(x=>x.salesEmail===selectedSales);
   if(selectedArea)rows=rows.filter(x=>x.area===selectedArea);
   if(selectedOutlet)rows=rows.filter(x=>String(x.customerNo||x.code||`${x.name}|${x.area}`)===selectedOutlet);
 }
 if(currentUser?.role==="admin"){
   const visibility=document.getElementById("historyVisibilityFilter")?.value||"active";
   if(visibility==="active")rows=rows.filter(v=>!isVisitAutoHidden(v));
   else if(visibility==="hidden")rows=rows.filter(isVisitAutoHidden);
 }
 const range=getHistoryPeriodRange();
 if(range.from||range.to)rows=rows.filter(v=>{const d=visitDateValue(v);return d&&(!range.from||d>=range.from)&&(!range.to||d<=range.to)});
 return rows.sort((a,b)=>(visitDateValue(b)?.getTime()||0)-(visitDateValue(a)?.getTime()||0));
}
function toggleHistorySelectMode(){
 if(currentUser?.role!=="admin")return;
 historySelectMode=!historySelectMode;
 selectedVisitIds.clear();
 updateHistoryDeleteToolbar();
 renderHistory();
}
function cancelHistorySelectMode(shouldRender=true){
 historySelectMode=false;
 selectedVisitIds.clear();
 updateHistoryDeleteToolbar();
 if(shouldRender&&document.getElementById("historyView")&&!document.getElementById("historyView").classList.contains("hidden"))renderHistory();
}
function toggleVisitSelection(id,checked){
 checked?selectedVisitIds.add(String(id)):selectedVisitIds.delete(String(id));
 updateHistoryDeleteToolbar();
 document.querySelector(`[data-visit-id="${CSS.escape(String(id))}"]`)?.classList.toggle("selected-for-delete",checked);
}
function updateHistoryDeleteToolbar(){
 const selectBtn=document.getElementById("historySelectModeBtn"),bulk=document.getElementById("historyBulkDeleteActions"),count=selectedVisitIds.size;
 if(selectBtn){selectBtn.classList.toggle("hidden",historySelectMode);selectBtn.textContent="Pilih Riwayat"}
 bulk?.classList.toggle("hidden",!historySelectMode);
 const countEl=document.getElementById("historySelectedCount"),deleteBtn=document.getElementById("historyBulkDeleteBtn");
 if(countEl)countEl.textContent=`${count} dipilih`;
 if(deleteBtn){deleteBtn.textContent=`Hapus (${count})`;deleteBtn.disabled=count===0}
}
async function deleteVisitById(id){
 if(currentUser?.role!=="admin")return toast("Hanya admin yang dapat menghapus riwayat");
 if(!confirm("Hapus riwayat kunjungan ini?\n\nData yang dihapus tidak dapat dikembalikan kecuali melalui Restore Database."))return;
 await performVisitDeletion([String(id)]);
}
async function deleteSelectedVisits(){
 const ids=[...selectedVisitIds];
 if(!ids.length)return toast("Pilih riwayat yang ingin dihapus");
 if(!confirm(`Hapus ${ids.length} riwayat kunjungan?\n\nData yang dihapus tidak dapat dikembalikan kecuali melalui Restore Database.`))return;
 await performVisitDeletion(ids);
}
async function performVisitDeletion(ids){
 try{
   await deleteVisitsRemote(ids);
   for(const id of ids)await idbDelete(STORE_VISITS,id);
   selectedVisitIds.clear();
   historySelectMode=false;
   await updatePendingSyncCount();
   toast(`${ids.length} riwayat berhasil dihapus`);
   updateHistoryDeleteToolbar();
   await renderHistory();
 }catch(e){console.error(e);toast(e.message?.includes("app_admin_delete_visits")?"Fungsi hapus database belum dipasang. Jalankan file SQL v1.0.2 di Supabase.":(e.message||"Gagal menghapus riwayat"))}
}
function loadMoreHistory(){
 historyRenderLimit+=HISTORY_PAGE_SIZE;
 renderHistory();
}
async function renderHistory(){
 const allRows=await getVisitsOffline();
 refreshHistoryFilterOptions(allRows);
 const data=applyHistoryFilters(allRows);
 const range=getHistoryPeriodRange();
 const visibility=currentUser?.role==="admin"?(document.getElementById("historyVisibilityFilter")?.value||"active"):"all";
 const visibilityLabel=visibility==="hidden"?"Hidden":visibility==="all"?"Semua":"Aktif";
 const grouped=new Map();
 data.forEach(v=>{
   const key=getHistoryOutletKey(v);
   if(!grouped.has(key))grouped.set(key,[]);
   grouped.get(key).push(v);
 });
 const groups=[...grouped.entries()].sort((a,b)=>{
   const ad=visitDateValue(a[1][0])?.getTime()||0,bd=visitDateValue(b[1][0])?.getTime()||0;
   return bd-ad;
 });
 const summary=document.getElementById("historyFilterSummary");
 if(summary)summary.textContent=`${groups.length} outlet • ${data.length} kunjungan • ${range.label}${currentUser?.role==="admin"?` • ${visibilityLabel}`:""}`;
 updateHistoryDeleteToolbar();
 const visibleGroups=groups.slice(0,historyRenderLimit);
 const list=document.getElementById("historyList");
 if(!list)return;
 if(!groups.length){
   list.innerHTML='<div class="empty">Belum ada riwayat untuk filter yang dipilih.</div>';
   return;
 }
 if(expandedHistoryOutletKey&&!grouped.has(expandedHistoryOutletKey))expandedHistoryOutletKey="";
 list.innerHTML=visibleGroups.map(([key,rows])=>{
   const first=rows[0],stats=summarizeOutletVisits(rows),expanded=expandedHistoryOutletKey===key;
   const encoded=encodeURIComponent(key);
   const detailHtml=rows.map(v=>`
    <div class="history-card ${selectedVisitIds.has(String(v.id))?"selected-for-delete":""}" data-visit-id="${esc(v.id)}">
      ${currentUser.role==="admin"&&historySelectMode?`<label class="history-select-check"><input type="checkbox" ${selectedVisitIds.has(String(v.id))?"checked":""} onchange="toggleVisitSelection('${esc(v.id)}',this.checked)"> Pilih riwayat</label>`:""}
      <div class="history-visit-heading"><span>${esc(formatVisitDateTime(v.checkInAt||v.createdAt))}</span><span class="pill">${esc(v.status||"-")}</span></div>
      <div class="pills">
        <span class="pill">${esc(v.salesName)}</span>
        ${v.paymentStatus?`<span class="pill payment-pill">${esc(v.paymentStatus)}</span>`:""}
        <span class="pill">${esc(String(v.durationMinutes??calculateDurationMinutes(v.checkInAt,v.checkOutAt)))} menit</span>
        <span class="sync-badge ${getSyncClass(v.syncStatus)}">${getSyncLabel(v.syncStatus)}</span>
      </div>
      ${currentUser?.role==="admin"&&v.checkInPhoto?`<img class="history-photo" src="${v.checkInPhoto}" alt="Foto check in" loading="lazy" decoding="async" onclick="openPhotoModal(this.src)">`:""}
      <div class="history-time">
        <span>Check In: ${esc(formatVisitDateTime(v.checkInAt||v.createdAt))}</span>
        <span>Check Out: ${esc(formatVisitDateTime(v.checkOutAt||v.createdAt))}</span>
        ${currentUser.role==="sales"&&v.lastEditedAt?`<span class="history-last-edited">Terakhir diubah: ${esc(formatVisitDateTime(v.lastEditedAt))}</span>`:""}
      </div>
      <div class="history-note-block">
        <small>${esc(getVisitDetailFieldLabel(v.status))}</small>
        <div class="visit-note-content">${formatVisitNoteHtml(v.status,v.note||"Tanpa catatan",v,currentUser.role==="admin")}</div>
      </div>
      ${formatAuditHistory(v.editHistory)}
      <div class="history-card-actions">
        ${canEditVisitNote(v)?`<button class="secondary compact edit-visit-button" onclick="openEditVisitModal('${esc(v.id)}')">Edit Kunjungan</button>`:""}
        ${currentUser.role==="admin"&&!historySelectMode?`<button class="danger compact" type="button" onclick="deleteVisitById('${esc(v.id)}')">Hapus</button>`:""}
      </div>
    </div>`).join("");
   return `<section class="history-outlet-group ${expanded?"expanded":"collapsed"}">
     <button class="history-outlet-header" type="button" onclick="toggleHistoryOutlet('${encoded}')" aria-expanded="${expanded}">
       <span class="history-outlet-chevron">${expanded?"⌄":"›"}</span>
       <span class="history-outlet-title"><small>${esc(first.code||"TANPA KODE")} • ${esc(first.area||"-")}</small><strong>${esc(first.name||"Tanpa Nama")}</strong></span>
       <span class="history-outlet-summary"><b>${stats.total}</b> kunjungan${stats.adaOrder?` • ${stats.adaOrder} order`:""}${currentUser?.role==="admin"&&stats.deliveredRows?` • ${stats.deliveredRows} selesai`:""}</span>
     </button>
     <div class="history-outlet-content ${expanded?"":"hidden"}">${detailHtml}</div>
   </section>`;
 }).join("")+(groups.length>visibleGroups.length?`<button class="secondary history-load-more" type="button" onclick="loadMoreHistory()">Muat ${Math.min(HISTORY_PAGE_SIZE,groups.length-visibleGroups.length)} outlet berikutnya</button>`:"");
}
function getSyncLabel(status){
 return status==="synced"?"Sudah Sinkron":status==="failed"?"Gagal Sinkron":"Belum Sinkron";
}
function getSyncClass(status){
 return status==="synced"?"sync-synced":status==="failed"?"sync-failed":"sync-pending";
}
function openPhotoModal(src){
 document.getElementById("photoModalImage").src=src;
 document.getElementById("photoModal").classList.remove("hidden");
}
function closePhotoModal(){
 document.getElementById("photoModal").classList.add("hidden");
 document.getElementById("photoModalImage").src="";
}
function pdfEscape(value){
 return String(value??"")
   .replace(/&/g,"&amp;")
   .replace(/</g,"&lt;")
   .replace(/>/g,"&gt;")
   .replace(/"/g,"&quot;")
   .replace(/'/g,"&#039;");
}
async function exportPDF(){
 if(!currentUser||currentUser.role!=="admin")return toast("Export PDF hanya tersedia untuk admin");
 const button=document.getElementById("exportPdfBtn");
 const oldText=button?.textContent;
 if(button){button.disabled=true;button.textContent="Membuka Preview...";}
 try{
   const data=applyHistoryFilters(await getVisitsOffline());
   const selectedSales=document.getElementById("historySalesFilter")?.value||"";
   const range=getHistoryPeriodRange();
   const salesLabel=selectedSales?getSalesName(selectedSales):"Semua Sales";
   const generatedAt=new Date().toLocaleString("id-ID",{dateStyle:"long",timeStyle:"short"});
   const payload={
     title:"Laporan Riwayat Kunjungan Sales",
     subtitle:`RML Sales Visit - ${salesLabel}`,
     generatedAt,
     periodLabel:range.label,
     salesLabel,
     summary:{
       total:data.length,
       adaOrder:data.filter(v=>v.status==="Ada Order").length,
       tidakOrder:data.filter(v=>v.status==="Tidak Order").length,
       tidakBertemu:data.filter(v=>v.status==="Tidak Bertemu").length,
       orderLuarArea:data.filter(v=>v.completionType==="outside-area-order"||v.visitType==="Order Luar Area").length
     },
     rows:data.map((v,i)=>({
       no:i+1,
       code:v.code||"TANPA KODE",
       outlet:v.name||"-",
       area:v.area||"-",
       sales:v.salesName||getSalesName(v.salesEmail),
       status:v.status||"-",
       checkIn:formatVisitDateTime(v.checkInAt||v.createdAt),
       checkOut:formatVisitDateTime(v.checkOutAt||v.createdAt),
       duration:`${v.durationMinutes??calculateDurationMinutes(v.checkInAt,v.checkOutAt)} menit`,
       detailLabel:getVisitDetailFieldLabel(v.status),
       note:v.status==="Ada Order"?normalizeOrderNote(v.note):(v.note||"-"),
       paymentStatus:v.paymentStatus||"-",
       deliveryItems:getDeliveryItems(v)
     }))
   };
   localStorage.setItem("rml_pdf_preview_data",JSON.stringify(payload));
   window.location.href="pdf-preview.html";
 }catch(error){
   console.error("Preview PDF gagal",error);
   toast(`Preview PDF gagal: ${error?.message||"Terjadi kesalahan"}`);
 }finally{
   if(button){button.disabled=false;button.textContent=oldText||"Export PDF";}
 }
}

function updateNetworkStatus(){
 const online=navigator.onLine;
 const banner=document.getElementById("networkBanner");
 if(!banner)return;
 banner.textContent=online?"Online":"Offline — data tetap tersimpan di HP";
 banner.className=`network-banner ${online?"online":"offline"}`;
 const syncBtn=document.getElementById("syncBtn");
 if(syncBtn)syncBtn.disabled=!online;
}
async function updatePendingSyncCount(){
 const all=await getVisitsOffline();
 const pending=all.filter(v=>v.syncStatus!=="synced").length;
 const el=document.getElementById("pendingSyncCount");
 if(el)el.textContent=`${pending} belum sinkron`;
}
async function syncPendingVisits(options={}){
 const {silent=false,autoRetry=false}=options||{};
 if(syncInProgress)return false;
 if(!navigator.onLine){if(!silent)toast("Tidak ada internet. Data tetap aman di HP.");return false}
 const session=getSbSession();
 if(!session?.session_token){if(!silent)toast("Silakan login kembali untuk menyinkronkan data");return false}
 const all=await getVisitsOffline();
 const pending=all.filter(v=>v.syncStatus!=="synced");
 if(!pending.length){
  await updatePendingSyncCount();
  if(!silent)toast("Semua data sudah sinkron");
  return true;
 }
 syncInProgress=true;
 let successCount=0;
 try{
  const batchSize=3;
  for(let i=0;i<pending.length;i+=batchSize){
   const batch=pending.slice(i,i+batchSize);
   const results=await Promise.allSettled(batch.map(async v=>{
    await rpc('app_upsert_visit',{p_token:session.session_token,p_visit:visitToRemote(v)});
    if(typeof v.checkInPhoto==="string" && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(v.checkInPhoto)){
     await rpc('app_upsert_visit_photo',{p_token:session.session_token,p_visit_id:String(v.id),p_sales_email:String(v.salesEmail||currentUser?.email||"").toLowerCase(),p_photo:v.checkInPhoto});
    }
    await idbPut(STORE_VISITS,{...visitWithoutPhoto(v),hasCheckInPhoto:Boolean(v.checkInPhoto||v.hasCheckInPhoto),syncStatus:"synced",updatedAt:new Date().toISOString()});
    return v.id;
   }));
   for(let j=0;j<results.length;j++){
    if(results[j].status==="fulfilled")successCount++;
    else await idbPut(STORE_VISITS,{...batch[j],syncStatus:"failed"});
   }
  }
  await pullRemoteVisits();
  await refreshVisitCache();
  await updatePendingSyncCount();
  const failedCount=pending.length-successCount;
  if(!silent){
   toast(failedCount?`${successCount} data sinkron, ${failedCount} data belum berhasil`:`${successCount} data berhasil disinkronkan`);
  }
  if(failedCount&&autoRetry){
   clearTimeout(autoSyncRetryTimer);
   autoSyncRetryTimer=setTimeout(()=>scheduleAutoSync(0),10000);
  }
  return failedCount===0;
 }catch(e){
  console.error("Sinkronisasi gagal",e);
  await updatePendingSyncCount();
  if(!silent)toast(`Sinkronisasi gagal: ${e.message}`);
  if(autoRetry){
   clearTimeout(autoSyncRetryTimer);
   autoSyncRetryTimer=setTimeout(()=>scheduleAutoSync(0),10000);
  }
  return false;
 }finally{
  syncInProgress=false;
 }
}

async function installPWA(){
 if(!deferredInstallPrompt)return toast("Gunakan menu browser untuk memasang aplikasi");
 deferredInstallPrompt.prompt();
 await deferredInstallPrompt.userChoice;
 deferredInstallPrompt=null;
 document.getElementById("installBtn").classList.add("hidden");
}
window.addEventListener("beforeinstallprompt",e=>{
 e.preventDefault();
 deferredInstallPrompt=e;
 const btn=document.getElementById("installBtn");
 if(btn)btn.classList.remove("hidden");
});
window.addEventListener("online",()=>{updateNetworkStatus();updatePendingSyncCount();scheduleAutoSync(100);if(currentUser){
  pullCustomersFromSupabase({silent:true}).then(()=>{if(!document.getElementById("customersView")?.classList.contains("hidden"))renderCustomers()}).catch(()=>{});
  if(currentUser.role==="sales"||currentUser.role==="supervisor")pullAreaAssignmentsFromSupabase({silent:true}).then(ok=>{if(ok&&document.getElementById("dailyAreaView")&&!document.getElementById("dailyAreaView").classList.contains("hidden"))showDailyAreaSelection();}).catch(()=>{});
  pullProductsFromSupabase({silent:true}).then(()=>{if(!document.getElementById('priceListView')?.classList.contains('hidden')){fillProductFilters();renderPriceList();if(currentUser?.role==='admin')renderProductAssignments()}}).catch(()=>{});

}});
window.addEventListener("focus",()=>{scheduleAutoSync(150);if((currentUser?.role==="sales"||currentUser?.role==="supervisor")&&navigator.onLine)pullAreaAssignmentsFromSupabase({silent:true}).then(ok=>{if(ok&&document.getElementById("dailyAreaView")&&!document.getElementById("dailyAreaView").classList.contains("hidden"))showDailyAreaSelection();}).catch(()=>{});});
document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible")scheduleAutoSync(150)});

window.addEventListener("offline",updateNetworkStatus);



document.addEventListener("DOMContentLoaded",()=>{
 const loginPage=document.getElementById("loginPage");
 const loginName=document.getElementById("loginName");
 const password=document.getElementById("password");
 if(loginPage&&!loginPage.classList.contains("hidden"))resetLoginForm();
 loginName?.addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();password?.focus();}});
 password?.addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();login();}});
});

if("serviceWorker" in navigator&&location.protocol.startsWith("http")){
 window.addEventListener("load",async()=>{
  try{
   const registration=await navigator.serviceWorker.register("./service-worker.js?v=1.8.34",{updateViaCache:"none"});
   registration.update().catch(()=>{});
  }catch(e){console.warn("Service worker tidak dapat dipasang",e)}
 });
}
function toggleOutletFields(){
 const status=document.getElementById("formOutletStatus").value;
 const show=status!=="normal";
 document.getElementById("outletExtraFields").classList.toggle("hidden",!show);

 const isDue=status==="dueSoon";
 document.getElementById("dateLabel").textContent=isDue?"Tanggal Jatuh Tempo":"Tanggal Pending";
 document.getElementById("amountFields").classList.toggle("hidden",!isDue);

 if(!isDue){
   document.getElementById("formDueAmount").value="";
 }
}
function getOutletStatusLabel(status){
 return ({
   normal:"Normal",
   dueSoon:"Jatuh Tempo Dekat",
   pending:"Pending Barang"
 })[status]||"Normal";
}
function getOutletStatusClass(status){
 return ({
   normal:"outlet-normal",
   dueSoon:"outlet-due-soon",
   pending:"outlet-pending"
 })[status]||"outlet-normal";
}
function formatOnlyDate(value){
 if(!value)return "-";
 return new Date(value).toLocaleDateString("id-ID",{day:"2-digit",month:"long",year:"numeric"});
}
function formatTime(value){
 const d=value instanceof Date?value:new Date(value);
 return d.toLocaleTimeString("id-ID",{hour:"2-digit",minute:"2-digit",second:"2-digit"});
}
function formatVisitDateTime(value){
 if(!value)return "-";
 return new Date(value).toLocaleString("id-ID",{
   day:"2-digit",month:"short",year:"numeric",
   hour:"2-digit",minute:"2-digit",second:"2-digit"
 });
}
function calculateDurationMinutes(start,end){
 if(!start||!end)return "";
 const mins=Math.max(0,Math.round((new Date(end)-new Date(start))/60000));
 return mins;
}
function formatRupiah(value){
 return new Intl.NumberFormat("id-ID",{style:"currency",currency:"IDR",maximumFractionDigits:0}).format(Number(value||0));
}
function formatDate(value){
 if(!value)return "-";
 const d=new Date(value+"T00:00:00");
 return d.toLocaleDateString("id-ID",{day:"2-digit",month:"short",year:"numeric"});
}
function getSalesName(email){
 if(!email)return "Belum ditentukan";
 if(email==="__ALL__")return "Semua Sales";
 const target=String(email||"").trim().toLowerCase();
 const u=USERS.find(x=>String(x.email||"").trim().toLowerCase()===target&&(x.role==="sales"||x.role==="supervisor"));
 return u?u.name:"Sales tidak ditemukan";
}
function esc(v){return String(v??"").replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[m]))}
function toast(m){const t=document.getElementById("toast");t.textContent=m;t.classList.add("show");setTimeout(()=>t.classList.remove("show"),2200)}
const saved=sessionStorage.getItem("rml_user")||localStorage.getItem("rml_cached_user");if(saved){try{const oldUser=JSON.parse(saved);USERS=loadUsers();const localUser=USERS.find(u=>u.email===oldUser.email)||{};currentUser=normalizeKnownUserRole({...localUser,...oldUser});sessionStorage.setItem("rml_user",JSON.stringify(currentUser));localStorage.setItem("rml_cached_user",JSON.stringify(currentUser));currentUser.mustChangePassword?showForcedPasswordPage():(async()=>{await pullCustomersFromSupabase({silent:true});await cleanupVisitsOlderThan30Days({remote:navigator.onLine,silent:true});if(navigator.onLine&&(currentUser.role==="sales"||currentUser.role==="supervisor"))await pullAreaAssignmentsFromSupabase({silent:true});if(navigator.onLine){await pullRemoteVisits();await reconcileRemoteVisits({force:true});}openApp()})()}catch(e){sessionStorage.removeItem("rml_user");localStorage.removeItem("rml_cached_user")}}

document.addEventListener("DOMContentLoaded",async()=>{
 try{
   await migrateLegacyVisits();
   updateNetworkStatus();
   await updatePendingSyncCount();
 }catch(e){
   console.error("Offline init error",e);
 }
});

document.addEventListener("DOMContentLoaded",()=>{
 const visitStatus=document.getElementById("visitStatus");
 if(visitStatus){
   visitStatus.addEventListener("change",updateVisitNoteField);
   updateVisitNoteField();
 }
});


/* v1.0.0 Stable - Backup & Restore data admin */
const BACKUP_APP_ID="RML Sales Visit";
const BACKUP_SCHEMA_VERSION=1;
const BACKUP_LOCAL_KEYS=[
  USER_SETTINGS_KEY,
  AREA_ASSIGNMENT_KEY,
  "rml_customers",
  "rml_data_version",
  "rml_dashboard_targets_v1"
];

function safeBackupUsers(){
 return USERS.map(({password,mustChangePassword,...u})=>({...u}));
}
function downloadJsonFile(filename,data){
 const content=JSON.stringify(data,null,2);
 if(androidSaveBase64File(filename,"application/json;charset=utf-8",btoa(unescape(encodeURIComponent(content)))))return;
 const blob=new Blob([content],{type:"application/json;charset=utf-8"});
 const url=URL.createObjectURL(blob);
 const a=document.createElement("a");a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();
 setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function backupTimestamp(date=new Date()){
 const p=n=>String(n).padStart(2,"0");
 return `${date.getFullYear()}-${p(date.getMonth()+1)}-${p(date.getDate())}-${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}`;
}
async function downloadDatabaseBackup(){
 if(currentUser?.role!=="admin")return toast("Hanya admin yang dapat membuat backup");
 try{
  const visits=await idbGetAll(STORE_VISITS);
  const meta=await idbGetAll(STORE_META);
  const localData={};
  BACKUP_LOCAL_KEYS.forEach(key=>{const value=localStorage.getItem(key);if(value!==null)localData[key]=value});
  localData[USER_SETTINGS_KEY]=JSON.stringify(safeBackupUsers());
  const payload={
   app:BACKUP_APP_ID,
   appVersion:APP_VERSION,
   schemaVersion:BACKUP_SCHEMA_VERSION,
   backupDate:new Date().toISOString(),
   exportedBy:{name:currentUser.name,role:currentUser.role},
   data:{localStorage:localData,indexedDB:{visits,meta}}
  };
  downloadJsonFile(`RML-Backup-${backupTimestamp()}.json`,payload);
  toast("Backup berhasil diunduh");
 }catch(e){toast(`Backup gagal: ${e.message}`)}
}
function validateBackupPayload(payload){
 if(!payload||typeof payload!=="object")throw new Error("Isi file tidak dapat dibaca");
 if(payload.app!==BACKUP_APP_ID)throw new Error("File bukan backup RML Sales Visit");
 if(Number(payload.schemaVersion)!==BACKUP_SCHEMA_VERSION)throw new Error("Versi format backup tidak kompatibel");
 if(!payload.data||typeof payload.data.localStorage!=="object"||!payload.data.indexedDB)throw new Error("Struktur backup tidak lengkap");
 const customersRaw=payload.data.localStorage["rml_customers"];
 if(customersRaw!=null){const parsed=JSON.parse(customersRaw);if(!Array.isArray(parsed))throw new Error("Data pelanggan tidak valid")}
 const visits=payload.data.indexedDB.visits;
 if(!Array.isArray(visits))throw new Error("Data riwayat kunjungan tidak valid");
 return true;
}
function mergeRestoredUsers(raw){
 let restored=[];try{restored=JSON.parse(raw||"[]")}catch(e){}
 if(!Array.isArray(restored))return USERS;
 return USERS.map(existing=>{
  const incoming=restored.find(u=>u.email===existing.email);
  return incoming?{...existing,...incoming,password:existing.password,mustChangePassword:existing.mustChangePassword}:existing;
 });
}
async function idbClear(storeName){
 const db=await openDB();
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(storeName,"readwrite");tx.objectStore(storeName).clear();
  tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);
 });
}
async function handleRestoreBackupFile(event){
 const input=event?.target;const file=input?.files?.[0];if(!file)return;
 const info=document.getElementById("restoreBackupInfo");
 try{
  const payload=JSON.parse(await file.text());validateBackupPayload(payload);
  const backupDate=payload.backupDate?new Date(payload.backupDate).toLocaleString("id-ID"):"Tidak diketahui";
  if(info){info.classList.remove("hidden");info.innerHTML=`<strong>${esc(file.name)}</strong><span>Backup: ${esc(backupDate)} • ${payload.data.indexedDB.visits.length} riwayat kunjungan</span>`}
  const ok=confirm(`Pulihkan data dari ${file.name}?\n\nData pelanggan, pembagian tugas, pengaturan akun, dan riwayat lokal saat ini akan diganti. Password dan sesi login tetap dipertahankan.`);
  if(!ok){input.value="";return}
  await restoreDatabaseBackup(payload);
 }catch(e){toast(`Restore gagal: ${e.message}`);if(info)info.classList.add("hidden")}
 finally{if(input)input.value=""}
}
async function restoreDatabaseBackup(payload){
 if(currentUser?.role!=="admin")return toast("Hanya admin yang dapat melakukan restore");
 const sessionUser=currentUser;
 const currentUsers=USERS.map(u=>({...u}));
 const localData=payload.data.localStorage||{};
 try{
  for(const key of BACKUP_LOCAL_KEYS){
   if(key===USER_SETTINGS_KEY)continue;
   if(Object.prototype.hasOwnProperty.call(localData,key))localStorage.setItem(key,String(localData[key]));
   else localStorage.removeItem(key);
  }
  USERS=mergeRestoredUsers(localData[USER_SETTINGS_KEY]);persistUsers();
  const refreshedUser=USERS.find(u=>u.email===sessionUser.email)||sessionUser;
  currentUser={...refreshedUser};sessionStorage.setItem("rml_user",JSON.stringify(currentUser));localStorage.setItem("rml_cached_user",JSON.stringify(currentUser));
  await idbClear(STORE_VISITS);await idbClear(STORE_META);
  for(const row of payload.data.indexedDB.visits||[])await idbPut(STORE_VISITS,{...row,syncStatus:navigator.onLine?"pending":(row.syncStatus||"pending")});
  for(const row of payload.data.indexedDB.meta||[])await idbPut(STORE_META,row);
  await refreshVisitCache();
  if(navigator.onLine){
   try{await syncSettingsToSupabase();await syncCustomersToSupabase({silent:true});await syncPendingVisits()}catch(e){console.warn("Restore sync warning",e)}
  }
  toast("Restore berhasil. Aplikasi akan dimuat ulang.");
  setTimeout(()=>location.reload(),1200);
 }catch(e){
  USERS=currentUsers;persistUsers();throw e;
 }
}

// Auto bullet untuk input orderan.
["visitNote","outsideOrderNote","editVisitNoteInput"].forEach(id=>{
 const input=document.getElementById(id);
 if(input&&!input.dataset.bulletHandler){input.addEventListener("keydown",handleOrderBulletKeydown);input.dataset.bulletHandler="1";}
});
initializeVisitDraftAutosave();

window.loadMoreProducts=loadMoreProducts;window.handleProductFilterChange=handleProductFilterChange;


document.addEventListener('keydown',event=>{
 const modal=document.getElementById('productEditModal');
 if(!modal||modal.classList.contains('hidden'))return;
 if(event.key==='Escape'){event.preventDefault();closeProductEditModal();return}
 if(event.key==='Enter'&&event.target?.tagName!=='TEXTAREA'){event.preventDefault();saveProductFromModal()}
});

window.addEventListener('keydown',event=>{if(event.key==='Escape'&&!document.getElementById('productEditModal')?.classList.contains('hidden'))closeProductEditModal()});








/* Pending outlet modal: FIX8 — direct + coordinate-safe close */
(function bindPendingOutletModalCloseFix8(){
  const closeAtPoint = (ev)=>{
    const btn=document.getElementById("pendingOutletModalClose");
    const modal=document.getElementById("pendingOutletModal");
    if(!btn||!modal||modal.classList.contains("hidden")) return;
    const r=btn.getBoundingClientRect();
    const x=ev.clientX, y=ev.clientY;
    if(x>=r.left && x<=r.right && y>=r.top && y<=r.bottom){
      ev.preventDefault();
      ev.stopPropagation();
      closePendingOutletModal();
    }
  };
  const bind=()=>{
    const btn=document.getElementById("pendingOutletModalClose");
    if(!btn) return;
    btn.type="button";
    btn.style.pointerEvents="auto";
    btn.style.touchAction="manipulation";
    if(!btn.dataset.rmlFix8){
      btn.dataset.rmlFix8="1";
      ["mousedown","pointerdown","mouseup","pointerup","click","touchend"].forEach(type=>{
        btn.addEventListener(type, ev=>{
          ev.preventDefault();
          ev.stopPropagation();
          closePendingOutletModal();
        }, {capture:true, passive:false});
      });
      btn.addEventListener("keydown", ev=>{
        if(ev.key==="Enter"||ev.key===" "){
          ev.preventDefault();
          ev.stopPropagation();
          closePendingOutletModal();
        }
      }, {capture:true});
    }
  };
  if(document.readyState==="loading") document.addEventListener("DOMContentLoaded",bind);
  else bind();
  document.addEventListener("mousedown",closeAtPoint,true);
  document.addEventListener("pointerup",closeAtPoint,true);
  document.addEventListener("touchend",closeAtPoint,{capture:true,passive:false});
  setInterval(bind,250);
})();
