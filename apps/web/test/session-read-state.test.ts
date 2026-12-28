import { expect, it } from 'vitest';
import { nextMarker } from '../src/state/sessionReadState';

it('baselines existing history, preserves a background reply across replay and only clears on read', () => {
  const initial = nextMarker(undefined, 10, false, false);
  expect(initial.unread).toBe(false);
  const reply = nextMarker(initial, 12, false, false);
  expect(reply.unread).toBe(true);
  expect(nextMarker(reply, 9, false, false)).toEqual(reply);
  const read = nextMarker(reply, 12, false, true);
  expect(read.unread).toBe(false);
  expect(nextMarker(read, 11, false, false)).toEqual(read);
});

it('separates running from unread when final events have the same timestamp', () => {
  const working = nextMarker(undefined, 42, true, false);
  expect(nextMarker(working, 45, true, false).unread).toBe(false);
  expect(nextMarker(working, 42, false, false).unread).toBe(true);
  expect(nextMarker(working, 42, false, true).unread).toBe(false);
});

it.each([46, 160])('flags a replacement reply even if trimming leaves %i entries', count => {
  const initial = nextMarker(undefined, 160, false, false, 'answer-1');
  const reply = nextMarker(initial, count, false, false, 'answer-2');
  expect(reply.unread).toBe(true);
  const read = nextMarker(reply, count, false, true);
  expect(nextMarker(read, count, false, false, 'answer-2').unread).toBe(false);
});
