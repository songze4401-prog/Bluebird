/// <reference types="jest" />
/**
 * 阶段 5C 二次验收 P1-1（客户端）：幂等键只在同一份制作请求内复用。
 *
 * 旧实现把面板内第一次提交的键一直复用到面板关闭：用户改了需求/文件名/格式/
 * 文件数量后再提交，服务端会把修改后的请求判成「同键不同请求」。现在幂等键与
 * 业务签名绑定：签名不变（原样网络重试）复用；签名变化（任何业务输入改动）换新键。
 */
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import {
  OfficeComposeSheet,
  officeComposeSignature,
} from '../../app/v9/components/chat/OfficeComposeSheet';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

function renderSheet(onSubmit: jest.Mock) {
  return render(
    <V9Provider>
      <OfficeComposeSheet onClose={jest.fn()} onSubmit={onSubmit} />
      <V9Toast />
    </V9Provider>
  );
}

function lastKey(onSubmit: jest.Mock): string {
  const calls = onSubmit.mock.calls;
  return calls[calls.length - 1][0].clientMessageId as string;
}

async function submit(
  utils: Awaited<ReturnType<typeof renderSheet>>,
  onSubmit: jest.Mock,
  expectedCalls: number
) {
  await fireEvent.press(utils.getByTestId('office:compose-submit'));
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(expectedCalls));
}

describe('制作请求签名（officeComposeSignature）', () => {
  it('需求、文件名、格式、文件数量任一变化都产生不同签名', () => {
    const signature = officeComposeSignature('整理会议纪要', [{ name: '纪要.md', format: 'md' }]);
    expect(officeComposeSignature('整理会议纪要', [{ name: '纪要.md', format: 'md' }])).toBe(signature);
    expect(officeComposeSignature('整理会议纪要（改）', [{ name: '纪要.md', format: 'md' }])).not.toBe(signature);
    expect(officeComposeSignature('整理会议纪要', [{ name: '纪要2.md', format: 'md' }])).not.toBe(signature);
    expect(officeComposeSignature('整理会议纪要', [{ name: '纪要.md', format: 'csv' }])).not.toBe(signature);
    expect(
      officeComposeSignature('整理会议纪要', [
        { name: '纪要.md', format: 'md' },
        { name: '行动项.csv', format: 'csv' },
      ])
    ).not.toBe(signature);
  });

  it('首尾空白不影响签名（提交前会 trim）', () => {
    expect(officeComposeSignature(' 整理纪要 ', [{ name: ' a.md ', format: 'md' }])).toBe(
      officeComposeSignature('整理纪要', [{ name: 'a.md', format: 'md' }])
    );
  });
});

describe('制作面板幂等键（OfficeComposeSheet）', () => {
  it('原样重试复用原键；改需求/文件名/格式/数量后换新键', async () => {
    const onSubmit = jest.fn().mockResolvedValue(false);
    const utils = await renderSheet(onSubmit);

    await fireEvent.changeText(utils.getByTestId('office:compose-goal'), '整理会议纪要');
    await submit(utils, onSubmit, 1);
    const original = lastKey(onSubmit);

    // 原样网络重试：同一个键
    await submit(utils, onSubmit, 2);
    expect(lastKey(onSubmit)).toBe(original);

    // 改制作需求 → 新键
    await fireEvent.changeText(
      utils.getByTestId('office:compose-goal'),
      '整理会议纪要（补充行动项）'
    );
    await submit(utils, onSubmit, 3);
    const afterGoal = lastKey(onSubmit);
    expect(afterGoal).not.toBe(original);

    // 改文件名 → 新键
    await fireEvent.changeText(utils.getByTestId('office:file-name:1'), '会议纪要.md');
    await submit(utils, onSubmit, 4);
    const afterName = lastKey(onSubmit);
    expect(afterName).not.toBe(afterGoal);

    // 改格式 → 新键
    await fireEvent.press(utils.getByTestId('office:format:1:csv'));
    await submit(utils, onSubmit, 5);
    const afterFormat = lastKey(onSubmit);
    expect(afterFormat).not.toBe(afterName);

    // 增加文件（数量变化）→ 新键
    await fireEvent.press(utils.getByTestId('office:add-file'));
    await submit(utils, onSubmit, 6);
    expect(lastKey(onSubmit)).not.toBe(afterFormat);

    // 六次提交只有「原样重试」复用，其余五个键互不相同
    const keys = onSubmit.mock.calls.map((call) => call[0].clientMessageId as string);
    expect(new Set(keys).size).toBe(5);
  });
});

describe('阶段 6B：DOCX 模板参与幂等签名', () => {
  it('同一份内容换模板视为新请求（换新幂等键）', () => {
    const minutes = officeComposeSignature('整理纪要', [
      { name: '纪要.docx', format: 'docx', template: 'minutes' },
    ]);
    const report = officeComposeSignature('整理纪要', [
      { name: '纪要.docx', format: 'docx', template: 'report' },
    ]);
    expect(report).not.toBe(minutes);
    // 非 docx 文件没有模板，签名不受影响。
    expect(officeComposeSignature('整理纪要', [{ name: '纪要.md', format: 'md' }])).toBe(
      officeComposeSignature('整理纪要', [{ name: '纪要.md', format: 'md', template: '' }])
    );
  });

  it('6D2B：同源关系与模板变化参与签名，旧无来源请求保持兼容', () => {
    const linked = officeComposeSignature('整理纪要', [
      { name: '纪要.docx', format: 'docx', template: 'minutes', sourceId: 'src_1', withPdf: true },
    ]);
    const independent = officeComposeSignature('整理纪要', [
      { name: '纪要.docx', format: 'docx', template: 'minutes' },
      { name: '纪要.pdf', format: 'pdf', template: 'minutes' },
    ]);
    expect(linked).not.toBe(independent);
    expect(officeComposeSignature('整理纪要', [
      { name: '纪要.docx', format: 'docx', template: 'minutes', sourceId: 'src_1', withPdf: true },
    ])).toBe(linked);
    expect(officeComposeSignature('整理纪要', [
      { name: '纪要.docx', format: 'docx', template: 'minutes', sourceId: 'src_1', withPdf: false },
    ])).not.toBe(linked);
  });
});
