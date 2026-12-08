import { getJSON } from './preview-client.js';
import { t, text } from './ui.js';

export function reactionBar(game, onChange) {
  const bar = document.createElement('div');
  bar.className = 'reaction-bar';
  const feedback = document.createElement('small');
  feedback.setAttribute('role', 'status');
  const controls = [];
  for (const [kind, field, off, on] of [
    ['like', 'liked', 'likeGame', 'likedGame'],
    ['favorite', 'favorited', 'favoriteGame', 'savedGame'],
  ]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.reaction = kind;
    const render = () => {
      const pressed = Boolean(game.viewer?.[field]);
      button.setAttribute('aria-pressed', String(pressed));
      text(button, () => t(pressed ? on : off) + (kind === 'like' ? ' · ' + game.likeCount : ''));
    };
    controls.push({button, render});
    render();
    button.onclick = async () => {
      if (!game.viewer) { location.assign('/auth'); return; }
      for (const control of controls) control.button.disabled = true;
      try {
        game = await getJSON('/api/v1/games/' + game.id + '/' + kind, {
          method: 'PUT', headers: {'Content-Type':'application/json'},
          body: JSON.stringify({active: !game.viewer[field]}),
        });
        for (const control of controls) control.render();
        text(feedback, 'reactionSaved');
        onChange?.(game);
      } catch (error) {
        if (error.status === 401) location.assign('/auth');
        else text(feedback, 'reactionFailed');
      } finally {
        for (const control of controls) control.button.disabled = false;
      }
    };
    bar.append(button);
  }
  bar.append(feedback);
  return bar;
}

const slot = document.getElementById('play-reactions');
if (slot) {
  async function load() {
    try {
      const game = await getJSON('/api/v1/games/' + location.pathname.split('/')[2]);
      slot.replaceChildren(reactionBar(game));
    } catch {
      const retry = document.createElement('button');
      text(retry, 'refreshGame');
      retry.onclick = load;
      slot.replaceChildren(retry);
    }
  }
  void load();
  window.addEventListener('pageshow', event => { if (event.persisted) void load(); });
}
