import { exact, sized } from './web/v2-contract.js';
import { roleIO } from './v2-role-contract.js';

const maxItems = 8;
export const coverageSchema = { type: 'object', properties: {
  status: { type: 'string', enum: ['covered', 'missing'] },
  missing: { type: 'array', minItems: 0, maxItems, items: { type: 'object', properties: {
    requirement: { type: 'string', minLength: 1, maxLength: 120 },
    repair: { type: 'string', minLength: 1, maxLength: 200 },
  }, required: ['requirement', 'repair'], additionalProperties: false } },
}, required: ['status', 'missing'], additionalProperties: false };

export function validCoverage(review) {
  if (exact(review, ['status', 'note'])) {
    return ['covered', 'missing'].includes(review.status) && sized(review.note, 0, 160);
  }
  return exact(review, ['status', 'missing']) && Array.isArray(review.missing) && review.missing.length <= maxItems &&
    (review.status === 'covered' ? review.missing.length === 0 : review.status === 'missing' && review.missing.length > 0) &&
    review.missing.every((item) => exact(item, ['requirement', 'repair']) &&
      sized(item.requirement, 1, 120) && sized(item.repair, 1, 200)) &&
    Buffer.byteLength(JSON.stringify(review)) <= roleIO('coverage_0').resultBytes;
}

export function missingCoverage(review) {
  if (!validCoverage(review) || review.status !== 'missing') return [];
  if (review.missing) return review.missing;
  const repair = review.note.trim();
  // Older receipts contain a single free-text note. Keep its wording and grouping.
  return repair ? [{ repair }] : [];
}

export function planRejectionReasons(feedback) {
  if (!Array.isArray(feedback)) return [];
  return feedback.slice(0, maxItems).flatMap((message) => {
    if (typeof message !== 'string' || message.length > 320) return [];
    const match = /^(\$(?:\.[a-zA-Z]+|\[\d+\])*): ([^\r\n]+)$/.exec(message);
    return match ? [{ path: match[1], reason: match[2] }] : [];
  });
}

// Exact prompt fragments retained for matching existing structured receipts.
export const terminalPlanning = ` Plan a concrete design and replay for each hard requirement. For a guess that must not repeat while held, consume only the press edge and show the attempt count changing once across a multi-tick hold. For exhaustion by wrong guesses, use distinct wrong-guess presses with visible effects while playing and loss on the last required guess. The runtime stops calling update as soon as it returns win or lose. Implement requested outcome input lock by committing final state before returning win or lose and keeping draw free of state changes. Evidence for the lock is the terminal transition and the trusted runtime freeze. Never schedule post-terminal input: QA requires each input to visibly affect its step versus omission. End the case at the terminal transition. Do not substitute a timeout for requested loss from wrong guesses.`;
export const repairPlanning = ` Read previousDraft and feedback as design data. Keep valid parts of the draft and resolve each missing item and rejection reason. Use the original brief for exact requirement quotes and keep the original asset IDs and roles. Ensure each repaired requirement appears in design and in the relevant cases.checks, with playable steps where applicable. Do not copy review text into player-facing text.`;
export const reviewInstructions = ` Return missing as an array with one item for each uncovered requirement or group of inseparable requirements. Name the requirement and give a concrete design and replay repair. Return an empty array for covered, and at least one item for missing. Keep the entire tool result within 2048 UTF-8 bytes. Check edge-triggered holds, loss from the required number of separate wrong guesses, and terminal input lock when requested. A terminal transition and the runtime freeze establish the input lock; reject plans that rely on a post-terminal input producing a visible change.`;

export const replaySemantics = ` Use the shortest concrete trajectories that exercise the required behavior. Each input instruction presses on its first tick, holds for its ticks, and is released by the harness after the instruction. Consecutive instructions for the same key are distinct presses. Do not insert wait steps just to separate presses. Wait only when elapsed game time serves the trajectory. Every input must make a meaningful gameplay difference and visibly change its end-of-step frame compared with omitting that input at the same seed and time. In cases with input, the ending frame must also differ from a replay with all input omitted. End at the terminal transition because the runtime stops updating on win or lose. The runner checks the final outcome, frame progress, determinism, and frame differences with input omitted. It does not check semantic pixel assertions such as exact text, counters, colors, positions, or what a particular frame depicts. cases.checks associates a trajectory with requirement indices and adds no assertions. Describe requested visuals and visible feedback in the design. Existing visual asset QA verifies the presence of uploaded rendering images for multimodal tasks.`;
export const planReplayGuidance = ` Plan the explicit requirements of the brief. For a requested one-action-per-hold mechanic, use the press edge, include a multi-tick hold, and design visible feedback for the single action. For a requested loss from repeated wrong guesses, use distinct wrong presses and reach loss on the required guess. For requested terminal input lock, commit final state before returning win or lose and rely on the trusted runtime freeze. When repairing, previousDraft is the last valid draft. Address still-open coverage items and apply the latest format diagnostics to the new submission. Use the current schema's limits even if older diagnostics cite a different limit.`;
export const reviewReplayGuidance = ` Review only explicit brief requirements, intended upload roles and feasible checks under the existing replay contract. Flag a missing design or an infeasible trajectory with a concrete repair. Do not invent requirements, require semantic per-frame assertions, or treat planned visuals as proven by a replay. For requested terminal input lock, the terminal transition and trusted runtime freeze suffice. Return {status:"covered", missing:[]} when covered, or {status:"missing", missing:[...]} with one item per uncovered requirement or inseparable group. Name the requirement and give a concrete design or feasible replay repair. Keep the entire result within 2048 UTF-8 bytes.`;
