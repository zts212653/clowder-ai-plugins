// Protocol fixture for the real SDK. It never calls a model or writes sessions.
if (process.argv.includes('--version')) {
  console.log('2.1.312 (Claude Code)');
} else {
  const readline = require('node:readline');
  const session = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';
  const send = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const event = JSON.parse(line);
    if (event.type === 'control_request') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: event.request_id,
          response: {
            commands: [],
            models: [{ value: 'claude-fixture', displayName: 'Fixture', description: 'Protocol fixture' }],
            account: {},
            output_style: 'default',
          },
        },
      });
    } else if (event.type === 'user') {
      send({ type: 'system', subtype: 'init', session_id: session, model: 'fixture', tools: [] });
      send({ type: 'system', subtype: 'session_state_changed', state: 'running', session_id: session });
      const prompt = event.message?.content?.[0]?.text;
      const background = prompt?.startsWith('background-');
      const task = { task_id: 'child', task_type: 'local_agent', description: 'research' };
      const tasks = (value) => send({ type: 'system', subtype: 'background_tasks_changed', session_id: session, tasks: value });
      const report = () => send({ type: 'system', subtype: 'task_notification', session_id: session, task_id: task.task_id, status: 'completed' });
      if (background) tasks([task]);
      const handoff = event.message?.content?.some((block) => block.text === 'handoff boundary fixture');
      if (handoff) {
        send({
          type: 'assistant',
          session_id: session,
          message: { id: 'handoff-lead', role: 'assistant', content: [{ type: 'text', text: 'progress' }] },
        });
      }
      if (event.message?.content?.some((block) => block.text === 'public narration fixture')) {
        send({
          type: 'assistant',
          session_id: session,
          narration_block_indexes: [1, 1, '0', 100],
          message: {
            id: 'narration-fixture',
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'sdk-private must not appear' },
              { type: 'thinking', thinking: 'sdk public narration' },
              { type: 'thinking', thinking: 'unmarked must not appear' },
            ],
          },
        });
      }
      send({
        type: 'assistant',
        session_id: session,
        message: {
          id: 'external-fixture',
          role: 'assistant',
          content: [{ type: 'text', text: handoff ? '@codex\nplease continue' : 'external-runtime-used' }],
        },
      });
      send({
        type: 'result',
        subtype: 'success',
        session_id: session,
        result: 'external-runtime-used',
        is_error: false,
        duration_ms: 1,
        duration_api_ms: 0,
        num_turns: 1,
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        user_message_uuids: [event.uuid],
        queued_turn_count: 0,
      });
      if (prompt === 'background-disconnect') {
        process.stdout.end(() => process.exit(0));
        return;
      }
      if (background) {
        if (prompt === 'background-level-first') {
          tasks([]);
          report();
        } else {
          report();
          tasks([]);
        }
        send({
          type: 'assistant',
          session_id: session,
          message: { id: 'background-report', role: 'assistant', content: [{ type: 'text', text: 'parent collected the report' }] },
        });
        send({ type: 'result', subtype: 'success', session_id: session, origin: { kind: 'task-notification' }, queued_turn_count: 0 });
      }
      send({ type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: session });
    }
  });
}
