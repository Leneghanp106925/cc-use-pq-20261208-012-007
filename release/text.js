function percent(units) {
  return units===null || units===undefined ? '未定' : (units/100).toFixed(2)+'%';
}

function money(cents) {
  return cents===null || cents===undefined ? '未定' : (cents/100).toFixed(2)+' 元';
}

function plainReview(edition) {
  const {scope,report} = edition;
  const lines = [
    scope.first+' 至 '+scope.last+' · '+scope.id+' · 实验 '+report.experiment+' 复盘第 '+edition.number+' 版',
    '当前版 '+edition.id,
    '上次版 '+(edition.previous ?? '首次发布'),
    '',
    '状态 '+(report.status==='confirmed' ? '已确认' : '暂不可确认')+
      '；分组依据 '+report.basis+'；观察截止 '+report.last,
    '处理组 '+report.treat.contacts+' 人（消费 '+report.treat.buyers+' 人），有效净额 '+money(report.treat.net)+
      '；对照组 '+report.control.contacts+' 人（消费 '+report.control.buyers+' 人），有效净额 '+money(report.control.net),
  ];
  if (report.effect) {
    lines.push('人均净额 处理 '+money(report.effect.treatPerCapita)+' 对照 '+money(report.effect.controlPerCapita)+
      '；人均提升 '+money(report.effect.liftPerCapita)+'；估算增量 '+money(report.effect.increment));
  } else {
    lines.push('增量暂不可确认：'+report.reasons.map(reason => reason.explanation).join('；'));
    lines.push('当前观察 人均净额 处理 '+money(report.observed.treatPerCapita)+
      ' 对照 '+money(report.observed.controlPerCapita)+'（未确认）');
  }
  if (report.anomalyCount) lines.push('异常观察 '+report.anomalyCount+' 个客群（重复触达、组间交叉或分组冲突，不计入分母）');
  if (report.withheld.length) lines.push('暂留来源 '+report.withheld.length+' 处，补齐后可按本次观察截止发布新复盘');
  return lines.join('\n')+'\n';
}

export function plainReport(edition) {
  if (edition.report?.experiment) return plainReview(edition);
  const {scope,report} = edition;
  const lines = [
    scope.day+' · '+scope.id+' · 营业日报第 '+edition.number+' 版',
    '当前版 '+edition.id,
    '上次版 '+(edition.previous ?? '首次发布'),
    '',
    '途经 '+(report.footfall?.passers ?? '未定')+'；入店 '+(report.footfall?.entries ?? '未定')+
      '；入店率 '+percent(report.footfall?.entryRate),
    '销售 '+money(report.trade?.gross)+'；退款 '+money(report.trade?.refunds)+'；实收净额 '+money(report.trade?.net),
    '订单笔数 '+(report.trade?.receipts ?? '未定')+'；每百次入店的订单数 '+percent(report.ratios.ticketsPerVisit),
  ];
  if (report.comparison) lines.push('客流对比：'+report.comparison.explanation);
  if (report.readyStores!==undefined) lines.push('已报齐门店 '+report.readyStores+'/'+report.totalStores);
  for (const item of report.campaigns) {
    lines.push(item.campaign+' · 送达 '+item.delivered+'，打开 '+item.opened+'，领券 '+item.claimed+
      '，核销 '+item.redeemed+'；核销率 '+percent(item.redemptionRate)+'；对应销售 '+money(item.sales));
  }
  for (const item of report.alerts ?? []) lines.push('提示 '+item.explanation);
  return lines.join('\n')+'\n';
}
