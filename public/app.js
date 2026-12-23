const $=s=>document.querySelector(s);
let me=null,queue=[],chatWith=null;
async function api(p,o={}){const r=await fetch(p,{headers:{'Content-Type':'application/json'},...o});
 const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'Erreur');return d;}
const esc=s=>String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const photo=u=>u.photo_url||'/assets/logo.jpg';
const badges=u=>(u.verified?'<span class="badge verified" title="Photo vérifiée">✓ Vérifié</span> ':'')
 +(u.boosted?'<span class="badge boost" title="Profil boosté">🚀 Boost</span> ':'')
 +(u.plan&&u.plan!=='free'?'<span class="badge">'+esc(u.plan.toUpperCase())+'</span>':'');
const fmtDate=t=>new Date(t).toLocaleString('fr-CA',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});

function showApp(){$('#auth').hidden=true;$('#app').hidden=false;$('#nav').hidden=false;loadDiscover();}
$('#tab-login').onclick=()=>{$('#login-form').hidden=false;$('#register-form').hidden=true;
 $('#tab-login').classList.add('on');$('#tab-register').classList.remove('on');};
$('#tab-register').onclick=()=>{$('#login-form').hidden=true;$('#register-form').hidden=false;
 $('#tab-register').classList.add('on');$('#tab-login').classList.remove('on');};
$('#login-form').onsubmit=async e=>{e.preventDefault();const f=new FormData(e.target);
 try{me=(await api('/api/login',{method:'POST',body:JSON.stringify(Object.fromEntries(f))})).user;showApp();}
 catch(err){$('#auth-error').textContent=err.message;}};
$('#register-form').onsubmit=async e=>{e.preventDefault();const f=Object.fromEntries(new FormData(e.target));
 f.age=Number(f.age);f.adult=f.adult==='on';
 try{me=(await api('/api/register',{method:'POST',body:JSON.stringify(f)})).user;
  const files=$('#register-photos').files;
  if(files.length){const fd=new FormData();for(const file of files)fd.append('photos',file);
   await fetch('/api/photos',{method:'POST',body:fd}).catch(()=>{});}
  showApp();if(!files.length){document.querySelector('[data-tab="profile"]').click();
   $('#photo-msg').textContent='Ajoute ta première photo de profil ici 👇';}}
 catch(err){$('#auth-error').textContent=err.message;}};
$('#logout').onclick=async()=>{await api('/api/logout',{method:'POST'}).catch(()=>{});location.reload();};

document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{
 document.querySelectorAll('.view').forEach(v=>v.hidden=true);
 $('#view-'+b.dataset.tab).hidden=false;
 ({discover:loadDiscover,likes:loadLikes,matches:loadMatches,premium:loadPlans,profile:loadProfile}[b.dataset.tab]||(()=>{}))();});

async function loadDiscover(){const d=await api('/api/discover');queue=d.profiles;renderCard();}
function renderCard(){const a=$('#card-area');const u=queue[0];
 if(!u){a.innerHTML='<p>Plus de profils pour le moment. Reviens bientôt !</p>';return;}
 const pics=(u.photos&&u.photos.length)?u.photos.map(x=>x.url):[photo(u)];
 a.innerHTML=`<div class="profile-card"><img id="card-main" src="${esc(pics[0])}" alt="">
 ${pics.length>1?'<div class="thumbs">'+pics.map((x,i)=>`<img src="${esc(x)}" data-pic="${esc(x)}" class="${i===0?'on':''}">`).join('')+'</div>':''}
 <div class="info"><h2>${esc(u.name)}, ${u.age} ${badges(u)}</h2>
 <p>${esc(u.city)}</p><p>${esc(u.bio)}</p><p>${esc(u.interests)}</p></div>
 <div class="actions"><button id="pass">✕ Pass</button><button id="super">★ Super Like</button>
 <button id="like">♥ Like</button></div>
 <div class="actions"><button id="block">Bloquer</button><button id="report">Signaler</button></div></div>`;
 a.querySelectorAll('[data-pic]').forEach(t=>t.onclick=()=>{$('#card-main').src=t.dataset.pic;
  a.querySelectorAll('[data-pic]').forEach(x=>x.classList.toggle('on',x===t));});
 const swipe=async action=>{const r=await api('/api/swipe',{method:'POST',
   body:JSON.stringify({target_id:u.id,action})});queue.shift();
   if(r.match)alert("C'est un match avec "+u.name+" ! Va dans Matchs pour discuter.");renderCard();};
 $('#pass').onclick=()=>swipe('pass');$('#like').onclick=()=>swipe('like');$('#super').onclick=()=>swipe('super');
 $('#block').onclick=async()=>{await api('/api/block',{method:'POST',body:JSON.stringify({target_id:u.id})});queue.shift();renderCard();};
 $('#report').onclick=async()=>{const reason=prompt('Raison du signalement :')||'';
   await api('/api/report',{method:'POST',body:JSON.stringify({target_id:u.id,reason})});queue.shift();renderCard();};}

