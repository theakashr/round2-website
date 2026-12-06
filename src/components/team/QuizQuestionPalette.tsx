import type { OptionKey, QuizQuestionPublic } from '../../types/round2';

interface QuizQuestionPaletteProps {
  questions: QuizQuestionPublic[];
  currentIndex: number;
  answers: Record<string, OptionKey>;
  markedForReview: string[];
  skippedQuestions: string[];
  onSelect: (index: number) => void;
}

export function QuizQuestionPalette({
  questions,
  currentIndex,
  answers,
  markedForReview,
  skippedQuestions,
  onSelect,
}: QuizQuestionPaletteProps) {
  const markedSet = new Set(markedForReview);
  const skippedSet = new Set(skippedQuestions);

  const answeredCount = questions.filter((q) => Boolean(answers[q.id])).length;
  const reviewCount = questions.filter((q) => markedSet.has(q.id)).length;
  const remainingCount = questions.length - answeredCount;

  return (
    <div className="rounded-xl border border-slate-800 bg-[#0B1120] p-4 space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">
          Question Navigator
        </h3>
        <span className="font-mono text-[11px] text-sky-400">
          {answeredCount}/{questions.length} Answered
        </span>
      </div>

      <div className="grid grid-cols-5 gap-2">
        {questions.map((q, idx) => {
          const isCurrent = idx === currentIndex;
          const isAnswered = Boolean(answers[q.id]);
          const isMarked = markedSet.has(q.id);
          const isSkipped = skippedSet.has(q.id);

          let pillStyle =
            'border-slate-700/80 bg-slate-900/70 text-slate-400 hover:border-slate-500 hover:text-slate-100';

          if (isMarked && isAnswered) {
            pillStyle =
              'border-amber-400/70 bg-emerald-500/20 text-amber-200 ring-1 ring-amber-400/40';
          } else if (isMarked) {
            pillStyle = 'border-amber-500/60 bg-amber-500/15 text-amber-300';
          } else if (isAnswered) {
            pillStyle = 'border-emerald-500/50 bg-emerald-500/20 text-emerald-300';
          } else if (isSkipped) {
            pillStyle = 'border-slate-600 bg-slate-800/80 text-slate-300';
          }

          return (
            <button
              key={q.id}
              type="button"
              onClick={() => onSelect(idx)}
              className={`relative flex h-9 items-center justify-center rounded-lg border font-mono text-xs font-bold transition-all ${pillStyle} ${
                isCurrent ? 'ring-2 ring-sky-400 ring-offset-2 ring-offset-[#0B1120]' : ''
              }`}
            >
              {q.displayIndex}
              {isMarked && (
                <span
                  aria-hidden="true"
                  className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-amber-400"
                />
              )}
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-2 gap-2 border-t border-slate-800/80 pt-3 text-[11px] text-slate-400">
        <div className="flex items-center gap-2">
          <span className="h-2.5 w-2.5 rounded-sm bg-emerald-500/40 border border-emerald-500" />
          <span>Answered ({answeredCount})</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="h-2.5 w-2.5 rounded-sm bg-amber-500/35 border border-amber-400" />
          <span>Review ({reviewCount})</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="h-2.5 w-2.5 rounded-sm bg-slate-900 border border-slate-700" />
          <span>Pending ({remainingCount})</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="h-2.5 w-2.5 rounded-sm ring-2 ring-sky-400" />
          <span>Current (#{currentIndex + 1})</span>
        </div>
      </div>
    </div>
  );
}
