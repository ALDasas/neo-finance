import { I18nManager } from 'react-native';

/**
 * The screens are always laid out right-to-left, whether or not the phone's system language is Arabic.
 * Rows are written so the first item sits on the right; avoid left/right-specific padding (use horizontal + gap).
 */
export const ROW = I18nManager.isRTL ? 'row' : 'row-reverse';
export const RIGHT_SIDE = I18nManager.isRTL ? 'flex-start' : 'flex-end';
export const LEFT_SIDE = I18nManager.isRTL ? 'flex-end' : 'flex-start';
export const TEXT = { textAlign: 'right', writingDirection: 'rtl' } as const;