async function loadLikes(){const d=await api('/api/likes');const a=$('#likes-area');
 if(d.locked){a.innerHTML=`<p><b>${d.count}</b> personne(s) t'ont aimé. Passe Premium pour voir qui.</p>`;return;}
 a.innerHTML=d.profiles.length?d.profiles.map(u=>`<div class="row"><img src="${esc(photo(u))}">
 <div><b>${esc(u.name)}, ${u.age}</b> ${badges(u)}<br>${esc(u.city)}</div></div>`).join(''):'<p>Personne pour le moment.</p>';}

async function loadMatches(){const d=await api('/api/matches');const a=$('#matches-area');
 a.innerHTML=d.matches.length?d.matches.map(u=>`<div class="row" data-id="${u.id}" data-name="${esc(u.name)}">
 <img src="${esc(photo(u))}"><div><b>${esc(u.name)}, ${u.age}</b> ${badges(u)}
 ${u.unread?'<span class="badge">'+u.unread+'</span>':''}<br>${esc(u.last_message||'Dites bonjour !')}</div></div>`).join('')
 :'<p>Aucun match encore. Like des profils dans Découvrir !</p>';
 a.querySelectorAll('.row').forEach(r=>r.onclick=()=>openChat(Number(r.dataset.id),r.dataset.name));}
async function openChat(id,name){chatWith=id;$('#chat').hidden=false;$('#chat-title').textContent=name;
 const d=await api('/api/messages/'+id);
 $('#chat-msgs').innerHTML=d.messages.map(m=>`<div class="msg ${m.from_me?'me':''}">${esc(m.body)}</div>`).join('');
 $('#chat-msgs').scrollTop=1e9;}
$('#chat-form').onsubmit=async e=>{e.preventDefault();const v=$('#chat-input').value;
 await api('/api/messages/'+chatWith,{method:'POST',body:JSON.stringify({body:v})});
 $('#chat-input').value='';openChat(chatWith,$('#chat-title').textContent);};

async function loadPlans(){const d=await api('/api/plans');
 const myEmail=(me&&me.email)||'ton email de compte';
 $('#plans').innerHTML=`<div class="card"><h3>💸 Paiement par Interac e-Transfer</h3>
 <p>Envoie ton virement Interac à :<br><b>${esc(d.interac_email)}</b>
 <button data-copy="${esc(d.interac_email)}">Copier</button></p>
 <p>⚠️ Dans le <b>message du virement</b>, écris obligatoirement ton <b>email de compte</b>
 et le <b>nom du plan</b> choisi, sinon on pourra pas activer ton Premium.</p>
 <p>Dépôt automatique activé : aucune question de sécurité. Ton Premium est activé <b>dans les 24 h</b> après réception du paiement.</p></div>`
 +d.plans.map(p=>`<div class="plan"><h3>${esc(p.name)}</h3>
 <p><b>${p.price_cad.toFixed(2)} $ CAD</b> / 30 jours · taxes incluses</p>
 <p>${p.id==='gold'?'Super Likes illimités, voir qui t\'a aimé, badge Gold, priorité dans Découvrir.':'Voir qui t\'a aimé, badge Plus, likes illimités.'}</p>
 <p>Message à mettre dans ton virement Interac :<br>
 <b>${esc(myEmail)} — ${esc(p.name)}</b>
 <button data-copy="${esc(myEmail+' — '+p.name)}">Copier</button></p></div>`).join('');
 document.querySelectorAll('[data-copy]').forEach(b=>b.onclick=async()=>{
  try{await navigator.clipboard.writeText(b.dataset.copy);b.textContent='Copié ✅';}
  catch(e){alert(b.dataset.copy);}});
 loadBoost();}

