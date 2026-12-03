(function () {
  'use strict';

  window.SAPolicy = function ({ $, bridge, node, button, field, select, formActions, notice, refresh }) {
    const modes = [['observe', '仅观察'], ['assist', '协助 · 必要动作确认'], ['auto', '自动 · 限低风险动作'], ['paused', '暂停值守']];
    const threadModes = [['', '跟随值守策略'], ['managed', '纳管'], ['observe', '仅观察'], ['muted', '静默']];
    const levels = [['auto', '自动'], ['confirm', '主理人确认'], ['deny', '禁止']];
    const canAuto = new Set(['post_status_nudge', 'mark_card_blocked', 'escalate_to_board', 'close_stale_tracking', 'reply', 'snooze']);
    const actions = {
      wake_stalled_owner: '唤醒卡住事项的负责人',
      post_status_nudge: '提醒执行成员回报状态',
      mark_card_blocked: '根据证据标记阻塞',
      escalate_to_board: '升级到看板',
      failover_owner_cat: '更换执行成员',
      pause_thread_wip: '暂停会话工作',
      close_stale_tracking: '核实并关闭已经解决的待办',
      promote_priority: '提高优先级',
      desktop_installer_cua: '操作桌面安装程序',
      host_registry_write: '改写 Host 注册信息',
      delete_persistent_storage: '删除持久化数据',
      direct_main_branch_commit: '直接提交到主分支',
      self_review_merge: '自审并合并',
      untracked_host_refactor_pr: '绕过跟踪重构 Host',
      reply: '在指挥台回复',
      route_work: '委托或推进工作',
      snooze: '暂缓待办',
    };
    let current = 0;

    function number(value, min, max, required = true) {
      return Object.assign(node('input', 'input'), { type: 'number', min, max, value: value ?? '', required });
    }

    function heading(title, body) {
      const section = node('section', 'policy-card');
      section.append(node('h2', 'side-title', title), body);
      return section;
    }

    function render(data, threads) {
      const { policy, revision, scope } = data;
      const titles = new Map(threads.map((thread) => [thread.id, thread.title]));
      const form = node('form', 'policy-form');
      const roster = node('dl', 'scope-grid');
      for (const [label, value] of [
        ['助手名称', scope.name], ['协调成员', scope.coordinatorId],
        ['执行成员', scope.workerIds.join('、')], ['允许处理的工作', scope.responsibility],
        ['监听会话', scope.threadIds.map((id) => titles.get(id) || id).join('、')],
      ]) {
        const part = node('div', '');
        part.append(node('dt', '', label), node('dd', '', value || '未配置'));
        roster.append(part);
      }
      const identity = heading('插件配置', roster);
      identity.append(node('p', 'side-note', '在 Host 的插件设置中调整助手、成员和监听范围。'));

      const configuration = node('div', 'config-grid');
      const mode = select(modes, policy.mode);
      const limit = number(policy.wipLimit, 2, 20);
      const cooldown = number(policy.cooldownMinutes, 0, 1440);
      const max = number(policy.dailyMaxCoordinatorWakes, 0, 1000);
      configuration.append(field('值守模式', mode), field('并行工作上限', limit),
        field('同一事项唤醒冷却（分钟）', cooldown), field('每日协调成员唤醒上限', max));
      const thresholds = Object.entries(policy.stallThresholdMinutes).map(([key, value]) => [key, number(value, 1, 10080)]);
      thresholds.forEach(([key, input]) => configuration.append(field(key + ' 停滞阈值（分钟）', input)));
      const patrol = heading('值守策略', configuration);
      patrol.append(node('p', 'side-note', '巡检按 30 秒间隔重核证据和待办状态。这一步不调用模型。'));

      const sessionList = node('div', 'policy-rows');
      const sessions = scope.threadIds.map((id) => {
        const rule = policy.sessionRules[id];
        const row = node('div', 'policy-row');
        const title = titles.get(id) || id;
        const selected = select(threadModes, rule?.mode || '');
        const threshold = number(rule?.stallThresholdOverrideMinutes, 1, 10080, false);
        threshold.placeholder = '沿用全局阈值';
        row.append(node('strong', '', title), field('会话模式', selected), field('停滞阈值（分钟）', threshold));
        sessionList.append(row);
        return { id, mode: selected, threshold, existing: rule };
      });
      if (!sessions.length) sessionList.append(node('p', 'side-note', '请先在插件设置中选择监听会话。'));

      const actionList = node('div', 'policy-rows');
      const permissions = Object.entries(policy.actionPolicy.actionAuthorizationMap).map(([id, value]) => {
        const locked = policy.actionPolicy.lockedDenyActions.includes(id);
        const choices = locked ? [['deny', '锁定禁止']] : levels.filter(([level]) => level !== 'auto' || canAuto.has(id));
        const setting = select(choices, value);
        setting.disabled = locked;
        const row = node('div', 'policy-action');
        row.append(field(actions[id] || id, setting));
        actionList.append(row);
        return [id, setting];
      });

      form.append(identity, patrol, heading('会话监督规则', sessionList), heading('动作授权', actionList));
      formActions(form, '保存值守策略', async () => {
        const updated = await bridge.request({
          op: 'set_policy', expectedRevision: revision,
          policy: { ...policy, mode: mode.value, wipLimit: limit.valueAsNumber, cooldownMinutes: cooldown.valueAsNumber,
            dailyMaxCoordinatorWakes: max.valueAsNumber,
            stallThresholdMinutes: Object.fromEntries(thresholds.map(([id, input]) => [id, input.valueAsNumber])),
            sessionRules: Object.fromEntries(sessions.filter((session) => session.mode.value || session.threshold.value).map((session) =>
              [session.id, { ...session.existing, threadId: session.id, mode: session.mode.value || 'managed',
                stallThresholdOverrideMinutes: session.threshold.value ? session.threshold.valueAsNumber : undefined }])),
            actionPolicy: { ...policy.actionPolicy,
              actionAuthorizationMap: Object.fromEntries(permissions.map(([id, input]) => [id, input.value])) },
          },
        });
        render(updated, threads);
        await refresh();
        notice('已保存值守策略。');
      });
      $('policy-content').replaceChildren(form);
    }

    async function show() {
      const sequence = ++current;
      const content = $('policy-content');
      content.replaceChildren(node('p', 'side-note', '正在读取值守策略…'));
      try {
        const [data, board] = await Promise.all([bridge.request({ op: 'get_policy' }), bridge.request({ op: 'board' }).catch(() => null)]);
        if (sequence === current) render(data, board?.threads || []);
      } catch (error) {
        if (sequence === current) content.replaceChildren(node('p', 'hint error', error.message));
      }
    }

    $('policy-refresh').replaceWith(Object.assign(button('刷新', show), { id: 'policy-refresh' }));
    return { show };
  };
})();
