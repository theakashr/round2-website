import { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Download,
  Edit3,
  FileSpreadsheet,
  FileText,
  FolderPlus,
  Lock,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import type {
  AdminQuestionRow,
  DifficultyLevel,
  OptionKey,
  ParsedPreviewQuestion,
  QuestionValidationWarning,
  QuizImportRecord,
  QuizSetSummary,
} from '../../types/round2';
import {
  approveAdminQuestions,
  createAdminQuestionSet,
  deleteAdminQuestion,
  deleteAdminQuestionSet,
  downloadAdminProtectedFile,
  fetchAdminUploadLayout,
  parseAdminPastedText,
  publishAdminQuestionSet,
  requestWithRetry,
  uploadAdminQuestionFile,
  upsertAdminQuestion,
} from '../../lib/apiClient';
import { ConfirmActionModal } from './ConfirmActionModal';

interface QuestionManagerTabProps {
  eventId: string;
  sets: QuizSetSummary[];
  selectedSetId: string;
  setAttemptCounts: Record<string, number>;
  questions: AdminQuestionRow[];
  imports: QuizImportRecord[];
  onSelectSet: (setId: string) => void;
  onRefresh: (overrideSetId?: string) => Promise<void>;
  onBanner: (type: 'success' | 'error' | 'info', message: string) => void;
}

const WARNING_LABELS: Record<string, string> = {
  missing_question_text: 'Missing question text',
  fewer_than_4_options: 'Fewer than 4 options',
  more_than_4_options: 'More than 4 options detected',
  missing_options: 'Missing option(s) A–D',
  missing_answer: 'Missing correct answer',
  invalid_answer: 'Answer must be A–D',
  duplicate_question: 'Duplicate question text',
};

function recomputePreviewWarnings(
  rows: ParsedPreviewQuestion[],
  existingQuestions: AdminQuestionRow[],
  mode: 'replace' | 'append'
): ParsedPreviewQuestion[] {
  const seen = new Set<string>(
    mode === 'append'
      ? existingQuestions.map((q) => q.question_text.trim().toLowerCase()).filter(Boolean)
      : []
  );

  return rows.map((row, idx) => {
    const warnings: QuestionValidationWarning[] = [];
    if (row.warnings.includes('more_than_4_options')) {
      warnings.push('more_than_4_options');
    }
    const norm = row.questionText.trim().toLowerCase();
    if (!norm) {
      warnings.push('missing_question_text');
    } else if (seen.has(norm)) {
      warnings.push('duplicate_question');
    } else {
      seen.add(norm);
    }

    if ([row.optionA, row.optionB, row.optionC, row.optionD].some((o) => !o.trim())) {
      warnings.push('missing_options');
    }

    const ans = String(row.correctAnswer || '').trim().toUpperCase();
    if (!ans) warnings.push('missing_answer');
    else if (!['A', 'B', 'C', 'D'].includes(ans)) warnings.push('invalid_answer');

    return {
      ...row,
      questionNumber: idx + 1,
      correctAnswer: ans,
      marks: Math.max(1, Number(row.marks) || 4),
      warnings,
    };
  });
}

function emptyEditableQuestion(nextNum: number): Partial<ParsedPreviewQuestion> & { id?: string } {
  return {
    questionNumber: nextNum,
    questionText: '',
    codeBlock: '',
    optionA: '',
    optionB: '',
    optionC: '',
    optionD: '',
    correctAnswer: 'A',
    marks: 4,
    difficulty: 'medium',
  };
}

function rowToEditable(row: AdminQuestionRow): Partial<ParsedPreviewQuestion> & { id: string } {
  return {
    id: row.id,
    questionNumber: row.question_number,
    questionText: row.question_text,
    codeBlock: row.code_block || '',
    optionA: row.option_a,
    optionB: row.option_b,
    optionC: row.option_c,
    optionD: row.option_d,
    correctAnswer: row.correct_answer,
    marks: row.marks,
    difficulty: row.difficulty,
  };
}

export function QuestionManagerTab({
  eventId,
  sets,
  selectedSetId,
  setAttemptCounts,
  questions,
  imports,
  onSelectSet,
  onRefresh,
  onBanner,
}: QuestionManagerTabProps) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const selectedSet = sets.find((s) => s.id === selectedSetId) || null;
  const attemptCount = selectedSetId ? setAttemptCounts[selectedSetId] || 0 : 0;
  const setLocked = attemptCount > 0;

  const [newSetName, setNewSetName] = useState('');
  const [newSetDesc, setNewSetDesc] = useState('');
  const [creatingSet, setCreatingSet] = useState(false);

  const [dragOver, setDragOver] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [pasteMode, setPasteMode] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [showLayout, setShowLayout] = useState(false);
  const [layoutText, setLayoutText] = useState('');

  const [previewImportId, setPreviewImportId] = useState<string | undefined>(undefined);
  const [previewSource, setPreviewSource] = useState('');
  const [previewRows, setPreviewRows] = useState<ParsedPreviewQuestion[]>([]);
  const [fileWarnings, setFileWarnings] = useState<string[]>([]);
  const [scannedPdf, setScannedPdf] = useState(false);
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [approvingMode, setApprovingMode] = useState<'replace' | 'append' | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [savedEditor, setSavedEditor] = useState<
    (Partial<ParsedPreviewQuestion> & { id?: string }) | null
  >(null);
  const [savingQuestion, setSavingQuestion] = useState(false);

  const [confirmModal, setConfirmModal] = useState<{
    type: 'delete_set' | 'delete_question' | 'approve_replace';
    questionId?: string;
    questionNum?: number;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [publishingSet, setPublishingSet] = useState(false);

  async function handlePublishSet() {
    if (!selectedSet) return;
    setPublishingSet(true);
    try {
      const res = await publishAdminQuestionSet(eventId, selectedSet.id);
      onBanner(
        'success',
        `Published common question paper "${selectedSet.name}" (${res.totalQuestions} questions, ${res.totalMarks} raw marks). All teams will receive this exact order.`
      );
      await onRefresh(selectedSet.id);
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Failed to publish question paper.');
    } finally {
      setPublishingSet(false);
    }
  }

  const previewStats = useMemo(() => {
    const blocking = previewRows.filter((r) => r.warnings.some((w) => w !== 'duplicate_question'));
    const duplicates = previewRows.filter((r) => r.warnings.includes('duplicate_question'));
    return {
      total: previewRows.length,
      blockingCount: blocking.length,
      duplicateCount: duplicates.length,
      validCount: previewRows.length - blocking.length,
      totalMarks: previewRows.reduce((acc, r) => acc + (Number(r.marks) || 0), 0),
    };
  }, [previewRows]);

  const filteredQuestions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return questions;
    return questions.filter(
      (item) =>
        item.question_text.toLowerCase().includes(q) ||
        item.option_a.toLowerCase().includes(q) ||
        item.option_b.toLowerCase().includes(q) ||
        item.option_c.toLowerCase().includes(q) ||
        item.option_d.toLowerCase().includes(q) ||
        String(item.question_number) === q
    );
  }, [questions, searchQuery]);

  async function handleCreateSet(e: React.FormEvent) {
    e.preventDefault();
    if (!newSetName.trim()) return;
    setCreatingSet(true);
    try {
      const res = await createAdminQuestionSet(eventId, newSetName.trim(), newSetDesc.trim());
      setNewSetName('');
      setNewSetDesc('');
      onBanner('success', `Question set "${res.set.name}" created.`);
      await onRefresh(res.set.id);
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Failed to create set.');
    } finally {
      setCreatingSet(false);
    }
  }

  async function handleFilePicked(file: File | null | undefined) {
    if (!file) return;
    if (!selectedSetId) {
      onBanner('error', 'Select or create a question set first.');
      return;
    }
    setParsing(true);
    setScannedPdf(false);
    setFileWarnings([]);
    try {
      const res = await uploadAdminQuestionFile({ eventId, setId: selectedSetId, file });
      const computed = recomputePreviewWarnings(res.questions || [], questions, 'replace');
      setPreviewRows(computed);
      setPreviewImportId(res.importId);
      setPreviewSource(file.name);
      setFileWarnings(res.fileWarnings || []);
      setScannedPdf(Boolean(res.scannedPdfSuspected));
      setEditingIdx(null);

      if (res.scannedPdfSuspected) {
        onBanner('error', `Scanned PDF detected in "${file.name}". No extractable text was found.`);
      } else {
        onBanner('success', `Extracted ${computed.length} question(s) from "${file.name}" for review.`);
      }
      await onRefresh(selectedSetId);
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Upload parsing failed.');
    } finally {
      setParsing(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function handleParsePaste() {
    if (!selectedSetId) {
      onBanner('error', 'Select or create a question set first.');
      return;
    }
    if (!pasteText.trim()) return;
    setParsing(true);
    setScannedPdf(false);
    setFileWarnings([]);
    try {
      const res = await parseAdminPastedText({
        eventId,
        setId: selectedSetId,
        rawText: pasteText,
      });
      const computed = recomputePreviewWarnings(res.questions || [], questions, 'replace');
      setPreviewRows(computed);
      setPreviewImportId(res.importId);
      setPreviewSource('Pasted MCQ Text');
      setFileWarnings(res.fileWarnings || []);
      setEditingIdx(null);
      onBanner('success', `Extracted ${computed.length} question(s) from pasted text.`);
      await onRefresh(selectedSetId);
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Failed to parse pasted text.');
    } finally {
      setParsing(false);
    }
  }

  async function handleRejectImport() {
    if (previewImportId) {
      try {
        await requestWithRetry('/api/round2/admin', {
          method: 'POST',
          body: JSON.stringify({ eventId, action: 'discard_import', importId: previewImportId }),
        });
      } catch {
        // Non-blocking cleanup
      }
    }
    setPreviewRows([]);
    setPreviewImportId(undefined);
    setPreviewSource('');
    setFileWarnings([]);
    setScannedPdf(false);
    setEditingIdx(null);
    onBanner('info', 'Uploaded preview batch rejected/discarded.');
    await onRefresh(selectedSetId);
  }

  function updatePreviewRow(idx: number, patch: Partial<ParsedPreviewQuestion>) {
    setPreviewRows((prev) => {
      const next = prev.map((row, i) =>
        i === idx
          ? {
              ...row,
              ...patch,
              warnings: row.warnings.filter((w) => w === 'more_than_4_options'),
            }
          : row
      );
      return recomputePreviewWarnings(next, questions, 'replace');
    });
  }

  async function approveBatch(mode: 'replace' | 'append') {
    if (!selectedSetId || previewRows.length === 0) return;
    setApprovingMode(mode);
    try {
      const res = await approveAdminQuestions({
        eventId,
        setId: selectedSetId,
        mode,
        questions: previewRows,
        importId: previewImportId,
      });
      setPreviewRows([]);
      setPreviewImportId(undefined);
      setPreviewSource('');
      setFileWarnings([]);
      setScannedPdf(false);
      setEditingIdx(null);
      onBanner(
        'success',
        `Approved (${mode}): ${res.totalQuestions} total questions (${res.totalMarks} marks).`
      );
      await onRefresh(selectedSetId);
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Question approval failed.');
    } finally {
      setApprovingMode(null);
    }
  }

  async function saveSingleQuestionModal(e: React.FormEvent) {
    e.preventDefault();
    if (!savedEditor || !selectedSetId) return;
    setSavingQuestion(true);
    try {
      await upsertAdminQuestion({ eventId, setId: selectedSetId, question: savedEditor });
      setSavedEditor(null);
      onBanner('success', 'Saved question updated.');
      await onRefresh(selectedSetId);
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Failed to save question.');
    } finally {
      setSavingQuestion(false);
    }
  }

  async function runConfirmModal() {
    if (!confirmModal) return;
    setConfirmBusy(true);
    try {
      if (confirmModal.type === 'delete_set') {
        await deleteAdminQuestionSet(eventId, selectedSetId);
        onBanner('success', 'Question set deleted.');
        await onRefresh();
      } else if (confirmModal.type === 'delete_question' && confirmModal.questionId) {
        await deleteAdminQuestion({
          eventId,
          setId: selectedSetId,
          questionId: confirmModal.questionId,
        });
        onBanner('success', `Question #${confirmModal.questionNum ?? ''} deleted.`);
        await onRefresh(selectedSetId);
      } else if (confirmModal.type === 'approve_replace') {
        setConfirmModal(null);
        await approveBatch('replace');
        return;
      }
      setConfirmModal(null);
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setConfirmBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* QUESTION SETS BAR */}
      <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div className="space-y-2 flex-1">
            <label htmlFor="standalone-set-select" className="block text-[11px] font-bold uppercase tracking-wider text-sky-400">
              Question Set
            </label>
            <div className="flex flex-wrap items-center gap-2.5">
              <select
                id="standalone-set-select"
                value={selectedSetId}
                onChange={(e) => onSelectSet(e.target.value)}
                className="min-w-[260px] rounded-xl border border-slate-700 bg-[#060913] px-3 py-2 text-xs text-slate-100 focus:border-sky-400 focus:outline-none"
              >
                {sets.length === 0 && <option value="">No sets created</option>}
                {sets.map((s) => {
                  const cnt = setAttemptCounts[s.id] || 0;
                  return (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.total_questions} Qs · {s.status}
                      {cnt > 0 ? ` · 🔒 ${cnt} attempts` : ''})
                    </option>
                  );
                })}
              </select>

              {selectedSet && (
                <>
                  <span
                    className={`rounded-full px-2.5 py-0.5 font-mono text-[11px] font-bold uppercase ${
                      selectedSet.status === 'approved'
                        ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        : 'border border-amber-500/40 bg-amber-500/15 text-amber-300'
                    }`}
                  >
                    {selectedSet.status === 'approved'
                      ? 'PUBLISHED (COMMON PAPER)'
                      : 'DRAFT (UNPUBLISHED)'}
                  </span>
                  <span className="rounded-full border border-slate-700 bg-slate-900 px-2.5 py-0.5 font-mono text-[11px] text-slate-300">
                    {selectedSet.total_questions} Qs · {selectedSet.total_marks} Marks
                  </span>
                  {selectedSet.status !== 'approved' && (
                    <button
                      type="button"
                      disabled={setLocked || questions.length === 0 || publishingSet}
                      onClick={() => void handlePublishSet()}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {publishingSet ? 'Publishing…' : 'Publish Question Paper'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={setLocked || sets.length === 0}
                    onClick={() => setConfirmModal({ type: 'delete_set' })}
                    className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-xs font-semibold text-red-300 hover:bg-red-500/20 disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete Set
                  </button>
                </>
              )}
            </div>
          </div>

          <form onSubmit={handleCreateSet} className="flex flex-wrap items-end gap-2">
            <div>
              <label className="mb-1 block text-[11px] text-slate-400">New Set Name</label>
              <input
                type="text"
                value={newSetName}
                onChange={(e) => setNewSetName(e.target.value)}
                placeholder="e.g. Finals 40 MCQs"
                className="w-44 rounded-xl border border-slate-700 bg-[#060913] px-3 py-1.5 text-xs text-slate-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-slate-400">Note</label>
              <input
                type="text"
                value={newSetDesc}
                onChange={(e) => setNewSetDesc(e.target.value)}
                placeholder="Optional"
                className="w-36 rounded-xl border border-slate-700 bg-[#060913] px-3 py-1.5 text-xs text-slate-100"
              />
            </div>
            <button
              type="submit"
              disabled={creatingSet || !newSetName.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-3.5 py-1.5 text-xs font-bold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              {creatingSet ? 'Creating…' : 'Create Set'}
            </button>
          </form>
        </div>

        {setLocked && (
          <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-amber-500/45 bg-amber-500/10 p-3 text-xs text-amber-200">
            <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
            <div>
              <strong>Historical Attempt Lock (`409 SET_HAS_ATTEMPTS`):</strong> {attemptCount}{' '}
              team attempt(s) reference this set. Editing, deleting, or replacing questions is
              blocked to protect historical scores. Create a new Question Set above for new papers.
            </div>
          </div>
        )}
      </div>

      {/* DIRECT PDF / FILE UPLOAD */}
      <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <Upload className="h-4 w-4 text-sky-400" />
              PDF &amp; Structured Question Upload
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              Upload `.pdf`, `.xlsx`, `.csv`, `.docx`, or `.txt` (up to 10 MB) or paste raw MCQs.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                void downloadAdminProtectedFile('/api/round2/upload?template=csv', 'Round2_Template.csv').catch((err) =>
                  onBanner('error', err instanceof Error ? err.message : 'Download failed')
                )
              }
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 hover:border-sky-400"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" />
              Sample CSV
            </button>
            <button
              type="button"
              onClick={() =>
                void downloadAdminProtectedFile('/api/round2/upload?template=xlsx', 'Round2_Template.xlsx').catch((err) =>
                  onBanner('error', err instanceof Error ? err.message : 'Download failed')
                )
              }
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 hover:border-sky-400"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" />
              Sample XLSX
            </button>
            <button
              type="button"
              onClick={() => {
                if (showLayout) {
                  setShowLayout(false);
                } else if (layoutText) {
                  setShowLayout(true);
                } else {
                  void fetchAdminUploadLayout()
                    .then((txt) => {
                      setLayoutText(txt);
                      setShowLayout(true);
                    })
                    .catch((err) => onBanner('error', err instanceof Error ? err.message : 'Failed to load guide'));
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] font-medium text-sky-300"
            >
              <BookOpen className="h-3.5 w-3.5" />
              {showLayout ? 'Hide Guide' : 'Format Guide'}
            </button>
            <button
              type="button"
              onClick={() => setPasteMode((p) => !p)}
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold ${
                pasteMode
                  ? 'border-sky-400 bg-sky-500/15 text-sky-300'
                  : 'border-slate-700 bg-slate-900 text-slate-200'
              }`}
            >
              <FileText className="h-3.5 w-3.5" />
              {pasteMode ? 'Switch to File Upload' : 'Paste MCQ Text'}
            </button>
          </div>
        </div>

        {showLayout && layoutText && (
          <pre className="max-h-52 overflow-auto rounded-xl border border-slate-800 bg-[#060913] p-3.5 text-[11px] leading-relaxed text-slate-300 whitespace-pre-wrap">
            {layoutText}
          </pre>
        )}

        {!pasteMode ? (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              void handleFilePicked(e.dataTransfer.files?.[0]);
            }}
            className={`flex flex-col items-center justify-center rounded-2xl border-2 border-dashed p-7 text-center transition-colors ${
              dragOver ? 'border-sky-400 bg-sky-500/10' : 'border-slate-700 bg-[#060913] hover:border-slate-500'
            }`}
          >
            <input
              ref={fileRef}
              type="file"
              accept=".pdf,.xlsx,.csv,.docx,.txt"
              onChange={(e) => void handleFilePicked(e.target.files?.[0])}
              className="hidden"
            />
            <Upload className="h-8 w-8 text-sky-400" />
            <p className="mt-2.5 text-xs font-semibold text-slate-100">
              {parsing ? 'Extracting questions cleanly…' : 'Drop PDF, XLSX, CSV, DOCX, or TXT file here'}
            </p>
            <p className="mt-1 text-[11px] text-slate-400">
              Automatic extraction of numbered blocks (`Q1.`, `A)...D)`, `Answer: A`) and tabular sheets
            </p>
            <button
              type="button"
              disabled={parsing || !selectedSetId}
              onClick={() => fileRef.current?.click()}
              className="mt-4 rounded-xl bg-sky-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
            >
              {parsing ? 'Extracting…' : 'Browse Question Paper'}
            </button>
          </div>
        ) : (
          <div className="space-y-2.5">
            <textarea
              rows={7}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder={`1. Which C keyword prevents compiler optimization on hardware registers?\nA) extern\nB) volatile\nC) auto\nD) register\nAnswer: B`}
              className="w-full rounded-xl border border-slate-700 bg-[#060913] p-3 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-sky-400 focus:outline-none"
            />
            <div className="flex justify-end">
              <button
                type="button"
                disabled={parsing || !pasteText.trim() || !selectedSetId}
                onClick={() => void handleParsePaste()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" />
                {parsing ? 'Parsing…' : 'Extract MCQs'}
              </button>
            </div>
          </div>
        )}

        {(fileWarnings.length > 0 || scannedPdf) && (
          <div className="rounded-xl border border-amber-500/45 bg-amber-500/10 p-3 text-xs text-amber-200 space-y-1">
            {scannedPdf && (
              <p className="font-bold text-amber-300">
                Scanned PDF suspected: minimal extractable text found. Run OCR or use XLSX/CSV.
              </p>
            )}
            {fileWarnings.map((w) => (
              <p key={w}>{w}</p>
            ))}
          </div>
        )}
      </div>

      {/* EXTRACTION PREVIEW & APPROVE/REJECT */}
      {previewRows.length > 0 && (
        <div className="rounded-2xl border border-sky-500/40 bg-[#0B1120] p-5 sm:p-6 space-y-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <h3 className="text-sm font-bold text-sky-300">
                Extraction Preview — {previewSource}
              </h3>
              <div className="mt-1.5 flex flex-wrap gap-2 text-[11px]">
                <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-200">
                  Detected: {previewStats.total}
                </span>
                <span className="rounded border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                  Valid: {previewStats.validCount}
                </span>
                {previewStats.blockingCount > 0 && (
                  <span className="rounded border border-red-500/45 bg-red-500/15 px-2 py-0.5 font-bold text-red-300">
                    {previewStats.blockingCount} Blocking
                  </span>
                )}
                {previewStats.duplicateCount > 0 && (
                  <span className="rounded border border-amber-500/45 bg-amber-500/15 px-2 py-0.5 font-bold text-amber-300">
                    {previewStats.duplicateCount} Duplicate
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {previewStats.duplicateCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setPreviewRows((prev) =>
                      recomputePreviewWarnings(
                        prev.filter((r) => !r.warnings.includes('duplicate_question')),
                        questions,
                        'replace'
                      )
                    );
                    setEditingIdx(null);
                  }}
                  className="rounded-xl border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200"
                >
                  Remove Duplicates
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleRejectImport()}
                className="inline-flex items-center gap-1 rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs font-semibold text-red-300 hover:bg-red-500/20"
              >
                <XCircle className="h-3.5 w-3.5" />
                Reject Import
              </button>
              <button
                type="button"
                disabled={setLocked || previewStats.blockingCount > 0 || approvingMode !== null}
                onClick={() => void approveBatch('append')}
                className="inline-flex items-center gap-1 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-bold text-sky-300 disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                Publish &amp; Append
              </button>
              <button
                type="button"
                disabled={setLocked || previewStats.blockingCount > 0 || approvingMode !== null}
                onClick={() => {
                  if (questions.length > 0) setConfirmModal({ type: 'approve_replace' });
                  else void approveBatch('replace');
                }}
                className="inline-flex items-center gap-1 rounded-xl bg-emerald-500 px-3.5 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                Publish Common Paper
              </button>
            </div>
          </div>

          <div className="space-y-2.5 max-h-[520px] overflow-y-auto pr-1">
            {previewRows.map((row, idx) => {
              const blocking = row.warnings.some((w) => w !== 'duplicate_question');
              const isDup = row.warnings.includes('duplicate_question');
              const isEd = editingIdx === idx;
              return (
                <div
                  key={`${idx}-${row.questionNumber}`}
                  className={`rounded-xl border p-3.5 ${
                    blocking
                      ? 'border-red-500/50 bg-red-500/10'
                      : isDup
                        ? 'border-amber-500/50 bg-amber-500/10'
                        : 'border-slate-800 bg-[#060913]'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] font-bold text-sky-300">
                        Q{row.questionNumber}
                      </span>
                      <span className="rounded bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                        Ans: {row.correctAnswer || '—'} · {row.marks} mk
                      </span>
                      {row.warnings.map((w) => (
                        <span
                          key={w}
                          className="inline-flex items-center gap-1 rounded bg-red-500/20 px-2 py-0.5 text-[11px] font-semibold text-red-200"
                        >
                          <AlertTriangle className="h-3 w-3" />
                          {WARNING_LABELS[w] || w}
                        </span>
                      ))}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingIdx(isEd ? null : idx)}
                        className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-200"
                      >
                        {isEd ? 'Done' : 'Edit'}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setPreviewRows((prev) =>
                            recomputePreviewWarnings(
                              prev.filter((_, i) => i !== idx),
                              questions,
                              'replace'
                            )
                          )
                        }
                        className="rounded border border-red-500/35 bg-red-500/10 px-2 py-1 text-[11px] text-red-300"
                      >
                        Reject Row
                      </button>
                    </div>
                  </div>

                  {!isEd ? (
                    <div className="mt-2 space-y-1.5">
                      <p className="text-xs font-medium text-slate-100">{row.questionText || '(empty prompt)'}</p>
                      <div className="grid gap-1.5 text-[11px] text-slate-300 sm:grid-cols-2">
                        {(['A', 'B', 'C', 'D'] as const).map((k) => {
                          const isAns = row.correctAnswer.toUpperCase() === k;
                          return (
                            <div
                              key={k}
                              className={`rounded border px-2 py-1 ${
                                isAns
                                  ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-200'
                                  : 'border-slate-800 bg-slate-950/60'
                              }`}
                            >
                              <strong>{k})</strong> {row[`option${k}`] || '(missing)'}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div className="mt-3 space-y-2 border-t border-slate-800 pt-3">
                      <textarea
                        rows={2}
                        value={row.questionText}
                        onChange={(e) => updatePreviewRow(idx, { questionText: e.target.value })}
                        className="w-full rounded border border-slate-700 bg-slate-950 p-2 text-xs text-slate-100"
                      />
                      <div className="grid gap-2 sm:grid-cols-2">
                        {(['A', 'B', 'C', 'D'] as const).map((k) => (
                          <input
                            key={k}
                            type="text"
                            value={row[`option${k}`]}
                            onChange={(e) => updatePreviewRow(idx, { [`option${k}`]: e.target.value })}
                            placeholder={`Option ${k}`}
                            className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                          />
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-3 text-[11px] text-slate-300">
                        <label>
                          Correct Answer:{' '}
                          <select
                            value={row.correctAnswer}
                            onChange={(e) => updatePreviewRow(idx, { correctAnswer: e.target.value })}
                            className="ml-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                          >
                            <option value="">Select…</option>
                            <option value="A">A</option>
                            <option value="B">B</option>
                            <option value="C">C</option>
                            <option value="D">D</option>
                          </select>
                        </label>
                        <label>
                          Marks:{' '}
                          <input
                            type="number"
                            min={1}
                            value={row.marks}
                            onChange={(e) => updatePreviewRow(idx, { marks: Number(e.target.value) || 4 })}
                            className="ml-1 w-16 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                          />
                        </label>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* SAVED QUESTION BANK */}
      <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-sm font-bold text-slate-100">
              Saved Questions ({questions.length})
            </h3>
            <p className="text-xs text-slate-400">PostgreSQL `quiz_questions` rows in selected set.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter questions…"
                className="w-44 rounded-xl border border-slate-700 bg-[#060913] pl-8 pr-3 py-1.5 text-xs text-slate-100"
              />
            </div>
            <button
              type="button"
              disabled={!selectedSetId || setLocked}
              onClick={() => setSavedEditor(emptyEditableQuestion(questions.length + 1))}
              className="inline-flex items-center gap-1 rounded-xl bg-sky-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-sky-400 disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Question
            </button>
            <button
              type="button"
              disabled={!selectedSetId || questions.length === 0}
              onClick={() =>
                void downloadAdminProtectedFile(
                  `/api/round2/admin?eventId=${encodeURIComponent(eventId)}&setId=${encodeURIComponent(selectedSetId)}&export=questions`,
                  `Round2_Questions_${selectedSetId}.csv`
                ).catch((err) => onBanner('error', err instanceof Error ? err.message : 'Export failed'))
              }
              className="inline-flex items-center gap-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-200"
            >
              <Download className="h-3.5 w-3.5" />
              Export CSV
            </button>
          </div>
        </div>

        {filteredQuestions.length === 0 ? (
          <div className="rounded-xl border border-slate-800 bg-[#060913] p-8 text-center text-xs text-slate-400">
            {questions.length === 0 ? 'No saved questions yet. Upload a PDF/Excel paper above.' : 'No matches found.'}
          </div>
        ) : (
          <div className="space-y-2 max-h-[500px] overflow-y-auto pr-1">
            {filteredQuestions.map((item) => (
              <div key={item.id} className="rounded-xl border border-slate-800 bg-[#060913] p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] font-bold text-sky-300">
                      #{item.question_number}
                    </span>
                    <span className="rounded border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] font-bold text-emerald-300">
                      Ans: {item.correct_answer}
                    </span>
                    <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300">
                      {item.marks} mk · {item.difficulty}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={setLocked}
                      onClick={() => setSavedEditor(rowToEditable(item))}
                      className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-200 disabled:opacity-40"
                    >
                      <Edit3 className="h-3 w-3" /> Edit
                    </button>
                    <button
                      type="button"
                      disabled={setLocked}
                      onClick={() =>
                        setConfirmModal({
                          type: 'delete_question',
                          questionId: item.id,
                          questionNum: item.question_number,
                        })
                      }
                      className="inline-flex items-center gap-1 rounded border border-red-500/35 bg-red-500/10 px-2 py-1 text-[11px] text-red-300 disabled:opacity-40"
                    >
                      <Trash2 className="h-3 w-3" /> Delete
                    </button>
                  </div>
                </div>
                <p className="mt-2 text-xs font-medium text-slate-100">{item.question_text}</p>
                {item.code_block && (
                  <pre className="mt-2 overflow-x-auto rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px] text-sky-200">
                    {item.code_block}
                  </pre>
                )}
                <div className="mt-2 grid gap-1.5 text-[11px] text-slate-400 sm:grid-cols-2">
                  {(['a', 'b', 'c', 'd'] as const).map((k) => {
                    const upper = k.toUpperCase() as OptionKey;
                    const isAns = item.correct_answer === upper;
                    return (
                      <div
                        key={k}
                        className={`rounded border px-2 py-1 ${
                          isAns
                            ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                            : 'border-slate-800 bg-slate-950/60'
                        }`}
                      >
                        <strong>{upper})</strong> {item[`option_${k}`]}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {imports.length > 0 && (
        <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5">
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300 mb-3">
            Upload &amp; Parse History ({imports.length})
          </h4>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] text-slate-400">
                  <th className="py-1.5 pr-3">File / Source</th>
                  <th className="py-1.5 pr-3">Type</th>
                  <th className="py-1.5 pr-3">Detected</th>
                  <th className="py-1.5 pr-3">Status</th>
                  <th className="py-1.5">By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {imports.slice(0, 8).map((imp) => (
                  <tr key={imp.id}>
                    <td className="py-2 pr-3 font-medium text-slate-200">{imp.file_name || imp.source_type}</td>
                    <td className="py-2 pr-3 uppercase text-slate-400">{imp.source_type}</td>
                    <td className="py-2 pr-3">{imp.detected_count}</td>
                    <td className="py-2 pr-3 font-mono text-[10px] uppercase text-sky-300">{imp.status}</td>
                    <td className="py-2 text-slate-400">{imp.uploaded_by || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ADD / EDIT SAVED QUESTION MODAL */}
      {savedEditor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
          <form
            onSubmit={saveSingleQuestionModal}
            className="w-full max-w-xl rounded-2xl border border-slate-700 bg-[#0B1120] p-6 space-y-3.5 max-h-[90vh] overflow-y-auto"
          >
            <h3 className="text-base font-bold text-slate-100">
              {savedEditor.id ? `Edit Question #${savedEditor.questionNumber}` : 'Add Question'}
            </h3>
            <textarea
              rows={3}
              required
              value={savedEditor.questionText || ''}
              onChange={(e) => setSavedEditor((p) => (p ? { ...p, questionText: e.target.value } : p))}
              placeholder="Question prompt"
              className="w-full rounded-xl border border-slate-700 bg-[#060913] p-2.5 text-xs text-slate-100"
            />
            <textarea
              rows={2}
              value={savedEditor.codeBlock || ''}
              onChange={(e) => setSavedEditor((p) => (p ? { ...p, codeBlock: e.target.value } : p))}
              placeholder="Optional C code snippet"
              className="w-full rounded-xl border border-slate-700 bg-[#060913] p-2.5 font-mono text-xs text-slate-100"
            />
            <div className="grid gap-2.5 sm:grid-cols-2">
              {(['A', 'B', 'C', 'D'] as const).map((k) => (
                <input
                  key={k}
                  type="text"
                  required
                  value={savedEditor[`option${k}`] || ''}
                  onChange={(e) =>
                    setSavedEditor((p) => (p ? { ...p, [`option${k}`]: e.target.value } : p))
                  }
                  placeholder={`Option ${k}`}
                  className="rounded-xl border border-slate-700 bg-[#060913] px-2.5 py-1.5 text-xs text-slate-100"
                />
              ))}
            </div>
            <div className="grid gap-2.5 sm:grid-cols-4 text-xs">
              <input
                type="number"
                min={1}
                value={savedEditor.questionNumber || 1}
                onChange={(e) =>
                  setSavedEditor((p) => (p ? { ...p, questionNumber: Number(e.target.value) || 1 } : p))
                }
                className="rounded-xl border border-slate-700 bg-[#060913] px-2.5 py-1.5 text-slate-100"
              />
              <select
                value={savedEditor.correctAnswer || 'A'}
                onChange={(e) =>
                  setSavedEditor((p) => (p ? { ...p, correctAnswer: e.target.value as OptionKey } : p))
                }
                className="rounded-xl border border-slate-700 bg-[#060913] px-2.5 py-1.5 text-slate-100"
              >
                <option value="A">Ans: A</option>
                <option value="B">Ans: B</option>
                <option value="C">Ans: C</option>
                <option value="D">Ans: D</option>
              </select>
              <input
                type="number"
                min={1}
                value={savedEditor.marks || 4}
                onChange={(e) =>
                  setSavedEditor((p) => (p ? { ...p, marks: Number(e.target.value) || 4 } : p))
                }
                className="rounded-xl border border-slate-700 bg-[#060913] px-2.5 py-1.5 text-slate-100"
              />
              <select
                value={savedEditor.difficulty || 'medium'}
                onChange={(e) =>
                  setSavedEditor((p) =>
                    p ? { ...p, difficulty: e.target.value as DifficultyLevel } : p
                  )
                }
                className="rounded-xl border border-slate-700 bg-[#060913] px-2.5 py-1.5 text-slate-100"
              >
                <option value="easy">Easy</option>
                <option value="medium">Medium</option>
                <option value="hard">Hard</option>
              </select>
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                disabled={savingQuestion}
                onClick={() => setSavedEditor(null)}
                className="rounded-xl border border-slate-700 bg-slate-900 px-4 py-2 text-xs font-semibold text-slate-200"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingQuestion}
                className="rounded-xl bg-sky-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-sky-400"
              >
                {savingQuestion ? 'Saving…' : 'Save Question'}
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmActionModal
        open={confirmModal !== null}
        title={
          confirmModal?.type === 'delete_set'
            ? 'Delete Question Set?'
            : confirmModal?.type === 'delete_question'
              ? `Delete Question #${confirmModal.questionNum}?`
              : 'Replace Existing Questions?'
        }
        description={
          confirmModal?.type === 'approve_replace'
            ? `Replaces ${questions.length} saved question(s) in "${selectedSet?.name}" with ${previewRows.length} extracted question(s).`
            : 'This permanently deletes the selected item from PostgreSQL.'
        }
        confirmLabel={confirmModal?.type === 'approve_replace' ? 'Approve & Replace' : 'Delete'}
        severity={confirmModal?.type === 'approve_replace' ? 'warning' : 'danger'}
        busy={confirmBusy}
        onCancel={() => setConfirmModal(null)}
        onConfirm={runConfirmModal}
      />
    </div>
  );
}
