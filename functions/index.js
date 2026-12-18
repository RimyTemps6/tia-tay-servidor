'use strict';
const {randomBytes,createHash}=require('node:crypto');
const {initializeApp,cert}=require('firebase-admin/app');
const {getAuth}=require('firebase-admin/auth');
const {getFirestore,Timestamp,FieldValue}=require('firebase-admin/firestore');
const {onCall,HttpsError}=require('firebase-functions/v2/https');
const {onMessagePublished}=require('firebase-functions/v2/pubsub');
const {defineString}=require('firebase-functions/params');
const {GoogleAuth}=require('google-auth-library');
const credentialsPath=process.env.GOOGLE_APPLICATION_CREDENTIALS;
if (credentialsPath && !process.env.FIREBASE_AUTH_EMULATOR_HOST) {
  initializeApp({credential:cert(credentialsPath)});
} else {
  initializeApp();
}

const db=getFirestore();
const ownerUid=defineString('TIA_OWNER_UID',{default:''});
const webOrigin=defineString('TIA_PORTAL_URL',{default:'https://tia-tay-cumunica.web.app'});
const pkg='app.falaazul';
const product='tia_tay_mensal';
const maxProfiles=10;
function planProfiles(id) {
  if (id==='mensal') return 1;
  const match=/^perfis-([1-9]|10)$/.exec(id||'');
  return match ? Number(match[1]) : 0;
}
const day=86400000;
const sha=s=>createHash('sha256').update(s).digest('hex');
const accounts=db.collection('tiaAccounts');
const grants=db.collection('tiaGifts');
const orders=db.collection('tiaPlayOrders');
const google=new GoogleAuth({scopes:['https://www.googleapis.com/auth/androidpublisher']});
const settings={region:'us-central1',maxInstances:10,timeoutSeconds:30};

function uidFor(req) {
  if (!req.auth?.uid || req.auth.token.email_verified!==true) {
    throw new HttpsError('unauthenticated','Entre com uma conta de e-mail verificada.');
  }
  return req.auth.uid;
}
function owner(uid) { return !!ownerUid.value() && uid===ownerUid.value(); }
async function access(uid, transaction=null) {
  const get=ref=>transaction ? transaction.get(ref) : ref.get();
  const now=Date.now();
  const root=owner(uid);
  if (root) return {owner:true,active:true,until:null,profiles:maxProfiles,playProfiles:0,profilePlans:true,serverTime:now};
  const [account,gifts]=await Promise.all([get(accounts.doc(uid)),get(grants.where('claimedBy','==',uid))]);
  const data=account.data();
  const playUntil=data?.playUntil?.toMillis()||0;
  const playProfiles=playUntil>now ? data.playProfiles||1 : 0;
  let giftProfiles=0, giftUntil=0, legacyUntil=0, hasLegacy=false;
  const ordered=gifts.docs.map(g=>g.data()).sort((a,b)=>(a.claimedAt?.toMillis()||0)-(b.claimedAt?.toMillis()||0));
  for (const gift of ordered) {
    if (!gift.accessUntil) {
      hasLegacy=true;
      if (!gift.revokedAt) legacyUntil=Math.max(legacyUntil,gift.claimedAt?.toMillis()||0)+gift.days*day;
      continue;
    }
    if (!gift.revokedAt && gift.accessUntil.toMillis()>now) {
      giftUntil=Math.max(giftUntil,gift.accessUntil.toMillis());
      giftProfiles=Math.max(giftProfiles,gift.profiles||1);
    }
  }
  if (!hasLegacy) legacyUntil=data?.giftUntil?.toMillis()||0;
  const profiles=Math.max(playProfiles,giftProfiles,legacyUntil>now?1:0);
  return {owner:false,active:profiles>0,profiles,playProfiles,profilePlans:true,until:Math.max(playUntil,giftUntil,legacyUntil),serverTime:now};
}
exports.account=onCall(settings,async req=>{
  const uid=uidFor(req);
  if (!owner(uid) && process.env.TIA_RECHECK_PLAY==='true') {
    const current=(await accounts.doc(uid).get()).data()?.playOrder;
    if (current) {
      const order=await orders.doc(current).get();
      const checked=order.get('checkedAt')?.toMillis()||0;
      const token=order.get('token');
      if (typeof token==='string' && checked+6*60*60*1000<Date.now()) {
        try { await applyPurchase(token,uid); }
        catch (error) {
          const code=error.response?.status;
          if (code===404 || code===410) {
            await db.runTransaction(async t=>{
              const account=accounts.doc(uid);
              const snapshot=await t.get(account);
              if (snapshot.get('playOrder')===current) {
                t.update(account,{playOrder:FieldValue.delete(),playUntil:Timestamp.fromMillis(0)});
                t.update(order.ref,{token:FieldValue.delete(),checkedAt:FieldValue.serverTimestamp()});
              }
            });
          }
        }
      }
    }
  }
  return access(uid);
});

