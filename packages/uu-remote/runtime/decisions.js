import { randomUUID } from 'node:crypto';

export const PRODUCER_META = Object.freeze({
  F128: { label: '线程提议', endpoint: '/api/proposals', surface: 'approval_hub' },
  F139: { label: '定时任务', endpoint: '/api/schedule-proposals', surface: 'approval_hub' },
  F193: { label: '任务派发', endpoint: '/api/dispatch-proposals', surface: 'approval_hub' },
  F221: { label: '品味偏好', endpoint: '/api/taste-proposals', surface: 'approval_hub' },
  F225: { label: '会话交接', endpoint: '/api/session-handoff', surface: 'approval_hub', feedback: true },
  F231: { label: '成员画像', endpoint: '/api/profile-updates', surface: 'approval_hub' },
  F260: { label: '实体归并', endpoint: '/api/entity-proposals', surface: 'approval_hub' },
  F266: { label: '评测修复', endpoint: '/api/eval-repair-proposals', surface: 'approval_hub' },
  F276: { label: '人物记忆', endpoint: '/api/person-memory-proposals', surface: 'approval_hub', feedback: true },
  F306: { label: '运行确认', endpoint: null, surface: 'origin_card' },
  F321: { label: '记忆更正', endpoint: '/api/event-memory-corrections', surface: 'approval_hub' },
});

