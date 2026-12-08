import { readFileSync } from 'node:fs';

const template = readFileSync(new URL('./web/game-detail.html', import.meta.url), 'utf8');
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => entities[char]);

export function gameDetailPage(game) {
  const values = {
    id: game.id,
    title: game.title,
    author: game.author.displayName,
    description: game.description,
    date: game.publishedAt,
    cover: game.coverUrl,
    play: game.playUrl,
    likes: game.likeCount,
    plays: game.playCount,
  };
  const tags = game.tags.map((tag) => `<li><a href="/?${escape(new URLSearchParams({ tag }))}">${escape(tag)}</a></li>`).join('');
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => key === 'tags' ? tags : escape(values[key]));
}
