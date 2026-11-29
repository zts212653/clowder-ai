import { test } from 'node:test';

const contract =
  '2026-10-14 You：如果一定要让我回到原本的chat里点这个needs me的价值就大打折扣。' +
  '信箱保留原卡完整审批，读过不等于批准。' +
  '出处：/thread/thread_mulzdwvps2dh01b3?message=0001791970215754-000303-c366a3af。' +
  '改用法先交You判断。';

/** Keep the real node:test lifecycle; include the accepted usage contract in any failure. */
export function inboxContractTest(name, options, run) {
  return test(`${name} — ${contract}`, options, run);
}
