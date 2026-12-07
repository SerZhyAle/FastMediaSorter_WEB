import { readValue, writeValue } from '../data/local-store.js';

// Local recursive-descent expression calculator with memory and persisted history (SMALL-TOOLS 0.1 §2.2.7).
// Pure tokenizer and parser without dynamic code execution (hygiene rule H06).

const historyStorageKey = 'tools-calc-history';
const maxHistory = 50;

function tokenize(input) {
  const src = String(input ?? '').trim();
  if (!src) return null;
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      let end = i;
      let dots = 0;
      while (end < src.length && ((src[end] >= '0' && src[end] <= '9') || src[end] === '.')) {
        if (src[end] === '.') dots += 1;
        end += 1;
      }
      if (dots > 1) return null;
      const numStr = src.slice(i, end);
      if (numStr === '.') return null;
      const val = Number(numStr);
      if (!Number.isFinite(val)) return null;
      tokens.push({ type: 'num', value: val });
      i = end;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      let end = i;
      while (end < src.length && /[a-zA-Z]/.test(src[end])) end += 1;
      tokens.push({ type: 'id', value: src.slice(i, end).toLowerCase() });
      i = end;
      continue;
    }
    if ('+-*/%^()'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }
    return null;
  }
  return tokens;
}

export function evaluateExpression(input) {
  const tokens = tokenize(input);
  if (!tokens || tokens.length === 0) return { ok: false, reason: 'syntax' };
  let pos = 0;
  let errorReason = null;

  function peek() {
    return tokens[pos] ?? null;
  }

  function consume() {
    const tok = tokens[pos] ?? null;
    pos += 1;
    return tok;
  }

  function parseExpr() {
    let left = parseTerm();
    if (errorReason) return 0;
    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const right = parseTerm();
      if (errorReason) return 0;
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm() {
    let left = parsePower();
    if (errorReason) return 0;
    while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
      const op = consume().value;
      const right = parsePower();
      if (errorReason) return 0;
      if ((op === '/' || op === '%') && right === 0) {
        errorReason = 'divide-by-zero';
        return 0;
      }
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  }

  function parsePower() {
    const base = parseUnary();
    if (errorReason) return 0;
    if (peek()?.type === 'op' && peek().value === '^') {
      consume();
      const exp = parsePower();
      if (errorReason) return 0;
      return Math.pow(base, exp);
    }
    return base;
  }

  function parseUnary() {
    if (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const val = parseUnary();
      return op === '-' ? -val : val;
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) {
      errorReason = 'syntax';
      return 0;
    }
    if (tok.type === 'num') {
      consume();
      return tok.value;
    }
    if (tok.type === 'id') {
      consume();
      if (tok.value === 'pi') return Math.PI;
      if (tok.value === 'e') return Math.E;
      if (peek()?.type === 'op' && peek().value === '(') {
        consume();
        const arg = parseExpr();
        if (errorReason) return 0;
        if (peek()?.type !== 'op' || peek().value !== ')') {
          errorReason = 'syntax';
          return 0;
        }
        consume();
        if (tok.value === 'sqrt') {
          if (arg < 0) {
            errorReason = 'domain';
            return 0;
          }
          return Math.sqrt(arg);
        }
        if (tok.value === 'inv') {
          if (arg === 0) {
            errorReason = 'divide-by-zero';
            return 0;
          }
          return 1 / arg;
        }
        if (tok.value === 'abs') return Math.abs(arg);
        if (tok.value === 'sin') return Math.sin(arg);
        if (tok.value === 'cos') return Math.cos(arg);
        if (tok.value === 'tan') return Math.tan(arg);
      }
      errorReason = 'syntax';
      return 0;
    }
    if (tok.type === 'op' && tok.value === '(') {
      consume();
      const inside = parseExpr();
      if (errorReason) return 0;
      if (peek()?.type !== 'op' || peek().value !== ')') {
        errorReason = 'syntax';
        return 0;
      }
      consume();
      return inside;
    }
    errorReason = 'syntax';
    return 0;
  }

  const raw = parseExpr();
  if (errorReason) return { ok: false, reason: errorReason };
  if (pos !== tokens.length) return { ok: false, reason: 'syntax' };
  if (!Number.isFinite(raw)) return { ok: false, reason: 'overflow' };
  const cleaned = Math.abs(raw) < 1e-12 ? 0 : Number(raw.toPrecision(12));
  return { ok: true, value: cleaned };
}

export function formatCalcNumber(value, { thousands = true } = {}) {
  if (!Number.isFinite(value)) return '0';
  const str = String(value);
  if (!thousands || str.includes('e') || str.includes('E')) return str;
  const [intPart, fracPart] = str.split('.');
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return fracPart !== undefined ? `${formattedInt}.${fracPart}` : formattedInt;
}

function loadCalcHistory() {
  const saved = readValue(historyStorageKey, []);
  if (!Array.isArray(saved)) return [];
  return saved
    .filter((item) => item && typeof item.expression === 'string' && Number.isFinite(item.result))
    .slice(0, maxHistory);
}

export function createCalculatorSession({ wallNow = () => new Date() } = {}) {
  let expression = '';
  let result = 0;
  let hasResult = false;
  let error = null;
  let memory = 0;
  let history = loadCalcHistory();

  function persistHistory() {
    writeValue(historyStorageKey, history);
  }

  return {
    get state() {
      return {
        expression,
        result,
        hasResult,
        error,
        memory,
        history: history.map((h) => ({ ...h })),
      };
    },

    setExpression(next) {
      expression = String(next ?? '').slice(0, 200);
      error = null;
    },

    append(token) {
      expression = `${expression}${String(token ?? '')}`.slice(0, 200);
      error = null;
    },

    backspace() {
      expression = expression.slice(0, -1);
      error = null;
    },

    clear() {
      expression = '';
      result = 0;
      hasResult = false;
      error = null;
    },

    evaluate() {
      if (!expression.trim()) return { ok: false, reason: 'syntax' };
      const res = evaluateExpression(expression);
      if (!res.ok) {
        error = res.reason;
        return res;
      }
      result = res.value;
      hasResult = true;
      error = null;
      history = [
        { expression, result: res.value, timestamp: wallNow().toISOString() },
        ...history,
      ].slice(0, maxHistory);
      persistHistory();
      return res;
    },

    useHistoryItem(index) {
      const item = history[index];
      if (!item) return;
      expression = item.expression;
      result = item.result;
      hasResult = true;
      error = null;
    },

    clearHistory() {
      history = [];
      persistHistory();
    },

    memoryClear() {
      memory = 0;
    },

    memoryRecall() {
      const valStr = String(memory);
      expression = expression ? `${expression}${valStr}` : valStr;
      error = null;
    },

    memoryAdd() {
      const current = hasResult ? result : (evaluateExpression(expression).value ?? 0);
      if (Number.isFinite(current)) memory += current;
    },

    memorySubtract() {
      const current = hasResult ? result : (evaluateExpression(expression).value ?? 0);
      if (Number.isFinite(current)) memory -= current;
    },

    exportHistoryText() {
      return history.map((h) => `${h.expression} = ${h.result} (${h.timestamp})`).join('\n');
    },
  };
}
