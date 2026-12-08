import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadDefinition} from '../receipts/contract.js';
import {decodeBatch} from '../receipts/decode.js';
import {emptyRegistry,stage} from '../receipts/registry.js';
import {reviewReport,storeReview,windowDays} from '../daybook/review.js';
import {storeView} from '../daybook/daily.js';
import {daybook} from '../release/service.js';

const spec = JSON.parse(await readFile(new URL('../scenarios/experiment.json',import.meta.url)));
const shops = JSON.parse(await readFile(new URL('../scenarios/shops.json',import.meta.url)));
const definition = loadDefinition(spec);
const [D1,D2,D3] = ['2026-12-04','2026-12-05','2026-12-06'];
const at = (day,stamp='09:00:00') => day+'T'+stamp+'+08:00';
const assign = (id,contact,group,experiment='exp-a',day=D1) =>
  ({id,at:at(day,'08:00:00'),type:'assigned',experiment,contact,group,revision:1});
const delivered = (id,contact,campaign='push-a',stamp='09:00:00') =>
  ({id,at:at(D1,stamp),type:'delivered',campaign,contact,revision:1});
const sale = (id,amount,contact,day=D1,stamp='10:00:00') =>
  ({id,at:at(day,stamp),type:'sale',amount,sku:'bread',channel:'card',revision:1,
    ...(contact ? {contact} : {})});
const refund = (id,amount,origin,day=D2,stamp='12:00:00') =>
  ({id,at:at(day,stamp),type:'refund',amount,sale:origin,revision:1});
const bucket = (id,day=D1) =>
  ({id,at:at(day),type:'bucket',zone:'front',passers:50,entries:10,revision:1});
const batch = (batch,store,source,day,events=[],seal=true) => ({batch,store,source,day,events,seal});
const data = (...batches) => batches.reduce((state,input) => stage(definition,state,input).state,emptyRegistry());
const experiment = id => definition.experiments.get(id);

async function folder(t) {
  const path = await mkdtemp(join(tmpdir(),'review-test-'));
  t.after(() => rm(path,{recursive:true,force:true}));
  return path;
}

test('实验口径校验，未登记实验的口径哈希保持不变',() => {
  assert.equal(definition.experiments.get('exp-a').minControl,2);
  assert.equal(definition.normalized.experiments.length,2);
  const bad = [
    {list:[{id:'x',campaign:'missing',first:D1,last:D2,basis:'b',minControl:1}]},
    {list:[{id:'x',campaign:'push-a',first:D2,last:D1,basis:'b',minControl:1}]},
    {list:[{id:'x',campaign:'push-a',first:D1,last:'2027-01-15',basis:'b',minControl:1}]},
    {list:[{id:'x',campaign:'push-a',first:D1,last:D2,basis:'b',minControl:0}]},
    {list:[{id:'x',campaign:'push-a',first:D1,last:D2,basis:'Bad Basis',minControl:1}]},
    {list:[{id:'exp-a',campaign:'push-a',first:D1,last:D2,basis:'b',minControl:1}]},
  ];
  for (const {list} of bad) {
    assert.throws(() => loadDefinition({...spec,experiments:[...spec.experiments,...list]}),{code:'INPUT'});
  }
  assert.throws(() => loadDefinition({...spec,experiments:{}}),{code:'INPUT'});
  const plain = loadDefinition(shops);
  assert.equal(plain.experiments.size,0);
  assert.equal(plain.normalized.experiments,undefined);
  assert.equal(loadDefinition({...shops,experiments:[]}).hash,plain.hash);
});

