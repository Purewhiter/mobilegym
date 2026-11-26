/**
 * Calculator 字符串资源 — 对应 AOSP res/values/strings.xml
 */
export const strings = {
  app_name: '计算器',
  error: '错误',
  btn_clear: 'AC',
  btn_toggle_sign: '+/-',
  btn_percent: '%',
  op_div: '÷',
  op_mul: '×',
  op_sub: '-',
  op_add: '+',
  decimal: '.',
  equals: '=',
} as const;

export type StringKey = keyof typeof strings;