async function loadBoost(){const a=$('#boost-area');if(!a)return;
 const d=await api('/api/boost');const myEmail=(me&&me.email)||'ton email de compte';
 a.innerHTML='<h2>🚀 Boost Profil</h2>'
 +(d.boosted?`<div class="card"><p>🚀 <b>Ton Boost est actif</b> jusqu'au ${fmtDate(d.boost_until)}. Ton profil passe en premier dans Découvrir.</p></div>`:'')
 +(d.pending?`<div class="card"><p>⏳ Demande en attente : <b>${esc(d.pending.name)} — ${d.pending.price_cad.toFixed(2)} $</b> (taxes incluses).<br>
   Envoie ton virement Interac à <b>${esc(d.interac_email)}</b> avec ce message :<br>
   <b>${esc(myEmail+' — '+d.pending.name)}</b> <button data-copy="${esc(myEmail+' — '+d.pending.name)}">Copier</button><br>
   Activation dans les 24 h après réception du paiement.</p>
   <button id="boost-cancel">Annuler ma demande</button></div>`:'')
 +'<p class="hint">Ton profil en premier dans Découvrir, badge 🚀 Boost. Paiement Interac, taxes incluses, activation sous 24 h.</p>'
 +d.boosts.map(b=>`<div class="plan"><h3>🚀 ${esc(b.name)}</h3>
  <p><b>${b.price_cad.toFixed(2)} $ CAD</b> · taxes incluses</p>
  <button class="gold" data-boost="${b.id}">Je veux ce Boost</button></div>`).join('')
 +'<p id="boost-msg"></p>';
 a.querySelectorAll('[data-copy]').forEach(b=>b.onclick=async()=>{
  try{await navigator.clipboard.writeText(b.dataset.copy);b.textContent='Copié ✅';}catch(e){alert(b.dataset.copy);}});
 a.querySelectorAll('[data-boost]').forEach(b=>b.onclick=async()=>{
  try{const r=await api('/api/boost/request',{method:'POST',body:JSON.stringify({pack:b.dataset.boost})});
   await loadBoost();$('#boost-msg').textContent='✅ Demande créée : envoie '+r.price_cad.toFixed(2)+' $ par Interac à '+r.interac_email+' avec le message ci-dessus.';}
  catch(err){$('#boost-msg').textContent=err.message;}});
 const c=$('#boost-cancel');if(c)c.onclick=async()=>{await api('/api/boost/request',{method:'DELETE'});loadBoost();};}

async function loadProfile(){me=(await api('/api/me')).user;const f=$('#profile-form');
 for(const k of['name','age','city','interests','bio'])if(f[k])f[k].value=me[k]||'';
 $('#profile-status').innerHTML='<div class="card"><p><b>'+esc(me.name)+'</b> '+badges(me)
  +(me.boost_until>Date.now()?'<br>🚀 Boost actif jusqu\'au '+fmtDate(me.boost_until):'')
  +(me.plan!=='free'?'<br>⭐ Premium '+esc(me.plan.toUpperCase())+' jusqu\'au '+fmtDate(me.premium_until):'')
  +'</p></div>';
 renderGallery(me.photos||[]);loadVerification();}

