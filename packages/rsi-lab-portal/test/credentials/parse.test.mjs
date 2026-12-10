import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRsiCredentials } from '../../src/credentials/parse.ts';

const agentToken = 'lab_tok_fixture_multilink_01';
const official = 'https://rsi-lab.59-110-94-180.sslip.io';
const custom = 'https://rsi.example.test';
const docs = 'https://docs.example.test/readme';

test('prefers the exact official RSI Lab origin among pasted links', () => {
  assert.deepEqual(
    parseRsiCredentials(`Docs: ${docs}\nOld MCP: ${custom}/mcp\nRSI Lab: ${official}/skill.md\n${agentToken}`),
    { agentToken, portalUrl: official },
  );
});

test('recognizes a single custom RSI endpoint or explicitly named Portal URL', () => {
  assert.deepEqual(parseRsiCredentials(`${custom}/mcp ${agentToken}`), { agentToken, portalUrl: custom });
  assert.deepEqual(
    parseRsiCredentials(`https://custom.example.test/docs ${agentToken}`),
    { agentToken, portalUrl: 'https://custom.example.test' },
  );
  for (const target of [
    `MCP endpoint: ${custom}/mcp`,
    `Portal URL: ${custom}`,
    `RSI Lab 站点地址：${custom}`,
    `RSI Lab\n${custom}`,
  ]) {
    assert.deepEqual(parseRsiCredentials(`${docs}\n${target}\n${agentToken}`), { agentToken, portalUrl: custom });
  }
});

test('rejects ambiguous or incidental links without changing raw-token behavior', () => {
  assert.equal(parseRsiCredentials(`${docs}\n${custom}/mcp\n${agentToken}`), undefined);
  assert.equal(parseRsiCredentials(`${custom}/mcp\nhttps://other.example.test/mcp\n${agentToken}`), undefined);
  assert.equal(parseRsiCredentials(`Portal URL: ${custom}\nMCP endpoint: https://other.example.test/mcp\n${agentToken}`), undefined);
  assert.equal(parseRsiCredentials(`Portal URL: https://user@rsi.example.test\n${agentToken}`), undefined);
  assert.deepEqual(parseRsiCredentials(agentToken), { agentToken });
});
