import type { StringKey } from './strings';

export const stringsEn: Record<StringKey, string> = {
  // Error messages
  error_syntax: 'Syntax error',
  error_nan: 'Not a number',
  error_divide_by_zero: 'Cannot divide by zero',

  // Functions
  fun_sin: 'sin',
  fun_cos: 'cos',
  fun_tan: 'tan',
  fun_ln: 'ln',
  fun_log: 'log',

  // Operations / buttons
  clr: 'clr',
  del: 'del',
  decimal: '.',
  equals: '=',

  op_div: '÷',
  op_mul: '×',
  op_sub: '−',
  op_add: '+',
  op_fact: '!',
  op_pow: '^',
  op_sqrt: '√',

  const_pi: 'π',
  const_e: 'e',

  paren_left: '(',
  paren_right: ')',
};
