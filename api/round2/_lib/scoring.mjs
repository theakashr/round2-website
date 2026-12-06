/**
 * Shared Round 2 raw-to-50 score conversion helpers (backend).
 * Preserves internal raw scoring (+4 / -1 / 0 out of 120 max raw)
 * while normalizing displayed assessment results to 50 marks (2 decimal places).
 */

export const ROUND2_MAX_DISPLAY_MARKS = 50;
export const ROUND2_DEFAULT_MAX_RAW_MARKS = 120;

export function roundHalfAwayFromZero(value, decimals = 2) {
  const num = Number(value);
  if (!Number.isFinite(num) || num === 0) return 0;
  const factor = 10 ** decimals;
  const rounded = (Math.sign(num) * Math.round((Math.abs(num) + Number.EPSILON) * factor)) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function resolveMaxRawMarks(cfg) {
  const explicitTotal = Number(cfg?.total_marks ?? cfg?.totalMarks);
  if (Number.isFinite(explicitTotal) && explicitTotal > 0) {
    return explicitTotal;
  }
  const qCount = Number(cfg?.question_count ?? cfg?.questionCount) || 30;
  const perCorrect = Number(cfg?.marks_correct ?? cfg?.marksCorrect ?? 4);
  const computed = qCount * (perCorrect > 0 ? perCorrect : 4);
  return Math.max(1, computed || ROUND2_DEFAULT_MAX_RAW_MARKS);
}

export function convertRawTo50(rawScore, maxRawMarks = ROUND2_DEFAULT_MAX_RAW_MARKS) {
  const raw = Number(rawScore);
  if (!Number.isFinite(raw)) return 0;
  const denom = Math.max(1, Number(maxRawMarks) || ROUND2_DEFAULT_MAX_RAW_MARKS);
  return roundHalfAwayFromZero((raw / denom) * ROUND2_MAX_DISPLAY_MARKS, 2);
}

export function formatScoreOutOf50(score) {
  const num = Number(score);
  if (!Number.isFinite(num)) return '0.00';
  return roundHalfAwayFromZero(num, 2).toFixed(2);
}
