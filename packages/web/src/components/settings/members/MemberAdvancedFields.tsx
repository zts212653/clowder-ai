'use client';
import type { ReactNode } from 'react';
import { usesAgyAcp, usesAgyNative } from '../../hub-cat-editor.agy';
import type { HubCatEditorFormState } from '../../hub-cat-editor.model';
import { AgyNativeFields } from '../../hub-cat-editor-agy';
import { MemberCarrierSelect } from '../../hub-cat-editor-carrier';
import { SelectField, TextField } from '../../hub-cat-editor-fields';
import { MemberCopyContext, MemberEditorPresentation } from '../../members/editor-presentation';
import { membersCopy } from '../../members/members.shell-copy';
import type { MemberField } from './MemberAdditionalFields';
import type { MemberText } from './MemberRuntimeFields';

export function MemberAdvancedFields({
  form,
  patch,
  t,
  fields,
  mcpDecisionPending,
}: {
  form: HubCatEditorFormState;
  patch: (change: Partial<HubCatEditorFormState>) => void;
  t: MemberText;
  fields: (items: MemberField[]) => ReactNode;
  /** The legacy member's stored MCP off has no recorded human decision yet. */
  mcpDecisionPending: boolean;
}) {
  const agy = usesAgyNative(form) || usesAgyAcp(form);
  const language = t('zh', 'en') === 'en' ? 'en' : 'zh';
  return (
    <div className="space-y-5">
      <h2 className="text-lg font-semibold">{t('高级接入', 'Advanced connection')}</h2>
      <p className="text-sm text-cafe-secondary">
        {t(
          '接入方式决定协议；启动程序与参数不会自动改变协议。',
          'The adapter defines the protocol. A program name does not change it.',
        )}
      </p>
      <MemberCarrierSelect
        label={t('接入方式', 'Adapter')}
        form={form}
        onChange={(change) => patch({ ...change, acpAgentProvider: null })}
        t={t}
      />
      {agy && (
        <MemberEditorPresentation.Provider value>
          <MemberCopyContext.Provider value={membersCopy[language]}>
            <AgyNativeFields form={form} onChange={patch} language={language} />
          </MemberCopyContext.Provider>
        </MemberEditorPresentation.Provider>
      )}
      {form.acpAgentProvider && (
        <p className="text-sm text-cafe-secondary">
          {t(
            '启动配置由插件管理。请在插件集成中修改对应 client。',
            'The plugin owns launch settings. Edit this client in Plugin integrations.',
          )}
        </p>
      )}
      {form.carrier === 'acp' && !agy && !form.acpAgentProvider && (
        <>
          <TextField
            label={t('启动程序', 'Program')}
            value={form.acpCommand}
            onChange={(acpCommand) => patch({ acpCommand })}
          />
          <TextField
            label={t('启动参数', 'Arguments')}
            value={form.acpStartupArgs}
            onChange={(acpStartupArgs) => patch({ acpStartupArgs })}
          />
          <p className="text-sm text-cafe-secondary">
            {t(
              '含空格的参数使用引号；保留已有 profile。',
              'Quote arguments containing spaces; preserve your existing profile.',
            )}
          </p>
          <SelectField
            label={t('传输', 'Transport')}
            value={form.acpTransport}
            options={[
              { value: 'stdio', label: 'stdio' },
              { value: 'httpstream', label: 'HTTP stream' },
            ]}
            onChange={(value) => patch({ acpTransport: value as 'stdio' | 'httpstream' })}
          />
          {fields([
            ['acpMaxLiveProcesses', '最大进程数', 'Maximum processes'],
            ['acpIdleTtlMinutes', '空闲分钟数', 'Idle timeout (minutes)'],
          ])}
        </>
      )}
      {form.carrier !== 'acp' && !agy && (
        <label className="block text-sm">
          {t('额外 CLI 参数（每行一项）', 'Extra CLI arguments (one per line)')}
          <textarea
            className="mt-2 block min-h-24 w-full rounded-lg bg-[var(--console-field-bg)] p-3"
            value={form.cliConfigArgs.join('\n')}
            onChange={(event) => patch({ cliConfigArgs: event.target.value.split('\n') })}
          />
        </label>
      )}
      {form.clientId === 'opencode' && fields([['provider', '供应商标识', 'Provider ID']])}
      {form.clientId === 'antigravity' && fields([['commandArgs', '启动参数', 'Arguments']])}
      {mcpDecisionPending ? (
        // The stored value alone is not a human decision: before parity
        // `mcpSupport: false` was the seeded default. Saving this member for an
        // unrelated edit must not silently record "off", so the choice is an
        // explicit, visible action (Astra 6.3 review, 2026-12-12).
        <div
          data-testid="member-mcp-legacy-decision"
          className="rounded-xl border border-[var(--console-border-soft)] p-4 text-sm"
        >
          <p className="font-medium">{t('家庭 MCP 工具：尚未明确选择', 'Family MCP tools: no decision recorded')}</p>
          <p className="mt-1 text-cafe-secondary">
            {t(
              '这个成员沿用旧版默认（关闭），还没有记录过明确选择。只改名字不会改变它；记录选择前，成员不会以家庭工具启动。',
              'This member carries the pre-parity default (off) with no recorded decision. A name-only save will not change it; until a decision is recorded the member does not start with family tools.',
            )}
          </p>
          <div className="mt-3 flex flex-wrap gap-3">
            <button
              type="button"
              className="min-h-11 rounded-lg bg-cafe-accent px-4 font-semibold text-[var(--cafe-surface)]"
              onClick={() => patch({ mcpSupport: true, mcpSupportExplicit: true })}
            >
              {t('启用家庭工具', 'Enable family tools')}
            </button>
            <button
              type="button"
              className="min-h-11 rounded-lg border px-4"
              onClick={() => patch({ mcpSupport: false, mcpSupportExplicit: true })}
            >
              {t('确认保持关闭', 'Keep tools off')}
            </button>
          </div>
        </div>
      ) : (
        <label className="flex min-h-11 items-center gap-3 text-sm">
          <input
            type="checkbox"
            checked={form.mcpSupport}
            onChange={(event) => patch({ mcpSupport: event.target.checked, mcpSupportExplicit: true })}
          />
          MCP
        </label>
      )}
      <p className="text-sm text-cafe-secondary">
        {agy
          ? t(
              '个人授权保存在此隔离 Profile 中；保存配置不会登录，也不会调用模型。',
              'Personal authorization stays in this isolated Profile. Saving configuration does not sign in or call a model.',
            )
          : t(
              '已有权限、沙箱和未显示的扩展配置会保留。账号凭据在“账户与密钥”管理。',
              'Existing permissions, sandbox and unlisted extensions are preserved. Manage credentials in Accounts & keys.',
            )}
      </p>
    </div>
  );
}
