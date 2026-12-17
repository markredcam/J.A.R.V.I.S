// Unit tests for the Twilio text link, with Twilio's API faked: no network, no Electron. `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.JARVIS_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-twilio-'));
const require = createRequire(import.meta.url);
const Twilio = require('../../src/main/twilio');
const { e164, sayTwiml } = Twilio;
const C = require('../../src/main/config');

const SID = 'AC' + '0'.repeat(32);
const cfg = { twilioAccountSid: SID, twilioAuthToken: 'tok', twilioNumber: '+1 (555) 010-2030', twilioMyNumber: '+15550104050' };

/** A fake orchestrator and a fake Twilio: inbound texts come from `box`, sent ones go to `sent`. */
function rig(box) {
  const orch = new EventEmitter();
  orch.isIdle = true;
  orch.handled = [];
  orch.handle = (text, source) => orch.handled.push([text, source]);
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    let json = {};
    if (u.pathname.endsWith('/Messages.json') && opts.method === 'GET') json = { messages: [...box].reverse() };
    else if (opts.method === 'POST') { sent.push({ path: u.pathname, form: Object.fromEntries(new URLSearchParams(opts.body)) }); json = { sid: 'SM1' }; }
    return { ok: true, status: 200, json: async () => json };
  };
  return { orch, sent, restore: () => { globalThis.fetch = real; } };
}

test('e164() keeps phone numbers and drops anything else', () => {
  assert.equal(e164('+1 (555) 010-2030'), '+15550102030');
  assert.equal(e164('+44 7700 900123'), '+447700900123');
  assert.equal(e164('5550102030'), '');
  assert.equal(e164('hello'), '');
});

test('sayTwiml() escapes the text so it cannot add its own TwiML', () => {
  const t = sayTwiml('Call <Dial>+1900</Dial> & "pay"');
  assert.ok(!t.includes('<Dial>'));
  assert.ok(t.includes('&lt;Dial&gt;') && t.includes('&amp;') && t.includes('&quot;pay&quot;'));
});

test('texts already there at start are not replayed; new ones from your number run, others are ignored', async () => {
  const box = [{ sid: 'SM0', direction: 'inbound', from: '+15550104050', body: 'old one' }];
  const { orch, restore } = rig(box);
  const tw = new Twilio(cfg, orch);
  try {
    await tw.start();
    assert.equal(tw.number, '+15550102030');
    box.push({ sid: 'SM1', direction: 'inbound', from: '+15559999999', body: 'stranger' });
    box.push({ sid: 'SM2', direction: 'inbound', from: '+15550104050', body: 'what is on today?' });
    for (const m of box) if (!tw.seen.has(m.sid)) { tw.seen.add(m.sid); tw.handle(m); }
    assert.deepEqual(orch.handled, [['what is on today?', { kind: 'sms', chat: '+15550104050' }]]);
  } finally { tw.stop(); restore(); }
});

test('replies and pushes only ever go to your own number', async () => {
  const { orch, sent, restore } = rig([]);
  const tw = new Twilio(cfg, orch);
  try {
    await tw.start();
    orch.emit('sms-reply', '+15550104050', '**Two** meetings today.');
    tw.send('+15559999999', 'leak');
    await tw.phone('Reminder, sir: call the bank.');
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0].form, { From: '+15550102030', To: '+15550104050', Body: 'Two meetings today.' });
    assert.ok(sent[1].path.endsWith('/Calls.json') && sent[1].form.Twiml.includes('call the bank'));
  } finally { tw.stop(); restore(); }
});

test('config keeps the Twilio auth token secret and clears a malformed SID', () => {
  assert.ok(C.SECRET_KEYS.has('twilioAuthToken'));
  const c = C.sanitize({ ...C.DEFAULTS, twilioAccountSid: 'nonsense', twilioMyNumber: ' +15550104050 ' });
  assert.equal(c.twilioAccountSid, '');
  assert.equal(c.twilioMyNumber, '+15550104050');
});
