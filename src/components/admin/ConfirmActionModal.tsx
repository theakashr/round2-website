import type { ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, HelpCircle, X } from 'lucide-react';

export type ConfirmSeverity = 'default' | 'warning' | 'danger';

export interface ConfirmActionModalProps {
  open: boolean;
  title: string;
  description: string;
  details?: string[];
  confirmLabel?: string;
  cancelLabel?: string;
  severity?: ConfirmSeverity;
  busy?: boolean;
  children?: ReactNode;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

const STYLES: Record<ConfirmSeverity, { border: string; iconBox: string; confirmBtn: string }> = {
  default: {
    border: 'border-sky-500/40',
    iconBox: 'bg-sky-500/15 text-sky-300',
    confirmBtn: 'bg-sky-500 text-slate-950 hover:bg-sky-400',
  },
  warning: {
    border: 'border-amber-500/45',
    iconBox: 'bg-amber-500/15 text-amber-300',
    confirmBtn: 'bg-amber-400 text-slate-950 hover:bg-amber-300',
  },
  danger: {
    border: 'border-red-500/50',
    iconBox: 'bg-red-500/15 text-red-300',
    confirmBtn: 'bg-red-500 text-white hover:bg-red-400',
  },
};

export function ConfirmActionModal({
  open,
  title,
  description,
  details,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  severity = 'default',
  busy = false,
  children,
  onConfirm,
  onCancel,
}: ConfirmActionModalProps) {
  if (!open) return null;
  const s = STYLES[severity];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="standalone-confirm-title"
    >
      <div className={`w-full max-w-md rounded-2xl border ${s.border} bg-[#0B1120] p-6 shadow-2xl`}>
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${s.iconBox}`}>
              {severity === 'danger' ? (
                <AlertTriangle className="h-5 w-5" />
              ) : severity === 'warning' ? (
                <HelpCircle className="h-5 w-5" />
              ) : (
                <CheckCircle2 className="h-5 w-5" />
              )}
            </div>
            <div>
              <h3 id="standalone-confirm-title" className="text-base font-bold text-slate-100">
                {title}
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-slate-400">{description}</p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            aria-label="Close modal"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {details && details.length > 0 && (
          <ul className="mt-4 space-y-1.5 rounded-xl border border-slate-800 bg-[#060913] p-3.5 text-xs text-slate-300">
            {details.map((d) => (
              <li key={d} className="flex items-start gap-2">
                <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-sky-400" />
                <span>{d}</span>
              </li>
            ))}
          </ul>
        )}

        {children && <div className="mt-4">{children}</div>}

        <div className="mt-6 flex flex-wrap justify-end gap-2.5">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-xl border border-slate-700 bg-slate-900 px-4 py-2 text-xs font-semibold text-slate-200 hover:border-slate-500 disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onConfirm()}
            className={`rounded-xl px-4 py-2 text-xs font-bold transition-colors disabled:opacity-60 ${s.confirmBtn}`}
          >
            {busy ? 'Processing…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
