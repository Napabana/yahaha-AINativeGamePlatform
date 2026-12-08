// Private references can shape mechanics. Reject direct copies of longer cues
// in downstream outputs. Diagnostics never include the rejected text.
const normalize = (text) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const downstreamStage = /^(?:planner_\d+|coverage_\d+|code_\d+|plan)$/;
const strings = (value) => Array.isArray(value) && value.every((text) => typeof text === 'string');

export function copiesPrivateObservation(input, result) {
  const context = input?.observations;
  if (context === undefined) return false;
  if (!strings(context?.rules) || !Array.isArray(context.visual) ||
      !context.visual.every((item) => strings(item?.observations))) return true;
  const excerpts = [...context.rules, ...context.visual.filter(({ kind }) => kind === 'footage')
    .flatMap(({ observations }) => observations)].map(normalize).filter((text) => text.length >= 16);
  if (!excerpts.length) return false;
  const pending = [result];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') {
      const text = normalize(value);
      if (excerpts.some((excerpt) => text.includes(excerpt))) return true;
    } else if (Array.isArray(value)) {
      for (const child of value) pending.push(child);
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) pending.push(key, child);
    }
  }
  return false;
}

export function privateResultAllowed(db, taskId, stage, result) {
  if (!downstreamStage.test(stage) || result === undefined) return true;
  const task = db.prepare('SELECT multimodal FROM generation_tasks WHERE id=?').get(taskId);
  if (!task?.multimodal) return true;
  const row = db.prepare("SELECT payload FROM generation_checkpoints WHERE task_id=? AND stage='perception_0'").get(taskId);
  if (!row || Buffer.byteLength(row.payload) > 24 * 1024) return false;
  try {
    const { data } = JSON.parse(row.payload);
    if (!Array.isArray(data.visual) || !data.visual.every((item) => typeof item?.source === 'string' && strings(item.observations))) return false;
    // Perception validates the ordered source list. Sampled frames have a numbered source suffix.
    const observations = { rules: data.rules, visual: data.visual.filter(({ source }) => /:[1-3]$/.test(source))
      .map(({ observations }) => ({ kind: 'footage', observations })) };
    return !copiesPrivateObservation({ observations }, result);
  } catch { return false; }
}
