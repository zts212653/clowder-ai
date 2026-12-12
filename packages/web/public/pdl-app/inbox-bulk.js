'use strict';

/* Selection and receipts are local UI state; decisions and mention undo receipts stay with their existing owners. */
function bindInboxBulk(service) {
  let epoch = 0;
  CS.ib.bulk = false;
  CS.ib.bulkRunning = false;
  CS.ib.bulkResults = [];
  CS.ib.bulkRefreshError = '';
  function excerpt(parts) {
    const chars = [];
    for (const part of parts) {
      if (typeof part !== 'string' || !part) continue;
      if (chars.length) chars.push(' ', '/', ' ');
      // Stop reading as soon as the summary is full, without splitting Unicode code points.
      for (const character of part) {
        if (chars.length >= 180) return chars.slice(0, 179).join('') + '…';
        chars.push(character);
      }
    }
    return chars.join('');
  }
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
          title: excerpt([row.summary || m?.content]),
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
          canApprove: !!a && service.canApprove(a) && service.writable(a),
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
  async function refresh(ticket) {
    try {
      await service.load();
      if (epoch === ticket) CS.ib.bulkRefreshError = service.confirmed() ? '' : tc('inboxRefresh.retained');
    } catch (failure) {
      if (epoch === ticket) CS.ib.bulkRefreshError = errorText(failure);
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
  function writeGroups(chosen) {
    const groups = [],
      mentions = [],
      threads = new Set();
    for (const entry of chosen) {
      const mention = entry.row.userMention;
      // The atomic mention writer accepts at most one snapshot per thread.
      if (!mention || threads.has(mention.threadId)) {
        groups.push([entry]);
        continue;
      }
      if (!mentions.length) groups.push(mentions);
      threads.add(mention.threadId);
      mentions.push(entry);
    }
    return groups;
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
    try {
      m.used = true;
      CS.ib.bulkRunning = true;
      CS.ib.bulkLastAction = m.res;
      CS.ib.bulkResults = [];
      CS.ib.bulkRefreshError = '';
      // MODAL_INIT already copied the selection. Group those frozen entries without re-reading the picks.
      const groups = writeGroups(m.entries);
      render(true);
      await refresh(m.ticket);
      while (groups.length && epoch === m.ticket) {
        ready(m.owner, m.ticket, false);
        const group = groups.shift().filter(function (entry) {
          const current = service.currentRow(entry.key);
          if (!current || chatDataEqual(current, entry.row)) return true;
          receipt(entry, tc('mediaReview.conflict'));
          return false;
        });
        if (!group.length) continue;
        let error = '';
        try {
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
          // Only a 409 guarantees the atomic group wrote nothing. Never replay an ambiguous write.
          if (group.length > 1 && failure?.status === 409 && epoch === m.ticket) {
            groups.unshift(...group.map((entry) => [entry]));
            await refresh(m.ticket);
            continue;
          }
          error = errorText(failure);
        }
        if (epoch !== m.ticket) break;
        group.forEach(function (entry) {
          receipt(entry, error);
        });
        await refresh(m.ticket);
        render(true);
      }
    } catch (failure) {
      if (epoch === m.ticket)
        m.entries.forEach(function (entry) {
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
    CS.ib.bulkRefreshError = '';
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
  function* previewContent(row) {
    yield row.originalApprovalCard?.block?.bodyMarkdown;
    yield row.userMention?.content;
    const detail = row.approval?.detail;
    if (!detail) return;
    if (Array.isArray(detail.quotes)) yield* detail.quotes;
    for (const field of ['quote', 'scene', 'rationale', 'content', 'summary']) yield detail[field];
  }
  function preview(entry) {
    const a = entry.row.approval,
      mention = entry.row.userMention;
    const ref = entry.row.originalApprovalCard
      ? entry.row.originalApprovalCard.cardRef
      : a && a.navigation.state === 'anchored'
        ? a.navigation.approvalCardRef
        : null;
    const version = mention
      ? 'rev ' + mention.expectedRevision
      : a && a.sourceFeatureId === 'F221'
        ? a.detail && a.detail.decisionDigest
        : a && typeof a.createdAt === 'number'
          ? new Date(a.createdAt).toLocaleString()
          : '';
    const body = excerpt(previewContent(entry.row));
    return {
      id: entry.key,
      kindLabel: tc('inbox.bulk.types.' + entry.type),
      title: entry.title,
      sub: [
        body === entry.title ? '' : body,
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
      CS.ib.bulkRefreshError = '';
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
