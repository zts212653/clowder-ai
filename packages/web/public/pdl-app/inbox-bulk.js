'use strict';

/* Selection and receipts are local UI state; decisions and mention undo receipts stay with their existing owners. */
function bindInboxBulk(service) {
  let epoch = 0;
  CS.ib.bulk = false;
  CS.ib.bulkRunning = false;
  CS.ib.bulkResults = [];
  CS.ib.bulkRefreshError = '';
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
            a.sourceFeatureId !== 'F231' &&
            (a.sourceFeatureId !== 'F221' ||
              (a.detail && typeof a.detail.decisionDigest === 'string' && !!a.detail.decisionDigest)) &&
            !(a.sourceFeatureId === 'F260' && a.detail.conflict) &&
            service.writable(a)
          ),
        };
      });
  }
  function selected() {
    const current = entries();
    return current.filter(function (entry) {
      // Imported-theme bridge: only a unique message id is accepted. Exit trigger / #2128 / migration
      // milestone: feature-specs/2026-12-11-inbox-imported-theme-compatibility.md.
      return (
        CS.ib.apPick[entry.key] ||
        (CS.ib.apPick[entry.id] &&
          current.filter(function (r) {
            return r.id === entry.id;
          }).length === 1)
      );
    });
  }
  function ready(owner, ticket, requireRead) {
    if (requireRead) service.requireCurrent();
    if (epoch !== ticket || !service.read() || service.read().identity.ownerUserId !== owner)
      throw new Error(tc('inboxRefresh.retained'));
  }
  function errorText(failure) {
    return failure && typeof failure.message === 'string' ? failure.message : String(failure);
  }
  async function refresh() {
    try {
      await service.load();
      CS.ib.bulkRefreshError = service.confirmed() ? '' : tc('inboxRefresh.retained');
    } catch (failure) {
      CS.ib.bulkRefreshError = errorText(failure);
    }
  }
  function receipt(entry, error) {
    CS.ib.bulkResults.push({ id: entry.key, key: entry.key, title: entry.title, error: error, entry: entry });
    CS.ib.apPick = Object.fromEntries(
      CS.ib.bulkResults
        .filter(function (r) {
          return r.error;
        })
        .map(function (r) {
          return [r.key, true];
        }),
    );
  }
  async function run(m) {
    if (m.used || CS.ib.bulkRunning) return false;
    ready(m.owner, m.ticket, true);
    if (m.res !== 'accept' && m.res !== 'reject') return false;
    if (
      !m.entries.length ||
      m.entries.some(function (e) {
        return m.res === 'accept' ? !e.canApprove : !e.canReject;
      })
    )
      return false;
    m.used = true;
    const chosen = chatDataCopy(m.entries),
      groups = [],
      mentions = [];
    chosen.forEach(function (entry) {
      if (entry.row.userMention) {
        if (!mentions.length) groups.push(mentions);
        mentions.push(entry);
      } else groups.push([entry]);
    });
    CS.ib.bulkRunning = true;
    CS.ib.bulkLastAction = m.res;
    CS.ib.bulkResults = [];
    CS.ib.bulkRefreshError = '';
    try {
      render(true);
      await refresh();
      for (const group of groups) {
        if (epoch !== m.ticket) break;
        let error = '';
        try {
          // UI refresh failure does not replace the canonical writer's owner/version verification.
          ready(m.owner, m.ticket, false);
          group.forEach(function (entry) {
            const current = service.currentRow(entry.key);
            if (current && !chatDataEqual(current, entry.row)) throw new Error(tc('mediaReview.conflict'));
          });
          if (group[0].row.userMention) {
            // The native atomic writer returns one undo receipt for the whole selected mention group.
            await api.post(
              '/api/concierge/work/mentions/handle',
              {},
              {
                requests: group.map(function (entry) {
                  const mention = entry.row.userMention;
                  return {
                    threadId: mention.threadId,
                    messageId: mention.messageId,
                    expectedRevision: mention.expectedRevision,
                  };
                }),
              },
            );
          } else {
            const a = group[0].row.approval;
            const args = { id: a.proposalId, owner: m.owner, res: m.res, expectedApproval: JSON.stringify(a) };
            if (m.res === 'accept' && a.sourceFeatureId === 'F221') args.displayedDigest = a.detail.decisionDigest;
            if ((await chatPort.action('inboxDecide', args)) === false) throw new Error(tc('inbox.bulk.failedItem'));
          }
        } catch (failure) {
          error = errorText(failure);
        }
        if (epoch !== m.ticket) break;
        group.forEach(function (entry) {
          receipt(entry, error);
        });
        await refresh();
        render(true);
      }
    } catch (failure) {
      if (epoch === m.ticket)
        chosen.forEach(function (entry) {
          if (
            !CS.ib.bulkResults.some(function (r) {
              return r.key === entry.key;
            })
          )
            receipt(entry, errorText(failure));
        });
    } finally {
      CS.ib.bulkRunning = false;
      m.stage = 'result';
      render(true);
    }
    // One result surface works for default and imported themes, including themes without inline receipts.
    return false;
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
  // Legacy imported-theme entry; retire with message-id picks under #2128 (see the compatibility spec).
  A.cafeIbBatch = async function (d) {
    if (CS.ib.bulkRunning) return false;
    service.requireCurrent();
    return A.modal({ v: 'ibBulk', res: d.res });
  };
  MODAL_INIT.ibBulk = function (m) {
    service.requireCurrent();
    m.entries = chatDataCopy(
      m.retry
        ? CS.ib.bulkResults
            .filter(function (r) {
              return r.error;
            })
            .map(function (r) {
              return r.entry;
            })
        : selected(),
    );
    if (m.retry) m.res = CS.ib.bulkLastAction;
    m.owner = service.read().identity.ownerUserId;
    m.ticket = epoch;
    m.used = false;
    m.stage = 'confirm';
  };
  function preview(entry) {
    const a = entry.row.approval,
      mention = entry.row.userMention;
    const ref = entry.row.originalApprovalCard
      ? entry.row.originalApprovalCard.cardRef
      : a && a.navigation.state === 'anchored'
        ? a.navigation.approvalCardRef
        : null;
    const content = [];
    const block = entry.row.originalApprovalCard && entry.row.originalApprovalCard.block;
    if (block && block.bodyMarkdown) content.push(block.bodyMarkdown);
    if (mention) content.push(mention.content);
    if (a && a.detail) {
      if (Array.isArray(a.detail.quotes)) content.push(a.detail.quotes.join(' / '));
      ['quote', 'scene', 'rationale', 'content', 'summary'].forEach(function (field) {
        if (typeof a.detail[field] === 'string' && a.detail[field]) content.push(a.detail[field]);
      });
    }
    const version = mention
      ? 'rev ' + mention.expectedRevision
      : a && a.sourceFeatureId === 'F221'
        ? a.detail && a.detail.decisionDigest
        : a && typeof a.createdAt === 'number'
          ? new Date(a.createdAt).toLocaleString()
          : '';
    return {
      id: entry.key,
      title: tc('inbox.bulk.types.' + entry.type) + ' · ' + entry.title,
      sub: [
        content.join(' / '),
        entry.key,
        ref
          ? ref.threadId + ' / ' + ref.messageId
          : mention
            ? mention.threadId + ' / ' + mention.messageId
            : tc('inbox.bulk.noOrigin'),
        version,
      ]
        .filter(function (v) {
          return v !== undefined && v !== '';
        })
        .join(' · '),
    };
  }
  MODALS.ibBulk = function (m) {
    const counts = {};
    m.entries.forEach(function (entry) {
      counts[entry.type] = (counts[entry.type] || 0) + 1;
    });
    const failed = CS.ib.bulkResults.filter(function (r) {
      return r.error;
    });
    const result = m.stage === 'result';
    return {
      vm: {
        stage: m.stage,
        isResult: result,
        summary: Object.keys(counts)
          .map(function (type) {
            return tc('inbox.bulk.types.' + type) + ' · ' + counts[type];
          })
          .join(' / '),
        items: m.entries.map(preview),
        approving: m.res === 'accept',
        resultSummary: tc('inbox.bulk.result', CS.ib.bulkResults.length - failed.length, failed.length),
        failed: failed.length,
        failures: failed,
        refreshError: CS.ib.bulkRefreshError,
        retryDisabled: !service.confirmed() || CS.ib.bulkRunning || !failed.length,
      },
      submitDisabled:
        !service.confirmed() ||
        m.ticket !== epoch ||
        m.used ||
        CS.ib.bulkRunning ||
        !m.entries.length ||
        m.entries.some(function (entry) {
          return m.res === 'accept' ? !entry.canApprove : !entry.canReject;
        }),
      submit: result
        ? undefined
        : function () {
            return run(m);
          },
    };
  };
  function invalidate() {
    ++epoch;
    CS.ib.apPick = {};
    if (CS.modal && CS.modal.kind === 'ibBulk') CS.modal = null;
  }
  return {
    // A view/session change cancels remaining work; keep the lock until the in-flight writer settles.
    reset: function () {
      invalidate();
      CS.ib.bulk = false;
    },
    invalidate: invalidate,
    resetSession: function () {
      invalidate();
      CS.ib.bulk = false;
      CS.ib.bulkResults = [];
      CS.ib.bulkRefreshError = '';
    },
    decorate: function (row, key) {
      const entry = entries().find(function (r) {
        return r.key === key;
      });
      row.pickKey = key;
      row.picked = selected().some(function (r) {
        return r.key === key;
      });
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
        rejectDisabled:
          !service.confirmed() ||
          CS.ib.bulkRunning ||
          !chosen.length ||
          chosen.some(function (r) {
            return !r.canReject;
          }),
        needsOrigin: chosen.some(function (r) {
          return !!r.row.approval && !r.canApprove;
        }),
        refreshError: CS.ib.bulkRefreshError,
        results: results.length > 0,
        succeeded: results.length - failed.length,
        failed: failed.length,
        retryDisabled: !service.confirmed() || CS.ib.bulkRunning || !failed.length,
        failures: failed,
      };
    },
  };
}
