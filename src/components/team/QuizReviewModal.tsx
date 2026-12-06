import { AlertTriangle, CheckCircle2, Flag, Send, X } from 'lucide-react';
import type { OptionKey, QuizQuestionPublic } from '../../types/round2';

interface QuizReviewModalProps {
  open: boolean;
  questions: QuizQuestionPublic[];
  answers: Record<string, OptionKey>;
  markedForReview: string[];
  submitting: boolean;
  onCancel: () => void;
  onJumpToQuestion: (index: number) => void;
  onConfirmSubmit: () => void;
}

export function QuizReviewModal({
  open,
  questions,
  answers,
  markedForReview,
  submitting,
  onCancel,
  onJumpToQuestion,
  onConfirmSubmit,
}: QuizReviewModalProps) {
  if (!open) return null;

  const markedSet = new Set(markedForReview);
  const answered = questions.filter((q) => Boolean(answers[q.id]));
  const unanswered = questions.filter((q) => !answers[q.id]);
  const flagged = questions.filter((q) => markedSet.has(q.id));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="submit-review-title"
    >
      <div className="w-full max-w-lg rounded-2xl border border-slate-700 bg-[#0B1120] p-6 shadow-2xl space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="submit-review-title" className="text-lg font-bold text-slate-100">
              Review &amp; Final Submission
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              Once submitted, answers are locked permanently and cannot be edited.
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onCancel}
            aria-label="Close review modal"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-center">
            <p className="font-mono text-2xl font-bold text-emerald-300">{answered.length}</p>
            <p className="mt-0.5 text-[11px] font-medium text-emerald-200 flex items-center justify-center gap-1">
              <CheckCircle2 className="h-3 w-3" /> Answered
            </p>
          </div>
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-center">
            <p className="font-mono text-2xl font-bold text-amber-300">{flagged.length}</p>
            <p className="mt-0.5 text-[11px] font-medium text-amber-200 flex items-center justify-center gap-1">
              <Flag className="h-3 w-3" /> For Review
            </p>
          </div>
          <div className="rounded-xl border border-slate-700 bg-slate-900 p-3 text-center">
            <p className="font-mono text-2xl font-bold text-slate-200">{unanswered.length}</p>
            <p className="mt-0.5 text-[11px] font-medium text-slate-400">Unanswered</p>
          </div>
        </div>

        {unanswered.length > 0 && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-200 space-y-2">
            <p className="font-semibold flex items-center gap-1.5 text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {unanswered.length} question(s) are still unanswered
            </p>
            <div className="flex flex-wrap gap-1.5">
              {unanswered.slice(0, 12).map((q) => {
                const idx = questions.findIndex((item) => item.id === q.id);
                return (
                  <button
                    key={q.id}
                    type="button"
                    onClick={() => onJumpToQuestion(idx)}
                    className="rounded border border-amber-400/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] font-bold hover:bg-amber-500/30"
                  >
                    Q{q.displayIndex}
                  </button>
                );
              })}
              {unanswered.length > 12 && (
                <span className="text-[11px] text-amber-300">
                  +{unanswered.length - 12} more
                </span>
              )}
            </div>
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2.5 border-t border-slate-800 pt-4">
          <button
            type="button"
            disabled={submitting}
            onClick={onCancel}
            className="rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs font-semibold text-slate-200 hover:border-slate-500 disabled:opacity-50"
          >
            Back to Questions
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={onConfirmSubmit}
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-60"
          >
            <Send className="h-3.5 w-3.5" />
            {submitting ? 'Submitting Attempt…' : 'Confirm Final Submit'}
          </button>
        </div>
      </div>
    </div>
  );
}
