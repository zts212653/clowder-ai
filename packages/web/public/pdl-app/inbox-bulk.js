'use strict';

/* Selection and receipts are local UI state; decisions and mention undo receipts stay with their existing owners. */
function bindInboxBulk(service) {
  let epoch = 0;
  CS.ib.bulk = false;
  CS.ib.bulkRunning = false;
  CS.ib.bulkResults = [];
  function entries() {
    const read = service.read();
    return (read ? read.items : [])
      .filter(function (row) {
        return CS.ib.view === 'main' || (CS.ib.view === 'approvals' && CS.ib.apTab === 'pending' && !!row.approval);
      })
      .map(function (row) {
        const a = row.approval,
          m = row.userMention;
        const ref = row.originalApprovalCard
          ? row.originalApprovalCard.cardRef
          : a && a.navigation.state === 'anchored'
            ? a.navigation.approvalCardRef
            : null;
        return {
          key: row.decisionRef,
          id: m ? m.messageId : ref ? ref.messageId : row.decisionRef,
          title: row.summary || (m && m.content) || '',
          row: row,
          time: m ? m.timestamp : a && a.createdAt,
          type: m
            ? 'mention'
            : a && a.sourceFeatureId === 'F221'
              ? 'taste'
              : a && a.sourceFeatureId === 'F231'
                ? 'profile'
                : 'proposal',
          canReject: !!m || !!(a && a.resolution === 'open' && a.sourceFeatureId !== 'F306' && service.writable(a)),
          canApprove: !!(
            a &&
            a.resolution === 'open' &&
            a.inlineApprovable &&
            a.decisionMode !== 'claim-select' &&
            a.sourceFeatureId !== 'F306' &&
            !(a.sourceFeatureId === 'F260' && a.detail.conflict) &&
            service.writable(a)
          ),
        };
      });
  }
  function selected() {
    const current = entries();
    return current.filter(function (entry) {
      // Existing imported themes used a message id. Accept that key only when it names exactly one row.
      return (
        CS.ib.apPick[entry.key] ||
        (CS.ib.apPick[entry.id] &&
          current.filter(function (r) {
            return r.id === entry.id;
          }).length === 1)
      );
    });
  }
  function ready(owner, ticket) {
    service.requireCurrent();
    if (epoch !== ticket || !service.read() || service.read().identity.ownerUserId !== owner)
      throw new Error(tc('inboxRefresh.retained'));
  }
  async function run(chosen, res, owner, ticket) {
    ready(owner, ticket);
    if (CS.ib.bulkRunning) return false;
    chosen = chatDataCopy(chosen);
    CS.ib.bulkRunning = true;
    CS.ib.bulkLastAction = res;
    CS.ib.bulkResults = [];
    render(true);
    try {
      await service.load();
      for (const entry of chosen) {
        if (epoch !== ticket) break;
        let error = '';
        try {
          ready(owner, ticket);
          const current = entries().find(function (r) {
            return r.key === entry.key;
          });
          if (!current || !chatDataEqual(current.row, entry.row)) throw new Error(tc('mediaReview.conflict'));
          if (res === 'accept' ? !current.canApprove : !current.canReject) throw new Error(tc('inbox.bulk.originOnly'));
          const m = entry.row.userMention,
            a = entry.row.approval;
          if (m) {
            await api.post(
              '/api/concierge/work/mentions/handle',
              {},
              {
                requests: [{ threadId: m.threadId, messageId: m.messageId, expectedRevision: m.expectedRevision }],
              },
            );
          } else {
            const args = { id: a.proposalId, owner: owner, res: res };
            if (res === 'accept' && a.sourceFeatureId === 'F221') args.displayedDigest = a.detail.decisionDigest;
            if ((await chatPort.action('inboxDecide', args)) === false) throw new Error(tc('inbox.bulk.failedItem'));
          }
        } catch (failure) {
          error = failure && typeof failure.message === 'string' ? failure.message : String(failure);
        }
        if (epoch !== ticket) break;
        CS.ib.bulkResults.push({ key: entry.key, title: entry.title, error: error });
        CS.ib.apPick = Object.fromEntries(
          CS.ib.bulkResults
            .filter(function (r) {
              return r.error;
            })
            .map(function (r) {
              return [r.key, true];
            }),
        );
        await service.load();
        render(true);
      }
    } finally {
      CS.ib.bulkRunning = false;
      render(true);
    }
  }
  A.cafeIbBulkToggle = function () {
    if (CS.ib.bulkRunning) return false;
    CS.ib.bulk = !CS.ib.bulk;
    CS.ib.apPick = {};
    CS.ib.bulkResults = [];
    render(true);
  };
  A.cafeIbBulkPick = function (d) {
    service.requireCurrent();
    if (CS.ib.bulkRunning) return false;
    const read = service.read(),
      now = read.observedAt;
    CS.ib.apPick = Object.fromEntries(
      entries()
        .filter(function (entry) {
          return (
            entry.canReject &&
            (d.kind === 'all' ||
              entry.type === d.kind ||
              (d.kind === 'old' && typeof entry.time === 'number' && entry.time < now - 7 * 86400000))
          );
        })
        .map(function (entry) {
          return [entry.key, true];
        }),
    );
    render(true);
  };
  A.cafeIbBatch = async function (d) {
    const read = service.read();
    service.requireCurrent();
    return run(selected(), d.res, read.identity.ownerUserId, epoch);
  };
  MODAL_INIT.ibBulk = function (m) {
    service.requireCurrent();
    m.entries = chatDataCopy(
      m.retry
        ? entries().filter(function (entry) {
            return CS.ib.bulkResults.some(function (result) {
              return result.key === entry.key && result.error;
            });
          })
        : selected(),
    );
    if (m.retry) m.res = CS.ib.bulkLastAction;
    m.owner = service.read().identity.ownerUserId;
    m.ticket = epoch;
  };
  MODALS.ibBulk = function (m) {
    const counts = {};
    m.entries.forEach(function (entry) {
      counts[entry.type] = (counts[entry.type] || 0) + 1;
    });
    return {
      vm: {
        summary: Object.keys(counts)
          .map(function (type) {
            return tc('inbox.bulk.types.' + type) + ' · ' + counts[type];
          })
          .join(' / '),
        approving: m.res === 'accept',
      },
      submitDisabled:
        !service.confirmed() ||
        CS.ib.bulkRunning ||
        !m.entries.length ||
        m.entries.some(function (entry) {
          return m.res === 'accept' ? !entry.canApprove : !entry.canReject;
        }),
      submit: function () {
        return run(m.entries, m.res, m.owner, m.ticket);
      },
    };
  };
  return {
    // A view/session change cancels remaining work; keep the lock until the in-flight writer settles.
    reset: function () {
      ++epoch;
      CS.ib.bulk = false;
      CS.ib.bulkResults = [];
      CS.ib.apPick = {};
    },
    decorate: function (row, key) {
      const entry = entries().find(function (r) {
        return r.key === key;
      });
      row.pickKey = key;
      row.picked = !!CS.ib.apPick[key];
      row.pickable =
        (CS.ib.bulk || CS.ib.view === 'approvals') &&
        !!entry &&
        entry.canReject &&
        service.confirmed() &&
        !CS.ib.bulkRunning;
      return row;
    },
    model: function () {
      if (CS.ib.view !== 'approvals' && !CS.ib.bulk && !CS.ib.bulkResults.length) return null;
      const chosen = selected(),
        results = CS.ib.bulkResults;
      const failed = results.filter(function (r) {
        return r.error;
      });
      return {
        active: CS.ib.bulk,
        busy: CS.ib.bulkRunning,
        disabled: !service.confirmed() || CS.ib.bulkRunning,
        pickedCount: chosen.length,
        approveDisabled:
          !service.confirmed() ||
          CS.ib.bulkRunning ||
          !chosen.length ||
          chosen.some(function (r) {
            return !r.canApprove;
          }),
        rejectDisabled: !service.confirmed() || CS.ib.bulkRunning || !chosen.length,
        needsOrigin: chosen.some(function (r) {
          return !r.canApprove;
        }),
        results: results.length > 0,
        succeeded: results.length - failed.length,
        failed: failed.length,
        retryDisabled: !service.confirmed() || CS.ib.bulkRunning || !failed.length,
        failures: failed,
      };
    },
  };
}
