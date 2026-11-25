'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'czituch_bot.js'), 'utf8');

test('Twitch IRC reconnect uses bounded exponential retry settings supported by tmi.js', () => {
  const start = source.indexOf('function uruchomTwitch(config)');
  const end = source.indexOf('lifecycle.zarejestruj', start);
  assert.ok(start >= 0 && end > start, 'Twitch IRC client setup should exist');
  const setup = source.slice(start, end);

  assert.match(setup, /reconnect:\s*true/);
  assert.match(setup, /reconnectInterval:\s*5000/);
  assert.match(setup, /maxReconnectInterval:\s*30000/);
  assert.match(setup, /maxReconnectAttempts:\s*Infinity/);
  assert.doesNotMatch(setup, /onAuthenticationFailure/);
});

test('EventSub validates Twitch reconnect URL and passes it through unchanged', () => {
  const start = source.indexOf('function walidujEventSubReconnectUrl(reconnectUrl)');
  const end = source.indexOf('\nfunction podepnijHandleryEventSub', start);
  assert.ok(start >= 0 && end > start, 'EventSub reconnect URL validator should exist');
  const validator = source.slice(start, end);

  assert.match(validator, /parsed\.protocol !== 'wss:'/);
  assert.match(validator, /parsed\.hostname !== 'eventsub\.wss\.twitch\.tv'/);
  assert.match(validator, /return reconnectUrl;/);
  assert.doesNotMatch(validator, /pathname\s*=|search\s*=/);

  const handlerStart = source.indexOf("if (type === 'session_reconnect')");
  const handlerEnd = source.indexOf("if (type === 'notification')", handlerStart);
  const handler = source.slice(handlerStart, handlerEnd);
  assert.match(handler, /new WebSocket\(bezpiecznyReconnectUrl\)/);
});
