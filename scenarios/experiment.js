import {strict as assert} from 'node:assert';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {loadDefinition} from '../receipts/contract.js';
import {decodePacket,packetText} from '../receipts/packet.js';
import {readBundle} from '../receipts/bundle.js';
import {daybook} from '../release/service.js';
import {exportEdition} from '../release/export.js';
import {plainReport} from '../release/text.js';

// 两组对照数据：exp-a（east 片区）分组与来源齐全；exp-b（west 片区）含重复触达、
// 组间交叉，且 delta 门店迟到。所有金额与人数都可按合成记录手工复算。
const D1 = '2026-12-04';
const D2 = '2026-12-05';
const D3 = '2026-12-06';
const at = (day,stamp) => day+'T'+stamp+'+08:00';
const assign = (id,experiment,contact,group,stamp='08:00:00') =>
  ({id,at:at(D1,stamp),type:'assigned',experiment,contact,group,revision:1});
const touch = (id,contact,campaign,stamp,type='delivered',extra={}) =>
  ({id,at:at(D1,stamp),type,campaign,contact,revision:1,...extra});
const sale = (id,amount,contact,day=D1,stamp='10:00:00') =>
  ({id,at:at(day,stamp),type:'sale',amount,sku:'bread',channel:'card',revision:1,
    ...(contact ? {contact} : {})});
const refund = (id,amount,origin,day=D3,stamp='09:30:00') =>
  ({id,at:at(day,stamp),type:'refund',amount,sale:origin,revision:1});
const bucket = (id,passers,entries) =>
  ({id,at:at(D1,'09:00:00'),type:'bucket',zone:'front',passers,entries,revision:1});
const batch = (batch,store,source,day,events=[],seal=true) => ({batch,store,source,day,events,seal});

// exp-a · alpha：处理 a1、a2，对照 a3、a4；aa0 无会员编号，只进日报不进复盘。
function alphaBatches() {
  return [
    batch('a-exp-1','alpha','experiment',D1,[
      assign('aa-g1','exp-a','a1','treat'),assign('aa-g2','exp-a','a2','treat'),
      assign('aa-g3','exp-a','a3','control'),assign('aa-g4','exp-a','a4','control'),
    ]),
    batch('a-exp-2','alpha','experiment',D2),
    batch('a-exp-3','alpha','experiment',D3),
    batch('a-mkt-1','alpha','marketing',D1,[
      touch('aa-t1','a1','push-a','09:00:00'),touch('aa-t2','a1','push-a','09:01:00','opened'),
      touch('aa-t3','a1','push-a','09:02:00','claimed'),
      touch('aa-t4','a2','push-a','10:00:00'),touch('aa-t5','a2','push-a','10:01:00','opened'),
      touch('aa-t6','a2','push-a','10:02:00','claimed'),
      touch('aa-t7','a2','push-a','10:30:00','redeemed',{sale:'aa2'}),
    ]),
    batch('a-mkt-2','alpha','marketing',D2),
    batch('a-mkt-3','alpha','marketing',D3),
    batch('a-pos-1','alpha','pos',D1,[
      sale('aa1',5000,'a1',D1,'10:15:00'),sale('aa2',3000,'a2',D1,'10:20:00'),
      sale('aa3',1000,'a3',D1,'11:00:00'),sale('aa0',700,null,D1,'11:30:00'),
    ]),
    batch('a-pos-2','alpha','pos',D2,[sale('aa4',800,'a4',D2)]),
    batch('a-pos-3','alpha','pos',D3,[refund('ar1',1000,'aa1')]),
    batch('a-trf-1','alpha','traffic',D1,[bucket('a-b1',80,20)]),
  ];
}

