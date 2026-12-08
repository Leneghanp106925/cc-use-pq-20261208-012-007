import {adjacent,requireThat} from '../receipts/contract.js';
import {active,coverage} from '../receipts/registry.js';
import {tradeLedger} from './trade.js';

// 复盘只核对分组、营销触达和成交三类来源，客流不在观察范围内。
export const reviewSources = Object.freeze(['experiment','marketing','pos']);

export function windowDays(experiment) {
  const days = [];
  for (let day=experiment.first;;day=adjacent(day,1)) {
    days.push(day);
    if (day===experiment.last) break;
  }
  return days;
}

const emptyGroup = () => ({contacts:0,buyers:0,gross:0,refunds:0,net:0});

function effectOf(treat,control) {
  if (!treat.contacts || !control.contacts) {
    return {treatPerCapita:null,controlPerCapita:null,liftPerCapita:null,increment:null};
  }
  const treatPerCapita = Math.round(treat.net/treat.contacts);
  const controlPerCapita = Math.round(control.net/control.contacts);
  return {treatPerCapita,controlPerCapita,liftPerCapita:treatPerCapita-controlPerCapita,
    increment:(treatPerCapita-controlPerCapita)*treat.contacts};
}

// 每个客群的观察期内消费：期内销售合计，减去这些销售已核对的退款（退款发生日不限）。
function spendingByContact(ledger,days) {
  const inWindow = new Set(days);
  const map = new Map();
  const ensure = contact => {
    const row = map.get(contact) ?? {tickets:0,gross:0,refunds:0,net:0};
    map.set(contact,row);
    return row;
  };
  for (const sale of ledger.sales.values()) {
    if (!sale.contact || !inWindow.has(sale.day)) continue;
    const row = ensure(sale.contact);
    row.tickets++;
    row.gross += sale.amount;
  }
  for (const refund of ledger.refunds.values()) {
    const original = ledger.sales.get(refund.sale);
    if (!original?.contact || !inWindow.has(original.day)) continue;
    ensure(original.contact).refunds += refund.amount;
  }
  for (const row of map.values()) row.net = row.gross-row.refunds;
  return map;
}

function assignments(rows,experiment) {
  const map = new Map();
  for (const row of rows) {
    if (row.source!=='experiment' || row.experiment!==experiment.id) continue;
    const found = map.get(row.contact);
    if (!found) map.set(row.contact,{group:row.group,conflict:false});
    else if (found.group!==row.group) found.conflict = true;
  }
  return map;
}

function touches(rows,campaign) {
  const map = new Map();
  for (const row of rows) {
    if (row.source!=='marketing' || row.campaign!==campaign) continue;
    const found = map.get(row.contact) ?? {delivered:0,any:false};
    found.any = true;
    if (row.type==='delivered') found.delivered++;
    map.set(row.contact,found);
  }
  return map;
}

function reasonsFor(experiment,treat,control,withheld,issues) {
  const reasons = [];
  if (withheld.length) reasons.push({code:'SOURCE_WITHHELD',count:withheld.length,
    explanation:'观察期内尚有来源未报齐，对应资料暂留'});
  if (issues.length) reasons.push({code:'TRADE_UNSETTLED',count:issues.length,
    explanation:'观察期内存在未核对交易，有效净额可能变化'});
  if (control.contacts<experiment.minControl) reasons.push({code:'CONTROL_SHORT',
    have:control.contacts,need:experiment.minControl,explanation:'进入分母的对照客群低于登记下限'});
  if (treat.contacts<1) reasons.push({code:'TREAT_SHORT',have:0,need:1,
    explanation:'处理组没有进入分母的客群'});
  return reasons;
}

export function storeReview(definition,registry,experiment,storeId) {
  const store = definition.stores.get(storeId);
  requireThat(store,'UNKNOWN_STORE','未登记的门店');
  const rows = active(registry,storeId).map(item => item.event);
  const ledger = tradeLedger(rows);
  const days = windowDays(experiment);
  const spending = spendingByContact(ledger,days);
  const assigned = assignments(rows,experiment);
  const touched = touches(rows,experiment.campaign);
  const treat = emptyGroup();
  const control = emptyGroup();
  const anomalies = [];
  for (const [contact,record] of [...assigned.entries()].sort((a,b) => a[0].localeCompare(b[0]))) {
    const spend = spending.get(contact) ?? {tickets:0,gross:0,refunds:0,net:0};
    const touch = touched.get(contact) ?? {delivered:0,any:false};
    let code = null;
    if (record.conflict) code = 'GROUP_CONFLICT';
    else if (record.group==='control' && touch.any) code = 'CROSS_TOUCH';
    else if (record.group==='treat' && touch.delivered>1) code = 'DUPLICATE_TOUCH';
    if (code) {
      anomalies.push({store:storeId,contact,code,group:record.group,touches:touch.delivered,
        gross:spend.gross,refunds:spend.refunds,net:spend.net});
      continue;
    }
    const group = record.group==='treat' ? treat : control;
    group.contacts++;
    group.buyers += spend.tickets>0 ? 1 : 0;
    group.gross += spend.gross;
    group.refunds += spend.refunds;
    group.net += spend.net;
  }
  const inputs = coverage(registry,storeId,days,reviewSources);
  const withheld = inputs.filter(cell => !cell.closed);
  const issues = ledger.issues.filter(issue => days.includes(issue.day));
  const reasons = reasonsFor(experiment,treat,control,withheld,issues);
  const status = reasons.length ? 'provisional':'confirmed';
  const observed = effectOf(treat,control);
  return {store:storeId,region:store.region,status,
    treat,control,anomalies,observed,effect:status==='confirmed' ? observed : null,
    reasons,inputs,withheld,issues};
}

function sumGroups(rows,key) {
  const total = emptyGroup();
  for (const row of rows) {
    for (const field of Object.keys(total)) total[field] += row[key][field];
  }
  return total;
}

export function reviewReport(definition,registry,experiment,scope) {
  requireThat(['store','region'].includes(scope.kind),'INPUT','复盘范围须为门店或片区');
  const ids = scope.kind==='store' ? [scope.id] :
    [...definition.stores.values()].filter(store => store.region===scope.id).map(store => store.id).sort();
  requireThat(ids.length>0,'UNKNOWN_REGION','未登记的片区');
  if (scope.kind==='store') requireThat(definition.stores.has(scope.id),'UNKNOWN_STORE','未登记的门店');
  const rows = ids.map(id => storeReview(definition,registry,experiment,id));
  const treat = sumGroups(rows,'treat');
  const control = sumGroups(rows,'control');
  const anomalies = rows.flatMap(row => row.anomalies);
  const withheld = rows.flatMap(row => row.withheld.map(cell => ({store:row.store,...cell})));
  const issues = rows.flatMap(row => row.issues.map(issue => ({store:row.store,...issue})));
  const reasons = reasonsFor(experiment,treat,control,withheld,issues);
  const status = reasons.length ? 'provisional':'confirmed';
  const observed = effectOf(treat,control);
  const report = {
    experiment:experiment.id,campaign:experiment.campaign,basis:experiment.basis,
    first:experiment.first,last:experiment.last,minControl:experiment.minControl,
    kind:scope.kind,day:experiment.last,status,treat,control,
    anomalies,anomalyCount:anomalies.length,
    observed,effect:status==='confirmed' ? observed : null,reasons,
  };
  if (scope.kind==='store') {
    const row = rows[0];
    return {...report,store:scope.id,region:row.region,inputs:row.inputs,
      withheld:row.withheld,issues:row.issues};
  }
  return {...report,region:scope.id,withheld,issues,stores:rows};
}
