/**
 * Shared Round 2 raw-to-50 score conversion utilities (frontend).
 * Internal scoring remains +4 / -1 / 0 (max 120 raw for 30 MCQs);
 * official assessment scores and thresholds display proportionally out of 50.
 */

export const ROUND2_MAX_DISPLAY_MARKS = 50;
export const ROUND2_DEFAULT_MAX_RAW_MARKS = 120;

function roundSymmetric(value: number, decimals: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const factor = 10 ** decimals;
  const out =
    (Math.sign(value) * Math.round((Math.abs(value) + Number.EPSILON) * factor)) / factor;
  return Object.is(out, -0) ? 0 : out;
}

export function resolveMaxRawMarks(cfg?: {
  totalMarks?: number | null;
  total_marks?: number | null;
  questionCount?: number | null;
  question_count?: number | null;
  marksCorrect?: number | null;
  marks_correct?: number | null;
} | null): number {
  const explicitTotal = Number(cfg?.totalMarks ?? cfg?.total_marks);
  if (Number.isFinite(explicitTotal) && explicitTotal > 0) {
    return explicitTotal;
  }
  const qCount = Number(cfg?.questionCount ?? cfg?.question_count) || 30;
  const marksCorrect = Number(cfg?.marksCorrect ?? cfg?.marks_correct ?? 4);
  const derived = qCount * (marksCorrect > 0 ? marksCorrect : 4);
  return Math.max(1, derived || ROUND2_DEFAULT_MAX_RAW_MARKS);
}

export function convertRawTo50(
  rawScore: number,
  maxRawMarks: number = ROUND2_DEFAULT_MAX_RAW_MARKS
): number {
  if (!Number.isFinite(rawScore)) return 0;
  const denom = Math.max(1, Number(maxRawMarks) || ROUND2_DEFAULT_MAX_RAW_MARKS);
  return roundSymmetric((rawScore / denom) * ROUND2_MAX_DISPLAY_MARKS, 2);
}

export function convertMarkStepTo50(
  rawStep: number,
  maxRawMarks: number = ROUND2_DEFAULT_MAX_RAW_MARKS
): number {
  if (!Number.isFinite(rawStep) || rawStep === 0) return 0;
  const denom = Math.max(1, Number(maxRawMarks) || ROUND2_DEFAULT_MAX_RAW_MARKS);
  return roundSymmetric((rawStep / denom) * ROUND2_MAX_DISPLAY_MARKS, 4);
}

export function formatScoreOutOf50(score: number | null | undefined): string {
  if (score === null || score === undefined || !Number.isFinite(Number(score))) {
    return '0.00';
  }
  return roundSymmetric(Number(score), 2).toFixed(2);
}

export function formatEquivalentStep(
  rawStep: number,
  maxRawMarks: number = ROUND2_DEFAULT_MAX_RAW_MARKS,
  signed = true
): string {
  const equiv = convertMarkStepTo50(rawStep, maxRawMarks);
  if (equiv === 0) return '0';
  const fixed = Number.isInteger(equiv) ? String(equiv) : equiv.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  if (signed && equiv > 0) return `+${fixed}`;
  return fixed;
}
