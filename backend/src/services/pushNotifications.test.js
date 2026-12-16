import { describe, it, expect, vi, beforeEach } from 'vitest';
import https from 'https';

// GHSA-rwg5-8jvj-cpr8: a push endpoint's name is checked when the device subscribes, then looked up
// again when a notification is sent. Each send has to check it again and connect only to what the
// check approved, or a name re-pointed at an internal address in between gets the POST.
process.env.VAPID_PUBLIC_KEY = 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM';
process.env.VAPID_PRIVATE_KEY = 'tUxbf-Mp0oNVwGXlKm2DuzRGnSF1L6hxPCxsjKEydzI';
process.env.VAPID_SUBJECT = 'mailto:test@example.invalid';

vi.mock('dns', () => ({
  promises: {
    resolve4: vi.fn().mockResolvedValue([]),
    resolve6: vi.fn().mockResolvedValue([]),
    lookup: vi.fn().mockRejectedValue(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })),
  },
}));
const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('./db.js', () => ({ query }));
const { sendNotification } = vi.hoisted(() => ({ sendNotification: vi.fn(async () => ({ statusCode: 201 })) }));
vi.mock('web-push', () => ({ default: { setVapidDetails: vi.fn(), sendNotification } }));

const { promises: dns } = await import('dns');
const { sendPushToUser, pushAgentFor } = await import('./pushNotifications.js');

const SUB = { id: 1, endpoint: 'https://push.rebind.example/send/abc', p256dh: 'k', auth: 'a' };
const lookupThrough = agent => new Promise((resolve, reject) =>
  agent.options.lookup('push.rebind.example', {}, (err, address) => (err ? reject(err) : resolve(address))));

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  dns.resolve4.mockReset().mockResolvedValue([]);
  dns.resolve6.mockReset().mockResolvedValue([]);
  dns.lookup.mockReset().mockRejectedValue(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
  query.mockReset().mockImplementation(async sql => (sql.startsWith('SELECT') ? { rows: [SUB] } : { rowCount: 0 }));
  sendNotification.mockClear();
});

describe('sending a push notification', () => {
  it('connects only to the addresses checked for this send', async () => {
    dns.resolve4.mockResolvedValue(['93.184.215.14']);
    await sendPushToUser('u1', { title: 'New mail' });
    expect(sendNotification).toHaveBeenCalledTimes(1);
    const { agent } = sendNotification.mock.calls[0][2];
    expect(agent).toBeInstanceOf(https.Agent);
    // The name now points elsewhere: the connection still gets the address that was checked.
    dns.resolve4.mockResolvedValue(['10.0.0.5']);
    expect(await lookupThrough(agent)).toBe('93.184.215.14');
  });

  it('is not sent when the name now points at an internal address, though it passed when subscribed', async () => {
    dns.resolve4.mockResolvedValue(['172.27.0.6']);
    await sendPushToUser('u1', { title: 'New mail' });
    expect(sendNotification).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([sql]) => sql.startsWith('DELETE'))).toBe(false);
  });

  it('is not sent to a name only the system resolver knows, when that is internal', async () => {
    dns.lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    await sendPushToUser('u1', { title: 'New mail' });
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it('is not sent to a name that does not resolve, which the request would look up unchecked', async () => {
    await sendPushToUser('u1', { title: 'New mail' });
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it('one refused endpoint does not stop the others', async () => {
    query.mockImplementation(async sql => (sql.startsWith('SELECT')
      ? { rows: [SUB, { ...SUB, id: 2, endpoint: 'https://fcm.googleapis.com/fcm/send/x' }] } : { rowCount: 0 }));
    dns.resolve4.mockImplementation(async host => (host === 'fcm.googleapis.com' ? ['142.250.80.10'] : ['10.1.2.3']));
    await sendPushToUser('u1', { title: 'New mail' });
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(sendNotification.mock.calls[0][0].endpoint).toBe('https://fcm.googleapis.com/fcm/send/x');
  });
});

describe('pushAgentFor', () => {
  it('refuses an internal IP literal and needs no lookup for a public one', async () => {
    await expect(pushAgentFor('https://10.0.0.1/x')).rejects.toThrow();
    await expect(pushAgentFor('https://93.184.215.14/x')).resolves.toBeUndefined();
  });
});
