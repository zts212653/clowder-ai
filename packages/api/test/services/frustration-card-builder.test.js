import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

/**
 * F222: frustration card data contract.
 *
 * The card is the only surface that turns a detected friction signal into a
 * quiet, actionable inline diagnostic. These tests pin the split between the
 * first screen (headline + hint) and the folded details (reason code / logs /
 * recent messages), and the removal of empty-content emoji rows.
 */

let buildFrustrationIssueCard;

beforeEach(async () => {
  const builder = await import('../../dist/domains/cats/services/frustration/frustration-card-builder.js');
  buildFrustrationIssueCard = builder.buildFrustrationIssueCard;
});

function issue(overrides = {}) {
  return {
    issueId: 'fi_card',
    status: 'draft',
    threadId: 'thread-1',
    userId: 'user-1',
    catId: 'cat-test',
    signalType: 'cli_error',
    signalDetail: {},
    context: { recentMessages: [] },
    createdAt: Date.now(),
    ...overrides,
  };
}

describe('F222 card builder: first screen', () => {
  it('uses the reason label in the headline for cli_error', () => {
    for (const [reasonCode, label] of [
      ['quota_exceeded', 'API 配额超限'],
      ['auth_failed', '登录状态失效'],
      ['network_error', '网络连接异常'],
      ['incompatible_cli_arguments', 'CLI 参数不兼容'],
    ]) {
      const card = buildFrustrationIssueCard(issue({ signalDetail: { reasonCode } }));
      assert.equal(card.title, `检测到异常 · ${label}`);
    }
  });

  it('prefers publicHint over the built-in fallback hint', () => {
    const card = buildFrustrationIssueCard(
      issue({
        signalDetail: {
          reasonCode: 'quota_exceeded',
          publicSummary: 'API 配额已用尽。',
          publicHint: '等额度重置，或切换账号。',
        },
      }),
    );
    assert.equal(card.bodyMarkdown, '等额度重置，或切换账号。');
  });

  it('falls back to a concrete next step when the runtime has no hint', () => {
    const card = buildFrustrationIssueCard(issue({ signalDetail: { reasonCode: 'quota_exceeded' } }));
    assert.match(card.bodyMarkdown, /额度重置/);
  });

  it('keeps the hint out of the folded details (no duplicate wording)', () => {
    const card = buildFrustrationIssueCard(
      issue({
        signalDetail: {
          reasonCode: 'auth_failed',
          publicSummary: '登录状态失效。',
          publicHint: '重新登录后再试。',
        },
      }),
    );
    assert.equal(card.bodyMarkdown, '重新登录后再试。');
    assert.ok(!card.meta.detailsMarkdown.includes('重新登录后再试。'));
  });
});

describe('F222 card builder: empty content filtering', () => {
  it('drops empty and whitespace-only messages instead of drawing emoji-only rows', () => {
    const card = buildFrustrationIssueCard(
      issue({
        context: {
          recentMessages: [
            { role: 'user', content: '把方案改成三页。', timestamp: 1 },
            { role: 'cat', content: '   ', timestamp: 2 },
            { role: 'cat', content: '', timestamp: 3 },
            { role: 'system', content: '\n\t', timestamp: 4 },
            { role: 'cat', content: '收到，我看一下。', timestamp: 5 },
          ],
          errorLogs: 'Error: 429',
        },
      }),
    );
    assert.match(card.meta.detailsMarkdown, /你：把方案改成三页。/);
    assert.match(card.meta.detailsMarkdown, /成员：收到，我看一下。/);
    assert.equal(card.meta.contextCount, 2);
    assert.ok(!/🐱|👤|⚙️|❓/u.test(card.meta.detailsMarkdown));
    assert.ok(!/成员：\s*$/mu.test(card.meta.detailsMarkdown));
  });

  it('omits the recent-conversation section entirely when no message has text', () => {
    const card = buildFrustrationIssueCard(
      issue({
        context: {
          recentMessages: [
            { role: 'user', content: '', timestamp: 1 },
            { role: 'cat', content: '   ', timestamp: 2 },
          ],
        },
      }),
    );
    assert.equal(card.meta.contextCount, 0);
    assert.ok(!card.meta.detailsMarkdown.includes('最近对话'));
    assert.equal(card.meta.detailsMarkdown, '');
  });
});

describe('F222 card builder: folded details', () => {
  it('collects reason code, truncated logs and at most three substantive messages', () => {
    const card = buildFrustrationIssueCard(
      issue({
        signalDetail: { reasonCode: 'quota_exceeded', publicSummary: '配额用尽。' },
        context: {
          recentMessages: [
            { role: 'user', content: '一', timestamp: 1 },
            { role: 'user', content: '   ', timestamp: 2 },
            { role: 'cat', content: '二', timestamp: 3 },
            { role: 'system', content: '三', timestamp: 4 },
            { role: 'user', content: '四', timestamp: 5 },
          ],
          errorLogs: `Error: 429\n${'quota window exhausted\n'.repeat(80)}`,
        },
      }),
    );
    const details = card.meta.detailsMarkdown;
    assert.match(details, /\*\*错误码\*\*：`quota_exceeded`/);
    assert.match(details, /\*\*日志摘要\*\*/);
    assert.match(details, /\*\*最近对话\*\*/);
    assert.equal(card.meta.contextCount, 3);
    assert.ok(!details.includes('你：四'), 'only the newest three substantive messages are kept');
    assert.ok(details.length < 2_000, 'diagnostics stay bounded');
  });

  it('normalizes multi-line message content to one row', () => {
    const card = buildFrustrationIssueCard(
      issue({
        context: {
          recentMessages: [{ role: 'user', content: '第一行\n第二行\r\n第三行', timestamp: 1 }],
        },
      }),
    );
    assert.match(card.meta.detailsMarkdown, /- 你：第一行 第二行 第三行/);
  });
});

describe('F222 card builder: every signal type', () => {
  const cases = {
    cli_error: { title: /检测到异常/, body: /重试|登录|额度|网络|拆小/ },
    cancel_burst: { title: '操作被反复中断', body: /拒绝/ },
    text_frustration: { title: '检测到重复的负面反馈', body: /历史记录/ },
    a2a_timeout: { title: '成员响应超时', body: /重试/ },
    retry_burst: { title: '检测到重复发送', body: /历史记录/ },
    user_report: { title: '记录这次问题', body: /反馈池/ },
  };

  for (const [signalType, expected] of Object.entries(cases)) {
    it(`${signalType} has a headline, a hint and the stable meta contract`, () => {
      const card = buildFrustrationIssueCard(
        issue({
          signalType,
          signalDetail:
            signalType === 'cli_error'
              ? { reasonCode: 'network_error' }
              : signalType === 'a2a_timeout'
                ? { targetCatId: 'opus', elapsedMs: 90_000 }
                : {},
        }),
      );
      if (expected.title instanceof RegExp) assert.match(card.title, expected.title);
      else assert.equal(card.title, expected.title);
      assert.match(card.bodyMarkdown, expected.body);
      assert.equal(card.kind, 'card');
      assert.equal(card.v, 1);
      assert.equal(card.tone, 'warning');
      assert.equal(card.meta.kind, 'frustration_auto_issue');
      assert.equal(card.meta.signalType, signalType);
      assert.equal(card.meta.issueId, 'fi_card');
      assert.equal(typeof card.meta.detailsMarkdown, 'string');
      assert.equal(typeof card.meta.contextCount, 'number');
      assert.equal(card.fields, undefined, 'the old KV field wall is gone');
    });
  }
});
