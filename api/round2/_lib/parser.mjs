import ExcelJS from 'exceljs';
import mammoth from 'mammoth';
import { extractText } from 'unpdf';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

export const ALLOWED_EXTENSIONS = new Set(['.csv', '.xlsx', '.docx', '.pdf', '.txt']);

export const CSV_HEADERS = [
  'question_number',
  'question_text',
  'code_block',
  'option_a',
  'option_b',
  'option_c',
  'option_d',
  'correct_answer',
  'marks',
  'difficulty',
];

export const SAMPLE_QUESTIONS = [
  {
    questionNumber: 1,
    questionText: 'What is the output of the following C program?',
    codeBlock: `#include <stdio.h>\nint main() {\n    int x = 5;\n    printf("%d %d", x++, ++x);\n    return 0;\n}`,
    optionA: '5 7',
    optionB: '6 7',
    optionC: '5 6',
    optionD: 'Undefined behavior',
    correctAnswer: 'D',
    marks: 4,
    difficulty: 'medium',
  },
  {
    questionNumber: 2,
    questionText: 'What will be printed when the following C code executes?',
    codeBlock: `#include <stdio.h>\nint counter() {\n    static int count = 0;\n    count++;\n    return count;\n}\nint main() {\n    printf("%d ", counter());\n    printf("%d", counter());\n    return 0;\n}`,
    optionA: '1 1',
    optionB: '1 2',
    optionC: '0 1',
    optionD: '2 2',
    correctAnswer: 'B',
    marks: 4,
    difficulty: 'easy',
  },
  {
    questionNumber: 3,
    questionText: 'What does the pointer expression evaluate to in C?',
    codeBlock: `#include <stdio.h>\nint main() {\n    int arr[] = {10, 20, 30, 40};\n    int *p = arr;\n    printf("%d", *(p + 2));\n    return 0;\n}`,
    optionA: '10',
    optionB: '20',
    optionC: '30',
    optionD: '40',
    correctAnswer: 'C',
    marks: 4,
    difficulty: 'easy',
  },
  {
    questionNumber: 4,
    questionText: 'What is the output of the following bitwise operation?',
    codeBlock: `#include <stdio.h>\nint main() {\n    int a = 12, b = 10;\n    printf("%d", a ^ b);\n    return 0;\n}`,
    optionA: '6',
    optionB: '8',
    optionC: '14',
    optionD: '2',
    correctAnswer: 'A',
    marks: 4,
    difficulty: 'medium',
  },
  {
    questionNumber: 5,
    questionText: 'What is the return value of f(4) for the recursive function below?',
    codeBlock: `int f(int n) {\n    if (n <= 1) return 1;\n    return n * f(n - 1);\n}`,
    optionA: '10',
    optionB: '16',
    optionC: '24',
    optionD: '12',
    correctAnswer: 'C',
    marks: 4,
    difficulty: 'easy',
  },
];

export const LAYOUT_DOCUMENTATION = `Plain Text / Word (.docx) / PDF (.pdf) Question Layout:

1. Question text goes here (required)
\`\`\`c
// Optional C code block (fenced with \`\`\`c ... \`\`\` or [CODE]...[/CODE])
#include <stdio.h>
int main() {
    int a = 5;
    printf("%d", a++);
    return 0;
}
\`\`\`
A) Option A text
B) Option B text
C) Option C text
D) Option D text
Answer: B
Marks: 4
Difficulty: easy

Rules:
- Start each question with "1.", "1)", "Q1.", "Q1:" or "Question 1:".
- Provide exactly four options labeled A to D (e.g., "A) ...", "A. ...", or "(A) ...").
- Include "Answer: X" (where X is A, B, C, or D).
- Marks (default 4) and Difficulty (easy | medium | hard or beginner | intermediate | advanced, default medium) are optional.`;

const DIFFICULTY_ALIASES = {
  easy: 'easy',
  beginner: 'easy',
  medium: 'medium',
  intermediate: 'medium',
  hard: 'hard',
  advanced: 'hard',
};

export function normalizeDifficulty(raw, fallback = 'medium') {
  const clean = String(raw || '')
    .trim()
    .toLowerCase();
  return DIFFICULTY_ALIASES[clean] || fallback;
}

export function getFileExtension(fileName = '') {
  const lower = String(fileName).trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? lower.slice(dot) : '';
}

