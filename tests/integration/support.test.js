import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, registerCustomer, createStaff } from '../helpers.js';

let srv, customer, stranger, support;

before(async () => {
  srv = await startServer();
  customer = await registerCustomer(srv.base);
  stranger = await registerCustomer(srv.base);
  support = await createStaff(srv.base, ['support_agent']);
});
after(() => srv.close());

async function rawUpload(client, path, mime, filename, bytes) {
  const staff = path.startsWith('/api/v1/admin');
  const csrf = client.jar[staff ? 'zb_staff_csrf' : 'zb_csrf'];
  const cookie = Object.entries(client.jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const response = await fetch(srv.base + path, {
    method: 'POST',
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(csrf ? { 'x-csrf-token': csrf } : {}),
      'content-type': mime,
      'x-file-name': encodeURIComponent(filename),
    },
    body: bytes,
  });
  return { status: response.status, body: await response.json() };
}

test('customer and staff can securely exchange messages and manage a support conversation', async () => {
  const created = await customer.client.post('/api/v1/support/conversations', {
    subject: 'Card access question', category: 'account', message: 'I cannot view my account details.'
  });
  assert.equal(created.status, 201);
  const id = created.body.conversation.id;

  const queue = await support.client.get('/api/v1/admin/support/conversations?status=open');
  assert.equal(queue.status, 200);
  assert.equal(queue.body.conversations.some(x => x.id === id), true);

  const firstRead = await support.client.get(`/api/v1/admin/support/conversations/${id}/messages`);
  assert.equal(firstRead.body.messages[0].body, 'I cannot view my account details.');
  assert.equal((await customer.client.get('/api/v1/support/conversations')).body.conversations[0].unread_count, 0);

  const reply = await support.client.post(`/api/v1/admin/support/conversations/${id}/messages`, { message: 'We are checking this for you.' });
  assert.equal(reply.status, 201);
  const customerMessages = await customer.client.get(`/api/v1/support/conversations/${id}/messages`);
  assert.equal(customerMessages.body.messages.at(-1).body, 'We are checking this for you.');

  const updated = await support.client.req('PATCH', `/api/v1/admin/support/conversations/${id}`, {
    status: 'pending', priority: 'high', assignedStaffId: support.id
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.conversation.status, 'pending');

  assert.equal((await stranger.client.get(`/api/v1/support/conversations/${id}/messages`)).status, 404);
  assert.equal((await stranger.client.post(`/api/v1/support/conversations/${id}/messages`, { message: 'Not my case' })).status, 404);
});

test('support attachments and voice notes are stored and only conversation participants can retrieve them', async () => {
  const created = await customer.client.post('/api/v1/support/conversations', {
    subject: 'Upload evidence', category: 'technical', message: 'I need to share a screenshot.'
  });
  const id = created.body.conversation.id;
  const imageBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const image = await rawUpload(customer.client, `/api/v1/support/conversations/${id}/attachments`, 'image/png', 'screen.png', imageBytes);
  assert.equal(image.status, 201);
  assert.equal(image.body.message.message_type, 'image');
  assert.match(image.body.message.attachment_url, /^\/api\/v1\/support\//);

  const audioBytes = Buffer.from('fake-webm-audio');
  const voice = await rawUpload(customer.client, `/api/v1/support/conversations/${id}/attachments`, 'audio/webm', 'voice-note.webm', audioBytes);
  assert.equal(voice.status, 201);
  assert.equal(voice.body.message.message_type, 'voice');

  const customerAttachment = await customer.client.get(image.body.message.attachment_url);
  assert.equal(customerAttachment.status, 200);
  assert.equal(customerAttachment.headers.get('content-type'), 'image/png');

  const videoBytes = Buffer.from('fake-webm-video');
  const video = await rawUpload(customer.client, `/api/v1/support/conversations/${id}/attachments`, 'video/webm', 'screen-recording.webm', videoBytes);
  assert.equal(video.status, 201);
  assert.equal(video.body.message.attachment_mime, 'video/webm');
  assert.equal((await customer.client.get(video.body.message.attachment_url)).status, 200);

  const staffVoice = await rawUpload(support.client, `/api/v1/admin/support/conversations/${id}/attachments`, 'audio/ogg', 'agent-reply.ogg', Buffer.from('fake-staff-voice'));
  assert.equal(staffVoice.status, 201);
  assert.equal(staffVoice.body.message.message_type, 'voice');
  const customerThread = await customer.client.get(`/api/v1/support/conversations/${id}/messages`);
  const receivedVoice = customerThread.body.messages.find(m => m.id === staffVoice.body.message.id);
  assert.match(receivedVoice.attachment_url, /^\/api\/v1\/support\//);
  assert.equal((await customer.client.get(receivedVoice.attachment_url)).status, 200);

  const staffMessages = await support.client.get(`/api/v1/admin/support/conversations/${id}/messages`);
  const staffImage = staffMessages.body.messages.find(m => m.id === image.body.message.id);
  assert.match(staffImage.attachment_url, /^\/api\/v1\/admin\/support\//);
  assert.equal((await support.client.get(staffImage.attachment_url)).status, 200);
  assert.equal((await stranger.client.get(image.body.message.attachment_url)).status, 404);

  const bad = await rawUpload(customer.client, `/api/v1/support/conversations/${id}/attachments`, 'text/html', 'unsafe.html', Buffer.from('<script>alert(1)</script>'));
  assert.equal(bad.status, 422);
});