function giftOwner(req) {
  const uid=uidFor(req);
  if (!owner(uid)) throw new HttpsError('permission-denied','Apenas a proprietária pode gerenciar presentes.');
  return uid;
}
function formatGift(doc) {
  const gift=doc.data(), now=Date.now();
  const until=gift.accessUntil?.toMillis() || (gift.claimedAt ? gift.claimedAt.toMillis()+gift.days*day : 0);
  const deadline=gift.expiresAt.toMillis();
  return {id:doc.id,days:gift.days,profiles:gift.profiles||1,expiresAt:deadline,accessUntil:until,
    status:gift.revokedAt?'revogado':gift.claimedBy?(until>now?'resgatado':'expirado'):(deadline>now?'ativo':'expirado')};
}
exports.createGift=onCall(settings,async req=>{
  const uid=giftOwner(req);
  const {days,profiles=1,redeemDays=30}=req.data||{};
  if (![7,30,90,180,365].includes(days) || !Number.isInteger(profiles) || profiles<1 || profiles>maxProfiles ||
      ![1,7,30,90].includes(redeemDays)) throw new HttpsError('invalid-argument','Confira a quantidade e os prazos do presente.');
  const token=randomBytes(32).toString('base64url'), ref=grants.doc(sha(token));
  const url=new URL('/#presente='+token,process.env.TIA_PORTAL_URL || webOrigin.value() || 'https://tia-tay-cumunica.web.app').href;
  await ref.create({days,profiles,createdBy:uid,createdAt:FieldValue.serverTimestamp(),expiresAt:Timestamp.fromMillis(Date.now()+redeemDays*day)});
  return {...formatGift(await ref.get()),url,validDays:days};
});
exports.listGifts=onCall(settings,async req=>{
  const uid=giftOwner(req);
  const gifts=await grants.where('createdBy','==',uid).get();
  return {items:gifts.docs.map(formatGift).sort((a,b)=>b.expiresAt-a.expiresAt).slice(0,100)};
});
exports.revokeGift=onCall(settings,async req=>{
  const uid=giftOwner(req), id=req.data?.id;
  if (!/^[a-f0-9]{64}$/.test(id||'')) throw new HttpsError('invalid-argument','Presente inválido.');
  const ref=grants.doc(id);
  await db.runTransaction(async t=>{
    const snapshot=await t.get(ref);
    if (snapshot.get('createdBy')!==uid) throw new HttpsError('not-found','Presente não encontrado.');
    if (!snapshot.get('revokedAt')) t.update(ref,{revokedAt:FieldValue.serverTimestamp()});
  });
  return formatGift(await ref.get());
});
exports.redeemGift=onCall(settings,async req=>{
  const uid=uidFor(req);
  const token=String(req.data?.token||'');
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new HttpsError('invalid-argument','Link de presente inválido.');
  const grant=grants.doc(sha(token));
  await db.runTransaction(async t=>{
    const value=(await t.get(grant)).data();
    if (!value || value.revokedAt) throw new HttpsError('failed-precondition','Presente indisponível ou revogado.');
    if (value.claimedBy===uid) return;
    if (value.claimedBy || value.expiresAt.toMillis()<=Date.now()) {
      throw new HttpsError('failed-precondition','Presente indisponível ou vencido.');
    }
    t.update(grant,{claimedBy:uid,claimedAt:FieldValue.serverTimestamp(),accessUntil:Timestamp.fromMillis(Date.now()+value.days*day)});
  });
  return access(uid);
});