export function validateFileBuffer(fileName, buffer) {
  const ext = getFileExtension(fileName);
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    const err = new Error(
      `Unsupported file type "${ext || 'unknown'}". Allowed formats: .csv, .xlsx, .docx, .pdf, .txt`
    );
    err.statusCode = 400;
    throw err;
  }

  if (!buffer || buffer.length === 0) {
    const err = new Error('Uploaded file is empty.');
    err.statusCode = 400;
    throw err;
  }

  if (buffer.length > MAX_UPLOAD_BYTES) {
    const err = new Error('Uploaded file exceeds the 10 MB limit.');
    err.statusCode = 413;
    throw err;
  }

  if (ext === '.xlsx' || ext === '.docx') {
    const isZip =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07);
    if (!isZip) {
      const err = new Error(
        `Invalid ${ext.toUpperCase()} file signature. Please upload a valid ${ext} file (not renamed or corrupted).`
      );
      err.statusCode = 400;
      throw err;
    }
  } else if (ext === '.pdf') {
    const head = buffer.subarray(0, Math.min(1024, buffer.length)).toString('latin1');
    if (!head.includes('%PDF-')) {
      const err = new Error('Invalid PDF file signature. Please upload a valid PDF document.');
      err.statusCode = 400;
      throw err;
    }
  } else {
    // .csv / .txt: reject NUL bytes or binary headers
    if (buffer.includes(0x00)) {
      const err = new Error('Text/CSV file appears to be binary or encoded in UTF-16. Please save as UTF-8.');
      err.statusCode = 400;
      throw err;
    }
  }

  return ext;
}

function escapeCsvCell(val) {
  const str = val === null || val === undefined ? '' : String(val);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildCsvTemplate({ blank = false } = {}) {
  const rows = blank
    ? [
        [1, '', '', '', '', '', '', '', 4, 'medium'],
      ]
    : SAMPLE_QUESTIONS.map((q) => [
        q.questionNumber,
        q.questionText,
        q.codeBlock,
        q.optionA,
        q.optionB,
        q.optionC,
        q.optionD,
        q.correctAnswer,
        q.marks,
        q.difficulty,
      ]);
  return [CSV_HEADERS.join(','), ...rows.map((r) => r.map(escapeCsvCell).join(','))].join('\r\n');
}

export function exportQuestionsToCsv(questions) {
  const rows = (questions || []).map((q, idx) => [
    q.questionNumber ?? q.question_number ?? idx + 1,
    q.questionText ?? q.question_text ?? '',
    q.codeBlock ?? q.code_block ?? '',
    q.optionA ?? q.option_a ?? '',
    q.optionB ?? q.option_b ?? '',
    q.optionC ?? q.option_c ?? '',
    q.optionD ?? q.option_d ?? '',
    q.correctAnswer ?? q.correct_answer ?? '',
    q.marks ?? 4,
    q.difficulty ?? 'medium',
  ]);
  return [CSV_HEADERS.join(','), ...rows.map((r) => r.map(escapeCsvCell).join(','))].join('\r\n');
}

export async function buildXlsxTemplate({ blank = false } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'INCEPTA Quiz Engine';
  wb.created = new Date();

  const sheet = wb.addWorksheet('Questions');
  sheet.columns = [
    { header: 'question_number', key: 'questionNumber', width: 16 },
    { header: 'question_text', key: 'questionText', width: 42 },
    { header: 'code_block', key: 'codeBlock', width: 44 },
    { header: 'option_a', key: 'optionA', width: 22 },
    { header: 'option_b', key: 'optionB', width: 22 },
    { header: 'option_c', key: 'optionC', width: 22 },
    { header: 'option_d', key: 'optionD', width: 22 },
    { header: 'correct_answer', key: 'correctAnswer', width: 16 },
    { header: 'marks', key: 'marks', width: 10 },
    { header: 'difficulty', key: 'difficulty', width: 14 },
  ];

  sheet.getRow(1).font = { bold: true };
  if (blank) {
    sheet.addRow({
      questionNumber: 1,
      questionText: '',
      codeBlock: '',
      optionA: '',
      optionB: '',
      optionC: '',
      optionD: '',
      correctAnswer: '',
      marks: 4,
      difficulty: 'medium',
    });
  } else {
    for (const q of SAMPLE_QUESTIONS) {
      sheet.addRow(q);
    }
  }

  const guide = wb.addWorksheet('Instructions');
  guide.getColumn(1).width = 95;
  guide.addRow(['INCEPTA Round 2 (C Programming Quiz) — Excel Import Template Guide']);
  guide.addRow(['1. Do not rename the column headers in row 1 of the "Questions" sheet.']);
  guide.addRow(['2. Fill one question per row. code_block is optional (supports multi-line C snippets).']);
  guide.addRow(['3. option_a through option_d are required (four options).']);
  guide.addRow(['4. correct_answer must be A, B, C, or D.']);
  guide.addRow(['5. marks defaults to 4 (25 questions x 4 marks = 100 total).']);
  guide.addRow([
    '6. difficulty accepts easy/medium/hard or beginner/intermediate/advanced (stored normalized).',
  ]);

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

/**
 * RFC-4180 compliant CSV parser handling quoted multi-line fields and escaped quotes.
 */
export function parseCsvRows(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => String(cell).trim() !== ''));
}

