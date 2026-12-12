/// <reference types="jest" />

import React from 'react';
import { Text } from 'react-native';
import { render } from '@testing-library/react-native';

import { V9_INITIAL_MESSAGES } from '../../app/v9/data/chat-mock';
import { V9Provider, useV9 } from '../../app/v9/V9Provider';

function Probe() {
  const { chatMessages } = useV9();
  return <Text testID="probe">{chatMessages.length === 0 ? 'empty' : chatMessages[0].text}</Text>;
}

test('演示模式（无数据源）保留模板对话', async () => {
  const view = await render(
    <V9Provider>
      <Probe />
    </V9Provider>
  );

  expect(view.getByTestId('probe').props.children).toBe(V9_INITIAL_MESSAGES[0].text);
});

test('接入真实数据源时首帧为空，不再闪模板对话', async () => {
  const view = await render(
    <V9Provider initialMessages={[]}>
      <Probe />
    </V9Provider>
  );

  expect(view.getByTestId('probe').props.children).toBe('empty');
  expect(view.queryByText(V9_INITIAL_MESSAGES[0].text)).toBeNull();
});
