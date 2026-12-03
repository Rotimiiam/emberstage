import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

process.env.NODE_ENV='test'; process.env.DATABASE_URL=':memory:';
process.env.ENCRYPTION_SECRET='synthetic-account-integration-encryption';
process.env.AUTH_SECRET='synthetic-account-integration-signing-secret-at-least32';
process.env.APP_BASE_URL='https://account.example.com';
process.env.SES_FROM_EMAIL='sender@example.com'; process.env.AWS_EC2_METADATA_DISABLED='true';
for(const provider of ['GOOGLE','FACEBOOK','TWITCH']) {
  process.env[`AUTH_${provider}_CLIENT_ID`]=`${provider.toLowerCase()}-account-client`;
  process.env[`AUTH_${provider}_CLIENT_SECRET`]='synthetic-account-secret';
}
const {handleRequest}=await import('../src/server.js');
const {db,initDatabase}=await import('../src/db.js');
const {mailer}=await import('../src/ses-mailer.js');
initDatabase();
const nativeFetch=globalThis.fetch;
const {privateKey,publicKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...publicKey.export({format:'jwk'}),kid:'integration-key',alg:'RS256',use:'sig'};
let server,base,messages,nonce,identity,exchanges,claimsOverride;
const epoch=Date.now(); let clock=0;
test.before(async()=>{server=http.createServer(handleRequest);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));base=`http://127.0.0.1:${server.address().port}`;});
test.after(async()=>{globalThis.fetch=nativeFetch;await new Promise(resolve=>server.close(resolve));});
test.beforeEach(t=>{
  // Control real rate-limit windows rather than adding a production bypass.
  t.mock.timers.enable({apis:['Date'],now:epoch+(++clock)*70_000});
  db.exec('DELETE FROM users; DELETE FROM workspaces; DELETE FROM auth_verifications;');
  messages=[];exchanges=0;claimsOverride={};identity={subject:'immutable-google',email:'owner@gmail.com'};
  mailer.send=async message=>{messages.push(message);};
  globalThis.fetch=async(input,options)=>{
    const request=input instanceof Request?input:new Request(input,options);
    if(request.url.startsWith(base+'/'))return nativeFetch(input,options);
    if(request.url==='https://accounts.google.com/.well-known/openid-configuration')return Response.json({issuer:'https://accounts.google.com',jwks_uri:'https://www.googleapis.com/oauth2/v3/certs',id_token_signing_alg_values_supported:['RS256']});
    if(request.url==='https://www.googleapis.com/oauth2/v3/certs')return Response.json({keys:[jwk]});
    if(request.url==='https://oauth2.googleapis.com/token'){
      exchanges++;const body=new URLSearchParams(await request.text());
      assert.equal(body.get('client_id'),'google-account-client');assert.equal(body.get('client_secret'),'synthetic-account-secret');
      assert.ok(body.get('code_verifier'));assert.equal(body.get('grant_type'),'authorization_code');
      const parts=[{alg:'RS256',kid:'integration-key'}, {iss:'https://accounts.google.com',aud:'google-account-client',sub:identity.subject,
        email:identity.email,email_verified:true,name:'Synthetic',nonce,iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+3600,...claimsOverride}]
        .map(part=>Buffer.from(JSON.stringify(part)).toString('base64url'));
      return Response.json({id_token:parts.join('.')+'.'+crypto.sign('RSA-SHA256',Buffer.from(parts.join('.')),privateKey).toString('base64url'),
        access_token:'synthetic-never-store',refresh_token:'synthetic-never-store',token_type:'bearer',expires_in:3600});
    }
    throw new Error('UNEXPECTED_EXTERNAL_REQUEST');
  };
});
const cookiesOf=response=>response.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
async function request(path,body,cookie,csrf=true){
  const headers={Origin:process.env.APP_BASE_URL,...(cookie?{Cookie:cookie}:{}),...(body?{'Content-Type':'application/json'}:{})};
  if(body&&cookie&&csrf)headers['X-CSRF-Token']=/(?:^|; )_csrf=([^;]+)/.exec(cookie)?.[1]||'';
  return fetch(base+path,{method:body?'POST':'GET',redirect:'manual',headers,...(body?{body:JSON.stringify(body)}:{})});
}
async function start(intent='signup'){
  const response=await request(`/api/auth/google/start?intent=${intent}`);assert.equal(response.status,302);
  const url=new URL(response.headers.get('location'));nonce=url.searchParams.get('nonce');assert.ok(nonce);
  assert.equal(url.searchParams.get('redirect_uri'),'https://account.example.com/api/auth/callback/google');
  assert.equal(url.searchParams.get('code_challenge_method'),'S256');
  return {state:url.searchParams.get('state'),cookies:cookiesOf(response)};
}
const callback=(flow,cookie=flow.cookies,extra='')=>request(`/api/auth/callback/google?code=synthetic-code&state=${encodeURIComponent(flow.state)}${extra}`,undefined,cookie);
const me=cookie=>request('/api/auth/me',undefined,cookie);

