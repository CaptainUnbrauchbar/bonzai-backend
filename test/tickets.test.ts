import { describe, expect, it } from 'vitest';
import { createTicketStore, TICKET_TTL_MS } from '../src/lib/tickets.ts';

const PATH = '/api/printer/live';

function clock(start = 1_000_000) {
  let at = start;
  return { now: () => at, advance: (ms: number) => (at += ms) };
}

describe('tickets for WebSockets', () => {
  it('issues random, URL-safe tickets that expire after 30 s', () => {
    const time = clock();
    const store = createTicketStore({ now: time.now });

    const a = store.issue('admin', PATH);
    const b = store.issue('admin', PATH);

    expect(a.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.ticket).not.toBe(b.ticket);
    expect(a.expiresAt).toBe(time.now() + TICKET_TTL_MS);
    expect(store.size).toBe(2);
  });

  it('gives back the kind of token that fetched it', () => {
    const store = createTicketStore();

    expect(store.redeem(store.issue('panel', PATH).ticket, PATH)?.role).toBe('panel');
    expect(store.redeem(store.issue('admin', PATH).ticket, PATH)?.role).toBe('admin');
  });

  it('keeps the language of the request that fetched it, if one was given', () => {
    const store = createTicketStore();

    expect(store.redeem(store.issue('panel', PATH, 'de').ticket, PATH)).toEqual({
      role: 'panel',
      language: 'de',
    });
    expect(store.redeem(store.issue('admin', PATH).ticket, PATH)).toEqual({ role: 'admin', language: null });
  });

  it('is valid once', () => {
    const store = createTicketStore();
    const { ticket } = store.issue('admin', PATH);

    expect(store.redeem(ticket, PATH)?.role).toBe('admin');
    expect(store.redeem(ticket, PATH)).toBeNull();
    expect(store.size).toBe(0);
  });

  it('is void once expired', () => {
    const time = clock();
    const store = createTicketStore({ now: time.now });
    const early = store.issue('admin', PATH);
    const late = store.issue('admin', PATH);

    time.advance(TICKET_TTL_MS - 1);
    expect(store.redeem(early.ticket, PATH)?.role).toBe('admin');
    time.advance(1);
    expect(store.redeem(late.ticket, PATH)).toBeNull();
  });

  it('is valid for its path only, and used up by a try on another', () => {
    const store = createTicketStore();
    const { ticket } = store.issue('admin', PATH);

    expect(store.redeem(ticket, '/api/printer')).toBeNull();
    expect(store.redeem(ticket, PATH)).toBeNull();
  });

  it('knows no ticket it did not issue', () => {
    expect(createTicketStore().redeem('made-up', PATH)).toBeNull();
  });

  it('keeps a bounded number waiting and drops the oldest first', () => {
    const store = createTicketStore({ max: 3 });
    const tickets = [1, 2, 3, 4].map(() => store.issue('admin', PATH).ticket);

    expect(store.size).toBe(3);
    expect(store.redeem(tickets[0] ?? '', PATH)).toBeNull();
    expect(store.redeem(tickets[3] ?? '', PATH)?.role).toBe('admin');
  });

  it('forgets expired tickets', () => {
    const time = clock();
    const store = createTicketStore({ now: time.now });
    store.issue('admin', PATH);

    time.advance(TICKET_TTL_MS);
    expect(store.size).toBe(0);
  });
});