async function play(token, acknowledge=false) {
  const client=await google.getClient();
  const base='https://androidpublisher.googleapis.com/androidpublisher/v3/applications/'+pkg;
  if (!acknowledge) return (await client.request({url:base+'/purchases/subscriptionsv2/tokens/'+encodeURIComponent(token)})).data;
  await client.request({method:'POST',url:base+'/purchases/subscriptions/'+product+'/tokens/'+encodeURIComponent(token)+':acknowledge',data:{}});
}
async function applyPurchase(token, uid, claim=false) {
  const ref=orders.doc(sha(token));
  const purchase=await play(token);
  const item=purchase.lineItems?.find(it=>it.productId===product&&planProfiles(it.offerDetails?.basePlanId));
  if (!item || purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId!==sha(uid)) {
    throw new HttpsError('permission-denied','Esta compra não corresponde a esta conta.');
  }
  const expiration=Date.parse(item.expiryTime)||0;
  const entitled=['SUBSCRIPTION_STATE_ACTIVE','SUBSCRIPTION_STATE_IN_GRACE_PERIOD','SUBSCRIPTION_STATE_CANCELED']
    .includes(purchase.subscriptionState) && expiration>Date.now();
  if (claim && !entitled) throw new HttpsError('failed-precondition','A compra ainda não está ativa.');
  const acct=accounts.doc(uid);
  await db.runTransaction(async t=>{
    const [order, account]=await t.getAll(ref,acct);
    if (order.exists && order.get('uid')!==uid) throw new HttpsError('permission-denied','Compra já vinculada.');
    const current=account.get('playOrder');
    if (!claim && current!==ref.id) return;
    if (claim && current && current!==ref.id) {
      const prior=account.get('playUntil')?.toMillis()||0;
      const replacesCurrent=purchase.linkedPurchaseToken && sha(purchase.linkedPurchaseToken)===current;
      if (!replacesCurrent && (prior>Date.now() || order.exists)) {
        throw new HttpsError('failed-precondition','Esta compra já foi substituída ou existe outra assinatura ativa.');
      }
      if (replacesCurrent) t.set(orders.doc(current),{token:FieldValue.delete(),superseded:true},{merge:true});
    }
    t.set(ref,{uid,checkedAt:FieldValue.serverTimestamp(),
      ...(process.env.TIA_RECHECK_PLAY==='true'?{token}:{})},{merge:true});
    t.set(acct,{playOrder:ref.id,playProfiles:entitled?planProfiles(item.offerDetails.basePlanId):0,playUntil:Timestamp.fromMillis(entitled?expiration:0)},{merge:true});
  });
  if (entitled && purchase.acknowledgementState==='ACKNOWLEDGEMENT_STATE_PENDING') {
    try { await play(token,true); }
    catch (error) {
      const state=await play(token);
      if (state.acknowledgementState!=='ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED') throw error;
    }
  }
  return access(uid);
}
exports.verifyPlay=onCall(settings,async req=>{
  const uid=uidFor(req), token=req.data?.token;
  if (typeof token!=='string'||token.length<8||token.length>4096) throw new HttpsError('invalid-argument','Compra inválida.');
  return applyPurchase(token,uid,true);
});
exports.playUpdates=onMessagePublished({...settings,topic:'tia-tay-play',retry:true},async event=>{
  const data=event.data.message.json;
  if (data.packageName!==pkg) return;
  const token=data.subscriptionNotification?.purchaseToken||data.voidedPurchaseNotification?.purchaseToken;
  if (typeof token!=='string'||token.length>4096) return;
  const order=await orders.doc(sha(token)).get();
  if (order.exists) await applyPurchase(token,order.get('uid'));
});

