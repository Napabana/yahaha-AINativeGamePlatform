import { getJSON } from './preview-client.js';
import { bind, preferences, t, text } from './ui.js';

const $ = (id) => document.getElementById(id);
const id = document.querySelector('[data-game]').dataset.game;
const endpoint = `/api/v1/games/${id}`;
const buttons = { like: $('like'), favorite: $('favorite') };
const properties = { like: 'liked', favorite: 'favorited' };
const refresh = $('refresh-detail');
let game;
let pending = false;

function status(copy, error = false) {
  text($('status'), copy);
  $('status').toggleAttribute('data-error', error);
}

function render(data) {
  game = data;
  $('game-title').textContent = game.title;
  document.title = `${game.title} | Yahaha`;
  $('description').textContent = game.description;
  text($('author'), () => t('byAuthor', { name: game.author.displayName }));
  $('released').dateTime = game.publishedAt;
  text($('released'), () => new Intl.DateTimeFormat(preferences.language, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(game.publishedAt)));
  $('cover').src = game.coverUrl;
  bind($('cover'), 'alt', () => t('coverFor', { title: game.title }));
  $('play').href = game.playUrl;
  const tags = game.tags.map((tag) => {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = `/?${new URLSearchParams({ tag })}`;
    link.textContent = tag;
    item.append(link);
    return item;
  });
  $('detail-tags').replaceChildren(...tags);
  text($('counts'), () => t('gameCounts', { likes: game.likeCount, plays: game.playCount }));
  for (const [kind, button] of Object.entries(buttons)) {
    button.hidden = !game.viewer;
    button.setAttribute('aria-pressed', String(game.viewer?.[properties[kind]] ?? false));
  }
  $('sign-in').hidden = Boolean(game.viewer);
}

function unavailable() {
  $('detail').hidden = true;
  status('gameUnavailable', true);
}

async function load() {
  if (pending) return;
  pending = true;
  refresh.hidden = true;
  try {
    render(await getJSON(endpoint));
    $('detail').hidden = false;
    status(null);
  } catch (error) {
    if (error.status === 404) unavailable();
    else {
      status('detailFailed', true);
      refresh.hidden = false;
    }
  } finally {
    pending = false;
  }
}

async function react(kind) {
  if (pending || !game?.viewer) return;
  pending = true;
  for (const button of Object.values(buttons)) button.setAttribute('aria-disabled', 'true');
  try {
    const active = !game.viewer[properties[kind]];
    render(await getJSON(`${endpoint}/${kind}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active }),
    }));
    status('reactionSaved');
  } catch (error) {
    if (error.status === 404) unavailable();
    else if (error.status === 401) {
      render({ ...game, viewer: null });
      $('sign-in').focus();
      status('signInToReact', true);
    } else status('reactionFailed', true);
  } finally {
    pending = false;
    for (const button of Object.values(buttons)) button.removeAttribute('aria-disabled');
  }
}

const cover = $('cover');
const coverFallback = $('cover-fallback');
function coverMissing() {
  cover.hidden = true;
  coverFallback.hidden = false;
}
cover.addEventListener('error', coverMissing);
cover.addEventListener('load', () => { cover.hidden = false; coverFallback.hidden = true; });
if (cover.complete && !cover.naturalWidth) coverMissing();
for (const [kind, button] of Object.entries(buttons)) button.addEventListener('click', () => react(kind));
refresh.addEventListener('click', load);
window.addEventListener('pageshow', (event) => { if (event.persisted) void load(); });
void load();