test('分组事件与会员编号销售按来源解码并拒绝越界记录',() => {
  const ok = decodeBatch(definition,batch('b','alpha','experiment',D1,[assign('g1','c1','treat')]));
  assert.equal(ok.events[0].group,'treat');
  assert.throws(() => decodeBatch(definition,batch('b','alpha','experiment',D1,[assign('g1','c1','vip')])),{code:'INPUT'});
  assert.throws(() => decodeBatch(definition,batch('b','alpha','experiment',D1,[assign('g1','c1','treat','missing')])),{code:'INPUT'});
  assert.throws(() => decodeBatch(definition,batch('b','alpha','experiment','2026-12-07',[assign('g1','c1','treat','exp-a','2026-12-07')])),{code:'INPUT'});
  assert.throws(() => decodeBatch(definition,batch('b','alpha','experiment',D1,[delivered('m1','c1')])),{code:'INPUT'});
  assert.throws(() => decodeBatch(definition,batch('b','alpha','marketing',D1,[assign('g1','c1','treat')])),{code:'INPUT'});
  const withContact = decodeBatch(definition,batch('b','alpha','pos',D1,[sale('s1',100,'c1')]));
  assert.equal(withContact.events[0].contact,'c1');
  const noContact = decodeBatch(definition,batch('b','alpha','pos',D1,[sale('s2',100,null)]));
  assert.equal(noContact.events[0].contact,undefined);
  assert.throws(() => decodeBatch(definition,batch('b','alpha','pos',D1,[sale('s3',100,'Bad Contact!')])),{code:'INPUT'});
  assert.throws(() => decodeBatch(definition,batch('b','alpha','pos',D1,[{...refund('r1',50,'s1',D1),contact:'c1'}])),{code:'INPUT'});
  assert.deepEqual(windowDays(experiment('exp-a')),[D1,D2,D3]);
});

function alphaComplete() {
  return [
    batch('a-exp','alpha','experiment',D1,[
      assign('g1','a1','treat'),assign('g2','a2','treat'),assign('g3','a3','control'),assign('g4','a4','control'),
    ]),
    batch('a-exp-2','alpha','experiment',D2),
    batch('a-exp-3','alpha','experiment',D3),
    batch('a-mkt','alpha','marketing',D1,[delivered('m1','a1'),delivered('m2','a2','push-a','10:00:00')]),
    batch('a-mkt-2','alpha','marketing',D2),
    batch('a-mkt-3','alpha','marketing',D3),
    batch('a-pos','alpha','pos',D1,[
      sale('s1',5000,'a1'),sale('s2',3000,'a2'),sale('s3',1000,'a3'),sale('s0',700,null),
    ]),
    batch('a-pos-2','alpha','pos',D2,[sale('s4',800,'a4',D2)]),
    batch('a-pos-3','alpha','pos',D3,[refund('r1',1000,'s1',D3)]),
  ];
}

test('完整分组下分母、归属与净额可手工复算',() => {
  const registry = data(...alphaComplete());
  const review = storeReview(definition,registry,experiment('exp-a'),'alpha');
  assert.equal(review.status,'confirmed');
  assert.deepEqual(review.treat,{contacts:2,buyers:2,gross:8000,refunds:1000,net:7000});
  assert.deepEqual(review.control,{contacts:2,buyers:2,gross:1800,refunds:0,net:1800});
  assert.deepEqual(review.observed,{treatPerCapita:3500,controlPerCapita:900,liftPerCapita:2600,increment:5200});
  assert.equal(review.anomalies.length,0);
  assert.equal(review.inputs.length,9);
  assert.equal(review.withheld.length,0);
  const region = reviewReport(definition,registry,experiment('exp-a'),{kind:'region',id:'east'});
  assert.equal(region.status,'provisional');
  assert.deepEqual(region.reasons.map(row => row.code),['SOURCE_WITHHELD']);
  assert.equal(region.withheld.length,9);
  assert.equal(region.effect,null);
  assert.deepEqual(region.observed,{treatPerCapita:3500,controlPerCapita:900,liftPerCapita:2600,increment:5200});
});

