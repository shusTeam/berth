/**
 * 与 styles/tokens.css 同值的 JS 常量，给 setTimeout、usePresence 和 ECharts（画布不认 CSS 变量）使用。
 * 改动时两边一起改；designTokens.test.ts 会读取 tokens.css 断言相等。
 */

/** 对应 --motion-exit / --motion-fast / --motion-pill / --motion-normal。 */
export const MOTION_MS = { exit: 135, fast: 145, pill: 185, normal: 225 } as const;

/** 反馈类计时：toast 停留与「已复制」回显，不对应 CSS 变量。 */
export const FEEDBACK_MS = { toast: 2600, copied: 1400, focus: 2400 } as const;

/** 对应 --weight-regular / --weight-strong。 */
export const FONT_WEIGHT = { regular: 400, strong: 600 } as const;
