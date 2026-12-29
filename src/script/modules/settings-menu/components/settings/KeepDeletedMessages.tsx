import React from 'react';
import useSettingState from '@hooks/useSettingState';
import { Switch } from '@mantine/core';

const NAME = 'Keep Deleted Messages';
const DESCRIPTION = 'Keep deleted messages visible in chats and restore them when you reopen the chat.';

function KeepDeletedMessages() {
  const [enabled, setEnabled] = useSettingState('KEEP_DELETED_MESSAGES');
  return <Switch label={NAME} description={DESCRIPTION} checked={enabled} onChange={() => setEnabled(!enabled)} />;
}

export default {
  name: NAME,
  description: DESCRIPTION,
  component: KeepDeletedMessages,
};
