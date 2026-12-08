import { businessAuth } from '../vendor/business-session.js';

const $ = id => document.getElementById(id);
let signup = false;
let token = null;
const cards = new Set();
const say = message => { $('accountStatus').textContent = message; };
const button = (label, callback) => {
  const el = document.createElement('button');
  el.type = 'button'; el.textContent = label; el.addEventListener('click', callback);
  return el;
};
async function refreshSession() {
  const { data } = await businessAuth.getSession();
  token = data.session?.access_token || null;
  $('communityForm').hidden = !!token;
  $('communityMode').hidden = !!token;
  $('communitySignOut').hidden = !token;
  if (token) say('Signed in. You can like, comment and report public vents.');
  for (const card of cards) if (card.isConnected && !card.querySelector('.discussion')?.hidden) openDiscussion(card);
}
async function request(ventId, body) {
  const headers = { ...(token ? { Authorization: 'Bearer ' + token } : {}) };
  const response = await fetch('/api/public/interactions' + (body ? '' : '?ventId=' + encodeURIComponent(ventId)), {
    ...(body ? { method: 'POST', body: JSON.stringify({ ventId, ...body }) } : {}),
    headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || 'Please try again.');
  return data;
}
function requireSignIn() {
  if (token) return true;
  say('Confirm your email and sign in to participate.');
  $('communityEmail').focus();
  return false;
}
async function openDiscussion(card) {
  const area = card.querySelector('.discussion');
  area.hidden = false;
  const state = card.querySelector('.interaction-status');
  try {
    const data = await request(card.dataset.ventId);
    if (!card.isConnected) return;
    card.querySelector('.like-button').textContent = `👍 ${data.likes} ${data.liked ? 'Liked' : 'Agree'}`;
    card.querySelector('.like-button').setAttribute('aria-pressed', String(data.liked));
    card.querySelector('.discussion-button').textContent = `Comments (${data.comments.length})`;
    area.replaceChildren();
    if (!data.comments.length) { const empty = document.createElement('p'); empty.textContent = 'No comments yet.'; area.append(empty); }
    for (const comment of data.comments) {
      const row = document.createElement('div'); row.className = 'comment';
      if (comment.parent_id) row.style.marginLeft = '28px';
      const author = document.createElement('small'); author.textContent = comment.verifiedBusiness ? `${comment.author} · Verified business owner` : comment.author;
      if (comment.verifiedBusiness) author.className = 'verified-badge';
      const body = document.createElement('p'); body.className = 'comment-body'; body.textContent = comment.body;
      row.append(author, body);
      row.append(button(data.canReply ? 'Reply as business' : 'Reply', () => showComposer(card, data.canReply ? 'reply' : 'comment', comment.id)));
      row.append(button('Report', () => showReport(card, row, comment.id)));
      area.append(row);
    }
    const compose = document.createElement('div'); compose.className = 'composer';
    area.append(compose);
    if (data.signedIn) showComposer(card, data.canReply ? 'reply' : 'comment', null);
    else {
      const hint = document.createElement('p'); hint.textContent = 'Confirm your email and sign in above to join the discussion.'; compose.append(hint);
    }
    state.textContent = '';
  } catch(error) { state.textContent = error.message; }
}
function showComposer(card, action, parentId) {
  if (!requireSignIn()) return;
  const box = card.querySelector('.composer');
  if (!box) return;
  box.replaceChildren();
  const label = document.createElement('label'); label.textContent = action === 'reply' ? 'Verified business response' : 'Your comment';
  const input = document.createElement('textarea'); input.maxLength = 1000; input.minLength = 3; input.setAttribute('aria-label', label.textContent);
  const send = button('Post comment', async () => {
    send.disabled = true;
    try {
      const result = await request(card.dataset.ventId, { action, parentId, body: input.value });
      await openDiscussion(card);
      card.querySelector('.interaction-status').textContent = result.message;
    } catch(error) { card.querySelector('.interaction-status').textContent = error.message; }
    finally { send.disabled = false; }
  });
  box.append(label, input, send);
  if (parentId) input.focus();
}
function showReport(card, row, commentId) {
  if (!requireSignIn()) return;
  const old = row.querySelector('.report-form');
  if (old) { old.remove(); return; }
  const box = document.createElement('div'); box.className = 'report-form';
  const select = document.createElement('select'); select.setAttribute('aria-label', 'Report reason');
  for (const [value, label] of Object.entries({ harassment:'Harassment', personal_info:'Personal information', spam:'Spam', other:'Other' })) {
    const option = document.createElement('option'); option.value = value; option.textContent = label; select.append(option);
  }
  box.append(select, button('Submit report', async () => {
    try {
      await request(card.dataset.ventId, { action:'report', commentId, reason:select.value });
      card.querySelector('.interaction-status').textContent = 'Report received. Thank you.';
      box.remove();
      await openDiscussion(card);
    } catch(error) { card.querySelector('.interaction-status').textContent = error.message; }
  }));
  row.append(box);
}
function attach(card) {
  if (!card.dataset.ventId || card.querySelector('.vent-actions')) return;
  cards.add(card);
  const actions = document.createElement('div'); actions.className = 'vent-actions';
  const like = button(`👍 ${card.dataset.likes || 0} Agree`, async () => {
    if (!requireSignIn()) return;
    like.disabled = true;
    try {
      await request(card.dataset.ventId, { action:like.getAttribute('aria-pressed') === 'true' ? 'unlike' : 'like' });
      await openDiscussion(card);
    } catch(error) { card.querySelector('.interaction-status').textContent = error.message; }
    finally { like.disabled = false; }
  });
  like.className = 'like-button'; like.setAttribute('aria-pressed', 'false');
  const discussion = button(`Comments (${card.dataset.comments || 0})`, () => {
    const area = card.querySelector('.discussion');
    if (area.hidden) openDiscussion(card); else area.hidden = true;
  }); discussion.className = 'discussion-button';
  const state = document.createElement('div'); state.className = 'interaction-status'; state.setAttribute('role', 'status');
  const area = document.createElement('div'); area.className = 'discussion'; area.hidden = true;
  actions.append(like, discussion); card.append(actions, state, area);
}
window.VentTextInteractions = { attach };
document.querySelectorAll('.vent').forEach(attach);
$('communityMode').onclick = () => {
  signup = !signup;
  $('communitySubmit').textContent = signup ? 'Create account' : 'Sign in';
  $('communityMode').textContent = signup ? 'Already registered? Sign in' : 'Create account';
  $('communityPassword').autocomplete = signup ? 'new-password' : 'current-password';
};
$('communityForm').onsubmit = async event => {
  event.preventDefault();
  const submit = $('communitySubmit'); submit.disabled = true;
  try {
    const credentials = { email:$('communityEmail').value.trim(), password:$('communityPassword').value };
    const { data, error } = signup ? await businessAuth.signUp(credentials) : await businessAuth.signInWithPassword(credentials);
    if (error) throw error;
    $('communityPassword').value = '';
    await refreshSession();
    if (signup && !data.session) say('Check your email to confirm the account, then return here and sign in.');
  } catch(error) { say(error.message || 'Please try again.'); }
  finally { submit.disabled = false; }
};
$('communitySignOut').onclick = async () => { await businessAuth.signOut(); token = null; await refreshSession(); say('Signed out.'); };
businessAuth.onAuthStateChange(() => { setTimeout(refreshSession, 0); });
refreshSession().catch(() => say('Sign in is unavailable. Public vents remain readable.'));