async function loadVerification(){const a=$('#verification-area');if(!a)return;
 const d=await api('/api/verification');
 if(d.verified){a.innerHTML='<p>✅ <b>Ton profil est vérifié.</b> Le badge <span class="badge verified">✓ Vérifié</span> s\'affiche sur ton profil.</p>';return;}
 if(d.status==='pending'){a.innerHTML='<p>⏳ <b>Demande envoyée</b> le '+fmtDate(d.submitted_at)+'. Approbation sous 24 h. Ton selfie reste privé et sera supprimé après la décision.</p>'
  +'<button id="verif-cancel">Annuler ma demande</button><p id="verif-msg"></p>';
  $('#verif-cancel').onclick=async()=>{await api('/api/verification',{method:'DELETE'});loadVerification();};return;}
 a.innerHTML=(d.status==='rejected'?'<p class="err">❌ Ta dernière demande a été refusée (selfie pas assez clair ou visage différent de ta photo de profil). Réessaie avec un nouveau code :</p>':'')
  +'<p>Prouve que c\'est bien toi : écris ce code sur un papier, tiens-le à côté de ton visage et envoie un selfie clair.</p>'
  +'<p class="verif-code">'+esc(d.code)+'</p>'
  +(d.has_profile_photo?'':'<p class="err">⚠️ Ajoute d\'abord une photo de profil ci-dessous : on compare ton selfie avec elle.</p>')
  +'<form id="verif-form"><label class="upload-box">🤳 Choisir mon selfie de vérification'
  +'<input type="file" name="photo" accept="image/*" required></label>'
  +'<button class="gold">Envoyer pour vérification (gratuit)</button></form>'
  +'<p class="hint">Selfie privé : jamais affiché sur ton profil, vu seulement pour la vérification, supprimé après la décision.</p><p id="verif-msg"></p>';
 $('#verif-form').onsubmit=async e=>{e.preventDefault();$('#verif-msg').textContent='Envoi...';
  const r=await fetch('/api/verification',{method:'POST',body:new FormData(e.target)});
  const dd=await r.json().catch(()=>({}));
  if(r.ok)loadVerification();else $('#verif-msg').textContent=dd.error||'Erreur';};}
function renderGallery(photos){const g=$('#gallery');
 g.innerHTML=photos.length?photos.map(ph=>`<figure class="${ph.is_main?'main':''}">
  <img src="${esc(ph.url)}" alt=""><figcaption>
  <button data-main="${ph.id}">${ph.is_main?'⭐ Principale':'Principale'}</button>
  <button data-del="${ph.id}">Supprimer</button></figcaption></figure>`).join('')
 :'<p>Aucune photo encore. Ajoute ta première photo ci-dessous 👇</p>';
 g.querySelectorAll('[data-main]').forEach(b=>b.onclick=async()=>{
  const d=await api('/api/photos/'+b.dataset.main+'/main',{method:'PUT'});renderGallery(d.photos);
  $('#photo-msg').textContent='Photo principale changée.';});
 g.querySelectorAll('[data-del]').forEach(b=>b.onclick=async()=>{if(!confirm('Supprimer cette photo ?'))return;
  const d=await api('/api/photos/'+b.dataset.del,{method:'DELETE'});renderGallery(d.photos);});}
$('#profile-form').onsubmit=async e=>{e.preventDefault();const f=Object.fromEntries(new FormData(e.target));
 f.age=Number(f.age);try{await api('/api/profile',{method:'PUT',body:JSON.stringify(f)});
 $('#profile-msg').textContent='Profil enregistré.';}catch(err){$('#profile-msg').textContent=err.message;}};
$('#photo-form').onsubmit=async e=>{e.preventDefault();$('#photo-msg').textContent='Téléversement...';
 const r=await fetch('/api/photos',{method:'POST',body:new FormData(e.target)});
 const d=await r.json().catch(()=>({}));
 if(r.ok){renderGallery(d.photos);e.target.reset();$('#photo-msg').textContent='Photos ajoutées ✅';}
 else $('#photo-msg').textContent=d.error||'Erreur';};

if(new URLSearchParams(location.search).get('payment')==='success')
 alert('Paiement reçu ! Ton Premium s\'active dans quelques instants.');
api('/api/me').then(d=>{me=d.user;showApp();}).catch(()=>{});