const HEADER_ALIASES = {
  question_number: 'questionNumber',
  q_no: 'questionNumber',
  qno: 'questionNumber',
  number: 'questionNumber',
  no: 'questionNumber',
  '#': 'questionNumber',
  question_text: 'questionText',
  question: 'questionText',
  prompt: 'questionText',
  code_block: 'codeBlock',
  code: 'codeBlock',
  c_code: 'codeBlock',
  snippet: 'codeBlock',
  option_a: 'optionA',
  opt_a: 'optionA',
  a: 'optionA',
  option_b: 'optionB',
  opt_b: 'optionB',
  b: 'optionB',
  option_c: 'optionC',
  opt_c: 'optionC',
  c: 'optionC',
  option_d: 'optionD',
  opt_d: 'optionD',
  d: 'optionD',
  option_e: 'optionE',
  opt_e: 'optionE',
  e: 'optionE',
  correct_answer: 'correctAnswer',
  answer: 'correctAnswer',
  ans: 'correctAnswer',
  correct: 'correctAnswer',
  marks: 'marks',
  points: 'marks',
  score: 'marks',
  difficulty: 'difficulty',
  level: 'difficulty',
};

function normalizeHeaderName(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function mapTabularRowsToQuestions(rows, fileWarnings) {
  if (!rows || rows.length === 0) {
    fileWarnings.push('The uploaded spreadsheet/CSV is empty.');
    return [];
  }

  const rawHeaders = rows[0].map(normalizeHeaderName);
  const colIndex = {};
  rawHeaders.forEach((h, idx) => {
    const mapped = HEADER_ALIASES[h];
    if (mapped && colIndex[mapped] === undefined) {
      colIndex[mapped] = idx;
    }
  });

  if (colIndex.questionText === undefined) {
    fileWarnings.push(
      'Missing "question_text" header column. Expected columns: question_number, question_text, code_block, option_a, option_b, option_c, option_d, correct_answer, marks, difficulty.'
    );
    return [];
  }

  const parsed = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    const get = (key) => {
      const idx = colIndex[key];
      return idx === undefined ? '' : String(cells[idx] ?? '').trim();
    };

    const qText = get('questionText');
    const codeBlock = get('codeBlock');
    const optA = get('optionA');
    const optB = get('optionB');
    const optC = get('optionC');
    const optD = get('optionD');
    const optE = get('optionE');
    const ansRaw = get('correctAnswer').toUpperCase();

    if (!qText && !optA && !optB && !optC && !optD && !ansRaw) {
      continue;
    }

    const qNumRaw = parseInt(get('questionNumber'), 10);
    const marksRaw = parseInt(get('marks'), 10);
    const difficulty = normalizeDifficulty(get('difficulty'));

    const extraOptionsCount = optE ? 5 : 4;
    const nonEmptyBase = [optA, optB, optC, optD].filter(Boolean).length;

    parsed.push({
      questionNumber: Number.isFinite(qNumRaw) && qNumRaw > 0 ? qNumRaw : parsed.length + 1,
      questionText: qText,
      codeBlock: codeBlock || '',
      optionA: optA,
      optionB: optB,
      optionC: optC,
      optionD: optD,
      correctAnswer: ansRaw.replace(/[^A-Z]/g, '').slice(0, 1),
      marks: Number.isFinite(marksRaw) && marksRaw > 0 ? marksRaw : 4,
      difficulty,
      detectedOptionCount: optE ? extraOptionsCount : nonEmptyBase,
    });
  }

  return parsed;
}