exports.cloudBoard=onCall(settings,async req=>{
  const uid=uidFor(req), body=req.data||{};
  const root=db.collection('tiaBoards').doc(uid), boards=root.collection('profiles');
  const profileId=body.profileId;
  if (profileId!==undefined && !/^[A-Za-z0-9_-]{22}$/.test(profileId)) throw new HttpsError('invalid-argument','Perfil inválido.');
  const write=Object.hasOwn(body,'board');
  if (write) {
    if (typeof body.board!=='string'||Buffer.byteLength(body.board,'utf8')>850000) throw new HttpsError('invalid-argument','Prancha muito grande para sincronizar.');
    let decoded;
    try { decoded=JSON.parse(body.board); } catch { throw new HttpsError('invalid-argument','Prancha inválida.'); }
    if (!Array.isArray(decoded?.pastas)||!decoded.pastas.length) throw new HttpsError('invalid-argument','Prancha inválida.');
  }
  return db.runTransaction(async t=>{
    const entitlement=await access(uid,t);
    if (!entitlement.active) throw new HttpsError('permission-denied','Sua conta precisa de acesso ativo.');
    const rootSnap=await t.get(root);
    const slots=rootSnap.get('profileSlots')||[];
    if (body.list===true) {
      const labels=rootSnap.get('profileNames')||{};
      return {profiles:slots.slice(0,entitlement.profiles).map(id=>({id,name:labels[id]||'Prancha'}))};
    }
    const index=slots.indexOf(profileId);
    if (index>=entitlement.profiles) throw new HttpsError('permission-denied','Este perfil está acima do limite do plano atual.');
    const ref=profileId ? boards.doc(profileId) : root;
    const saved=profileId ? await t.get(ref) : rootSnap;
    const legado=Boolean(profileId && !saved.exists && slots.length===0 && rootSnap.get('rev'));
    const atual=legado?rootSnap:saved;
    if (!write) return {rev:atual.get('rev')||null,board:atual.get('board')||null,legacy:legado};
    if (profileId && index<0 && slots.length>=entitlement.profiles) throw new HttpsError('permission-denied','Você atingiu o limite de perfis na nuvem.');
    if (!profileId && slots.length) throw new HttpsError('failed-precondition','Atualize o Tia Tay para editar este perfil na nuvem.');
    if ((atual.get('rev')||null)!==(body.rev||null)) throw new HttpsError('aborted','A cópia online mudou. Abra a cópia atual antes de publicar outra.');
    const rev=randomBytes(16).toString('base64url');
    t.set(ref,{board:body.board,rev},{merge:true});
    if (profileId) {
      const name=typeof body.name==='string' ? body.name.trim().slice(0,48) : '';
      const names={...rootSnap.get('profileNames'),[profileId]:name||'Prancha'};
      t.set(root,{profileSlots:index<0?[...slots,profileId]:slots,profileNames:names},{merge:true});
    }
    if (legado) t.update(root,{board:FieldValue.delete(),rev:FieldValue.delete()});
    return {rev};
  });
});

exports.deleteTiaAccount=onCall(settings,async req=>{
  const uid=uidFor(req);
  if (owner(uid)) throw new HttpsError('permission-denied','Transfira a titularidade antes de excluir a conta proprietária.');
  const now=Math.floor(Date.now()/1000);
  if (now-(req.auth.token.auth_time||0)>300) throw new HttpsError('failed-precondition','Entre novamente antes de excluir.');
  await getAuth().updateUser(uid,{disabled:true});
  await getAuth().revokeRefreshTokens(uid);
  const account=accounts.doc(uid);
  const receipt=(await account.get()).get('playOrder');
  const batch=db.batch();
  if (receipt) batch.set(orders.doc(receipt),{token:FieldValue.delete()},{merge:true});
  batch.delete(account);
  await db.recursiveDelete(db.collection('tiaBoards').doc(uid));
  await batch.commit();
  await getAuth().deleteUser(uid);
  return {deleted:true};
});

const authLinks=db.collection('tiaAuthLinks');
exports.completeDeviceLogin=onCall(settings,async req=>{
  const uid=uidFor(req), challenge=String(req.data?.challenge||'');
  if (!/^[a-f0-9]{64}$/.test(challenge)) throw new HttpsError('invalid-argument','Código de conexão inválido.');
  const ref=authLinks.doc(challenge);
  try {
    await ref.create({uid,expiresAt:Timestamp.fromMillis(Date.now()+5*60000)});
  } catch (error) {
    if (error.code!==6) throw error;
    throw new HttpsError('already-exists','Esta conexão já foi confirmada.');
  }
  return {ok:true};
});
exports.exchangeDeviceLogin=onCall(settings,async req=>{
  const secret=String(req.data?.secret||'');
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new HttpsError('invalid-argument','Código inválido.');
  const ref=authLinks.doc(sha(secret));
  const pending=await ref.get();
  if (!pending.exists || pending.get('used') || pending.get('expiresAt').toMillis()<=Date.now()) {
    return {token:null};
  }
  const uid=pending.get('uid');
  const token=await getAuth().createCustomToken(uid);
  const consumed=await db.runTransaction(async t=>{
    const snap=await t.get(ref);
    if (!snap.exists || snap.get('used') || snap.get('uid')!==uid || snap.get('expiresAt').toMillis()<=Date.now()) return false;
    t.update(ref,{used:true});
    return true;
  });
  return {token:consumed?token:null};
});
