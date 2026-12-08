import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { moderatePublicComment } from '../api/_lib/public-moderation.js';

const source = readFileSync(new URL('../api/public/interactions.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '').replace('export default async function handler', 'async function handler');
const user = { id:'11111111-1111-4111-8111-111111111111', email:'confirmed@example.com', email_confirmed_at:'2026-12-08' };
const ventId = '22222222-2222-4222-8222-222222222222';
const commentId = '33333333-3333-4333-8333-333333333333';
function setup({ authenticated=true, owned=false, moderation='held', commentRows=[] }={}) {
  const calls=[];
  const db={ async query(sql,args) {
    calls.push({sql,args});
    if (sql.includes('FROM conversations WHERE')) return { rows:[{id:ventId,merchant_id:ventId}] };
    if (sql.includes('FROM merchants WHERE')) return { rows: owned ? [{id:ventId}] : [] };
    if (sql.includes('FROM public_vent_comments WHERE id=')) return { rows:[{id:commentId,user_id:'44444444-4444-4444-8444-444444444444'}] };
    if (sql.includes('FROM public_vent_comments pc')) return { rows:commentRows };
    if (sql.includes('count(*)::int AS count')) return { rows:[{count:0}] };
    return { rows:[] };
  }};
  const handler=new Function('getDb','authenticatedBusinessUser','moderatePublicComment',source+';return handler;')(
    ()=>db,async()=>authenticated?user:null,async()=>moderation);
  const response={ statusCode:200,setHeader(){},status(code){this.statusCode=code;return this;},json(data){this.data=data;return this;},end(){return this;} };
  const post=async body=>{response.statusCode=200;await handler({method:'POST',headers:{authorization:'Bearer test'},body:{ventId,...body}},response);return response;};
  return {calls,post,response,handler};
}

test('unverified visitors cannot like, comment or report',async()=>{
  const {post,calls}=setup({authenticated:false});
  for(const action of ['like','comment','report']) {
    const res=await post({action,body:'A valid comment',commentId,reason:'spam'});
    assert.equal(res.statusCode,401);
  }
  assert.equal(calls.filter(c=>/INSERT INTO public_vent/.test(c.sql)).length,0);
});

test('likes use one row per verified user and vent; only owners can respond as a business',async()=>{
  const {post,calls}=setup();
  assert.equal((await post({action:'like'})).statusCode,200);
  assert.match(calls.find(c=>c.sql.startsWith('INSERT INTO public_vent_likes')).sql,/ON CONFLICT DO NOTHING/);
  assert.equal((await post({action:'reply',body:'We can help with this.'})).statusCode,403);
  assert.equal(calls.some(c=>c.sql.startsWith('INSERT INTO public_vent_comments')),false);
});

test('comments are held when moderation cannot approve them; reports never publish private content',async()=>{
  const {post,calls}=setup({owned:true});
  const result=await post({action:'reply',body:'Please contact our manager.'});
  assert.equal(result.statusCode,201);
  assert.equal(result.data.status,'held');
  assert.equal(calls.find(c=>c.sql.startsWith('INSERT INTO public_vent_comments')).args.at(-1),'held');
  assert.equal((await post({action:'report',commentId,reason:'personal_info'})).statusCode,200);
  assert.match(calls.find(c=>c.sql.startsWith('UPDATE public_vent_comments')).sql,/count\(\*\).*>=3/);
});

test('public discussion response uses an explicit allowlist even if database rows contain private fields',async()=>{
  const {handler,response}=setup({commentRows:[{id:commentId,parent_id:null,body:'Service was slow.',created_at:'2026-12-08',business_name:null,phone:'+15595550100',email:'secret@example.com'}]});
  await handler({method:'GET',query:{ventId},headers:{}},response);
  assert.equal(response.statusCode,200);
  assert.equal(response.data.comments[0].author,'Community member');
  assert.equal(JSON.stringify(response.data).includes('secret@example.com'),false);
  assert.equal(JSON.stringify(response.data).includes('5550100'),false);
});

test('moderation screens contact details locally and holds flags or provider failures',async()=>{
  assert.equal(await moderatePublicComment('Call 559-555-0123 for details',async()=>{throw Error('must not call');}),'held');
  const prior=process.env.OPENAI_API_KEY;
  try {
    delete process.env.OPENAI_API_KEY;
    assert.equal(await moderatePublicComment('I agree with this complaint.'),'visible');
    process.env.OPENAI_API_KEY='test-secret';
    assert.equal(await moderatePublicComment('A polite reply',async()=>({ok:true,json:async()=>({results:[{flagged:false}]})})),'visible');
    assert.equal(await moderatePublicComment('A concerning reply',async()=>({ok:true,json:async()=>({results:[{flagged:true}]})})),'held');
    assert.equal(await moderatePublicComment('Any reply',async()=>{throw Error('provider outage');}),'held');
  } finally {
    if(prior===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=prior;
  }
});