// exp-a · beta：处理 b1，对照 b2；对照只有 1 人，低于登记下限 2。
function betaBatches() {
  return [
    batch('b-exp-1','beta','experiment',D1,[
      assign('bb-g1','exp-a','b1','treat'),assign('bb-g2','exp-a','b2','control'),
    ]),
    batch('b-exp-2','beta','experiment',D2),
    batch('b-exp-3','beta','experiment',D3),
    batch('b-mkt-1','beta','marketing',D1,[
      touch('bb-t1','b1','push-a','09:00:00'),touch('bb-t2','b1','push-a','09:01:00','opened'),
      touch('bb-t3','b1','push-a','09:02:00','claimed'),
      touch('bb-t4','b1','push-a','09:30:00','redeemed',{sale:'bb1'}),
    ]),
    batch('b-mkt-2','beta','marketing',D2),
    batch('b-mkt-3','beta','marketing',D3),
    batch('b-pos-1','beta','pos',D1,[sale('bb1',2000,'b1',D1,'09:20:00')]),
    batch('b-pos-2','beta','pos',D2,[sale('bb2',500,'b2',D2)]),
    batch('b-pos-3','beta','pos',D3),
  ];
}

// exp-b · gamma：t1 被重复送达、c1 是对照却收到券，都只能作异常观察。
function gammaBatches() {
  return [
    batch('g-exp-1','gamma','experiment',D1,[
      assign('g-g1','exp-b','t1','treat'),assign('g-g2','exp-b','t2','treat'),
      assign('g-g3','exp-b','c1','control'),assign('g-g4','exp-b','c2','control'),
      assign('g-g5','exp-b','c3','control'),
    ]),
    batch('g-exp-2','gamma','experiment',D2),
    batch('g-exp-3','gamma','experiment',D3),
    batch('g-mkt-1','gamma','marketing',D1,[
      touch('g-d1','t1','push-b','09:00:00'),touch('g-d2','t1','push-b','09:05:00'),
      touch('g-t1','t1','push-b','09:06:00','opened'),touch('g-t2','t1','push-b','09:07:00','claimed'),
      touch('g-t3','t2','push-b','09:10:00'),
      touch('g-x1','c1','push-b','09:20:00'),
    ]),
    batch('g-mkt-2','gamma','marketing',D2),
    batch('g-mkt-3','gamma','marketing',D3),
    batch('g-pos-1','gamma','pos',D1,[
      sale('g-s1',4000,'t1',D1,'09:30:00'),sale('g-s2',2500,'t2',D1,'09:40:00'),
      sale('g-s3',1500,'c1',D1,'09:50:00'),
    ]),
    batch('g-pos-2','gamma','pos',D2,[sale('g-s4',600,'c2',D2)]),
    batch('g-pos-3','gamma','pos',D3),
    batch('g-trf-1','gamma','traffic',D1,[bucket('g-b1',60,10)]),
  ];
}

// exp-b · delta：分组与成交迟到，第二波才到达。
function deltaBatches() {
  return [
    batch('d-exp-1','delta','experiment',D1,[
      assign('d-g1','exp-b','d1','treat'),assign('d-g2','exp-b','d2','control'),
      assign('d-g3','exp-b','d3','control'),
    ]),
    batch('d-exp-2','delta','experiment',D2),
    batch('d-exp-3','delta','experiment',D3),
    batch('d-mkt-1','delta','marketing',D1,[touch('d-t1','d1','push-b','10:00:00')]),
    batch('d-mkt-2','delta','marketing',D2),
    batch('d-mkt-3','delta','marketing',D3),
    batch('d-pos-1','delta','pos',D1,[sale('d-s1',5000,'d1',D1,'10:30:00')]),
    batch('d-pos-2','delta','pos',D2,[sale('d-s2',900,'d2',D2)]),
    batch('d-pos-3','delta','pos',D3),
  ];
}

const base = await mkdtemp(join(tmpdir(),'retail-experiment-'));
const directory = join(base,'data');
const definition = loadDefinition(JSON.parse(await readFile(new URL('./experiment.json',import.meta.url))));
const service = daybook(directory,definition);
const alpha = {kind:'store',id:'alpha',experiment:'exp-a'};
const beta = {kind:'store',id:'beta',experiment:'exp-a'};
const east = {kind:'region',id:'east',experiment:'exp-a'};
const gamma = {kind:'store',id:'gamma',experiment:'exp-b'};
const west = {kind:'region',id:'west',experiment:'exp-b'};

