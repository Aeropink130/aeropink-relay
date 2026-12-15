import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { handleAgentRequest } from '../src/acp/handler.js';
import { JsonRpcPeer } from '../src/acp/jsonrpc.js';
import { cancelledPermission } from '../src/acp/permission.js';
import { createTurnText, stopReasonOf } from '../src/acp/result.js';
import { acpLaunch, interactiveLaunch, launchIsRestricted } from '../src/agents/grok.js';

function peer(): { input: PassThrough; output: PassThrough; text: () => string; client: JsonRpcPeer; permissions: number; closed: { value: boolean } } {
  const input = new PassThrough();
  const output = new PassThrough();
  let raw = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    raw += chunk;
  });
  const permissions = { count: 0 };
  const closed = { value: false };
  const client = new JsonRpcPeer(input, output, {
    onNotification() {
      return undefined;
    },
    onPermission() {
      permissions.count += 1;
    },
    onClose() {
      closed.value = true;
    },
  });
  return { input, output, text: () => raw, client, permissions: permissions.count, closed };
}

describe('ACP client', () => {
  it('answers permission requests with cancelled and refuses other agent methods', async () => {
    expect(cancelledPermission()).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(handleAgentRequest('session/request_permission').permission).toBe(true);
    expect(handleAgentRequest('fs/write_text_file').error?.code).toBe(-32601);
    const fixture = peer();
    fixture.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'p', method: 'session/request_permission', params: { options: [{ optionId: 'allow', kind: 'allow_once' }] } })}\n`);
    fixture.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'f', method: 'fs/write_text_file', params: { path: 'x' } })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.text()).toContain('"outcome":"cancelled"');
    expect(fixture.text()).not.toContain('allow_once');
    expect(fixture.text()).toContain('-32601');
  });

  it('sends one prompt at a time and ignores thoughts', async () => {
    const fixture = peer();
    const first = fixture.client.beginPrompt('sess', 'hola');
    const second = fixture.client.beginPrompt('sess', 'otra');
    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, reason: 'busy' });
    expect(fixture.text().split('session/prompt').length - 1).toBe(1);
    fixture.input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'secreto interno' } } },
    })}\n`);
    fixture.input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'respuesta' } } },
    })}\n`);
    fixture.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })}\n`);
    if (first.ok) {
      await expect(first.done).resolves.toMatchObject({ stopReason: 'end_turn' });
    }
    const turn = createTurnText();
    turn.observe({ update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'secreto interno' } } });
    turn.observe({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'respuesta' } } });
    expect(turn.text()).toEqual({ available: true, text: 'respuesta' });
    turn.clear();
    expect(turn.text().available).toBe(false);
    expect(stopReasonOf({ stopReason: 'cancelled' })).toBe('cancelled');
    expect(stopReasonOf({})).toBeNull();
  });

  it('rejects a write after the stream closes and surfaces rpc errors', async () => {
    const fixture = peer();
    const pending = fixture.client.request('initialize', { protocolVersion: 1 });
    fixture.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'no' } })}\n`);
    await expect(pending).rejects.toThrow(/rpc_error/);
    fixture.input.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.client.beginPrompt('sess', 'tarde')).toMatchObject({ ok: false });
    expect(fixture.client.notify('session/cancel', { sessionId: 'sess' })).toBe(false);
    const broken = new PassThrough();
    const output = new PassThrough();
    output.write = (() => {
      throw new Error('boom');
    }) as typeof output.write;
    const client = new JsonRpcPeer(broken, output, {
      onNotification() {
        return undefined;
      },
      onPermission() {
        return undefined;
      },
      onClose() {
        return undefined;
      },
    });
    expect(client.beginPrompt('sess', 'x')).toEqual({ ok: false, reason: 'write_failed' });
    await expect(client.request('session/list', {})).rejects.toThrow(/boom/);
  });
});

describe('grok launch', () => {
  it('keeps the validated commands and does not bypass permissions', () => {
    expect(interactiveLaunch('C:\\work').args).toEqual(['--permission-mode', 'default']);
    expect(acpLaunch('C:\\work').args).toEqual(['agent', 'stdio']);
    expect(launchIsRestricted(interactiveLaunch('C:\\work'))).toBe(true);
    expect(launchIsRestricted(acpLaunch('C:\\work'))).toBe(true);
    expect(launchIsRestricted({ file: 'grok.exe', args: ['--dangerously-skip-permissions'], cwd: 'C:\\work' })).toBe(false);
  });
});
