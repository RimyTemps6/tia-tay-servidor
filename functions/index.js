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
const plan='mensal';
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
function expiry(record) {
  return Math.max(record?.giftUntil?.toMillis()||0,record?.playUntil?.toMillis()||0);
}
async function access(uid) {
  const root=owner(uid);
  const data=(await accounts.doc(uid).get()).data();
  return {owner:root,active:root||expiry(data)>Date.now(),until:root?null:expiry(data),serverTime:Date.now()};
}
async function requireAccess(uid) {
  if (!(await access(uid)).active) throw new HttpsError('permission-denied','Sua conta precisa de acesso ativo.');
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

exports.createGift=onCall(settings,async req=>{
  const uid=uidFor(req);
  if (!owner(uid)) throw new HttpsError('permission-denied','Apenas a proprietária pode gerar presentes.');
  const days=req.data?.days;
  if (![30,90,365].includes(days)) throw new HttpsError('invalid-argument','Escolha 30, 90 ou 365 dias.');
  const token=randomBytes(32).toString('base64url');
  await grants.doc(sha(token)).create({days,createdBy:uid,expiresAt:Timestamp.fromMillis(Date.now()+30*day)});
  return {url:new URL('/#presente='+token,(process.env.TIA_PORTAL_URL || webOrigin.value() || "https://tia-tay-cumunica.web.app")).href,validDays:days};
});
exports.redeemGift=onCall(settings,async req=>{
  const uid=uidFor(req);
  const token=String(req.data?.token||'');
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new HttpsError('invalid-argument','Link de presente inválido.');
  const grant=grants.doc(sha(token)), acct=accounts.doc(uid);
  await db.runTransaction(async t=>{
    const [g,a]=await t.getAll(grant,acct);
    const value=g.data();
    if (value?.claimedBy===uid) return;
    if (!value || value.claimedBy || value.expiresAt.toMillis()<=Date.now()) {
      throw new HttpsError('failed-precondition','Presente indisponível ou vencido.');
    }
    const from=Math.max(Date.now(),a.data()?.giftUntil?.toMillis()||0);
    t.update(grant,{claimedBy:uid,claimedAt:FieldValue.serverTimestamp()});
    t.set(acct,{giftUntil:Timestamp.fromMillis(from+value.days*day)},{merge:true});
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
  const item=purchase.lineItems?.find(it=>it.productId===product&&it.offerDetails?.basePlanId===plan);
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
    const prior=account.get('playUntil')?.toMillis()||0;
    if (claim && current && current!==ref.id && prior>expiration) return;
    t.set(ref,{uid,checkedAt:FieldValue.serverTimestamp(),
      ...(process.env.TIA_RECHECK_PLAY==='true'?{token}:{})},{merge:true});
    t.set(acct,{playOrder:ref.id,playUntil:Timestamp.fromMillis(entitled?expiration:0)},{merge:true});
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
  const uid=uidFor(req);
  await requireAccess(uid);
  const ref=db.collection('tiaBoards').doc(uid);
  const body=req.data||{};
  if (!Object.hasOwn(body,'board')) {
    const snap=await ref.get();
    return snap.exists?snap.data():{rev:null};
  }
  const board=body.board;
  if (typeof board!=='string'||Buffer.byteLength(board,'utf8')>850000) {
    throw new HttpsError('invalid-argument','Prancha muito grande para sincronizar. Reduza as fotos.');
  }
  let decoded;
  try { decoded=JSON.parse(board); } catch { throw new HttpsError('invalid-argument','Prancha inválida.'); }
  if (!Array.isArray(decoded?.pastas)||!decoded.pastas.length) throw new HttpsError('invalid-argument','Prancha inválida.');
  const rev=randomBytes(16).toString('base64url');
  await db.runTransaction(async t=>{
    const saved=await t.get(ref);
    if ((saved.get('rev')||null)!==(body.rev||null)) {
      throw new HttpsError('aborted','A cópia online mudou. Abra a cópia atual antes de publicar outra.');
    }
    t.set(ref,{board,rev});
  });
  return {rev};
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
  batch.delete(db.collection('tiaBoards').doc(uid));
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