test('重复触达、组间交叉与分组冲突只作异常观察，不进分母',() => {
  const registry = data(
    batch('g-exp','gamma','experiment',D1,[
      assign('g1','t1','treat','exp-b'),assign('g2','t2','treat','exp-b'),
      assign('g3','c1','control','exp-b'),assign('g4','c2','control','exp-b'),
      assign('g5','x1','treat','exp-b'),assign('g6','x1','control','exp-b'),
      assign('g7','x2','control','exp-b'),assign('g8','x2','control','exp-b'),
    ]),
    batch('g-exp-2','gamma','experiment',D2),
    batch('g-exp-3','gamma','experiment',D3),
    batch('g-mkt','gamma','marketing',D1,[
      delivered('d1','t1','push-b'),delivered('d2','t1','push-b','09:05:00'),
      delivered('d3','t2','push-b','09:10:00'),delivered('d4','c1','push-b','09:20:00'),
    ]),
    batch('g-mkt-2','gamma','marketing',D2),
    batch('g-mkt-3','gamma','marketing',D3),
    batch('g-pos','gamma','pos',D1,[
      sale('s1',4000,'t1'),sale('s2',2500,'t2'),sale('s3',1500,'c1'),sale('s4',600,'x1'),
    ]),
    batch('g-pos-2','gamma','pos',D2),
    batch('g-pos-3','gamma','pos',D3),
  );
  const review = storeReview(definition,registry,experiment('exp-b'),'gamma');
  assert.equal(review.status,'provisional');
  assert.deepEqual(review.treat,{contacts:1,buyers:1,gross:2500,refunds:0,net:2500});
  assert.deepEqual(review.control,{contacts:2,buyers:0,gross:0,refunds:0,net:0});
  assert.deepEqual(review.anomalies.map(row => [row.contact,row.code,row.net]),[
    ['c1','CROSS_TOUCH',1500],
    ['t1','DUPLICATE_TOUCH',4000],
    ['x1','GROUP_CONFLICT',600],
  ]);
  assert.deepEqual(review.reasons.map(row => row.code),['CONTROL_SHORT']);
  assert.equal(review.effect,null);
  assert.deepEqual(review.observed,{treatPerCapita:2500,controlPerCapita:0,liftPerCapita:2500,increment:2500});
});

test('有效消费只算观察期内的销售并减去其已核对退款',() => {
  const registry = data(
    batch('a-exp','alpha','experiment',D1,[
      assign('g1','a1','treat'),assign('g2','a2','control'),assign('g3','a3','control'),
    ]),
    batch('a-exp-2','alpha','experiment',D2),
    batch('a-exp-3','alpha','experiment',D3),
    batch('a-mkt','alpha','marketing',D1,[delivered('m1','a1')]),
    batch('a-mkt-2','alpha','marketing',D2),
    batch('a-mkt-3','alpha','marketing',D3),
    batch('a-pos','alpha','pos',D1,[sale('s1',5000,'a1'),sale('s2',2000,'a2')]),
    batch('a-pos-2','alpha','pos',D2),
    batch('a-pos-3','alpha','pos',D3),
    batch('a-pos-4','alpha','pos','2026-12-07',[refund('r1',1500,'s1','2026-12-07')]),
    batch('a-pos-5','alpha','pos','2026-12-08',[sale('s3',9000,'a1','2026-12-08')]),
  );
  const review = storeReview(definition,registry,experiment('exp-a'),'alpha');
  assert.equal(review.status,'confirmed');
  assert.deepEqual(review.treat,{contacts:1,buyers:1,gross:5000,refunds:1500,net:3500});
  assert.deepEqual(review.control,{contacts:2,buyers:1,gross:2000,refunds:0,net:2000});
});