function extractExcelCellText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) {
      return value.richText.map((part) => part.text || '').join('');
    }
    if ('result' in value) {
      return value.result === null || value.result === undefined ? '' : String(value.result);
    }
    if ('text' in value) return String(value.text || '');
    if ('hyperlink' in value) return String(value.text || value.hyperlink || '');
  }
  return String(value);
}

async function parseXlsxBuffer(buffer, fileWarnings) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);

  const preferred =
    wb.worksheets.find((ws) => ws.name.trim().toLowerCase() === 'questions') ||
    wb.worksheets.find((ws) => ws.rowCount > 0);

  if (!preferred) {
    fileWarnings.push('No readable worksheet found in Excel file.');
    return [];
  }

  const rows = [];
  preferred.eachRow({ includeEmpty: false }, (row) => {
    const vals = [];
    for (let c = 1; c <= Math.max(row.cellCount, 10); c++) {
      vals.push(extractExcelCellText(row.getCell(c).value));
    }
    if (vals.some((v) => v.trim() !== '')) {
      rows.push(vals);
    }
  });

  return mapTabularRowsToQuestions(rows, fileWarnings);
}

function looksLikeCCodeLine(line) {
  const t = line.trim();
  if (!t) return false;
  return (
    /^#(include|define|if|ifdef|ifndef|endif|pragma)\b/.test(t) ||
    /^(int|void|char|float|double|long|short|unsigned|struct|typedef|return|printf|scanf|for|while|switch)\b/.test(
      t
    ) ||
    /[{};]$/.test(t) ||
    /^\s{2,}\S+/.test(line)
  );
}

/**
 * Parses structured plain text from .txt, .docx, .pdf, or paste-text input.
 * Documented layout: question number, question text, optional code block,
 * options A to D, Answer: X, optional Marks & Difficulty.
 */
