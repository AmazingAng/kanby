const metadataPhases = {
  UserPromptSubmit: 'working',
  PreToolUse: 'working',
  PostToolUse: 'working',
  PermissionRequest: 'attention',
  Stop: 'quiet',
};

export function claudeHookSettings() {
  const command = {
    type: 'command',
    command: 'kanby session hook',
    timeout: 3,
  };
  return {
    hooks: {
      ...Object.fromEntries(
        Object.keys(metadataPhases).map((kind) => [
          kind,
          [{ hooks: [command] }],
        ]),
      ),
      Notification: [
        { matcher: 'idle_prompt|permission_prompt', hooks: [command] },
      ],
    },
  };
}

export async function readClaudePhase(input) {
  let size = 0;
  const chunks = [];
  for await (const chunk of input) {
    size += chunk.length;
    if (size > 1024 * 1024) return;
    chunks.push(chunk);
  }
  const event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (event?.hook_event_name === 'Notification') {
    if (event.notification_type === 'idle_prompt') return 'idle';
    if (event.notification_type === 'permission_prompt') return 'attention';
    return;
  }
  if (Object.hasOwn(metadataPhases, event?.hook_event_name)) {
    return metadataPhases[event.hook_event_name];
  }
}