function stablePersonMemoryDecisionId(proposalId, action, selectedDraftIds = []) {
  const input = `${proposalId}\0${action}\0${[...selectedDraftIds].sort().join('\0')}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `f276_${action.replace('-', '_')}_${(hash >>> 0).toString(16)}`;
}

function summarizeDetail(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const lines = [];
  for (const key of ['command', 'cmd', 'title', 'targetThreadTitle', 'projectPath', 'cron', 'reason', 'description']) {
    const val = detail[key];
    if (typeof val === 'string' && val.trim()) lines.push(`${key}: ${val.trim()}`);
  }
  if (Array.isArray(detail.drafts) && detail.drafts.length > 0) {
    for (const draft of detail.drafts.slice(0, 4)) {
      if (draft && typeof draft.claim === 'string') lines.push(`• ${draft.claim}`);
    }
  }
  return lines.length > 0 ? lines.join('\n') : null;
}

function extractNavigationThread(nav) {
  if (!nav || typeof nav !== 'object') return { threadId: null, messageId: null };
  const ref = nav.approvalCardRef ?? nav.originRef;
  if (ref?.threadId) return { threadId: ref.threadId, messageId: ref.messageId ?? null };
  return {
    threadId: typeof nav.legacyThreadId === 'string' ? nav.legacyThreadId : null,
    messageId: typeof nav.legacyMessageId === 'string' ? nav.legacyMessageId : null,
  };
}

function projectRuntimeRecord(record, catNames, threadTitles) {
  const req = record?.request;
  if (!req || record.status !== 'pending') return null;
  const interactionId = req.interactionId;
  const catId = req.owner?.catId ?? null;
  const threadId = record.cardRef?.threadId ?? req.owner?.threadId ?? null;
  const base = {
    id: `runtime:${interactionId}`,
    family: 'runtime',
    kind: req.kind === 'question' || req.kind === 'conversation_decision' ? 'question' : 'approval',
    badge: req.kind === 'question' || req.kind === 'conversation_decision' ? '等你回答' : '等你批准',
    interactionId,
    revision: record.revision,
    catId,
    catName: (catId && catNames.get(catId)) || catId || '猫猫',
    threadId,
    threadTitle: (threadId && threadTitles.get(threadId)) || null,
    createdAt: record.createdAt ?? Date.now(),
    summary: req.title ?? req.reason ?? '运行中需要你的确认',
    codePreview: typeof req.command === 'string' ? req.command : typeof req.cwd === 'string' ? req.cwd : null,
  };
  if (req.kind === 'question') {
    return {
      ...base,
      runtimeKind: 'question',
      questions: (req.questions ?? []).map((q) => ({
        id: q.id,
        header: q.header ?? '',
        question: q.question ?? '',
        multiSelect: Boolean(q.multiSelect),
        allowUnanswered: Boolean(q.allowUnanswered),
        options: (q.options ?? []).map((opt) => ({
          label: opt.label,
          description: opt.description ?? '',
        })),
      })),
    };
  }
  if (req.kind === 'conversation_decision') {
    const pres = req.presentation ?? {};
    return {
      ...base,
      runtimeKind: 'conversation_decision',
      summary: pres.title ?? base.summary,
      options: (pres.options ?? []).map((opt) => ({
        id: opt.id,
        label: opt.label,
        description: opt.description ?? '',
      })),
    };
  }
  return {
    ...base,
    runtimeKind: 'decision',
    decisions: (req.decisions ?? []).map((d) => ({
      id: d.id,
      label: d.label ?? (d.outcome === 'accept' ? '批准执行' : '拒绝'),
      outcome: d.outcome ?? 'decline',
    })),
  };
}

export async function listPendingDecisions(upstream, catNames, threadTitles) {
  const [unifiedRes, hubRes] = await Promise.all([
    upstream
      .json('GET', '/api/concierge/work/decisions?view=unified&includeUserMentions=true&limit=20')
      .catch(() => ({ items: [] })),
    upstream.json('GET', '/api/approval-hub/pending').catch(() => ({ items: [] })),
  ]);

  const results = [];
  const seen = new Set();
  const hubItems = Array.isArray(hubRes?.items) ? hubRes.items : [];
  const runtimeIds = new Set();

  for (const item of hubItems) {
    if (!item || typeof item.proposalId !== 'string') continue;
    if (item.sourceFeatureId === 'F306') {
      runtimeIds.add(item.proposalId);
      continue;
    }
    const meta = PRODUCER_META[item.sourceFeatureId] ?? {
      label: item.sourceFeatureId ?? '审批',
      endpoint: '/api/dispatch-proposals',
      surface: 'approval_hub',
    };
    const nav = extractNavigationThread(item.navigation);
    const drafts = Array.isArray(item.detail?.drafts)
      ? item.detail.drafts
          .filter((d) => d && typeof d.draftId === 'string')
          .map((d) => ({ id: d.draftId, label: d.claim ?? d.draftId }))
      : [];
    const key = `hub:${item.sourceFeatureId}:${item.proposalId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      id: key,
      family: 'hub',
      kind: 'approval',
      badge: meta.label,
      proposalId: item.proposalId,
      sourceFeatureId: item.sourceFeatureId,
      decisionMode: item.decisionMode ?? 'approve-reject',
      decisionDigest: typeof item.detail?.decisionDigest === 'string' ? item.detail.decisionDigest : undefined,
      supportsFeedback: Boolean(meta.feedback),
      drafts,
      catId: item.requesterCatId ?? null,
      catName: (item.requesterCatId && catNames.get(item.requesterCatId)) || item.requesterCatId || '猫猫',
      threadId: nav.threadId,
      messageId: nav.messageId,
      threadTitle: (nav.threadId && threadTitles.get(nav.threadId)) || null,
      summary: item.summary ?? '等待你确认操作',
      codePreview: summarizeDetail(item.detail),
      createdAt: item.createdAt ?? 0,
    });
  }

  const unifiedItems = Array.isArray(unifiedRes?.items) ? unifiedRes.items : [];
  for (const row of unifiedItems) {
    if (row?.choiceRequest?.interactionId) runtimeIds.add(row.choiceRequest.interactionId);
    if (row?.runtimeInteraction?.interactionId) runtimeIds.add(row.runtimeInteraction.interactionId);
    if (row?.approval?.sourceFeatureId === 'F306' && row.approval.proposalId) {
      runtimeIds.add(row.approval.proposalId);
    }
    if (row?.kind === 'user_mention' && row.userMention && !row.userMention.handled) {
      const m = row.userMention;
      const key = `mention:${m.messageId}`;
      if (seen.has(key) || !m.threadId || !m.messageId) continue;
      seen.add(key);
      results.push({
        id: key,
        family: 'mention',
        kind: 'mention',
        badge: '@你',
        threadId: m.threadId,
        messageId: m.messageId,
        expectedRevision: typeof m.revision === 'number' ? m.revision : undefined,
        threadTitle: m.threadTitle || threadTitles.get(m.threadId) || null,
        catId: m.catId ?? null,
        catName: (m.catId && catNames.get(m.catId)) || m.catId || '猫猫',
        summary: String(m.content ?? row.summary ?? '').trim() || '猫猫在对话里 @ 了你',
        codePreview: null,
        createdAt: m.timestamp ?? 0,
      });
    }
  }

  const runtimeRecords = await Promise.all(
    [...runtimeIds].slice(0, 12).map((id) =>
      upstream
        .json('GET', `/api/runtime-interactions/${encodeURIComponent(id)}`)
        .then((body) => body?.interaction ?? null)
        .catch(() => null),
    ),
  );
  for (const record of runtimeRecords) {
    const projected = projectRuntimeRecord(record, catNames, threadTitles);
    if (!projected || seen.has(projected.id)) continue;
    seen.add(projected.id);
    results.push(projected);
  }

  return results.sort((a, b) => {
    const rank = (x) => (x.kind === 'approval' || x.kind === 'question' ? 0 : 1);
    return rank(a) - rank(b) || b.createdAt - a.createdAt;
  });
}