async function packaged(input) {
  const body = packetText(input);
  const name = input.batch+'.ndjson';
  const file = join(base,name);
  await writeFile(file,body);
  const copied = await decodePacket(file);
  assert.deepEqual(copied,input);
  return {name,bytes:Buffer.byteLength(body),sha256:createHash('sha256').update(body).digest('hex')};
}

async function deliver(tag,batches) {
  const ways = await Promise.all(batches.map(packaged));
  const inbox = join(base,'inbox-'+tag+'.json');
  await writeFile(inbox,JSON.stringify({format:'retail-inbox-1',packets:ways}));
  return service.ingestBundle(await readBundle(inbox));
}

async function scenario() {
  const first = await deliver('wave1',[...alphaBatches(),...betaBatches(),...gammaBatches()]);
  assert.equal(first.receipts.length,29);
  assert.equal(first.registrySequence,29);
  const repeat = await service.ingestBundle(await readBundle(join(base,'inbox-wave1.json')));
  assert.ok(repeat.receipts.every(row => row.duplicate));

  // 第一组：完整分组，门店与片区复盘直接确认，分母与净额可手工复算。
  const alphaReview = await service.review(alpha);
  assert.equal(alphaReview.status,'confirmed');
  assert.deepEqual(alphaReview.treat,{contacts:2,buyers:2,gross:8000,refunds:1000,net:7000});
  assert.deepEqual(alphaReview.control,{contacts:2,buyers:2,gross:1800,refunds:0,net:1800});
  assert.deepEqual(alphaReview.effect,{treatPerCapita:3500,controlPerCapita:900,liftPerCapita:2600,increment:5200});
  assert.equal(alphaReview.anomalyCount,0);
  const betaReview = await service.review(beta);
  assert.equal(betaReview.status,'provisional');
  assert.equal(betaReview.effect,null);
  assert.deepEqual(betaReview.observed,{treatPerCapita:2000,controlPerCapita:500,liftPerCapita:1500,increment:1500});
  assert.deepEqual(betaReview.reasons.map(row => row.code),['CONTROL_SHORT']);
  const eastReview = await service.review(east);
  assert.equal(eastReview.status,'confirmed');
  assert.deepEqual(eastReview.treat,{contacts:3,buyers:3,gross:10000,refunds:1000,net:9000});
  assert.deepEqual(eastReview.control,{contacts:3,buyers:3,gross:2300,refunds:0,net:2300});
  assert.deepEqual(eastReview.effect,{treatPerCapita:3000,controlPerCapita:767,liftPerCapita:2233,increment:6699});
  const alphaEdition = await service.reviewPublish(alpha);
  const eastEdition = await service.reviewPublish(east);
  assert.equal(eastEdition.number,1);
  assert.match(plainReport(eastEdition),/估算增量 66\.99 元/);

  // 经营日报口径不变：漏斗仍按人次计，无编号销售照常入账，不要求实验来源。
  const alphaDaily = await service.preview({kind:'store',id:'alpha',day:D1});
  assert.equal(alphaDaily.status,'closed');
  assert.equal(alphaDaily.trade.gross,9700);
  const pushA = alphaDaily.campaigns.find(row => row.campaign==='push-a');
  assert.deepEqual([pushA.delivered,pushA.opened,pushA.claimed,pushA.redeemed,pushA.sales],[2,2,2,1,3000]);
  const gammaDaily = await service.preview({kind:'store',id:'gamma',day:D1});
  assert.equal(gammaDaily.status,'closed');
  const pushB = gammaDaily.campaigns.find(row => row.campaign==='push-b');
  assert.equal(pushB.delivered,3);

  // 第二组：重复触达与组间交叉只作异常观察，不进分母。
  const gammaReview = await service.review(gamma);
  assert.equal(gammaReview.status,'provisional');
  assert.deepEqual(gammaReview.treat,{contacts:1,buyers:1,gross:2500,refunds:0,net:2500});
  assert.deepEqual(gammaReview.control,{contacts:2,buyers:1,gross:600,refunds:0,net:600});
  assert.deepEqual(gammaReview.anomalies,[
    {store:'gamma',contact:'c1',code:'CROSS_TOUCH',group:'control',touches:1,gross:1500,refunds:0,net:1500},
    {store:'gamma',contact:'t1',code:'DUPLICATE_TOUCH',group:'treat',touches:2,gross:4000,refunds:0,net:4000},
  ]);

  // delta 资料未齐：片区结果不得当作已确认增量，暂留清单随版本保存。
  const westPending = await service.review(west);
  assert.equal(westPending.status,'provisional');
  assert.equal(westPending.effect,null);
  assert.deepEqual(westPending.reasons.map(row => row.code),['SOURCE_WITHHELD','CONTROL_SHORT']);
  assert.equal(westPending.withheld.length,9);
  const westFirst = await service.reviewPublish(west);
  assert.equal(westFirst.report.status,'provisional');

  // 迟到的分组与成交到达后，按同一观察截止发布新复盘。
  const second = await deliver('wave2',deltaBatches());
  assert.equal(second.registrySequence,38);
  const westReady = await service.review(west);
  assert.equal(westReady.status,'confirmed');
  assert.deepEqual(westReady.treat,{contacts:2,buyers:2,gross:7500,refunds:0,net:7500});
  assert.deepEqual(westReady.control,{contacts:4,buyers:2,gross:1500,refunds:0,net:1500});
  assert.deepEqual(westReady.effect,{treatPerCapita:3750,controlPerCapita:375,liftPerCapita:3375,increment:6750});
  assert.equal(westReady.anomalyCount,2);
  const beforeRepublish = await service.reviewHistory(west);
  assert.equal(beforeRepublish.previousWithheld.length,9);
  assert.equal(beforeRepublish.withheld.length,0);
  assert.equal(beforeRepublish.changed,true);
  const westSecond = await service.reviewPublish(west);
  assert.equal(westSecond.number,2);
  assert.equal(westSecond.previous,westFirst.id);

  // 上次暂留的依据仍可查，版本比较给出补齐与净额变化。
  const history = await service.reviewHistory(west);
  assert.deepEqual(history.editions.map(row => row.number),[2,1]);
  assert.equal(history.previousWithheld.length,0);
  assert.equal(history.withheld.length,0);
  assert.equal(history.changed,false);
  const old = await service.read(westFirst.id);
  assert.equal(old.report.withheld.length,9);
  const diff = await service.compare(westFirst.id,westSecond.id);
  assert.deepEqual(diff.status,{before:'provisional',after:'confirmed'});
  assert.equal(diff.withheld.resolved.length,9);
  assert.equal(diff.withheld.added.length,0);
  assert.deepEqual(diff.treat.find(row => row.metric==='contacts'),
    {metric:'contacts',before:1,after:2,delta:1});
  assert.deepEqual(diff.effect.find(row => row.metric==='increment'),
    {metric:'increment',before:null,after:6750,delta:null});
  await assert.rejects(service.compare(westSecond.id,westFirst.id),{code:'COMPARISON_SCOPE'});
  await assert.rejects(exportEdition(westSecond,join(base,'out')),{code:'EXPORT'});

  console.log('完整分组：alpha 处理 2 人净 7000 分、对照 2 人净 1800 分，人均差 2600 分，增量 5200 分；');
  console.log('east 片区确认 3 对 3，增量 6699 分；beta 对照不足只给未确认观察。');
  console.log('重复触达伴随缺报：gamma 重复送达与对照收券各 1 个客群只作异常观察；');
  console.log('delta 迟到前 west 暂留 9 处来源、增量留空，补齐后第 2 版确认增量 6750 分，旧版暂留依据仍可查。');
  console.log('经营日报口径未变：gamma 漏斗仍计 3 人次送达，无编号销售照常入账。');
}

try {
  await scenario();
} finally {
  await rm(base,{recursive:true,force:true});
}
