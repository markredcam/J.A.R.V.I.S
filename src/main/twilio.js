// Talk to JARVIS by text message, through a Twilio phone number. Polls Twilio's REST API for new
// messages to that number (no public URL or webhook needed), answers ONE allowed mobile number by
// SMS, and can phone that number and read a reminder out when JARVIS is asleep.
//
// Security: texts from any other number are logged and ignored, never answered (each answer costs
// money and would tell a stranger the number is live). With no number of yours set, nothing runs.
const EventEmitter = require('events');
const { log, clean } = require('./util');

const API = 'https://api.twilio.com/2010-04-01';
const POLL_MS = 5000;
const SMS_MAX = 1500;  // Twilio's limit is 1600 characters; keep room for the "(1/2)" style splits carriers add

/** "+1 (555) 010-2030" → "+15550102030"; anything not a phone number → "". */
function e164(n) {
  const s = String(n || '').replace(/[\s().-]/g, '');
  return /^\+[1-9]\d{6,14}$/.test(s) ? s : '';
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** TwiML that reads the text out twice, the way a phone message is left. */
function sayTwiml(text, voice = 'Polly.Brian') {
  const t = xml(String(text).slice(0, 1500));
  return `<Response><Say voice="${xml(voice)}">${t}</Say><Pause length="1"/><Say voice="${xml(voice)}">Again: ${t}</Say></Response>`;
}

class Twilio extends EventEmitter {
  constructor(cfg, orch) {
    super();
    this.cfg = cfg;
    this.orch = orch;
    this.sid = String(cfg.twilioAccountSid || '').trim();
    this.token = String(cfg.twilioAuthToken || '').trim();
    this.number = e164(cfg.twilioNumber);
    this.mine = e164(cfg.twilioMyNumber);
    this.seen = new Set();
    this.queue = [];
    this.dispatching = false;
    this.status = 'off';
  }

  get auth() { return 'Basic ' + Buffer.from(`${this.sid}:${this.token}`).toString('base64'); }

  async start() {
    if (this.running) return;
    if (!this.sid || !this.token) return;
    if (!this.number) { this.setStatus('no Twilio number set'); return; }
    this.running = true;
    this.orch.on('sms-reply', (to, text) => this.reply(to, text));
    const acct = await this.call('GET', `/Accounts/${this.sid}.json`);
    if (!acct || acct.status === 401 || acct.status === 404) {
      log('twilio: account SID or auth token rejected');
      this.setStatus('invalid credentials');
      this.running = false;
      return;
    }
    // What is already there was sent before this start: never replay it.
    for (const m of await this.inbound()) this.seen.add(m.sid);
    log(`twilio: connected, number ${this.number}, locked to ${this.mine || 'nobody yet'}`);
    this.setStatus(this.mine ? this.number : `${this.number} (set your mobile number)`);
    this.poll();
  }

  setStatus(s) { this.status = s; this.emit('status', s); }

  /** Messages to JARVIS's number from today and yesterday (Twilio filters by whole days, UTC). */
  async inbound() {
    const since = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const q = new URLSearchParams({ To: this.number, 'DateSent>': since, PageSize: '50' });
    const r = await this.call('GET', `/Accounts/${this.sid}/Messages.json?${q}`);
    return ((r && r.json && r.json.messages) || []).filter((m) => m.direction === 'inbound');
  }

  async poll() {
    while (this.running) {
      const list = await this.inbound();
      // Oldest first, so a burst of texts runs in the order they were sent.
      for (const m of list.reverse()) {
        if (this.seen.has(m.sid)) continue;
        this.seen.add(m.sid);
        this.handle(m);
      }
      if (this.seen.size > 2000) this.seen = new Set([...this.seen].slice(-500));
      await new Promise((r) => { const t = setTimeout(r, POLL_MS); if (t.unref) t.unref(); });
    }
  }

  handle(m) {
    const from = e164(m.from);
    const body = String(m.body || '').trim();
    if (!this.mine) { log(`twilio: text from ${from} ignored: no mobile number of yours is set`); return; }
    if (from !== this.mine) { log(`twilio: ignored text from ${from}`); return; }
    if (!body) return;
    log(`twilio: text '${body.slice(0, 80)}'`);
    this.queue.push([from, body.slice(0, 4000)]);
    this.dispatch();
  }

  // Waits for JARVIS to be free, checking every half second, but only while texts are waiting.
  dispatch() {
    if (this.queue.length && !this.ticker) this.ticker = setInterval(() => this.dispatch(), 500);
    else if (!this.queue.length && this.ticker) { clearInterval(this.ticker); this.ticker = null; }
    if (this.dispatching || !this.queue.length || !this.orch.isIdle) return;
    const [from, text] = this.queue.shift();
    this.dispatching = true;
    this.orch.handle(text, { kind: 'sms', chat: from });
  }

  reply(to, text) {
    this.dispatching = false;
    const t = clean(String(text || '')).trim();
    if (t) this.send(to, t);
  }

  /** A text to your own number; nothing when it isn't set. */
  send(to, text) {
    const dest = e164(to) || this.mine;
    if (!this.running || !dest || dest !== this.mine) return null;
    return this.call('POST', `/Accounts/${this.sid}/Messages.json`, { From: this.number, To: dest, Body: String(text).slice(0, SMS_MAX) });
  }

  /** Phone your number and read the text out. */
  phone(text) {
    if (!this.running || !this.mine) return null;
    log('twilio: calling you with a message');
    return this.call('POST', `/Accounts/${this.sid}/Calls.json`, { From: this.number, To: this.mine, Twiml: sayTwiml(clean(text)) });
  }

  async call(method, p, form) {
    try {
      const res = await fetch(API + p, {
        method,
        headers: { authorization: this.auth, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
        body: form ? new URLSearchParams(form).toString() : undefined,
        signal: AbortSignal.timeout(15000),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) log(`twilio: ${method} ${p.split('?')[0].replace(this.sid, 'AC…')}: HTTP ${res.status} ${(json && json.message) || ''}`);
      return { status: res.status, json };
    } catch (e) {
      log(`twilio: ${method} failed: ${e.message}`);
      return null;
    }
  }

  stop() { this.running = false; clearInterval(this.ticker); this.ticker = null; }
}

module.exports = Twilio;
module.exports.e164 = e164;
module.exports.sayTwiml = sayTwiml;
