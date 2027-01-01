import { test } from 'node:test'
import assert from 'node:assert/strict'
import { render } from '../../plugins/team-snapshot/skills/team-snapshot/board.mjs'

const now = Date.UTC(2027, 0, 1)
const agent = { agentId: 'a', displayName: 'Alpha', channel: 'public', activity: 'private-marker', startedAt: new Date(now - 120000).toISOString() }

test('snapshot counts distinct public assignments and excludes private fields', () => {
  const dm = { agentId: 'private-marker', channel: 'dm' }
  const html = render([
    { topicId: 't1', title: '<script>unsafe</script>', activeAgents: [agent, agent, dm], lastMessage: { content: 'private-marker' } },
    { topicId: 't2', title: 'private-marker', activeAgents: [dm] },
    { topicId: 't3', title: 'visible', activeAgents: [{ ...agent, lastEventAt: new Date(now-119999).toISOString() }] },
    { topicId: 't4', title: 'needs help', status: 'needs_reply', statusNote: 'private-marker' }
  ], now)
  assert.doesNotMatch(html, /private-marker|<script>unsafe/)
  assert.match(html, /&lt;script&gt;unsafe/)
  assert.match(html, /1 名公屏成员 · 2 个运行话题 · 1 个静默席位/)
  assert.match(html, /Alpha <i>2/)
  assert.ok(html.includes('needs help') && html.indexOf('needs help') < html.indexOf('visible'))
})

test('a full peer page is marked as potentially incomplete', () => {
  assert.match(render(Array.from({length:100}, (_,i)=>({topicId:String(i)}))), /已达上限/)
  assert.doesNotMatch(render([]), /已达上限/)
})
