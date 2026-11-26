import React from 'react';
import { CalcButton } from './CalcButton';
import { useCalculator2Store } from '../state';
import { useCalculator2Gestures } from '../hooks/useCalculator2Gestures';
import { colors } from '../res/colors';
import { strings } from '../res/strings';
import { stringsEn } from '../res/strings.en';
import { useAppStrings } from '../../../os/useAppStrings';

/**
 * 科学计算面板 — 3列4行 grid
 * 翻译自 AOSP pad_advanced.xml
 *
 * sin  cos  tan
 * ln   log  !
 * π    e    ^
 * (    )    √
 */
interface AdvancedPadProps {
  className?: string;
}

export const AdvancedPad: React.FC<AdvancedPadProps> = ({ className = '' }) => {
  const s = useAppStrings(strings, stringsEn);
  const inputFunction = useCalculator2Store(st => st.inputFunction);
  const inputConstant = useCalculator2Store(st => st.inputConstant);
  const inputOperator = useCalculator2Store(st => st.inputOperator);
  const inputParen = useCalculator2Store(st => st.inputParen);
  const { bindAction } = useCalculator2Gestures();

  const buttons = [
    { label: s.fun_sin, action: () => inputFunction('sin'), actionId: 'fun.sin' },
    { label: s.fun_cos, action: () => inputFunction('cos'), actionId: 'fun.cos' },
    { label: s.fun_tan, action: () => inputFunction('tan'), actionId: 'fun.tan' },

    { label: s.fun_ln, action: () => inputFunction('ln'), actionId: 'fun.ln' },
    { label: s.fun_log, action: () => inputFunction('log'), actionId: 'fun.log' },
    { label: s.op_fact, action: () => inputOperator('!'), actionId: 'op.fact' },

    { label: s.const_pi, action: () => inputConstant(s.const_pi), actionId: 'const.pi' },
    { label: s.const_e, action: () => inputConstant(s.const_e), actionId: 'const.e' },
    { label: s.op_pow, action: () => inputOperator('^'), actionId: 'op.pow' },

    { label: s.paren_left, action: () => inputParen('('), actionId: 'paren.left' },
    { label: s.paren_right, action: () => inputParen(')'), actionId: 'paren.right' },
    { label: s.op_sqrt, action: () => inputFunction('sqrt'), actionId: 'op.sqrt' },
  ];

  return (
    <div
      className={className}
      style={{
        backgroundColor: colors.pad_advanced_background,
        display: 'grid',
        gridTemplateColumns: 'repeat(3, 1fr)',
        gridTemplateRows: 'repeat(4, 1fr)',
        paddingTop: 'var(--app-pad-advanced-padding-top)',
        paddingBottom: 'var(--app-pad-advanced-padding-bottom)',
        paddingLeft: 'var(--app-pad-advanced-padding-sides)',
        paddingRight: 'var(--app-pad-advanced-padding-sides)',
      }}
    >
      {buttons.map(({ label, action, actionId }) => (
        <CalcButton
          key={actionId}
          label={label}
          fontSize="var(--app-advanced-button-text)"
          textColor={colors.pad_button_advanced_text}
          rippleColor={colors.ripple_advanced}
          onTrigger={action}
          {...bindAction(actionId)}
        />
      ))}
    </div>
  );
};
