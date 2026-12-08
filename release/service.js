import {date,fingerprint,label,requireThat} from '../receipts/contract.js';
import {coverage,partitionEventList,stage} from '../receipts/registry.js';
import {partition} from '../receipts/decode.js';
import {regionView,storeView} from '../daybook/daily.js';
import {reviewReport} from '../daybook/review.js';
import {openWorkspace} from './storage.js';
import {pendingSources,reviewDiff,revisionDiff} from './explain.js';
import {publishedSeries} from './series.js';
import {closeout} from './closeout.js';
import {sourcesForBatch} from './lineage.js';

function target({kind,id,day}) {
  requireThat(['store','region'].includes(kind),'INPUT','日报范围须为门店或片区');
  return {kind,id:label(id,'范围编号'),day:date(day)};
}

function reviewTarget(definition,{kind,id,experiment}) {
  requireThat(['store','region'].includes(kind),'INPUT','复盘范围须为门店或片区');
  const found = definition.experiments.get(label(experiment,'实验'));
  requireThat(found,'UNKNOWN_EXPERIMENT','未登记的实验');
  const scope = {kind,id:label(id,'范围编号'),experiment:found.id,first:found.first,last:found.last};
  const exists = scope.kind==='store' ? definition.stores.has(scope.id) :
    [...definition.stores.values()].some(row => row.region===scope.id);
  requireThat(exists,'UNKNOWN_SCOPE','复盘范围未登记');
  return scope;
}

function keyFor(scope) {
  return [scope.kind,scope.id,scope.day].join('/');
}

function reviewKey(scope) {
  return ['review',scope.experiment,scope.kind,scope.id].join('/');
}

function business(definition,registry,scope) {
  return scope.kind==='store' ? storeView(definition,registry,scope.id,scope.day) :
    regionView(definition,registry,scope.id,scope.day);
}

function journal(saved,key) {
  const old = saved.latest[key];
  const edition = old && saved.editions[old];
  requireThat(!old || edition,'ARCHIVE_INTEGRITY','最新日报的指针失效');
  return edition || null;
}

function entry(definition,saved,key,scope,result,previous) {
  const proof = fingerprint({scope,policy:definition.hash,report:result});
  if (previous?.proof===proof) return {state:saved,result:{...previous,reused:true}};
  const number = (previous?.number ?? 0)+1;
  const edition = {id:fingerprint({proof,number,previous:previous?.id ?? null}),number,
    proof,registrySequence:saved.registry.sequence,scope,policy:definition.hash,report:result,
    previous:previous?.id ?? null};
  const state = {...saved,editions:{...saved.editions,[edition.id]:edition},
    latest:{...saved.latest,[key]:edition.id}};
  return {state,result:{...edition,reused:false}};
}

function editionChain(saved,current) {
  const editions = [];
  const visited = new Set();
  let cursor = current;
  while (cursor) {
    requireThat(!visited.has(cursor.id),'ARCHIVE_INTEGRITY','日报历史形成环');
    visited.add(cursor.id);
    const {id,number,registrySequence,previous} = cursor;
    editions.push({id,number,registrySequence,previous});
    const next = previous && saved.editions[previous];
    requireThat(!previous || next,'ARCHIVE_INTEGRITY','日报历史记录脱落');
    cursor = next;
  }
  return editions;
}

export function daybook(directory,definition,configuration) {
  const workspace = openWorkspace(directory,definition,configuration);
  function find(saved,id) {
    requireThat(typeof id==='string' && /^[0-9a-f]{64}$/.test(id),'INPUT','日报版本编号无效');
    const record = saved.editions[id];
    requireThat(record,'UNKNOWN_EDITION','没有该版日报');
    return record;
  }
  return {
    ingest(input) {
      return workspace.transact(saved => {
        const {state:registry,receipt} = stage(definition,saved.registry,input);
        return {state:registry===saved.registry ? saved : {...saved,registry},result:receipt};
      });
    },
    ingestBundle(packets) {
      return workspace.transact(saved => {
        let registry = saved.registry;
        const receipts = [];
        for (const packet of packets) {
          const checked = stage(definition,registry,packet);
          registry = checked.state;
          receipts.push(checked.receipt);
        }
        return {state:registry===saved.registry ? saved : {...saved,registry},
          result:{receipts,registrySequence:registry.sequence}};
      });
    },
    async series(input,last,requested) {
      const scope = target(input);
      const exists = scope.kind==='store' ? definition.stores.has(scope.id) :
        [...definition.stores.values()].some(row => row.region===scope.id);
      requireThat(exists,'UNKNOWN_SCOPE','经营范围未登记');
      const saved = await workspace.state();
      return publishedSeries(saved,scope,last,requested);
    },
    async closeout(input) {
      return closeout(definition,await workspace.state(),target(input));
    },
    async preview(input) {
      const scope = target(input);
      const saved = await workspace.state();
      return business(definition,saved.registry,scope);
    },
    publish(input) {
      const scope = target(input);
      return workspace.transact(saved => {
        const result = business(definition,saved.registry,scope);
        requireThat(result.status==='closed','NOT_FINAL','窗口未闭合或存在待核对数据',
          result.reasons ?? result.stores.map(({store,reasons}) => ({store,reasons})));
        return entry(definition,saved,keyFor(scope),scope,result,journal(saved,keyFor(scope)));
      });
    },
    async review(input) {
      const scope = reviewTarget(definition,input);
      const saved = await workspace.state();
      return reviewReport(definition,saved.registry,definition.experiments.get(scope.experiment),scope);
    },
    reviewPublish(input) {
      const scope = reviewTarget(definition,input);
      return workspace.transact(saved => {
        const result = reviewReport(definition,saved.registry,definition.experiments.get(scope.experiment),scope);
        return entry(definition,saved,reviewKey(scope),scope,result,journal(saved,reviewKey(scope)));
      });
    },
    async reviewHistory(input) {
      const scope = reviewTarget(definition,input);
      const saved = await workspace.state();
      const current = journal(saved,reviewKey(scope));
      const report = reviewReport(definition,saved.registry,definition.experiments.get(scope.experiment),scope);
      return {scope,latest:current?.id ?? null,currentState:report.status,
        changed:!current || current.proof!==fingerprint({scope,policy:definition.hash,report}),
        possibleSources:pendingSources(report,current),
        withheld:report.withheld,previousWithheld:current?.report.withheld ?? null,
        editions:editionChain(saved,current)};
    },
    async read(id) {
      return find(await workspace.state(),id);
    },
    async compare(older,newer) {
      const saved = await workspace.state();
      const before = find(saved,older);
      const after = find(saved,newer);
      if (before.scope.experiment!==undefined || after.scope.experiment!==undefined) {
        return reviewDiff(before,after);
      }
      return revisionDiff(before,after);
    },
    async history(input) {
      const scope = target(input);
      const saved = await workspace.state();
      const current = journal(saved,keyFor(scope));
      const report = business(definition,saved.registry,scope);
      return {scope,latest:current?.id ?? null,currentState:report.status,
        changed:!current || current.proof!==fingerprint({scope,policy:definition.hash,report}),
        possibleSources:pendingSources(report,current),editions:editionChain(saved,current)};
    },
    async sourceProof(batch) {
      return sourcesForBatch(await workspace.state(),batch);
    },
    async trace(store,day) {
      requireThat(definition.stores.has(store),'UNKNOWN_STORE','未登记的门店');
      date(day);
      const saved = await workspace.state();
      return coverage(saved.registry,store,[day]).map(cell => {
        const id = partition(store,cell.source,day);
        return {...cell,events:partitionEventList(saved.registry,id)};
      });
    },
  };
}
