/* @layer: projection
 * @host-contract: VM.cafeWsTeam, VM.cafeWsOps and native ledger rows
 * @shim-until: n/a; retain until the Host has equivalent probe grouping and quota presentation. */
'use strict';

(function () {
  const tr = (zh, en) => S.lang === 'en' ? en : zh;
  const probeReason = 'dispatch_success_probe';
  const quotaWarn = 80;
  const merge = pdlTrack({ enabled: true }, 'DSH_TEAM_PROBES');
  const reasons = {
    [probeReason]: ['调度探测成功', 'Dispatch probe succeeded'],
    quota_exhausted: ['额度耗尽', 'Quota exhausted'],
    quota_pool_exhausted: ['账户池额度耗尽', 'Account pool quota exhausted'],
    quota_pool_near_limit: ['账户池额度偏紧', 'Account pool quota tight'],
    quota_pool_available: ['账户池额度恢复', 'Account pool quota restored'],
    authentication_rejected: ['认证被拒绝', 'Authentication rejected'],
    provider_unreachable: ['提供方不可达', 'Provider unreachable'],
    timeout: ['请求超时', 'Request timed out'],
    limited: ['使用受限', 'Usage limited'],
    unavailable: ['服务不可用', 'Service unavailable'],
    available: ['服务已恢复', 'Service restored'],
    degraded: ['服务降级', 'Service degraded'],
    scarce: ['额度偏紧', 'Quota tight'],
  };

  function teamEvents(events) {
    const rows = [];
    let probes = [];
    for (const event of events) {
      const code = event.reasonCode;
      const health = code?.match(/^health_(exact_cat_observation|canonical_provider_health|independent_route_threshold)_(available|degraded|unavailable)$/);
      const label = health?.[2] ?? code;
      const row = { ...event, reason: Object.hasOwn(reasons, label) ? tr(...reasons[label]) : event.reason };
      const normalProbe = event.eventType === 'recovered' && event.state === 'available' &&
        code === probeReason && !event.closesSignalIds.length;
      if (merge.enabled && normalProbe && probes.length) {
        probes.push(row);
        continue;
      }
      probes = merge.enabled && normalProbe ? [row] : [];
      rows.push({ row, probes });
    }
    return rows.map(({ row, probes }) => probes.length > 1 ? { ...row, dshProbes: probes } : row);
  }

  const readTeam = VM.cafeWsTeam;
  VM.cafeWsTeam = function (...args) {
    const model = readTeam.apply(this, args);
    if (!model?.ledger) return model;
    return { ...model, ledger: { ...model.ledger, events: teamEvents(model.ledger.events) } };
  };

  A.dshMergeProbes = function () {
    merge.enabled = !merge.enabled;
    render(true);
  };

  const drawList = PDL_BLOCKS.list;
  PDL_BLOCKS.list = function (block, scope, root) {
    if (PV.viewId !== 'cafe.ws.team' || block.row !== 'team.event') return drawList(block, scope, root);
    const label = tr('合并连续探测', 'Merge consecutive probes');
    const toggle = '<div class="dsh-probe-toggle"><span aria-hidden="true">' + h(label) + '</span>' +
      swBtn(merge.enabled, 'dshMergeProbes', '', label) + '</div>';
    return toggle + drawList({ ...block, id: 'dsh-team-events' }, scope, root);
  };

  function probeDetails(row) {
    const subject = row.subjectRef.catId ?? row.subjectRef.providerId ?? row.subjectRef.poolId;
    return '<li>' + (subject ? '<b>' + h(row.name || subject) + '</b> · ' : '') +
      h(FORMATS.stamp(row.observedAt)) + ' · <code>' + h(row.reasonCode) + '</code> · <code>' + h(row.id) + '</code></li>';
  }

  const drawRow = pvRow;
  pvRow = function (template, row, root, listId) {
    const result = drawRow(template, row, root, listId);
    if (template === 'ops.pool') return { ...result, hook: 'dsh-quota-pool' };
    if (template !== 'team.event' || listId !== 'dsh-team-events') return result;
    const probes = row.dshProbes;
    const severe = ['unavailable', 'quota_exhausted', 'quota_pool_exhausted', 'provider_unreachable', 'authentication_rejected'];
    const limited = ['tight', 'limited', 'scarce', 'degraded', 'timeout', 'quota_pool_near_limit'];
    const tone = severe.includes(row.state) || severe.includes(row.reasonCode) ? 'danger' :
      limited.includes(row.state) || limited.includes(row.reasonCode) ? 'warn' : '';
    const first = FORMATS.stamp(row.observedAt);
    const last = probes && FORMATS.stamp(probes.at(-1).observedAt);
    return {
      ...result,
      key: row.id,
      hook: 'dsh-team-event' + (tone ? ' dsh-team-' + tone : ''),
      title: probes ? h(tr(probes.length + ' 次连续探测成功', probes.length + ' consecutive successful probes')) : result.title,
      sub: probes ? h(first === last ? first : first + ' – ' + last) : result.sub,
      inline: result.inline + '<span class="dsh-probe-disclosure" aria-hidden="true">' + icon('down', 12) + '</span>',
      expand: '<ul class="dsh-team-event-detail">' + (probes || [row]).map(probeDetails).join('') + '</ul>',
    };
  };

  const readOps = VM.cafeWsOps;
  VM.cafeWsOps = function (...args) {
    const model = readOps.apply(this, args);
    if (!model?.quota) return model;
    const { quota } = model;
    const pools = [];
    const standby = [];
    let peak = null;
    for (const pool of quota.pools) {
      const measured = pool.items.map(item => item.percent).filter(Number.isFinite);
      if (measured.length) {
        pools.push(pool);
        peak = Math.max(peak ?? 0, ...measured);
      } else {
        standby.push(pool);
      }
    }
    return { ...model, quota: { ...quota, pools, dshStandby: standby, dshPeak: peak } };
  };

  const drawEach = PDL_BLOCKS.each;
  PDL_BLOCKS.each = function (block, scope, root) {
    const native = drawEach(block, scope, root);
    if (PV.viewId !== 'cafe.ws.ops' || block.from !== '$.quota.pools' || !root.quota?.dshStandby) return native;
    const { pools, dshStandby, dshPeak } = root.quota;
    const usage = root.facts?.usage;
    const num = value => Number.isFinite(value) ? FORMATS.num(value) : '—';
    const reporting = pools.length + dshStandby.length;
    const stats = [
      [tr('已回传额度的池', 'Pools reporting'), reporting ? num(pools.length) + ' / ' + num(reporting) : '—'],
      [tr('最高使用率', 'Peak utilization'), dshPeak == null ? '—' : tc('workbench.percent', dshPeak), dshPeak >= quotaWarn],
      [tr('近 7 天调用', '7-day invocations'), num(usage?.calls)],
      [tr('近 7 天 Token', '7-day tokens'), num(usage?.total)],
    ];
    const band = '<dl class="dsh-quota-band">' + stats.map(([label, value, tight]) => {
      const warning = tight ? '<span class="dsh-quota-tight" role="img" aria-label="' +
        h(tr('额度偏紧', 'Quota tight')) + '" title="' + h(tr('额度偏紧', 'Quota tight')) + '"></span>' : '';
      return '<div><dt>' + h(label) + '</dt><dd>' + h(value) + warning + '</dd></div>';
    }).join('') + '</dl>';
    if (!dshStandby.length) return band + native;
    const label = tr('待机 · 无实时额度', 'Standby · no live quota');
    const standby = '<div class="dsh-quota-standby"><span>' + h(label) +
      '</span><ul tabindex="0" aria-label="' + h(label) + '">' +
      dshStandby.map(pool => '<li>' + h(pool.title) + '</li>').join('') + '</ul></div>';
    return band + native + standby;
  };
})();
