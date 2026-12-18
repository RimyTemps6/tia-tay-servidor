'use strict';

const http = require('node:http');
const {getAuth} = require('firebase-admin/auth');
const functions = require('./index');
const portal = new URL(process.env.TIA_PORTAL_URL || 'https://tia-tay-cumunica.web.app').origin;
const names = new Set([
  'account','createGift','listGifts','revokeGift','redeemGift','verifyPlay','cloudBoard','deleteTiaAccount',
  'completeDeviceLogin','exchangeDeviceLogin',
]);
const statusFor = {
  'invalid-argument':400,'failed-precondition':400,'unauthenticated':401,
  'permission-denied':403,'not-found':404,'already-exists':409,'aborted':409,
  'resource-exhausted':429,'unavailable':503,'deadline-exceeded':504,
};
function respond(res, status, object) {
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(object));
}
function fail(res, code, message) {
  respond(res,statusFor[code]||500,{error:{status:code.replaceAll('-','_').toUpperCase(),message}});
}
async function readBody(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 3_000_000) throw Object.assign(new Error('Pedido grande demais.'),{code:'invalid-argument'});
    parts.push(part);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw Object.assign(new Error('Pedido inválido.'),{code:'invalid-argument'}); }
  if (!body || typeof body.data !== 'object' || body.data === null || Array.isArray(body.data)) {
    throw Object.assign(new Error('Pedido inválido.'),{code:'invalid-argument'});
  }
  return body.data;
}
async function authorize(req) {
  const token = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9._-]+)$/)?.[1];
  if (!token || token.length > 10000) throw Object.assign(new Error('Entre com sua conta primeiro.'),{code:'unauthenticated'});
  try {
    const decoded = await getAuth().verifyIdToken(token,true);
    return {uid:decoded.uid,token:decoded};
  } catch {
    throw Object.assign(new Error('Sua sessão terminou. Entre novamente.'),{code:'unauthenticated'});
  }
}
const server = http.createServer(async (req,res)=>{
  if (req.headers.origin) {
    if (req.headers.origin !== portal) return fail(res,'permission-denied','Origem não autorizada.');
    res.setHeader('Access-Control-Allow-Origin',portal);
    res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');
    res.setHeader('Vary','Origin');
  }
  if (req.url==='/health' && req.method==='GET') return respond(res,200,{ok:true});
  const name = req.url.match(/^\/([A-Za-z]+)$/)?.[1];
  if (!names.has(name)) return fail(res,'not-found','Endereço não encontrado.');
  if (req.method==='OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.method!=='POST') { res.setHeader('Allow','POST, OPTIONS'); return respond(res,405,{error:{status:'INVALID_ARGUMENT',message:'Método inválido.'}}); }
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')) return fail(res,'invalid-argument','Envie JSON.');
  if (+req.headers['content-length']>3_000_000) return fail(res,'invalid-argument','Pedido grande demais.');
  try {
    const auth = name==='exchangeDeviceLogin' ? null : await authorize(req);
    const data = await readBody(req);
    const result = await functions[name].run({data,auth});
    respond(res,200,{result});
  } catch (error) {
    if (statusFor[error.code]) return fail(res,error.code,error.message);
    console.error('Operação falhou:',name,error.code || error.name);
    fail(res,'internal','O servidor não conseguiu concluir. Tente novamente.');
  }
});
server.requestTimeout=95000;
if (!process.env.FIREBASE_AUTH_EMULATOR_HOST && (!process.env.TIA_OWNER_UID || !process.env.GOOGLE_APPLICATION_CREDENTIALS || !process.env.GOOGLE_CLOUD_PROJECT)) {
  throw new Error('Configure TIA_OWNER_UID, GOOGLE_APPLICATION_CREDENTIALS e GOOGLE_CLOUD_PROJECT.');
}
server.listen(Number(process.env.PORT||10000),'0.0.0.0');
