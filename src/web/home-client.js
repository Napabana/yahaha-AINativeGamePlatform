import { getJSON } from './preview-client.js';
import { reactionBar } from './reactions.js';
import { uuid } from './scene-contract.js';
import { bind, preferences, t, text } from './ui.js';

const $ = (id) => document.getElementById(id);
const more = $('more');
const form = $('filters');
const favorites = location.pathname === '/favorites';
const endpoint = favorites ? '/api/v1/me/favorites' : '/api/v1/games';
const dates = Object.fromEntries(['en', 'zh-CN'].map((locale) => [locale, new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })]));
const seen = new Set();
let cursor = null;
let query;
let active;
let stale = false;

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function gameCard(game, featured) {
  const article = element('article', null, featured ? 'game-card feature-card' : 'game-card');
  const cover = element('div', null, 'game-cover');
  const image = element('img');
  bind(image, 'alt', () => t('coverFor', { title: game.title }));
  image.width = 320;
  image.height = 192;
  image.loading = featured ? 'eager' : 'lazy';
  image.addEventListener('error', () => text(cover, 'coverMissing'), { once: true });
  image.src = game.coverUrl;
  cover.append(image);

  const info = element('div', null, 'game-info');
  const heading = element('h3');
  const detail = element('a', game.title);
  detail.href = game.detailUrl;
  heading.append(detail);
  const meta = element('p', null, 'game-meta');
  const author = element('span');
  text(author, () => t('byAuthor', { name: game.author.displayName }));
  const published = element('time');
  text(published, () => dates[preferences.language].format(new Date(game.publishedAt)));
  published.dateTime = game.publishedAt;
  meta.append(author, published);
  const counts = element('p', null, 'game-meta');
  text(counts, () => t('gameCounts', { likes: game.likeCount, plays: game.playCount }));
  counts.className = 'cover-counts';
  cover.append(counts);
  if (featured) cover.append(element('span', 'NEW', 'cover-badge'));
  info.append(heading, meta, element('p', game.description));
  if (game.tags.length) {
    const tags = element('ul', null, 'game-tags');
    bind(tags, 'aria-label', 'tags');
    for (const tag of game.tags) {
      const li = element('li');
      const link = element('a', tag);
      const next = new URLSearchParams(query);
      next.set('tag', tag);
      link.href = `${location.pathname}?${next}`;
      li.append(link);
      tags.append(li);
    }
    info.append(tags);
  }
  const play = element('a', null, 'arcade-action');
  text(play, 'playGame');
  play.href = game.playUrl;
  bind(play, 'aria-label', () => t('playNamed', { title: game.title }));
  info.append(play, reactionBar(game, updated => {
    game = updated;
    text(counts, () => t('gameCounts', { likes: game.likeCount, plays: game.playCount }));
    if (favorites && !game.viewer.favorited) reset(query);
  }));
  article.append(cover, info);
  return { article, detail };
}

function hasFilters() { return query.has('q') || query.has('tag'); }

async function loadPage() {
  if (active) return;
  const request = new AbortController();
  active = request;
  const status = $('status');
  more.setAttribute('aria-disabled', 'true');
  status.removeAttribute('data-error');
  text(status, seen.size ? 'loadingMore' : 'loadingGames');
  const focusAfterLoad = document.activeElement === more;
  try {
    const params = new URLSearchParams(query);
    params.set('limit', '20');
    if (cursor !== null) params.set('cursor', cursor);
    const page = await getJSON(`${endpoint}?${params}`, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]) });
    if (!Array.isArray(page.items) || (page.nextCursor !== null &&
        (typeof page.nextCursor !== 'string' || page.nextCursor === cursor))) throw new Error();
    if (active !== request) return;
    const additions = [];
    for (const game of page.items) {
      const versionId = typeof game.coverUrl === 'string' && game.coverUrl.split('/')[6];
      if (!uuid.test(game.id) || game.playUrl !== `/play/${game.id}` || game.detailUrl !== `/games/${game.id}` ||
          !uuid.test(versionId) || game.coverUrl !== `/api/v1/games/${game.id}/versions/${versionId}/bundle/assets/cover.png`) throw new Error();
      if (seen.has(game.id)) continue;
      const featured = !favorites && !hasFilters() && !query.has('sort') && seen.size === 0 && additions.length === 0;
      additions.push({ ...gameCard(game, featured), featured, id: game.id });
    }
    for (const { article, featured, id } of additions) {
      if (featured) {
        $('featured-card').append(article);
        $('featured').hidden = false;
      } else {
        const item = element('li');
        item.append(article);
        $('games').append(item);
        $('collection').hidden = false;
      }
      seen.add(id);
    }
    cursor = page.nextCursor;
    if (focusAfterLoad && (document.activeElement === more || document.activeElement === document.body)) {
      if (additions.length) additions[0].detail.focus();
      else if (!cursor) {
        status.tabIndex = -1;
        status.focus();
      }
    }
    more.hidden = cursor === null;
    text(more, 'loadMore');
    $('first-game').hidden = seen.size > 0 || favorites || hasFilters();
    const count = seen.size;
    text(status, count ? () => t(count === 1 ? 'shownOne' : 'shownMany', { count }) :
      hasFilters() ? 'noMatches' : favorites ? 'noFavorites' : 'libraryEmpty');
  } catch (error) {
    if (active !== request) return;
    status.setAttribute('data-error', '');
    stale = error.code === 'INVALID_CURSOR';
    const signedOut = favorites && error.status === 401;
    if (signedOut) {
      clearResults();
      $('favorites-sign-in').hidden = false;
    }
    text(status, signedOut ? 'favoritesSignIn' : stale ? 'cursorExpired' : seen.size ? 'moreFailed' : 'libraryFailed');
    text(more, stale ? 'refreshResults' : 'retryGames');
    more.hidden = signedOut;
  } finally {
    if (active === request) {
      active = null;
      more.removeAttribute('aria-disabled');
    }
  }
}

function clearResults() {
  seen.clear();
  $('featured-card').replaceChildren();
  $('games').replaceChildren();
  for (const id of ['featured', 'collection', 'first-game', 'favorites-sign-in']) $(id).hidden = true;
}
function reset(next) {
  active?.abort();
  active = null;
  stale = false;
  cursor = null;
  query = next;
  clearResults();
  text($('collection-heading'), !favorites && !hasFilters() && !query.has('sort') ? 'moreGames' : 'gameResults');
  void loadPage();
}
function appliedFilters() {
  const params = new URLSearchParams();
  for (const [name, value] of new FormData(form)) {
    if (value.trim() && !(name === 'sort' && value === 'new')) params.set(name, value.trim());
  }
  return params;
}
function apply() {
  const params = appliedFilters();
  history.replaceState(null, '', params.size ? `?${params}` : location.pathname);
  reset(params);
}

const initial = new URLSearchParams(location.search);
form.elements.q.value = initial.get('q') ?? '';
form.elements.tag.value = initial.get('tag') ?? '';
form.elements.sort.value = ['popular', 'most-played'].includes(initial.get('sort')) ? initial.get('sort') : 'new';
if (favorites) {
  text($('library-heading'), 'myFavorites');
  text(document.querySelector('title'), () => `${t('myFavorites')} | Yahaha`);
  $('library-intro').hidden = true;
}
form.addEventListener('submit', (event) => { event.preventDefault(); apply(); });
$('clear-filters').addEventListener('click', () => { form.reset(); apply(); });
more.addEventListener('click', () => stale ? reset(query) : loadPage());
window.addEventListener('pageshow', (event) => { if (event.persisted) reset(query); });
reset(appliedFilters());