export function parseStructuredText(rawText, fileWarnings = []) {
  const normalized = String(rawText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ');

  const lines = normalized.split('\n');
  const blocks = [];
  let current = null;
  let inFencedCode = false;
  let fenceType = '';

  const qStartRe = /^(?:question\s+|q\s*)?(\d{1,3})\s*(?:[.)\]:-])\s*(.+)$/i;

  for (const line of lines) {
    const trimmed = line.trim();

    if (/^```/.test(trimmed) || /^\[CODE\]$/i.test(trimmed) || /^\[\/CODE\]$/i.test(trimmed)) {
      if (!inFencedCode && (/^```/.test(trimmed) || /^\[CODE\]$/i.test(trimmed))) {
        inFencedCode = true;
        fenceType = /^\[CODE\]$/i.test(trimmed) ? 'bracket' : 'backtick';
        if (current) current.lines.push('__CODE_START__');
        continue;
      }
      if (
        inFencedCode &&
        ((fenceType === 'backtick' && /^```/.test(trimmed)) ||
          (fenceType === 'bracket' && /^\[\/CODE\]$/i.test(trimmed)))
      ) {
        inFencedCode = false;
        fenceType = '';
        if (current) current.lines.push('__CODE_END__');
        continue;
      }
    }

    if (!inFencedCode) {
      const qMatch = trimmed.match(qStartRe);
      if (qMatch) {
        const qNum = parseInt(qMatch[1], 10);
        // Avoid treating numbered code lines like "1) ..." inside prose unless it's plausibly a new question
        if (!current || current.hasSeenOption || current.hasSeenAnswer || qNum === blocks.length + 1) {
          if (current) blocks.push(current);
          current = {
            questionNumber: qNum,
            lines: [qMatch[2].trim()],
            hasSeenOption: false,
            hasSeenAnswer: false,
          };
          continue;
        }
      }
    }

    if (current) {
      if (!inFencedCode && /^\(?[A-F]\s*[.):-]\s+/i.test(trimmed)) {
        current.hasSeenOption = true;
      }
      if (!inFencedCode && /^(?:correct\s*)?(?:answer|ans)\s*[:=-]/i.test(trimmed)) {
        current.hasSeenAnswer = true;
      }
      current.lines.push(line);
    }
  }
  if (current) blocks.push(current);

  if (blocks.length === 0) {
    fileWarnings.push(
      'No numbered questions detected. Follow the documented layout: start each question with "1. ...", list options A) to D), and add "Answer: X".'
    );
    return [];
  }

  const parsed = [];
  for (const blk of blocks) {
    const promptLines = [];
    const codeLines = [];
    const optionsMap = {};
    let currentOptKey = null;
    let answer = '';
    let marks = 4;
    let difficulty = 'medium';
    let codeMode = false;
    let hasExplicitCode = false;

    for (const rawLine of blk.lines) {
      const trimmed = rawLine.trim();

      if (trimmed === '__CODE_START__') {
        codeMode = true;
        hasExplicitCode = true;
        continue;
      }
      if (trimmed === '__CODE_END__') {
        codeMode = false;
        continue;
      }
      if (codeMode) {
        codeLines.push(rawLine);
        continue;
      }

      const ansMatch = trimmed.match(/^(?:correct\s*)?(?:answer|ans)\s*[:=-]\s*\(?([A-Z])\)?/i);
      if (ansMatch) {
        answer = ansMatch[1].toUpperCase();
        currentOptKey = null;
        continue;
      }

      const marksMatch = trimmed.match(/^(?:marks|points|score)\s*[:=-]\s*(\d+)/i);
      if (marksMatch) {
        marks = Math.max(1, parseInt(marksMatch[1], 10));
        currentOptKey = null;
        continue;
      }

      const diffMatch = trimmed.match(
        /^(?:difficulty|level)\s*[:=-]\s*(easy|medium|hard|beginner|intermediate|advanced)\b/i
      );
      if (diffMatch) {
        difficulty = normalizeDifficulty(diffMatch[1]);
        currentOptKey = null;
        continue;
      }

      const optMatch = trimmed.match(/^\(?([A-H])(?:\)|\.|:|-)\s+(.+)$/);
      if (optMatch) {
        const key = optMatch[1].toUpperCase();
        optionsMap[key] = optMatch[2].trim();
        currentOptKey = key;
        continue;
      }

      if (currentOptKey) {
        if (trimmed) {
          optionsMap[currentOptKey] = `${optionsMap[currentOptKey]} ${trimmed}`.trim();
        }
        continue;
      }

      if (trimmed || promptLines.length > 0) {
        promptLines.push(rawLine);
      }
    }

    let questionText = '';
    let codeBlock = codeLines.join('\n').trim();

    if (!hasExplicitCode && promptLines.length > 1) {
      const textParts = [];
      const inferredCode = [];
      let enteredCode = false;
      for (let i = 0; i < promptLines.length; i++) {
        const l = promptLines[i];
        if (i > 0 && (enteredCode || looksLikeCCodeLine(l))) {
          enteredCode = true;
          inferredCode.push(l);
        } else {
          textParts.push(l.trim());
        }
      }
      questionText = textParts.filter(Boolean).join(' ').trim();
      if (inferredCode.length > 0) {
        codeBlock = inferredCode.join('\n').trim();
      }
    } else {
      questionText = promptLines.map((l) => l.trim()).filter(Boolean).join(' ').trim();
    }

    const detectedKeys = Object.keys(optionsMap);
    const nonEmptyCore = ['A', 'B', 'C', 'D'].filter((k) => Boolean(optionsMap[k])).length;
    const extraKeys = detectedKeys.filter((k) => !['A', 'B', 'C', 'D'].includes(k));

    parsed.push({
      questionNumber: blk.questionNumber || parsed.length + 1,
      questionText,
      codeBlock,
      optionA: optionsMap.A || '',
      optionB: optionsMap.B || '',
      optionC: optionsMap.C || '',
      optionD: optionsMap.D || '',
      correctAnswer: answer,
      marks,
      difficulty,
      detectedOptionCount: extraKeys.length > 0 ? 4 + extraKeys.length : nonEmptyCore,
    });
  }

  return parsed;
}

export function validateParsedQuestions(questions, existingQuestions = []) {
  const seen = new Map();
  for (const ex of existingQuestions || []) {
    const fp = fingerprintQuestion(
      ex.questionText ?? ex.question_text ?? '',
      ex.codeBlock ?? ex.code_block ?? ''
    );
    if (fp) seen.set(fp, 'existing');
  }

  let validCount = 0;
  let warningCount = 0;
  let totalMarks = 0;

  const validated = (questions || []).map((q, idx) => {
    const warnings = [];
    const questionText = String(q.questionText || '').trim();
    const codeBlock = String(q.codeBlock || '').trim();
    const optionA = String(q.optionA || '').trim();
    const optionB = String(q.optionB || '').trim();
    const optionC = String(q.optionC || '').trim();
    const optionD = String(q.optionD || '').trim();
    const correctAnswer = String(q.correctAnswer || '')
      .trim()
      .toUpperCase();
    const marks = Math.max(1, Number(q.marks) || 4);
    const difficulty = normalizeDifficulty(q.difficulty);

    if (!questionText) warnings.push('missing_question_text');

    const nonEmptyCount = [optionA, optionB, optionC, optionD].filter(Boolean).length;
    if (q.detectedOptionCount && q.detectedOptionCount > 4) {
      warnings.push('more_than_4_options');
    } else if (nonEmptyCount < 4) {
      warnings.push('fewer_than_4_options');
      warnings.push('missing_options');
    }

    if (!correctAnswer) {
      warnings.push('missing_answer');
    } else if (!['A', 'B', 'C', 'D'].includes(correctAnswer)) {
      warnings.push('invalid_answer');
    }

    const fp = fingerprintQuestion(questionText, codeBlock);
    if (fp) {
      if (seen.has(fp)) {
        warnings.push('duplicate_question');
      } else {
        seen.set(fp, idx + 1);
      }
    }

    if (warnings.length === 0) validCount++;
    else warningCount++;
    totalMarks += marks;

    return {
      questionNumber: Number(q.questionNumber) || idx + 1,
      questionText,
      codeBlock,
      optionA,
      optionB,
      optionC,
      optionD,
      correctAnswer,
      marks,
      difficulty,
      warnings,
    };
  });

  return {
    questions: validated,
    summary: {
      totalDetected: validated.length,
      validCount,
      warningCount,
      totalMarks,
    },
  };
}

function fingerprintQuestion(text, code) {
  return `${String(text || '')}\n${String(code || '')}`
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export async function parseQuestionSource({
  sourceType,
  fileName = '',
  buffer = null,
  rawText = '',
  existingQuestions = [],
}) {
  const fileWarnings = [];
  let scannedPdfSuspected = false;
  let parsed = [];

  if (sourceType === 'paste') {
    const cleanText = String(rawText || '');
    if (!cleanText.trim()) {
      const err = new Error('Pasted question text is empty.');
      err.statusCode = 400;
      throw err;
    }
    if (Buffer.byteLength(cleanText, 'utf8') > MAX_UPLOAD_BYTES) {
      const err = new Error('Pasted text exceeds the 10 MB limit.');
      err.statusCode = 413;
      throw err;
    }
    parsed = parseStructuredText(cleanText, fileWarnings);
  } else {
    const ext = validateFileBuffer(fileName, buffer);
    if (ext === '.csv') {
      const rows = parseCsvRows(buffer.toString('utf8'));
      parsed = mapTabularRowsToQuestions(rows, fileWarnings);
    } else if (ext === '.xlsx') {
      parsed = await parseXlsxBuffer(buffer, fileWarnings);
    } else if (ext === '.docx') {
      const { value } = await mammoth.extractRawText({ buffer });
      parsed = parseStructuredText(value || '', fileWarnings);
    } else if (ext === '.pdf') {
      const { text, totalPages } = await extractText(new Uint8Array(buffer), { mergePages: true });
      const extracted = String(text || '');
      const alphaCount = extracted.replace(/[^a-zA-Z0-9]/g, '').length;
      if (totalPages > 0 && alphaCount < 30) {
        scannedPdfSuspected = true;
        fileWarnings.push(
          'This PDF could not be read reliably because it appears to contain scanned images rather than selectable text. Please use the CSV or Excel (.xlsx) template instead.'
        );
      } else {
        parsed = parseStructuredText(extracted, fileWarnings);
        if (parsed.length === 0 && alphaCount < 120) {
          scannedPdfSuspected = true;
          fileWarnings.push(
            'Very little selectable text was found in this PDF (possible scanned document). Please try the CSV or Excel (.xlsx) template instead.'
          );
        }
      }
    } else if (ext === '.txt') {
      parsed = parseStructuredText(buffer.toString('utf8'), fileWarnings);
    }
  }

  const { questions, summary } = validateParsedQuestions(parsed, existingQuestions);

  return {
    questions,
    fileWarnings,
    scannedPdfSuspected,
    summary,
  };
}