export async function decideHubApproval(upstream, input) {
  const { proposalId, sourceFeatureId, action, decisionDigest, feedbackNote, selectedDraftIds } = input;
  if (action !== 'approve' && action !== 'reject') throw new Error('无效的审批动作');
  const meta = PRODUCER_META[sourceFeatureId];
  if (!meta || !meta.endpoint) throw new Error('该审批项需在原消息处理');

  const pending = await upstream.json('GET', '/api/approval-hub/pending');
  const live = (pending?.items ?? []).find(
    (item) => item.proposalId === proposalId && item.sourceFeatureId === sourceFeatureId,
  );
  if (!live) throw new Error('该审批项已被处理或状态已变化，请刷新确认');

  let body;
  if (action === 'approve') {
    if (sourceFeatureId === 'F221') {
      const digest = decisionDigest ?? live.detail?.decisionDigest;
      if (typeof digest === 'string') body = { decisionDigest: digest };
    } else if (sourceFeatureId === 'F276' && live.decisionMode === 'claim-select') {
      const picks =
        Array.isArray(selectedDraftIds) && selectedDraftIds.length > 0
          ? selectedDraftIds
          : (live.detail?.drafts ?? []).map((d) => d.draftId).filter(Boolean);
      if (!picks.length) throw new Error('请至少选择一条要保留的记忆草稿');
      body = {
        decisionId: stablePersonMemoryDecisionId(proposalId, 'approve', picks),
        selectedDraftIds: picks,
      };
    }
  } else {
    const note = typeof feedbackNote === 'string' ? feedbackNote.trim() : '';
    if (sourceFeatureId === 'F276' && live.decisionMode === 'claim-select') {
      body = {
        decisionId: stablePersonMemoryDecisionId(proposalId, 'reject'),
        ...(note ? { feedback: { reasonCode: 'other', note } } : {}),
      };
    } else if (sourceFeatureId === 'F225' && note) {
      body = { feedback: { reasonCode: 'other', note } };
    }
  }

  await upstream.json('POST', `${meta.endpoint}/${encodeURIComponent(proposalId)}/${action}`, body);
  return { ok: true, proposalId, action };
}

export async function respondRuntimeInteraction(upstream, input) {
  const { interactionId, decisionId, answers, selectedIds, customInput } = input;
  if (typeof interactionId !== 'string' || !interactionId.trim()) throw new Error('缺少运行确认标识');
  const fresh = await upstream.json('GET', `/api/runtime-interactions/${encodeURIComponent(interactionId)}`);
  const record = fresh?.interaction;
  if (!record || record.status !== 'pending' || !record.cardRef) {
    throw new Error('该运行确认已结束或状态已更新');
  }
  const req = record.request ?? {};
  if (req.kind === 'conversation_decision') {
    const picks = Array.isArray(selectedIds) ? selectedIds : [];
    await upstream.json('POST', `/api/runtime-interactions/${encodeURIComponent(interactionId)}/conversation-respond`, {
      expectedRevision: record.revision,
      cardRef: record.cardRef,
      operationId: randomUUID(),
      response: {
        kind: 'selection',
        selectedIds: picks,
        ...(typeof customInput === 'string' && customInput.trim() ? { customInput: customInput.trim() } : {}),
      },
    });
    return { ok: true, interactionId };
  }
  const response =
    req.kind === 'question' ? { kind: 'answers', answers: answers ?? {} } : { kind: 'decision', decisionId };
  await upstream.json('POST', `/api/runtime-interactions/${encodeURIComponent(interactionId)}/respond`, {
    cardRef: record.cardRef,
    response,
  });
  return { ok: true, interactionId };
}

export async function resolveUserMention(upstream, input) {
  const { threadId, expectedMessageId, expectedRevision } = input;
  if (typeof threadId !== 'string' || typeof expectedMessageId !== 'string') {
    throw new Error('缺少 @提及 坐标');
  }
  await upstream.json('POST', `/api/concierge/work/mentions/${encodeURIComponent(threadId)}/resolve`, {
    expectedMessageId,
    ...(typeof expectedRevision === 'number' ? { expectedRevision } : {}),
  });
  return { ok: true, threadId, expectedMessageId };
}