test('未核对退款使净额暂不可确认，超额与错配退款不冲减',() => {
  const registry = data(
    batch('a-exp','alpha','experiment',D1,[
      assign('g1','a1','treat'),assign('g2','a2','control'),assign('g3','a3','control'),
    ]),
    batch('a-exp-2','alpha','experiment',D2),
    batch('a-exp-3','alpha','experiment',D3),
    batch('a-mkt','alpha','marketing',D1,[delivered('m1','a1')]),
    batch('a-mkt-2','alpha','marketing',D2),
    batch('a-mkt-3','alpha','marketing',D3),
    batch('a-pos','alpha','pos',D1,[
      sale('s1',5000,'a1'),sale('s2',2000,'a2'),
      refund('r1',600,'s1',D1,'11:00:00'),refund('r2',4900,'s1',D1,'11:30:00'),refund('r3',300,'missing',D1,'12:00:00'),
    ]),
    batch('a-pos-2','alpha','pos',D2),
    batch('a-pos-3','alpha','pos',D3),
  );
  const review = storeReview(definition,registry,experiment('exp-a'),'alpha');
  assert.equal(review.status,'provisional');
  assert.deepEqual(review.reasons.map(row => row.code),['TRADE_UNSETTLED']);
  assert.deepEqual(review.issues.map(row => row.code),['EXCESS_REFUND','UNMATCHED_REFUND']);
  assert.deepEqual(review.treat,{contacts:1,buyers:1,gross:5000,refunds:600,net:4400});
  assert.equal(review.effect,null);
});

test('经营日报口径不受实验来源与分组数据影响',() => {
  const daily = [
    batch('a-trf','alpha','traffic',D1,[bucket('b1')]),
    batch('a-mkt','alpha','marketing',D1,[delivered('m1','a1')]),
    batch('a-mkt-2','alpha','marketing',D2),
    batch('a-mkt-3','alpha','marketing',D3),
    batch('a-pos','alpha','pos',D1,[sale('s1',5000,'a1'),sale('s0',700,null)]),
    batch('a-pos-2','alpha','pos',D2),
    batch('a-pos-3','alpha','pos',D3),
  ];
  const withoutExperiment = storeView(definition,data(...daily),'alpha',D1);
  assert.equal(withoutExperiment.status,'closed');
  assert.equal(withoutExperiment.trade.gross,5700);
  assert.equal(withoutExperiment.campaigns.find(row => row.campaign==='push-a').delivered,1);
  const grouping = [
    batch('a-exp','alpha','experiment',D1,[assign('g1','a1','treat'),assign('g2','a2','control')]),
    batch('a-exp-2','alpha','experiment',D2),
    batch('a-exp-3','alpha','experiment',D3),
  ];
  const withExperiment = storeView(definition,data(...daily,...grouping),'alpha',D1);
  assert.deepEqual(withExperiment,withoutExperiment);
});

