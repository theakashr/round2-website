import { useEffect, useRef } from 'react';
import { AlertCircle, CheckCircle2, Clock, Play, ShieldAlert, X } from 'lucide-react';

export interface StartAssessmentModalProps {
  open: boolean;
  teamName: string;
  ticketCode: string;
  questionCount: number;
  durationMinutes: number;
  starting: boolean;
  error: string | null;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

export function StartAssessmentModal({
  open,
  teamName,
  ticketCode,
  questionCount,
  durationMinutes,
  starting,
  error,
  onConfirm,
  onCancel,
}: StartAssessmentModalProps) {
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    cancelBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !starting) {
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, starting, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="start-assessment-dialog-title"
    >
      <div className="w-full max-w-lg rounded-2xl border border-sky-500/40 bg-[#0B1120] p-6 shadow-2xl space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-sky-500/40 bg-sky-500/15 text-sky-300">
              <Play className="h-4.5 w-4.5 fill-current" />
            </div>
            <div>
              <p className="font-mono text-[11px] font-bold uppercase tracking-wider text-sky-400">
                {ticketCode} · {teamName}
              </p>
              <h3
                id="start-assessment-dialog-title"
                className="mt-1 text-lg font-bold text-slate-100"
              >
                Begin Official Round 2 Attempt?
              </h3>
            </div>
          </div>
          <button
            type="button"
            disabled={starting}
            onClick={onCancel}
            aria-label="Close confirmation dialog"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#060913] p-4 space-y-2.5 text-xs leading-relaxed text-slate-300">
          <p className="flex items-start gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
            <span>
              Your team has <strong className="text-slate-100">one official attempt</strong> for{' '}
              <strong className="text-slate-100">{questionCount} questions</strong>.
            </span>
          </p>
          <p className="flex items-start gap-2">
            <Clock className="h-4 w-4 shrink-0 text-sky-400 mt-0.5" />
            <span>
              The <strong className="text-slate-100">{durationMinutes}-minute</strong> server timer
              begins only when the backend confirms start creation.
            </span>
          </p>
          <p className="flex items-start gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400 mt-0.5" />
            <span>
              Selected answers are <strong className="text-slate-100">automatically saved</strong>;
              refreshing or changing devices resumes the exact same attempt.
            </span>
          </p>
          <p className="flex items-start gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-red-400 mt-0.5" />
            <span>
              <strong className="text-slate-100">Submitting is final</strong> and cannot be undone.
            </span>
          </p>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-red-500/45 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200 flex items-start gap-2"
          >
            <AlertCircle className="h-4 w-4 shrink-0 text-red-300 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        <div className="flex flex-col-reverse gap-2.5 sm:flex-row sm:justify-end pt-1 border-t border-slate-800">
          <button
            ref={cancelBtnRef}
            type="button"
            disabled={starting}
            onClick={onCancel}
            className="rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs font-semibold text-slate-200 hover:border-slate-500 disabled:opacity-50"
          >
            Go Back
          </button>
          <button
            type="button"
            disabled={starting}
            onClick={() => void onConfirm()}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-sky-500 px-5 py-2.5 text-xs font-bold text-slate-950 transition-colors hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            {starting ? 'Confirming With Server…' : 'Confirm & Start Assessment'}
          </button>
        </div>
      </div>
    </div>
  );
}