test('live-router Google signup creates its own owner account/workspace; later provider login returns same identity',async()=>{
  const result=await callback(await start());assert.equal(result.headers.get('location'),'/app');
  const cookie=cookiesOf(result),user=(await(await me(cookie)).json()).user;
  assert.equal(user.emailVerified,true);assert.equal(user.emailVerificationRequired,false);
  assert.equal(db.queryOne('SELECT has_password FROM users').has_password,0);
  assert.equal(db.queryOne('SELECT password_hash FROM users').password_hash,'');
  assert.equal(db.queryOne('SELECT role FROM memberships').role,'owner');
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM workspaces').n,1);assert.equal(messages.length,0);
  assert.equal((await request('/api/workspaces',undefined,cookie)).status,200);
  const again=await callback(await start('signin'));
  assert.equal((await(await me(cookiesOf(again))).json()).user.id,user.id);
  identity.email='changed@gmail.com';
  const changed=await callback(await start('signin'));
  const stored=(await(await me(cookiesOf(changed))).json()).user;
  assert.equal(stored.id,user.id); assert.equal(stored.email,user.email);
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n,1);
  assert.ok(db.queryAll('SELECT * FROM auth_accounts').every(row=>row.access_token===null&&row.refresh_token===null&&row.id_token===null));
  assert.equal((await request('/api/auth/login',{email:user.email,password:'not-a-password'})).status,401);
});
test('Google non-authoritative address retains SES confirmation, CSRF, user binding and provider-only re-entry',async()=>{
  identity.email='pending@example.com';const result=await callback(await start());assert.equal(result.headers.get('location'),'/app');
  const cookie=cookiesOf(result),user=(await(await me(cookie)).json()).user;
  assert.equal(user.emailVerificationRequired,true);assert.equal(messages.length,1);
  const token=new URL(messages[0].link).hash.slice('#verify-email='.length);
  const workspace=db.queryOne('SELECT id FROM workspaces').id;
  for(const [path,body]of[['/api/workspaces',undefined],[`/api/workspaces/${workspace}/devices`,undefined],
    [`/api/workspaces/${workspace}/billing/checkout`,{}],['/api/auth/google/link/start',{}]]){
    const denied=await request(path,body,cookie);assert.equal(denied.status,403,path);assert.equal((await denied.json()).error,'EMAIL_VERIFICATION_REQUIRED');
  }
  assert.equal((await request('/api/auth/verify-email',undefined,cookie)).status,404);
  assert.equal((await request('/api/auth/verify-email',{token},cookie,false)).status,403);
  assert.equal((await request('/api/auth/verify-email',{token},cookie)).status,200);
  assert.equal((await me(cookie)).status,401);
  const again=await callback(await start('signin'));assert.equal((await(await me(cookiesOf(again))).json()).user.id,user.id);
  assert.equal((await(await me(cookiesOf(again))).json()).user.emailVerified,true);
});
test('unknown sign-in does not create an account; same-email signup never merges identities',async()=>{
  const denied=await callback(await start('signin'));assert.notEqual(denied.headers.get('location'),'/app');
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n,0);
  await callback(await start());identity.subject='different-google-subject';
  const collision=await callback(await start());assert.notEqual(collision.headers.get('location'),'/app');
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n,1);
  assert.equal(db.queryOne("SELECT COUNT(*) AS n FROM auth_accounts WHERE provider_id='google'").n,1);
});
test('state is browser-bound, consumed once, and concurrent callbacks cannot create duplicate users',async()=>{
  const flow=await start();assert.notEqual((await callback(flow,'')).headers.get('location'),'/app');assert.equal(exchanges,0);
  const results=await Promise.all([callback(flow),callback(flow)]);
  assert.equal(results.filter(r=>r.headers.get('location')==='/app').length,1);
  assert.equal(exchanges,1,'framework state must be consumed before a second token exchange');
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n,1);
  assert.notEqual((await callback(flow)).headers.get('location'),'/app');
});
test('provider failures and invalid signed claims cannot persist users or expose vendor errors',async()=>{
  claimsOverride={aud:'other-client'};const response=await callback(await start());
  assert.equal(response.headers.get('location'),'/app?error=AUTH_PROVIDER_FAILED');
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n,0);
  assert.ok(!response.headers.get('location').includes('synthetic-never-store'));
});
test('public config never exposes credentials; unused legacy/default library routes remain closed',async()=>{
  const navigation=await fetch(base+'/api/auth/google/start',{redirect:'manual',headers:{'sec-fetch-site':'same-origin'}});
  assert.equal(navigation.status,302,'same-origin navigation needs no external Origin header');
  for(const headers of [{'sec-fetch-site':'cross-site'},{Origin:'https://attacker.invalid'}]) {
    assert.equal((await fetch(base+'/api/auth/google/start',{redirect:'manual',headers})).status,403);
  }
  const response=await request('/api/auth/config'),config=await response.json();assert.equal(response.headers.get('cache-control'),'no-store');
  for(const provider of ['google','facebook'])assert.deepEqual(config[provider],{enabled:true,startUrl:`/api/auth/${provider}/start`,signupUrl:`/api/auth/${provider}/start?intent=signup`});
  assert.equal(config.twitch, undefined);
  assert.equal((await request('/api/auth/twitch/start')).status, 404);
  assert.ok(!JSON.stringify(config).includes('synthetic-account-secret'));assert.equal(config.auth0.enabled,false);
  for(const path of ['/api/auth/auth0/start','/api/auth/auth0/callback','/api/auth/get-access-token','/api/auth/refresh-token','/api/auth/sign-up/email'])assert.equal((await request(path)).status,404,path);
  assert.equal((await me('session_id='+'a'.repeat(64))).status,401);
});