test('迟到资料到达后按同一观察截止发布新复盘，上次暂留依据可查',async t => {
  const path = await folder(t);
  const app = daybook(path,definition);
  const gammaOnly = [
    batch('g-exp','gamma','experiment',D1,[
      assign('g1','t1','treat','exp-b'),assign('g2','t2','treat','exp-b'),
      assign('g3','c1','control','exp-b'),assign('g4','c2','control','exp-b'),assign('g5','c3','control','exp-b'),
    ]),
    batch('g-exp-2','gamma','experiment',D2),
    batch('g-exp-3','gamma','experiment',D3),
    batch('g-mkt','gamma','marketing',D1,[delivered('d1','t2','push-b')]),
    batch('g-mkt-2','gamma','marketing',D2),
    batch('g-mkt-3','gamma','marketing',D3),
    batch('g-pos','gamma','pos',D1,[sale('s2',2500,'t2')]),
    batch('g-pos-2','gamma','pos',D2,[sale('s4',600,'c2',D2)]),
    batch('g-pos-3','gamma','pos',D3),
  ];
  await app.ingestBundle(gammaOnly);
  const west = {kind:'region',id:'west',experiment:'exp-b'};
  const pending = await app.review(west);
  assert.equal(pending.status,'provisional');
  assert.equal(pending.withheld.length,9);
  const first = await app.reviewPublish(west);
  assert.equal(first.number,1);
  assert.equal(first.report.status,'provisional');
  assert.equal(first.report.effect,null);
  const interim = await app.reviewHistory(west);
  assert.equal(interim.changed,false);
  assert.equal(interim.previousWithheld.length,9);
  const delta = [
    batch('d-exp','delta','experiment',D1,[
      assign('h1','d1','treat','exp-b'),assign('h2','d2','control','exp-b'),assign('h3','d3','control','exp-b'),
    ]),
    batch('d-exp-2','delta','experiment',D2),
    batch('d-exp-3','delta','experiment',D3),
    batch('d-mkt','delta','marketing',D1,[delivered('e1','d1','push-b','10:00:00')]),
    batch('d-mkt-2','delta','marketing',D2),
    batch('d-mkt-3','delta','marketing',D3),
    batch('d-pos','delta','pos',D1,[sale('t1',5000,'d1')]),
    batch('d-pos-2','delta','pos',D2,[sale('t2',900,'d2',D2)]),
    batch('d-pos-3','delta','pos',D3),
  ];
  await app.ingestBundle(delta);
  const second = await app.reviewPublish(west);
  assert.equal(second.number,2);
  assert.equal(second.previous,first.id);
  assert.equal(second.report.status,'confirmed');
  assert.deepEqual(second.report.effect,{treatPerCapita:2500,controlPerCapita:300,liftPerCapita:2200,increment:6600});
  assert.equal((await app.reviewPublish(west)).reused,true);
  const history = await app.reviewHistory(west);
  assert.deepEqual(history.editions.map(row => row.number),[2,1]);
  assert.equal(history.withheld.length,0);
  const old = await app.read(first.id);
  assert.equal(old.report.status,'provisional');
  assert.equal(old.report.withheld.length,9);
  const diff = await app.compare(first.id,second.id);
  assert.deepEqual(diff.status,{before:'provisional',after:'confirmed'});
  assert.equal(diff.withheld.resolved.length,9);
  assert.deepEqual(diff.control.find(row => row.metric==='contacts'),
    {metric:'contacts',before:3,after:5,delta:2});
  await assert.rejects(app.compare(second.id,first.id),{code:'COMPARISON_SCOPE'});
  await assert.rejects(app.review({kind:'store',id:'alpha',experiment:'missing'}),{code:'UNKNOWN_EXPERIMENT'});
  await assert.rejects(app.review({kind:'store',id:'missing',experiment:'exp-a'}),{code:'UNKNOWN_SCOPE'});
});

test('复盘版本与经营日报版本不能互相比较',async t => {
  const path = await folder(t);
  const app = daybook(path,definition);
  await app.ingestBundle([
    batch('a-trf','alpha','traffic',D1,[bucket('b1')]),
    batch('a-mkt','alpha','marketing',D1),
    batch('a-mkt-2','alpha','marketing',D2),
    batch('a-mkt-3','alpha','marketing',D3),
    batch('a-pos','alpha','pos',D1),
    batch('a-pos-2','alpha','pos',D2),
    batch('a-pos-3','alpha','pos',D3),
    batch('a-exp','alpha','experiment',D1,[assign('g1','a1','treat'),assign('g2','a2','control'),assign('g3','a3','control')]),
    batch('a-exp-2','alpha','experiment',D2),
    batch('a-exp-3','alpha','experiment',D3),
  ]);
  const daily = await app.publish({kind:'store',id:'alpha',day:D1});
  const review = await app.reviewPublish({kind:'store',id:'alpha',experiment:'exp-a'});
  assert.equal(review.report.status,'confirmed');
  await assert.rejects(app.compare(daily.id,review.id),{code:'COMPARISON_SCOPE'});
  await assert.rejects(app.compare(review.id,daily.id),{code:'COMPARISON_SCOPE'});
  const series = await app.series({kind:'store',id:'alpha',day:D1},D1);
  assert.equal(series.complete,true);
});
